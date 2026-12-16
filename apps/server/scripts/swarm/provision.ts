/**
 * Stands a swarm up from one config file, and takes it down again.
 *
 *   bun run apps/server/scripts/swarm/provision.ts --config apps/server/scripts/swarm/swarm.config.json            # the plan, nothing written
 *   bun run apps/server/scripts/swarm/provision.ts --config apps/server/scripts/swarm/swarm.config.json --apply     # create what is missing
 *   bun run apps/server/scripts/swarm/provision.ts --config apps/server/scripts/swarm/swarm.config.json --teardown  # remove what it made
 *
 * It runs where the app runs, against the app's own database, so it needs the app's `DATABASE_URL`: inside the
 * container, `docker compose exec agentes bun run apps/server/scripts/swarm/provision.ts …`, or from a checkout with the same
 * `DATABASE_URL`. It creates agents, channels, memberships and routines through the engine's own functions, so the
 * workspace's permissions, handle rules, budgets and routine limits apply exactly as they do in the app, and every
 * change is in the audit log as the person named by `--actor`.
 *
 * What it may touch is bounded by the plan: agents whose handle the config would make (`<slug>-<role>-01`, …), the
 * channels whose name the config names, and the routines those agents own. Nothing else, ever: no other agent, no
 * other channel, no settings, no keys.
 *
 * The events of the app's live sockets are not published from here (a script has its own pub/sub): a browser already
 * open shows the new swarm after it reloads. Nothing else depends on them.
 */
import { parseArgs } from "node:util";
import { createMemoryPubSub } from "@agenteschat/adapters";
import type { Database } from "@agenteschat/db";
import { and, createDatabase, eq, isNull, schema } from "@agenteschat/db";
import {
  addChannelMember,
  archiveChannel,
  createAgent,
  createAgentGroup,
  createChannel,
  createRoutine,
  deleteAgent,
  deleteAgentRoutines,
  moveAgentToGroup,
} from "@agenteschat/engine";
import { loadPlan, type PlannedAgent, type SwarmPlan } from "./config";

const { agents, agentGroups, channels, organizationMembers, organizations, routines, users } = schema;

const out = (line: string) => process.stdout.write(`${line}\n`);
const money = (nano: number) => `$${(nano / 1e9).toFixed(2)}`;

/** The plan as a person reads it, before anything is written. */
function printPlan(plan: SwarmPlan) {
  const { swarm } = plan.config;
  out(`Swarm: ${swarm.name} (${swarm.slug}) in ${swarm.timezone}`);
  out(`Agents: ${plan.agents.length}, monthly caps together: $${plan.monthlyCapUsd.toFixed(2)}`);
  out("");
  out("Channels");
  for (const channel of plan.channels)
    out(`  #${channel.name} (${channel.visibility}) — ${channel.topic || "no topic"}`);
  out("");
  out("Agents");
  for (const role of plan.config.roles) {
    const mine = plan.agents.filter((agent) => agent.roleKey === role.key);
    const first = mine[0];
    if (!first) continue;
    const names = mine.length === 1 ? first.handle : `${first.handle} … ${mine[mine.length - 1]?.handle}`;
    out(
      `  ${role.title}: ${mine.length} — ${names} — ${money(first.monthlyBudgetNanoUsd)} each, model ${first.model}, ` +
        `approvals ${first.approvalsLevel}, calls ${first.autonomyBrakes.callAgents}`,
    );
    const routinesOfRole = first.routines;
    for (const routine of routinesOfRole) {
      const times = mine.map((agent) => agent.routines.find((r) => r.name === routine.name)?.rule.times.join(", "));
      out(`    routine "${routine.name}": ${routine.rule.freq} at ${[...new Set(times.filter(Boolean))].join(" / ")}`);
    }
  }
  if (plan.config.routinesPaused)
    out("\nRoutines are created paused: nothing fires on its own until a person resumes it.");
  out("");
}

async function resolveOrg(db: Database, wanted: string | undefined) {
  const rows = await db.select({ id: organizations.id, name: organizations.name }).from(organizations);
  if (wanted) {
    const hit = rows.find((row) => row.id === wanted || row.name.toLowerCase() === wanted.toLowerCase());
    if (!hit)
      throw new Error(`no workspace is called ${wanted}. This server has: ${rows.map((r) => r.name).join(", ")}`);
    return hit;
  }
  if (rows.length === 1 && rows[0]) return rows[0];
  throw new Error(`name the workspace with --org. This server has: ${rows.map((r) => r.name).join(", ")}`);
}

async function resolveActor(db: Database, orgId: string, wanted: string | undefined) {
  if (wanted) {
    const [person] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.email, wanted));
    if (!person) throw new Error(`no account on this server has the email ${wanted}`);
    return person;
  }
  const admins = await db
    .select({ id: users.id, email: users.email, role: organizationMembers.role })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.role, "owner")));
  const owner = admins[0];
  if (!owner) throw new Error("name the person who runs this with --actor <email>: the workspace has no owner");
  return owner;
}

async function findAgent(db: Database, orgId: string, handle: string) {
  const [row] = await db
    .select({ id: agents.id, handle: agents.handle })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.handle, handle), isNull(agents.deletedAt)));
  return row ?? null;
}

async function findChannel(db: Database, orgId: string, name: string) {
  const [row] = await db
    .select({ id: channels.id, name: channels.name })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.name, name), isNull(channels.archivedAt)));
  return row ?? null;
}

async function createOne(
  db: Database,
  pubsub: ReturnType<typeof createMemoryPubSub>,
  actorId: string,
  orgId: string,
  plan: SwarmPlan,
  agent: PlannedAgent,
) {
  return createAgent(
    db,
    actorId,
    orgId,
    {
      name: agent.name,
      handle: agent.handle,
      role: agent.role,
      instructions: agent.instructions,
      model: agent.model,
      monthlyBudgetNanoUsd: agent.monthlyBudgetNanoUsd,
      approvalsLevel: agent.approvalsLevel,
      mediaReplies: agent.mediaReplies,
      autonomyBrakes: agent.autonomyBrakes,
    },
    { model: plan.config.defaults?.model ?? "auto" },
    { pubsub },
  );
}

async function apply(plan: SwarmPlan, db: Database, orgId: string, actorId: string, json: boolean) {
  const pubsub = createMemoryPubSub();
  const failures: string[] = [];
  const channelIds = new Map<string, string>();
  let made = 0;
  let known = 0;

  for (const channel of plan.channels) {
    const found = await findChannel(db, orgId, channel.name);
    if (found) {
      channelIds.set(channel.key, found.id);
      if (!json) out(`#${channel.name}: already there`);
      continue;
    }
    try {
      const created = await createChannel(
        db,
        actorId,
        orgId,
        { name: channel.name, topic: channel.topic, visibility: channel.visibility },
        { pubsub },
      );
      channelIds.set(channel.key, created.id);
      if (!json) out(`#${channel.name}: created`);
    } catch (error) {
      failures.push(`#${channel.name}: ${(error as Error).message}`);
    }
  }

  const agentIds: (string | null)[] = [];
  for (const agent of plan.agents) {
    const found = await findAgent(db, orgId, agent.handle);
    if (found) {
      agentIds.push(found.id);
      known += 1;
      if (!json) out(`@${agent.handle}: already there`);
      continue;
    }
    try {
      const created = await createOne(db, pubsub, actorId, orgId, plan, agent);
      agentIds.push(created.id);
      made += 1;
      if (!json) out(`@${agent.handle}: created (${agent.role}, ${money(agent.monthlyBudgetNanoUsd)} a month)`);
    } catch (error) {
      agentIds.push(null);
      failures.push(`@${agent.handle}: ${(error as Error).message}`);
    }
  }

  // Memberships first: a routine may only report to a channel its agent is in.
  for (const [i, agent] of plan.agents.entries()) {
    const agentId = agentIds[i];
    if (!agentId) continue;
    for (const channelKey of agent.channels) {
      const channelId = channelIds.get(channelKey);
      if (!channelId) continue;
      try {
        await addChannelMember(db, actorId, orgId, channelId, { agentId, autoReply: agent.autoReply }, { pubsub });
      } catch (error) {
        failures.push(`@${agent.handle} in #${channelKey}: ${(error as Error).message}`);
      }
    }
  }

  let routinesMade = 0;
  for (const [i, agent] of plan.agents.entries()) {
    const agentId = agentIds[i];
    if (!agentId) continue;
    for (const routine of agent.routines) {
      const channelId = channelIds.get(routine.channel);
      if (!channelId) continue;
      const [existing] = await db
        .select({ id: routines.id })
        .from(routines)
        .where(and(eq(routines.agentId, agentId), eq(routines.name, routine.name), isNull(routines.deletedAt)));
      if (existing) continue;
      try {
        await createRoutine({ db, pubsub }, actorId, orgId, {
          agentId,
          name: routine.name,
          prompt: routine.prompt,
          target: { type: "channel", channelId },
          trigger: { type: "schedule", rule: routine.rule },
          access: routine.access,
          report: routine.report,
          ...(plan.config.routinesPaused ? { paused: true } : {}),
        });
        routinesMade += 1;
      } catch (error) {
        failures.push(`@${agent.handle} routine "${routine.name}": ${(error as Error).message}`);
      }
    }
  }
  if (!json && routinesMade > 0) out(`routines: ${routinesMade} created`);

  // The group (sector) the swarm is filed under, so 50 agents don't scatter through the sidebar.
  const groupName = plan.config.swarm.group;
  if (groupName && agentIds.length > 0) {
    const [existing] = await db
      .select({ id: agentGroups.id })
      .from(agentGroups)
      .where(and(eq(agentGroups.orgId, orgId), eq(agentGroups.name, groupName)));
    const present = agentIds.filter((id): id is string => id !== null);
    if (existing) {
      for (const agentId of present)
        await moveAgentToGroup({ db, pubsub }, actorId, orgId, agentId, { groupId: existing.id });
    } else {
      await createAgentGroup({ db, pubsub }, actorId, orgId, { name: groupName, agentIds: present });
    }
    if (!json) out(`group "${groupName}": ${agentIds.filter(Boolean).length} agents filed under it`);
  }

  const summary = {
    action: "apply",
    agents: { created: made, existing: known, failed: failures.length },
    routinesCreated: routinesMade,
    monthlyCapUsd: plan.monthlyCapUsd,
    failures,
  };
  if (json) out(JSON.stringify(summary, null, 2));
  else {
    out("");
    out(`Created ${made} agents, ${known} were already there, ${failures.length} failed.`);
    out(`The most this swarm can spend in a month, every cap reached: $${plan.monthlyCapUsd.toFixed(2)}.`);
    if (plan.config.routinesPaused) out("Every routine was created paused. Resume the ones you want from the app.");
    for (const failure of failures) out(`  failed — ${failure}`);
  }
  return failures.length === 0;
}

async function teardown(
  plan: SwarmPlan,
  db: Database,
  orgId: string,
  actorId: string,
  keepChannels: boolean,
  json: boolean,
) {
  const pubsub = createMemoryPubSub();
  const failures: string[] = [];
  let removed = 0;

  for (const agent of plan.agents) {
    const found = await findAgent(db, orgId, agent.handle);
    if (!found) continue;
    try {
      await deleteAgentRoutines({ db, pubsub }, actorId, orgId, found.id);
      await deleteAgent({ db, pubsub }, actorId, orgId, found.id);
      removed += 1;
      if (!json) out(`@${agent.handle}: removed`);
    } catch (error) {
      failures.push(`@${agent.handle}: ${(error as Error).message}`);
    }
  }

  let archived = 0;
  if (!keepChannels) {
    for (const channel of plan.channels) {
      if (channel.name === "general") continue;
      const found = await findChannel(db, orgId, channel.name);
      if (!found) continue;
      try {
        await archiveChannel(db, actorId, orgId, found.id, { pubsub });
        archived += 1;
        if (!json) out(`#${channel.name}: archived`);
      } catch (error) {
        failures.push(`#${channel.name}: ${(error as Error).message}`);
      }
    }
  }

  const summary = { action: "teardown", agentsRemoved: removed, channelsArchived: archived, failures };
  if (json) out(JSON.stringify(summary, null, 2));
  else {
    out("");
    out(`Removed ${removed} agents and archived ${archived} channels.`);
    for (const failure of failures) out(`  failed — ${failure}`);
  }
  return failures.length === 0;
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "apps/server/scripts/swarm/swarm.config.json" },
      org: { type: "string" },
      actor: { type: "string" },
      apply: { type: "boolean", default: false },
      teardown: { type: "boolean", default: false },
      "keep-channels": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const json = values.json === true;
  if (values.apply && values.teardown) throw new Error("pick one: --apply or --teardown");

  const plan = loadPlan(values.config ?? "apps/server/scripts/swarm/swarm.config.json");
  if (!json) printPlan(plan);

  if (!values.apply && !values.teardown) {
    if (json)
      out(JSON.stringify({ action: "plan", agents: plan.agents.length, monthlyCapUsd: plan.monthlyCapUsd }, null, 2));
    else out("Nothing was written. Run it again with --apply to create the swarm, or --teardown to remove it.");
    return true;
  }

  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set: run this where the app runs, for example " +
        "`docker compose exec agentes bun run apps/server/scripts/swarm/provision.ts --config apps/server/scripts/swarm/swarm.config.json --apply`," +
        " or from a checkout with the app's DATABASE_URL in the environment.",
    );
  }
  const database = createDatabase({ url, poolMax: 4 });
  try {
    const org = await resolveOrg(database.db, values.org);
    const actor = await resolveActor(database.db, org.id, values.actor);
    if (!json) out(`Workspace: ${org.name} — as ${actor.email}\n`);
    return values.teardown
      ? await teardown(plan, database.db, org.id, actor.id, values["keep-channels"] === true, json)
      : await apply(plan, database.db, org.id, actor.id, json);
  } finally {
    await database.close();
  }
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (error: unknown) => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(1);
  },
);

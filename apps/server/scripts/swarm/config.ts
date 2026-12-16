/**
 * A swarm's one input: a JSON file listing the agents, the channels they work in, what each runs on a schedule and
 * what each may spend. This module turns that file into a plan, and refuses a file the engine would refuse anyway
 * before anything is created. Pure on purpose: no database and no engine import, so `provision.test.ts` can check a
 * config without one.
 *
 * The plan's handles are the pack's only identity: `provision.ts` finds, updates and removes the agents whose handle
 * the config would make, and nothing else. A handle is `<slug>-<role>` for a role of one agent, and
 * `<slug>-<role>-01`, `-02`, … for a role of many.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The engine's handle rule: 2 to 32 characters, lower-case letters, digits, `-` or `_`. */
const HANDLE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const KEY = /^[a-z][a-z0-9_]{0,15}$/;
const SLUG = /^[a-z][a-z0-9-]{1,15}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const FREQS = ["hourly", "daily", "weekly", "monthly", "yearly"] as const;
const APPROVALS = ["always", "risky", "never"] as const;
const CALLS = ["all", "some", "none"] as const;
const COSTS = ["pr", "install", "long"] as const;

export type Freq = (typeof FREQS)[number];
export type ApprovalsLevel = (typeof APPROVALS)[number];
export type CostKind = (typeof COSTS)[number];

/** One scheduled job of one agent. `staggerMinutes` spreads a role's agents out instead of firing them together. */
export interface RoutineSpec {
  name: string;
  prompt: string;
  /** Key of one of the role's channels. */
  channel: string;
  rule: { freq: Freq; times: string[]; byWeekday?: string[] };
  /** `read` looks and reports; `act` may also change things, still asking before anything a connector marks sensitive. */
  access: "read" | "act";
  /** `when_new` posts only when there is news; `always` posts a report every run. */
  report: "when_new" | "always";
  staggerMinutes: number;
}

export interface AutonomySpec {
  costly: "ask" | "go";
  /** Kinds it never does unasked: a worker with `pr` and `install` here cannot open a pull request or install a package. */
  never: CostKind[];
  /** Runs of its own at once (the engine allows 1 to 20). */
  maxUnrequested: number;
  maxPrsPerHour: number;
  /** Which agents it may wake or hand work to. Workers keep `none`: a swarm whose members call each other never stops. */
  callAgents: (typeof CALLS)[number];
}

export interface RoleSpec {
  key: string;
  title: string;
  /** Instruction template, a file under `apps/server/scripts/swarm/roles/`. */
  template: string;
  count: number;
  /** A model id from the workspace's provider catalog, or `auto`. Defaults to `config.defaults.model`. */
  model?: string;
  budgetUsd?: number;
  /** Keys of channels this role works in. */
  channels: string[];
  /** It answers without being mentioned. Only roles that open work should. */
  autoReply?: boolean;
  approvalsLevel?: ApprovalsLevel;
  autonomy?: Partial<AutonomySpec>;
  /** Lines `{{sources}}` becomes in the template, one per line. */
  sources?: string[];
  routines?: RoutineSpec[];
}

export interface SwarmConfig {
  version: 1;
  swarm: {
    slug: string;
    name: string;
    /** What the swarm is for, in the words its agents read. */
    mission: string;
    timezone: string;
    /** The agent group (sector) the agents are filed under; the slug's name when left out. */
    group?: string;
    /** Refuses a config that would make more agents than this (60 when left out). */
    maxAgents?: number;
  };
  defaults?: { model?: string; approvalsLevel?: ApprovalsLevel; mediaReplies?: boolean };
  budget?: { perAgentUsd?: number; totalUsd?: number };
  channels: { key: string; name: string; topic?: string; visibility?: "public" | "private" }[];
  roles: RoleSpec[];
  /** Create the routines paused: a rehearsal where nothing fires on its own. */
  routinesPaused?: boolean;
}

export interface PlannedRoutine extends Omit<RoutineSpec, "rule"> {
  rule: { freq: Freq; times: string[]; byWeekday?: string[]; timezone: string };
}

export interface PlannedAgent {
  handle: string;
  name: string;
  role: string;
  instructions: string;
  model: string;
  monthlyBudgetNanoUsd: number;
  approvalsLevel: ApprovalsLevel;
  mediaReplies: boolean;
  autonomyBrakes: AutonomySpec & { project: string; otherProjects: boolean };
  /** Channel keys, in the order the config lists them. */
  channels: string[];
  autoReply: boolean;
  routines: PlannedRoutine[];
  /** Its place among its role's agents, from 1. */
  index: number;
  count: number;
  roleKey: string;
}

export interface SwarmPlan {
  config: SwarmConfig;
  channels: { key: string; name: string; topic: string; visibility: "public" | "private" }[];
  agents: PlannedAgent[];
  /** Sum of every agent's monthly cap: the most a month of this swarm can cost. */
  monthlyCapUsd: number;
}

/**
 * Refusing a config is how this parser ends a bad one. The type is on the const, not on the arrow: TypeScript only
 * treats a call as unreachable-ending when the variable itself is annotated, and without that every `?? fail(...)`
 * and `if (!isObject(x)) fail(...)` below leaves the value `unknown`.
 */
const fail: (message: string) => never = (message) => {
  throw new Error(message);
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value.trim() === "") fail(`${what} must be a non-empty string`);
  return value.trim();
};

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], what: string): T => {
  if (typeof value !== "string" || !allowed.includes(value as T)) fail(`${what} must be one of: ${allowed.join(", ")}`);
  return value as T;
};

const integer = (value: unknown, what: string, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    fail(`${what} must be a whole number from ${min} to ${max}`);
  return value;
};

/** Dollars, rounded to the cent. */
const money = (value: unknown, what: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail(`${what} must be dollars, 0 or more`);
  return Math.round(value * 100) / 100;
};

const zone = (value: unknown, what: string): string => {
  const name = text(value, what);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
  } catch {
    fail(`${what} is not a time zone: ${name}`);
  }
  return name;
};

/** `HH:MM` plus minutes, wrapping at midnight. The stagger of a role's agents. */
export function addMinutes(time: string, minutes: number): string {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const total = (h * 60 + m + minutes) % (24 * 60);
  const hh = String(Math.floor(total / 60)).padStart(2, "0");
  const mm = String(total % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** `{{name}}` for each entry; a placeholder the plan has no value for is refused, never left in an instruction. */
export function render(template: string, values: Record<string, string>, source: string): string {
  const missing = [...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1] ?? "").filter((name) => !(name in values));
  if (missing.length > 0) fail(`${source} uses a placeholder the plan has no value for: {{${missing.join("}}, {{")}}}`);
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? "");
}

const budgetNano = (usd: number) => Math.round(usd * 1e9);

/**
 * Reads a config and returns what `provision.ts` would create. `readTemplate` loads a role's instruction file, so the
 * caller decides where templates live (and a test can pass a stub).
 */
export function parseConfig(raw: unknown, readTemplate: (file: string) => string): SwarmPlan {
  if (!isObject(raw)) fail("the config must be a JSON object");
  if (raw.version !== 1) fail("version must be 1");

  const swarm = isObject(raw.swarm) ? raw.swarm : fail("swarm is missing");
  const slug = text(swarm.slug, "swarm.slug");
  if (!SLUG.test(slug)) fail("swarm.slug must be 2 to 16 characters: lower-case letters, digits or -");
  const mission = text(swarm.mission, "swarm.mission");
  const timezone = zone(swarm.timezone, "swarm.timezone");
  const swarmName = text(swarm.name, "swarm.name");
  const maxAgents = swarm.maxAgents === undefined ? 60 : integer(swarm.maxAgents, "swarm.maxAgents", 1, 200);

  const defaults: Record<string, unknown> = isObject(raw.defaults) ? raw.defaults : {};
  const defaultModel = defaults.model === undefined ? "auto" : text(defaults.model, "defaults.model");
  const defaultApprovals =
    defaults.approvalsLevel === undefined
      ? "risky"
      : oneOf(defaults.approvalsLevel, APPROVALS, "defaults.approvalsLevel");
  const mediaReplies = defaults.mediaReplies === true;

  const budget: Record<string, unknown> = isObject(raw.budget) ? raw.budget : {};
  const perAgentUsd = budget.perAgentUsd === undefined ? 0 : money(budget.perAgentUsd, "budget.perAgentUsd");
  const totalUsd = budget.totalUsd === undefined ? undefined : money(budget.totalUsd, "budget.totalUsd");

  const channelsRaw = Array.isArray(raw.channels) ? raw.channels : fail("channels must be a list");
  if (channelsRaw.length === 0) fail("channels is empty: a swarm works in at least one channel");
  const channels = channelsRaw.map((entry, i) => {
    const channel = isObject(entry) ? entry : fail(`channels[${i}] must be an object`);
    const key = text(channel.key, `channels[${i}].key`);
    if (!KEY.test(key)) fail(`channels[${i}].key must be lower-case letters, digits or _`);
    return {
      key,
      name: text(channel.name, `channels[${i}].name`),
      topic: channel.topic === undefined ? "" : text(channel.topic, `channels[${i}].topic`),
      visibility: channel.visibility === "private" ? ("private" as const) : ("public" as const),
    };
  });
  const channelKeys = new Set<string>();
  const channelNames = new Set<string>();
  for (const channel of channels) {
    if (channelKeys.has(channel.key)) fail(`two channels share the key ${channel.key}`);
    if (channelNames.has(channel.name.toLowerCase())) fail(`two channels share the name #${channel.name}`);
    channelKeys.add(channel.key);
    channelNames.add(channel.name.toLowerCase());
  }

  const rolesRaw = Array.isArray(raw.roles) ? raw.roles : fail("roles must be a list");
  if (rolesRaw.length === 0) fail("roles is empty: a swarm has at least one role");

  const agents: PlannedAgent[] = [];
  const handles = new Set<string>();
  const roleKeys = new Set<string>();
  let monthlyCapUsd = 0;

  for (const [i, entry] of rolesRaw.entries()) {
    const role = isObject(entry) ? entry : fail(`roles[${i}] must be an object`);
    const key = text(role.key, `roles[${i}].key`);
    if (!KEY.test(key)) fail(`roles[${i}].key must be lower-case letters, digits or _`);
    if (roleKeys.has(key)) fail(`two roles share the key ${key}`);
    roleKeys.add(key);
    const count = integer(role.count, `roles[${i}].count`, 1, 40);
    const title = text(role.title, `roles[${i}].title`);
    const template = text(role.template, `roles[${i}].template`);
    const model = role.model === undefined ? defaultModel : text(role.model, `roles[${i}].model`);
    const approvalsLevel =
      role.approvalsLevel === undefined
        ? defaultApprovals
        : oneOf(role.approvalsLevel, APPROVALS, `roles[${i}].approvalsLevel`);
    const roleChannels = Array.isArray(role.channels) ? role.channels : fail(`roles[${i}].channels must be a list`);
    if (roleChannels.length === 0) fail(`roles[${i}].channels is empty: an agent works somewhere`);
    const channelKeysOfRole = roleChannels.map((value) => {
      const channelKey = text(value, `roles[${i}].channels[]`);
      if (!channelKeys.has(channelKey)) fail(`roles[${i}].channels names ${channelKey}, which is not a channel key`);
      return channelKey;
    });
    const autoReply = role.autoReply === true;
    const roleBudgetUsd = role.budgetUsd === undefined ? perAgentUsd : money(role.budgetUsd, `roles[${i}].budgetUsd`);
    if (roleBudgetUsd <= 0) fail(`roles[${i}] has no budget: set budget.perAgentUsd or roles[${i}].budgetUsd`);

    const autonomy: Record<string, unknown> = isObject(role.autonomy) ? role.autonomy : {};
    const brakes: AutonomySpec & { project: string; otherProjects: boolean } = {
      costly: autonomy.costly === "go" ? "go" : "ask",
      never: Array.isArray(autonomy.never)
        ? autonomy.never.map((value) => oneOf(value, COSTS, `roles[${i}].autonomy.never[]`))
        : [],
      maxUnrequested:
        autonomy.maxUnrequested === undefined ? 2 : integer(autonomy.maxUnrequested, "maxUnrequested", 1, 20),
      maxPrsPerHour: autonomy.maxPrsPerHour === undefined ? 0 : integer(autonomy.maxPrsPerHour, "maxPrsPerHour", 0, 50),
      callAgents: autonomy.callAgents === undefined ? "none" : oneOf(autonomy.callAgents, CALLS, "callAgents"),
      project: slug,
      otherProjects: false,
    };
    const sources = Array.isArray(role.sources) ? role.sources.map((s) => text(s, `roles[${i}].sources[]`)) : [];
    const templateText = readTemplate(template);
    const routines = (Array.isArray(role.routines) ? role.routines : []).map((routineRaw, j) => {
      const routine = isObject(routineRaw) ? routineRaw : fail(`roles[${i}].routines[${j}] must be an object`);
      const channel = text(routine.channel, `roles[${i}].routines[${j}].channel`);
      if (!channelKeysOfRole.includes(channel))
        fail(`roles[${i}].routines[${j}] reports to ${channel}, a channel this role is not in`);
      const ruleRaw = isObject(routine.rule) ? routine.rule : fail(`roles[${i}].routines[${j}].rule must be an object`);
      const freq = oneOf(ruleRaw.freq, FREQS, `roles[${i}].routines[${j}].rule.freq`);
      const times = Array.isArray(ruleRaw.times) ? ruleRaw.times : fail(`roles[${i}].routines[${j}].rule.times`);
      const byWeekday = Array.isArray(ruleRaw.byWeekday)
        ? ruleRaw.byWeekday.map((value) => text(value, "byWeekday"))
        : undefined;
      return {
        name: text(routine.name, `roles[${i}].routines[${j}].name`),
        prompt: text(routine.prompt, `roles[${i}].routines[${j}].prompt`),
        channel,
        rule: { freq, times: times.map((value) => text(value, "times")), ...(byWeekday ? { byWeekday } : {}) },
        access: routine.access === "act" ? ("act" as const) : ("read" as const),
        report: routine.report === "always" ? ("always" as const) : ("when_new" as const),
        staggerMinutes:
          routine.staggerMinutes === undefined ? 0 : integer(routine.staggerMinutes, "staggerMinutes", 0, 240),
      };
    });

    for (let n = 1; n <= count; n += 1) {
      const handle = count === 1 ? `${slug}-${key}` : `${slug}-${key}-${String(n).padStart(2, "0")}`;
      if (!HANDLE.test(handle)) fail(`the handle ${handle} is not a valid one: shorten the slug or the role key`);
      if (handles.has(handle)) fail(`two agents would share the handle ${handle}`);
      handles.add(handle);
      const instructions = render(
        templateText,
        {
          swarmName,
          mission,
          timezone,
          roleTitle: title,
          handle,
          index: String(n),
          count: String(count),
          channels: channelKeysOfRole
            .map((channelKey) => `#${channels.find((c) => c.key === channelKey)?.name}`)
            .join(", "),
          sources: sources.length > 0 ? sources.map((s) => `- ${s}`).join("\n") : "- (none given: ask the planner)",
        },
        `roles/${template}`,
      );
      agents.push({
        handle,
        name: `${title} ${n}`,
        role: title,
        instructions,
        model,
        monthlyBudgetNanoUsd: budgetNano(roleBudgetUsd),
        approvalsLevel,
        mediaReplies,
        autonomyBrakes: brakes,
        channels: channelKeysOfRole,
        autoReply,
        routines: routines.map((routine) => ({
          ...routine,
          rule: {
            ...routine.rule,
            times: routine.rule.times.map((time) => {
              if (!TIME.test(time)) fail(`a routine time is not HH:MM: ${time}`);
              return addMinutes(time, routine.staggerMinutes * (n - 1));
            }),
            timezone,
          },
        })),
        index: n,
        count,
        roleKey: key,
      });
      monthlyCapUsd += roleBudgetUsd;
    }
  }

  if (agents.length > maxAgents)
    fail(`the config makes ${agents.length} agents, more than swarm.maxAgents (${maxAgents})`);
  if (totalUsd !== undefined && monthlyCapUsd > totalUsd)
    fail(`the agents' monthly caps add up to $${monthlyCapUsd.toFixed(2)}, more than budget.totalUsd ($${totalUsd})`);

  return {
    config: {
      version: 1,
      swarm: {
        slug,
        name: swarmName,
        mission,
        timezone,
        ...(swarm.group ? { group: text(swarm.group, "swarm.group") } : {}),
        maxAgents,
      },
      defaults: { model: defaultModel, approvalsLevel: defaultApprovals, mediaReplies },
      budget: { perAgentUsd, ...(totalUsd !== undefined ? { totalUsd } : {}) },
      channels,
      roles: rolesRaw as RoleSpec[],
      routinesPaused: raw.routinesPaused === true,
    },
    channels,
    agents,
    monthlyCapUsd: Math.round(monthlyCapUsd * 100) / 100,
  };
}

/** `parseConfig` over a file on disk, with the instruction templates beside it. */
export function loadPlan(configPath: string): SwarmPlan {
  const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  const rolesDir = join(dirname(configPath), "roles");
  return parseConfig(raw, (file) => readFileSync(join(rolesDir, file), "utf8"));
}

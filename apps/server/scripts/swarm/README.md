# apps/server/scripts/swarm — stand a swarm of agents up from one file

This folder makes a swarm of agents in a workspace from a single JSON config, and takes it down again. It creates
agents, channels, their memberships, their routines, their budgets and their approval settings through the engine's own
functions, so the same rules the app applies apply here: handle rules, budget ceilings, routine limits, who may create
an agent for whom, and an audit entry for every change.

The design and the runbook are in [`docs/swarm-runbook.md`](../../docs/swarm-runbook.md). This file is the short
version: what to run, and what it touches.

## Run it

```sh
cp apps/server/scripts/swarm/swarm.config.example.json apps/server/scripts/swarm/swarm.config.json   # then edit it
docker compose cp apps/server/scripts/swarm/swarm.config.json agentes:/tmp/swarm.config.json         # hand it to the container
```

The container is read-only and carries the example, not the file you edited, so the copy is what puts the config where
the script reads it. `/tmp` is a tmpfs: copy it in again after the `agentes` service restarts. These commands run in the
fork's own image (`AGENTES_IMAGE`, see §14 of the runbook); upstream's published image has no `apps/server/scripts/`.

1. **The plan, nothing written.** Reads the config, prints the agents, channels, routines, times and the monthly cap. It
   never opens the database, so it needs no `DATABASE_URL`.

   ```sh
   docker compose exec agentes bun run /app/apps/server/scripts/swarm/provision.ts --config /tmp/swarm.config.json
   ```

2. **Create it.** Run inside the app's container, where `DATABASE_URL` is the app's database:

   ```sh
   docker compose exec agentes bun run /app/apps/server/scripts/swarm/provision.ts --config /tmp/swarm.config.json --apply
   ```

   Running it again is safe: an agent whose handle exists is left alone, a channel whose name exists is reused, and a
   routine with the same name on the same agent is not made twice. Add `--actor someone@example.com` when the
   workspace has no single owner account, and `--org "Workspace name"` when the server has more than one workspace.

3. **Take it down.**

   ```sh
   docker compose exec agentes bun run /app/apps/server/scripts/swarm/provision.ts --config /tmp/swarm.config.json --teardown
   ```

   Agents whose handle the config would make are deleted (their routines first), and the config's channels are
   archived. `--keep-channels` keeps the channels and their history. Nothing outside the plan is touched: no other
   agent, no other channel, no workspace setting, no key.

`--json` prints the same as one object, for a script.

## What it may touch

- Agents whose handle is `<slug>-<role>` or `<slug>-<role>-01`, `-02`, … for the config's roles and counts.
- Channels whose name the config names, and the membership rows of those agents in those channels.
- Routines owned by those agents, with the names the config gives.
- The agent group (sector) named by `swarm.group`, which the agents are filed under.

An agent that already exists with that handle is adopted, not duplicated: its instructions and settings are **not**
rewritten, because a person may have changed them in the app. Delete and recreate it (`--teardown`, then `--apply`) when
the config is the truth.

## The config

| Field | What it does |
| --- | --- |
| `swarm.slug` | The handle prefix of every agent. Two to sixteen characters, lower-case. |
| `swarm.mission` | One sentence the agents read in their instructions. |
| `swarm.timezone` | The zone every routine's times are in. |
| `swarm.maxAgents` | Refuses a config that would make more agents than this (60 by default). |
| `budget.perAgentUsd` | Each agent's monthly cap, unless its role sets one. |
| `budget.totalUsd` | Refuses a config whose agents' caps add up to more than this. |
| `channels[]` | `key`, `name`, `topic`, `visibility`. A key is what roles and routines refer to. |
| `roles[].count` | How many agents of this role: 1 to 40. |
| `roles[].template` | A file under `roles/`; `{{swarmName}}`, `{{mission}}`, `{{roleTitle}}`, `{{handle}}`, `{{index}}`, `{{count}}`, `{{channels}}`, `{{sources}}`, `{{timezone}}` are filled in. |
| `roles[].channels` | The channels it works in, by key. It answers without being mentioned only when `autoReply` is true. |
| `roles[].autonomy` | `costly` (`ask`/`go`), `never` (`pr`, `install`, `long`), `maxUnrequested`, `maxPrsPerHour`, `callAgents` (`all`/`some`/`none`). Defaults are the careful ones: ask, call nobody. |
| `roles[].routines[]` | A scheduled job: `name`, `prompt`, `channel`, `rule` (`freq`, `times`, `byWeekday`), `access` (`read`/`act`), `report` (`when_new`/`always`), and `staggerMinutes`, which shifts each later agent of the role so twenty agents don't fire together. |
| `routinesPaused` | Creates every routine paused: a rehearsal where nothing fires on its own. |

`provision.test.ts` checks a config without a database: handles, stagger, budget arithmetic, and the refusals. Run it
with `bun test apps/server/scripts/swarm`.

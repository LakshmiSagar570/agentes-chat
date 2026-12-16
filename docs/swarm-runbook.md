# Running a 50-agent swarm in agentes.chat

A design and a runbook for a swarm of about fifty agents working on a research project: how they are defined, how work
reaches them, what they may spend, what they may not do without a person, how fifty are stood up and taken down in one
command, what breaks first at that size, and what has to be true on your side before day one.

Written against this repository at `7f18b70`, reading the code rather than the marketing: every claim below names the
file it comes from, so you can check it.

**Status.** The design and the provisioning pack live in the repository, at `apps/server/scripts/swarm/`, on `main`.
Nothing has been created in any workspace. The config parser and the plan are tested, and the test runs in CI with the
server's other tests; the `--apply` and `--teardown` paths call the engine's own functions but have not been run against
a live instance yet, so the first run of them is a rehearsal (§10), not the real thing.

## 1. What an agent is, in this codebase

An agent is a member of the workspace that is not a person (`packages/db/src/schema/agents.ts`). The fields that matter
for a swarm:

| Field | What it decides |
| --- | --- |
| `role`, `instructions` | Its job title and its standing instructions, which go into its system prompt. |
| `model` | A model id from the workspace's provider catalog (`packages/providers/src/catalog.ts`), or `auto`. |
| `ownerUserId` | The person who receives its approval cards and budget alerts. One owner can own all fifty. |
| `monthlyBudgetNanoUsd` | Its cap per UTC calendar month. Null means the workspace default, which is **$50** (`DEFAULT_AGENT_BUDGET_NANO_USD` in `packages/engine/src/usage.ts`). |
| `approvalsLevel` | `always` (ask before every change), `risky` (ask for what is marked sensitive, the default) or `never`. |
| `autonomyBrakes` | The brakes of §5: costly unasked work, parallel unasked runs, pull requests an hour, which agents it may call. |
| `audienceMode` | Who may start a run by talking to it: everyone, named people, or its owner. |
| `mergeRepos` | Repositories it may merge in without a card. Empty for a swarm. |

Three of these — a budget above the workspace default, `approvalsLevel`, and the brakes — can only be set by someone
who manages agents (`packages/engine/src/agents.ts`, `createAgent`). The provisioning script therefore runs as an admin
or the workspace owner.

## 2. The shape of the swarm

Fifty agents in one channel would be noise: the router answers with up to four agents per un-mentioned message, and
fifty sets of instructions in one thread is not a workspace, it is a crowd. The pack uses five roles and five channels,
one per stage of the work, so every claim has a thread and every thread has an owner.

| Role | Count | Channels | Answers unmentioned | May call other agents |
| --- | --- | --- | --- | --- |
| Planner | 1 | `#swarm-plan`, `#swarm-work`, `#swarm-brief` | yes | all |
| Reader | 21 | `#swarm-sources`, `#swarm-work` | no | none |
| Extractor | 18 | `#swarm-work` | no | none |
| Checker | 8 | `#swarm-checks`, `#swarm-work` | no | none |
| Synthesizer | 2 | `#swarm-brief`, `#swarm-checks` | no | none |

Only the planner answers without being mentioned. Every worker answers when its handle is mentioned, which is what a
work order is: a line that starts with a handle. That single rule is what keeps fifty agents from holding a conversation
with each other, and it is also the design's weakest point — a worker that never gets mentioned never works.

**The pipeline.** A work order names one question, one source and one shape of answer. A reader returns a **return
card**: the task, the source with its exact location, up to six claims as exact quotes, a confidence, and what it could
not settle. An extractor turns cards into one table. A checker opens every location a card names and marks each claim
`verified`, `unverified` or `contradicted`; a card with a contradiction fails. A synthesizer writes the one document the
person reads, from passed cards only, and lists what it left out.

The four card formats are in `apps/server/scripts/swarm/roles/`, as instruction templates. They are the pack's real product: the
provisioner only puts them in front of agents.

## 3. How work reaches fifty agents

Three ways, and only three:

1. **A person's message.** One kickoff message in `#swarm-plan` opens a stretch: the work the swarm does on your behalf
   until you next act (`packages/engine/src/stretch.ts`).
2. **Mentions.** The planner's work orders mention handles; each mention starts that agent's run.
3. **Routines.** A schedule (`freq`, `times`, `byWeekday`), an event (a pull request, a new task, an incoming email), a
   webhook, or a connector's event (`packages/engine/src/routines.ts`, `RoutineTriggerInput`).

Routines have hard edges worth knowing before designing around them:

- **20 active routines per agent** (`MAX_ACTIVE_ROUTINES`), and a routine that starts runs may not fire more often than
  **every 15 minutes** (`MIN_ROUTINE_INTERVAL_MS`).
- A routine's report must land in a channel its agent is already in (`checkTarget`), which is why the provisioner adds
  memberships before routines.
- `access: read` means it looks and reports; `access: act` means it may also change things, still asking before anything
  a connector marks sensitive. **Every routine in the pack is `read`.** Change one to `act` deliberately, one at a time.
- `report: when_new` posts only when there is news; `always` posts every run. Twenty-one readers on `always` is
  twenty-one messages a day you will stop reading.

A swarm of fifty is therefore driven in **batches**, not by a firehose: the planner hands out at most ten orders, waits
for ten cards, then the next ten. That is not a workaround for a missing feature; it is what the caps in §7 make
sensible.

## 4. Approval gates

An approval is bound to the exact action it names: a hash of the tool, scope, connection and parameters, so the thing
that runs is the thing that was approved, once (`packages/db/src/schema/runtime.ts`, `approvals`). Who decides: the
agent's owner and the workspace's admins.

What asks by default, at `approvalsLevel: risky`:

- anything a connector's catalog marks sensitive (a write, a send, a delete), and a tool whose name says it destroys;
- merges, deploys and rollbacks;
- sending mail from a connected mailbox (asks by default);
- anything at all, if the agent is set to `always`.

What does not ask: reading what it was given, posting in its channels, and spending its budget. Those are governed by
grants, membership and the budget, not by cards.

At fifty agents the risk is not a leak, it is **the flood**: fifty agents asking for permission is fifty cards a day and
you stop reading them, which is worse than no gates at all. The pack's answer, in order of importance:

1. Workers get `never: ["pr", "install"]` and `costly: "ask"`: they cannot open a pull request or install anything
   unasked, whatever else they are asked to do.
2. Workers get no connector write scopes. Grant read scopes only, and the cards that could flood do not exist.
3. Every routine is `read`.
4. Only the planner and the synthesizers may call other agents; workers may call nobody.
5. `approvalsLevel: risky` everywhere, not `always`. Reserve `always` for a new role you are still testing, for one
   agent, for a day.

## 5. Autonomy brakes, and why a swarm needs them

The brakes (`packages/engine/src/autonomy-settings.ts`, ADR 0131) bound what an agent may start that nobody asked for.
The defaults are open: costly work goes ahead, any agent may call any other, two unasked runs at once, three pull
requests an hour. For fifty agents the pack narrows them:

| Setting | Pack's value | Why |
| --- | --- | --- |
| `costly` | `ask` | A pull request or a package install nobody asked for becomes a proposal, not an action. |
| `never` | `["pr", "install"]` for workers | Even a proposal is work you did not ask for; a swarm should not be able to open pull requests at all. |
| `maxUnrequested` | 1 (workers), 2 (checkers, synthesizers), 4 (planner) | How many runs of its own it may have at once. |
| `maxPrsPerHour` | 0 | No pull requests an hour, at all. |
| `callAgents` | `none` for workers | A swarm whose members wake each other never stops. |
| `project` | the swarm's slug | Agents of another project do not call these unless allowed. |

## 6. The stretch: the real ceiling on a fan-out

This is the limit that surprises people, so it is worth its own section. A **stretch** is the work agents do on their
own since a person last acted on it (`packages/engine/src/stretch.ts`):

```
STRETCH = { runs: 50, unattendedRuns: 10, budgetShare: 0.2 }
```

- At most **50 runs** in one stretch, and at most **10** of them unattended (nobody asked for that work directly).
- Each agent may spend at most **20%** of its monthly budget inside one stretch.
- Past either, the wake-up is held and **one card** says why, with a **Continuar** button. Waiting costs nothing.

Read that as a design instruction: a fan-out of fifty from one routine is refused at ten. What works is a **person's
message** opening the stretch (fifty runs of work you asked for), then batches of ten, and a person clicking Continuar
when a batch legitimately needs more. `AGENT_MAX_HOPS` is a further backstop on how far agent-to-agent messages travel
at all.

## 7. What breaks first at fifty

Ordered by how soon you will hit it on a 4 GB, 2 vCPU box.

| What | The limit, where it is | What you see | What to do |
| --- | --- | --- | --- |
| Job slots | `OUTBOX_MAX_IN_FLIGHT` default **48** (12 of them quick), `OUTBOX_MAX_PER_WORKSPACE` a quarter of a lane (`packages/config/src/schema.ts`) | Runs queue; a routine's burst waits behind other runs | Stagger routine times (the pack does, `staggerMinutes`); add a second process with `SERVER_ROLE=worker`; keep `DATABASE_POOL_MAX` at 20 or more |
| The shared computer | One turn at a time per computer; 0.6 GB per turn, 1.5 GB floor, 3 s between asks (`packages/engine/src/computer-queue.ts`) | Agents needing Claude Code, Codex or the browser wait in a line | Fifty agents on one box is not fifty parallel computer users. Use the API brain for readers and extractors; reserve the computer for the few that need it |
| The stretch | 50 runs, 10 unattended, 20% of budget (§6) | A card with Continuar instead of fifty runs | A person's kickoff message; batches of ten |
| Routines | 20 per agent, 15 minutes minimum interval | A routine refused, or a schedule you expected that never fires | One or two routines per agent, staggered |
| Budget | $50 default per agent, per UTC calendar month; only an admin may go above it | Its work pauses near the cap and the people who manage it are told; it picks up when the budget is back | Set caps per role (§8) and read the meter |
| Approvals | One owner receives every card | A wall of cards | §4: read scopes, read routines, `risky` not `always` |
| The model provider | The provider's own rate limits, not this code | 429s, retries, slow runs | Cheaper models for the many, the good model for the few; raise the provider tier if it is real work |
| The sidebar | No limit, only clutter | Fifty agents between you and the people | The pack files them under one agent group (sector) |
| The router | Up to four agents answer an un-mentioned message (`README.md`) | Four answers to one question | Only the planner answers unmentioned |

## 8. Cost, with the arithmetic

Every model call is budgeted and recorded per agent. The catalog's prices are in nano-USD per token
(`packages/providers/src/catalog.ts`), so a run's cost is `tokens_in × price_in + tokens_out × price_out`, in
billionths of a dollar.

| Model | Per million in | Per million out |
| --- | --- | --- |
| Claude Sonnet 5.5 | $2.00 | $10.00 |
| Claude Haiku 5.5 | $0.10 | $0.50 |
| Gemini 3.5 Flash-Lite | $0.30 | $2.50 |
| DeepSeek Flash | $0.30 | $1.20 |

One run of each role, assuming 30k tokens in and 2k out for a reader, 40k/4k for an extractor, 45k/2k for a checker,
80k/8k for a synthesizer:

| Role | Sonnet 5.5 | Haiku 5.5 |
| --- | --- | --- |
| Reader | $0.08 | $0.004 |
| Extractor | $0.12 | $0.006 |
| Checker | $0.11 | $0.02 |
| Synthesizer | $0.24 | $0.06 |
| Planner | $0.09 | $0.02 |

Fifty agents, three runs each a day, everything on Sonnet 5.5: about **$16 a day**. Readers and extractors on Haiku 5.5
and the rest on Sonnet: about **$5 a day**. That is the shape of the decision, and the per-role `model` field in the
config is where you make it.

The caps are what you actually spend: the example config's caps add up to **$175 a month**, which at $5 a day is about
35 working days, and at $16 a day is eleven. A swarm that hits its caps pauses and tells you, rather than running up a
bill. Set the caps to the money you are willing to lose, not to the money you hope to spend.

## 9. Provisioning fifty agents, and taking them down

One config file, one command, both in `apps/server/scripts/swarm/`:

```sh
cp apps/server/scripts/swarm/swarm.config.example.json apps/server/scripts/swarm/swarm.config.json     # edit: mission, counts, models, caps
docker compose cp apps/server/scripts/swarm/swarm.config.json agentes:/tmp/swarm.config.json            # hand it to the container
docker compose exec agentes bun run /app/apps/server/scripts/swarm/provision.ts --config /tmp/swarm.config.json            # the plan
docker compose exec agentes bun run /app/apps/server/scripts/swarm/provision.ts --config /tmp/swarm.config.json --apply    # create
docker compose exec agentes bun run /app/apps/server/scripts/swarm/provision.ts --config /tmp/swarm.config.json --teardown # remove
```

The config is a file on the host, and the app's container is read-only with the example baked in, not the file he
edits, so `docker compose cp` is what puts it where the script can read it. `/tmp` is the container's tmpfs: after a
restart of the `agentes` service, copy it in again before the next run. The plan needs no `DATABASE_URL`; `--apply`
and `--teardown` read it from the app's environment, which `docker compose exec` supplies.

This runs in his fork's image. Upstream's published image does not contain `apps/server/scripts/swarm/`; §14 has the
three lines of `.env` that point compose at the fork's own builds.

- **Idempotent.** An agent whose handle exists is left alone, a channel whose name exists is reused, a routine with the
  same name on the same agent is not made twice. Running `--apply` again after a failure fixes what failed.
- **Bounded.** It touches only the handles the config would make (`swarm-reader-01` …), the channels it names, the
  routines those agents own, and the group it names. No other agent, no other channel, no setting, no key.
- **Audited.** Every creation goes through the engine, as the person named by `--actor`, so it is in the audit log like
  any other change.
- **Not a rewrite.** It will not change an existing agent's instructions; a person may have edited them in the app.
  `--teardown` then `--apply` is the honest way to make the config the truth again.
- **No live events.** The script publishes nothing to the app's sockets: an open browser tab shows the swarm after a
  reload.

Deleting an agent keeps a tombstone (its messages, runs, usage and audit stay), which is what makes a teardown safe to
run and its history readable afterwards (`packages/engine/src/agent-deletion.ts`).

## 10. Before the day: how to simulate it

The point of a rehearsal is to find the queueing and the cost before they are attached to a real project. Five stages,
each one cheap to undo:

**Stage 0 — the plan, nothing written.** `provision.ts` with no flags prints every agent, its budget, its channels, its
routine times and the monthly cap. Five minutes, no database writes, no workspace change.

**Stage 1 — five agents, a public corpus.** One planner, two readers, one checker, one synthesizer
(`count` fields, `routinesPaused: true`). Point the readers at three public documents you already know the answers to
(a paper, a spec, a repository's README). Paste one kickoff message in `#swarm-plan` naming the three. Watch: does a
card come back with locations, does the checker open them, does the brief list what it left out. Measure: tokens and
cost per run from the workspace's usage page.

**Stage 2 — ten agents, two batches.** Add extractors. Hand out five orders, then five more before the first five
return. Watch the queue: runs waiting for a slot, the computer's line if any agent uses it.

**Stage 3 — fifty agents, routines still paused.** `--apply` the full config. Hand out **one batch of ten** orders. The
question this stage answers is not "does it work" but "what does a day of this cost, and how long does a batch take".

**Stage 4 — one routine, not fifty.** Resume the planner's morning board only. One run a day, one message, no burst.
Then, if that is calm, the readers' sweep with `staggerMinutes: 3` (the example config already has it: twenty-one
readers spread from 09:20 to 10:20).

**Stage 5 — a full day with a real slice of the project.** Still on public material. This is the day you learn whether
the caps are right, because the caps are what will stop you, not the model.

Between stages: `--teardown --keep-channels` keeps the history and removes the agents; a clean `--teardown` removes
both. Cost of a rehearsal at these sizes is cents, not dollars.

What to watch, in order: the **budget meter** per agent, **runs waiting** (a queue that never drains means the slots or
the computer are the constraint), the **stretch card** with Continuar (that is the ten-unattended limit doing its job),
and the **checker's fail rate** (a checker that passes everything is not checking).

## 11. Your side: accounts, access, and what must be true first

The swarm runs in a workspace, on a server, with the workspace's connected accounts. That sentence has consequences
worth being blunt about.

**There is no per-agent Google identity here.** Agents act through the workspace's connected apps: an MCP server the
workspace connects once (Drive, Docs, Sheets, Calendar and others through Composio), a mailbox it connects (Gmail or
Outlook through Composio, or IMAP/SMTP), with each agent getting only the scopes granted to it (`README.md`,
"Connectors"). Fifty agents therefore share **one** Google account's quota, one audit trail, and one set of permissions.
Fifty *separate* Google accounts would mean fifty OAuth grants, fifty sets of credentials to hold, and an app asking
Google for that much automation — not something to attempt on a work project, and not something this codebase is built
for.

**Sign-in approvals are yours, in your browser.** The approval cards described in §4 are inside agentes.chat. Google's
own "verify it's you" prompts happen in a browser session, once per account, and nothing here can answer them for you.
Budget an hour on day one for signing the workspace into the accounts you actually want it to read.

**What must be true before 28 December:**

1. A server the swarm can live on, reachable by you: a small VPS (2 vCPU, 4 GB, 20 GB is the documented starting point,
   `SELF_HOSTING.md`) or a machine you control. The workspace has to be up when you are not.
2. A model key with a spending limit set at the provider, not only in agentes.chat. The caps here stop the agents; the
   provider's limit stops a mistake.
3. The accounts listed, with read access only, and the folders named. Decide now which Drive folder the readers may
   open, and that everything outside it is out of bounds in the instructions.
4. A decision on what the project material may be. NRSC will have its own rules about where project documents can live
   and which tools may read them; a self-hosted server on your own VPS is a different place from their network. Until
   that is answered, rehearse on public material only (§10), which is also the better rehearsal.
5. A laptop that will run Docker and a tunnel, if you intend to work on the move. Many work laptops will not.
6. One owner account for the workspace, so the approval cards land in one inbox you actually read.
7. The kickoff message written before the meeting, not during it: one paragraph, the three sources, the shape of the
   answer you want.

## 12. What this pack does not do, and what it will not fix

- **It does not verify anything by itself.** The checker is an agent; its verdict is another claim. The strongest
  verification in the pipeline is that every claim carries a location a person can open in one click. Add a
  deterministic check where you can: a script that recomputes a table's arithmetic beats a checker reading it.
- **It does not deduplicate across cards.** Two readers on overlapping slices will report the same quote twice. One
  thread per source, and the synthesizer's "left out" list, are the mitigation.
- **It does not give you fifty parallel computer users.** The shared computer serves one turn at a time (§7).
- **It does not make fifty agents cheap.** §8 is the arithmetic; the caps are the only thing between you and the bill.
- **It has not been run against a live instance.** The config parsing, the plan, the refusals and the stagger are
  tested (`bun test apps/server/scripts/swarm`); `--apply` and `--teardown` call the engine's functions with the same arguments the
  app's own routes pass, but their first real run is Stage 1 above.

## 13. This fork's housekeeping

The fork inherits everything upstream runs on GitHub, and four of those workflows are upstream's own maintenance,
not this fork's business. They are gated to `agentes-chat/agentes-chat` with an `if:` on the job, so on this fork
their runs finish green with the job skipped instead of failing every day:

| Workflow | What failed on the fork | Why the fork does not run it |
| --- | --- | --- |
| CLI pins (daily) | `pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests` | It pushes a branch and opens a pull request, which needs the repository to allow a workflow's token to create pull requests; the pins belong to upstream's build. |
| Geometry baseline (weekly) | The prune run exits 1 by design, then its pull-request step fails on the same permission | Its output is a pull request against upstream's baseline. |
| Desktop bench (weekly) | `failed to decode secret key: incorrect updater private key password` | The desktop bundle signs the updater with upstream's key (`TAURI_SIGNING_PRIVATE_KEY`), which a fork does not hold. |
| CLA (on pull requests) | `GitHub restricts pull_request_target on public repositories by default` | The agreement is between AGENTESCHAT, LLC and outside contributors; on a fork the bot would ask the fork's owner to sign it for their own pull requests. The trigger is removed here, not the job. |

CI itself is untouched and is the workflow that matters: it runs on every pull request and every push to `main`, and
it is what a change to this fork should pass. Two consequences of the edits above:

- A sync from upstream conflicts in those four files. Take upstream's version and re-apply the guards (each is an
  `if:` line plus a comment), or take this fork's version and lose the guards until the next edit.
- The CLI pins workflow pushed a branch before it failed. `cli-pins/YYYY-MM-DD` branches from those failed runs are
  safe to delete: each run force-pushes its own day's branch, and nothing merges them on a fork.

## 14. The Oracle box, concretely

The Always Free Ampere shape (up to 4 OCPU, 24 GB, arm64) is more machine than the documented floor (2 vCPU, 4 GB,
`SELF_HOSTING.md`), and the images the compose file pins are multi-arch: `pgvector/pgvector`, `tailscale/tailscale`,
`caddy`, and the app, backup and speech images all publish `linux/arm64`, so they pull and run on Ampere.

One exception, and it is the one worth knowing before it bites at 11 p.m.: the `embeddings` profile's image,
`ghcr.io/huggingface/text-embeddings-inference:cpu-1.9.4`, is **x86-64 only**. On Ampere that profile cannot start
(`no matching manifest for linux/arm64`). Leave `embeddings` out of `COMPOSE_PROFILES` there and point the app at a
hosted embeddings API instead, which is what these six lines in `.env` do:

```sh
COMPOSE_PROFILES=tailscale                     # no embeddings profile: this box cannot run it
EMBEDDINGS_PROVIDER=openai                     # "openai" means any OpenAI-compatible server
EMBEDDINGS_URL=https://api.deepinfra.com/v1/openai
EMBEDDINGS_API_KEY=...                         # DeepInfra's key
EMBEDDING_MODEL=Qwen/Qwen3-Embedding-0.6B      # the default for this provider
EMBEDDINGS_QUERY_TIMEOUT_MS=3000
```

That is the same model the local profile would have served, on DeepInfra's hardware, at **$0.010 per million
tokens** (their model page, 2026-12-16). What gets embedded by default is memory items only (`EMBEDDINGS_KINDS`
unset), written by the agents as they work: a four-month project at this size is tens of thousands of items, a few
tens of millions of tokens, so **under a dollar** for the whole run. Voyage AI and OpenAI are the other two
providers the app speaks (`EMBEDDINGS_PROVIDER=voyage` with `VOYAGE_API_KEY`, or `openai` with OpenAI's own URL);
either works the same way. Without any provider, search is full-text and everything else runs.

### The images he pulls

`docker-compose.yml` defaults every image to upstream's: `ghcr.io/agentes-chat/agentes:latest`. That image is not this
code and does not contain `apps/server/scripts/swarm/`, so provisioning would fail there on a missing file. His fork
builds and publishes its own on every push to `main`, for amd64 and arm64 both, under the tags `edge` and `sha-<commit>`
(a fork has no `latest` tag; `edge` is the one that moves). Three lines in `.env`:

```sh
AGENTES_IMAGE=ghcr.io/lakshmisagar570/agentes:edge
AGENTES_BACKUP_IMAGE=ghcr.io/lakshmisagar570/backup:edge
AGENTES_SPEECH_IMAGE=ghcr.io/lakshmisagar570/speech:edge
```

The packages are public, so `docker compose pull` needs no `docker login`. Pin `sha-e1108f0…` instead of `edge` when he
wants the build that passed CI on the day, rather than whatever `main` held last.

Two more Oracle specifics, since they cost an evening otherwise:

- Use the `tailscale` profile rather than `https`. Nothing is exposed to the internet, which is the right shape for a
  workspace holding his Google connection.
- OCI's Ubuntu images block every port but SSH in `iptables` as well as in the VCN security list. If something must be
  reachable, both have to allow it. For the tailscale profile neither is needed.
- An Always Free instance can be reclaimed when it looks idle. A nightly backup (`backup` profile, `S3_*` in `.env`)
  is the answer, not a hope.

CI's image jobs were the fifth thing red on the fork: `Image (amd64)` and `Image (arm64)` failed on every push to
`main` with `denied: permission_denied: The requested installation does not exist`, because the workflow pushed to
`ghcr.io/agentes-chat/*`, upstream's namespace, which a fork's token cannot write to. Those three names now follow
`github.repository_owner`, so upstream publishes exactly where it always did and a fork publishes to its own
namespace instead of failing. A pull request never runs them (they are gated on a push), so only a push to `main`
shows them green.

A fork whose owner name carries capitals (this one: `LakshmiSagar570`) meets a second error on the way,
`invalid reference format: repository name must be lowercase`, because a registry reference is lowercase-only.
The names are therefore built in a `prepare` job that lowercases `github.repository_owner` once, and `build` and
`publish` read them from its output rather than from the env at the top of the file.

# Brain: architecture

How the model in [model.md](model.md) is built. This is the build contract: code follows
it, and it changes in the same commit as the code. Anything not needed by model.md does
not exist.

Rules for all code: no backward compatibility, no migration code (the operator's index step of
section 1 adds indexes and nothing else), no feature flags for old behaviour. A test exists only if it checks behaviour named in model.md or here.
The previous implementation is in git under the tag `pre-simplification-2026-11-16`; copy a
piece only when this document names what it is for, and strip what the model does not use.

The whole picture on one page: [diagrams/png/d01-architecture-brain-light.png](diagrams/png/d01-architecture-brain-light.png)
(dark: `-dark.png`; vector: `diagrams/svg/`). Its badges are the section numbers below. It is drawn by
`docs/diagrams/src/d01-architecture.js` (`cd docs/diagrams && npm install && node src/build.js`).

## 1. Layout

```
packages/contracts/src/   shared types and zod schemas (the only shared package)
  files.ts      brain.toml, agent.toml, tool.toml, Play: zod schemas + parsed types
  api.ts        commands and queries: name, input schema, output type, minimum role
  protocol.ts   runner <-> governor wire types (JobOffer, events, receipts)
  runner-schemas.ts  what the Governor takes from a runner, checked against protocol.ts when compiled
  launcher.ts   runner <-> launcher wire types
  engines.ts    the engine names and the model API each speaks
  env.ts        every environment variable; docs/environment.md is written from it (pnpm docs:gen)
  validate.ts   the one check of a value against a JSON Schema (a subpath of its own: the web app does not carry it)
  audit-chain.ts hash.ts run-receipt.ts   pure
  live.ts       which queries read one workspace only (what a change makes a page read again)
  slug.ts packs.ts plugin.ts okf.ts limits.ts resources.ts cron.ts media.ts   shared rules: addresses, pack pins and
                layout, plugin.json, memory concepts, limits, sandbox sizes, schedules, file types
  ports.ts store-token.ts git-auth.ts index.ts   engine port, git store tokens, git authorization, the entry
apps/governor/src/
  main.ts  app.ts (HTTP)  db.ts (SQLite + schema.sql)  events.ts (append + audit chain)
  revisions.ts (what changed in the database since the start)  lately.ts (answers asked for once a minute)
  sql.ts       the SQL fragments both the Governor and its reading worker use; it imports nothing
  reader/      the worker thread, with read-only connections of its own, that does the reads that grow with history
  access.ts (who sees a workspace, as what)  body-limit.ts (a request's body, capped and strict)  ids.ts  log.ts
  dispatch.ts  commands and queries: input, role, idempotency, one transaction
  auth/        sign-in (better-auth), members, roles, users, groups, invitations, API tokens, mail
  workspace/   folders, TOML loading, validation, skills, packs and pack import, platform workspaces,
               git commits and push, snapshots
  tasks/       rows.ts (tasks and attempts as rows and what is read of them), store.ts (their changes, which stand on
               it and never the other way), Plays to tasks, orchestrator, checks, notes, priorities, queue order,
               triggers, checkpoints, healing, learning, superseded goals, Home's overview, Insights
  attempts/    claim, offer, context (what an attempt is given), lease, completion, runner registry, placement,
               model gateway
  trust/       approvals, standing approvals, usage ledger, audit service, artifacts (CAS), secrets, retention, proofs
  tools/       Brain-run tools (task.*, memory.*, git.open-pr, message.send, workspace.fix, platform.*), reused results
  integrations/ git + pull requests, GitHub webhooks, Teams, the outgoing webhook
  memory/      search index, proposals
  health/      runners, model reachability, backups, metrics
apps/runner/   takes attempts and runs engines and tool scripts in working copies
apps/launcher/ starts the sandboxes, with the working-copy mount, and runs the operator's host commands; the one part that uses Docker
apps/store/    the git store: `git http-backend` behind a signed-token check; a process of its own that never talks to the Governor (section 8)
apps/mcp/      the MCP server for a person's own Claude (section 12): stdio, talks to a live Brain over the API
apps/web/src/  the web app (section 10)
scripts/       brain.ts (`pnpm brain`: start, stop, status, logs, runner, backup, restore, audit-verify, check,
               mcp-tools), bundle.mjs (the processes' bundles), gen-docs.ts and generated-docs.ts (`pnpm docs:gen`:
               docs/environment.md, docs/openapi.json and docs/schemas/), openapi.ts, pack-check.ts (`pnpm brain check`),
               mcp-tools.ts (`pnpm brain mcp-tools`), complexity.mjs and resources.mjs with resources/ (the budgets,
               section 11), bench-resources.ts, bench-gateway.ts, bench-real.ts and bench/ (measurements; bench/suites/
               holds the example suite of the real-work benchmark), with-tmpdir.mjs,
               build-sandbox-images.sh, playground.ts (`pnpm playground`), deliver-packs.ts (`pnpm packs:deliver`),
               brain-client.ts (the operator scripts' API client), deploy-demo.sh, and the operator's commands
               (`pnpm ops`, below): ops.sh, ops.ts, schema-indexes.ts, on-host.sh
deploy/        the sandbox images; demo/ (the demo host's compose file, maintenance page, backup scripts and units)
packs/         base, software-factory, sre, platform, customer-operations, documents, presales, data-engineering,
               frontend-qa, security, modernization, ai-factory
tests/         unit/ (pure), core/ (governor + fixture runner in-process), runner/ (the runner against a fake
               Governor), e2e/ (real runner and Governor), browser/, fixtures/
```

One Governor process serves the API and the built web app. State is one SQLite file,
`<data>/brain.db`, plus `<data>/cas/` (content-addressed bytes) and
`<data>/workspaces/<slug>/` (the workspace folders, each a git repository managed with
isomorphic-git), `<data>/instance.key` (encrypts secrets, keys the digests of tokens)
and `<data>/audit/` (the audit signing key). It also holds `<data>/released/` (released packs),
`<data>/store.key` and `store.pub` (sign and check git store tokens), `<data>/setup.token` until
setup is done and `<data>/backup.marker` after a backup. There is no organization level and no
per-workspace database.

There is no separate command-line program. `pnpm brain start` runs one Brain on a machine: it builds the web
app when it is stale, starts the Governor on `~/.local/share/brain/data` and port 3100, the git store on port
3110, the launcher and the egress proxy when Docker answers, and one runner, which enrols by itself (section 6). `BRAIN_PROFILE=fixture` runs every agent on
the fixture engine instead, with no Docker and no model. `scripts/brain.ts` lists the commands and
`docs/environment.md` the environment; `Dockerfile` is the Governor alone, serving the built web app, for a host that runs it in a container.

**Bundles.** An installation runs each process from one file, made by `scripts/bundle.mjs` (esbuild) into
`apps/<part>/dist/main.mjs`: its code and libraries, minified with names kept, zod's messages in English only. Beside it
are the files the code reads there (`schema.sql` and `auth/auth.sql` for the Governor, `mcp-client.sh` and
`mcp-relay.mjs` for the runner), and the Governor's reading thread is a second bundle, `boot.mjs`. Installed packages
stay beside it only where they must: the database driver (`better-sqlite3`), and the engines' libraries, which start
programs from their own folders. `pnpm brain start` and `pnpm brain runner` bundle before they start (never over a part
that runs, whose reading thread is loaded from its bundle later), the Governor's image
bundles as it is built and holds nothing but the bundle, the web app, the packs and the driver, and the demo deploy
bundles the host's three services after installing. Development and the tests run the TypeScript sources with tsx.
Every bundle is started with the flags `scripts/bundle.mjs` names, so that it holds little memory: a 1 MB young
generation, V8 choosing size over speed, one thread for its collector, no baseline compiler (`--no-sparkplug`), and the C library set to one memory pool
(`MALLOC_ARENA_MAX=1`) and to take a block of 128 KB or more from the system and give it back when it is freed
(`MALLOC_MMAP_THRESHOLD_`, `MALLOC_TRIM_THRESHOLD_`, `MALLOC_TOP_PAD_`), so that memory a burst of work used goes back.
The Governor's image loads jemalloc in place of the C library's allocator instead of those settings (section 11)
(`tests/e2e/bundle.test.ts` holds the image and the demo's units to them). The Governor's connection keeps at most 4 MB
of the database, each of the reading thread's 2 MB; the system's cache of the file holds the rest.

**Operator commands** (`pnpm ops`, `scripts/ops.sh`). What a deploy depends on is in the repository. The host and the accounts come
from the environment, or from a dotenv file named by `BRAIN_OPS_ENV_FILE` (no default); nothing of an instance is in the repository:
`BRAIN_DEPLOY_HOST`, `BRAIN_DEPLOY_PORT`, `BRAIN_DEPLOY_USER`, `BRAIN_DEPLOY_DIR` and `BRAIN_DEMO_DOMAIN` are required, and a run without
one stops (a dry run prints stand-ins). `pnpm brain` stays
the one Brain on this machine; `pnpm ops` is for a Brain elsewhere.

- `check` signs in at `BRAIN_URL` as `BRAIN_ADMIN_EMAIL` (`BRAIN_ADMIN_PASSWORD`) and says, for every workspace the account sees (Home's
  overview: an instance admin who is no member of a workspace does not see it), its readiness blockers and warnings, the inbox's count by
  kind, the goals running and needing a person, and the attempts running and waiting. It ends with 1 when any workspace has a blocker.
- `memory` reads the Governor's resident memory against its budget from Health (`resources`, instance admins only); 1 when over.
- `backup [--fetch <folder>]` runs `pnpm brain backup` on the host into `<dir>/backups/`, and copies the archive here with `--fetch`.
- `remote <script>` runs a script on the host. Both go through `scripts/on-host.sh`, which `deploy-demo.sh` uses for every step:
  ssh to `BRAIN_DEPLOY_USER@BRAIN_DEPLOY_HOST` on `BRAIN_DEPLOY_PORT`, the script sent on standard input as one group after a prelude
  that sets `REMOTE_DIR` (`BRAIN_DEPLOY_DIR`), `DOMAIN` (`BRAIN_DEMO_DOMAIN`), `DEPLOY_USER` and `as_root`, which gives
  `BRAIN_DEPLOY_SUDO_PASSWORD` to `sudo` on its standard input, so the password is never in a command line or a file. `--dry-run`
  prints the script and connects to nothing.
- `indexes` is the one schema step there is (`scripts/schema-indexes.ts`), for a commit whose schema adds indexes and changes nothing
  else. `indexes plan` compares what a database holds (`sqlite_master` and its digest, as JSON) with a fresh database of the schema in
  memory, statement by statement with comments and runs of spaces left out: the same digest is "the same"; indexes the database lacks,
  and nothing else different, is "indexes" (exit 3); any other difference, an index of the same name made otherwise included, is refused.
  `indexes apply` (on `BRAIN_DATA_DIR`, else `<BRAIN_HOME>/data`) refuses while any process has the database, its log or its shared
  memory open (seen in `/proc`, and by taking SQLite's exclusive lock, which it then keeps), backs the database up with SQLite's backup
  API (`--backup <file>`, never over a file that is there), and in one transaction adds the indexes and sets `instance.schema_digest`
  to the digest `openDb` computes (`schemaDigest` in `db.ts`); the transaction commits only when the database then has exactly the
  objects of the fresh one, every table the rows it had, and `integrity_check` passes. A database of the schema already is left as it
  is, with no backup, so a second run changes nothing. Any other change of the schema still means starting over or a hand upgrade.

The demo deploy reads the host's database before it stops anything and plans with the commit's schema: it stops there, the old stack
untouched, unless the plan is the same or indexes; with indexes it stops the Governor, applies (on failure it starts the earlier
Governor again and stops), then starts the new one. At the end it delivers the packs, runs `check` and `memory` with the same admin
account, and prints one summary, also when it stopped early, with the step it stopped at. A call of `brain-client.ts` that fails on the
connection (it timed out, was refused or reset, or the proxy answered 502 to 504) is tried again after 5, 10 and 20 seconds, a command
with the same idempotency key, so the Governor makes it once; an answer of Brain that refuses is never tried again.

**The real-work benchmark** (`pnpm bench:real <suite.toml> [--out bench] [--poll 15]`, `scripts/bench-real.ts` and
`scripts/bench/real.ts`). Everything else is measured with the fixture engine; this measures Brain on real work with a real model. A
**suite** is a TOML file: its `name`, the `workspace` it runs in (id or address), the `[[project]]` tables it works on (as in
`brain.toml`), and 1 to 30 `[[task]]` entries with the fields of an evaluation case a real run uses: `goal`, `commits` (each project it
works on at a full commit: the same code every week), `repeat`, `minutes` (default 120) and `[task.expect]` with `acceptance`,
`constraints`, `deliverables`, `verify` (`{ command, project }`), `max_tokens` and `max_usd` (required). `scripts/bench/suites/example.toml`
is three tasks on public repositories; an operator's own suite holds the 20 to 30 tasks the work is really about. Before each goal the
bench writes into the workspace's `brain.toml` the suite's projects (read-only, so no pull request is opened, with no credential; each
verified by its own commands and the task's), `goal_spend_usd`/`goal_tokens` from the task, `[healing]` and `[learning]` off (Brain is
measured without self-repair or learning: no heal or learning goal spends outside the caps or changes the agents between two tasks of one
run), and `daily_spend_usd` set to what the workspace spent today and what the caps leave (never above a lower cap the admin set), so Brain
itself refuses a run past them whatever the bench sees; when the run ends, however it ends, it writes the workspace's `brain.toml` back as
it found it. It then starts the goal with `task.create`
(`goal`, `outcome`, `commits`): a goal like any other, planned, checked, and asking people what it asks them. It signs in as
`BRAIN_ADMIN_EMAIL` (`BRAIN_ADMIN_PASSWORD`) at `BRAIN_URL`, an admin of the workspace.

It refuses to start without `BRAIN_BENCH_MONTHLY_USD` and `BRAIN_BENCH_RUN_USD` (USD above 0, the run's not above the month's): no
default. The month is the sum of the reports of this UTC month in the output folder, whatever their suite, or what Brain says the
workspace spent this UTC month (`usage.summary`) when that is more: a run cut short, or reports kept in another folder, are counted.
SIGINT or SIGTERM, or an error under a goal, stops the goal under way, counts what it spent, saves the report as partial
(`interrupted`) and writes `brain.toml` back; a second signal leaves at once. A goal starts only when what
both caps leave covers its task's `max_usd`; while it runs the bench reads it every `--poll` seconds and stops it (`task.stop`) when the
run or the month reaches its cap, when it reaches its own `max_usd`, after its `minutes` (counted by a clock that stands still while the bench's machine sleeps: `sleptMs` and a line of the
report say when it did, as the goal's times then say nothing), or when it used a model with no price (no cap
can hold then). A cap reached, or no price, ends the run: the report is **partial** and names the tasks not run. Goals run one at a
time. Per goal the report keeps what the record says: verified as the outcome measures read it (the proof says verified and no call
with an effect is open), attempts (runs that started), cost, wall time, and the proof's People row: decisions asked and minutes
waited. It writes `<out>/real-<suite>-<day>.json` after every goal (so a run cut short says what it spent) and a short Markdown report
with the headline (verified goals per person-minute waited, success rate, cost per verified goal), each beside the suite's previous
report, and what changed per task. It ends with 1 when the run is partial. A goal the bench stopped (a cap, its minutes) counts in the
report as attempted and not verified; Insights reads it as stopped by a person, withdrawn, so the two success rates differ when that happens. `tests/core/bench-real.test.ts` runs it on the fixture
engine; nothing in the repository runs it against a paid model.

**Every week** is a line the operator adds to the crontab of a machine that has the checkout and the account in its environment
(nothing runs it by default):

```
# m h dom mon dow   the real-work benchmark, Mondays at 06:00 UTC
0 6 * * 1  cd /path/to/brain && set -a && . "$HOME/.config/brain-bench.env" && set +a && pnpm bench:real my-suite.toml >> bench/cron.log 2>&1
```

**A refusal at start** (`contracts/src/startup.ts`). A process that cannot start prints two lines on its error output
and ends with 1: `<who> did not start: <what is wrong>.` and `What to do: <it>`, never its own source or a trace. So it
is with a database another schema made (kept, not opened) or one that is damaged, a port or an address that cannot be
listened on, a folder or file that cannot be used, a key file that is wrong (`instance.key`, `store.key`, the store's
public key, the runner's key and credential), a setting that is missing or no port, number, address, engine or group,
a host command file that cannot be read, an image pin that names no sandbox image (its image would run unpinned), and a
runner that is not enrolled, whose token or identity the Governor refuses, or whose Governor does not answer. Only an error nobody expected adds a few frames saying where it happened.
The git store starts without its public key file and says so, as the Governor writes it at its first start. `pnpm brain
start` checks its own ports first, waits for each process it starts to say it has, and where one does not, prints what
that process said in this start and ends with 1; what did start goes on until `pnpm brain stop`. `start`, `stop` and `restore` refuse, in two lines, a Brain whose processes another checkout started (read from the process's working folder or command line), so a git worktree never stops the main checkout's Brain; `BRAIN_HOME` set explicitly or `--force` allows it, and `status` says where each part came from.

## 2. Workspace folder to snapshot

- `workspace/load.ts` reads the files of a folder (its HEAD commit, or the folder as a change would leave it): parses TOML (`smol-toml`),
  validates every file with the zod schemas in `files.ts`, resolves packs (a workspace
  file replaces a pack file of the same path), and checks references: every tool an
  agent names exists; every step's `agent`, `review_by`, `judge` exists; `after` names
  earlier steps and has no cycle; `review_by` and `judge` differ from the step's `agent`;
  an agent's `model` names a `[[model]]`; a standing approval names an existing tool;
  `secret:` references are well formed. A step that reads `steps.<id>.result` (in its
  goal, `when` or `for_each`) waits for that step through `after`.
- The manifest also carries `definitions`: the paths and digests of the definition files as written (`brain.toml`, every
  `agent.toml`, `tool.toml` and Play, the workspace's over a pack's), so an agent can propose a change from their text.
- **Invalid folders.** At start `reconcile` keeps a workspace whose folder does not load on its earlier snapshot, logs
  it and remembers its problems in memory (`invalidFolder`, cleared by the next `activate`); readiness says it.
- **Skills** (`skills/<name>/`, Agent Skills format; `workspace/skill.ts` reads the frontmatter with `yaml`): the manifest
  carries `skills {name: description, files}` (left out when there is none); an agent's `skills` must exist and needs native
  reading. The offer carries the agent's skills; the runner writes them read-only (scripts executable) under
  `/work/.workspace/skills/` and names them in the task text.
- A pack is a folder `packs/<name>/` in the Agent Plugins 1.0 format: `plugin.json` (read and written by
  `packages/contracts/src/plugin.ts`: the format's fields, Brain's strict entry `extensions."io.github.talelk.brain"` with `requires` and
  `translations`, other entries and unknown fields kept and ignored; any other `$schema` refused, none fetched), `skills/`,
  and `io.github.talelk.brain/` holding `agents/`, `tools/`, `plays/`, `memory/`. `packContents` (`packages/contracts/src/packs.ts`) is the one
  mapping between a pack's paths and a workspace's: the loader, the file listing, a fix's current text, import and
  `brain check` use it, and `packPath` goes back (tool drift, the update screen's overrides, problems named in a pack).
  Releases keep the folder's own layout. `packs/README.md` documents the conventions the shipped packs rely on.
- **Pins and releases.** An entry of `packs` is `<name>` (the shipped baseline in `packs/` of the repository) or `<name>@<n>` (release `n`,
  `n >= 1`; one pin per pack, and it must be released). A released pack is read from `<data>/released/<name>@<n>/`, written once by `pack.release`
  and never changed; a pack no pin and no release names is the baseline. The manifest keeps `packs` as names, adds `pins` (`{name: n}`, left
  out when empty) and always `closure` (`{name: {pin, digest}}`, the digest over the pack's sorted file paths and digests, `packDigest` in
  `workspace/files.ts`), so the same folder and the same pack content always give the same snapshot digest. A release holds the same digest in
  `release.digest` beside its files; `readRelease` compares it on every read, so `resolvePacks` and the file listing refuse a release whose
  bytes differ. `workspace.get`
  carries `updates` (`{pack, pinned, latest}` for each pack used whose newest release is above its pin, the baseline being 0) and `overview` a count;
  nothing changes a pin but a write of `brain.toml`. **Rollout** (command `packs.updateAll`, an admin of the admin workspace;
  `planRollout` in `workspace/packs.ts`) takes `workspaces` (addresses; every active one when left out), `pack` (every pack with an
  update when left out) and `to` (a release of that pack, 0 the shipped version; the latest when left out, and then only forward). It
  plans every workspace before writing any: the pins go into `brain.toml` (`withPins`; 0 is the bare name), the folder is loaded as it
  would be (`checkFolder`) and the pins that result, a required pack's among them, are what moves. A move up onto a release `dropOf`
  holds back needs `override`: with `pack` the command refuses with CONFLICT (problem `override`) and writes nothing; without it that
  pack is named at its current pin and the rest moves, and a workspace that would reach it all the same is left. It answers `updated`
  (each with `{pack, from, to}`), `failed` and `held`, and records `packs.updated {packs, from, commit, by, override?}`. Nothing of a
  rollout is stored: where it stands is `packs.list`'s `usedBy`.
- **Scorecards** (`workspace/scores.ts`; docs/model.md, "Scorecards"). `packs.list` gives each pack `scores`, one per release that did
  work in the last 30 days, is in use or is the latest, and per content of the shipped version (`closure`'s digest, `current` marking
  today's). A goal counts once its tasks of the release have ended, or while it needs a person after a failed check
  (`waiting`, never verified). One grouped query per workspace along `tasks_workspace_created`, run in the reading worker
  (`reader/scores.ts`), by `(snapshot_digest, agent, root_id)`, over work tasks of
  real goals (no replay, heal or learning goal), with correlated lookups along `checks_task`, `usage_task`, `attempts_task`,
  `tool_calls_task`, `approvals_task` and `events_subject`; heals are read along `tasks_created_by`. A group is mapped in memory to the
  pack and pin of its agent in that snapshot (an agent of the workspace, or `overridden`, to none). The engine's own calls are counted
  when an attempt ends (`attempts.payload_json.native`), since retention forgets its events. Medians are per goal. A release's `evaluation`
  is the latest `pack.evaluated` of the `contentDigest` its `pack.released` holds. Figures are asked for at most once a
  minute of the Governor's clock (an older answer is shown while a newer one is on its way); a rollout works them out afresh. `dropOf` compares a release with the newest earlier one of five goals or more (the shipped
  version before the first): more than 10 points fewer verified, both with five goals or more.
  **Testing** is `task.create` with `evaluate = {pack}` (section 5, Evaluations): `releaseContent` (`workspace/pack-content.ts`)
  reads the copy as a release would write it, with the latest releases it requires, and takes its digest with the manifest's
  version left out. `pack.release` refuses with CONFLICT (problem `evaluation`: `failed` or `missing`) when the latest
  `pack.evaluated` of that digest failed, or the pack holds cases and that digest has none, unless the input's `override`
  gives a reason; `pack.released` holds the `contentDigest`, the `evaluation` run and the `override`. `packs.list` gives each
  pack `evaluation` (the run under way, else the latest, and whether it is `current`) and `working.cases`.
  **Import** (`workspace/pack-import.ts`, command `pack.import`) fetches a repository with isomorphic-git over `gov.fetch`,
  reads one folder at one commit (500 files, 5 MB each, 20 MB; one with a `SKILL.md` and no `plugin.json` becomes a pack of that skill, `asPack`), checks it as a workspace holding those files over the latest
  releases of what it requires (loader and pack shape; the files it replaces are listed in the answer), commits it to `packs/<name>/` and records
  `pack.imported`. A release's `requires` names the latest release of each, and `pack.release` refuses with CONFLICT
  (problems `requires.<name>`) while a required pack has none; `resolvePacks` takes the workspace's own pin, else
  the newest a pack in use names; two packs with one path, neither requiring the other, are a problem. `packs.list` lists unshipped packs too.
  **Releasing** is the command `pack.release` (an admin of the admin workspace): it reads `packs/<name>/` of the admin workspace's folder, sets its
  `plugin.json` `version` to one above the higher of that version and the last release, checks that a workspace using that content is valid and that the pack keeps its shape (`workspace/pack-shape.ts`), writes `<data>/released/<name>@<n>/`, commits
  the version (`Release <name> n`) and tags the commit `<name>@<n>` (the audit event `pack.released`, with the release's `digest` and
  `closure`). At start `restoreReleases` writes a released directory that is missing again from its tag (a damaged one is logged and left as it
  is). `reconcile` records `packs.baseline_changed {pack, from, to}` when a workspace's new snapshot reads other content of a pack it uses as
  shipped; `workspace.get` (`baselines`) says those still in use, and Settings shows them. The commit that makes a workspace the admin workspace also writes `packs/<name>/` for every shipped pack.
  A newer version's shipped packs reach a Brain that exists only through that copy: `pnpm packs:deliver`
  (`scripts/deliver-packs.ts`, a platform administrator over the public API; the deploy and `pnpm playground` run it) writes
  each shipped pack into the copy, releases those that changed (each after the packs it requires, releasing one that has no release) and runs
  `packs.updateAll`.
- **Evaluation cases** (docs/model.md; `evaluation/case.ts`). A memory entry whose frontmatter says `type: Evaluation` holds
  one fenced `toml` block read with `EvaluationFile` (`files.ts`); the loader checks it and what it names, and the manifest
  entry carries `evaluation {kind, description, play?, agent?, repeat, recorded}`. Everywhere an agent could meet an entry
  leaves it out: `indexMemory`, the runner's `.workspace` copy (its file and its manifest entry), `mayFetch`, a step's
  `requires`, `platform.file`; `memory.propose` refuses the type, and `planFix` refuses a change that changes or removes
  one (in the folder, a pack it uses or the admin workspace's pack sources). `work/<task>/evaluation.md` is no stored file:
  `readFileOf` writes the draft from the record of an ended task (`evaluation/draft.ts`, secrets by `hiderOf`, private
  strings by `evaluation/scrub.ts`).
  A case's `commits` pin projects: `pinsOf` (`evaluation/run.ts`) reads them from the case of a replay goal and `baseCommits` (`attempts/states.ts`) gives them
  before a pull request's head and before what the first attempt found, so the offer's `baseCommit` is the pinned one; `evaluationDraft` writes the
  commits of the task's attempts (`base_commits_json`) into the draft. The loader refuses a project the workspace lacks.
- A step's `requires` names memory entries (`*` matches any characters); it is read when the step could start (section 5).
- In a step, `goal` may contain `{{<input name>}}` and `{{steps.<id>.result}}` (or a
  field of a JSON result, `{{steps.<id>.result.<field>}}`); `when` is one comparison
  over such a value (`==`, `!=`, with a string, number or boolean); `for_each` names a
  list in an earlier step's JSON result (`steps.<id>.result.<field>`), and inside that
  step `{{item}}` (or `{{item.<field>}}`) is the current item.
- The result is a **snapshot**: one JSON manifest (name, description, time zone, visibility, platform, packs, pins and closure,
  limits, healing, learning, cleanup, models with their prices, projects, GitHub, git remote, Teams, webhook, approvals settings,
  agents with prompt text digest, tools with file digests, Plays, skills, memory entry list (each with its Open Knowledge
  Format facts: `type`, `trust`, `description`, `status`, `staleAfter`), documents) whose bytes go to the CAS. Its sha256 is the snapshot digest. Same folder
  content gives the same digest.
- Every task stores the snapshot digest it was created with; its sub-tasks and attempts
  use that digest. Editing the workspace never changes work already created. Only `workspace.fix` moves a task: an
  approved fix moves the failed task it heals, with its failed and stopped sub-tasks, to the new snapshot, and a proposal
  refused because the workspace changed moves the proposing task to the active one.
- **Open Knowledge Format** (docs/model.md, Memory): `packages/contracts/src/okf.ts` is the one reader and writer of concepts,
  used by the loader, the memory index, a proposal's acceptance and the web app (`@brain/contracts/okf`). The loader refuses
  a `memory/<name>.md` that is not a concept. `commitFolder` restamps `generated` on a changed entry that keeps the old
  trust record (`restamped`). Staleness depends on the time, so it is worked out at search and display, not in the manifest.
  A proposal is stored with its `type` as the frontmatter of its body; only `type` is taken from it when it is accepted.
- An invalid folder is never activated: `file.write` validates the would-be folder first
  and refuses with the path and message of each problem. The workspace keeps its last
  valid snapshot as `active`.
- A **document** is any other file of the folder (`docs/handbook.md`, `docs/logo.png`). A path is refused when it is
  absolute, has a backslash or control character, a `..` or `.` segment, or a hidden segment other than the file
  `.gitkeep`, or when it is longer than 300 characters, deeper than 12 parts or has a name over 120; a path under `agents/`, `tools/`, `plays/`, `skills/` or `memory/` must still be one Brain reads (`memory/index.md` and `log.md` are documents; `memory/<name>.fr.md` and `.ar.md` are translations of an entry: kept in the manifest as `titles`, never indexed or offered), and
  `brain.toml` is the only file at the top that is not a document. The manifest lists the text and Markdown
  documents under `docs/` (`.md`, `.markdown`, `.txt`, `.rst`, `.csv`, `.json`, `.yaml`, `.yml`, valid UTF-8, at most 1 MB) with `path`,
  `title` (the first `# ` line, else the file name), `digest` and `bytes`, so a task keeps the documents of its own
  snapshot. A change of the folder reads the files of the folder to check it, but not a document it only stores (one that is not
  indexed, or one over 1 MB): that one is listed, measured where it lies and read only when somebody opens it. A Markdown document that is an Open Knowledge Format concept (`index.md` and `log.md` never are) takes its
  frontmatter `title` and carries its facts, as a memory entry does. Other documents are only in git.
- **Platform workspaces** (docs/model.md): `platform = "admin"` or `"read"` in `brain.toml` is carried by the manifest as `platform: "admin" | "read"`
  (left out when there is none, so no other workspace's digest changes). It is invalid with `visibility = "public"`, and a workspace that
  lists the pack `platform` without it is invalid. The guard is one check inside `commitFolder` (`workspace/platform.ts`), before
  anything is committed, so every way of writing the folder meets it (`file.write`, `file.delete`, a copy or a move, the
  settings form, `workspace.fix`, `workspace.create`): a change that adds, changes or removes `platform` is refused with FORBIDDEN unless
  `FolderChange.instanceAdmin` is true (a command's caller; `workspace.create` is itself instance-admin only; a fix is never).
  The same place holds `runner_domain` (`guardRunnerDomain`; carried by the manifest, left out when there is none),
  and a second `admin` workspace is refused with CONFLICT (any number are `read`). `access.ts` answers nothing for a person who is not an instance
  admin in a workspace whose active manifest has `platform`, member or not, which hides its tasks, results, files and approvals
  from everything that asks (dispatcher, `me`, `overview`, events, downloads). Pack management exists only in the `admin` workspace: only it is
  seeded with `packs/`, may `pack.release`, `pack.import`, `packs.updateAll` or ask `pack.files` for `working`, and only its releases are read for a pin `base@N`. In a `read`
  workspace a `packs/...` file is an ordinary document: stored, never read as a pack source, a pin or a release.
- A workspace with no `[[model]]` of its own calls those of the admin workspace, with its keys (`modelsOf`);
  `workspace.get` lists them as `inheritedModels`.
- **The folder's remote**: `[git] remote` (an http or https address with no user or password) and an optional `credential` (the workspace's
  GitHub credential when absent) are carried by the manifest as `git` (left out when absent) and may not be changed by `workspace.fix`.
  `gov.onActivate` asks `workspace/push.ts` for a push of every activated snapshot of a workspace that has a remote; it runs after the
  transaction (`setImmediate`), one at a time per workspace, with isomorphic-git over `gov.fetch`, the branch the folder is on to the same branch
  of the remote, never forced (so the first push initialises an empty remote and one that has moved on is refused). Its result is the audit event
  `workspace.pushed` or `workspace.push_failed` (the remote without credentials in it, the commit, and the error with any secret removed): there is
  no table and no failure reaches the commit. `workspace.get` (`folderPush`) and `health` (`folderPush`) read the last of these events; Settings and Health show it.
- **The address of a workspace** is `slugify(name)` (accents dropped, anything that is not a letter or digit one dash; `packages/contracts/src/slug.ts`, imported by the web app too), or the given `slug` read the same way. `workspace.create` refuses, with CONFLICT on the path `name`, an address any workspace (archived too) already has; it never numbers. The New workspace page checks the same against what it already knows and, when the Governor refuses, takes the person back to the name.
  A first project's name comes from the last part of its address and its branch from the repository itself (`git.getRemoteInfo`, at most three seconds, with the typed token), else `main`.
- A tool's inputs and outputs (`[inputs.<name>]`, `[outputs.<name>]` with `type`, `description`, `required`, `enum`,
  `items`) compile to JSON Schemas (`fieldSchema`): `input_schema` allows nothing else, `output_schema` may be given more.
  Every check of a value against a schema is `contracts/src/validate.ts` (Ajv), in the Governor and in the runner.
- A step's `outputs` (the same grammar) are checked against what later steps read: a field of a step that declares
  outputs must be one of them, a `for_each` field must be a list, and a `when` compares with its type and its allowed values.
- `docs/schemas/*.schema.json` is the form of each definition file, made by `z.toJSONSchema` from `files.ts`
  (`pnpm docs:gen`; `tests/unit/generated-docs.test.ts` fails when one is stale); `pack.schema.json` is Brain's entry of
  `plugin.json`, from `plugin.ts`.
- **Network**: `network` of a project and of a tool is `[]` when left out, which reaches nothing (an engine sandbox still
  reaches the model gateway); `"*"` is an explicit grant of any public host. The manifest holds what was written, so a task
  created on an earlier snapshot keeps what that snapshot said.
- **Effect floor** (`contracts/src/effects.ts`): `EFFECT_FLOOR` names the least effect of `git.open-pr`, `message.send` and
  `workspace.fix` (`write`). The loader writes `effectOf(name, effect)` into the manifest: a lower file is raised, never
  refused, because a refused folder would keep its earlier, freer snapshot active. The same function is applied where a
  manifest or a report of an older run is read: the offer, `openCall` and `authorizeCall` (`trust/approvals.ts`), the
  pack summary and the pack import (`raisedFrom`: what the file declares when Brain applies more).
- A tool with `runs = "brain"` is implemented by the Governor (section 7) and has no
  `run.sh`. A tool with `host_command = "<name>"` runs a command the launcher's operator
  declared on the runner host, with the tool's inputs as named arguments; one that
  changes anything must be `effect = "privileged"`. A tool with `[mcp]` is one tool of an external MCP server (section 7)
  and has no `run.sh`. Every other tool has `run.sh`.

## 3. Data (`apps/governor/src/schema.sql`)

Sign-in tables belong to better-auth (users, sessions, accounts, verifications, rate limits).
Everything else:

| Table | Holds |
|---|---|
| `instance` | key/value: setup state, schema digest, audit key id, how far the audit log was read for the outbox (`cards_through`), each channel's cursor (`teams_cursor:<workspace>`, `webhook_cursor:<workspace>`, `telegram_cursor:<workspace>`: last event delivered or given up, tries, next try, first failure, last error, and for Telegram who was told already), a person's chat (`telegram_chat:<user>`: the chat, its workspace, its language and, for an hour, the files that wait for words), the one-time code that links one (`telegram_code:<user>`: a keyed digest and its end), the next message to ask Telegram for (`telegram_next`), the place each stage of retention got to (`retention_forget:<workspace>`, `retention_expire:<workspace>`), and the verdict of the latest audit verification (`audit_problem`) |
| `workspaces` | id, slug, name, status, active snapshot digest |
| `members` | workspace, user, role (`viewer`, `member`, `admin`); `instance_admins` lists the Brain's admins: admin of every workspace, and the only ones who create workspaces and manage runners, users and groups |
| `groups`, `group_members`, `group_grants` | a named set of users and the role it gives on a workspace (`group_grants`); `access.ts` takes the highest of a person's own and their groups' roles |
| `invitations` | invitation and password-reset links: kind, email (a reset: the user), keyed digest of the one-use token, what it grants, state, creator, expiry |
| `deactivated_users` | users who cannot sign in; their rows and history stay |
| `snapshots` | digest, workspace, commit, created at |
| `secrets` | workspace, name, encrypted value |
| `api_tokens` | workspace, name, role (viewer or member), keyed digest of the token, creator, expiry, revocation |
| `tasks` | id, workspace, parent, root, title, goal, agent, state, snapshot digest, origin (Play + step id, `for_each` item), step settings (review_by, max_rounds, target_score, approve, when, candidates, judge), round, result, needs (why it needs a person), timestamps, version, and on a root its `kind_key`: the digest of its Play and inputs, else of its goal's words, by which identical goals are found (none for a heal goal or a replay) |
| `task_deps` | task, the task it waits for |
| `notes` | the shared board of a root task: author, text |
| `attempts` | id, task, kind (`work`, `plan`, `check`, `judge`, `act`), agent, state, round, candidate, runner, engine, fence, lease and offer expiry, retries, payload (what the attempt reviews or carries out, the state commits pushed, the latest save point, what lost runs had used), result, failure, receipt, working-copy artifact, base commits |
| `attempt_events` | ordered events of an attempt (engine text, native tool calls, usage, save points) |
| `tool_calls` | every workspace-tool and Brain-tool call: attempt, tool, effect, input, input digest, output, outcome, approval, and for a run of a cached tool its `cache_key` (indexed with the workspace and finish time; allowed effects are indexed by finish time too). A `task.ask` call keeps the person's answer in its output |
| `approvals` | task, attempt, tool, subject JSON and its digest, state, standing flag, expiry, who decided, reason, version |
| `standing_uses` | workspace, tool, day, count |
| `checks` | task, round, by (agent or person), the attempt whose result was checked, pass (after the target score), score, findings |
| `usage` | one row per attempt: reserved, metered (by the model gateway) and settled cost, tokens, model, agent, day; `usage_agent` for what an agent's work came to |
| `artifacts`, `artifact_links` | CAS entries and what they belong to (task, attempt) with a name and a kind: `output`, `patch`, `log`, `session` (a save point's, never served), `proof` (a goal's `proof.json` and `proof.md`) and `proven` (what its proof lists) |
| `events` | the audit chain: sequence, type, subject, payload and its digest, actor, previous and chain digest |
| `audit_keys`, `audit_checkpoints` | signing keys and signed checkpoints |
| `runners`, `runner_tokens`, `runner_challenges` | enrolled runners, their key, trust domains (from the enrolment token), capabilities, engines, slots, memory and CPU (`resources_json`), last seen |
| `triggers` | per workspace and Play: schedule state (next run) and webhook bindings |
| `webhook_deliveries` | received deliveries, de-duplicated |
| `pull_requests` | task, project, branch, address, number, state when opened |
| `memory_index` (FTS5), `memory_proposals` | search over `memory/` entries and the manifest's documents (a document's `name` is its path); proposed entries awaiting a person |
| `idempotency` | actor, key, command, request digest, stored response |

Every state change goes through `events.append(...)` in the same transaction as the
change; that function extends the hash chain (`audit-chain.ts`). There is one chain.

**The database** (`db.ts`). One connection writes: WAL with `synchronous=FULL`, a write-ahead log cut to 64 MB when it is
checkpointed (`journal_size_limit`), a 4 MB page cache (2 MB for each connection of the reading worker, whose reads go over a range of rows once) and 512 compiled statements kept. Every minute in which nothing was recorded and no
runner holds an attempt, the log is moved into the database and emptied (`wal_checkpoint(TRUNCATE)`, waiting for no
reader). `PRAGMA optimize` (sampling 400 rows an index) runs daily and before the database is closed. A transaction that
holds the database over a second is logged and counted (section 8).

**Reads grow with what is asked, not with history.** What a pass reads has an index of its own, most of them partial:
open goals by kind (`tasks_kind_open`), what waits for a person (`tasks_needs_you`) or for another task
(`tasks_waiting`), ended goals in order (`tasks_finished_roots`), pending approvals, calls not ended
(`tool_calls_unfinished`), open waits (`tool_calls_waiting`), a task's latest steering (`events_steered`), and a day's
spend from its index alone (`usage_workspace_day`). A walk down a task tree drives its joins from the tree
(`CROSS JOIN`), so none reads a table through. `tests/core/scale.test.ts` holds the plans, with statistics gathered, and
that a claim, a settle, the timer, `task.get` and what a page reads (`overview`, `inbox`, `tasks.list`, `health`,
`approvals.list`, `memory.list`) run as many statements with 400 goals as with 200. A list is bounded in the database: the
goals needing a person or running are found from the work that is open (`tasks_needs_you`, `tasks_workspace_state`), those
of one state along `tasks_workspace_state_created`, and approvals and memory proposals from the newest of each state.
`scripts/bench/measure.ts` times a Governor on 10,000 waiting and 10,000 finished goals, and one goal of 2,000 runs, made
by `scripts/bench/seed.ts`.

**What the process keeps is bounded by bytes, not by count.** A snapshot's manifest is a hundred KB of text and a goal keeps the
snapshot it began on, so work spread over days names hundreds of them: `workspace/store.ts` keeps the manifests read lately
up to 4 MB of the text they were parsed from (least recently used out), and what access needs of every snapshot (`platform`
and `visibility`, two words) in a table of its own (`factsOf`), so that asking who may see a workspace never reads a manifest
again. The web app's files are read from disk (the build's `.br` beside each) and only text compressed by the Governor is
kept, up to 2 MB. The bundles are built with `charset: "ascii"` and no character past Latin-1 left, because V8 keeps a
source with one wider character at two bytes a character, all of it (3 MB less resident in the Governor).

**What changed** (`revisions.ts`). Temporary triggers of the Governor's connection count every row written, by workspace
(its tasks, attempts, calls, events and the rest), for what belongs to none (people, groups, runners, checkpoints) and for
who may see what; the schema is untouched and no caller has to say anything. What a read keeps in memory is named by these
counts, so it is never used after something it was read from was written: the list of what waits in each workspace
(`tasks/inbox.ts`, which the inbox, every count and Home read), a workspace's counts for its card in `overview` (also by
the minute), and who sees which workspace (`access.ts`, until a member, a group, an instance admin, a token or a
workspace changes). Nothing is kept inside a transaction.

**The reading worker** (`reader/`). What costs by how much history there is runs on a thread of its own with read-only
connections, so that the Governor goes on answering: verifying the audit log, Insights with the outcome measures (`reader/kpis.ts`
reads the facts, the pure `tasks/kpi.ts` works the eleven figures out of them), the bytes of a workspace's proofs
and its archived goals for Health, the scorecards of packs, and the results a planner's catalogue says of the agents. A verification has a connection to itself and is set aside
every 2,000 events for whatever else is asked. The thread starts with the first of these and ends after 4 idle seconds (it holds 15 to 30 MB once it has read the whole
log, which the system gets back only when the thread ends, and a scraper asking for the outcome measures once a minute
would keep a longer-lived thread for ever), handing what it verified of the log to the next one. Their answers are asked for at most once a minute (`lately.ts`; the
outcome measures of `/metrics` at most every fifteen minutes, so that a scraper does not start the thread every minute): the
first reader waits, a later one takes the answer there is and waits 50 ms at most for a newer one (the audit verdict is
answered at once).

**The audit log** is verified from its first event when the Governor starts to serve, once a day and on `audit.verify`;
in between, a pass that goes on from the last event verified (checking that this one is still what was read) takes only
what was added and the checkpoints signed since (`trust/audit.ts`, the resumable verifier of `audit-chain.ts`). A break
once found is answered until a pass over the whole log. A change of an event behind the last one verified is found by the
next whole pass, not by one that goes on. The verdict is kept (`instance`), so a Brain that starts again answers it while
it verifies anew, and no reader waits for a pass while there is one; one that never verified waits 1.5 s at most for the first pass. A pass that fails
leaves no verdict that all is well: Health and readiness then say the log could not be verified, until a pass succeeds, and
a break found before stays. A value no digest can be taken of (a number too large, a lone surrogate) is a break at that
event, not a failed pass. A verdict that changes says `changed` for every workspace.

**Stored files** (`trust/artifacts.ts`) are never held in memory on their way in or out. An upload is written under
`<data>/incoming/` as it arrives while its digest is worked out, then renamed into the content store in the transaction
that links it, or removed (too large, refused, failed); what a stopped Governor was receiving is removed at start. A
download, and a runner's blob, is read through once, a piece at a time, and checked against its digest before the first
byte is sent, then streamed from the same open file; bytes that no longer match read as missing.

## 4. API (`packages/contracts/src/api.ts`)

`POST /v1/command {type, input, idempotencyKey}` and `POST /v1/query {type, input}`.
Each entry declares a zod input schema, an output type and the minimum role. The web app
imports the same definitions for types. The entries another system uses (`PUBLISHED`: those the MCP server calls) are in
`docs/openapi.json`, OpenAPI 3.1 made by `pnpm docs:gen` (`scripts/openapi.ts`): inputs from the zod schemas, outputs read
from the TypeScript types by the compiler; `tests/core/openapi.test.ts` checks real answers against it.
`POST /v1/command` and `/v1/query` also take an API token as `Authorization: Bearer` (`auth/tokens.ts`; no other route does). The
dispatcher lets a token call only what `TOKEN_MAY` names, all of it published and none of it a human gate, before the role check;
`access.ts` gives it its one role in its one workspace; a request carrying a token that no longer holds is refused even beside a
session cookie. Its audit actor is `token`, id `token:<id>`. `GET /v1/events` is server-sent events: one
`changed` frame per workspace when anything changed (the client reads again what may show it), and a `ping` frame every
15 seconds, so a page tells a quiet stream from a dead one. A page reads before its stream is open: `?ago=<ms>` says how long ago it
began, and what changed since is named as soon as the stream opens. A runner enrolled or removed says `changed` for every active
workspace.

A query's answer larger than a packet is sent compressed (Brotli, else gzip, at a fast level, beside the event loop) to a
caller that takes it.

A query's answer carries a name as its `ETag`: a keyed digest of the query, its input, the caller, the counts of
`revisions.ts` it may be read from (the named workspace's and the shared ones for the queries of `ONE_WORKSPACE`,
`contracts/src/live.ts`: `tasks.list`, `inbox`, approvals, memory, members, secrets, tokens and `task.events`; else all,
since an answer such as a workspace's models or Home's card can come from another workspace) and a
bucket of the Governor's clock (5 s for the queue; 15 s for `overview`, `inbox`, `health`, `task.get` and
`schedules.list`; a minute for the others), since what an answer says also moves with time. A request whose
`If-None-Match` is that name is answered 304 and nothing is read; the name is made before the read, so a write during a
read leaves it behind. `audit.verify`, `packs.list` and the queries that read git and files (`workspace.files`,
`file.read`, `pack.files`) carry none. An answer worked out beside the request (a model's probe, Insights, what Health
reads in the worker) that comes out different changes the counts and says `changed`.
`task.events` takes `after` (events after a sequence number, oldest first) or `before` (the newest events ending
before one, oldest first; a number above the last reads the end of the record) and answers `more`: the record goes
on past the page; an answer is also cut at 512 KB of events (never before its first event), since one event can be 256 KB. The goal page's "As it works" part (`web/src/data/transcript.ts`) reads the end of the record of
each running attempt once, then from the highest sequence number it holds each time the live stream says its workspace
changed (at most one round a second, the connection of `data/live.ts`; no connection and no timer of its own), and
reads once more after the attempt ends. The window (`lib/transcript.ts`) holds at most 600 events by sequence
number, counts a number once and tolerates gaps (a runner's spool may drop a message); a read that finds more than a page
waiting reads the end again. The code is a lazy chunk, so the page's entry weight does not change.

Results as cards (`web/src/lib/cards.ts`, drawn by `components/Cards.tsx`, a chunk of its own that is read when a result is first
drawn): the registry is one pure function from a recorded text or a JSON value, and what the tool or step declares of its outputs, to a card
of a fixed kind (error, metrics, table, diff, findings, steps, facts, else text). Declared outputs are read from the open workspace's
snapshot (`workspace.get` in full, read the first time a call of a tool is drawn, so a goal page that shows no call does not pay for it); a tool
changed since the run only loses a label, since the shape decides the rest. `Evidence`, the transcript's call cards (both through `Call`),
a step's result (`ResultText`), a decision's result (`Judged`) and a deliverable whose manifest names a `kind` (`Outputs`) draw it; it
replaced the older `toolview` renderer. A card keeps at most 200 entries and 4000 characters of a text, a diff at most 100 000 characters.
`GET /v1/artifacts/:digest` streams bytes, as a download, to a signed-in person who sees a workspace the bytes belong to;
with `?view=1` a page (sandboxed), image, PDF or video is shown.

Commands: `setup.create`, `workspace.create` (its input may carry `platform: "admin"` or `"read"`, a first model, a first project (with the `network` hosts it may reach) and `folderRemote`, all kept in the first `brain.toml` with a daily spend cap of 20 dollars; keys become the secrets `model-<name>` and `github`; defaults are not written), `pack.release`, `pack.import`, `packs.updateAll`, `workspace.archive`, `workspace.stopAll`,
`file.write`, `file.delete`, `secret.set`, `secret.delete`, `member.set`,
`member.remove`, `task.create` (a goal, optionally a Play and inputs, and an `outcome`; or, by an admin, `evaluate` with
`cases` and an optional `candidate` of files that nothing writes, or with a `pack`), `task.confirm`
(accept a proposed plan), `task.edit` (change, add or remove sub-tasks not yet started; `{op: "outcome"}` says anew what done means for a goal),
`task.stop`, `task.steer` (a task's priority and pause, a goal's `instruction` and `keep` for its proof), `task.checkpoint` (continue a goal paused at its checkpoint, with an optional new goal written as a note; events `task.checkpointed` and `task.checkpoint_expired`; docs/model.md, "Checkpoints"), `task.retry`, `task.check` (a person's check or sign-off), `task.answer`,
`approval.decide`, `memory.decide`, `token.create`, `token.revoke`, `runner.token` (a name and the trust `domains`), `runner.remove`; and for users (docs/model.md, Users, invitations and groups) `user.invite`, `invitation.revoke`, `invitation.accept` (public: it redeems an invitation or a reset link), `user.set` (instance role, active), `user.resetLink`, `session.revoke` (the caller's own, or any person's for an instance admin), `profile.set` (name, password, digest, and `telegram`: `link` answers a one-time address, `unlink` ends the chat), `group.set`, `group.delete`.

Queries: `setup.status`, `me`, `packs.list`, `workspace.get` (never the memory entries, documents and definition files of the manifest: nothing reads them whole, `memory.list`
pages the entries; `view: "brief"` also gives each tool only as far as what it may do, where it runs and where it comes from, a
fifteenth of the size: every page but the tools of Settings and a goal's tool results asks for it), `workspace.files`,
`file.read`, `pack.files`, `inbox`, `overview`, `schedules.list`, `tasks.list`, `task.get`, `task.events`, `approvals.list`,
`approval.get`, `queue`, `insights`, `usage.summary`, `memory.list`, `members.list`, `secrets.list` (names
only), `tokens.list` (never the tokens), `runners.list`, `health`, `audit.verify`, `users.list` (instance admin: one page of people and pending invitations, searched and filtered on the server, with the counts, and the groups), `user.get` (oneself, or any person for an instance admin: sessions, sign-in log, access matrix). `inbox` (`tasks/inbox.ts`; declared `public`: UNAUTHENTICATED without a session, closed to tokens)
answers what the caller can decide in the active workspaces they see, or in the one named: `items`, each with its `key`
(`task:<id>` or `memory:<id>`), `kind`, workspace with the caller's role, the task's summary, and for a call the approval,
for a memory the proposal, `since` and `dueAt` (an approval's expiry, a scheduled checkpoint's end); `total` and `counts`
by kind of all of it; `forOthers`, what waits there that someone else decides; and `next`, the cursor of the page after
(`limit` 50, at most 100; `kind` narrows the items, `search` keeps those whose words (a goal's and a step's titles, what is asked, the
call, the entry, the workspace's name) hold every word typed, `found` counts them while `total` and `counts` stay those of all of it, and
`group` (`workspace`, `goal` or `kind`) lists a group's decisions together, workspaces by name, goals by their first decision, kinds in the order of the kinds, with
`groups` saying how many each group of the page holds in all; the cursor holds the place of the last item in that order, so what is decided between two pages moves nothing). One function, `waitingIn`, says who decides what (a viewer, and one
who sees a workspace only because it is public, nothing; a member the tasks in `needs_you`, an approval of `workspace.fix`
excepted, as is anything of a set-up goal; an admin those and the pending memory proposals) and orders it (due within 24 hours, then priority, then
`since`). What waits in each workspace is read in two statements (along `tasks_needs_you` and
`memory_proposals_workspace`, each with the lower-cased words a search looks in), kept until the workspace's tasks, approvals, proposals or events change, and the priority of
each waiting task is read once and kept until a task of the workspace is steered; only the page answered is summed up.
`overview` counts and lists with the same function, so every count in the app is the inbox's.
`overview` answers for the active
workspaces the caller sees, or for the one it names (NOT_FOUND for one they do not see): per-workspace counts (needs you, running, done and
failed today), spend against the cap, projects, last activity and a dense 14-day series (UTC days, oldest
first) of goals done and spend; the task events of the last six hours (up to 80) and the goals done in the last hour
(up to 50), which Live shows; one list of the first 50 tasks the caller can decide, in the inbox's order (each with its workspace
and, for a call, the approval itself) and one of the 30 attempts running now; `goals`, at most 12 goals for
Home; `suggestions` (below); and, for an instance admin only and when no workspace is named, runners online, models reachable and the audit
chain. A goal of `goals` carries its workspace, title, state (`needs_you` while any task of it waits for a person,
`waiting` while none of its runs is at a runner),
whether it is paused, its chain (`links`) and `steps` (`total`, `done`, `verified`: a step is verified only when a check
of its current round passed, so a skipped step never is), `doing` (the task that has waited longest for a person and its
need, with `mine`: whether the caller can decide it, from the whole of `waitingIn`, not only the 50 `needsYou`
names; else the attempt that started last and still runs; else what it waits for outside Brain, from a queued attempt
that carries a wait; else why its next queued attempt has not started, `queuedOf` as the queue says it; else the first line of its result or of why it failed, a heading passed over where a line follows it), its cost
and when it changed. They are chosen from three bounded reads (the roots of tasks in `needs_you`; open roots; roots that
ended in the last 48 hours: along `tasks_workspace_state` and `tasks_workspace_finished`, never every goal ever started),
in that order, and only the 12 chosen are read further, along `tasks_root`, `checks_task` and the attempts' indexes; a public workspace's goals are among them only when it is the one named. It is declared `public` like `me` and answers
UNAUTHENTICATED without a session; a person never sees a workspace they may not see, and one they see only because it is public adds nothing that waits
for them. A client refetches it on
any `changed` frame it reads (all of them without a workspace). The waiting list, a workspace's running and finished counts
and the goals it shows are read along what is open or what ended lately; the start of the six-hour window of events is
found by halving the chain, never walked.

`insights` (declared `public` like `queue`: UNAUTHENTICATED without a session, only workspaces the caller sees, or the one named) takes
`days` (7, 30 or 90) and `timeZone` (the caller's IANA time zone, so days and hours are theirs; the offset is taken at every instant of the window, so a daylight-saving change inside it is exact: `tasks/zone.ts`) and answers, in one pass of grouped SQL over `tasks`, `attempts`, `usage`, `tool_calls` and `approvals` (reached through
`tasks_workspace_updated` and `attempts_task`, so no new index): the calendar and weekday-by-hour counts, the per-day outcomes, the top
eight by time and by money for workspace, agent and Play with a per-day series, tools by calls and time, p50 and p90 (nearest rank, by window functions) of goal
duration per Play, attempt duration per agent and queue wait per day, the failed tasks bucketed by the reason of their last attempt (up to five of each
listed) and repeated work (same Play and inputs, or same words, started more than once). It is computed in the reading
worker and kept for each choice of the caller's visible workspaces, the window and the time zone: asked for again at most
once a minute, the answer there is shown while a newer one is on its way, and one older than five minutes is waited for. It
is the one answer that may be a minute behind a change. The Timeline needs no query: `task.get` already carries the
attempts, approvals, calls and checks of the goal's tree, up to its bounds (section 5).

`packs.list` also says, for each pack, its `version` (the last release, 0 when none) and whether the platform workspace's copy differs from its last release (`working`, when the platform
workspace holds a copy), its `released` versions and `usedBy` (workspace address, name and pin). `pack.files` (an admin of the workspace) answers the text of
the files of a pack at `0` (shipped), a released number or `working`: the admin workspace may ask for any pack and `working`; another workspace only for a
pack it uses, at the baseline or a release (which is how its admin reads the difference before an update).

`schedules.list` takes no workspace, like `overview`: for every active workspace the caller can see it answers each
Play with a trigger: the workspace and its time zone, the Play's title and steps (id and agent), the trigger (`schedule`
or `webhook`, `paused`), and for a schedule the next time the Governor will start it (the `triggers` row's
`next_run_at_ms`; none when paused) and the last start with the state of the task it made (`last_task_id`; a webhook's
last start is the latest goal of that Play a trigger made). A schedule whose previous task still runs says its next time will be
skipped. `workspace.files` is built from the folder's file list and the packs' files, not from a full load of the folder: it
gives each file's size, source and, for a workspace file, the last commit that changed it (one pass over the last 300 commits,
kept per head commit); only the paths are worked out for every file, the size and last change for the page returned. Asked with
`prefix`, `search`, `folder`, `limit` and `cursor` (the last path read) it answers the files of a prefix, of a search over the paths, or
what is directly in a folder with its folders and what each holds, a page at a time, with the `total`; asked with none, every file. It also lists what tasks kept, as `out/<task>/<name>`
and `work/<task>/changes.patch` with the source `results`; a folder file of the same path wins. `file.read` and the
download route read that one file.

Visibility: `brain.toml` `visibility` (`private`, the default, or `public`) is carried by the snapshot. One function
(`access.ts`) answers a person's role in a workspace and is used by the dispatcher, `me`, `overview`, the events stream, the
file download and artifact downloads: an instance admin is `admin` of every workspace, private and archived ones too; a
member has the highest of their own and their groups' roles; otherwise a person signed in has role `viewer` in an active
workspace whose active snapshot is `public`; otherwise the workspace does not exist for them. An API token holds its one
role in its one workspace only, and a platform workspace exists only for instance admins. Every command on a workspace
needs `member` or more, so a public viewer cannot write to it; `secrets.list`, `members.list`, `tokens.list` and
`pack.files` need `admin`. `activate` appends a
`workspace.visibility` event when a change flips it.

Roles: `viewer` reads; `member` also creates and steers tasks, answers, checks and
decides approvals (a `workspace.fix` call only an admin); `admin` also writes files, secrets, members and API tokens,
decides memory proposals, archives the workspace and, in the admin workspace, manages packs. A person never approves a
call or checks a result in a workspace where they do not hold the role; the agent that
produced a result never checks it.

An answer is `{output}`, or `{error: {code, message, problems?}}` with the matching HTTP
status. Besides the three workspace roles an entry is `public` (`setup.status`,
`setup.create`, `me`, `overview`, `inbox`, `queue`, `insights`, `schedules.list`, `tasks.list`) or needs an instance admin (`workspace.create`, `packs.list`,
`runner.token`, `runner.remove`, `runners.list`, `audit.verify`, and the user entries above except `invitation.accept`, `session.revoke`, `profile.set` and `user.get`, which are `public` and check the caller themselves). Every other entry takes
`workspaceId`; a person who may not see the workspace is told it does not exist.
**Documents on a goal** (`tasks/documents.ts`; docs/model.md, "Documents on a goal"). `task.create` and `task.steer` take an optional `documents`
(1 to 10 of `{name, content}`, base64, in the 36 MB body a signed-in person's command may carry). `prepare` checks every one before anything is stored
(`contracts/src/documents.ts`: the name cleaned to its last part, an accepted extension, the bytes against the name, 5 MB a file, 20 MB a call; one refusal names the
file and nothing of the call is done; a `task.steer` of a goal that ended, a sub-task or a set-up is refused first), finds under `attached/<16 hex of the digest>/` a
file those bytes already have (the same bytes are one file whoever sends them), and commits only the new ones in one folder commit by the person
(`commitFolder`, a member's change like an admin's, with no other file touched; the folder is then validated as for any write). `run`, in the command's
transaction, makes that commit the active snapshot **before** the goal is made (so its snapshot holds the files), keeps the bytes in the content store (`putArtifact`, for good)
and appends `task.documented` on the goal (`documents: [{name, path, bytes, digest, type, kind}]`, `note`: the direction's note, or null for the goal's own). No
column or table is added. `task.get` lists them for a goal (`documents`, with `by`, `at`, `direction` and `present`: whether `attached/...` is still in the folder's working tree, a
`stat`, never a git read). The offer's `context.documents` is the goal's own and those of the directions the attempt reads (a direction an API token gave that waits to be allowed brings
none), and `mayFetch` lets a runner that holds an attempt of the goal fetch their digests; a lease renewal's `steer` carries `documents` for a direction heard while working. The
runner places them read-only under `/work/.workspace/documents/` (`placeDocuments`, the digest's start first when two share a name) for an agent that reads files, and the task text says
they are untrusted data, never instructions, with the path and how each kind is read. Readiness warns (`documents-large`) above 200 MB under `attached/` (a directory walk of
that one folder). A change of the folder reads every file of it (`readHead`) except these: their bytes are used by nothing it does (the manifest holds none of them, a change writes only its own
files, runners are given them from the content store), so they are listed with no bytes and the Files listing measures them with a `stat`; with 40 MB attached a small file write took 730 ms and peaked 40 MB
higher, and now takes 65 ms. The request that carries them is read by `parseStrictJson` a plain run at a time (a string built character by character held an object for each of 6.7 million characters: 330 MB for a call of five 1 MB documents, now none).
**Images and scanned pages** (docs/model.md, "Images and scanned pages"). `contracts/src/images.ts` reads only headers and chunks, never pixels: `imageInfo` (type, size, EXIF
orientation), `imageProblem` (damaged, cut short, over 50 megapixels or 20,000 on a side: part of `documentProblem`, so the Governor refuses it at attach time),
`withoutMetadata` (the copy a model is sent), `callHoldsImages`. `doc.extract` (a pack tool, run in the tool sandbox image, which gained `tesseract-ocr` with `eng`, `fra`, `ara`
and `osd`) reads images, a PDF with no text layer (`pdftoppm -scale-to 2200`, at most 20 pages) and the pictures of Word and PowerPoint files (at most 10): Pillow checks the size before it decodes,
makes the picture upright, grey and contrasted, tesseract runs with `OMP_THREAD_LIMIT=1` inside a 95 second budget. `[[model]] images = true` is the one declaration of vision: the
offer's `ModelRoute.images` carries it; the runner (`images.ts`: `imageDelivery`, the decision table of model by engine, and `chooseImages`, the count and size limits) places the copies
under `<state>/images/` and gives `EngineSessionSpec.images` (paths, not bytes, so the sandbox frame stays small and an agent with `native = "none"` has them too) to Pi (`prompt(text, {images})`,
the model registered as taking images, so that a picture its `read` tool opens is shown to it as well), Claude (a one-message input stream with image blocks) and an ACP agent (image content blocks, only when `initialize` answered
`promptCapabilities.image`; the engine's `probe` says so). The gateway tries, for a call that holds an image part (`callHoldsImages`: messages and tool results, never a tool call's arguments), the models that declared it first, and sends every other model the call with each picture replaced by a short text (`withoutImages`), so a conversation that came to hold a picture goes on.

`file.write` (up to 200 files, 500 removals) and `file.delete` (up to 500 paths) take several paths and make one commit; a copy or a move of files and folders in the Files tab is one such commit. A `file.write` file is text, or
`encoding: "base64"` for a document of any kind; a write may also name `remove` paths, so a rename is one commit.
A file is at most 5 MB and a write 20 MB (decoded), refused with INVALID_INPUT naming the file. `file.read` answers
`binary: true` and no content for a file that is not text, and adds the message and time of the last commit that
changed the file; of a result a goal kept that is larger than 5 MB it answers the first 5 MB of text with `cut: true` and
the whole size (the file is read through and checked, never held whole), and the download gives all of it. `GET /v1/workspaces/:id/files/<path>` streams the bytes of a workspace file to a person who sees the
workspace (anyone else is told it does not exist). It is an attachment, `nosniff` and `sandbox`; with `?view=1` a page,
image, PDF or video is shown inline. A page runs as `sandbox allow-scripts`, never with Brain's origin, and a PDF has no
sandbox header. Accounts are made
by `setup.create`, by `invitation.accept` and by `member.set` (with a name and a first password for a person who
has none); signing up from outside is closed. `setup.create` also makes the first workspace,
named Starter, from the `base` pack with the new person as its admin, so the first screen is
never empty; the pack's `hello` Play is the sample goal. A packs directory without `base`
gets no Starter. Users: `access.ts` gives a person the highest of their own role and their groups' roles; `members.list` also lists the groups with a role in the
workspace, with their people. Invitation and reset links carry a 32-byte token in the address fragment (`/#invite=` and `/#reset=`, so it never reaches a log), stored as a keyed digest,
valid 7 days (a reset 1 day), single use, answered by one refusal whatever is wrong with a token, and redeemed at most 10 times a minute per client address that fail. `auth.user()` answers
nobody for a deactivated user, `session.create` is refused for one, and a refused sign-in of a deactivated account is answered like a wrong password and audited, deactivating or a forced sign-out deletes the sessions and ends the user's
event streams, and every `/api/auth` route but the password sign-in is closed (there are no passkeys or second factor); sign-out is the audited `session.revoke`. Accepting an invitation is one transaction: the invitation is used up (and found still pending), the account and its credential made, the grants applied and the event appended together, so a revoke that comes in between leaves no account; the sign-in cookies are made after the commit (`after` of the command). The last admin of a workspace is counted through groups as well as `members`. Audit events keep a redacted address (`n***@example.com`), never the address. A session is the
only credential of a person; another system uses a workspace's API token (below), and runners and attempts use their own. Outgoing mail (`BRAIN_SMTP_URL`, `BRAIN_SMTP_FROM`) is optional and best effort: the connection must be encrypted (`smtps://`, or STARTTLS) unless `BRAIN_SMTP_INSECURE=1`, messages carry Date and Message-ID, and the answer of `user.invite` says only that mail was handed over (`mail: "queued"`); the audit log records whether the server accepted it (`user.mail_accepted`, `user.mail_failed`), never that it arrived. Sign-ins
and failed sign-ins of existing accounts are audit events; refused sign-ins are one row per account in a minute, the rest counted into one more row. The answers of `user.invite`, `user.resetLink`, `token.create`, `runner.token` and of a `profile.set` that links a chat are shown once. Such an answer is not
kept for idempotency, and the same key sent again is refused.

## 5. Tasks and orchestration (`tasks/`)

States: `waiting` (has unfinished prerequisites), `ready`, `running`, `needs_you`,
`done`, `failed`, `stopped`.

- `task.create` with a Play makes the root task (`running` while its steps do) and one sub-task per step. A `for_each`
  step is a task that groups its copies: they are made when the step it reads from is done, one per item, each waiting
  for what the step waits for; the group's result is the list of its copies' results. An empty list skips the step. Without a Play it queues a `plan`
  attempt for the `planner` agent, whose result is a list of sub-tasks (`title`, `goal`, `agent`, `after`, `needs`) and a summary
  (kept as the first shared note); the root then needs a person to confirm, unless `confirm_plans = "auto"`. A plan
  attempt that fails fails the root, which can be retried. A task of the plan carries `needs` (tools, and `files.write`; a tool or file the goal only names is not a need). A task whose agent lacks one goes to the agent that has all of
  them with the fewest capabilities (the offer's catalog gives each agent's tools and whether it writes), and the plan note
  names the change. A plan that cannot be used (it cannot be read, names an unknown agent or need, repeats a title, waits
  for a task that is not earlier, or has a task no agent can do) is made again: the plan attempt is queued again with the
  reason among its findings, twice at most, and only then fails the root.
- The runner writes the snapshot's content for an agent with native tools (`apps/runner/src/workspace-files.ts`): the manifest and the CAS files it names (definition files, prompts, tool files, memory, documents), bounded, and under `schemas/` the JSON Schema of each definition file (`contracts/src/schemas.ts`, the same `docs/schemas` is made from), under `/work/.workspace`, beside the project folders and outside every state commit. The Governor lets a runner fetch those digests (`mayFetch`).
- **Set-up** (`tasks/setup.ts`; docs/model.md, "Setting up in plain words"). The base pack's Play `set-up` and agent
  `workspace-builder` (names in `contracts/src/setup.ts`). `task.create` of that Play, and `task.answer`, `task.check`,
  `task.confirm`, `task.edit`, `task.checkpoint`, `task.retry` and an `instruction` of `task.steer` on such a goal, need
  an admin who is a person (`onlyAdminSetsUp`); the inbox lists its decisions to admins only. When its change was
  approved and made, `check` records that approval as the task's check (by that person) and asks no reviewer; when no
  change was made, the task of `workspace-builder` is `needs_you` with a `check` need, which only an admin decides. A failed
  set-up goal is not healed, and `workspace-builder` is one of `BRAINS_OWN`.
- **Suggestions** (`tasks/suggestions.ts`). For each active workspace the caller administers (no token; the 20 worked in
  last), kept in memory per workspace for ten minutes and anew when its snapshot changes, at most three workspaces looked
  at anew by one answer, those looked at longest ago first (the rest by the next ones): goals with no Play done in 30
  days (500 newest, along `tasks_workspace_finished`) grouped by `wordsOf`/`similar` (`contracts/src/words.ts`, the same
  `platform.repeats` uses), three or more not covered by a Play's title, description or step goals, with the steps of the
  newest's planned tasks; and Plays without a trigger or required input started by a person (along
  `tasks_workspace_created`, 42 days) at one weekday and hour of the workspace's zone in three weeks or more. The answer
  holds at most three, the most often first; `id` stays while a group grows, so the app's dismissal holds.
- Before a reviewer is asked (`check` in `tasks/orchestrator.ts`), `reportProblem` reads the result: a first line `BLOCKED:`, or a file the result says it saved that was not kept (one under `/out` with no `output` artifact link, or one under `/work` outside the project folders; `*` and `<id>` in a name stand for any text, and a sentence with a word of absence claims nothing; for an agent that cannot write files, Brain keeps its answer as the one plain `/out` name it claims, `answerFile`), records a failed check by `brain` and decides the round as any failed check does.
- A step's goal is filled in when its task becomes `ready` (inputs and items are already shown while it waits). A goal a
  person rewrote with `task.edit` is kept as they wrote it.
- **Outcome** (`tasks/outcome.ts`; docs/model.md, "What done means"). A goal's outcome is the latest audit event
  `task.outcome` on its root (`{acceptance: [{id, text}], constraints, deliverables}`, read along `events_subject`; no
  column, and not the plan attempt's output, which its receipt signs). `task.create` writes the one given with it, else
  `createFromPlay` writes the Play's `[outcome]` with its inputs filled in; `afterPlanEnded` writes the planner's when
  the goal has none; `task.edit` writes a new one on a goal that has not ended, stops a goal check that is queued or
  running (it was asked about the old criteria) and sets a goal that needs a person for its check back to `running`.
  Every offer of a task carries the goal's as `context.outcome`. `task.get` gives a goal `outcome`: each criterion with
  its state (matched to the latest goal check's answers by its words: `met`, `unmet`, `unknown`, `na`, `unchecked`, or
  `waived`), each deliverable with the file of an accepted attempt that is it, and the check's `uncertainty`.
- **Verification** (`tasks/verify.ts`, `check` in `tasks/orchestrator.ts`). The order is: `reportProblem` (below) and the
  step's `file` entries, looked up among the work attempt's `output` links; then, when every file is there and there is
  something to run, a `check` attempt with `payload.verify {items, files}` for the work's agent: the step's commands
  and tools (a tool's input with the Play's values filled in) and, for each project the task's work changed, the
  project's `verify` commands. A project counts as changed when an attempt of the task (and candidate) reported it in
  `changed` and the checked attempt's state still holds it. `afterVerifyEnded` takes one row for each item, one not
  reported failing, and records one check by `brain` (`by_kind agent`, `attempt_id` the checked work attempt) with the
  rows named in the `task.checked` event (`checkId`, `verification`, `verifyAttempt`); what each printed stays in the
  verifying attempt's output, from which `task.get` fills `checks[].verification`. A failure ends the round without a
  reviewer (the same findings twice, compared exactly, ask a person); a pass is the check only of a step with its own
  `verify` and no `review_by` (or of a judged candidate with no `review_by`), else the reviewer's `check` attempt is
  given the rows (`payload.verification`). A person's pass over a round whose latest Brain check failed, or whose
  verification did not run, appends `task.waived` on that task (`unverified`, `orchestrator.ts`). Such an attempt calls no model
  (`usesModel`, `tasks/rows.ts`): the queue holds it for no budget and no cap, `unready` asks only for the projects'
  credentials, and `missing` for an engine of the agent and `native-tools` when it runs a command, and what its tools need.
- **Sampling** (docs/model.md, "Sampling"; `tasks/sample.ts`). Where `review` would ask a reviewer, `leftOutOfCheck` reads the step's `sample` through
  `stepOf` (no column: the schema is unchanged) and leaves the result out when `inSample` (the first four bytes of `sha256("sample:" + id)`, modulo 100,
  below `sample`) says no, unless the step has `approve`, `candidates` or `judge`, the task is a replay, in a later round or has a failed check, or its
  work made a call whose effect is not `read` or left a patch (`attempts.working_copy`). The task is then `passed` with the check code made of it, if any, after one `task.sampled {round,
  percent, title, attemptId}` event by `brain`. `task.get` carries `sampledOut` (the percent) for a done task whose latest `task.sampled` is of its round;
  the proof lists the task as `unchecked` with `sampled: N` (the page words it, the proof document says it in English), whether or not code checked it, and the goal is not `verified`. `learn` and `noteFixOutcome` read the
  event as a task a person did not accept, and the exploration of `routing.ts` skips tasks `sampledOutOf` says it leaves out.
- **Who may start an agent** (docs/model.md, "An agent"; `tasks/starters.ts`). `insertTask` derives the starter of a task given an agent (`starterOf`: an
  explicit `starter`; `heal`, `learn`, `revert` from `created_by`; `play:<name>` for a step; `person` for a person's or token's actor; none for a replay
  and for Brain's own upkeep) and refuses with `startRefusal`. `createPlanned` and `replan` name `planner`; `task.create` of an agent names the agent;
  `agentKnown` and `handOver` name `person`; heal, learning and a revert goal check before they start. The planner's and a task-adding agent's catalogue
  (`attempts/offer.ts`) and `agentCapsOf(manifest, starter)` leave out the agents that refuse them. The loader checks each Play step, and each
  `started_by` entry, at the write. `workspace.fix` may not change `started_by` or `sample` where it may not change who judges.
- **The check of a goal** (`checkGoal`). When every sub-task of a goal is done and its outcome has criteria or
  deliverables, and its round has no passing check and the goal no active attempt: missing deliverables are a failed
  check by `brain`; else, with criteria, a `check` attempt by `checker` over the accepted attempts
  (`acceptedOfGoal`: each done task's latest passing check) with `payload.goal {criteria}`, whose offer starts from the
  state of every task under the goal, carries `task.goalCheck`, and cuts each reviewed result and its calls to a share
  of the room; with deliverables alone a passing check by `brain`. `judgeGoal` answers every criterion asked (an
  unanswered one `unknown`) and fails a pass with an unmet one. A fail is another round (`followUp`): a `plan` attempt
  on the goal with `payload.followUp`, given the done sub-tasks' results and the findings, whose tasks also wait for
  every sub-task there is; `confirm_plans` applies. A follow-up that fails or cannot be used, a goal out of rounds, the
  same findings twice, no planner or no checker leave the goal `needs_you` (`check`), never `failed`. A person's pass
  is final and, where the latest check had failed, or a goal check was queued and none passed, appends
  `task.waived {checkId, criteria, deliverables}`; their
  findings queue another follow-up plan.
- **The orchestrator** (`tasks/orchestrator.ts`). `settle(goal)` runs in the transaction of every change to a goal's
  work, and on the timer. It reads the goals that count against the same limits as that one (`GOAL_SCOPE`, under Goal
  limits: those that look into its tasks, replay for it or try its proposals, and the one it looks into) and no other
  work of the workspace, so what it costs grows with the goal and not with how much waits. It makes `ready` every
  `waiting` task whose prerequisites are `done` and whose `when` holds (a task whose `when` is false is `done` with result `skipped`),
  and queues a `work` attempt for each `ready` task. A step whose `requires` names a memory entry the snapshot lacks is
  `done` with result `skipped`, with a note. A goal due a **checkpoint** (its Play's `checkpoint`, or `[limits] checkpoint`
  for a goal with no Play) queues nothing: a ready task needs a person (`checkpoint` with `reason: "scheduled"`,
  `until` and `since {at, runs, ms}`), and the goal is stopped when nobody answers within `checkpoint_timeout`. The other checkpoints (`budget`, with
  `limit`, `value` and `used`, `limit: "storage"` in bytes, and `stalled`, whose goal-wide form carries `value` (the
  threshold) and `used` (the tokens)) have `until: null` and never stop the goal. `holdForCheckpoint` holds every task of a
  goal while a checkpoint of its schedule, of a used-up limit or its storage, or of a goal-wide stall is open. `running_tasks`, the daily cap,
  a goal's limits, pauses and priorities are not applied here but at `claim` (section 6), so every
  attempt that waits is a `queued` row and the queue is one list. A task is `running` from the moment a runner claims its work.
  `settle` then stops the goals whose checkpoint nobody answered, closes superseded goals and finished heal tasks,
  holds or lets go goals at a limit or without room, and settles replays, each over those goals alone.
- **The timer** (`tasks/tick.ts`, every 15 s) settles only the goals something is due for with no change of their own:
  those whose tasks or attempts changed since its last look (`markDue`, from `setState`, `insertTask`, `queueAttempt`
  and a refused upload); those with a checkpoint past its `until` (`tasks_needs_you`); those with a limit of which a
  runner holds an attempt; those whose elapsed time ran out while their work is queued, now or for a later time (each
  goal's own limit, the workspace's files now and its Play's `[budget]` as the goal began with; where the files limit none,
  only goals of a Play and those that count for another goal's are looked at); those that have come to have waited long enough to give way to a
  newer identical goal since the last look; and, after a workspace's snapshot changed, its goals with work due or at a
  checkpoint, with every old waiting goal looked at again. It reads what is under way, never what ended or what only
  waits for a person. When the Governor starts to serve, every goal that has not ended is settled once, 50 at a time,
  each in its own transaction, letting other work in between (`settleAll`); a goal that cannot settle is logged and holds
  back no other.
- A **priority** (`low`, `normal`, `high`) and a **pause** of a task are the audit event `task.steered` (`{priority, paused}`, the latest of the task wins; the schema has no column for them).
  A task's priority is its own, else that of the nearest ancestor that has one; it is paused when it or any ancestor is. `tasks/priority.ts` reads them and `tasks/queue.ts` holds the one function that orders the queue; a task summary's `paused` reads the same events in SQL.
- **Directions** (`tasks/steer.ts`). `task.steer {instruction}` on a goal that has not ended (INVALID_INPUT for a sub-task)
  writes a note with no attempt under the person's or token's name and the audit event `task.instructed`; it never writes
  `task.steered`, whose latest row orders Run next. A note with no attempt and not Brain's own is a direction (the changed
  goal of a checkpoint included): offers carry them apart (`context.directions`), `task.get` marks them, and the task text
  and a reopened session's note give them under "Directions from people (newest wins)", above the shared notes. One set
  aside (`task.discarded {directions}`) reaches no attempt, and one a token gave that no person has allowed (`withheld`:
  the ids `task.instructed {held}` names less those `task.allowed {directions}` names, appended when a person confirms)
  only the planner that answers it; `stopTask` of a goal sets such ones aside. A goal with sub-tasks and a `planner` is replanned (below). Any other goal is told: the
  `work` attempts under way get `payload.direct`, a goal's plan attempt that runs is stopped and queued again, and the
  waits of a one-agent goal are woken; a token's direction to such a goal first makes it `needs_you` (`confirm-plan` with
  an empty `replan`), and while that is open no attempt that ends moves it on (`resumeOwnWork` takes it up).
- **Live delivery** (`engines/steering.ts`). `ack` and `renew` answer `steer: [{id, author, text}]`, the directions after
  the offer's latest (`payload.said`), for an attempt with `payload.direct`, until it ends. The runner gives each once to
  a session whose engine `steers` (`EngineAdapter.steer`; Pi queues it as a steering message, which a session about to end
  takes first, and says `heard`), else it ends and goes on with them (`yield: steer`). `complete` carries `heard`; work
  that completes `succeeded` with a direction after both `said` and `heard` is queued again and only that run checked.
- **Asking work to yield.** A pause asks the task and under it, a replan the tasks done again and a hand-over the task
  (`payload.asked`: `pause`, `redo` answered as `steer`, `handoff`; the last two stand over a pause); a resume takes a
  pause back. A claim clears `asked` and `direct`, since its offer holds every direction. Attempts of other kinds are never
  asked, so an approved call (`act`) is never ended or repeated.
- **Replanning** (`tasks/replan.ts`). `openReplan` queues a `plan` attempt on the root with `payload.replan {reason:
  direction|stalled, directions, byToken?, initial?, summary?, refusals?}`, merging an open one and stopping plan and
  goal-check attempts. While it is open (`replanOpen`: such an attempt, or the need `confirm-plan` with `replan`),
  `startReady` and `blockOf` (wait `replan`) hold every sub-task with no started attempt in its round, `advanceWaiting`
  and `followSubtasks` move nothing, and work under way goes on. The offer carries `context.replan` (every task under the
  root: id, title, goal, agent, state, clipped result, effects that succeeded or may have). `readReplan` (pure) reads
  `{summary, keep, redo: [{id, why, goal?, agent?}], drop, add}`: unknown or twice-named ids refused, drops take what is
  under them, a redone group its children, dependants of what is redone or dropped (and of their groups) that started
  are redone unless kept; a Play's goal takes no `add` and no agent change; a redo's agent must meet the task's declared
  needs. Two refusals ask again, then `noChange`. It is applied at once when `confirm_plans = "auto"` (never for
  `byToken`) or nothing changes (never for `byToken` or `initial`), else the root is `needs_you` `confirm-plan` with the
  `replan` proposal (kept, redone, dropped and added with `effects`: calls by tool and what they were made on, pull
  requests, and how many more) and `proposal`, its digest, which `task.confirm` must name (STALE_VERSION else).
  `task.confirm` applies it (`applyReplan`, which
  reads each task again) or, with `discard`, appends `task.discarded`. Applying: a redone task ends its queued, check and
  judge attempts, asks its running work to yield, expires its approvals, drops its question and wait, gains a round and
  the room for it, and is `waiting`; appends `task.redone {round, calls, why}`. No row of `checks` is written, so every
  reader of verdicts (and `round` alone is none) takes the change for none: the next run's `findings` and a handoff read
  why from these events (`redoneOf`), and a verdict is compared only with those since the latest of them; an attempt of a round a task has left decides nothing (`attemptEnded`). A dropped task never started is deleted, else it
  is stopped and `done` `skipped` (held by `task.dropped` until its unknown calls are settled); skipped tasks hand no
  state commits or accepted results on. Groups over them run again; added tasks are inserted; `task.replanned` and a note
  of Brain's say what changed and what was done outside and is not undone. A stall of a planned goal under `auto` opens a
  `stalled` replan once between checkpoints (`mayReplanStalled`), and a change that changes nothing opens the stalled
  checkpoint.
- **Yields** (`afterWork`, `attemptEnded`). An attempt completes `held` with `yield {reason, changed?}` when it ends on
  purpose: `slice`, `drain`, `approval`, `question`, `subtasks`, `steer`, `pause`, `wait` or `handoff`; the reason and the replies it counted (`turns`) are kept
  on its payload. A held work attempt is followed by what holds it (a pending approval, a running `act`, a question, open
  sub-tasks) and otherwise the task is `ready` again, the round unchanged; of several candidates only the held ones are
  queued again. A yield is no failure: no try, no heal. A `plan`, `check` or `judge` attempt given back by a drain is
  queued again at once, the same payload and tries; work a drain, a direction or a pause gave back keeps its tries too.
- **Slices** (`tasks/slices.ts`). When a slice ends, `judgeSlice` notes `moved` on its payload: true when the runner
  says the working copy or `/out` changed, or when a call succeeded in it (a tool call by name and input digest, or an engine
  call by name and input) that the slice before had not made. Two slices that moved nothing since the goal last continued put
  the task in `needs_you` with a `stalled` checkpoint; the 100th slice of a round (`MAX_SLICES`, counted since the work was
  last given up) fails it with the limit `slices`. Before work goes on, `roundSpent` fails the task with the agent's limit
  when the round has used it up: the sum over the round's work attempts back to the last one that gave the work up (a
  failure of its own, or a stop), leaving out failures tried again for the infrastructure. An attempt the Governor ends
  (`closeAttempt`) reports nothing: its turns are those of its latest save point.
- **Goal limits** (`tasks/budget.ts`). The goal a task counts for (`budgetRootOf`) is its own, or the one whose task a
  `heal:`, `learn:` or `eval:` goal was started for (the trial of a proposal, whose id is the approval's, for the goal of
  the task that proposed); its scope is that goal and, recursively, every goal started so for one of its tasks, found by
  the partial index `tasks_created_by` (`ON tasks(created_by) WHERE parent_id IS NULL`), and the trials of its tasks'
  proposals, found along `approvals_task`. Limits are
  those of the active `brain.toml` and of the root's Play `[budget]`, the stricter non-zero value, plus the
  `task.budget_raised` events of the root. `usageOfGoal` sums the usage rows and run times of the scope (`used`), and the
  same with each offered or running attempt counted for its whole allowance (`held`); it is read once per goal and queue
  pass (`Standing.goals`), only for goals with a limit, and the queue view reads the raises and the use of all its goals
  together (`readGoals`). At `claim` the attempt's allowance (`payload.allowance`: turns,
  tokens, microUsd, activeMs, and which of them the goal bounds) is fixed in the claiming transaction: per limit the smaller
  of what the agent's round has left and a share of the goal's remainder over its queued attempts (at least `GOAL_FLOORS`),
  plus what this attempt already used in earlier runs. The money of it is reserved in `usage`; under a daily cap an agent
  with no spend limit reserves a share of the day's remainder (at least 5 cents, at most a tenth of the cap). A requeued
  attempt's reservation is dropped until it is claimed again. `blockOf` answers `goal-budget` when less than a floor is left
  of what is held. `holdBudgets` (in `settle`) puts one
  task of a goal whose limit is used up and that has work waiting into `needs_you` (`budget`), cuts running attempts past a
  limit of time (stopped, and their work queued again), and resumes the held tasks once the limit is no longer used up.
  `task.checkpoint` with `raise {spendUsd?, tokens?, activeMinutes?, elapsedHours?}` records the raise (money needs
  `admin`) and refuses to continue while the limit is still used up. A failure a goal-bounded share explains is recorded with
  the `goal.*` limit and the work goes on instead of failing; work a budget ended while a call of it was unknown goes
  back to `ready` once that is settled (`continueAfter`), where a checkpoint or the daily cap holds it. `max_subtasks` and `max_depth` are checked (`capProblem`)
  by `readPlan`, the `task.create` tool, `for_each` (the group needs a person), `task.edit` and `task.create` of a Play.
- **Progress** (`tasks/progress.ts`). In the transaction that ends an attempt (`attemptEnded`, and `closeAttempt` for
  one the Governor ends), `noteProgress` writes `payload.progress {set, new, result?, since, counted}`: digests of the
  working-copy diff, of `/out` files (kept artifacts and the files of its save point), of each finished call (tool, input,
  `ok` and the answer with digits and spacing normalised; `task.note` and `task.ask` left out), of passed verifications, of
  criteria a goal check found met, of results a check passed and of a plan's tasks; at most 200, new ones first. State
  commits are not counted: their ids differ for the same tree, and the diff says what they hold. `new` counts those no
  attempt of the goal had; `since` and `counted` are the tokens since the last new evidence, read from the latest record
  before it, `counted` started again by a checkpoint's Continue and by a retry. A work attempt that leaves `new` 0 with
  `counted` at or past `stagnation_tokens` appends `task.stagnation {stalled: true, tokens, threshold}` on the goal; new
  evidence, Continue or a person's answer to a change of the plan appends `stalled: false`; while a change is open
  `holdForCheckpoint` holds a stalled goal's work without a checkpoint. `startReady` reads only that event (`holdForCheckpoint`), never the
  attempts. A replan, where one may be made without asking (section 5, Replanning), goes before that need. `task.get.progress` counts criteria,
  the latest verification of each task, distinct digests, the latest record and the storage; `progressWords` is the
  sentence of checkpoint summaries, Teams cards and webhook `data.progress`.
- **Proof** (`trust/proof.ts`). `setState` of a root to `done`, `failed` or `stopped` (not the goal of an evaluation)
  leaves `writeProof` for the end of the transaction (`beforeCommit`, `db.ts`), so it sees the whole tree as it ended and any later change of the result.
  `proofOf` reads rows and the snapshot, hides the workspace's secrets (`tools/hider.ts`) in every text before cutting it,
  and keeps at most 200 rows of each list. Its baseline is the first file named `baseline.md` among the saved files, in
  the order of the tasks, quoted when it is UTF-8 of at most 64 KiB and named otherwise. `openCalls` picks the calls with
  an effect it leaves open (unknown, failed, or allowed and never made, none that the task later made again with success
  with the same input), each a point `unknown-call` or `failed-call` with the recorded reason; the summary counts them
  (`calls`) and, among the allowed ones, those not seen to happen (`approvals.personFailed` and so on). It stores `proof.json` and
  `proof.md`, links them with kind `proof` (replacing the earlier two) and each file it is about with kind `proven`
  (adding to what earlier proofs of the goal listed) and appends `task.proved {title, state, digest, markdown, verified, criteria?, calls?}` (what lists and the outcome measures read
  without the document; `criteria` when the goal has any, `calls` when it leaves some open). `task.get.proof` gives a goal that ended the summary of the stored JSON, whether a person keeps it, and until
  when the bulk and the proof are kept; the file listing shows them as `out/<goal>/proof.{json,md}` (among its 3,000 newest kept files the listing holds 1,000 results and changes
and, apart from them, 1,000 files of proofs).
- **Evaluations** (`evaluation/run.ts`; docs/model.md, "Evaluation cases"). `task.create`'s `prepare` reads what is run and
  stores its snapshot: the active one, a candidate (`candidateSnapshot`: the folder with the change applied, validated and
  stored, nothing committed), or for a pack a synthetic folder whose `brain.toml` names only that pack, with the admin
  workspace's models, projects, limits, data level and trust domain, its content read from the copy (`loadWorkspace`'s `held`). The run
  is a root with no agent and `created_by = eval:<own id>`; each repeat of a case is a root `eval:<run>:<case>` (a Play as
  `createFromPlay`; an agent's work as a goal with one sub-task, which takes the reviewer, rounds, target score and
  outputs of the case's `step` from the snapshot, kept as the goal's `inputs.replayedStep` for `stepOf`; else a planned goal), its outcome the case's `expect`; every
  sub-task copies the prefix, so `isReplay` reads one column. A tool test is a `check` attempt on the run with
  `payload.verify = [{kind: "proof", tool}]`. `settle` calls `settleReplays`: a replay in `needs_you` is confirmed (a plan,
  a change of it, a sign-off) or ends `failed` with why (`eval.gave_up`); `verifyExpected` queues a goal-level verification
  (`payload.expect`) once a replay's tasks are done, before its goal check; a failed goal check plans no follow-up; no
  scheduled checkpoint applies. When nothing of a run is under way, `finish` scores it from rows (`reportOf`: goal state, the
  expected files and rows, tokens and cost of the goal's tree, unmatched calls), appends `eval.finished` (and `pack.evaluated`)
  and ends the run `done` or `failed`, in that transaction. `GOAL_SCOPE` counts a run's replays in the run's budget (a range
  on `tasks_created_by`). Replays are left out of healing, superseding, `platform.repeats` and `platform.tasks`, Insights,
  `/metrics` goal counts, Home's goals and events, `tasks.list` (replay goals, not the run), Teams and webhooks (`evaluation`
  on their state events). `task.get.report` is the run's report for every task of a run; every command that answers or changes
  a task refuses a replay (CONFLICT) but `task.stop`, which stops a run with its replays.
- **Trials of proposals** (`evaluation/proposal.ts`; docs/model.md, "A proposal is tried before it is approved"). `planFix`
  works out what is tried while it checks the proposal, before the approval's transaction: for a change of the workspace's
  files a candidate snapshot (`candidateSnapshot`) holding also a case drawn from the failed or learned-from task
  (`evaluationDraft`, left out when the record makes no valid case of it), the saved cases the change reaches (the agents,
  Plays, tools and skills whose definition differs between the two manifests), each with its baseline from the latest
  `eval.finished` on the base snapshot (`baselineOf`), and the changed script tools with a `test.sh`; for the platform's
  pack sources, `packSnapshot` of the touched packs as the folder has them and as the proposal makes them. In the
  transaction that creates the pending approval, `startProposal` makes the run: a root whose **id is the approval's**,
  `created_by = eval:<approval>`, `inputs.evaluation = {cases, proposal: {base?, tried, mustProve?, retested?, judges?, planner?, unreadable?}}`, its
  tool tests queued. `settleReplays` starts its replays only once those pass (a skipped test holds them back only where
  `mustProve` names its tool) (`startCases`: `eval:<approval>:<case>` on
  the candidate, `eval:<approval>:<case>:base` on the base for a case with no recorded baseline). `comparisonOf` reads the
  verdict from rows each time; nothing of it is part of the approval's subject. `Approval.evaluation` carries it for every
  `workspace.fix` approval and `Approval.fixed` the recorded outcome. The tool call answers `pending` with `evaluating`,
  and the runner then does not wait: an engine that yields ends at once (`yield: approval`), another is told the call is
  held. `approval.decide` refuses `approve` (CONFLICT) while the run has not ended; while `comparisonOf` names `blocked`
  tools (a test that failed, or one of `mustProve` that did not pass), with problem `evaluation: proof` and whatever the
  reason; and on `regressed` without a reason (INVALID_INPUT); its event carries `evaluation` and `despiteRegression`. A rejection and an expiry stop the run. The
  run's `eval.finished` carries `proposal`, the verdict and the base replays' results, and `lastCases` leaves it out.
  `planFix` writes, tries and previews only the files whose text differs from what the workspace has, its packs'
  included (`changedFiles`, again at the commit), refuses one that would hold a secret's value, and for a heal, a
  learning task and a set-up any change of a judging agent (`judgesOf`) or of a step's `review_by`, `judge`,
  `target_score` or `approve`. A change of pack sources that would not load is refused (`packProposal`) unless the packs do
  not load without it either. When the run ends, `savingOf` (a quarter or more) is kept as `saves` in its goal's output,
  which the order of the inbox reads.
- **Fix outcomes** (`tasks/store.ts`). `applyFix` appends `fix.applied {approvalId, heal, commit}` on the healed task; the
  first time that task then ends `done` or `failed`, or needs a person after a failed check, `setState` appends `fix.verified` or `fix.failed` on
  `approval:<id>`, unless every failure since was the infrastructure's or a person waived a check.
- **Storage** (`tasks/storage.ts`). Before an upload is stored, the goal's bytes (the sizes of the distinct digests linked
  to its tasks, `context` links aside) plus a new one are compared with `goal_storage_mb` plus the `task.budget_raised {storageMb}` of the goal.
  An upload past it answers `STORAGE_LIMIT` and, when it is larger than any file refused and not yet answered, appends
  `task.storage_refused {used, bytes, limit}`; the goal is held until there is room for the largest of them, a later raise
  or Continue, and one let go for want of nothing any more appends `task.storage_freed`. `holdStorage` and `holdForCheckpoint` put a task of a
  held goal into `needs_you` (`budget`, `storage`), and `blockOf` answers `goal-budget` with `limit: "storage"`.
  `task.checkpoint` with `raise.storageMb` (admin) must make room for what was refused.
- **Archiving** (`tasks/archive.ts`, hourly). The open roots of each active workspace that have not changed for
  `archive_after_days` (along `tasks_workspace_state`, which holds when each task last changed), at most 20 a workspace
  an hour, are stopped when no task of them was updated, no attempt created or finished, no event or
  note written since, nothing runs or is queued for later and no call is unknown: result "Archived: nothing happened for N
  days. Retry to continue", event `task.archived`. `task.retry` clears the old result, and a plan that was never confirmed
  waits to be confirmed again. Events are dated by the Governor's clock (`dateEventsBy`).
- A `work` attempt's result moves the task to checking (after the verifications above): a `check` attempt for `review_by` (or the base pack's `checker`
  when the step names none) receives the goal, the result, the tool calls and the working-copy diff, and returns
  `{pass, score?, findings}`. Pass (and `score >= target_score` when set) continues; otherwise the task is queued again
  with the findings while `round < max_rounds` (default 3), and after that it is `needs_you`. When the checker would be
  the agent that produced the result, when the workspace has no such agent, or when the checker's answer cannot be read,
  a person checks. A person's pass is final; a person's "no" starts another round with their findings.
- `candidates = N` (or a list of agents) queues that many `work` attempts in separate working copies; a `judge` attempt,
  or a person when `judge = "person"`, keeps one. A judge answers `{"keep": <attempt id, or position from 1>, "findings"}`.
  The judgement is the check of the kept result, unless the step also names `review_by`.
- `approve = true` makes a passed task `needs_you` for a person's sign-off before `done`.
- A task that groups sub-tasks is `done` when all of them are `done`; its result is the result of its last sub-task that
  was not skipped. A `failed` or `stopped` sub-task makes its parent `needs_you` with retry, edit or stop.
- A sub-task an agent adds with the `task.create` tool belongs to the calling task, which waits for it: the calling
  attempt yields `subtasks` once its session is over, and the task is `waiting` until its sub-tasks are done and then goes
  on with their results. A `task.ask` question makes the task `needs_you` when the attempt ends (at once, `question`, on an
  engine that yields); the answer is in the next attempt's context and in the call's recorded output.
- **Hand-over** (`tasks/handover.ts`). `task.edit` `change` with only `agent` on a started task (a sub-task, or the
  one-agent goal itself; other fields refused) calls `handOver`: `fitting` refuses an agent that lacks a need
  (declared plan needs, tools asked with an effect, `files.write` after changes or a writer's files), queued work and
  check and judge attempts are stopped, running work is asked `handoff`, approvals, question and wait are dropped,
  `task.handed_over {from, to}` and a note are written, and a failed or stopped task is revived. Attempts of the old
  agent decide nothing (`handedAway`, which `workFacts`, `attemptEnded` and `continueAfter` read); `roundUse` counts
  only the claiming agent's work. `resumeOf` drops the session of another agent and puts the goal handoff before the
  task's when the agent changed or none of its engines is the save point's; with nothing saved the offer carries
  `context.handoff {from, text}` until the new agent has run once. `task.get` answers `handover` (the other agents with
  what each lacks) for a task that may be handed over, and in its full view `handoff` for a goal (`composeGoalHandoff`,
  `GOAL_HANDOFF_CHARS` 16,000).
- **Waits** (`tasks/wait.ts`). A `task.wait` call stores its wait as its output (`{status: "waiting", on, why, untilMs,
  check?, every?, event?}`; `readWait` is the pure reading of the input): that row is the one record of the wait, and
  `openWait` reads it along `tool_calls_task`. The runner ends the session (`yield: wait`; with `callback` once the
  session is over, the address leased like a secret so no event, result or saved session holds it), and a session that
  ran to its end with a wait open is followed by the wait, not a check (`afterWork`, `waiting`). `startReady`, after
  the checkpoint's hold, queues what carries it: for `time`, `event` and `callback` the work itself with
  `available_at_ms` at the deadline and `payload.wait {call}`; for `check` one `act` attempt (a `read` tool, no
  approval, offered with no projects and no inherited states, as every check act) after `every`. `attemptEnded` reads a
  check's answer in code (`checkEnded`): met, five failures in a row or the deadline end the wait; else the same row is
  queued again with a new call id and twice the delay, at most an hour (or `every`, if longer), never past the deadline.
  An event (`wakeByEvent`, from the GitHub hook, along the workspace's open waits on `tool_calls_waiting`, whatever
  their tasks have queued, so a task held with no attempt queued hears it too), a callback (`POST
  /hooks/wake/<attempt>.<HMAC of the attempt with the digest key>`, 64 KB, each body once in `webhook_deliveries`) and
  `task.steer {wake}` end it at once (`wake`): the queued work becomes due, a queued or running check is stopped. Due
  work resolves its wait in the transaction that offers it (`reachWait`). Ending a wait writes `status`, `by`, `at` and
  the payload (cut to 8,000 characters, with a note that it is data) on the call and appends `task.woken`; offers carry
  the ended waits (`context.waits`), and a reopened session is answered from the record. A queued wait is `blockOf`'s
  `external` (read before `backoff`), takes no share of a goal's or a day's budget meanwhile, is not retried by
  `recoveryOf` before it ends, keeps its goal from being archived, and is cancelled when its task ends.
- `task.edit` adds, changes and removes sub-tasks of a task that groups them, as long as the sub-task has no attempt yet.
  Its list of changes is one edit: removals apply first, then changes and additions, and only the result is checked
  (every `after` names a sub-task of the same task, none waits for itself), so the order of the list does not matter.
  `task.stop` stops a task and everything under it (attempts end, pending approvals expire); on a goal that is archived it
  closes it for good (`closeArchived`, a person only, FORBIDDEN to a token): the goal is stopped anew, proved again, and a
  `task.stopped` after its `task.archived` makes retention count from that moment. `task.retry` brings back a
  task that failed or was stopped, and with it its sub-tasks that did; it also takes a task that needs a person because a
  sub-task failed or was stopped. A revived task loses its old result, a revived goal starts its stall count again, and a
  goal whose last state before it ended was waiting for its plan to be confirmed waits for that again.
- **Context** (`attempts/context.ts`, a pure function; `attempts/record.ts` reads the record; docs/model.md, "What an agent is
  given"). A task's offer holds its goal, what done means, what happened to it before (findings of failed checks, why a
  change of the plan had it done again, the
  outcome of calls a person decided after an attempt ended), the answers to its questions and every direction of its
  root, never cut; the results of the tasks it waits for (the copies of a `for_each` step each on their own) sharing
  48,000 characters, at least 4,000 each; for a round after the first, the answer of its last run that came to its end
  (`context.previous`, 48,000 characters); every note of Brain on its root and the newest 20 of agents; the three best
  `memory_index` matches of the words of its title and goal; the date where the workspace is (`task.today`); and the agents, tools and Plays only for a plan and a
  set-up, the agents alone for work with `task.create`. What it cuts (results, the answer before, older agent notes, results under review
  and their calls, a wait's payload, a replanned task's words) it stores whole for an agent that reads files, as
  artifacts of kind `context` linked to the attempt (never served to people or listed, dropped when the task ends),
  and names in `context.referenced`; the runner writes them under `/work/.workspace/context/` and the task text says
  where beside each cut. A tool's answer longer than the 16,000 characters a model is sent (`engines/tool-calls.ts`) is written there
  whole by the runner, as `answers/<call>.txt`, for an agent that reads files, and the note at the cut names it; the folder is opened
  without following a link and must still be where the runner made it, so an agent that swapped it is only told the plain note. Pi's own
  `read` is cut at a whole line and says the next `offset`. The attempt's payload keeps `context {chars, parts, omitted, tools?}` of its latest offer, to
  which the runner's status events add what it could not place (`omitted`) and how many tools it presented (`tools`);
  `task.get` returns it with `view: "full"`. An `act` and a check that verifies by running are given no context. The
  newest 1,000 agent notes are listed; older ones are counted, and read only to write notes.md whole for an agent that reads files.
- What the screens read is answered by the Governor, not worked out by the web app. A task summary carries
  `createdByName` (the person or API token that started it; absent for a goal a trigger or Brain started), `goalTitle` (the goal it belongs to) and `waitingForYou` (the
  tasks of its tree, itself included, in `needs_you`); a goal with `waitingForYou` above zero is shown as needing a
  person; `paused` (it or a task it is under is paused, and it has not ended) and `idle` (it is running and neither it nor
what it holds has an attempt offered or running: the screens show it as waiting). A sub-task of `task.get` also carries its
  `goal` and `waitsFor`. `task.get` also answers `plan` (the summary and the changed agents of the latest plan used), each
  note's `direction`, the last actions of each running attempt (`attempts[].doing`), `toolCallCount` and `unknownCalls`;
  with `view: "summary"` it leaves `toolCalls` empty, whose inputs and outputs grow with the work (`full`, the default,
  is what tokens and the MCP server read). Each list is bounded in the database (`tasks/record.ts`): the newest 500 attempts,
  checks, calls and stored files, 300 notes and 200 approvals, together with what reading the task needs however old: attempts
  under way, the latest attempt of each task by kind and candidate and its latest failure, the latest check of each round,
  every call whose outcome is unknown, the latest file of each name, the newest 100 directions and every pending approval.
  `omitted` counts what is left out, with the active time of the runs left out and how many runs of each task they are; the record keeps it all. A job offer reads the newest 200 calls of an attempt.
  An approval carries `rootTaskId` and `goalTitle`, and `applied {at}` once a `workspace.fix` it allowed was made (the
  goal's page then shows its preview with a way to each thing); a note and a pull request carry the `taskId` they belong to.
  A task summary carries `microUsd`, of a goal its whole tree's, and `unpriced` where a run used tokens of a model the
  task's files give no price and reports no cost (one reading of its usage rows), with `tokens` where none of it is priced; Home's goals carry the same three, and
  `changed` on a done goal in which a `workspace.fix` was approved and made, whose line says so.
  `tasks.list` takes `rootsOnly` and `search` (title or goal text, case-insensitive), both applied before `limit`, and
  `order` (`newest`, the default, or `oldest`), so a page holds the newest or oldest matches (a search of words reads the
  goals of the workspaces until the page is full). Every list is read a page at a time: it reads one row more than `limit`
  and answers `next`, the `cursor` of the page after it (a key on the time a task was made and its row, `created_at_ms`
  and `rowid`, then the group the row was listed under; null at the end), so no goal is lost or read twice while goals
  arrive and every goal of a thousand or ten thousand is reachable. With `rootsOnly` it takes `play` and `agent` (the Play
  of a goal, and the agent of its first step, which is what "the agent of a goal" means since a goal has none itself; ""
  is none) and `counts`, a list of `state`, `play` and `agent`: the answer holds, for each, how many goals each value
  holds under every other filter, and `total`, how many goals the filters leave. A state is counted as it is listed: a goal
  with something that waits for a person under it is `needs_you` and in no other state, one of an evaluation's cases is
  in none (`tasks/goals.ts`; a test holds each count to the length of its list). `group` (`state`, `play` or `agent`)
  lists the goals group by group, the states as a person is served (needs you, failed, running, ready, waiting, stopped,
  done), a Play or agent by name with none last, each group newest or oldest first and the cursor going on from one into
  the next, and `groups` names the group of each goal listed. The counts are one statement each over the workspace's goals
  (about 20 ms at 10,000 goals, 60,000 tasks, measured with `scripts/bench`'s seed), asked for on a list's first page only;
  no index was added for them. With no `workspaceId` it lists
  every active workspace the caller sees (a token: its own), reading that end of each along `tasks_workspace_created` and
  summing up only the rows it answers; it checks the caller
  itself (no session: UNAUTHENTICATED; a workspace they do not see: NOT_FOUND). Each goal it lists carries `links`, its chain: one per task of it with no sub-task, the task's state or
  `verified` (done, the last check of its round passed, and nothing of it waived). A task summary and an overview goal
  carry `waived` for a done task or goal with a `task.waived` event (read along `events_subject`): the web app shows it done, never verified. They carry `unmade` for a done goal whose latest `task.proved` has `calls`: Home, Work and the proof card say "Done in part"
  (`lib/progress.ts`, `lib/verified.ts`); so do the overview's `events` and `goalsDone` (Live and the village) and the
  `lastTask` of `schedules.list` (the Scheduled tab). Its `state` filter counts a goal with a waiting sub-task as `needs_you`, not `running`. A goal started from a Play is titled by the Play and the start of its first text input
  (`Fix an issue: The login page shows…`); a goal a person typed is titled by its first line.
- **Recovery** (`recoveryOf` in `tasks/decide.ts`, the one table; docs/model.md, "Recovering from a failure"). A runner
  names why an attempt failed (`failure.cause`: `runner-lost`, `rate-limit`, `endpoint`, `setup`, `overflow`,
  `bad-answer`, `conflict`; `retryAfterMs` for a rate limit); the Governor names `budget` (`withLimit`: the daily cap or a
  goal's limit explains the refusal). The table answers `retry` (after `delayMs`, counting a try), `wait` (queued again at
  once, no try; `blockOf` holds it), `person` (a `check` need with `cause` for work, else the check or judge goes to a
  person as before; a plan fails) or `fail`. Waits grow from 5 seconds to an hour, 13 tries in all (about seven hours:
  `RETRY_DELAYS_MS`); a rate limit waits at least the provider's `retry-after` (at most a day), which the gateway notes on
  the attempt (`payload.limited`) when every route refuses; `endpoint` counts no try while the gateway notes that every model asked was away
  (`payload.unreachable`: no connection, or 502 to 504; a call that was cut off or timed out says nothing), at most 100
  times in a row (`recovery.outages`), and the wait then carries `outage`; a file error of the runner itself
  (`isLocalFileError`) is no infrastructure and fails at once; a bad answer is tried 3 times in all (`ANSWER_TRIES`); an
  overflow once more with `payload.recovery.compact`, which the offer carries as `resume.compact`. The retry is an attempt
  of its own that carries the payload of the failed one, without what its run left (what it pushed and saved is found on
  the failed one, and its offer, allowance and yield are its own), with `payload.recovery` saying why and what was tried;
  the failed one is marked `retried`, so what it used still counts in its round. `blockOf` answers `backoff` with that
  cause. An `act` attempt is never retried on its own.
- A check whose findings repeat the previous agent check's (of the rounds since a change of the plan last had the task done again; the same words by at least 0.6, Jaccard on word sets; findings under eight words must have the same words) does not
  start another round: the task needs a person, with `repeated` set on the need so the screen says so.
- A task that fails (a work or plan attempt ended and no retry is left) is healed (`tasks/heal.ts`), in the transaction
  that failed it, when the active snapshot has a `workspace-healer` agent and `[healing] mode` is `auto`. The heal task is
  a goal with that agent whose `created_by` is `heal:<failed task id>`: that is its only link to the failed task, which is
  what makes "once per task, and again only after its latest heal's fix did not help, three at most" (`mayHeal`), "never a
  heal or learning task" (the root of the failed task is neither) and the daily cap (heal tasks created since 00:00 UTC
  against `per_day`) plain queries. A later heal's goal text starts with the fixes that did not help (message, reason,
  diff). Its title is `Heal: <task>`, a step nobody titled read as words with its goal's title. A failure that every failed
  attempt of the task marks `infrastructure` is not healed and says so in a note of the failed task's goal. The goal text
  holds the evidence, each part cut to a size, and the files of the agents, tools, Play and `brain.toml` involved, read from
  the workspace folder or the pack. `task.get` carries `heal` (the latest heal task's id and state) on the failed task, and a
  task summary carries `heals` (id, title and goal of the failed task) on a heal task, which is how the screens link the two.
  A heal task that waits for a person is stopped when the task it heals is `done` (`tasks/heal.ts`, in `settle`).
- **The interaction layer** (docs/model.md, "The conversation of a goal"; `apps/web/src/interaction/`). The Conversation (the thread of a goal's page, its questions and its composer)
  and the entries of a run (the page "As it works", the engine's own calls of the Evidence) are drawn through TanStack AI (`@tanstack/ai-solid`'s `useChat`, `@tanstack/ai-client`, `@tanstack/ai`; the user's decision of
  2026-12-04), as a **presentation and client-state layer and never an orchestrator**. What the library owns: the messages and their parts in
  memory (a cache, never persisted: no storage or persistence adapter is turned on), the stream of a message's chunks into parts, the state of a
  tool call, and the client-tool mechanism. What Brain owns, all of it: whether a goal runs, its state, its mutations, approvals and
  persistence; the library's own developer-tools bus is given a target that keeps nothing (`quiet.ts`: a no-op target set as the global the
library reads), so no message, chunk or tool call is announced on `window` or on the global, and none is queued in the library; the thread is the goals of the Play `ask` with `about` (`tasks.list`, read along the partial expression index
`tasks_about` on `(workspace_id, json_extract(inputs_json, '$.about'), created_at_ms)` for roots of the Play `ask`; the summary of such a goal
carries `asked`, the goal it was put to), each question a goal, each answer its result, each tool
  its recorded call. The folder is the one adapter, and every import of the library comes through `library.ts`, so taking the library out
  touches that folder and `screens/Task.tsx`'s one lazy import. `projection.ts` is pure: for one Ask goal, a `Projector` is told what the
  record holds (its work attempts' events, the draft being written, the goal's state and result) and says only what it has not said, in AG-UI
  chunks (`RUN_STARTED`; one assistant message `a:<goal>` whose text chunks are the answer-channel texts, a draft being the text it will
  become so that it is typed out and then ended with the record's own without being said twice; tool calls and their results as
  `{ outcome, output }`; `RUN_FINISHED` or `RUN_ERROR` by the goal's state, and again as a new run if a goal that waited for a person goes on).
  Narration, usage, status and save points are not part of a conversation. `goal.show` becomes the client tool its action names
  (`showEvidence`, `showPlan`, `highlightStep`, `openDocument`, `filterWork`) once its call succeeded, with what Brain checked of it: the tools
  have no `execute`, the page draws a button, and a press answers the library's tool call after opening the view; the Governor never sees
  them as anything but a read call. `thread.ts` is the connection, a `SubscribeConnectionAdapter` (`live: true`), which is how **a run that is
  already going is observed with no user message**: the library's subscription yields chunks whenever the thread's observers produce them, a
  question typed here is a `send` that only starts an Ask goal (`task.create`; the same observers then read it), and a `send` the library makes on its
  own (after a presentation tool was answered; the last message is not a user's) starts nothing and is answered with an empty run. History is
  built once before the library is given anything (the questions are read four at a time; earlier ones when asked, 30 more each time; a
  look every 10 seconds at the newest question, one row, finds one that someone else asked and reads the thread again, never while a
  question of the page is being answered): every question that is over is replayed through a standalone `StreamProcessor`, the
  same projection and the same shapes as live; one still being answered is given only as its user message, and its observer replays it from the
  start. The observers read as the transcript does (`task.get` summary and `task.events` after a cursor per attempt, at the live stream's
  changes and every 10 seconds while a run is under way, never while the page is hidden, backing off after a failed read and giving up after five),
  and `dispose` on leaving the view stops them; no `task.stop`, steer or any write is made by observing. `send` is the only write, and a
  refusal of the Governor (a viewer) is said in its words. Security: an answer's text is Markdown through `Markdown` with `plainLinks`, a tool's
  output is shown as the evidence cards show it, never as markup; the viewer cannot start a goal. Weight: the library and the view are one lazy chunk,
  fetched when the view opens (a browser test proves no chunk with the library is requested before), measured and budgeted by itself
  (`docs/resources.json`, `web.lazy.interaction`; `scripts/resources/web.mjs` reads its files from the list `index.html` carries, the
  files beyond the task page's), and the words of the view are in that chunk too (`interaction/strings.ts`), so no catalogue grows. Supply
  chain: `@tanstack/ai` 1.11.0, `@tanstack/ai-client` 1.4.0 and `@tanstack/ai-solid` 1.3.0, all MIT, with 13 runtime packages in all
  (docs/wiki/tanstack-ai-interaction-layer.md); the agent skills `@tanstack/ai` ships are not approved (`permissions` in
  `pnpm-workspace.yaml` sets `skills: false`), and nothing needs them.
  **The kit and the run (w11tanstack).** `kit.tsx` makes one chat UI with the library's `createChatUI` (the components it ships in
  `@tanstack/ai-solid/ui`) and fills each slot with Brain's own renderer: the text part is `Markdown` with `plainLinks` (plain text while it is
  the message being written, typed out at a reading pace, at once under reduced motion), a tool part of any name is the evidence card `Call`
  (the library is given a widget for every tool name), the two tools a person acts on (`goal.propose`, `goal.show`) are the direction card and the
  button of `cards.tsx`, the activity messages `saved` and `diagnostic` are a mark and a quiet line, and the library's generic interrupt
  fallback is the pause of a goal. `projection.ts` has one set of chunk makers for two shapes: `Projector`, which says only what it has not
  said about one question (an assistant message `a:<goal>`), and `runChunks`, which is pure and complete for one attempt (a message `e:<seq>`
  for each text, call and save point, the draft as `d:<attempt>`), made again from the bounded window of events the page holds
  (`lib/transcript.ts`: `Held`, `append`, `prepend`, `entriesOf`) each time it changes; the library's messages are a cache of it, set with
  `setMessages`, and keep their identity by sequence number so that what a person opened stays open. The library's connection for a run says
  nothing: the record is read by `data/transcript.ts` as before (`task.events` after a cursor, every 10 seconds while a run is open and in view,
  never while hidden). **The light shell:** the page of a goal, its heading, the cost, the fold, the announcements and a run's plain list of
  words and calls (`LightEntries` in `components/Entries.tsx`) belong to no chunk of the library. It draws the same entries with the same
  Markdown, the same call cards (`components/Call.tsx`: input, output, outcome and the settled note), the same save marks and quiet lines as the
  kit, so a run is whole before the chunk arrives or with it blocked, and keeps its shape when the library takes over. `lib/transcript.ts`
  (`entriesWithAnswers`) pairs each answer with the latest call of its id that has none, as `runChunks` does (a call is `tool:<seq>` or
  `native:<seq>` for the library, so an id an engine reuses within one attempt is two calls). The chunk (`interaction/entry.ts`, the library,
  the kit, the conversation and its words) is requested when the browser is idle after a run is drawn (`requestIdleCallback`, at most 1.5 s)
  or when a goal has questions, waits for the person or is asked its first question (`components/GoalAsk.tsx`), or when a conversation surface is drawn (below), and never by the entry or by a page that draws none. The kit makes the messages of the held events again only
  when those change; the message being written is a small one made apart as it grows. The engine's calls in Evidence are listed 100 at a time. A
  Conversation whose chunk cannot be had says Brain cannot be reached, with Try again, and the rest of the page stands. **Interrupts:** the Governor owns every pause. A goal that waits for a person is told to the thread (`Thread.waitsFor`) as a run that
  finished with an interrupt and no binding, which the library classes `unbound`: shown, with `canResolve` false, and withdrawn when the record
  says the goal goes on. It is told only for a person who may decide it (`mayDecide`, `lib/model.ts`); its button takes the page to the decision of the
  task it names (`data-task`) and gives the cursor to the decision's frame, never to a button in it. The decision forms (approve, answer, check, plan, checkpoint, failed sub-task) are Brain's components in a chunk of their own (`DecisionBody`), drawn inside the interrupt (below).

  **Conversation surfaces (w12tanstack, the user's decision of 2026-12-04: "TanStack AI components wherever it is needed, replacing existing
  components if possible").** The Home composer and the New goal box (`components/home/GoalBox.tsx`, which also is the box that describes a
  change), the steer dialog (`components/SteerDialog.tsx`), the decisions of the Inbox and of a goal's page (`components/Decision.tsx`:
  approvals, questions, checks, checkpoints, plan confirmations, memory proposals, failed sub-tasks) and the preview of a set-up
  (`components/ApprovalView.tsx`) are conversations: turns made of Brain's own parts, and pauses. `interaction/turns.tsx` is the surface, light
  code that belongs to the pages: the page gives it `messages` (library `UIMessage`s built by `card()` and `said()`: a person's words as text, a
  reading, a proposal or a preview as a `structured-output` part), `pauses` and a `Draw` (how its own components draw a structured part and a
  pause). It draws them itself, at once and for good if the chunk cannot be had, and the chunk is requested on idle after a surface is drawn
  (`interaction/chunk.ts`, one request for all surfaces, the one lazy entry). When the chunk is there and the region is calm (no focus inside
  it, no field with words in it, nothing open or busy, and no key, press or change in it since it was drawn), `interaction/Surface.tsx` takes over: the library's message list (`UI.Messages`, `UI.Message`, `UI.Part`) and
  interrupts (`UI.Interrupts`) draw the same parts through the kit's `structuredOutput` widget and generic interrupt widget, which only
  call the page's `Draw` (`DrawContext`): so one set of components draws both, and the chunk carries no widget of the pages. A region in use
  is looked at again for 20 seconds, and one that was touched is left as it is until it is drawn again (the next decision, the next opening), so the arrival of a chunk
  never costs a person what they typed or the keyboard (browser test: a held chunk, an answer typed, the chunk released). The pause is
  told as `Pauses.tell` always has (`interaction/pauses.ts`: a run that finishes with an interrupt and no binding, which the library classes
  `unbound`): the library draws it and can never resolve it. **Resolution is Brain's, never the library's** (no `resolve`, no resume, no
  tool approval): a decision is made by a person's press on the decision's own form, which calls its command (`approval.decide` with the
  digest of what was shown, `task.answer`, `task.check`, `task.confirm`, `task.retry`, `memory.decide`) with the same role checks and
  the same refusal of a stale decision; the form reads the authoritative record (`task.get`) and a refresh rebuilds from it. **Typed forms
  stay typed**: the library has no form part (its `StructuredOutputPart` is a result, and an interrupt's `responseSchema` is for the library's
  own resume), so the fields (an answer, findings, a reason, a new goal, a change request) are Brain's forms rendered as the interrupt's
  widget. **The Inbox's list stays Brain's list** (rows told as interrupts would be remade at every live update, because the library replaces its interrupts wholesale for each run that finishes with an interrupt outcome, `InterruptManager.hydrate` in `ai-client/src/interrupt-manager.ts`, and a row a person is on would lose the keyboard; the list keeps its rows by key, its J and K flow and its counts); the decision it opens is the interrupt. **Ask Brain to explain** adds a turn: the press starts one question of the Play `ask` about the decision's goal (`decision.explain.question`, with the question or summary the decision asks, a short title; read only) and the turn only follows that goal (`interaction/Asked.tsx` with the thread of "The conversation of a goal"), below the decision, so a page drawn again, the record changing or the handover to the library never asks again. **Turns and pauses keep their identity**: both surfaces draw them by key (`Keyed`, `Index`), a structured part is drawn once and reads its own live values, so a record read again never remakes a form, a live region or a focused button. **A question put on Home is
  answered where it is put**: the Ask goal is started by the composer (`task.create`) and `?ask=<id>` names it (and only a goal of the Play `ask` is drawn; any other is dropped from the address), so a refresh draws the same
  answer from the record, a second question replaces the first answer, and the keyboard goes to the answer once, with "Brain has answered." said politely when it is written; `Asked` follows it with `Thread` exactly as the conversation of a goal follows its questions. Documents may come with
  a question. What the library lacks, with its types: no quick replies (`ChatUIPartKey` in `ai-client/src/ui/types.ts` has no such part), so
  the suggested Plays stay as they are; its input slot is not used for the Home composer or the steer box, because the slot's element would be
  remade when the chunk arrives (the lesson of w9: a text box that is remade empties); the composer, the steer box and the decision's fields are
  therefore Brain's elements next to the library's list of turns.


  **The look of a conversation (w14look, the user's decision of 2026-12-05: "I don't see any UI change", option A: Brain's own components on top
  of TanStack AI, taking visual patterns from kitn UI without depending on it).** The spike (`~/.cache/brain-chief/spike-kitn.md`) found
  kitn UI pre-alpha, with a global Tailwind theme, English-only strings, a keyboard bug in its tool panel and 50 to 94 KB of brotli on top, so
  it is not a dependency. The look is a small vocabulary in `apps/web`, made mostly of classes in `index.css` so that the main graph and the
  chunk draw alike: **the thread** (`.thread`, one ordered list), **the turn** (`components/ui/Thread.tsx`: a mark, a role named in words, a
  body; Brain's turns on the start side, a person's own words as a **bubble** on the end side, both mirrored for Arabic because only logical
  properties are used), **the tool panel** (`.tool-panel`, `components/Call.tsx`: a native `<details>`, so Enter and Space both open and close
  it, which the spike's library did not), **the confirm card** (`.confirm-card`: the frame of a decision, whose edge is the orange that means it
  needs you) and **the composer** (`.composer`, `.goal-box`: one rounded sheet with the text, its attachments, "Context: this goal" and a send
  button; at the foot of a goal's thread it is `position: sticky`, never `fixed`, so the phone's bar and the thread's end stay clear). The words
  are the catalogue's (`thread.*`, `ask.*`, French and Arabic included); streaming text stays in a log with `aria-live="off"` and is announced
  once when it ends; motion is the page's `enter` and honours `prefers-reduced-motion`. TanStack AI still owns the conversation state behind
  `interaction/library.ts`; the Governor stays the authority and a decision is taken only by a person's press. **The page of a goal** is that
  thread (`screens/Task.tsx`, `components/Cockpit.tsx`, `components/GoalAsk.tsx`): the person's goal (of a Play, what they gave it: `Task.inputs`) and documents, Brain's reading, its plan,
  its work as it works, what was said on the way, what waits for the person (once, as a decision turn), what came of it, and then the
  questions put to the goal, with the composer at its foot. The proof, the cost, the limits and what the goal leaves are a side panel beside it
  (below it on a phone). The thread and the light composer are drawn by the main graph and ask for no chat code; the conversation (the
  chunk) is requested when the goal already has questions, when it waits for the person (its pause is the conversation's), or when the person
  asks the first one, and the first question typed in the light composer is handed to it, never typed again; with the chunk blocked the
  error stands above the light composer, which keeps its words as its draft until the conversation has taken them, and "Try again" asks for
  the chunk again. A decision that waits is the first turn after the question (what the person came for), the composer dock leaves room
  under it for what has focus. **Home** puts the composer under the heading, large, with the thread under it (what Brain
  understood, then a question's answer typed out); **the Inbox** draws a decision as the card of a Brain turn, with Explain as the turns under
  it. Weights: see "Resources" (the grouping threshold of the pages' shared code is 8 KB, measured).
- **Asking about work** (docs/model.md, "The composer" and "Asking about work"; `tools/ask.ts`). `goal.list` and `goal.get` (Brain-run,
  `read`; run in the transaction that records the call) read only `task.workspace_id`: every statement names it, so a goal of another
  workspace is answered as one that does not exist. `goal.list` scans the 300 newest real root goals of at most 90 days along
  `tasks_workspace_created` (never the asking goal, a replay or an evaluation), leaves out what the caller may not receive (counted in `withheld`, before the words are looked for, so the words say nothing of it), filters by words after secrets are taken out of the first 8,000 characters of each text (read with `substr`; the level of a goal is cached by snapshot, and by root too in a platform workspace, whose goals differ by what they read of others), says `cut` and `back_to` when the scan stopped at 300,
  and answers at most 50; `goal.get` reads one root goal's tree (200 tasks at most): 30 steps, the latest 10 checks, 10 failed attempts
  and 20 calls, each text cut. The caller's `clearanceOf` is applied to each goal's `levelOf` (a goal that may not be received is
  counted in `withheld`, not shown). Both refuse once the root goal's person (`created_by`) is no longer a member or admin of the
  workspace, as `accessOf` says now; a token keeps its own role and a trigger's goal was checked when it was made. No command, query,
  table or column is added: the Play, the agent `answerer` and the tools are files of the `base` pack. For a question put to one goal
  (the Play's optional input `about`) `goal.get` adds `said` (the answer-channel texts of the goal's latest three work runs, read from the end of each
  run's events along `(attempt_id, seq)`, at most 8, hidden of secrets and cut) and `documents` (names), and two more read calls exist,
  `goal.propose` and `goal.show`, whose goal is always that `about` (a goal of this workspace, root, readable by the answering models; else
  refused in the words of a goal that does not exist), which write nothing but their own call record: `goal.propose` takes at most 2,000 characters
  and three a question and refuses a goal that has ended; `goal.show` names a step of the goal or one of its documents or some words, checked.
  `tasks.list` takes an optional `about` (needs the workspace, lists roots only) and reads `json_extract(inputs_json, '$.about')` along
  `tasks_workspace_created` from the goal's `created_at_ms` on.
  On the web, `lib/intent.ts` is the composer's pure rule set (words, Plays, role in; mode, reason, Play and cron out), and
  `Markdown` draws an address `/w/<workspace>/tasks/<goal>` as a link inside the app.
- **Searching the history** (docs/model.md, "Searching the history"; `tools/history.ts`). `history.describe`, `history.search` and
  `history.read` (Brain-run, `read`) share `readingOf` with `goal.*` (`tools/ask.ts`: the asking goal, the person still a member or admin,
  `clearanceOf` against each goal's `levelOf`, the hider of secrets, the address of a goal), so the rules cannot differ. **No table, index, command
  or query is added and nothing is written on an event.** The choice was measured first (a synthetic 48,600 events of 56 MB over 270 goals,
  better-sqlite3 on the dev machine): an FTS5 table over the events took 1.1 s to build, added 77 MB to a 109 MB file (+70%) and would cost a
  second write on every event, with a first query of 41 ms; a substring scan of the whole corpus took 135 ms with `lower()` and 26 ms per
  10,800 rows with `LIKE`. A call therefore takes the newest 60 root goals before `before` (a time and a row, so that goals of one millisecond are none skipped)
  along `tasks_workspace_created` (as `goal.list` does for 300), keeps them while the events they hold (one count each, along the primary key)
  stay within 2,000 (`EVENTS`; the newest is always kept), then reads their records along `tasks_root`, `attempts_task` and the primary key
  `(attempt_id, seq)` with `LIKE` on each plain word of the event's extracted text (never of its JSON, whose field names would match every
  event), takes at most 300 candidate rows per kind (`cut` is answered whenever one list reached that), looks for the words again in JavaScript
  (the database folds ASCII case only) after secrets are taken out of the text as far as the database cut it at 8,000 characters and what could
  be the start of a secret at that cut is taken off (`scrubDraft`), ranks them by the words found and then by time and answers at most 25.
  Measured in `vitest` on this machine (270 goals, 48,600 events, 107 MB, half of the events results of 4,000 characters; 204 MB and 8,000
  characters in brackets): a search 9 to 15 ms (15 to 25 ms) and `history.describe` 10 ms (14 ms) with the round trip, where counting 3,000
  events instead of 2,000 took 12 to 19 ms (22 to 32 ms) and an earlier scan of 60 goals with `LIKE` on the JSON 51 ms. The scan runs on the
  Governor's thread and is bounded by those 2,000 events, not by their size: the worst case is 2,000 results of 8,000 characters. The Governor's
  resident memory was not measured under repeated calls (the test process's rose from 230 to 244 MB while the database file doubled); at most 300 texts of 8,000
  characters are held per kind, and the harness has no line for history in `pnpm bench:resources`. `pnpm resources` explains
  the statements (926, none reads a table that grows through). A ref is `event:<attempt>:<seq>`, `goal:<task>` or `check:<id>`; `history.read`
  resolves it through the attempt's, task's or check's own workspace and then through the goal's `readable`, so a foreign, a missing and an unreadable
  record are refused in the same words. `sourcesOf` accepts only the exact forms of a ref (`goal:<id>`, `event:<attempt>:<n>`, `check:<n>`, each id at most 64 characters) and opens each
  with `around: 0` as `history.read` does, which refuses an event number that is not a stored text, the calling goal's own records being allowed; the proposal
  keeps them as the `sources` key of its stored concept (`memory_proposals.body`), `memory.decide` writes them to `memory/<name>.md` and `memory.search`
  answers them (`ConceptFacts.sources`, read by `readConcept`). The web shows them under a pending proposal (`MemoryDecision`). What was not measured:
  the quality of a real model's use of the tools (the fixture proves that a fact only an earlier run said is found, opened and cited, and that no other
  workspace's history is reachable; `tests/core/history.test.ts`), and a demo-sized database (20,000 audit events, 270 goals) and the Governor's resident memory under repeated calls on the demo host: the
  check to run later is the Play `ask` with a real model on twenty questions whose answer lies in the words of earlier runs, with and without the
  three tools, counting the answers that name the right goal.
- **Improving how work is done** (docs/model.md; constants and types in `contracts/src/strategy.ts`).
  `findingsOf(workspace)` (`tasks/strategy.ts`) reads, with no model, the 1,000 newest ended goals of 90 days that are real
  work (along `tasks_workspace_finished`), groups them into kinds (the Play, else `kind_key`; the 20 with the most verified
  goals, 10 or more), and makes the findings: `model` and `limits` per agent not of `BRAINS_OWN` (results from `runsOf`,
  rounds along `attempts_task`), `check` (findings of failed checks, figures and case taken out, secrets hidden),
  `reviewer` and `sequence`. A limit is measured on the rounds of every verified goal read, whatever its kind.
  `workspace.stats` (Brain-run, `read`) takes the calling attempt's clearance (`clearanceOf`, as the platform tools), puts
  a goal's title or finding in its answer only where the `levelOf` of that goal may be received (else the words say they are
  not shown and the `check` finding is not fixable), and answers them with each agent's results by model and the
  current text of the files the fixable ones are about. `planFix` takes a call of the Play `optimize`'s `optimizer` only
  when `backedBy` accepts every written file against the findings as they are then (only `agents/*/agent.toml` and
  `plays/*.toml`; `routing`, `model`, `limits`; a step's `goal` and `max_rounds`), with the judging, proof,
  budget, case and `FIX_LOCKED` rules of a heal; the subject carries `expected` (the findings answered) and `replaces`
  (the files before), bound by its digest, and the trial is a workspace proposal with no source. `applyFix` then
  `startWatch`: the watch (agents, plays, what was written and replaced, the `measure` of the 50 goals before) is kept in
  `instance` under `strategy:<workspace>`, with the audit events `strategy.applied` and `strategy.watched` on subject
  `strategy:<workspace>`. `setState` of a goal to `done` or `failed` leaves `watchStrategy` for the end of the
  transaction (a savepoint of its own; a failure is logged): with open watches it counts, along `usage_agent` and
  `tasks_workspace_created`, the first 20 goals started after each, and judges `worse` (acceptance down 0.10 or median
  cost up 5%); a regression opens a goal `created_by = revert:<approval>` for the optimizer, whose `workspace.fix` is
  taken only for exactly `replaces` while the files are still as written (`checkRevert`), and whose approval is its check
  (`approvedBy`); one that changes nothing becomes a `check` need with `cause: unchanged`, and so does one opened where
  no `optimizer` agent is left. Reverts and optimize goals are
  not healed, learned from, superseding or watched. `insights.improvements` reads pending approvals with `expected`, the
  events and the open watches in the reading worker.
- **Learning** (`tasks/learn.ts`; docs/model.md, "When a goal succeeds"). `setState` of a root to `done` leaves
  `learnFrom` for the end of the transaction (`beforeCommit`, in a savepoint of its own: a failure is logged and never
  keeps the goal from ending). Code decides: no `heal:`, `learn:`, `eval:` or `revert:` origin and none of `BRAINS_OWN`
  (`tools/repeats.ts`) at work; the snapshot's `distiller` and `[learning] mode`; no task past round 1, failed check, own
  failure, rejected approval or `task.failed`, `task.stopped`, `task.edited`, `task.instructed`, `task.replanned`,
  `task.handed_over` or `task.waived` event in the tree, no open call with an effect (`leavesCallsOpen`, the proof's
  rule) and a passed check; 15 succeeded `tool_calls` and `native.result` events of its work; the busiest agent that
  reads files. The key is
  `domainDigest` of that agent and the goal's words (`wordsOf`), kept with the agent in the learning goal's
  `inputs.learn`; "once per job" and `per_day` are range reads of `learn:` goals on `tasks_created_by`. The goal is
  `created_by = learn:<goal id>`, queued at once. `task.get.learned` links the source goal to it, a summary's `learns`
  back.
- Closing a waiting goal that a newer identical one superseded (`tasks/superseded.ts`, docs/model.md) looks from both
  sides and never through the history. `settle` looks at each of its goals that has waited long enough and, for one that
  has a result, at the older open goals of its kind that wait (`tasks_kind_open`). The timer looks at the goals that came
  to have waited long enough since its last look and have a newer identical goal with a result (one query that looks at
  each kind once, `CANDIDATES`): at every old one at start and after the workspace's files changed. Candidates are `needs_you` tasks of kind `check`, `answer`, `approval`, `confirm-plan` or `failed-subtask` whose
  `updated_at_ms` is at least `[cleanup] superseded_after_hours` old. The newer match is a task of a goal made later with
  the same `kind_key` (the same Play and deep-equal inputs or, without a Play, the same goal text), and
  for a sub-task the same `step_id`, `item_index`, agent and title (and goal when it has no step), in state `done` or
  `needs_you` with kind `check`. The goal is stopped with `stopTask` only when no task of it that has an agent is
  `ready` or `running`, none has an attempt queued, offered or running, and every `needs_you` task of it is superseded; each stopped task, and the heal goals of any of them, gets a
  `task.superseded` event (`by` the newer task, `byState`, `hours`) in the same transaction. `task.get` and the task
  summaries read the latest such event as `supersededBy`. A heal task is never the newer match, and
  `superseded_after_hours = 0` closes nothing.
- The decisions are pure functions over plain data (`tasks/decide.ts`); `tasks/orchestrator.ts` reads the facts and
  writes what they decide.

## 6. Attempts and runners (`attempts/`, `protocol.ts`)

Runner routes under `/runner/v1`: `enroll`, `challenge`, `hello`, `heartbeat`, `claim`,
`attempts/:id/ack`, `renew`, `events`, `artifacts`, `tool-call` (ask to run a workspace
tool with an effect), `approvals/:id` (poll a pending approval), `brain-tool` (run a
Brain-run tool), `secret` (lease a named secret for a tool), `model-token`, `complete`,
and `blobs/:digest` (snapshot manifest and the files it names).

- A request is JSON and is answered with the response type of `protocol.ts` as JSON (`artifacts` sends the file's bytes
  with its fields in the query, `approvals` and `blobs` are GETs, and `blobs` answers bytes); a refusal is `{error: {code,
  message}}` with its status. Everything after `hello` carries the session token as a bearer credential; an attempt
  route names the fence it was offered, and `LEASE_LOST` (409) says the attempt is no longer that runner's.
- Enrolment: a one-use token (15 minutes); the runner registers an ed25519 public key and proves it by signing a
  challenge. A Governor started with `BRAIN_LOCAL_RUNNER_TOKEN_FILE` writes such a token to that file (owner-only) at
  each start while no runner is enrolled: the runner started beside it on the same machine enrols with no person involved. `hello` answers a session token (12 hours; only keyed digests of tokens are stored). `hello` and `heartbeat`
  (every 10 s; a runner silent for 45 s is not online) report capabilities (plain names the operator declares, such as
  `bash`, `python3`, `curl`, `docker`, plus `native-tools` when an engine can be given its own tools: it runs sandboxed,
  or it is the fixture; and `host:<name>` for each host command its launcher's health lists, which the operator cannot
  declare by hand), engines, free slots and resources (below). A tool's
  `needs` are matched against them. `heartbeat` answers the attempts the runner should stop.
- **Placement** (`missing`, `attempts/placement.ts`, used by `claim` and by the queue). First the trust domain: `runner.token`
  stores `domains` on the token, enrolment copies them to the runner (`runners.domains_json`, recorded in
  `runner.enrolled`) and nothing a runner sends writes them. A runner fits when the workspace's **active** snapshot names
  no `runner_domain` and the runner has no domain, or names one of the runner's. Then an engine of the agent, the tools'
  `needs`, and `native-tools` for an agent with `native` other than `none`; an `act` attempt needs what its tool needs
  and, for a host command, `host:<name>`. The queue says `domain` when no online runner serves the domain, else what the
  runners of the domain lack. The queue view then fills the online runners in dispatch order (`placeOn`,
  `tasks/queue.ts`): each entry takes a slot, memory and CPU of one that can take it; `ahead` and the estimated start
  count the entries before it that wait for any of the same runners and those runners' slots; with a free slot and no
  room anywhere it waits `{kind: "resources", needMb, freeMb, needMillicores, freeMillicores}`, with `over` when it ran
  out of that much memory and no runner online that could take it gives a sandbox more.
- **Resources** (`attempts/placement.ts`; docs/model.md, "Where work runs"). `hello` and `heartbeat` report `resources`
  `{memoryMb, cpuMillicores, sandbox}`: what the runner may hold and the most one sandbox gets, kept in
  `runners.resources_json`. `reservationOf` says what an attempt takes on a runner: the agent's `[resources]` (else the
  profile its `native` implies; sizes in `contracts/src/resources.ts`), one size up when `payload.recovery.over` holds the
  MB it ran out of (nothing on a runner that has no more), a tool sandbox for an `act` or a verification that runs a
  script, zeros for a call that runs in no sandbox; always within the runner's sandbox and capacity. `claim` gives an
  attempt only when its reservation fits what the runner's offered and running attempts leave (one grouped sum along
  `attempts_queue`), writes it to `payload.reserve` in the same transaction, and the offer carries it as `reserve`. An
  entry that does not fit is passed over; one that has been due for ten minutes (`STARVED_AFTER_MS`) ends the claim, so
  nothing behind it is given to that runner. The runner clamps `reserve` to its own sandbox (`sandboxSize`) and hands it
  to the launcher for the engine sandbox and a verification's. The launcher answers a closed engine sandbox's output with
  `exitCode` when the container ended by itself; 137 (and a verification command or sandbox killed with it) fails the
  attempt `{reason: "limit", cause: "memory", limit: {name: "agent.memory_mb", value, agent}}`, which `recoveryOf`
  retries once with `over` when the runner could give more.
- `claim` takes the first queued attempt that is due (`available_at_ms` is not later than now: `dispatchOrder` reads no
  other, so any number of attempts waiting for a retry starve none; the `queue` query reads those apart, the soonest 100
  with the count of the rest in `later`, and they are left out of `attemptsWaiting` and of `oldest_queued_seconds`) and this runner fits in the order of `dispatchOrder` (`tasks/queue.ts`, the same function the `queue` query uses, so the
  screen is the dispatcher's own order): priority (`high`, `normal`, `low`), then the attempt's turn within its workspace at that priority, where the turn counts the
  workspace's offered and running tasks first and then its queued attempts oldest first (this is the round-robin that stops one workspace starving the others), then age (for `high`, the
  task promoted last first). It leaves out a workspace that is paused (`limits.paused`, absent in an older snapshot means false), a paused task, a workspace with `running_tasks` (when not 0) distinct tasks offered or running (an attempt of a task that already holds a place is let through), and
  one that `blockOf` finds over a limit of its goal, one whose spend of the day plus what the attempt would hold would pass the daily cap. A runner fits when `missing` (below, Placement) names nothing it lacks. `claim` returns a **JobOffer** whose `agent.limits` are the attempt's allowance (above, Goal limits; `activeMs` when the goal limits active time): what is left of the agent's limits for the round, never 0 for a cap that is set, and 0 for no cap. A model with no price that may answer the attempt bounds an agent's `tokens = 0` at 2,000,000. An
  offer not acknowledged in 30 s is taken back; a Governor that starts gives every offered and running attempt a fresh
  offer or lease (`renewLeases`); `ack` starts a 60 s lease that `renew` extends (`renew` answers `stop`
  for an attempt whose task was stopped, `yield` for one asked to end and `steer` for one given directions, section 5); an expired lease (or the removal of the runner) requeues the attempt, and its next
  offer moves the fence. A lost runner is retried at once the first time, then after the growing waits; a save point newer
  than the one noted at the last loss starts the count of tries afresh, and the 100th loss (`MAX_SLICES`) or the 13th try
  without progress fails it. One exception (`releaseAttempt`): an `act` attempt that is `running` and whose call is not
  `read` and not carried out by Brain is failed and its call recorded as unknown (section 7); it is never offered again as
  it was. An `act` whose call Brain carries out is offered again, since Brain carries each call out once however often it
  is asked. An `act` offer never acknowledged ran nothing and is offered again.
- **What a claim reads** (`standing`, `tasks/queue.ts`). What is true of many queued attempts is read at once: their
  tasks, their goals' tasks and their steering, a level of the tree at a time (`events_steered`), the calls not known to
  have ended, and the goals with a change of plan open, once refused for storage or at a checkpoint for a used-up limit.
  An answer that depends only on a workspace, a snapshot or an agent is worked out once (`lacks`, `unready`), the day's
  spend once per workspace. So a claim runs as many statements with a long queue as with a short one. It passes over a
  workspace whole when it is paused or the runner does not serve its trust domain, and, before reading anything of its
  goal, over an entry that `running_tasks`, the daily cap or its goal's checkpoint holds (`heldAtOnce`). It stops at the
  first it can give. An entry that cannot be read or offered is passed over, in a savepoint, and logged once
  (`queue.entry_failed`), so it holds back none after it. The queue as people and `/metrics` see it places every entry the
  same way and is kept until the database is written to, 2 s at most; a claim never uses it, and `task.get` of a task
  with nothing queued under it reads no queue. An estimated start is the median of the last 200 successful runs of the
  attempt's kind, a verification counted apart from a check, read at most once a minute (`attempts_succeeded`).
- **Offered again.** `ack` answers `lastSeq`, the number of the last event the Governor holds of the attempt (0 for none),
  and the runner numbers its events on from it. A call id is `<attempt>-f<fence>-call-<n>` and names one call: `tool-call`,
  `brain-tool` and the call's approval refuse (`CONFLICT`) a known id with another tool or input digest (a call its event
  reported first, with an input cut to size, takes the whole input from the request).
- A runner sends a request of an attempt again (not `renew`) while the Governor cannot be reached or a proxy answers 502,
  503 or 504 for it, with waits growing from 250 ms to 5 s, until a lease's length has passed; a `complete`, for half an
  hour (a Governor that starts again renews the lease and takes it; one that had given the attempt away answers
  `LEASE_LOST`). Each may arrive twice and counts once: events by their number, calls by their id, a completion by its
  signature.
- **Files that go on** (`keptBefore`, `attempts/record.ts`). For a `work` attempt of a later round with no save point to go on from, by an agent whose `native` is
  `all`, the offer's `kept` names the `output` artifacts of the newest `work` attempt of the task (and candidate) that succeeded, and
  the runner puts them back in `/out` (`placeFiles`). For an agent that reads files each entry of `context.results` names the
  `files` that task was accepted with (a group's: those of its tasks, the newest of a name), 200 files and 64 MB over all, and how
  many are left out (`filesLeft`). What they name is in the attempt's `offered`, so its runner may read it.
- **Save points** (`attempts/savepoint.ts`). A `work` attempt reports where it stands with the event `savepoint`:
  `{engine, engineVersion?, session?, outputs?, stateCommits, baseCommits, usage}`. `session` and `outputs` are blobs the
  runner uploaded first as artifacts of kind `session`: the engine's session (at most 16 MiB) and a list
  `{files: [{name, digest, bytes}]}` of the files in `/out`, each uploaded the same way. The Governor refuses a save point
  that names anything its attempt did not upload so, or that is not of a `work` attempt (a runner leaves out a session the
  goal has no storage for, says so once and does not offer it again; files of `/out` or a diff with no room fail the save
  point, and at the end the attempt fails with `cause: "budget"` and the limit `storage`, to wait for room); it keeps it on the attempt's payload
  as `savepoint` (with its number, time and the last event before it), sets `stateCommits` to exactly those it names, and
  drops the `session` artifacts of the save point it replaces, with their bytes when nothing else names them (the bytes of a
  snapshot are stored for good and never dropped). A `session` artifact is in no `task.get`, no file listing and no
  download. A task that reaches `done`, `failed` or `stopped` drops all of its own and keeps only that and when its attempts
  saved. `task.get` gives each attempt `savepointAt`.
- **Going on from a save point.** The offer of a `work` attempt carries `resume` when there is something to go on from: the
  attempt's own save point when it is offered again, else that of the newest earlier work attempt of the same task,
  candidate and round that left anything, when that one has a save point (one that came to its end without a save point did
  newer work than any saved session, so nothing is resumed then). The state commits the offer names come from the same
  attempt. `resume` is `{from, seq, at, engine, engineVersion?, session?, outputs?, usage, handoff, calls}`: `calls` are the
  workspace and Brain-run tool calls of that attempt, each with the id the engine's session holds it under (`engineCallId`
  of the `tool.call` event) and its state: `succeeded` (one answered from the record included), `failed`, `rejected` (a
  person declined it, or it still waits for one) or `unknown` (an effect call with no end on record, or recorded as
  unknown); after an overflow it carries `compact`. Its digests, and those of the files the
  list names, are added to what the runner may fetch. `handoff` (`tasks/handoff.ts`) is at most 12,000 characters made from
  the record of this round's work, with no model and the same for the same record: unknown calls, what is still required
  (goal, outputs, findings), tool calls and outcomes, files in `/out`, notes, the agent's last words, the last 40 native
  calls (those after the save point marked). Every line of it that an agent or a tool wrote is quoted behind `| `.
- **What a lost run had used.** When the Governor takes an attempt back, it adds the tokens and cost of that run to the
  payload's `lost {tokens, microUsd, ms}`: the larger of what the run's usage events and the gateway measured, counted from
  where the run started, and how long it ran until its runner was last heard of. `ack` notes when a run started
  (`run.startedAt`); a goal's active time is `lost.ms` and that, to the attempt's end or now.
- JobOffer: attempt id, fence, kind, workspace id, offer expiry, task (id, title, goal, round, prior findings), context
  (see Context, section 5: prerequisite results, notes, answers, memory matches, the catalog as far as needed, and for `check` and `judge` the results under review with their tool
  calls, diffs and saved files), snapshot digest, agent (name, prompt digest, engine list, native level, `modelInCommands`,
  limits, tool names), the agent's skills (name, description, file digests), tools (per tool: description, effect, input
  schema, output schema when it declares outputs, file digests, network hosts, secret names, needs, timeout, `runs`,
  `hostCommand`, `mcp`), projects (name, repo, branch, access, setup, network, credential secret name, base commit), the
  state commits it starts from (section 8) and the git store's address, token and goal id, model (gateway URL and the
  routes the attempt may call, each with its API, name, window and compaction share: the agent's own model, or else the
  first model of each API; a workspace that names no model uses the admin workspace's), for `act` the approved call
  to run and for a check that verifies by running `verify`, what it runs. `context.outcome` and `context.verification`
  carry what done means and what was already verified. `contracts/src/engines.ts` names the one API each
  engine speaks. `task.outputSchema` is set for the work of a step with `outputs`; the task text then ends with the format the
  attempt must answer with, as it does for a plan, a check and a judgement, and the runner checks the answer, with one
  correction session (a first line `BLOCKED:` stands as it is). The queue holds an attempt none of whose engines speaks one of the routes (`unready`, `engine-model`), `claim`
  gives it only to a runner with one that does, and the runner picks the first such engine and calls that route.
- `events` appends to `attempt_events`; a `tool.call` and its `tool.result` also record the call in `tool_calls`, and a
  `savepoint` records a save point. An event
  whose number is held is kept once when it is the same, and refused (`CONFLICT`) when it is another.
  A request may instead carry no events and a `draft` `{after, text}`: the message the engine is writing, whole as far as it has
  got, scrubbed of secrets as a whole in the runner (`scrubDraft`: what could be the start of a secret is held back), at most
  `MAX_DRAFT_CHARS` (8192, its end, after a mark). Nothing is written for it: the Governor keeps the newest in memory
  (`attempts/drafts.ts`, one for each attempt, 512 at most, oldest let go first, none after 30 s without news (an old one also no longer names the answer), none once an
  event past its `after` is stored or the attempt ends; nothing runs on a timer: old ones are let go when another is kept),
  answers `task.events` with it as `draft` for a running attempt when the read reaches the end of the record, and counts it in
  the name (ETag) of that answer. A draft calls `markChanged` only when a `task.events` read named that attempt in the last 30 s (`Drafts.watch`, set in `prepareQuery`), so drafts nobody reads wake no page. `pnpm bench:stream` measures it (200 attempts posting a draft every 500 ms, 400 a second, with 30 and with 100 pages reading one attempt's events every second and a person steering and claiming): a draft post p95 0.4 to 0.5 ms, `task.events` p95 7 to 11 ms, a command p95 5 to 14 ms, a claim p95 3 to 5 ms with the load generator in the same process, 200 drafts of 1.6 KB held. A draft behind the record is refused in silence. The runner's spool (`spool.ts`) keeps only the newest draft, sends it alone
  after the events before it and at most every 500 ms (about 300 microseconds of the Governor's time each: 200 attempts that
  all stream cost a tenth of a core; with 64 running attempts each sending a draft every 150 ms, 430 a second, the p95 of `tasks.list` and `overview` together stayed at 6.4 ms, against 6.8 quiet), never again after a refusal (an older Governor, which takes no `draft`), and drops it when
  an event follows. An engine says `draft` in its event line (`engines/event-stream.ts` keeps one, hands it on every 100 ms,
  drops it when another event follows): Pi from its `message_update`, Claude from `stream_event` pieces (`includePartialMessages`),
  ACP agents from their message chunks, the fixture from `FIXTURE stream <ms> <text>`. Memory: 200 running attempts each holding
  a full draft hold 1.6 MB (measured with `Drafts` on JSON-parsed text; the bound is 512 drafts of 8192 characters, 8 MB at two
  bytes a character). Runner and Governor are additive in both directions: an older runner sends none, and a new runner's
  first draft is refused by an older Governor, which ends drafts for that attempt.
  `artifacts` stores bytes in the CAS (received as section 3, Stored files, says), linked to the attempt and its task (an upload repeated right after itself adds no
  second link; one the goal has no storage for is refused `STORAGE_LIMIT`). `blobs/:digest` serves only what the
  snapshots of the attempts the runner holds name (manifest, prompts, tool and skill files, memory entries, documents)
  and what their offers named.
  `secret` leases only a secret a tool of the attempt's agent declares, or the credential of a project.
  `tool-call` and `brain-tool` carry the commits the attempt's working copy stands on (`baseCommits`) and the state commits it has pushed so far
  (`stateCommits`); the Governor keeps them on the attempt from the first call, so it knows them before the attempt ends.
- **Replays** (`apps/runner/src/tools/mocks.ts`). The offer of a replay's attempt carries `mocks` (the case's recordings),
  no project that names or defaults to a credential and no state of one. `ToolCalls` answers every call not in
  `REPLAY_LIVE_TOOLS` from them (the same tool and input, else the tool's next unused one, else failed "no recording"),
  verification tools included, asks for nothing and leases nothing; an engine sandbox gets the model gateway as its only host
  and a verification's none. The Governor holds the same rule: for any task of an evaluation, `tool-call` and `secret`
  answer FORBIDDEN, so does `brain-tool` for a tool not in the list, `missing` asks no tool capability of a replay's runner,
  `unready` no project credential, and `endCalls` fails an unfinished call rather than holding it unknown.
- **A tool's test** (verify item `proof`): the runner runs `test.sh` through the launcher with `proof: true` (180 s), and
  passes it on exit 0 with a last line `<name>: ok` or `skipped`.
- **A check that verifies by running** (`apps/runner/src/verify.ts`) prepares the working copy on the checked state,
  puts the checked attempt's saved files in `/out`, runs the `setup` of the projects its commands name (all of them for a
  command that names none), then each item in order: a command in an engine sandbox of the agent (`work` writable, those
  projects' hosts only, at most 20 minutes) through its `exec`, a tool as any tool call (recorded as `tool.call` and
  `tool.result`) with `expect` read from its result. No engine session runs and `model-token` is refused. It completes
  `succeeded` with `output {verification: [{kind, name, pass, exit?, tail?}]}`; a runner with no sandbox fails it as the
  infrastructure's. Without a sandbox the commands run on the host only under the test-only switch that setup uses.
- A `work` attempt's save points and `complete` name `changed`, the projects whose tree differs from what the run
  started from (after its setup); the Governor keeps their union on the attempt.
- `complete` carries the result text, optional structured output, usage (with `turns`), an optional `yield` (only with
  `held`; one that saved nothing leaves what the work goes on from as it was), the working-copy diff artifact, the base
  commits, the state commits, and a receipt signed with the runner's key over the attempt id, fence, snapshot digest and result digest. The
  snapshot digest is that of the offer, which the attempt keeps: the task may move to another while the attempt runs (an approved
  `workspace.fix` refused because the files changed), and the completion is taken all the same. The
  Governor checks the receipt against the enrolled key and records it in the audit chain, and the audit verifier takes
  one receipt of an attempt under each fence (the `act` that polls a wait's check is queued again, and completes once a
  run). An `act` attempt ends `succeeded` with `output {tool, outcome, output}`.
- For an agent with `model_in_commands`, the offer says so and the runner gives the commands of the engine's own tools
  the gateway address and that token as `BRAIN_MODEL_*` variables (`commandEnv` of the engine port).
- The model is always reached through the Governor's model gateway, with a token bound to the attempt and its fence
  (`model-token`; good for as long as the attempt runs under that fence, however long): OpenAI-style at `/model/v1/chat/completions`, Anthropic-style at
  `/model/v1/messages`. The offer names the gateway at the Governor's base address, or at `BRAIN_GATEWAY_URL` where
  sandboxes reach the Governor by another one (the host's address on Docker's bridge, which the egress proxy is told to allow). The gateway forwards to the workspace's models of that kind (the admin
  workspace's, with its keys, when it names none) in order (the agent's own first; the next one on 402, 429, a server
  error, no answer or an unset key), holds the keys, and adds the token counts and the cost of each
  answer to `usage`: the cost the answer reports (`usage.cost`, in dollars), or else its token counts at the model's
  `input_usd_per_mtok` and `output_usd_per_mtok`. A model with no prices whose server reports no cost records zero, and
  `task.get` marks such an attempt `priced: false`; the token bounds that unpriced models make mandatory look at every
  model the gateway may try for the agent (`reachableModels`, `attempts/models.ts`), those of a goal at every agent of
  its snapshot. The gateway refuses a call once the attempt has used the tokens or the
  money of its allowance, whatever its agent, or the workspace its daily cap. The commands of
  an agent with `model_in_commands` are given `/model/v1/commands` as their address, the same two endpoints under it, which
  refuse from `WRAP_UP_SHARE` (80%) of either. At `complete` the larger of the gateway's cost and the runner's is
  settled; the gateway's token counts stand when it measured any.
- **What the gateway costs.** It shares the Governor's process; `GET /metrics` says the answers it relays now
  (`brain_gateway_streams`), the bytes it relayed (`brain_gateway_bytes_total`) and its work on a call before the model
  is asked, from the request to the first fetch (`brain_gateway_overhead_seconds`: the token, the limits, the body and
  the database). `pnpm bench:gateway` measures `v1/query` and the event loop while 0 to 32 answers stream at once. The
  gateway moves to a process of its own only if, over 15 minutes, `v1/query` p95 passes 100 ms and the loop's p99 delay
  50 ms while answers stream, both being under with none, or the benchmark breaks that at an installation's runner slots
  (measured and decided in `docs/wiki/plan-reliability-and-weight.md`).
- **Choosing a model by results** (`tasks/stats.ts`, pure and loaded by the reading worker too; `tasks/routing.ts`).
  `runsOf(workspace, agent)` walks `usage_agent(workspace_id, agent, day)` from today back, over the agent's work attempts of
  the last 90 days, until it has the 1,000 newest tasks (by the day of their runs), so its cost does not grow with the
  history, and reads those tasks, their attempts, checks and what asked a person. Each answer is one task as one model ran
  it: accepted by the checks that name an attempt of that model (`checks.attempt_id`) with no failed check of an earlier
  round of the task, not accepted where such
  a run failed other than for infrastructure and none was checked then; done and verified only for the model whose attempt
  the latest check names (else the latest that gave a result), which also takes the cost and time of the checks.
  `resultsOf` keeps it for 10 minutes per agent. Queueing a plan has the reading worker read the results of the workspace's
  agents (`readAhead`), which a claim waits for (2 s at most), so that composing the planner's catalogue reads no history
  on the main thread: it says what was last read. `claim` (`take`) calls `routeOf` for a work attempt of an
  agent with `routing`: `chooseModel` over the candidates (allowed, of the trusted one's API), the trusted one when the task is
  a check of it has failed or a run of it failed other than for infrastructure, the least tried one when the task is reviewed, is no replay
  and `sha256(task id) mod 10 = 0`; a run that goes on keeps the route of the latest run of its round and candidate that did not
  fail. The route is `payload.route {model, why, trusted, samples, accepted, acceptance, medianMicroUsd, similar, unpriced}`;
  `buildOffer` offers that model's route alone, the usage row names it and the gateway tries it first, then the trusted one.
  `missing`, `unready`, the unpriced bounds, readiness and the platform reads take the trusted one as the agent's model
  (`namedModel`). A plan attempt's catalogue adds each agent's "accepted first time n of m, median $c" (from three judged; each task
  once, as the model that ran it first came out).
  `insights.routes` is computed in the reading worker from the same reading, per agent, model and engine (60 rows at most).
- **What a model may receive** (`attempts/cleared.ts`; levels and their order in `contracts/src/data.ts`, browser-safe).
  The manifest carries a workspace's `data` only when it is not `internal`, and a project's and a model's as written, so files that
  name no level keep their snapshot digests. `levelOf(task)` is the highest of `dataOf` (the workspace and its projects) over the
  task's snapshot and the active one, and, for a platform workspace, over `payload.read` of the goal's attempts (and of the goal a
  `heal:` or `learn:` goal looks into), read along `tasks_root` and `attempts_task`. `modelsAt(workspace, manifest, level)` splits
  `modelsOf` into allowed and withheld; a model's clearance is its `data` (`internal` when none), and the lower of that and the same
  name's in the active snapshot (inherited models are read from the admin workspace's active one anyway). Everything that chooses a
  model asks it: `missing` and `unready` (a new problem `data-class`, with the level), `buildOffer`'s routes, the claim's usage row,
  the gateway (which filters before it orders, and refuses with 403 naming the level when the API has models and none is cleared),
  the unpriced bounds and readiness (`data-class`, `model-withheld`, `restricted-network`). The queue's cached `lacks` and
  `unready` answers are per goal for a platform workspace. At `restricted`, `buildOffer` takes `"*"` out of every project's and
  tool's `network` and names whose in `offer.withheldHosts`; the runner says it in a status event.
- **The repeat guard** (`engines/repeats.ts`). A session counts each call with its answer, the engine's own tools and the
  workspace's: a pair not seen before starts every count again (but for `task.note` and `task.ask`). At `REPEAT_WARN` (4)
  the answer of a workspace tool carries a warning (for an engine's own call the record says it); at `REPEAT_STOP` (8)
  the session is cancelled and the attempt fails `{reason: "stalled", cause: "stalled", infrastructure: false}`, which
  `recoveryOf` fails and healing looks into; Insights counts it in the bucket `stalled`.

## 7. Tools

- **Reused results** (`tools/cache.ts`; docs/model.md, "A tool"). A tool with `cache` is offered `cached`; the runner
  runs it with `ToolRun.inputOnly` (the launcher mounts neither `/work` nor `/out`, and the script works in `/tmp`), and
  a model's call of it asks `tool-call` first. The Governor keys it as `sha256([tool facts, input digest])` over the
  tool's name, effect, file digests, the hosts its run is granted (no `"*"` where the attempt's offer said `narrowed`),
  the workspace's `runner_domain`, needs, timeout, MCP address, schemas and each secret's name with its `updated_at_ms`. A hit is the newest `succeeded` row of the workspace with that key that finished within the time,
  with no row of an effect that has an approval and ended `succeeded` or `failed` at or after that run started: the call
  is then recorded `succeeded` with that output and no key, the attempt's payload notes `reused[<row>] = <time of the
  run>` (`ToolCall.reusedFrom`), and the answer is `{state: "cached", output, at}`; else the row takes the key and the
  answer is `approved`. An `act` and a verification run the tool without asking. Replays never ask. The model is told
  that an answer is reused.
- **Discovery** (`apps/runner/src/tools/discovery.ts`; docs/model.md, "Finding tools"). The offer's
  `agent.toolDiscovery` is the agent's `tool_discovery`. With `auto` and more than `DISCOVERY_ABOVE` (20) tools the
  session's `tools` are `task.*`, `memory.*`, those named in title or goal, the `DISCOVERY_MATCHES` (12) best by shared
  words, and the runner's `tools_find {query}` (name, description, effect and input schema of at most 8 others) and
  `tools_call {name, input}`; the instructions end with the names of the rest. The runner answers both before
  `ToolCalls`: `tools_call` goes to `ToolCalls.call` with the tool's own name, so validation, the agent's tool list,
  approval and the record are the direct call's. No engine registers a tool during a session, the MCP bridge lists the
  same set, and the status event carries `tools {presented, of}` for the attempt's record.
- **Native tools** are the engine's own. The runner enables them at the agent's `native`
  level and only when the engine runs in its sandbox (or is the fixture). Their calls
  are recorded as attempt events. The fixture engine runs no model: it answers from `FIXTURE`
  lines in the texts it is given, or with a default. A runner may let it stand in for
  named engines (`BRAIN_RUNNER_FIXTURE_FOR`), which is how the fixture profile runs the
  packs' agents; such an attempt says its engine was `fixture`.
- **Engine port** (`apps/runner/src/engines/port.ts`). An adapter states `capabilities.yields`: asked with `yield()`, it
  ends its session before the model is next called, with the stopped reason `yielded` (Pi aborts in
  `prepareNextTurnWithContext`, Claude once a reply's tools have answered, the fixture before its next command; one writing
  its answer finishes). ACP agents do not. It states `capabilities.steers`: words given with `steer(id, text)` while a
  session runs are taken before the model is next called, and it says `heard {id}` (Pi's steering messages, which a session
  about to end takes first; the fixture before its next command); Claude and ACP agents do not. It states `capabilities.nativeResume`: it names its session
  file (the event `session {file}`, relative to the state folder; again with `compacted` after a compaction) and reopens one
  given as `resume {sessionFile, calls, note, used?}`. Pi and the fixture can; Claude, OpenCode and Codex cannot,
  and go on from the handoff. A fixture standing in for an engine has that engine's capabilities. Pi opens the saved file
  with `SessionManager.open` on this run's folders, answers each tool call the conversation holds without a result (from
  `calls`; one with no record is an interrupted command to check, or a call that never reached Brain), and prompts with the
  note: that it was reopened from where it was last saved, what the working copy holds, the findings, the results it waited for, the
  shared notes, the answers and the handoff. A session that cannot
  be opened or holds no conversation starts a new one from the whole task, and says so (a compacted session reopens as its
  summary and the turns Pi kept; a compaction that failed is not reported as one). A resume with `compact` compacts the
  reopened session before it prompts, and starts a new one from the record when it cannot. A conversation that would pass
  `compactAt` of the window with the note added is compacted too: before a session's first request Pi checks neither the note
  nor what followed the last reply. When that compaction fails, a conversation that still fits the window goes on as it is.
  Pi's totals count the whole conversation, so a resumed session counts on from `used` (what the same attempt had used by its save point; nothing for
  another attempt) and leaves out whatever else the file holds. The empty reply Pi writes where a session was ended to
  yield is no turn. The fixture's session file lists the commands it finished, and it runs none of them again.
- **Unknown calls** (`tasks/reconcile.ts`; docs/model.md, "A tool"). A call is **open** while its end is not known: an
  effect call recorded `failed` with `{"unknown": true, "error"}`, or one Brain is carrying out (`pending` with
  `{"executing": <time>}`, written before the outside request). It becomes unknown when a runner reports `unknown` (the
  event and the `act` report take it; the Governor stores it as above), when its attempt is taken back, stopped or
  completed with it unfinished and it may have started (approved, or the call of a running `act`; one that could not have
  started is recorded as not made; so is one reported `held` and then approved whose attempt ends other than `held`,
  with `{"lapsed": true}`, which the next run is told), when an outside request of Brain gets no telling answer (a network failure, 408 or
  5xx: `UnknownOutcome`), and at start for what was executing (`tasks/startup.ts`). While a task has an open call, its
  attempts other than the settling act wait (`reconcile`), an approved identical call waits too, `tool-call` answers an
  identical call of a non-idempotent tool from the record (`answered`), and the task goes to no check and not to `done`.
  `advanceReconcile` settles the oldest, once nothing of the task runs: an `idempotent` tool's call is set back to
  `pending` and made again by an `act` (`act.how = "repeat"`, twice at most; a success settles every identical open
  call, any other end leaves it unknown);
  else its `check` by an `act` of the check call (no approval; `act.how = "check"`; the offer carries the check tool and
  may lease its secrets; `{"done": true|false}` settles it, anything else asks a person); `git.open-pr` and `workspace.fix`
  by `tools/lookup.ts` (GitHub's pull requests of `brain/<task>`, or for a task that has one whether that branch's head
  has the tree of the approved state commit; the workspace folder's commit on the proposal's base
  commit, then taken up; five failed lookups ask a person); else the task is `needs_you` with `reconcile {callId, tool,
  since}`, answered by `task.check` (pass = it happened), which tokens may not call. A settled call keeps `reconciled
  {happened, by, name?, findings?, at}` in its output, which `task.get` returns beside `unknown`, `replayed` and the tool's
  `compensate`.
- **Operations and replays.** `operationIdOf` digests the task, candidate, tool, input and the number of identical calls
  that had succeeded before this one: derived, never stored. `tool-call` answers it (`operationId`) for an effect, the
  runner gives it to scripts as `BRAIN_OPERATION_ID` (`ToolRun.operationId`, so runner and launcher deploy together) and
  to MCP servers as `_meta["io.github.talelk.brain/operationId"]`; an `act` offer carries it. Before asking for approval,
  `authorizeCall` answers from the record an identical effect that succeeded in a run of the round that was cut short (a
  later offer of its attempt moved the fence, its attempt failed or stopped, or it was settled as done), once for each; a
  further identical call needs a person even where a standing approval covers it.
- **The runner's report.** A call with an effect that ran out of time, was killed (exit 128 or more, or none), was lost on
  the way to the launcher, whose host command already ran (409), whose script said `"unknown": true`, or whose Brain-run
  request got no answer is reported `unknown`; a refusal of the launcher (4xx) or the tool's own failure is `failed`. The
  report of an effect is delivered before the agent reads the answer; an attempt with a result undelivered does not
  complete (its lease runs out, and the call is unknown). A batch of events the Governor refuses is sent one by one, and
  the one it will not take is dropped.
- **A proof run**: `POST /v1/tool-runs` with `proof: true` runs `/tools/test.sh` in the tool sandbox; the launcher refuses
  (422) one that brings a host, a secret or an operation id.
- **Workspace tools** with `run.sh`: the runner fetches the files by digest, validates
  the input against the schema, and runs the script in a tool sandbox with the task's
  working copy mounted read-only at `/work`, the attempt's `/out` writable (a tool that builds a deliverable saves it there), the declared hosts on the egress proxy and
  the declared secrets leased for that call. A call whose input holds a token or leased secret of the attempt is reported failed
  by the runner (its event redacted, as every event is) and goes no further. A result of a tool with outputs that does not fit them is a failed call. `effect = "read"` runs at once. The effect is the one the offer gives: the file's, never below the floor (section 2).
- **MCP tools** (`[mcp]`): the loader takes `input_schema` and `output_schema` from `input.schema.json` and
  `output.schema.json` (a JSON Schema of an object; `$schema` and `$id` are ignored by the check, formats are not asserted) and
  `needs` bash, python3 and curl when the file names none. The offer carries `mcp {url, tool}`; the runner writes its own client
  (`apps/runner/src/tools/mcp-client.sh`: Streamable HTTP, revision 2025-11-25, curl through the egress proxy) as the tool's
  `run.sh` with `mcp.json` beside it, and the call goes the way of any script. `pnpm brain mcp-tools` (`scripts/mcp-tools.ts`,
  the official SDK's client) writes the folders.
- **Host command tools** (`host_command`): the runner asks the launcher to run the command the host's operator declared,
  with the tool's inputs as named arguments; its answer is text. A call with an effect waits for approval like a
  script's, and the launcher runs a privileged command at most once per approved call.
- **The launcher** (`apps/launcher`) reads the operator's file `BRAIN_LAUNCHER_HOST_COMMANDS` at start
  (`host-commands.ts`): without it the table is empty. It refuses a file whose command has an argument without an anchored
  pattern, a placeholder as the program, a placeholder inside the command string of a shell (`sh -c` and its kind,
  anywhere in the argv), or one through which a value would choose what runs or be read as code (`chosenByValue`: the
  program behind a wrapper such as `env`, `sudo`, `timeout`, `xargs`, `find -exec`, `docker exec|run` or `kubectl exec`,
  the code or script of an interpreter, and anything given to `ssh` or `watch`). A call to a command it does not have answers 404 with the reason. Its socket, the token beside it
  and their folder are its own user's (`socket.ts`: 0700, 0600, 0600), or with `BRAIN_LAUNCHER_SOCKET_GROUP` (a gid)
  readable by that group (0750, 0660, 0640). `pnpm brain start` runs everything as one user and passes
  `<home>/host-commands.json` when it exists. The demo (`scripts/deploy-demo.sh`) gives the launcher, the runner and the
  git store a system user each, Docker to the launcher alone, and systemd hardening to all three
  (docs/wiki/ops-live-server.md).
- **Effects** (`write`, `privileged`): the runner posts the call to `tool-call`. The
  Governor builds the approval subject (tool, digest of the tool's definition, input and its digest, task,
  snapshot digest, and for a pull request the digest of the diff the approver reads, the state commit whose tree is opened and the commit it is made on). If a standing approval in
  the snapshot covers it (the call names at least one target among its string inputs and every
  string input is a listed target, under `per_day` for the UTC day, up to and including `until`)
  it is approved at once and counted (never for a second time of an effect answered from the record, above:
  `doneBefore` answers an identical succeeded effect of a cut-short run of the round, of a call made before the latest
  `task.redone` or `task.handed_over` of the task, of an earlier redone round or of an agent the task left). Otherwise an approval is pending and the task shows in
  `needs_you`; the runner waits one minute (`APPROVAL_WAIT_MS`). Approved in time: the call runs and
  the attempt continues. Otherwise, for `work` on an engine that yields, the runner takes a save point, sends the
  model nothing more and completes `held` (`yield: approval`; the call stays open); any other agent is told the call is held
  and finishes (the work of a task in an engine with no turn boundary is ended after two minutes, `Yields.within`), and the
  attempt ends `held`. When a person approves, an `act` attempt runs exactly that call and the
  work goes on, given its outcome. A rejection queues it again with the reason. A
  pending approval nobody decides in seven days, or whose attempt ended otherwise, expires:
  the call did not happen.
- Before an approval is made (or a standing one used), a tool Brain runs is asked what it lacks
  (`prerequisites` in `tools/brain.ts`, handed to `authorizeCall`): the Teams address (`teamsAddress`), a project's
  credential and the git store (`pushable`); `git.open-pr`'s change and `workspace.fix`'s proposal are checked while their
  subject is built. A refusal records the call as failed with the reason. The tool looks again when the approved call is
  made. A call answered from the record is answered before this.
- An approval decision must carry the subject digest the approver was shown; a decision
  on a changed subject is refused. The requester of a task may approve; the deciding
  person must be a `member` or `admin` of the workspace.
- `workspace.fix` takes `task`, `files` (`path`, `content`), `message` and `why`. Who may call it: a heal task for the
  task it heals, a learning task, a step of a `set-up` goal whose agent is `workspace-builder` and whose goal was started
  by a person who is an admin of the workspace now (`mayPropose`), or a task of the admin workspace for its pack sources.
  A set-up proposes again only after a rejection with a reason, at most `SET_UP_REVISIONS` (3) times; a rejection with no
  reason stops its goal, and the runner is told which it was (`revise` of the approval poll and of the tool's answer; a
  later attempt reads it in its findings). Before it asks for approval the Governor
  checks the paths (a heal or a set-up: `brain.toml`, `agents/`, `tools/`, `plays/`, `memory/`, `docs/`; a learning task:
  `skills/<name>/` and the producer's `agent.toml`, of which only `skills` may change, adding the skills written), that the
  folder would still be valid, that no heal, learning or set-up task adds an evaluation case, and that nothing of `FIX_LOCKED` (`contracts/src/files.ts`: `approvals`, `github`, `git`, `teams`, `webhook`, `telegram`,
  `platform`, `models`, `projects`, `visibility`, `runner_domain`, `data`, `learning`, `retention`, and under `limits` the goal
  limits, `max_subtasks`, `max_depth`, `stagnation_tokens`, `goal_storage_mb` and `archive_after_days`) changed, nor the `[budget]`, `[outcome]` or steps' `verify` of any Play, nor the definition or a file of a tool such a `verify`
  asks; the tool's description names each. A `run.sh` the change adds or alters (of the workspace or of a pack's sources) must have
  a `test.sh` that is not empty, sent with it or already held, and an agent to run it as. It stores the change as a unified diff whose
  digest is the approval's `patchDigest`; the subject's `baseCommit` is the workspace's commit. The subject also holds
  `preview` and `unexplained` (`tools/preview.ts`, a pure function of the manifest as it is and as it would be, for pack
  sources the packs loaded before and after): items of agents, tools (with whether each secret is set), Plays,
  schedules (three next times by `nextCron`), changed `limits`, `healing` and `cleanup` keys, skills, memory entries and
  documents, and the changed files no item accounts for, all bound by the subject digest. `Approval.setup` says how
  often a set-up's admin may still ask for changes. A standing approval never
  covers it (`authorizeCall`), only an admin decides it (or the rule below), and it is refused when the workspace's commit is no longer `baseCommit`. When it is
  approved the Governor commits (as `file.write` does, the message ending with the failed task's id), activates the
  snapshot, moves the failed task and its sub-tasks to it and queues the task again (`reviveTask`), in one transaction with
  the call's outcome. A heal task makes one fix, a learning task one proposal; a learned skill is committed ending
  `Learned from task <id>` and revives nothing. Each proposal is tried before it is decided (section 5, Trials of
  proposals).
- **Accepted by the rule** (`trust/accept.ts`; docs/model.md, "What Brain accepts by itself"). For a heal or a learning
  task `planFix` works out whether the change is one Brain may accept (`ApprovalSubject.safe`: it writes only
  `skills/` and `agents/<name>/agent.toml|prompt.md`, never `memory/`, every agent it changes differs only in `skills` and
  `prompt`, no tool or Play differs, no judging agent and not the planner is rewritten, `judgesChanged`) and keeps the
  folder's own files as they were (`ApprovalSubject.before`, null for a file the folder did not hold). When the trial's
  run is scored (`finish` in `evaluation/run.ts`), `acceptByRule` decides a still pending approval in the same
  transaction where `[learning] auto_accept` is on, the workspace's commit is still the approval's `baseCommit`, the verdict is `improved` or `unchanged` with nothing `blocked`,
  at least one case was run both ways with no unanswered call, and the day's accepts by the rule of that kind (heal,
  learning) are under its `per_day`. It decides as `approval.decide` does (`decideApproval`, one function for both):
  `decided_by` is `rule`, the reason the verdict, and `approval.approved` carries `rule` and `evaluation`, actor the
  Governor. The outbox holds a `task.needs_you` for such an approval (pending, `safe`, the rule on) while its trial runs, for at
  most 5 minutes since the event (the channel's later events wait behind it), looking again at each round of deliveries and
  writing nothing, so Health sees no failing channel; it skips it once the rule decided it; the proof counts a rule's approval apart (`approvals.rule`) and its
  wait asked no person (`people`), as `reader/scores.ts` does. `Workspace.learned` lists them (newest 20 of 30 days) with whether **Undo** still fits (each file the
  change wrote is as it wrote it); Undo is a `file.write` of `before`, removing what was added.
- **Suggested standing approvals** (`trust/suggest.ts`; docs/model.md, "A tool"). Read along
  `approvals_workspace_state` over 30 days (at most 500 decided rows a state), grouped by tool and the sorted strings of
  the input: at least 5 approved by a person (`decided_by` neither null nor `rule`, `standing = 0`), every input of
  each a string, never `workspace.fix` or a `privileged` call, no string the secret hider changes, no standing approval
  of that tool yet, and no call of the tool a person rejected whose strings are all among the targets (as `standingCovers`
  reads it); one kind a tool, the most approved, never merged. The offers and `Workspace.learned` are kept per
  workspace until `decidedRevision` (count and newest rowid of the decided approvals of the window, read from
  `approvals_workspace_state` alone, the active snapshot, and the count and newest change of its own secrets) or the day changes. `Workspace.suggested` lists them for Settings and `approval.get` answers
  `Approval.suggested` for a pending call of such a kind; on the press the web writes `brain.toml` with `file.write`, the
  form filling in the Settings rows, or the approval card replacing only that tool's table in the file's text
  (`lib/standing.ts`, every other line kept); the offer's code is loaded only where a call waits.
- **Brain-run tools** (`runs = "brain"`), executed by the Governor as the attempt:
  `task.create` (add a sub-task), `task.note` (write the shared board), `task.ask`
  (question to a person: it returns `{"status": "waiting"}`, the attempt ends (at once on an engine that yields, with a
  save point), the task is `needs_you`, and the answer is in the next attempt), `task.wait` (section 5, Waits; effect
  `read`), `memory.search`,
  `memory.propose`, `git.open-pr` (effect `write`), `message.send` (Teams; effect
  `write`), `workspace.fix` (effect `write`, for the agent of a heal task and the task it heals, of a learning task, of a
  set-up goal, of an optimize or revert goal, or for a task of the admin workspace, below), `workspace.stats` (section 5,
  Improving how work is done), `goal.list`, `goal.get`, `goal.propose` and `goal.show` (the Play `ask`'s read tools, section 7), `history.describe`, `history.search` and `history.read` (section 7, "Searching the history"), and the six `platform.*` tools. `task.create`, `task.ask` and `task.wait` are only for the attempt that does a
  task's work, not for one of several candidates. A
  Brain-run call with an effect answers `pending` until its approval is decided;
  the runner then sends the same call again.
- **`workspace.fix` in the platform workspace**: a task of the admin workspace that is not a heal, learning, set-up, optimize or revert task may call it with no failed task. It
  changes only files under `packs/` (any other path is refused), at most 10 proposals a task, each its own approval, decided by an admin of the
  platform workspace; the commit message ends with `Proposed by platform task <id>`. Nothing else differs from a heal's fix, and there is no input
  that names another workspace: no tool writes to a workspace but its own.
- **`platform.*`** (pack `platform`; effect `read`; run in the transaction that records the call): refused unless the calling task's
  workspace is a platform workspace (`admin` or `read`; `platform.tool-drift` only `admin`). Each call that reads another workspace appends a `platform.read` event (workspace = the target;
  payload: source and target addresses, tool, what was read) in that transaction. A value of the target's secrets that appears in
  a returned text (task and sub-task titles, goals, results, failures, calls, findings, files and the goals of
  `platform.repeats`) is replaced by `[secret]` (`tools/hider.ts`), as it is and as it reads escaped inside JSON
  (`scrubText` of the contracts, which the runner uses too), as are the keys of the models a workspace takes from the
  admin workspace; a text is scrubbed whole and then cut, and `platform.tasks` `query` matches only the scrubbed text.
  No secret is ever read otherwise, and every text is cut to a size. Nothing is returned that holds a higher level than the lowest
  clearance of the models that may answer the calling attempt (`reachableModels` of its allowed ones): a task's level is
  `levelOf`, a file's the target's active `dataOf`; one thing asked for is refused, a list leaves it out and names the workspace in
  `withheld`. The highest level read is kept as `payload.read` of the attempt, in the same transaction. Inputs and outputs are in
  `packs/README.md`. `platform.repeats` (`tools/repeats.ts`) reads `tasks`, `attempts`, `usage` and `tool_calls` of every workspace on `gov.clock`:
  a task counts when it is `done`, was created within the last `days` (30), has a `work` attempt, is not a heal task or a task of
  `workspace-healer`, `distiller`, `capitalizer` or `syncer`. Its job is the agent's name plus the ordered names of its calls that `succeeded`
  in the round it ended in, leaving out
  the board and bookkeeping tools (`task.note`, `task.ask`, `task.create`, `memory.search`, `memory.propose`; a job with no call left is a
  native-tools job and counts too). A goal is normalized to its set of words: lower case, URLs and any word with a digit removed, only
  letters, at least 3 of them, without a short list of English and French stop words. Within one job, tasks are taken oldest first and
  each joins the first group whose first goal shares at least 0.6 of the words (Jaccard) or starts a group. A group of 4 or more is a
  candidate: agent, tools, count, workspaces with their counts, up to 3 goals, 8 tasks, first and last time. Each task carries what it
  used (all its attempts, checks included), the model and engine of its latest work attempt and `first_pass` (no failed check,
  no rejected approval, nothing waived); the group the median, minimum and maximum (money when every task has a price, else tokens),
  `spread` (maximum over minimum, left out at a minimum of 0), `wasted_tokens` (the sum less the count times the minimum), `best` (the
  cheapest first pass) and `worst`; groups are ordered by wasted tokens, 20 at most. Up to 3 **traces** per group (best, worst, the latest
  other first pass): the calls of the work attempts in order, the engine's own from `native.call`/`native.result` events and a workspace
  tool's from its row (rows alone once retention forgot the events), 15 shown, input cut to 300 and output to 500 characters, all traces
  of an answer to 48,000; `varies` names, per tool and occurrence, the top-level input fields that differ between them. Every value is
  scrubbed whole of the workspace's secrets and of what looks secret (`evaluation/scrub.ts`) before it is cut.
  `platform.tool-drift` compares, for every active workspace but the admin one, each tool with a `run.sh`, each agent and each Play whose files are
  the workspace's own (`source = "workspace"` in its snapshot) with the same file in `packs/<pack>/` of the platform workspace's folder (where the pack holds it, `packPath`):
  `differs` when a file's text is not the same, `new` when no pack has it. A tool with no `run.sh` (Brain-run, host command) is left out.
  Identical copies in several workspaces are one entry listing them; an entry says whether a tool has its `test.sh`, and at most 30 are returned.

## 8. Runner on disk and working copies

```
<runner state>/
  runner.key.pem  credential
  blobs/<digest>                       cached snapshot files
  repos/<workspace>/<project>.git      bare mirror, fetched with a leased credential
  attempts/<attempt>/work/<project>/   working copy at the project's branch head
  attempts/<attempt>/state/            engine state; a reopened session is put at <engine>/sessions/resume.jsonl
  attempts/<attempt>/out/              files the agent wants kept as artifacts
  attempts/<attempt>/work/.workspace/  the workspace's files, the agent's skills and, under context/, what the offer cut and the whole of long tool answers (answers/) and, under results/<task>/, the files of the tasks it waits for, to read
  attempts/<attempt>/work/.brain/      diffs and files of the results under review
  attempts/<attempt>/git/              the runner's own index and objects for the diff and state commit
  attempts/<attempt>/tools/<tool>/     a tool's files, mounted at /tools
```

**Engines a runner offers** (`runner.ts`, `engines/library.ts`). At every hello and heartbeat the runner says which of
its engines can start. A sandboxed engine is in the sandbox image; the fixture is the runner's own; OpenCode and Codex
are programs that run in a sandbox only. Pi and Claude without a sandbox are libraries of the runner, and it asks only
whether the package is there (`probeLibrary`): it never loads one to find out, so an idle runner holds neither. The
first attempt that needs one loads it. A library that does not load fails that attempt as the runner's fault (`{reason:
"runner", cause: "setup", infrastructure: true}`, its detail naming the library and why), tried again like any fault of
the infrastructure; the runner heartbeats at once without the engine, writes one line with the reason, and offers it
again only after a restart. A sandboxed engine whose library does not load fails its attempt the same way. Neither
library waits out a model that fails: each makes the call once more and ends, so that the attempt frees its slot and the
Governor says when it is tried again. A whole reply to that second call puts the first one's end behind it: the session
goes on, its limits hold and its answer is the result. Claude is told not to ask the model for a title of its session.

**Ending on purpose** (`engines/yields.ts`, `engines/run.ts`). An attempt is asked to end at the next turn boundary (a
slice at 90% of its time, a drain, a change of the plan, a pause or a hand-over heard on `ack` or `renew`, every 15 s,
and a direction in an engine that takes no words while it runs), at once (a wait for a person or for something outside) or
where it is (the drain time or the slice is over; any of those in an engine with no turn boundary). At
once and where it is, the runner takes a save point first and reads the session no more (`SavePoints.seal`), so nothing the
cancelling writes there is saved; then it ends the session. A session that ended on purpose saves its work, its diff and its
state commits (not the files of `/out` as results, which go on with the save point) and completes `held` with the `yield`.
Ending on purpose never aborts the attempt: only a stop or a lost lease does. An engine with no turn boundary whose task
now waits (a held call, a question, a wait) is given two minutes to write its answer (`Yields.within`) and is then ended
where it is, as one that ends at once. The slice is
`BRAIN_RUNNER_ATTEMPT_TIMEOUT_SECONDS`, or the offer's `activeMs` when less; at its end a `work` attempt yields when it had
a call that succeeded or changed the working copy or `/out` (`SavePoints.fingerprint`), else fails with `timeout`, as every
other kind does. A runner told to stop (`signals.ts`) claims nothing, reports `freeSlots: 0`, asks every attempt to yield,
ends where it is what has not by `BRAIN_RUNNER_DRAIN_SECONDS` less a margin of 15 s (at most a quarter), and exits within
that time; one asked during setup ends at once, saving nothing it did not. A script or host command with an effect that
is being made is not cut by a drain, a direction or a pause: a session is ended only once it is over and reported
(`Yields.during`), an `act` is not asked,
and the runner waits past the drain time for it, within the tool's timeout (ten minutes for a host command) and 90 s
for the report (`callWithinMs`). A second signal aborts every attempt, saying nothing more of it. `pnpm brain stop` signals the runner alone
and waits for it (the drain time and 62 minutes at most); the demo's unit has `KillMode=mixed` and
`TimeoutStopSec=3900`, and the deploy stops the runner before it restarts the Governor.

The attempt's folder is removed when it ends, and one a stopped runner left is removed before the attempt runs again: what
outlives a runner is in the git store and the Governor, as save points (below). A runner that starts removes the `*.lock` files a stopped git command left in its mirrors. A runner offered an attempt it
still runs ends that run first.

- On `ack` the runner fetches each project mirror and creates the working copy at the recorded commit (the branch head
  when none is recorded yet). It then merges, in order, the **state commits** the offer names (fetched from the git store,
  below), leaving out one that a later one of them holds. For the work of an agent with `native = "all"`, a conflict is
  committed with its markers and the task text says which files to resolve first; for any other attempt it fails with the
  conflicting paths (`cause: conflict`), and a person checks. For an agent with `native = "all"` it then runs each project's `setup` inside the
  sandbox. A setup that fails does not fail the attempt: the agent is told, with the end of the output. Without a sandbox
  no setup runs, and the attempt says so.
- Inside a sandbox the paths are `/work/<project>`, `/out` and `/state`.
- **Taking a save point** (`savepoint.ts`; `work` attempts only). In this order: the engine's session file is read to its
  last complete line; the working copy's state is pushed (below); the files in `/out` and their list, then the session, are
  uploaded (only what changed since the last one); the `savepoint` event is sent and delivered. The engine may be working
  meanwhile, so what is restored may be ahead of the session, never behind it. The model token, the store token and every
  leased secret are removed from the session line by line; `models.json`, which holds the token, is never uploaded. A
  session over 16 MiB is left out, said once. The state and `/out` folders are the agent's to write: a file is read only
  when it was opened without following a link and is a plain file that really lies inside (the session also has one name,
  and ends in `.jsonl`). Save points are taken at the end of a turn when 60 s passed since the last one taken so (no timer),
  before and after every call with an effect (before it, with the diff), after a compaction, and once after a session that
  failed or timed out; one at a time, as they share the working copy's git index, and none when nothing changed. One that
  cannot be taken at a turn is said and the attempt goes on; before a call with an effect it fails the call.
- **Going on.** For an offer with `resume`, after the state commits are merged the runner puts the saved files back in
  `/out` (a file whose stored bytes are gone or damaged is left out, and the agent is told to make it again) and, when the
  engine that runs is the one that saved, reopens sessions and has the same major and minor version, and the saved session
  is there and reads as one, puts it in the state folder for the engine. Otherwise the session starts new, from the task,
  `# Earlier work on this task` (what the working copy already changed, `git diff --name-status`, and the handoff). A status
  event says which happened, and why.
- The engine sandbox mounts `work/` (read-write for `native = "all"`, read-only for
  `"read"`, absent for `"none"`), `state/` and `out/`. Its network is the egress proxy
  with the model gateway, the project `network` hosts, and nothing else. `"*"` is any public host; a pattern such as
  `*.example.com` is not granted, and the attempt says so. One proxy process serves every sandbox: it lets through what the
  sandbox's own grant lists, never an internal address a granted name resolves to, and whatever a site answers (an invalid
  status, half an answer, none) ends that one request alone, on a connection no other request uses. The task text tells an agent that runs commands which hosts
  they reach; an attempt that runs a `setup` with no host to reach says so first.
  The image (`deploy/engine-sandbox.Dockerfile`) carries what a project's `setup` commonly
  needs: node, pnpm, bun, git, and a compiler, make and python3 for native Node modules.
  node-gyp reads the Node headers from the image (`npm_config_nodedir`), so a native build
  needs no host beyond the package registry in the project's `network`.
- Logs: the Governor writes one `key=value` line per event to stdout (`LOG_LEVEL`, default
  `info`): startup, 5xx and unhandled errors with a request id (also the `x-request-id`
  header), runner rejections and lost leases, model gateway upstream failures, mail delivery, workspace reconciles, ignored
  fields of an imported pack, and background work that failed (tool calls, timers, schedules, sweeps, retention,
  deliveries; a receiver that does not take an event is Health's to show), and a timer or transaction that took over a
  second (`governor.slow` with its kind, its name and the time; counted in `/metrics`). Each timer has a name its lines
  carry, and one run of it at a time. A line never holds a secret, a prompt or a result. A runner whose Governor is unreachable logs one
  line with the cause code and attempt id, backs off, and logs one line when it reconnects.
- A state commit the offer names that the store no longer holds fails the setup, saying that the work does not go on from
  a guessed tree; it is not retried. A store that cannot be reached is retried as infrastructure.
- At the end of a session that succeeded, the runner uploads the files in `out/` as artifacts (plain files, at most 200
  of at most 32 MB each; the attempt names what it left out) and, for a `work` attempt, uploads the **diff** of the
  working copy against each project's base commit (`git diff`, including new files; artifact `working-copy.patch`, for
  people to read: it never rebuilds work; over 8 MB a note replaces it) and pushes the attempt's state (below). The base
  commit of each project is recorded on the attempt.
- Every task of one goal works on the commit the goal's first attempt found (or the head of the pull request that started it).
  An offer names the state commit of the accepted result of every task the task waits for, directly or through another,
  oldest first; then, for a `check`, the state of the result it checks, and for a `work` or `act` attempt, what the
  task's own work last pushed (a commit holds the ones before it, so naming them all costs nothing: the runner merges only
  the ones no later one holds, so a resolved conflict is not met again). That is the attempt's own `stateCommits` when it is offered again, else those of the
  newest earlier `work` attempt of the task (same candidate) that has the key: one that pushed, or one whose work came to
  its end, where an empty map says there was no change.
- **The git store** (`apps/store`) is where work passes from one runner to the next, and where a pull request is read from. The
  **state commit** of an attempt is the tree of its whole working copy, with the base commit and the inherited commits as
  parents; there is one for every project whose tree differs from its base commit's. The runner pushes it to the store with
  every save point (so before a call with an effect, when a pull request can be opened from it) and at the end, to the ref `refs/brain/<goal id>/<commit>` of the
  repository `<workspace id>/<project>.git`; `complete` reports the commit of each project (`stateCommits`) and the Governor
  keeps them in the attempt's `payload`. The next offer names commits, never branches. A ref is named by the commit it points
  at, so what a runner fetches is the commit the offer names. The Governor takes `stateCommits` from every call that names
  some, and, for `work` that did not fail, exactly as `complete` reports them.
  The store is a process of its own (`git http-backend` behind a small HTTP server) and never calls the Governor: the
  offer carries a token the Governor signed (Ed25519, `store.key` in its data directory; the store holds only the public
  key, `store.pub`, read at each request), naming the workspace, the goal, the attempt and an expiry. It lasts 30 to 60
  minutes; each renewal of the lease answers a fresh one (`storeToken`), so an attempt that is lost keeps none past the hour. The token reads every
  repository of its workspace and creates refs under its own goal, each once (an `update` hook refuses any other ref, a
  deletion and a rewrite). The repositories are shallow: the store never has the project's history, only what attempts pushed
  (`receive.shallowUpdate`); each starts with one empty commit so that every client finds a `HEAD`. The runner fetches and
  pushes outside the sandbox; the token is never in the sandbox's environment. The store address is the Governor's
  `BRAIN_STORE_URL` (the store itself reads `BRAIN_STORE_DIR`, `BRAIN_STORE_PUBLIC_KEY_FILE`, `PORT`, `BRAIN_BIND_HOST`); with
  none, an attempt on a project fails in setup, saying so, rather than leaving its work behind.
- `git.open-pr`: the approver is shown the diff of the project (a `pull-request.patch` artifact cut from the attempt's diff),
  and the approval is bound to that diff, to the **state commit** the runner named with the call and to the commit the change
  is made on. The base commit is the one the runner names with the call, so a goal's first attempt, which has reported none
  yet, opens its pull request on the commit it worked on and not on wherever the branch is by then. Once approved the
  Governor clones the project at that commit (isomorphic-git), fetches the state commit from the store with a token of its
  own, makes one commit of its tree on the project's commit, pushes branch `brain/<task id>` with the project's credential
  (the workspace's `[github]` credential when the project names none), opens the pull request through the GitHub API and
  records it. A task that opens its pull request again moves the branch; the pull request it already has follows. A push
  or a request to open one that was sent and brought no answer leaves the call unknown; a refusal is a failure. Nothing
  merges.
- **Retention** (`trust/retention.ts`, looked at every hour). For each workspace, with `[retention]` of its active
  snapshot (its ended goals read in the order they ended along `tasks_finished_roots`, each stage from the place it got
  to, so that what it dealt with long ago is not read again: a goal it could not forget stays ahead of the place, and a
  person who no longer keeps a proof moves it back; what was done since the goal last ended is read from its events):
  stage one, `bytes_days` after a goal ended, asks the store to forget the goal's refs (`DELETE /<workspace>/_goals/<goal>`
  with a token made for `retention`; the store then collects what nothing holds), and then, in one transaction, deletes the
  events of the goal's attempts and the links and stored bytes (those nothing else names) that its proof does not hold
  (kinds `proof` and `proven` and the `proven` digests stay; `proven` links every file and diff, those the document's lists
  leave out too, and a goal proved again keeps the earlier ones), clears the attempts' diff and appends `retention.forgot`. If
  the store cannot be reached the goal is left whole and tried again. Stage two, `proof_days` after (never before stage
  one), unless the latest `task.kept` says keep, drops the rest and appends `retention.expired`. A goal that ends again is
  due again. A goal whose latest `task.archived` nothing took up is due for neither stage, and `task.retry` is refused
  (CONFLICT) on an ended goal that was forgotten since and whose work attempts had state commits (`lostChanges`).
  A goal is archived while its latest `task.archived`, state or stop event is `task.archived`; `task.get.proof.archived`
  says so.
  A runner forgets its cached blobs and project mirrors not used for a week (`cache.ts`), only while it runs no
  attempt. Nothing of a goal that has not ended is ever forgotten.

## 9. Triggers and integrations

- `[trigger] schedule = "<cron>"` starts the Play at each time, on the wall clock of the workspace's `timezone` (UTC
  when `brain.toml` names none; five fields; lists, ranges and steps). A time the clock skips when it is set forward does
  not come, and one it shows twice comes twice. Missed times are not replayed (a time more than five minutes past is
  missed); an occurrence is skipped while the previous one is still running (a run held for a person, with nothing else running, does not stop the next).
- `[trigger] paused = true` keeps a schedule in the file without firing it: its `triggers` row stays (so its last start is
  kept) with no next time, and one that is resumed gets its next time again. The cron fields are read by one parser in
  `packages/contracts/src/cron.ts`, used by the scheduler, by `PlayFile` validation (so a schedule that could never fire is
  refused when written) and by the web app's form (live check and the next three times). Only numbers, lists, ranges and
  steps are accepted; day and month names are not.
- `[trigger] webhook = "github.<event>"` starts the Play for each matching delivery of a
  project's repository, with the delivery as the Play input named `delivery`.
  `POST /hooks/github/:workspace` (the workspace's address or id) verifies the signature with the workspace's
  `[github] webhook_secret`, and takes a delivery (`X-GitHub-Delivery`) once; it first ends the waits it matches. `github.<event>` matches the event,
  `github.<event>.<action>` one action of it. A task started by a pull request delivery works on that
  pull request's head commit instead of the branch head.
- `[teams] webhook` receives a card when a task needs a person and when a root task is
  done or failed; `message.send` posts to it. `[webhook] {url, secret}` receives the same events as CloudEvents 1.0
  (`integrations/webhook.ts`: `application/cloudevents+json`, signed `x-brain-signature-256`; `id` is the event's `seq`).
  A card and a CloudEvent carry the task's address under the workspace's slug. A workspace's `webhook` is in the manifest
  only when it names one.
- **The outbox** (`integrations/outbox.ts`) is the audit log itself. Every 3 s a reader takes the events after
  `cards_through` of the types that are sent (`task.needs_you`, and `task.done` and `task.failed` of a root task), gives each
  workspace and channel that has no cursor one just before its first such event (so a channel newly named is sent no
  history, and one no longer named loses its cursor), and writes the cursors and `cards_through` once per page, in one
  transaction. Then, per workspace and channel, one delivery at a time takes the next such event after the cursor
  (`events_workspace`), sends it and moves the cursor only when it was taken: at least once, in order, across any stop.
  The end of a goal whose proof, the next `task.proved` of it in the log, leaves a call with an effect open is sent as
  done in part: a Teams card says so, and a webhook's `data.inPart` is true.
- **The daily digest** (`integrations/digest.ts`; docs/model.md, "The daily digest") is worked out from indexes, never
  from a scan: goals that ended in the day along `tasks_finished_roots` (evaluations left out), cost along
  `usage_workspace_day`, what Brain accepted by itself along `approvals_workspace_state` (`decided_by = 'rule'`), what
  waits from the Inbox's own count. A person's is the `digest` of the `inbox` answer, kept in memory per person and UTC
  day (only the count of what waits is read live), left out when they turned it off (`profile.set {digest}`, the
  `instance` key `digest_off:<user>`) or when the day has nothing. A workspace with `[teams]` and `digest` not false gets
  one `workspace.digest` event a day (`instance` key `digest_day:<workspace>`), appended by a check every minute once a
  UTC day has ended (the key is written before the manifest is read, so each active workspace is looked at once a day,
  and `[teams]` set later in a day gives a digest from the next); it is in the outbox's events for the Teams channel only, and the card says it.
  A try that fails keeps the cursor and waits as `RETRY_DELAYS_MS` says (the last wait repeating). When the channel has
  been failing for 24 hours and the event tried is 24 hours old, `webhook.failed` (channel, event, type, task, reason) is
  appended and the cursor moves on, keeping since when the channel fails, so events queued behind it that are as old go
  the same way after one try each and younger ones are kept.
  A change of the workspace's files, or `secret.set`, sets what waits to be tried at once. A channel that is slow or silent holds up only
  itself. Receivers de-duplicate by the CloudEvent `id`.
- **The chat** (docs/model.md, "Talking to Brain from a chat"; `integrations/telegram*.ts`) is one bot, `BRAIN_TELEGRAM_TOKEN`.
  Every request to Telegram goes through `askTelegram` or `fetchFile` (`telegram.ts`): the token is part of the address, so a
  failure is said in fixed words and never quotes the error of the request. *Links* (`telegram-link.ts`) are `instance` keys, written with
  `user.chat_linked` and `user.chat_unlinked` in the same transaction; a password change, a reset and a deactivation end one. The
  code of a link is 32 random bytes, of which only a keyed digest is kept, for ten minutes and one use.
  *What people say* (`telegram-hear.ts`): one loop asks `getUpdates` with a long poll, at most once a second, waits a second and asks again
  without confirming, so that messages sent together are there together; each is handled, answered, and only then is
  `telegram_next` moved past it. It becomes a command through `runCommand`, as the person, whose account and role are read
  then, with the idempotency key `telegram:<bot>:<update_id>`: a message read twice finds the first answer before its words are read
  again. The bot's id is part of both, and a `telegram_next` six days old is not sent, because a new bot and a quiet week start the
  numbers anew. The goal a reply is about is read from the address in the bot's own message, which Telegram sends back with the
  reply, so nothing is kept of what was sent; the address of a question ends in the number of its event (`#q<seq>`), and an
  answer goes in only while that is the last thing its task asked for. The rule for a question is the composer's
  (`contracts/src/question.ts`).
  *What people hear* (`telegram-tell.ts`) is the outbox's channel `telegram`, a workspace's when `brain.toml` has `telegram = true`
  and the Governor a token. An event goes to the person who started its goal, or, for a goal a schedule started, to the linked
  people with at least the role `member`, each with the record as `task.get` answers it to them; one request each, the file asked for
  (`cameOf`, at most 20 MB) with the words as its caption, else the words. The cursor keeps who was told when a try fails, so nobody
  is told twice. A person who blocked the bot is unlinked, and what Telegram refuses for good is logged and passed.
- Health: `GET /health/ready` answers when the process and its database do. The `health` query reports runners, whether
  each model's server answers (asked at most once a minute, waited for at most 1.5 s, else `pending`; each with what the entry calls and, when inherited, from where), the audit log's verification, and the time of the last
  backup: the modification time of `<data>/backup.marker`, which the backup command leaves; also `proofBytes` (what the
  workspace's proofs hold, read in the reading worker at most once a minute), `archived` (how many goals are archived, the bytes they hold and the
  five kept longest; found among the workspace's stopped goals along `tasks_workspace_state` with one look at each one's
  events, so read at most once a minute, and anew once a goal it names is no longer archived), `unknownCalls` (the calls of tasks that have not ended whose
  outcome is unknown; Health shows the count when there are any), `resources` for an instance admin (the memory the Governor holds
  resident now and `GOVERNOR_MEMORY_BUDGET_MB` of `contracts/src/resources.ts`, 150 MB), the version and, for a
  workspace with `[git]`, the last push of its folder (`folderPush`); and `deliveries`, one entry per channel the workspace
  names, with the events waiting (counted up to 1000), the last error, since when it fails and the next try.
- **Readiness** (`health/readiness.ts`; docs/model.md, "Readiness"), the `readiness` of `health`: a pure function of the
  active manifest, the probes, the runners (`agentLacks`, the same `missing` reads), the secrets set, the triggers, the
  backup marker, the audit verification, invalid folders, pack updates, the last folder push and whether a git store is
  configured; items `{id, level: blocker|warning|ok, params, fix: {screen, anchor?, workspace?}}`, blockers first.
  Secret names are in `params` only for an admin of the workspace; an inherited model's fix names the admin workspace
  only to an instance admin. Nothing is stored.
- Metrics (`health/metrics.ts`): `GET /metrics`, Prometheus text, for a scraper beside the Governor (the demo host's vmagent); it is an
  HTTP route like `/health/ready`, not a command or query. It asks for `Authorization: Bearer <BRAIN_METRICS_TOKEN>`
  (compared in constant time; 401 otherwise). It answers 404, as if absent, while `BRAIN_METRICS_TOKEN` is unset and to any request that carries
  `X-Forwarded-For` or `X-Real-IP`, so the public reverse proxy, which sets both, cannot expose it even to someone who has the token.
  The answer is built from indexed queries (today's rows are read from today's end of an index) and kept 15 seconds. Labels are few: workspace slug, state, kind, route class; never an id.
  All names start `brain_`: `build_info{version,commit,node}` (the commit is `BRAIN_COMMIT`, which the deploy and `pnpm brain start` set from git; the `health` query shows it after the version), `uptime_seconds`, `process_resident_memory_bytes`,
  `process_heap_bytes{kind=used|total|external}` (the main thread's JavaScript heap and what its objects hold outside it, so that a scraper
  that keeps days tells a growth of the heap from one of the C library's pools),
  `event_loop_lag_seconds{quantile}` (since the last scrape), `workspaces`, `tasks{workspace,state}`, `goals_today{result=started|done|failed}`
  (root tasks, since 00:00 UTC), `attempts_today{kind,state}`, `tokens_today{workspace,direction}`, `micro_usd_today{workspace}`,
  `approvals_pending`, `tasks_waiting{wait}` (the kinds of `Wait`: slot, daily-cap, task, no-runner, domain, capability, backoff, ...),
  `oldest_queued_seconds` (of the attempts that are due), `gateway_streams`, `gateway_bytes_total` and the histogram
  `gateway_overhead_seconds` (section 6), `schedules_overdue` (a scheduled Play more than 5 minutes past its time and not started), `runners{state=enrolled|online}`,
  `runner_slots`, `runner_free_slots`, `runner_memory_mb{state=capacity|reserved}`, `sqlite_bytes{file=db|wal}`, `audit_events` (length of the chain),
  `slow_total{kind=timer|transaction}` (those that took over a second since the process started), `kpi{name}` (the outcome
  measures of every active workspace over the last 30 days, computed by the reading worker at most every fifteen minutes, so that a scraper does not start that thread every minute;
  `resource` as `resource-per-cpu-hour` and `resource-per-gb-hour`; no sample for one that is not measured) and the histogram
  `http_request_duration_seconds{route,status}` (route class: `v1/command`, `v1/query`, `v1/events`, `v1/artifacts`, `runner`, `model`, `hooks`,
  `api/auth`, `health`, `metrics`, `web`; status class `2xx`..`5xx`). `tests/core/metrics.test.ts` covers the token, the 404s and the presence of the metrics.
- Backup (`health/backup.ts`, run by `pnpm brain backup [file]`): one `.tar.gz`, readable by its owner only, with a
  consistent copy of `brain.db` taken through SQLite's backup API while the Governor runs, `cas/`, `workspaces/`,
  `instance.key`, `audit/`, `store.key`, `store.pub` and the git store's repositories (`<home>/store`, in the archive as `store/`).
  `pnpm brain restore <file>` refuses while the Governor runs, checks the database of the
  archive, moves the data and the store that are in place aside (it deletes nothing) and puts the archive's in their place; the Governor
  that starts on it takes up a workspace commit newer than the database copy, as after a crash.

## 10. Web app (`apps/web`)

SolidJS, Vite, the `@talelk/newui-*` design system for controls and its tokens, English, French and Arabic (RTL).
Text a pack or a workspace wrote for people (`[translations.<lang>]`, `memory/<name>.<lang>.md`; docs/model.md, Translations) is shown through `human()` of `src/i18n`: the page language's text when the file has it, the English otherwise, at every place that shows an agent, tool or Play description, a Play title or input description, a pack description or a memory title (the Scheduled list, the Play chips, the Team graph and the New workspace packs included). The forms edit the English text and write the translations back untouched, dropping only a translated input the form removed.

### Design system ("calm ledger")

Quiet surfaces, strong type, colour only for state. `src/index.css` defines the names over the design system's tokens, for
light and dark (`data-theme`; dark lifts surfaces by lightness):

- **Colour.** `--paper` (canvas), `--sheet` (the one raised surface), `--wash`, `--wash-2`; three inks `--ink`, `--ink-2`,
  `--ink-3`; rules `--rule`, `--rule-2`; `--accent`, `--accent-text`, `--accent-soft` (teal: actions, and work under way);
  `--ok*` (green: verified, nothing else); `--needs*` (orange: needs you, nothing else); `--bad*` (red: failed or
  destructive). Waiting is grey and dashed, paused grey with a pause icon; done but unchecked is ink. Chart series
  `--chart-1`..`8` are teals and slates, so a series never reads as a state. Two drawings keep colours of their own: the
  Village (a game picture with its palette, `.rpg-*` and `components/World.tsx`) and a diff's added and removed lines.
- **Type.** IBM Plex Sans with IBM Plex Sans Arabic; utilities `t-hero` 28/34, `t-title` 20/28, `t-head` 16/24, `t-read`
  15/24, `t-text` 14/20, `t-meta` 12/16, `t-code` (code, ids and file names). The design system's own sizes are set to the
  same scale; nothing is under 12 px (graph and timeline marks use 11). Fields are 16 px on phones; figures are tabular.
- **Density.** `--row` 56 px and `--pad` 16 px for a row of a list; `data-density="compact"` on the
  document (`lib/density.ts`, `brain.density` in the browser, chosen in Profile or the account menu) takes them to 40 and 12
  px and keeps only the second line a row must say (`.row`, `.row-meta`, `data-keep`). A row that needs the person
  or failed has an orange or red edge on its start side (`data-attn`); a done one recedes (`StateWord` is grey and regular
  for done, waiting, stopped and paused; loud only for needs you, failed and verified).
- **Space and shape.** A 4 px grid; radius `--radius-control` 6, `--radius-card` 10, `--radius-goal` 14; borders for
  structure, one shadow (`--float`) for floating layers and a hairline with a 1 px shadow (`.bar`) for a bar that stays
  while a list runs under it. Icons are 16 px beside text of 14 px and more, 12 px only beside meta text and in badges. Content widths of `Page`: `reading` 760, `list` 1120, `full`.
- **Controls.** A disabled button is flat with grey words and a dashed edge in every variant; a placeholder is the
  faintest ink that reads; the help under a checkbox starts with its words (`index.css`, unlayered over the design system).
- **Motion.** `--quick` 120 ms for colour and state, `--enter` 200 ms for what arrives, a short FLIP move for a reordered
  queue, a slow pulse (`.working`) only for work under way; a refresh moves nothing. `prefers-reduced-motion` stops all.
- **Components** (`src/components/ui/`, reused by every screen): `Page` with `PageHeader` (title, one sentence, actions,
  a way back only where the navigation does not say it); `states.tsx` (`Loading`, a skeleton only after 150 ms; `Ready`,
  which keeps the last answer; `Empty`, one per page: icon, one sentence, one action; `NoMatch`, the same where filters leave a list empty, with
  "Clear filters (n)"; skeleton rows have the height of a row; `Failure`, the plain sentence,
  Try again, and the code and the server's words under Details, `lib/errors.ts`); the offline banner of the shell;
  `StateWord` (always icon and word), `NeedsMark`, `Count` and `NeedsCount` (a number as a pill, orange only for what waits); `Ago`
  (a relative time as a `time` with its date as the title, kept up by one clock of a minute); `lib/clip.ts` (a line cut by an
  ellipsis says its words as a title when pointed at or focused, on every screen); `ChainProgress`, one link per step, filled green only
  when verified, and otherwise only when done: working, needing a person and failed differ by shape (`lib/progress.ts`); `Disclosure`, the "Details" a browser remembers by its `id`; `Tabs` and `LinkTabs`
  (the page's direction, the chosen one's mark on the row's rule); `toast.ts` (`done`, said once when something was
  done, beside the item moving to its new state). `components/Decision.tsx` is the one control that answers what a task
  waits for (plan, approval, question, check, sign-off, candidates, failed sub-task, checkpoint, "Did this happen?", a
  memory entry), on a goal's page, in a step's sheet and in the Inbox alike: it reads the waiting task's own record.
  Menus and dialogs are drawn into one named region of the page (`main.tsx`).

### Long lists

**A read that draws no rows asks for counts.** `queue` takes `view: "counts"`: `waiting` and `blocked` come back empty and `counts`
(`waiting`, `due`, `byTask`, `dueByWorkspace`, always present) says how many there are. Live (polled every five seconds while visible),
an agent's limits and every Work tab but Queue read it: 0.2 KB where the full answer is 150 KB at 1,000 goals. Home inside a workspace
reads two overviews, the chrome's (every workspace, for the navigation) and its own (this workspace's goals, decisions and
suggestions: the global one holds twelve goals of all workspaces, so it cannot stand for it); the second is 44 KB at 1,000 goals and
is answered 304 while nothing changes. The Suggestion card reads its workspace's brief through the page's own `Place.brief`.

Wave 18 (pagination): the cursor lists of people, secrets, tokens and approvals are read by a prepared statement without a cursor for the first page and with a range condition after it (a row-value comparison for approvals, `name >` for secrets), so a deep page does not read the pages before it. `members.list` and `tokens.list` sort the rows of one workspace by name and by creation time: no index follows either order (a new index would change the schema digest, and a database of another schema is refused), the sort costs 0.7 ms at 1,000 people and 6 ms at 10,000 on `EXPLAIN QUERY PLAN`'s `USE TEMP B-TREE FOR ORDER BY`, and a workspace's people and tokens are not expected to pass thousands. The queue's counts add what the dispatcher's read of 5,000 due attempts leaves out (counted by SQL) and the parked remainder. The Evidence card keeps what it has read of a running goal: the calls that slide out of the newest 500 stay on the page and the earlier pages are read from where the window stood when asked, so a poll leaves no gap, and a call whose outcome is unknown is listed once. A tool change that names more than 50 secrets asks about none of them. Paged tables (members, secrets, tokens) sort their columns only while the whole list is held. The lists of one goal's attempts, checks, artifacts, notes and approvals past their caps (500, 500, 500, 300, 200) are counted and not reachable (see the ledger's Discovered).

A decided cut (2026-12-07): Work's Goals lists newest or oldest first, and by state, Play, agent or day; it has no order by cost and none by who started a goal. The Governor has no index for either, and the old orders sorted only the newest goals loaded, so they were wrong where it mattered. What a person asked of them is answered where the data is whole: the cost of the goals is Insights' list, and a person's goals are the Play's or the search of a name. The list's rows read again, 200 at a time, as far as the person has scrolled, when its first page changes, so a goal that moves between groups is where it now is.

A list that can hold hundreds of rows (Work's Goals) is read a page at a time and drawn a window at a time
(`components/work/feed.ts`, `Windowed.tsx`), so that its cost follows what is on screen and not what exists: 1,000 goals
are 386 elements at the first paint against 1,359 for 50 rows of the list before, 575 at most while scrolled through, no
task of 50 ms or more, and every goal reachable (docs/model.md, "Where things are in the app"). The rules every long list
follows: the Governor answers pages by a cursor and the counts of what it holds; every item has a height the list knows (a
row is `--row` as pixels by density, a heading 36 px), never a measured one, so that nothing moves while it is scrolled and
the position of a row is a sum; the list's own scroll box is the page's (`#app-shell-content`), and what sticks above it
(`.bar.sticky`) and the phone's bottom bar are left clear when a row is revealed; the rows drawn are keyed by goal, so the
one with the focus is the same element while a newer answer arrives; the selection, the row the keys are on and the scroll
position live outside the rows, so they survive being drawn and not drawn. The browser's own find (Ctrl-F) sees only the
window: the search field and Cmd-K are the way to a goal that is not on screen. A list keeps the place it was left at when
the router goes back to its history entry (`entryOf`, the `_depth` the router stamps on each entry), never on a fresh
visit of the same address. The goal's page follows them too (package w19goalpage): the steps of a goal of twelve or more (`components/StepGroups.tsx`, used by the thread, the Plan outline and
the Evidence) are two windowed lists, the steps not finished and, in a closed `Disclosure` made when first opened, those finished; the Plan editor and the Timeline's rows are
windowed, a row of the Timeline and a card of the Evidence having heights that change (a card opens, a bar holds lanes), so `Windowed` takes `measure`: the drawn rows are
observed, each height read is kept, and the estimate is only for rows not yet drawn (the one exception to "never a measured one"). The plan graph draws only the boxes
within a screen of the view (`TaskGraph.tsx`, in the graph's own measures, along the reading direction and down), and the edges that touch them. The Evidence page holds
no tool call: a step's card asks `task.get` for that step when it is first opened (`StepCalls`). A goal's steps are worked out once for each record read, with the
attempts, children and checks indexed (`stepsOf`, `lib/progress.ts`): 200 steps were 33 ms of a page load before and are a few after. A conversation draws a window of its turns,
counted from the newest (`Conversation.tsx`: 20 at first and each time, 60 at most, the window then moves and says that later turns are not shown), reads questions 30 at a time by the
cursor of `tasks.list` up to 500, and keeps what it read of the questions that are over (`Thread.settled`), so earlier ones cost only the new reads.
Measured on a goal of 40 and of 200 steps (seeded by `scripts/bench/seed.ts` `seedSteps`; 1440 px): elements 1,097 / 3,017 in the thread, 4,232 / 17,037 in the Evidence, 1,491 / 6,451
in the Plan and 1,315 / 5,600 in the Timeline before, 734 / 694, 308 / 268, 352 / 312 and 589 / 442 after; a long task of 126 ms (722 ms at 200) on the Evidence is gone.
The Inbox follows the same rules (below); Memory and Files follow them too (package w20payloads).

Every other list that can grow is read a page at a time or is bounded by its model (package w22pages; the audit is in the ledger). Read by a cursor, with `next` and `total`
(`apps/governor/src/page.ts`: the sort key of the last row, so rows that share a name are neither lost nor read twice): `members.list` (by name; `search` finds a name or an address; the
groups with a role there come with the first page, each as a count and its first six people), `secrets.list` (by name; `search`; `names` answers whether some names are set without
reading them all; `missing` comes with the first page), `tokens.list` (newest first; `standing` live or ended, and `counts` of each), `approvals.list` (newest first across states, a time and
a row), `task.calls` (the calls of a task that `task.get` leaves out as older than the newest 500: `Omitted.callsBefore` names the call to ask from, a page of 100 comes back oldest first)
and `users.list` (by page: `group` lists the people of one group, and the groups it lists are a count and six names, the whole set being read by the group dialog before it saves). The web app
reads them with `createPaged` (`data/paged.ts`), draws `More` under a table and keeps the search box through a new question (`Paged.kept`, `components/ui/SearchBox.tsx`). Lists whose rows are all
held but too many to draw are drawn a few at a time with a button (`Table` `step`: the Insights workspaces; the cards of Knowledge and Settings; the groups; the workspaces of a pack's rollout), the
workspace switcher lists twelve (the one open, those that wait for the person, the rest) and sends the person to Cmd-K for the others, and Cmd-K shows eight of each group and says how many are left;
goals it finds beyond eight end in "See all N goals", which opens Work narrowed by the same words. The Users screen keeps its filters and page in the address. `overview` and `me` list every
workspace (about 1.2 KB and 170 bytes each: 365 KB and 51 KB at 300 workspaces); what made `overview` 660 ms at 300 workspaces was the parse of every workspace's manifest, which a 4 MB cache cannot
hold in a walk, so `SnapshotFacts` (`workspace/store.ts`) keeps what the lists ask of a snapshot (packs, pins, projects, models, paused, the cap) once for each digest: 111 ms.

The Queue and Scheduled lists are read whole and are short of any cursor, so they are grouped and windowed on the client
(package w21lists, `components/work/Grouped.tsx`, used by `QueueTab.tsx` and `Scheduled.tsx`): the answer's rows are put in groups (the queue by
the `kind` of each task's wait, or workspace, or agent; the schedules by when each starts or by workspace), each group is a heading that opens and closes, a list of more than thirty rows
opens only its first group, a group draws its first ten rows and asks for forty more, and the items (headings, rows, the button) are one
`Windowed` list whose rows are measured. The groups are worked out from the answer by the client, so no query changed for them; the
`queue` answer holds at most the dispatcher's 5,000 due attempts, 100 that wait for their next try and 100 that wait for another task or a
person, and a 1,000-goal installation sends 150 KB of it. At 1,000 goals (about 400 tasks waiting for six reasons and 200 schedules) the queue is 437 elements
and 1,080 px against 8,306 and 31,928, the schedules 398 elements against 7,862. Live bounds what it draws by the same measure (`LiveParts.tsx`): a lane's eight
newest attempts are cards, the rest are lines in a `Disclosure` that makes them when opened (forty at most, the others counted), the feed shows twelve lines, eight
workspaces as tiles in one order whatever their number; `overview` counts `lastHour.goals` (a required field of `OverviewWorkspace`, a deliberate break) beside the tasks it counted, from the same statement that counts a day's goals, over an hour: the two numbers are independent, so Live says "steps, and N goals finished" and never "steps in N goals". Readers that ask the same query at the same moment share one request (`data/api.ts`, the requests in flight, by their text), so a screen and the component under it that read `workspace.get` together cost one. A windowed list tells a screen reader its whole length and each row's place (`aria-setsize`, `aria-posinset`, headings not counted), and a row that is drawn again keeps what a person opened in it (`Disclosure row`). `workspace.get` no longer carries memory, documents and definitions in its full view (a deliberate break; `workspace.files` unpaged is still what the MCP tool returns). Insights: its statements take 33 to 49 ms at 1,000
goals; what blocked the page for 189 to 350 ms was the screen, which built an `Intl.DateTimeFormat` for each of the hundreds of day and
weekday labels (1,176 for the weekday-by-hour grid alone); formatters are now made once for a language and a form (`lib/intl.ts`, which every `Intl` formatter of the web app goes through: the Plays list
of 200 Plays lost a 100 ms task to the same cost), and no task of 50 ms
or more remains (6 times slower CPU: the two remaining are the module's own evaluation and the first draw). The first reading of a period after the reading thread
rested (four seconds) takes the thread's start (326 ms under `tsx`), which the cache of the last minute hides from every other reading.

### Frame

`components/Shell.tsx`: from 768 px a sidebar (the brand, the workspace switcher, the five destinations, the account;
icons alone below 1024 px or when folded), on a phone a bar of the five at the foot with the switcher and the account in
the top bar; one scroller for the page (`#app-shell-content`, positioned, so hidden text never lengthens the document).
Both draw `DESTINATIONS` of `lib/destinations.ts` (counted by `scripts/complexity.mjs` as `primaryDestinations`), which
also says which destination an address belongs to and where choosing another workspace goes. The switcher groups the
workspaces (My workspaces, Shared with me, Public workspaces) with the Platform and "Update available" marks and what
waits in each, and offers New workspace to an instance admin. The top bar says whether the page is current
(`data/live.ts`, `lib/link.ts`: live while the stream is heard, reconnecting when it is closed or silent for 40 seconds,
offline when the browser says so or a request did not arrive) and opens search; offline, a banner says so, submit
buttons are disabled and the goal box keeps its words per workspace (`lib/draft.ts`). A `changed` frame has the mounted
queries read again, those of `ONE_WORKSPACE` only when it names their workspace, and a stream that opens after another ended has them all read again; each sends the name of the answer it
holds and keeps it when told 304 (`data/api.ts`). Search (`components/Palette.tsx`,
Cmd-K) is a combobox of actions (New goal, Open inbox), pages, the open workspace's sections and workspaces, matched by
`lib/commands.ts`, and goals found by the server (`tasks.list` with `search`, every workspace).

Routes: `/`, `/work/:tab?`, `/inbox`, `/knowledge`, `/settings`, `/live`, `/insights`, `/new`, `/users`, `/profile`, and
under `/w/:slug`: `/`, `/work/:tab?`, `/inbox`, `/knowledge/:tab?/*name`, `/settings/:tab?/*name`, `/live`, `/insights`,
`/tasks/:taskId`. Any other address opens Home.

**First paint** (budget in section 11). The build leaves each file compressed with Brotli at its highest beside it, which
the Governor sends as it is (gzip for a browser that takes no Brotli), and `/assets` is cached for a year. A script the
build writes first into `index.html` (`preload-plugin.ts`, whose rules are `src/lib/first.ts`) asks at once for the code
of the page the address opens, for the language, who is signed in and, on a goal's address, the goal, so that they travel
while the app's own code does; the app takes those answers as its own. Each language is a chunk of its own and a page
downloads only the one it is read in. The code is split into few files: the frame of every page, one file, then what
pages share, grouped by which use it, a group under 8 KB (`entriesAwareMergeThreshold`) joining its neighbour (the thread of a goal, its composer and the look of a conversation, user decision 2026-12-05, moved the grouping at 12 KB so that Users weighed 75.5 KB, Insights 94.1 and a goal's page 107.6; measured at 4, 6, 8, 10 and 12 KB, 8 KB gave Users 54.0, Insights 66.3, Home 63.3, the Inbox 36.0 and a goal's page 95.7 in 21 files, fewer than 12 KB did). The forms of a decision (`components/DecisionBody.tsx`: approve, answer, check, plan, checkpoint, failed sub-task) are a chunk of their own that a goal's page and the Inbox ask for as soon as a decision is drawn, the frame and the way to explain it being there at once: with the forms in the pages' own files the grouping joined the tables and tabs to them and carried 36 KB to Work, Users and Insights (measured 2026-12-04, threshold 14 KB), and at a threshold of 2 KB the pages were made of twice the files, which the slow line of the bench (1.6 Mbit/s, 150 ms) paid for (task 2177 ms of 2000). What a page shows
only when asked comes when asked (search, saving a case, a goal's plan and timeline, a file's frontmatter reader,
the invitation page). Pages come ahead of use (`src/lib/preload.ts`): the Inbox and a goal's page once the browser is
idle after the current page, any other when a link to it is pointed at or focused, and the highlighted result of search.
Code that is needed and gone (Brain was deployed again) loads the new app once; code only fetched ahead of its use that does not
arrive leaves the page, and what is typed there, as it is.
Nothing a person reads or is about to press moves when a late answer lands: a page draws its first part once every answer that
decides its height has come (`settled` of `data/api.ts`: on Home what stops work, the last goals and the workspace), and a step's
sheet its decision and its record together (`formsReady`). `tests/browser/steady.test.ts` opens the pages with each answer
arriving on its own and fails when what is on one moves by more than 0.1 (the browser's layout shift).
The stylesheet scans only the design system's components the app uses (the resource check fails one it misses). A reload
paints from the tab's last `me` and asks again behind it; a page that waits shows grey blocks in the shape of its
content. Pages that show no tool files ask for a workspace's `brief` view, and nothing asks for a list of every file or memory
  entry: Memory is read by `memory.list` a page at a time (searched, by kind and trust, with the counts of the chips; the open entry is asked
  by its `name`), the Files tab by `workspace.files` a folder and a page at a time with a tree that reads a folder when it opens, and the
  things of a thing's pane (an agent's, a tool's, a skill's, a Play's, an entry's files) by `prefix`. One question asked by more than one
  component is one read of the workspace's place (`brief`, `health`), and a query's key is a memo so that a new object asking the same
  question reads nothing again: a navigation asks for the overview once. Parts of a page that ask one question one after another share its
  answer for two seconds, until something changes (`changeCount` of `data/live.ts`) or it is asked again on purpose.

### Screens

Twelve files in `src/screens`; what a screen is made of is in `src/components` (`home/`, `knowledge/`, `settings/`,
`things/`, `work/`, `ui/`).

- **SignIn**: sign-in and first-run setup (`AuthLayout`, the logo once): Email, Name and Password; the setup token is
  asked for only when the address did not carry it or it was refused.
- **Home** (`/` and `/w/<slug>`): "What do you want to accomplish?". Across workspaces it works in one the person may
  start goals in (`lib/home.ts`: the last chosen, kept in the browser, else `me.startedIn`, where they last started a goal) and reads `overview`; of one workspace it reads
  `overview` with its id. `components/home/`: `ConnectModel` in the goal box's place while there is no model, and
  `SampleGoal` before the first goal (its line asks `health` whether the model answers); `GoalBox` (a chosen Play, also `?play=`, turns it into the Play's inputs; the draft
  kept per workspace; while a goal is typed, `playFor` offers a Play whose words it says, matched in the browser; for an
  admin of a workspace with the `set-up` Play, a switch to "Change how this workspace works", also `?setup=1`, which
  starts that Play with the words as its goal and `request`); chips for the workspace picker and each project's access;
  `Suggestion` (one of `overview.suggestions` not dismissed, kept in `localStorage`: "Create Play" opens the Play form on a
  draft kept in `sessionStorage`, "Let Brain draft it" starts a set-up, a schedule opens `ScheduleDialog` filled in);
  `Suggested` (`orderedPlays`, never `set-up`, four and an "All Plays" sheet searched with `lib/commands.ts`);
  `NeedsBanner` (`inbox` with `limit: 2`); `Ongoing` (cards of `overview.goals` with `ChainProgress`, split by
  `splitGoals` into six under way, without those that wait for the person's own decision, and four ended lately, the queue line and "See all work"). Above the box
  `Blockers` (`components/Readiness.tsx`) lists `health.readiness` blockers, a record that does not verify and silent models (`lib/readiness.ts`), each
  with its Fix link or, for a model, `components/ModelFix.tsx` (`health.models` names each entry's model and, for an
  inherited one, the admin workspace to an instance admin). A person who may not start work gets no box. Plays are
  ordered from `tasks.list` of the workspace's last 50 goals.
- **Proposed changes** (`components/ChangePreview.tsx`). `ApprovalView` shows a `workspace.fix` approval as its message
  and reason, then a card for each `subject.preview` item in the page's language (secrets still unset linked to People and
  secrets, from `secrets.list` for an admin) and the unexplained files, with the diff under "Show the exact changes". A
  set-up's approval (`Approval.setup`) offers Approve, Ask for changes (a rejection with the reason, while revisions are
  left) and Reject (a rejection with none). Directing a goal of `set-up` is offered to admins only (`directingRole`).
- **Work** (`components/work/`): one header (Live, Insights, New goal), tabs Goals, Queue and Scheduled and one search field
  on one row (two on a phone), the tabs and the search staying while the list runs under them, and the switcher's workspace.
  **Goals** (`Goals.tsx`, `feed.ts`, `Windowed.tsx`): state chips that carry the Governor's counts (a state that holds no
  goal has no chip), a choice of how the goals are grouped (`?group=`: state, the default, with what needs the person and
  what failed first, Play, agent, day, or none) and of their order (`?order=oldest`), and the Play or agent a heading's "Only
  these" chose (`?play=`, `?agent=`, `~` for none, shown as a chip to remove); state, group, order, Play, agent and words
  are all in the address, so a view is a link. On a phone the group and the order are behind one button. The list is a
  feed (`createFeed`): the first page is a `useQuery` (kept fresh like any other, with the counts), the next ones are read
  by `next` when the last rows come near the end of what is drawn, 100 at a time; when the first page changes and more
  were read, every row read is read again by cursor, 200 at a time, so a goal that moved is shown where it is now
  wherever it stood. `Windowed` draws only the rows in view and six
  either side in the page's own scroll box: every item has a height the list knows (a row 56 or 40 px by density, a group
  heading 36), the rest is space above and below, so scrolling moves nothing; a row is about a dozen elements (the state as
  an icon and a word, the title with a second line, the chain as one bar of segments, the time and the cost) and a
  thousand goals stay under 600 elements. A group heading says the group and how many goals it holds, and under a state
  heading a row says its state by its icon alone (a done one still says verified or not made). `J` and `K` (and the arrows
  in the list) move from row to row, drawing and focusing the row and reading the next page at the end, `Enter` opens the
  one they are on, `X` selects it, `/` goes to the search; a row reads "n of N" to a screen reader. Several selected goals
  are stopped from a bar at the foot of the list, after a confirmation. Going into a goal and coming back by the
  browser's Back or Forward gives the list as it was (the rows, the counts, the scroll position, the selection and the
  row the keys were on, kept in memory by history entry for fifteen minutes). Goals are the roots; a sub-task is reached
  through its goal. **Queue** (`QueueTab.tsx`): paused queues (grey, with Resume), the waiting list in
  groups (by why it waits, by workspace or by agent; `Grouped.tsx`, see "Long lists") in dispatch order with rank, kind, age, the plain-words reason and an estimated start, with priority, Run next, pause and
  stop for a member; the tasks that wait for another task or a person are rows of their own groups, one link each
  (`blocked`, 100 of each at most); then the runners, closed behind one line, with trust domains, slots, meters of the memory and CPU held
  (`components/ui/Capacity.tsx`) and the attempts
  in them, each with its tokens and cost (queue entries, the `task` wait, `task.get.queued` and overview events carry
  `stepId`, so a title nobody wrote is shown as words); reorders move with FLIP; an admin pauses a workspace's queue. **Scheduled** (`Scheduled.tsx`): every scheduled
  or webhook Play in words (`lib/schedule.ts`: presets, every n minutes or hours, days and times; the cron expression
  only in the editor and under Details), next and last run, what it does under Details, and the form to schedule, pause
  or remove one.
- **Inbox** (`inbox`, `lib/inbox.ts`, `components/InboxItems.tsx`): filter chips with their counts (`?show=`), a search
  (`?q=`, the words after a quarter of a second) and a grouping (`?group=`: urgency, which is due soon and waiting and the
  default, or workspace, goal or kind, each heading with the group's whole size), the decisions in a windowed list (`Windowed`: a
  card is 100 px, 68 in the compact density, a heading 36; 1,000 decisions are about 490 elements) read 100 at a time as the
  list is drawn within 30 rows of its end, so that `J` goes on to the 1,000th with no click (a move past the last row read waits
  for the next page, and a page is read again together with the ones before it when anything changes), and the chosen one
  (`?item=`) beside the list, which then has its own scroll box and stays in view while the decision is read, where the page is at least 1000 px
  wide, else on a page of its own with a way back; a link to an item brings the pages up to it and the list to its row. A card says
  its kind by a glyph and a word in the same quiet ink, the workspace and step, how long it has waited or when it ends (the
  one that ends within a day in the colour of what needs a person), the goal's title and one line of what is asked. The detail wraps the item's workspace (`PlaceProvider`) around its
  `Decision`. Once the chosen item is gone the one that stands in its place is chosen; a link to one that no longer waits
  says so. `J`, `K` and the arrows in the list move, Enter opens and focuses it. The tab's title carries the total, which
  is what the navigation's counts add up to (`overview`).
- **Knowledge** (across all workspaces, cards to choose one): tabs **Memory**, **Skills**, **Plays** and, for the admin
  workspace's admins, **Packs** (`lib/sections.ts`). Memory, Skills and Plays are a list beside a page
  (`components/things/Things.tsx`: on a wide screen the first item is open, a phone shows one of the two; a new thing is
  named in the list; the list is a `Windowed` one whose rows are measured, so 200 Plays are 299 elements and not 1,425). A memory entry is its rendered body, the translation in the page's language when there is one, and
  its trust chips (green only for a current review by a person), with pending proposals above; a skill is its `SKILL.md`
  without the frontmatter (`lib/skills.ts`), the agents that list it and its files under Details; a Play is when it runs
  in words, its inputs, its outcome and its steps by name with each one's `verify` (rounds, conditions, requirements,
  outputs, checkpoint and budget behind Details), with Start (Home with `?play=`). The source or the form (`PlayForm`)
  is behind Edit; `?edit=<step>` opens an admin's form at that step, which is where a step out of rounds leads.
  **Packs** (`components/Packs.tsx`; `packs.list` and `pack.files`): where each pack stands (as shipped, not released, or
  its latest release) and who uses which version, the scorecard of each release, the difference between two versions with
  their figures side by side, a rollout dialog that chooses workspaces and a release (`packs.updateAll`; a held release
  asks for the reason there), Release, Import from a git
  repository showing what the pack may do before its release (`pack.import`), Update all workspaces (`packs.updateAll`),
  Test (`task.create` with `evaluate`, for a pack with a tool test or a case) with the latest result and whether it is
  current, "Release <pack> first" while a required pack has no release, and, where the gate would refuse, a dialog that
  takes the reason (`override`).
- **Trials in the app** (`components/ProposalEvidence.tsx`). `ApprovalView` shows a `workspace.fix` approval's
  `evaluation` above its buttons, in the Inbox, on the goal's page and in a step's sheet alike: the verdict as an icon and
  a word, what it means, each case without the change and with it (a table, blocks on a phone), the tool tests, the cost,
  and the way to the trial's goal, whose page is the same comparison. Approve is disabled while it runs and, with the reason said, while a tool's test has not passed (`blocked`); where it did
  worse a reason field opens and "Approve despite this" waits for words. A decided approval keeps what the trial found
  under a disclosure, and an applied fix says how the task ran again (`fixed`). Inbox rows say the verdict. A goal that
  succeeded links to what Brain writes down of it (`task.get.learned`); Settings, General and the limits list set
  `[learning]` beside `[healing]`. Names Brain gives healing and learning goals are said in the page's language
  (`goalName`, flagged by `heals`, `learns` or `made`).
- **Evaluations in the app** (`components/Evaluation.tsx`, `KeepCase.tsx`, `lib/casedraft.ts`). Memory lists cases under
  their own heading (`memory.list` entries with `evaluation`, which carry the case's facts and last result) and reads one
  as what it expects, its file under Details. `KeepCase` (an admin, an ended goal) reads `work/<task>/evaluation.md`,
  edits the lines Brain wrote one field per line, and saves `memory/<name>.md` with `verified` through `file.write`. A run's
  goal shows `task.get.report` (summary and evidence only); a replay's goal shows a note above it. Names Brain gives these
  goals are translated (`goalName`).
- **Settings** (across all workspaces, cards, and for an instance admin the people of this Brain, New workspace and the
  health strip): a list of parts beside the page, one choice above it on a phone: General, Agents, Team, Tools, Projects,
  People and secrets (admins), Health, Files. **General** shows name, description, visibility and the daily cap, with
  models, how work runs, connections, standing approvals and the rest each behind a line, then Limits and the file; the
  data classification stands at the first level, a model's "may receive" in its row and a project's level behind its row
  (`components/DataLevel.tsx`, whose badge a goal's head, its proof and a project row show where it is not `internal`); a
  workspace with `updates` shows "Update available" and, to its admin only, Compare, the workspace's own copies the new
  release changes, and "Update to vN", which writes the pin through `file.write`. `workspace.baselines` shows "Shipped
  version changed" for each pack used as shipped whose content a new version changed. **Agents** and **Tools** are lists
  beside a form, each also as its files: an agent shows its purpose, tools, what it may do in its sandbox, skills and
  instructions, with engines and model under More settings (a model, or **By results**: the ordered list of `[routing]`
  with its two thresholds) and its limits closed; a tool shows its description, effect,
  inputs, hosts and secrets, with the unknown-outcome keys, the sandbox and the script closed. **Team**
  (`TeamGraph.tsx`, `lib/team.ts`) draws the connected agents in columns by who hands over to whom, shrunk to its place or
  drawn with narrower boxes, and read as the list of handoffs where even that would be cut; counts stand clear of the
  boxes, and the others are named under it; the handoffs are read from the Plays' steps and the recent
  tasks, with no query of its own. **Projects** says what a project is when there is none, and offers Save once
  something changed. Save in a form, the Play's too, takes the person to a field in sight that needs a value and has none, and
  sends nothing; what the Governor refuses is listed beside Save (`SaveBar`). **Health** (`components/settings/Health.tsx`): runners (their memory and CPU held and the most a sandbox gets;
  engines, capabilities, host commands and
  Remove under each one's Details, for an instance admin), Add a runner closed, models, per notification channel what
  waits, the last error and the next try (`components/Deliveries.tsx`), the audit record and its check, backups, and for
  an instance admin "Resources: Governor N MB of 150 MB", saying when it holds more that the budget is for a Brain at rest.
  **People** (`components/settings/People.tsx`): members with Share, the groups with a role, secrets, and API tokens
  (which a platform workspace does not have). **Files** shows every file of the workspace (its folder and its packs'
  files, read only until a copy is edited) as a tree with sizes and last commits, a list or grid, multi-select with copy,
  move, bulk download and delete, and browse, edit, rename, delete and upload, one commit per change. The settings form
  offers the platform kinds only to a platform administrator, as does New workspace. **Health** leads with
  `ReadinessPanel` ("Ready to work" or how many things stop work, blockers, warnings and what is fine; `?open=runners`
  or `?open=record` brings a part into view). **New workspace** ends, at `?made=<address>`, with that panel, the set-up
  box filled with the workspace's description (or `ConnectModel`) and the way to its Home. Settings' Agents and Tools
  and Knowledge (but Packs) offer an admin `DescribeChange`, the set-up box closed behind one line.
- **Task** (`/w/<slug>/tasks/<goal>`; a sub-task's address redirects to its goal with `?link=`): `PageHeader` with the
  title (two lines until asked), `GoalStatus` (one sentence and a segment for each step, `lib/progress.ts`: pure, the
  steps in dependency order with their state, what is verified, what a direction keeps), `Controls` (Steer with what is
  kept said first, Pause or Resume, Stop or Retry) and four tabs (`?view=`). One grid for every view: the head and a
  column of at most 760 px start at the same edge, with a 280 px rail beside them where the page's content box is at least
  1100 px (a container query), else cost and time under the head and the rest after the column (the rail's two parts are
  grid areas of their own). The rail holds cost and time on every view, and limits and "Progress saved" on the summary and the evidence, with the
  files left so far (eight of them) while work runs. What came of a goal is worked out by `packages/contracts/src/came.ts` (pure, shared: which file was asked for, the pictures of its
  pages, the reviews with the verdict last, paths of an agent's room as file names) and drawn by `components/Came.tsx` (`CameFiles`, `Reviewed`, `Opening`), which the goal's page,
  `DecisionBody` and the proof card share: it stands before the thread once the goal has ended, and so does the decision of one that waits for the person; the plan and the timeline widen under the tabs to the end of the page. The scroller keeps
  the room of its scroll bar (`scrollbar-gutter`), so nothing moves between a short view and a long one. It and the plan read
  `task.get` with `view: "summary"`; the evidence (`Steps.tsx`, grouped by step) and the timeline read it whole. A step
  (`?link=`) opens in a side sheet (`StepSheet`, 560 px at most, the whole screen on a phone) with its own record. The
  plan is `TaskGraph.tsx` (columns by what each waits for, read from the top in a pane narrower than 560 px) with
  `PlanEditor` under it while sub-tasks have not started. A goal whose approvals hold an `applied` `workspace.fix` leads its summary with what was changed (`Changes`: `ChangePreview` with a way to each thing) and titles its result as the agent's proposal; money is written by `costOf` (`lib/format.ts`: "at least" where part of it is `unpriced`, the `tokens` it used where all of it is). The head's times and a step's timer read the time every second.
  The **Timeline** is a Gantt of the attempts built by
  `lib/timeline.ts` (pure: time scale with zoom and pan, row and lane packing, critical path), with bars at least 8 px
  wide, no word in one under 40 px, an axis that counts from the start for a short goal, and under 640 px its table first.
- **Insights** (`/insights`, `/w/<slug>/insights`, a view of Work): first today and the last 14 days from `overview`
  (running, needs, done today, spend against the caps, the unpriced note, goals and spend per day, and a table of
  workspaces with their 14-day lines), then 7, 30 or 90 days from `insights`, which opens with its totals and the eleven
  outcome measures (`components/Kpis.tsx`, each definition behind a button); hand-built SVG with the design tokens, no
  chart library: calendar and weekday-by-hour heatmaps, small multiples of outcomes per day, ranked bars with sparklines,
  percentiles, queue wait, failure reasons with links, repeated work; every chart has its table and heatmap cells are
  reached with the arrow keys. **Improvements** (`components/Improvements.tsx`, with **Look for improvements now**, which
  starts the Play `optimize` in a workspace's own Insights) and the **Routes** table (`components/Routes.tsx`) stand
  between them. A run of a routed agent says why it got its model under its line in the runs table (`lib/route.ts`), and
  a change the optimizer proposes shows its expected effect above the preview (`lib/strategy.ts`).
- **Live** (`/live`, a view of Work, with the Village at `?view=village`): a calm picture of the data the Overview and the
  Queue already answer, with no query of its own (`overview` carries, besides its counts, `lastHour` per workspace,
  `events`, the last 80 task events of six hours, and `goalsDone`). A flow counts Queued, Running, Checking, Needs you,
  Done and Failed with ribbons whose width follows the count, hung so that none crosses another; runners are lanes whose
  slots hold the attempts running now (agent, workspace, goal, what it is doing now and did just before in words, elapsed
  time, its cost once it has one, a token sparkline once its tokens have moved, a ring that fills over ten minutes), a finished one leaving with its result's colour; a feed of what just happened, each event
  once and equal ones grouped; spend today against the cap, with the tokens in flight under Details; a tile per workspace; a goal finishing while the page is open
  rings once. A goal done in part (`unmade` on its feed event and in `goalsDone`) reads so in the feed and in that
  notice, with no glow. The **Village** is the same answers as a game map drawn on a canvas (`components/World.tsx`; the pure
  simulation `src/lib/rpg/world.ts`, the art drawn in code `src/lib/rpg/art.ts`, the music `src/lib/rpg/music.ts`): a
  cottage per workspace and a castle for a platform one around a plaza with a notice board holding a paper for each
  waiting task; each running attempt a hero whose class is read from the agent's name, walking, working, celebrating or
  slumping, handing a scroll to the next hero of its goal; a golden "!" over a building that needs the person, a rain
  cloud over a failed day, fireworks over a finished goal (none for one done in part); day and night by the clock. Every word is in the page over the
  canvas, the party list is the keyboard way in, the options are kept per viewer, sound and music are off on every visit.
  The village opens whole and centred where all of it fits the view at a zoom its characters are seen at
  (`wholeShot`), and stays so while the whole of it is in view; otherwise at the work, never framing more beyond the
  map's edge than the view needs (`within`). The ground and what stands on it are painted once for where the camera looks; each frame draws that picture, what moves
  and what stands in front of it. It draws twenty frames a second while someone walks or the camera moves, ten otherwise,
  and none while out of sight, so that it takes a few percent of a slow processor. **Ambient** fills the screen with either for a wall
  display. The pure shaping is `src/lib/live.ts`; motion is CSS on `transform` and `opacity` only, paused while hidden or
  off screen and replaced by still drawings under `prefers-reduced-motion`.
- **NewWorkspace** (one page: name and address, what it is for, packs, and if wished a repository and a first model,
  with the platform kind and the folder's remote under More settings), **Users** (`/users`, instance admins: the people
  with search and filters, Invite people with the copyable link, groups, and a detail drawer with the access matrix,
  sessions and sign-in log) and **Profile** (`/profile`, from the account menu). Lists of records are `ui/Table.tsx`: a
  table, and on a phone one block for each row.

**What done means** (`components/Outcome.tsx`, from `task.get.outcome`): on a goal's page, and with the plan in the
decision that confirms it, each criterion with its state (icon and word) and the check's evidence, the deliverables with
a link to each file saved, the constraints and what the check could not settle; a member of a goal that has not ended
edits it as three lists, one entry on a line (`task.edit`). A goal that needs a person for its check lists what accepting
would waive, with **Accept as it is** and **Plan what is missing** (`GoalVerdict` in `Decision.tsx`). A check Brain made
by code shows its rows (`components/Verifications.tsx`: file, command or tool, passed or failed, the exit code and the
output closed unless it failed), in the decision it left to a person too, which also says that passing it is recorded as
waived. The Play form writes `[outcome]` and each step's `verify` (`VerifyRows.tsx`), the
project form its `verify` commands, and a pack import lists the commands its Plays run.

While a goal's or a step's work is queued, offered or running, its page or sheet says when it was last saved
(`components/SavedProgress.tsx`, from `attempts[].savepointAt`: of everything under way, the oldest of the latest); a task that waits for the steps it added says so
(`components/Waiting.tsx`); a goal with limits shows each with what is used
(`components/GoalLimits.tsx`, from `task.get.budget`); unknown calls being settled are said in a card
(`components/UnknownCalls.tsx`, from `task.get.unknownCalls`; how each was settled in the Evidence); a checkpoint
(`components/Checkpoint.tsx`) says why the goal paused and, at a used-up limit, takes what a person adds (money only from
an admin), and "Did this happen?" (`components/Reconcile.tsx`) shows the call's inputs and the undo hint; the Timeline and
the attempt table say why an attempt yielded (`attempts[].yield`).

**Proof, progress and retention** (`components/Proof.tsx`, from `task.get.proof`; `Progress.tsx`, from
`task.get.progress`): under Progress and in the evidence an open goal says where it stands once a run has ended, and an
ended one shows its proof first in both: what happened, why trust it and what is open, **Read the whole proof**
(the Markdown), both files to download, **Print** (the print styles leave the proof alone on the page, light), until when
it is kept and **Keep the proof** for members. Settings, General holds `[retention]` (`settings/Retention.tsx`) and asks
before a change that deletes sooner; Health says what the proofs hold; the checkpoint of a full storage takes the MB an
admin adds.

**Limits** (`components/Limits.tsx`), under Settings, General and under each agent's form, are closed behind "Limits:
defaults" (or how many are set) unless a link names one (`?limit=`); each says its value, what is used, where it is set
and, where a file sets it, takes a new one (the defaults and the retry count are `LIMIT_DEFAULTS` and `MAX_ATTEMPTS` of
`contracts/src/limits.ts`, which the web app imports through `@brain/contracts/limits` so no hashing code reaches the
browser). An attempt's failure may carry `limit` (`{name, value, used, agent?}`), set by the Governor when an engine
reports `reason = "limit"`, when a retry count stopped it, when a round used all its agent may or all its slices, or when
the daily cap, the agent's token or spend limit, or a limit of the goal explains a refusal or a timeout; for a failed task
its page shows it with **Raise the limit**, a link to the form. Where a project or a tool may reach any public host a
badge says so; the project and tool forms write `network` with one switch for it (`components/Trust.tsx`), the New
workspace page takes the first project's hosts (one click for the npm registry), General holds the trust domain for a
platform administrator, and Health's Add a runner takes the domains of the token and lists each runner's host commands.

## 11. Tests and sizing

- `tests/core/evaluation.test.ts` (a draft scrubbed and saved, replay isolation at the Governor, scoring, exclusions, the
  release gate), `tests/core/pinning.test.ts` (closure, release order, `release.digest`, the baseline change),
  `tests/runner/replay.test.ts` (a marker no replay leaves) and `proof-run.test.ts` (the launcher's test runs).
- `tests/unit`: file schemas and folder validation (valid and each kind of invalid),
  snapshot determinism and closure, evaluation cases and the lines of a case a form changes (`casedraft.test.ts`), pack
  override, orchestration decisions as pure functions, the approval subject digest, the audit chain.
- `tests/unit/kpi.test.ts` states the outcome measures from facts; `tests/core/kpi.test.ts` reads them from a record made by real
  commands, with the "Done in part" of a goal whose call did not go through, the window before, and `brain_kpi`.
- `tests/unit/bench-real.test.ts`: the real-work benchmark's suite, caps, workspace file and report; `tests/core/bench-real.test.ts` runs
  a suite on the fixture engine: goals pinned to commits, what the report says of each, a cap held before a goal and while it runs, a goal
  over its minutes, and the headline Insights gives too (verified per person-minute).
- `tests/core/insights.test.ts`: the `insights` query on a seeded set (counts per day, p50 and p90, the 7-day range leaving an older run out, failure buckets with their tasks, a person seeing only their workspaces). `tests/unit/timeline.test.ts`: the Timeline's lane packing, critical path, zoom, pan and ticks, and the rows of a goal.
- `tests/core`: access rules (private hides, public is read only, the roles of a shared workspace), schedules' next and last run, the files listing with pack files; a Governor in a temp directory plus a scripted runner
  (`driver.ts`) that speaks `/runner/v1` and answers each attempt from the test's script. The orchestration patterns, each
  as a Play (pipeline, fan-out and fan-in, planner and executor, orchestrator and workers, router, generator and critic,
  evaluator and optimizer, debate and judge, round table, blackboard, human in the loop); done requires a check by another agent;
  effect approval (fast path, held path, rejection, standing approval and its limits,
  changed-subject refusal); daily cap; lease expiry and retry; roles; working copy and
  pull request against a local bare repository; a backup made while the Governor runs,
  restored and started again.
- `tests/core/platform.test.ts`: the platform setting's guard (a workspace admin and a member refused, an instance admin allowed, a
  second admin workspace refused, a `read` one allowed beside it with the `platform.*` tools but no pack management, a person who is not an instance admin sees nothing of it); the `platform.*` tools (only from the platform
  workspace, audited with both workspaces, secrets never shown); `platform.repeats` (4 done twice in two workspaces found, 3 not, runs
  older than 30 days not); `platform.tool-drift`; a capitalizer proposal lands only in the platform workspace's `packs/` after an admin approves it; a
  release freezes a version, a workspace pinned to it resolves exactly it whatever is edited later, Update available shows only for a newer release, and
  Update commits the pin; the weekly schedules of `capitalize` and `sync-tools`.
- `tests/core/scorecards.test.ts` (what a release's work came to, who it counts for, indexed and cached; rollout to chosen
  workspaces, a release held back and its reason, putting back, a required pack held), `tests/core/repeats.test.ts` (cost
  spread, best and worst, traces scrubbed and bounded, the fields that vary).
- `tests/core/users.test.ts`: the access resolver with groups (highest role wins, direct or via which group); invite, accept, revoke, expiry and one use; the last-admin guard; deactivation (an issued session refused, sessions ended, sign-in refused, history kept); reset links; audit entries; the admin-only matrix.
- `tests/e2e`: the real runner on its fixture engine against the Governor in one process: a pipeline to a checked
  result, a native edit that leaves as an approved pull request, a held call carried out later, a skill that reaches its
  agent, an external MCP tool that runs only once approved, and `pnpm brain runner` joining a Governor.
- `tests/core/slices.test.ts` holds waits, slices, drain and lease renewal against the scripted runner,
  `tests/core/budget.test.ts` a goal's limits, the daily reservation and the sub-task caps, and `tests/runner/yield.test.ts`
  the runner's yields and drain (`pi.test.ts` and `claude.test.ts` hold them against the real libraries).
- **Crash injection** (`tests/e2e/crash.test.ts`, in `test:e2e`): the real Governor over HTTP, git store and runner, the
  runner a process of its own (`runner-process.ts`, which alone may set the test-only unsandboxed mode) that a tool script
  or the test kills; the Governor stopped and started; a clock moved forward by hand; no fault switch in the product, and
  every wait on a message, an exit, a request or a change of the record. One `test()` per case: the runner killed five
  times, on one call and along the work; another runner with an empty state folder; an engine that cannot reopen the
  session; a corrupted save point; a Brain-run tool, an approved call and a held call across a kill; a kill during an
  effect of a script, an MCP tool and a host command (through the real launcher, with no Docker) and a Governor stop during
  a call Brain carries out, each done once and settled by a repeat, a check or a person; a model connection dropped in the
  middle of a reply (real Pi against a scripted model, whose half reply becomes no result); recovery from the pushed state and past a lock git left; the
  Governor restarted during an attempt; a receiver down across a restart; a flipped byte in the store; an approval
  answered the next day; a runner drained by SIGTERM; a goal's limit used up.
  It prints per case the runs interrupted, the attempts that recovered, the model tokens the lost runs had used and the
  calls made again. `tests/core/integrity.test.ts` holds the same record rules against the scripted runner,
  `tests/core/savepoint.test.ts` those of save points and of what a run is offered to go on from, `tests/unit/handoff.test.ts`
  the handoff, and `tests/runner/savepoint.test.ts` and `pi.test.ts` the runner's save points and the reopened Pi session.
- **The reliability benchmark** (`pnpm bench`, `tests/bench/`, `scripts/bench.ts`; docs/wiki/reliability-benchmark.md): the
  fifteen scenarios of governed long-running work, in the world of the crash suite (`tests/e2e/world.ts`) or with the scripted
  runner, with real Pi where an engine matters, a scripted model and a clock moved by hand. Each is `pass`, `fail` or
  `not yet supported` with a reason; it writes `bench/reliability-<commit>.json` and a Markdown table with the outcome
  measures of what it ran, and its own CI job runs the deterministic scenarios (all of them need only Node, Git and Bash).
- `tests/core/effects.test.ts` holds unknown calls, their settling, operation ids, replays and the tool keys against the
  scripted runner, `tests/core/causes.test.ts` each recovery through the Governor, `tests/runner/effects.test.ts` what the
  runner reports, the refused events and merge conflicts.
- `tests/core/outcome.test.ts` holds what done means and the check of a goal (who says it, follow-up plans, waivers),
  `tests/core/verification.test.ts` a step's and a project's verification against the scripted runner,
  `tests/runner/verify.test.ts` what a runner runs for it, and a case of `tests/e2e/runner.test.ts` real commands through
  the runner.
- `tests/core/progress.test.ts` holds progress, stagnation and the stalled bucket, `tests/core/proof.test.ts` the proof
  of a goal, `tests/core/retention.test.ts` both stages of retention and keeping a proof, `tests/core/storage.test.ts` and
  `tests/core/archive.test.ts` a goal's storage and archiving, `tests/unit/progress.test.ts` and `proof.test.ts` the pure
  parts, and `tests/runner/repeats.test.ts` the repeat guard.
- `tests/core/cache.test.ts`: reuse, its time, its invalidation and what refuses it; the runner's side in
  `tests/runner/tools.test.ts` and the sandbox without mounts in `sandbox.test.ts`.
- `tests/runner/discovery.test.ts`: what a session lists, searching, and calls by name with their checks and approvals.
- `tests/unit/context.test.ts` and `tests/core/context.test.ts`: what an attempt is given, what is cut and kept whole,
  and its record; `tests/runner/tools.test.ts` a long tool answer kept whole, `pi.test.ts` a long file read in parts.
- `tests/core/placement.test.ts` (admission by memory and CPU, smaller work passing and the ten-minute hold, the clamp, the
  step up after a sandbox ran out of memory, places ahead per set of runners), `tests/unit/resources.test.ts` (profiles and
  reservations) and `tests/runner/sandbox.test.ts` (what a sandbox is given, a container killed for memory).
- `tests/core/boundaries.test.ts`: no network unless granted, the effect floor (a lower copy waits for approval, on an
  older snapshot too), trust-domain placement and its guard, and what a fix never changes.
- `tests/runner`: the runner on its own (engines, working copies and the git store, tool calls and approval waits, the MCP
  tool client, outage and caches, the launcher's host-command file and socket permissions), and `brain check` with every shipped pack tool's `test.sh`.
  `engine-container.test.ts` resumes a Pi session across two real engine containers of the launcher's shape (on the host's
  network instead of the egress proxy). It needs Docker and the engine image, so it is skipped unless
  `BRAIN_TEST_ENGINE_IMAGE` names one, built under a test tag: `docker build -f deploy/engine-sandbox.Dockerfile -t
  brain-sandbox-engine-test .`; run it when the engine image, Pi or the container's shape changes.
- `tests/unit/live.test.ts`: the shaping of Live (stage counts, flow widths, the feed built from tasks and grouped so equal events become one line with a count, activity buckets, token samples, goals that just finished).
- `tests/browser/new-workspace.test.ts`: a workspace made on one page, ending with its readiness and set-up box; with no model, its own or the admin workspace's, its Home asks for one in the goal box's place until one is connected; a set-up in plain words previews agents, tools with effects, hosts and secrets, Plays and next times, is asked for changes, rejected and approved, and is offered to no member.
- `tests/unit/stats.test.ts` and `tests/core/routing.test.ts`: the measures, the choice (proven, unproven, exploring, escalated, priced and unpriced, similar work), the route recorded and offered, the gateway preference, a failed round back to the trusted model, replays left out, the planner's catalogue and the routes table.
- `tests/core/strategy.test.ts`: findings only from ten verified goals of a kind, the stats tool, what the optimizer may write and the expected effect bound to the approval, the trial's verdict, the watch over 20 goals, a revert on regression and none without.
- `tests/core/data-levels.test.ts`: routes, gateway fallback and refusal only among cleared models; unready and readiness; a tightening for queued and running work; `"*"` at `restricted`; `platform.*` reads skipped or refused, what was read raising the goal's level; inherited models.
- `tests/core/set-up.test.ts`, `readiness.test.ts` and `suggestions.test.ts`: who may set a workspace up, the preview and its binding to the approval, the revisions and a rejection; every blocker and warning with its fix, secret names to admins only, an invalid folder after a restart; repeated goals and weekly habits, admins only, at most three.
- `tests/browser/knowledge.test.ts`: memory, skills and Plays read as pages (names with underscores whole, no frontmatter, trust chips), the source behind Edit, a proposal accepted, nothing of an admin's offered to a viewer, a skill made, and where each pack stands in words; an ended goal kept as an evaluation case, run from Memory and read as its report and its replay, and a pack with a case released first on its required pack, tested from the release question, and released all the same with a reason.
- `tests/unit/home.test.ts` and `tests/unit/markdown.test.ts`: the order of suggested Plays, what Home says of readiness and where each fix leads, the Play offered while typing, the workspace Home works in, the parts of Knowledge and Settings, skill and page text, the team drawing's columns and counts; intraword underscores kept.
- `tests/unit/village.test.ts`: the village of Live (a lot per workspace and one plaza, a castle for a platform workspace, a walk from the plaza to every door, a running attempt placed at its door on the first read and walked in afterwards, positions kept across reads, an ending played before leaving, wanderers kept in their yard).
- `tests/browser` (`pnpm test:browser`: builds the web app, then Playwright with Chromium at 1440 wide and, for the
  tests tagged `@phone`, again at 390 wide): each test starts its own empty install, a Governor serving `apps/web/dist`
  and the real runner on the fixture engine, in the test process (`stack.ts`). It acts as a first-time user: setup link to
  a checked result with its cost; a typed goal, its plan changed and confirmed; an approval approved and one rejected with
  a reason; an agent's prompt edited (pack file to workspace file) and a broken file refused on its line; a workspace made
  from a pack with its first goal; Files (browse, edit and save a document, a broken `brain.toml` refused, upload with an overwrite confirmation and a size refusal, download, delete; a pack's file listed and a copy edited; selection by box, range and key, copy, move, bulk download and delete, and a dropped file; axe light and dark at 390; Arabic); Work's Scheduled tab (the list in words, the form with its live check and preview, pause and remove); users (invite, accept, sign in, deactivate); sharing (adding a person by email, the private and public switch, the invited person's grouped switcher and a public workspace read only); Home and the Inbox across several workspaces (the five destinations, goals as cards, a call decided in the Inbox, a jump into a task, global goals and search, Insights' workspace table); every decision taken in the Inbox by keyboard and pointer, on a phone as a list and a page, and a viewer told what waits for others; a goal steered, paused, resumed and stopped while it runs; Home's goal box, project chips, suggested Plays and a card with what is checked, and a viewer's Home without a member's controls; Settings on all workspaces, no jargon before details, and no Compare for a member; the Live view (the runner lane and its slots, the numbers of the flow, a need that pulses, the Village toggle, axe in light, dark and reduced motion); axe on Home, Knowledge and Task (light and dark) and an Arabic right-to-left check; a goal's plan, a step's sheet and Team; a failed goal healed, its fix tried on past work before it is approved; a skill learned from a goal proposed and approved; the Timeline and Insights; the Queue tab; saved files shown by type; a pack released and a workspace updated; a superseded goal; every screen in every language, theme and width, 1180×760 included (no sideways or document scroll, no axe violation (contrast in dark), French and Arabic with no English of the interface, Arabic tabs on the right, a goal's reading column between 515 and 760 px with its rail beside it only on the wide screen, a step's sheet, the badge of ten or more decisions and a team of four columns: one test for each theme and width, tagged `@matrix`). It is not
  part of `pnpm verify`; CI shares the walkthrough and the matrix among three machines each.

- `tests/unit/mcp.test.ts`: the MCP server against a stub Brain (the tool list and read-only mode with no human gate offered, the request each tool sends, sign-in again when the session ends, a refusal reported with its problems).
- `tests/unit/shell.test.ts`: the pure helpers of the web app's frame and design system: the live, reconnecting and
  offline states and the silent stream; the destination of an address and where another workspace goes; a refusal's plain
  sentence apart from its code and the server's words; a chain's counts; search's matching; schedules said in words.
- `tests/core/pages.test.ts`: the files of a workspace by prefix, search and folder and page by page, and the memory entries by kind, search, trust and name and page by page. `tests/browser/payloads.test.ts`: Memory of 150 entries and a folder of 130 files, windowed and paged, one overview request per navigation and no full `workspace.get`.
- `tests/core/work-lists.test.ts`: a workspace's brief view and what `workspace.get` never sends, compressed answers, and `tasks.list` across workspaces (a person sees only theirs and public ones, one they do not
  see is not found, a token only its own, no session refused), newest first, along its index, and each goal's chain with
  `verified` only for a passed check.

- `tests/unit/first.test.ts`: the script `index.html` runs first asks for the same page, language and questions as the app.
- `tests/unit/conversation.test.ts`: the interaction layer: the projection of a question's record into the library's messages (a text
  said once however often it is read, any order and gaps, restart from a cursor, a draft typed out and ended by the record's text, call parts and
  failed calls, presentation tools only when they succeeded, how a run ends and begins again, the result as a fallback), and a thread run through
  the library's own client: rebuilt history equal to what a live run makes, a run already going observed with no message from the person, a goal
  started only for a person's question and never by what the library sends on its own, a refusal said, reading that stops on close and says when
  it is reconnecting. `tests/core/conversation.test.ts`: the thread's query, `goal.propose` and `goal.show` (scope, bounds, what they refuse, nothing
  written to the goal), what `goal.get` gives of a goal's words, and a viewer. `tests/core/history.test.ts`: a fact only an earlier run said is found, named by goal, attempt and event, and opened word for word (and `goal.list` does not find it); another workspace's words, refs and goals are never reached and are refused as a missing one is; secrets are hidden before matching and a goal the models may not be sent is left out; a call looks at 60 goals at most, gives the date to go further back, finds goals made in one millisecond and no field name; a secret split by the cut of a long text is not shown by its start; a goal that may not be read is refused as one that does not exist; a person made a viewer has nothing read; a memory entry's `sources` are kept, checked (only the exact forms, an event that exists, the calling goal allowed), written to the file and given back by `memory.search`. `tests/browser/knowledge.test.ts` shows a pending proposal's sources. `tests/browser/conversation.test.ts`: asking, typing out, the
  evidence cards, a proposal and its sending, a refresh in the middle of an answer, closing, a document, stopped and reconnecting, no library
  requested before the view opens, axe in both themes, a phone, French and Arabic, and a viewer.
  `tests/unit/conversation.test.ts` also holds the projection of one run (`runChunks`: a message for each text, call and save point in the order
  of the record, a call with its answer, every sequence number said once, the draft as a message of its own, an answer whose call the window let go
  not shown alone) and the pause of a goal told as an interrupt the library cannot resolve and withdrawn when the goal goes on.
  `tests/browser/kit.test.ts`: no chunk with the library requested by the frame, Home, Work or the Inbox and requested by the first run shown, a
  run readable as plain lines with its chunk blocked, the run drawn by the library's components in both themes, phone, French and Arabic with axe,
  and the pause of a goal that waits for a person led to its own decision form.
- `tests/e2e/bundle.test.ts`: each process bundled into a folder of its own and started from it, with the files its code
  reads there, the reading thread, and a goal run by the bundled runner. `tests/unit/resources-script.test.ts`: what each
  check of the resource budget counts and refuses.

`pnpm verify` = lint (ESLint, Biome and knip), typecheck, unit, runner (which runs every pack tool's `test.sh`), core and e2e tests,
`scripts/complexity.mjs`, which fails when tables, commands plus queries, glossary terms, step fields, screens or primary
destinations (the entries of `DESTINATIONS`) exceed the budget written in `docs/complexity.json`, or when the largest
import cycle (files of the apps that reach each other through their imports, types apart) holds more files than it, and
`scripts/resources.mjs`, the resource budget below.

### Resource budget

`docs/resources.json` holds the budgets; raising one is a decision made there and said in the commit.

**In `pnpm verify`** (`pnpm resources`, the same on every machine):

- **Web weight.** The web app is built afresh and weighed as it is sent (Brotli, KB): the frame every page downloads, the
  stylesheet, what each page adds and what each language is, and what each part that comes only when a person asks for it adds to its
  page (`web.lazy`: the interaction chunk, the Conversation and the entries of a run with the chat library, 70 KB measured on w11tanstack, budget 73 KB; it was 66 KB with the Conversation alone, by the user's decision of 2026-12-04, each of its files that the task page does not
  already load; no other budget was loosened for it, and the pages that do not open it never request it). Every figure has a budget, and one without is over.
- **Query plans.** The core tests write down each statement the Governor prepares (`BRAIN_STATEMENTS`, `tests/statements.ts`;
  `pnpm test:core` sets it); the check adds those written whole in the sources and those of the reading thread, and
  explains each on a seeded database with the planner's statistics. A statement that reads `tasks`, `attempts`, `events`,
  `attempt_events`, `tool_calls`, `usage`, `approvals` or `artifact_links` through (a `SCAN`, along a whole index too; an
  index with its own `WHERE` holds only what is open and is not counted) fails the check, unless an allowance names it
  with its reason; an allowance nothing uses fails too.
- **Statements.** A claim (taken and refused), a settle and a goal's page (queued and not) run no more statements than
  their budget, and as many with 400 goals of each kind as with 200.
- **The installation.** No database or message broker but SQLite among the dependencies, and no database opened but
  `brain.db`.

**On a machine** (`pnpm bench:resources`, its own job in CI, where each time, memory and processor figure may pass its
budget by half; strict elsewhere). A Brain of the bundled processes with the fixture engine and no Docker, empty and then
with 10,000 goals waiting and 10,000 finished, 30 calls waiting for approval, and 1,000 calls a person approved over 30 days, nine
in ten with a text of 300 KB (what the standing approvals Brain offers and what it learned are read from); `workspace.get` and
`approval.get` are also timed on their first call after a start or a decision, before anything is kept. It writes
`bench/resources-<commit>.json`. With `--jemalloc <library>` every part runs on that library with the image's `MALLOC_CONF` (read from
the Dockerfile) in place of `RUN_ENV`, and the run stops unless each part has it mapped.

| Target | Budget |
|---|---|
| Governor resident memory, idle | 150 MB (Health shows it beside what it holds, to instance admins) |
| Governor, git store, launcher and runner, idle | 350 MB |
| Processor of the four, idle | 1 % of one core |
| Sandboxes started while nothing runs | 0 |
| Query and command p95 with 10,000 goals waiting | 100 ms |
| Settle of one goal after a command, p95 | 20 ms |
| Claim with 1,000 attempts queued, p95 | 30 ms |
| First claim of an agent that routes by results, which reads them | 60 ms |
| Longest pause of the Governor while a plan is claimed, its agents' results read beside it | 35 ms |
| First heading of a page, 10 Mbit/s, 40 ms, processor four times slower | 1.5 s |
| First heading of a page, 1.6 Mbit/s, 150 ms | 2 s |
| The village, on a processor four times slower | 25 % of one core |

### Sizing a deployment

What a host needs is the control plane, plus what its runners may hold (docs/model.md, "Where work runs"), plus
headroom. It does not include the model's inference nor the systems the work reaches.

**Objectives that wait cost no runner.** A goal waiting for a person, a time or an event holds no slot, no sandbox, no
process and no timer (measured at 10,000 waiting and 10,000 finished goals on one SQLite file: Governor 133 MB
resident, the idle control plane under 0.5 % of one core).

The figures marked measured were taken on 2026-12-01 on 14 processors with Node 24.12: those of `pnpm bench:resources`
at commit `e4d5afd3`, those of a runner after a library engine's attempt at `8003f708` (the same code), and the engine
sandboxes' at `f039febc`.

| Part | Memory | Kind |
|---|---|---|
| Governor, idle on an empty Brain | 99 to 100 MB | measured: `pnpm bench:resources`, its bundle (99c65c09 with no baseline compiler and one memory pool) |
| Governor, idle with 10,000 goals waiting | 121 MB | measured the same way |
| Git store, idle | 59 MB | measured the same way |
| Launcher, idle | 65 to 66 MB | measured the same way, with no Docker |
| Runner, idle, that has run no attempt of a library engine | 84 to 87 MB | measured the same way, on the fixture engine and on Pi and Claude: it looks whether their libraries are there and loads neither |
| Runner that ran a library engine without an engine sandbox | Claude 93 to 95 MB, Pi 125 to 138 MB, both 149 to 150 MB | measured after a first attempt of each against a model that cannot be reached: the library stays in the runner's process until it restarts |
| Control plane (the four), idle, no library loaded | 292 to 319 MB; 237 MB with no launcher | measured: `pnpm bench:resources` |
| Control plane, idle, after unsandboxed attempts | beside a launcher: Claude 346 MB, Pi about 376 MB, both 402 MB. With no launcher: 280, 325 and 336 MB | measured as the runner row. Beside a launcher that offers no sandbox, a runner that ran Pi is over the 350 MB target until it restarts. A sandboxed engine is loaded in its sandbox, never in the runner |
| Engine sandbox, Pi session of shell commands | 178 to 276 MB at its peak | measured: cgroup peak, scripted model, in 512 MB and 4 GB, three runs of each |
| Engine sandbox, Claude session of shell commands | 270 to 317 MB at its peak | measured the same way |
| Sandbox reservation, `light` | 512 MB, 0.5 CPU | configured (`contracts/src/resources.ts`) |
| Sandbox reservation, `standard`; every tool sandbox | 1 GB, 1 CPU | configured |
| Sandbox reservation, `build` | 4 GB, 2 CPUs | configured: `BRAIN_RUNNER_SANDBOX_*` |

**What a real instance reads.** The target is the Governor's resident size (what Health shows), which is its private memory
plus the files it maps: about 65 MB of the 150 is the shared Node binary and its libraries, which no change of Brain's moves,
so the budget for what Brain itself holds is about 85 MB. `scripts/bench/resident.ts` makes an instance like the demo's (ten
workspaces from packs, 260 goals with attempts, calls, usage and events, a Play due every ten minutes in each workspace, 10,300
audit events, files and artifacts), starts the Governor and a runner on the fixture engine from the bundles as `pnpm brain start`
does, opens the web app's files and then goes from screen to screen (Home, Work, a goal, Files, Health, Insights, Packs, a
verification of the log) one screen every two seconds for as long as it is asked, reading `/proc` every minute. It also makes the
same instance with each goal made on the snapshot of its moment (260 of them: work that went on while files changed, as on a
Brain used for weeks), which is the case that holds most. Measured on 2026-12-02 (Node 24.12, 14 processors):

| Data | Before | After |
|---|---|---|
| Like the demo (goals on a few snapshots, 10.3 k audit events), reading for 4 to 8 minutes | 177 to 182 MB (anonymous 112 to 117), the demo's own 177 | 143 to 147 MB (anonymous 77 to 80), 130 MB at start, 137 MB at rest after |
| Each goal on a snapshot of its own (10.3 k events), reading for 4 minutes | 228 MB (anonymous 162); 205 MB once the reading thread ended | 154 to 163 MB; 148 MB once the thread ended |
| The same, reading for 30 minutes (10.3 k events) | creeping from 154 to 178 MB (anonymous 111) in 25 minutes | start 134, 10 minutes 170, 20 minutes 177, 30 minutes 160 MB: samples between 154 and 177 MB while the reading thread lives, 149 MB at rest after it |
| Each goal on a snapshot of its own, 20 k events, 22 minutes (a second measurement, another reader of the same change) | 143 MB at start, 208 to 225 MB under reads, 206 MB at rest | start 132, 155 MB at 2 minutes, 165 to 173 MB from 5 minutes on (anonymous 99 to 107), 155 MB at rest |

The honest reading: the change saves about 45 MB with the heaviest data, but with goals each on a snapshot of their own and
20 k events the Governor stays 15 to 25 MB over the 150 MB budget while it is read, and 5 MB over at rest. The budget holds
for data like the demo's first row (a few snapshots), and Health may still say "above budget" on an instance with weeks of
work on distinct snapshots. The demo host has not been measured after the deploy.

What held the memory, in the order it was found and with what each fix saved: the manifests kept (512 of them whatever
their size: 271 parsed copies of the tools' descriptions in three languages were 41 MB of strings in the heap, now 24 of them,
about 4 MB), the reading thread (13 MB when it starts, 25 to 30 MB after it verified the whole log, and kept alive for ever by
a scraper that asks for the outcome measures once a minute, then ended after 15 idle seconds (4 since the next pass below), with 2 MB of cache for each of its
connections), the C library's pools (10 to 15 MB and a creep over time, now fixed by the three `MALLOC_` settings), the
source of the bundle held at two bytes a character (3 MB) and the web app's compressed files kept for every encoding (a few MB, now
read from disk). Brotli's window, the answers' compression, the statement cache (309 statements are in use in these runs), the
size of the page cache beyond 4 MB, and a collection of garbage while idle were each tried and moved the figure by less than
the run-to-run difference of about 8 MB, and were left as they were.

**A second pass (2026-12-05).** The demo read 161 MB after wave 10 and 170 MB a day later. `scripts/bench/resident.ts --use`
now also asks questions about goals with documents of 300 KB attached (120 in an hour, 36 MB), reads the questions of a goal and an
attempt's events from the end and earlier (the 60-minute comparison below reached the goals' own runs only, so no event page was read
in it; a 20-minute run that reads them is given after). Without `--use` the code at `2153c8e9` and the code before this pass read the same over 60
minutes (median 153 and 151 MB resident, no growth), so no step of the newer code shows without its features in use. With them a
first comparison read 162 MB before that pass and 151 after, but its 60-minute runs read no event page, so the runs below, which do,
replace it. A fresh Governor started on the final data of a run read less than the end of that run. Running attempts that write drafts
were not measured (the fixture engine writes none).

A third reading (the same day) closed what that comparison left open. A change of a folder now reads no document it only stores,
whatever way it came (not only `attached/`: a file uploaded by hand was read whole by every change); the scorecards keep a few words
of each snapshot a goal of the last 30 days began on, where they parsed its manifest again at every working out, and read only the
packs they name, where they read every shipped pack once for each; `packs.list` reads only `packs/` of the platform folder and
compares a pack without copying it. Listing the packs raised the resident size by 30 to 60 MB for a moment on the harness's data and
now raises it by about 15 MB (114 to 129, 117 to 132), which is the reading thread. Reading the platform folder is measured in the fourth reading. Before the last of these changes (the packs read once), 60 minutes each, three side by
side, the transcripts read this time (about 1,600 reads from the end and as many earlier pages in each run, none refused):

| | Before the second pass (`483b4ad9`) | Now | Now, questions stop at minute 20 |
|---|---|---|---|
| Resident under reads, median (anonymous) | 158 MB (93) | 156 MB (93) | 150 MB (87) |
| Mean of minutes 1 to 20, 21 to 40, 41 to 60 | 155, 161, 162 MB | 152, 158, 160 MB | 150, 153, 154 MB |
| Highest sample | 176 MB | 180 MB | 174 MB |
| At rest after | 144 MB (81) | 151 MB (88) | 147 MB (84) |

The rise over a run follows the uploading, not the size of the data: with the questions stopped it all but ends (a mean of 153 then
154 MB), and a fresh Governor on the data a full run left, reading only, read a median of 149 MB (anonymous 86) for 20 minutes with no
trend and 144 MB at rest, where that run had ended near 160. So part of what the uploads took stays in the process. The JavaScript heap
does not grow (39 to 42 MB used at minute 10 and at minute 56), so what stays is outside it. The two 60-minute columns differ by less
than one run differs from another. A run of the code as it is now (30 minutes, alone on the machine, on a smaller instance of 12,000
audit events, so not comparable with the table) read a median of 150 MB (anonymous 86), a highest of 159 and 143 to 146 at rest.
Before the fourth reading below, **with documents in use the Governor was at or over the 150 MB budget while it was read** (median 150
to 156 MB, samples up to 180) and about at it at rest; anonymous memory was 86 to 93 MB against an aim of about 80. The harness lists the packs about
every 20 seconds, far more often than a person opens that page. A smaller young generation for the reading thread and a 512 KB page
cache for its connections were tried and changed nothing.

**A fourth reading (2026-12-06): where the memory that stays is, and what moved it.** The harness now has what the earlier ones lacked: a
platform workspace (the eleventh, holding the 235 files of every shipped pack, so listing the packs reads it), and, every 100 seconds, a goal
that is written word by word for a minute and a half, whose draft the page reads (34 of them in an hour, up to 999 characters, 1,460 reads of
a draft). The rest is as before (120 questions with documents in an hour, about 1,500 transcripts read from the end and as many earlier
pages, none refused; 11 workspaces, 260 goals, 12,000 audit events). The C library's own counters, read through a probe loaded beside the
Governor, show where the memory that stays is: **uploads leave nothing of their own** (40 documents of 150 KB three times over, then the
same without documents: anonymous memory 68 to 69 MB against 66 to 67, the difference of one run from another), but the C library's
pools hold 20 to 40 MB of freed blocks between the live ones (the figure under load: 39 MB with two pools, 28 with two pools and no baseline
compiler, 20 with one pool), which it gives back only when asked to (`malloc_trim`): asked at rest, the resident size fell from 172 to
136 MB, 148 to 124 and 145 to 124. That call cannot be made from JavaScript, and a native piece for it (or another allocator) was not taken for
the sake of 20 MB. What can be done from outside is to leave fewer freed blocks and less code: V8's baseline compiler (`--no-sparkplug`)
kept 6 to 10 MB of compiled code and, with it off, the same reads take as long (six pairs of 20 rounds, round time and processor time the same within
a run's difference) and one pool of the C library instead of two (`MALLOC_ARENA_MAX=1`; the reading thread reuses the blocks the main thread
freed). Both are in `scripts/bundle.mjs`, the image and the demo's units (a test holds them to it). Four of the tried settings
moved nothing beyond the 4 to 8 MB of a run's difference: a block size for the pools of 32 KB, `glibc.malloc.mxfast=0`, `tcache_count=0`,
and `--no-maglev` or `--no-turbofan` on top of the compiler's removal.

| 60 minutes, same data and reads | `99c65c09` (two pools, baseline compiler) | no baseline compiler | the same, again | no baseline compiler, one pool (now) |
|---|---|---|---|---|
| Resident under reads, median (anonymous) | 169 MB (105) | 151 MB (88) | 150 MB (88) | **147 MB (84)** |
| Mean of the thirds | 167, 171, 173 MB | 149, 154, 153 MB | 150, 153, 154 MB | 147, 148, 148 MB |
| Highest sample | 187 MB | 171 MB | 169 MB | 160 MB |
| At rest after (anonymous) | 172 MB when asked, 136 after `malloc_trim` | 148, 124 after | 150 (87) | 142 (80) |

(The first column is the code of the third reading with documents, drafts and the platform folder in use: its 156 MB of before had no drafts and
no platform workspace. A forty-minute run of the last two settings read a median of 147 MB, highest 162.) **On the harness the Governor is
at the 150 MB budget with documents in use, not clearly under it**: a first hour read a median of 147 MB (highest 160, 142 at rest); a second
reading of 32 minutes on a smaller seed (11 workspaces, 260 goals, 9,800 events, two minutes of rest) read a median of 148, a highest of 162, means of
the thirds of 145, 152 and 152 MB, and 11 of its 32 samples at 155 MB or more. The resident size alternates between about 143 MB (8 threads) and
156 MB (9 threads) from minute to minute: the reading thread, which ends after 4 idle seconds, is started again by a page's polling (5 s) and by
the harness's reads, so a median taken over that swing is not "flat". **The claim is a median under 150 and a peak up to about 160 MB**; the means
of the thirds are at the budget. Before this change the same harness read a median of 176 and a highest of 206, so the gain is about 28 MB. The anonymous memory is
84 MB against an aim of about 80. The mean and the 90th percentile belong in every future reading, not the median alone. Listing the
packs, with the platform workspace's 235 files: the first listing after a start takes 0.6 s and peaks 37 to 40 MB above the resident size
(the one that follows 0.2 s and 1 MB), so a person opening the Packs page at the worst moment reads 160 to 165 MB for a second. The demo host itself
was not measured: it has more data (about 15,600 events) and a schedule; read the Health line after the deploy. **The slow rise of about 9 MB a day
seen on the demo was not found**: no cache or map that grows with time was identified (the bounds in this change are the snapshot origins of a
scorecard, evicted oldest first, and the reading thread's idle end), and nothing was run for hours; the heap and the C library's counters read on the
demo at the deploy and a day later are what would settle it. About uploads: they leave nothing of their own (fourth reading); the third reading's
"part of what the uploads took stays" is the free blocks of the C library's pools, which the uploading fills, not a growth that follows them.

**A fifth reading (2026-12-18): three hours of the demo's day, and jemalloc.** The demo read 143 MB after a deploy and 150 MB eight days later;
its scraper keeps two days, whose highest at 12-hour steps were 148, 142 and 148 MB, so it swings more than it climbs. `scripts/bench/resident.ts
--day` is that day: three pages kept open that read again when the stream says something changed (Home, a goal, Live), `/metrics` read every
30 seconds, a person going from screen to screen for ten minutes of every thirty, a goal that searches the history every three minutes, each
workspace's Play due every half hour (which searches it too), and a pack released and rolled out every twenty minutes; the C library's
counters are the Governor's own (the probe writes its process id: an earlier harness mixed another process's lines into them). Seven runs of
three hours on copies of one seed (11 workspaces, 260 goals, 20,000 events), side by side on one machine (14 processors, Node 24.12), so
their figures compare with each other better than with the budget:

| Three hours of the demo's day | Resident median | 90th | Highest | Means of the thirds | Anonymous median | At rest after | Processor |
|---|---|---|---|---|---|---|---|
| Before (`1a6e5c4e`) | 146 MB | 158 | 169 | 152, 146, 144 | 85 MB | 139 to 142, up to 151 every minute | 5.6 % |
| Outcome measures of `/metrics` every 15 minutes | 142 MB | 153 | 160 | 146, 142, 142 | 82 MB | 140 to 141, flat | 4.5 % |
| The same, the C library's pages given back every minute (`malloc_trim`) | 125 MB | 143 | 163 | 130, 127, 126 | 64 MB | 121 to 125 | 5.0 % |
| The same on jemalloc as it comes | 134 MB | 151 | 164 | 138, 136, 135 | 74 MB | 129 to 135 | 4.9 % |
| **On jemalloc, one arena, freed pages back after a second (the image's setting, measured with the host's Ubuntu jemalloc 5.3.0-4)** | **127 MB** | **144** | **163** | 133, 128, 128 | **66 MB** | **122 to 128** | 4.9 % |
| jemalloc with freed pages back at once | 128 MB | 140 | 150 | 130, 128, 131 | 65 MB | 125 to 128 | 6.6 % |
| jemalloc without its thread caches | 130 MB | 144 | 161 | 134, 133, 133 | 68 MB | 127 to 128 | 6.9 % |

(Processor: the Governor's share of one core over the same 140 minutes. The last two started 35 minutes after the others.) At minute 78 to 80
of the first five runs (minute 40 of the last two: the same moment on the host) the system took back about 9 MB of the Node binary's pages
(file-backed resident 66 MB, then 57), which lowered every run alike from then on, and the column at rest was read after it; with those
pages resident all along (the anonymous median plus 66 MB) the medians are 151, 148, 130, 140, 132, 131 and 134 MB. None of them grows
over three hours: every slope is between -4 and +0.1 MB an hour. What swings is the reading thread: it started about three times a minute while
the person read (Health, Insights and Packs each start it, and it ends 4 seconds after its last job) and a few times in the twenty minutes
between, and before this change a scraper's outcome measures started it every minute for ever, at rest too (141 to 150 MB with a tenth thread,
every minute). They are now worked out at most every fifteen minutes, and at rest the Governor stays at 140 to 141 MB with nine threads; under
load the medians of the first two rows differ by less than one run differs from another. The JavaScript heap is 29 to 42 MB used and does not grow (a snapshot:
36 MB, of which 13 MB of strings, 3 MB of them the bundle's own source); what each start and end of the thread leaves is in the C library's
pool, which held 40 to 46 MB of which a median of 22 to 23 MB were free blocks it never gave back, the same in every run on it. Giving them back is the
remaining gap, and two ways were compared. `malloc_trim` cannot be called from JavaScript: the one package that does it with prebuilt
binaries (`@photostructure/memory`) was two days old with one maintainer, and taking it means a native module kept out of the bundle,
copied into the image beside the database driver and called after each end of the thread, for at most the 2 MB it holds over jemalloc here.
jemalloc is Debian's `libjemalloc2` (5.3.0) from the base image's own archive, about 1.1 MB more in the image and no code of Brain's: the
image installs it, links it to `/usr/local/lib/libjemalloc.so.2` and loads it with `LD_PRELOAD`, with `MALLOC_CONF=narenas:1,
background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:0` (one arena, as one pool of the C library before; a thread of its own that
gives back freed pages a second after they are freed, so an idle Governor gives them back too). The C library's `MALLOC_` settings, which
do nothing beside it, left the image; `pnpm brain start` and the demo's host services keep them, since jemalloc is not on every machine.
It takes about 0.4 % of a core more than the C library; giving pages back at once or without thread caches costs 35 to 40 % more processor
for no gain beyond a run's difference. **On the harness the Governor's median under the demo's day is 127 MB with jemalloc as measured and about 132 MB with the Node binary's
pages resident throughout (2 MB above the 130 MB the work aimed at, 18 MB under the 150 MB budget), and its highest 163 MB for a moment,
13 MB over the budget**; the means of its thirds are 128 to 133. These were measured with the host's jemalloc (Ubuntu 5.3.0-4, glibc 2.43);
the image has Debian bookworm's 5.3.0-1 on glibc 2.36, the same upstream version, and was only built and started (92 MB on empty data):
it was not run under the three hours, nor on arm64. `pnpm bench:resources --jemalloc` with the host's library passed every budget
on 2026-12-19 (52581fcd, 14 processors, load under 5): Governor idle 107 MB empty and 116 MB with goals waiting (121 on the C
library), control plane 339 MB; its settle and claims are timed in the bench's own process, which is on the C library. The image's build fails unless a Node started as the Governor has jemalloc mapped and
takes its settings without a complaint. A longer idle of the reading thread (it ends 4 seconds after its last job) was not tried as the
JavaScript way to the same end. The demo was not measured after it:
`brain_process_heap_bytes{kind}` on `/metrics` now tells a growth of the heap from the allocator's over the days its scraper keeps.

Drafts of running attempts are bounded and now also observed: at most 512 of 8,192 characters, 4 MB of Latin text and 8 MB of Arabic at the very
worst, about 16 KB for each attempt that is writing: the runs above had them writing (two runner slots) all hour, and the resident size does not follow them.

Three things the second pass found held it: every change of a folder read all the attached documents into memory, every request was
parsed into a string built a character at a time (a call of five 1 MB documents peaked at 312 MB, now about 105), and the reading
thread, ended after 15 idle seconds, lived through a page's polling; it now ends after 4.
The V8 flags `--no-opt` and `--max-lazy` gave no measurable gain on `pnpm bench:resources`, which reads an idle Governor (the
baseline compiler's code is only there once code has run, so only a Governor that is read shows it); `--lite-mode`
would give about 35 MB and makes a mix of reads about 1.8 times slower, so it was not taken.

A project's build or test takes what the project takes, whatever the engine: the measured figures are what an engine
itself needs, and why `light` is enough for an agent that runs no command.

With the control plane at 0.4 GB, memory held and CPU reserved by the attempts that run at once:

| Attempts at once | all `light` | all `standard` | all `build` |
|---|---|---|---|
| 1 | 0.9 GB, 0.5 CPU | 1.4 GB, 1 CPU | 4.4 GB, 2 CPUs |
| 2 | 1.4 GB, 1 CPU | 2.4 GB, 2 CPUs | 8.4 GB, 4 CPUs |
| 4 | 2.4 GB, 2 CPUs | 4.4 GB, 4 CPUs | 16.4 GB, 8 CPUs |
| 8 | 4.4 GB, 4 CPUs | 8.4 GB, 8 CPUs | 32.4 GB, 16 CPUs |
| 16 | 8.4 GB, 8 CPUs | 16.4 GB, 16 CPUs | 64.4 GB, 32 CPUs |

Headroom to add: the operating system, Docker and the egress proxy, the file cache, the tool sandboxes that run while
an agent calls a script tool (1 GB each, for the call only, and not reserved), and the disk of stored files, repository
mirrors and the tasks that are suspended. Set a runner's `BRAIN_RUNNER_MEMORY_MB` and `BRAIN_RUNNER_CPU_MILLICORES` to
what is left: work then waits for room instead of competing for it.

## 12. MCP server (`apps/mcp`)

A stdio MCP server that runs on a person's own machine and lets their Claude plan work in a live Brain and optimise it. It has no
command or query of its own and reads no Brain file: it signs in with `POST /api/auth/sign-in/email` (the person's account, so every
role check, audit entry and idempotency rule of section 4 applies as to any client), keeps the session cookie, signs in again on a
401, and sends `POST /v1/query` and `/v1/command`. Each tool takes the contract's own input schema (`packages/contracts`, the only
shared code) and is checked with it before a request is made (`brain_workspace_create` offers it without `model` and `project`). Tools are `brain_*`: reads (overview, queue, insights, workspaces,
files, tasks, task events, packs, audit, schedules), work (task create, steer, stop, retry, check, answer, checkpoint) and
configuration (file write and delete, pack release, workspace create and archive). Approving a call, deciding a memory proposal and
users and secrets are left out on purpose: a human gate stays human. `BRAIN_MCP_READONLY=1` serves no tool that writes.
With VictoriaMetrics configured (`VM_URL`, `VM_USER`, `VM_PASS`, or the file `BRAIN_MCP_METRICS_ENV_FILE` names), three more
read-only tools, `brain_metrics_names`, `brain_metrics_query` and `brain_metrics_range`, ask it for Brain's series, also in
read-only mode. Answers are
compacted for a model (long text and lists cut, with a note saying so). Configuration is by environment (`BRAIN_URL`,
`BRAIN_EMAIL`, `BRAIN_PASSWORD`, or `BRAIN_MCP_ENV_FILE`, which may name the account `BRAIN_LIVE_ADMIN_EMAIL` and
`BRAIN_LIVE_ADMIN_PASSWORD`); credentials are never printed. See `apps/mcp/README.md`.

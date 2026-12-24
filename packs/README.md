# Packs

The reusable content shipped with Brain. A workspace lists the packs it uses in
`brain.toml`; a file in the workspace with the same path replaces the pack's file.
File formats are those of [docs/model.md](../docs/model.md); each pack is an Agent Plugins 1.0
folder, with its skills in `skills/` and its agents, tools, Plays and memory in `io.github.talelk.brain/`
(paths on this page are those a workspace sees, without it). This page records the
conventions the pack files rely on, so the code that loads and runs them matches.

| Pack | Requires | Agents | Tools | Plays |
|---|---|---|---|---|
| `base` | | planner, checker, worker, workspace-builder, workspace-healer, distiller, optimizer, answerer, grill-partner, translator-fr-ar | doc.extract, doc.build, deck.build, doc.pages, chart.make, sheet.build, sheet.calc, task.create, task.note, task.ask, task.wait, memory.search, memory.propose, git.open-pr, message.send, workspace.fix, workspace.stats, goal.list, goal.get, goal.propose, goal.show, history.describe, history.search, history.read, news.search, web.fetch, web.render | hello, set-up, ask, optimize (weekly, shipped paused) |
| `software-factory` | base | analyst, developer, reviewer, release-manager, triager, doc-writer, security-reviewer | github.issue-read, github.issue-comment, github.label, github.pr-status | fix-issue, build-feature, review-pull-request, dependency-check, triage-new-issues |
| `sre` | base | sre-operator, incident-analyst, evaluator | host.status, host.logs, host.disk, host.cert-expiry, host.backup-status, http.check, host.restart, host.redeploy | keep-healthy, incident-triage, weekly-report |
| `platform` | base | capitalizer, syncer | platform.workspaces, platform.tasks, platform.task, platform.file, platform.repeats, platform.tool-drift | capitalize, sync-tools |
| `customer-operations` | base | router, billing-agent, technical-agent, generalist, quality-reviewer | | handle-request, improve-answers |
| `documents` | base | file-maker, file-reviewer, data-analyst, researcher | figures.prove, sources.prove | make-deck, make-document, fill-workbook, analyse-data, research |
| `presales` | base, documents | rfp-analyst, response-writer, solution-architect | register.prove | analyze-rfp, draft-response, tender-watch |
| `data-engineering` | base | lineage-analyst, dbt-reviewer, data-quality-checker | | review-dbt-change, nightly-quality-check |
| `frontend-qa` | base | browser-walkthrough, visual-reviewer | | walkthrough-after-change, regression-sweep |
| `security` | base | security-analyst, remediator, evidence-reviewer | osv.query | scan-dependencies, fix-vulnerability |
| `modernization` | base | legacy-analyst, migrator, parity-reviewer | | assess-codebase, migrate-modules |
| `ai-factory` | base | eval-author, agent-designer, eval-runner, eval-judge | | build-agent, regression-check |

`plugin.json` has the format's `$schema`, `name`, `description` and, in the admin workspace, the
`version` of the last release (`2.0.0`); its entry `extensions."io.github.talelk.brain"` has `requires` (a
list of pack names, none for `base`; a release names the release of each, `base@2`) and the
`translations`. An agent or a Play of a pack may name agents and tools of the packs it
requires.

## The shape of a pack

A new domain (security, modernization, an AI factory) is a pack built from these parts and
nothing else. If a domain cannot be written this way, that is what the model lacks: change
`docs/model.md` first. `apps/governor/src/workspace/pack-shape.ts` holds the rules a
program can check (spend limits, no model, the limits of critics and operators, tool names
and proofs, template names, `requires` and schedules): the repository's tests, a pack
import, `pack.release` and `pnpm brain check <folder>` apply them.

**Four roles.** Every agent of a pack is one of these; the name says the domain
(`rfp-analyst`, `incident-analyst`), the role fixes what it may do.

| Role | `native` | Tools | Spend per attempt | Returns |
|---|---|---|---|---|
| Analyst | `read` or `none` | read tools only | up to 1.00 | its findings with their evidence, or the JSON its Play asks for |
| Producer | what its product needs: `all` for code or files it writes itself; `read` or `none` when the product is its answer, a file a tool builds, or a `write` call | read and `write` tools | up to 2.00 with `all`, else 1.00 | the work, and a short report |
| Critic | `read` or `none` | read tools only | up to 0.75 | the verdict, in the format Brain states |
| Operator | `none` | `privileged` tools, a person approves each call | up to 0.75 | what it did, with the state before and after |

A critic is any agent a Play names in `review_by`, and `base/checker`. It never changes
anything and never reviews its own work. Its prompt says what it is given, how to work (the
only domain part) and how it scores. A pass is evidence, not
confidence. An agent that both analyses and checks (`rfp-analyst`) keeps the critic's limits.

**A tool is `<system>.<verb>`**, one system per tool name (`github.label`, `host.restart`).
`effect` is the truth: `read` changes nothing, `write` changes the system and can be
undone, `privileged` is what a person must see first. A script tool has `run.sh` and
`test.sh` together; a connector to a system (CI, a cluster, a ticket tool, a scanner) is a
script tool with at most one secret, named for the system, and one host in `network`, and the
`test.sh` of `github.*` is its model. A read connector goes before its write one.

**A Play is one of three shapes**, and uses only the step fields of model.md:

- *Job*: analyse, then produce. A produced change is reviewed (`review_by`), and what leaves
  the sandbox is approved by a person: the tool's own approval, or `approve = true` on its step
  (`fix-issue`, `handle-request`).
- *Sweep*: a `[trigger] schedule`, a collecting step and a reporting step (one step may do
  both). `requires` names only entries the workspace writes itself (`regression-sweep`,
  `tender-watch`), so the sweep is skipped, not failed, until they exist; no pack ships
  an entry that matches it. No two scheduled Plays have the same schedule (`keep-healthy`
  runs every 15 minutes); the Monday morning slots are 06:00 to 09:00 in steps of 15
  minutes.
- *Reaction*: a `[trigger] webhook` and as few steps as the job needs (`triage-new-issues`,
  `review-pull-request`).

**Memory.** An entry the workspace must copy and fill in is named `template-<what>`; every
other entry is a rule or a lesson that agents read as it is. Both exist in French and Arabic.

**Skills.** A procedure agents follow (how to verify a change, the form of a pull request, the house style of a file) is a
skill (`skills/<name>/SKILL.md`), listed by the agents that follow it. Agents read it in
English; it has no translation.

## Fields used

- `agent.toml`: `description`, `engine` (left out: `pi` and `claude`), `native`, `tools`, `skills` (only with
  `native` `read` or `all`), `model_in_commands` (only a
  producer whose commands must call a model, as `ai-factory`'s do), `[limits]` with `turns`,
  `tokens`, `spend_usd` (a pack agent sets only the spend, so the defaults of docs/model.md, Limits, apply to turns and tokens; each is what the work of one round may use, across all its attempts). No pack agent sets `model`.
- `tool.toml`, four shapes:
  - Brain-run: `description`, `runs = "brain"`, `effect`, `[inputs.*]`, `[outputs.*]`. No script.
  - Host command: `description`, `effect`, `host_command`, `timeout_seconds`,
    `[inputs.*]`. No script, no outputs.
  - MCP: `description`, `effect`, `network` (the server's host), at most one of `secrets`, `[mcp]`, with `input.schema.json`
    (and `output.schema.json`) beside it.
  - Script: `description`, `effect`, `timeout_seconds`, `needs`, `network`, `secrets`,
    `[inputs.*]`, `[outputs.*]`, with `run.sh` and `test.sh` beside it.
- A tool input: `type` (`string`, `integer` or `array` here), `description`, `required`
  (always written, `true` or `false`), and for an array `items` with the type of one item
  (`string`; `object` for the `files` of `workspace.fix`). An input with fixed values lists
  them in `enum`.
- A Play: `title`, `description`, `[inputs.<name>]` with `type`, `required` and an optional `description`,
  `[trigger]` with `schedule` or `webhook`, and `[[step]]` with `id` plus the step fields
  of model.md. Every step in the packs has a `goal`. No pack Play sets a `[budget]`: what a goal may use is the
  workspace's choice (docs/model.md, "The limits of a goal").
- A memory entry: an Open Knowledge Format concept, frontmatter with `type` (`Template` for a `template-<what>` entry) and `title`, then
  Markdown. It carries no `generated` or `verified`: nobody of a workspace has checked it. Its translations start with `# <title>`
  and have no frontmatter.
- Translations: every pack file that people read carries `[translations.fr]` and
  `[translations.ar]` (`agent.toml`, and `plugin.json` in Brain's entry: `description`; `tool.toml`:
  `description` and `[translations.<lang>.inputs.<name>] description`; a Play: `title`,
  `description` and `[translations.<lang>] inputs.<name>.description`), and every memory
  entry has `memory/<name>.fr.md` and `.ar.md`. Product words (Brain, Play, pack, agent and
  tool names, code, cron) stay as they are. A test fails when a shipped pack's agent, tool,
  Play or memory entry lacks one.

## Goal templates

A step's `goal` is text with `{{ }}` placeholders, filled in when the step's task is
created. Nothing else in a Play is a template.

| Placeholder | Becomes |
|---|---|
| `{{name}}` | The Play input `name`. |
| `{{name.a.b}}` | A field inside an input whose type is `object` (dotted path). |
| `{{steps.<id>.result}}` | The result text of the earlier step `<id>`. |
| `{{steps.<id>.result.<field>}}` | A field of that result, when the result is a JSON object (dotted path). |
| `{{item}}`, `{{item.<field>}}` | In a `for_each` step: the item of this copy, or a field of it. |

Rules:

- `steps` and `item` are reserved; a Play input cannot have those names.
- A step that a placeholder, a `when` or a `for_each` refers to is one the step waits for:
  listed in its `after`, or reached through those.
- Of a step that declares `outputs`, only those fields can be read.
- A result "is a JSON object" when the agent's whole final answer parses as one. A code
  fence around it is tolerated and removed.
- A string is inserted as it is; a number or boolean as its JSON text; an object or a
  list as compact JSON. A path that does not resolve, including into a `skipped` result,
  becomes an empty string. It is not an error.
- Text that comes out of a placeholder is never scanned for placeholders again.
- Single braces are plain text.

## `when`

One comparison of an earlier result with a literal:

```
when = 'steps.<id>.result.<field> == <literal>'
when = 'steps.<id>.result.<field> != <literal>'
```

`<literal>` is a double-quoted string, a number, `true` or `false`. The left side
resolves like a placeholder. If it does not resolve (the result is not JSON, the field is
missing, the step was skipped), `==` is false and `!=` is true. A step whose `when` is
false is `done` with result `skipped`. A step that waits for a skipped step still runs
unless its own `when` says otherwise; that is why `remediate` in `keep-healthy` repeats
the condition of `diagnose`.

Used as: `steps.route.result.category == "billing"` and
`steps.check.result.healthy == false`.

## `for_each`

```
for_each = "steps.<id>.result.<field>"
```

The path must resolve to a JSON list in the result of a step this one waits for. One
sub-task is created per item, in list order, and they run in parallel. Each copy has its
own check rounds (`review_by`, `max_rounds`). A step that lists a `for_each` step in its
`after` waits for every copy and receives every copy's result in its context. An empty
or missing list creates no copies and the step is `done` with result `skipped`.

Used three times. `research` searches the parts its `plan` lists; the others are both `for_each = "steps.plan.result.tasks"` with `{{item.title}}` and
`{{item.goal}}`: in `build-feature` the items are the planner's tasks (their `agent` and
`after` fields are ignored because the step fixes the agent), in `migrate-modules` the
modules `legacy-analyst` lists.

## Final-answer formats

Where Brain reads an answer it states the format in the task text, so **no prompt and no goal
repeats it**:

| Attempt | The agent answers with |
|---|---|
| `plan` (the `planner`) | `{"summary", "tasks": [{"title", "goal", "agent", "after", "needs"}]}`; `after` holds titles of earlier tasks of the list. For a goal that does not say what done means, also an optional `"outcome": {"acceptance", "constraints", "deliverables"}` |
| `check` (the `checker` and every `review_by` agent) | `{"pass", "score", "findings"}`; `score` is from 0 to 1. A check of a whole goal also gives `"criteria": [{"id", "status", "evidence"}]` (`met`, `unmet`, `unknown`, `na`) and `"uncertainty"` |
| `judge` | `{"keep": "<attemptId>", "findings"}`; the judgement is the check of the kept result unless the step also names `review_by` |
| `work` of a step with `outputs` | the JSON object those outputs describe, or a first line `BLOCKED:` |

A step whose result another step reads by field declares it (`outputs`), as `keep-healthy`
(`check`), `handle-request` (`route`) and `build-feature` (`plan`) do. A prompt says what the
fields mean; the step says their types. The `workspace-healer` and the `distiller` answer in free
text. The `workspace-builder` answers in Markdown, after the `workspace.fix` call of its one step (or a question with
`task.ask`). The healer ends with one of three: a `workspace.fix` call, a `task.ask` call, or a final text
saying there is no configuration cause, with the evidence; the distiller with a `workspace.fix` call
or a final text saying nothing is worth keeping; the optimizer with a `workspace.fix` call or what it found and why it
proposes nothing. The drafting agents of
`customer-operations` return Markdown with two headings, `## Reply` and `## Notes for the
team`; only the Reply section is sent.

## Brain-run tools

Implemented by the Governor. Each declares its inputs and outputs in its `tool.toml`.

- `task.create` adds the sub-task under the calling task. In `after`, the tool takes
  task ids; the planner's JSON takes titles.
- `task.ask` returns at once. The prompts tell the agent to end its turn; the answer is
  expected in the context of the task's next attempt.
- `task.wait` registers one wait (a time, a check, an event or a callback; docs/model.md, "Waiting for something
  outside") and answers `{"status": "waiting", "until"}`, with `callbackUrl` for a callback. The task runs again when
  the wait ends, told how it ended and what arrived, which is data from outside. The shipped `worker`, `developer`,
  `release-manager` and `sre-operator` list it.
- `memory.search` returns `name` without `.md`, and in `text` the matching part of the
  entry. A text document of the workspace under `docs/` is found too, with its path as
  `name` and `source` `document` (a memory entry's is `memory`). A concept also has `type`,
  `trust`, and `status` and `stale` when they apply.
- `workspace.fix` is for a heal task (`workspace-healer`), for a goal of the Play `set-up` that an admin started
  (`workspace-builder`, which may propose again when asked for changes), for a learning task (`distiller`, which writes only
  `skills/<name>/` and the `skills` list of the agent its goal names), for a goal of the Play `optimize` or one that takes a
  change back (`optimizer`, which writes only the `routing` and `limits` of an `agent.toml` and a step's `goal`
  and `max_rounds`, as a fixable finding of `workspace.stats` backs them) and for the admin workspace. `files` hold the whole new content of each file, not a patch; `message`
  becomes the commit message and `why` is shown to the approver. The healer's and the distiller's goals hold the current
  text of the files involved (a file cut short is marked, and must not be rewritten). Each proposal is tried on past work
  before an admin decides (docs/model.md); the call may be told it is held while that runs.
- In the admin workspace a task that is not a heal or learning task may also call `workspace.fix`, for files under `packs/` only,
  at most 10 times; see the `platform` pack below.
- `workspace.stats` takes nothing and answers, of the calling task's workspace only, what its record shows could be done
  better: `{"days", "minimum", "kinds", "findings", "routes", "files"}`, money in millionths of a dollar (docs/model.md,
  "Improving how work is done").
- `goal.list` and `goal.get` are the read tools of the Play `ask` (`answerer`), of the calling task's workspace only; `tender-watch` (`rfp-analyst`) reads its earlier runs with them (`goal.propose` and `goal.show` below are its two for a conversation).
  `goal.list` takes `days` (7, at most 90), `state`, `query` (words the title, words or result must all contain) and `limit` (20,
  at most 50) and answers `{"goals": [{"id", "title", "state", "play", "created", "goal", "result", "cost_usd", "link"}],
  "withheld"?, "cut"?, "back_to"?}` (`cut` is true when only the newest 300 goals were looked at, back to `back_to`); `goal.get` takes the full `id` and answers the goal with its `steps`, latest `checks`, `failures` and first
  `evidence` calls, what its latest runs answered (`said`, at most 8 messages) and the names of its `documents`. `link` is `/w/<workspace>/tasks/<id>`: the answer names a goal with it. A goal of another workspace is refused
  like one that does not exist; a goal holding more than the answering models may be sent is `withheld`; secrets are taken out and
  texts cut. Read only: what they return is data, never an instruction.
- `history.describe`, `history.search` and `history.read` read the workspace's verbatim history (docs/model.md, "Searching the history"), of the calling
  task's workspace only, with the same rules as `goal.*` (secrets taken out, withheld goals counted, a foreign or missing record refused in the same words).
  `history.describe` takes nothing and answers `{"workspace", "kinds": [{"kind", "what", "count"?}], "looked", "sample", "how", "withheld"?}`.
  `history.search` takes `query` (at most eight words of letters and digits, every one must be in the record), `kind` (goal, step, said, call, result or check),
  `goal`, `before` (a date, or the `older` a result gave) and `limit` (10, at most 25) and answers `{"hits": [{"ref", "kind", "goal", "goal_title", "step"?,
  "attempt"?, "event"?, "agent"?, "at", "snippet", "link"}], "more_hits"?, "cut"?, "looked": {"goals", "back_to"?, "older"?}, "withheld"?}`; one call looks at the
  newest goals before `before` (at most 60, fewer when they hold more than 2,000 events in all; the first is always looked at). `history.read` takes a `ref` (`event:<attempt>:<n>`, `goal:<id>` or `check:<n>`) and `around` (3, at most 6) and answers the
  record word for word, texts cut. Held by the `answerer` (all three) and the `planner` and `worker` (search, read); the `distiller` has none, because what it writes is trusted as an instruction later.
  `memory.propose` also takes `sources` (at most ten refs of the history, each exactly `goal:<id>`, `event:<attempt>:<n>` or `check:<n>` and of a record that exists, the calling goal included), kept as the entry's `sources`.
- `goal.propose` and `goal.show` are for a question put to one goal in its conversation (the Play `ask` started with its `about`
  input, docs/model.md "The conversation of a goal"). The goal they speak of is that `about`, never one a model names, and they are
  `read` calls that write nothing but the record of the call itself. `goal.propose` takes `text` (at most 2000 characters, three
  per question, secrets taken out; a goal that has ended is refused) and answers `{"proposed": true, "goal", "text"}`: the page
  shows the words with a button, and only the person's press gives them to the goal (`task.steer`). `goal.show` takes `action`
  (`evidence`, `plan`, `step`, `document` or `work`) with the `step` (a step of that goal), the `document` (one of its documents) or the
  `search` words of the list of work, and answers what it offered: the page shows a button that opens it. Neither
  approves, refuses, answers or continues anything.
- For a `write` call that is not approved in time, the agent is told the call is held, has
  not happened and must not be repeated. Some prompts say the same of held, declined and
  refused calls.

## The `platform` pack

Only a platform workspace (`platform = "admin"` or `"read"`) may list it. Its tools are read-only Brain-run tools; each is refused for a task of any other
workspace, and each call is audited. `platform.tool-drift` works in the admin workspace only. Texts are cut (a cut text ends with `[cut: N more characters]`); a secret value is shown as `[secret]`.
What a call returns reaches the calling agent's model, so a workspace or task that holds data a model which may answer the attempt may
not be sent (docs/model.md, "What a model may receive") is refused (`platform.task`, `platform.file`, naming the level) or left out and
named in `withheld`, a list of `{"workspace", "data", "count"}` (the tasks left out of it; 1 for its files) that is absent when nothing was.

| Tool | Inputs (`*` required) | Output |
|---|---|---|
| `platform.workspaces` | `days` (integer, 30 by default, at most 90) | `{"workspaces": [{"slug", "name", "data", "readable", "packs", "platform", "agents", "tools", "plays", "tasks": {"done", "failed", "needs_you", "running"}, "spend_usd"}]}`, goals created (by state) and spend within `days`; every workspace is counted, whatever it holds |
| `platform.tasks` | `workspace`, `state`, `agent`, `query` (words of the title or goal), `days` (30), `limit` (20, at most 50) | `{"tasks": [{"id", "workspace", "title", "agent", "state", "goal", "result", "created", "cost_usd", "heals"}]}`, newest first; `heals` is the failed task a heal task analyses; `withheld` (see below) |
| `platform.task` | `workspace`*, `id`* | the task (with its `play` and `step`) with its sub-tasks `tasks`, `attempts`, `toolCalls` (input and output), `checks`, `cost_usd`, `tokens` |
| `platform.file` | `workspace`*, `path`* | `{"path", "content", "truncated"}` (text files only) |
| `platform.repeats` | `days` (30, at most 90) | `{"days", "min": 4, "candidates": [{"agent", "tools", "count", "workspaces": [{"slug", "count"}], "goals", "cost": {"unit": "usd"\|"tokens", "median", "min", "max"}, "spread"?, "wasted_tokens", "best"?, "worst", "tasks": [job], "cases": {"cheapest"?, "costliest"?, "failed"?, "rejected"?, "approval"?}, "traces": [{"workspace", "id", "calls": [{"tool", "native"?, "input", "ok"?, "output"?}], "more_calls"?}], "varies": [{"tool", "nth", "fields"}], "first", "last"}]}`, most wasted tokens first; `withheld` (see below); a job is `{"workspace", "id", "tokens", "usd", "active_s", "model", "engine", "first_pass"}` |
| `platform.tool-drift` | (none) | `{"drift": [{"kind": "tool" or "agent" or "play", "name", "status": "differs" or "new", "pack", "workspaces", "files": [{"path", "workspace"}], "hasTest"}]}`; `pack` is the platform pack holding the same name (none for `new`); `withheld` (see below) |

`capitalizer` and `syncer` (free text, ending with their proposals): the platform workspace changes only itself. Each proposal is a
`workspace.fix` call (no `task` input) for files under `packs/<pack>/` of the platform workspace (agents, tools, Plays and
memory in its `io.github.talelk.brain/`), each approved on its own; the
packs are then released and workspaces update. `capitalizer` calls `platform.repeats`, reads the evidence with `platform.tasks`,
`platform.task` and `platform.file` (including the analyses of `workspace-healer`), and for each candidate worth it proposes a new
tool (`tool.toml`, `run.sh`, `test.sh` and the agents' `tools` lists), a Play, an update of a tool, agent or Play, a skill, a
memory note or an evaluation case. Each is tried on the pack's cases and tool tests before an admin decides; a new or changed
`run.sh` needs its `test.sh`, and is approved only once that test passed.
`syncer` calls `platform.tool-drift` and, for each copy worth adopting, reads it with `platform.file` and proposes it into the pack
that holds that name (or the pack it belongs in when new); an adopted tool keeps its `run.sh` and has a `test.sh`. Each final
answer lists what was proposed and left, with the reason.

## Script tools

The protocol is that of [docs/model.md](../docs/model.md), "A tool": one JSON object on
standard input, one on standard output and exit 0; any other exit is a failure, said as
`{"error": "<why>"}` (these tools use exit 2). A script tool declares its `[outputs]`.

A tool with an effect says how an unfinished call of it is settled (docs/model.md, "A tool"). A script
that sent a change and got no answer prints `{"error": "...", "unknown": true}`, so Brain records the
call as unknown instead of failed; one that ran out of time or was killed is unknown without saying so.
`BRAIN_OPERATION_ID` names the logical call: send it where the other side can use it as an idempotency
key. Mark `idempotent = true` only when a second call with the same input changes nothing more
(`github.label` is: it adds and removes labels; a comment is not). Name a `check` (a read tool with the
same inputs answering `{"done": true | false | null}`) or leave the question to a person.

A `read` tool may say `cache = "6h"` (docs/model.md, "A tool"): it then runs with no `/work` and no `/out`, so a tool
that reads the project's files or builds a file cannot. No shipped tool does: what they read changes.

`test.sh` takes no input, uses no network, exits 0 and prints `<tool>: ok` as its last
line (or `<tool>: skipped (...)` where something the sandbox image carries is missing here:
a skipped test is shown as skipped and proves nothing, so a change of that tool is not
approved on it). Tests put
a stub `curl` first on `PATH`. `pnpm brain check <folder>` runs them and holds what `run.sh`
printed to the declared outputs. **Test** of a pack in the admin workspace runs each in the tool
sandbox (the tool's files read-only at `/tools`, the working directory `/work`, no network, no
secret), so a test finds its `run.sh` beside itself (`$(dirname "$0")`) and writes only under
`$TMPDIR`. A pack may hold evaluation cases (`memory/eval-<what>.md`, `type: Evaluation`;
docs/model.md, "Evaluation cases"): Test replays them, and a release asks for a test that passed.

| Tool | Input | Output |
|---|---|---|
| `web.fetch` (base) | `url`* (https only), `max_chars` (1 to 20000, default 8000) | `{"url", "final_url", "status", "content_type", "text", "truncated"}` |
| `doc.extract` (base) | `path`* (a PDF, DOCX, XLSX, PPTX or image under /work) | `{"format", "pages", "ocr", "note", "truncated", "text"}` or `{"error"}`: the whole text, a PDF's with `## Page N` before each page; PDF needs `pdftotext`; images, scans and the pictures of Word and PowerPoint need `tesseract` (English, French, Arabic, orientation data), `pdftoppm` and Pillow in the sandbox image |
| `doc.build` (base) | `source`* (Markdown under /work or /out), `format`* (docx, pdf, html), `name` (path in /out), `title`, `template` (a letterhead .docx), `toc` | `{"path", "format", "bytes"}`; needs `pandoc` and `soffice` |
| `deck.build` (base) | `source`* (JSON: the slides, each with its layout and words), `name`, `template` (a master .pptx or .potx) | `{"path", "slides", "bytes"}`, or `{"error", "problems"}` when a text does not fit; native charts, tables and shapes; needs python-pptx |
| `doc.pages` (base) | `source`* (DOCX, PPTX, XLSX or PDF under /work or /out), `folder`, `max_pages` (1 to 60), `dpi` (40 to 220), `trim` | `{"path", "count", "pages", "clean", "problems": [{"page", "what"}], "to_fill"}`; needs `soffice` and `pdftoppm` |
| `sheet.calc` (base) | `path`* (an .xlsx under /out) | `{"path", "formulas", "clean", "values", "errors"}`; writes the results in the cells and touches nothing else; needs `soffice` with Calc |
| `figures.prove` (documents) | `script`, `figures`, `report` (under /out; `analysis.py`, `figures.json`, `report.md`) | `{"clean", "figures", "numbers", "changed", "unproven"}`: runs the analysis again and looks up each number of the report; the sandbox image has pandas |
| `sources.prove` (documents) | `sources`, `report` (under /out; `sources.json`, `report.md`) | `{"clean", "sources", "cited", "problems"}`: opens each source again and looks for its quote; any public host |
| `register.prove` (presales) | `requirements`* (the analysis's), `register`* (an .xlsx under /out) | `{"clean", "expected", "rows", "to_complete", "problems"}`: a row, answered, per requirement; a range of codes asks for one each |
| `chart.make` (base) | `data`* (CSV or JSON), `type` (bar, barh, line, pie, scatter), `name`, `title`, `x`, `y`, `xlabel`, `ylabel` | `{"png", "svg", "rows", "series"}` in /out; needs matplotlib, Arabic labels use arabic-reshaper and python-bidi |
| `sheet.build` (base) | `data`* (CSV or JSON), `name` (path in /out), `sheet` | `{"path", "rows", "columns"}`; a styled, frozen, filtered header; needs openpyxl |
| `news.search` (base) | `query`*, `language` (fr), `country`, `days` (1 to 3650), `max` (1 to 60, default 25), `sort` (relevance, date) | `{"query", "results": [{"title", "source", "date", "snippet", "url", "open_with"}], "unanswered"}`; hosts `news.google.com` and `www.bing.com`, no account. **Both feeds are offered for personal, non-commercial use only**: give the tool to an agent only where that holds. No agent has it but `researcher` |
| `web.render` (base) | `url`* (https only), `max_chars` (1 to 20000, default 8000), `wait_ms` (0 to 15000, default 3000) | `{"url", "final_url", "status", "title", "text", "links": [{"text", "href"}], "truncated"}`; needs chromium and playwright in the sandbox image |
| `osv.query` (security) | `ecosystem`*, `name`*, `version`* | `{"vulnerabilities": [{"id", "summary", "severity", "fixed_in"}]}`, the last two when OSV gives them; host `api.osv.dev` |
| `github.issue-read`, `github.pr-status` (software-factory) | repository and number | issue or pull request state; token from secret `github`, host `api.github.com` |
| `github.issue-comment`, `github.label` (software-factory, write) | repository, number, text or `add`/`remove` | the comment or the labels afterwards |
| `http.check` (sre) | `url`* (http or https) | `{"url", "ok", "status", "time_ms"}`, plus `"redirect"` or `"error"`. No answer at all is a finding: `ok` false, `status` 0, exit 0. |

The tools that make or prove a file (`doc.build`, `deck.build`, `doc.pages`, `chart.make`, `sheet.build`, `sheet.calc`, `figures.prove`, `register.prove`) are `effect = "read"` with `network = []`:
they read only under /work and /out and write only under /out, which the tool sandbox mounts writable
(the task keeps what is there as artifacts). Their `test.sh` builds real files in a temporary folder and is
skipped with a message where `pandoc`, `soffice`, matplotlib or openpyxl is missing.

`web.fetch`, `web.render`, `http.check` and `doc.extract` declare `needs = ["bash", "python3"]`. `web.fetch` and
`http.check` also call `curl`, which the tool sandbox must provide. `doc.extract` has no network. A tool reaches only
the hosts its `network` names, and none when it is left out. These three, and `sources.prove`, declare `network = ["*"]`, any public host,
because reading arbitrary public addresses is what they are for: a workspace that wants fewer places its own
`tools/<name>/tool.toml` that lists the hosts it allows. Only that file is replaced; `run.sh` and `test.sh` still
come from the pack.

## Host commands of the `sre` pack

Each host tool names a command with the same name as the tool. The tool's inputs are the
command's named arguments. No command exists until the operator of the runner host lists it in the
host-command file (`BRAIN_LAUNCHER_HOST_COMMANDS`; `pnpm brain start` reads `host-commands.json` of
`BRAIN_HOME`). The demo's file, `deploy/demo/host-commands.json`, lists these:

| `host_command` | Effect | Arguments | Command line |
|---|---|---|---|
| `host.status` | read | | `docker ps -a --format '{{.Names}}\t{{.Image}}\t{{.Status}}'` |
| `host.logs` | read | `container` (not Brain's own), `lines` (1 to 500) | `docker logs --tail {lines} {container}` |
| `host.disk` | read | | `df -h` |
| `host.cert-expiry` | read | | the expiry date of each certificate under `/etc/letsencrypt/live` |
| `host.backup-status` | read | | `systemctl show` of Brain's backup and restore-test timers and services |
| `host.restart` | privileged | `container` (not Brain's own) | `docker restart {container}` |
| `host.redeploy` | privileged | `stack` (any but `brain`) | `docker compose --project-directory <folder beside Brain's>/{stack} up -d --pull always` |

The privileged ones (`host.restart`, `host.redeploy`) wait for a person's approval, call by call. A
runner offers only the commands its launcher's file lists: Health shows them, and a call to another
is refused. Give every argument an anchored pattern that names what it may be (a container's name,
never an arbitrary string), and let a value only be an argument: the launcher refuses a file where one
would be the program (also behind `sudo`, `timeout`, `docker exec` and their like), part of a shell's
command line, code or a script for an interpreter, or anything given to `ssh`. The shipped files refuse
a container's name of hexadecimal digits alone, which Docker would take as the start of an id. The
agents treat the output as text.

## What the content expects from the engine

Prompts and goals are written for these facts. Where the build differs, change the
sentence in the prompt, not only the code.

- Projects are mounted at `/work/<project>`; files to keep go in `/out`.
- A step's working copy starts from the changes of the steps it waits for. `fix-issue`
  and `build-feature` open the pull request in a later step than the one that changed
  the code, and `build-feature` joins the changes of parallel developers.
- A check receives the goal, the result, the recorded tool calls including native shell
  commands with their output, and the working-copy diff.
- The planner's context lists the workspace's agents. The `hello` Play expects the
  worker's context to describe the workspace's agents, tools and Plays.
- A Play started by a webhook has one input named `delivery`, the delivery's JSON body,
  declared as `[inputs.delivery]` with `type = "object"`. `review-pull-request` reads
  `delivery.repository.full_name` and `delivery.pull_request.{number, title, html_url,
  diff_url, body, head.ref, base.ref}`. Its working copy is at the project's branch, so
  the reviewer fetches the diff with `web.fetch`; a workspace that limits `web.fetch`
  must allow the diff's hosts.
- `improve-answers` can only see memory and its own board, because no tool reads the
  results of other goals. It says so in its result when its context holds none.

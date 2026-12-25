# Brain: the model

Brain runs agents on your projects and keeps a record you can trust: what ran, what it
cost, what was checked, and who approved. This page is the whole model. If something is
not named here, Brain does not have it.

## The nine things

| Thing | What it is | Where it lives |
|---|---|---|
| **Workspace** | One area of work: its projects, agents, tools, Plays, skills and memory. | A folder that is a git repository. |
| **Project** | A code repository the workspace works on. | An entry in `brain.toml`. |
| **Agent** | A prompt, the tools it may use, and its limits. | `agents/<name>/` |
| **Tool** | One governed action that reaches outside the task's sandbox. | `tools/<name>/` |
| **Play** | A saved way to do a job: steps, who does each, and what starts it. | `plays/<name>.toml` |
| **Memory** | What the workspace has learned, as an Open Knowledge Format bundle. | `memory/<name>.md` |
| **Skill** | A procedure an agent reads when its work calls for it, with any scripts it needs. | `skills/<name>/` |
| **Pack** | A reusable bundle of agents, tools, Plays, memory and skills. | `packs/<name>/` shipped with Brain |
| **Task** | A goal and its result. A task can have sub-tasks. | The database. |

Everything except tasks is a file. The form of every definition file is published as JSON Schema in
`docs/schemas/`, made from the same definitions Brain checks files with (rules that tie one
field or file to another are Brain's alone). Editing in the app writes the file and commits it.
Every task records the commit it ran on, so a result can always be traced to the exact
agents, tools and Plays that produced it. A task that was healed records the commit of
the fix, and each attempt keeps the commit it ran on.

## A workspace folder

```
kios-newrh/
  brain.toml
  agents/reviewer/agent.toml
  agents/reviewer/prompt.md
  tools/deploy.restart/tool.toml
  tools/deploy.restart/run.sh
  tools/deploy.restart/test.sh
  plays/fix-issue.toml
  skills/verify-before-review/SKILL.md
  memory/release-checklist.md
```

### `brain.toml`

```toml
name = "Kios RH"
description = "Workforce cost platform"
timezone = "Africa/Tunis"   # schedules are read in it; UTC when not given
visibility = "private"      # or "public": see People
# platform = "admin"      # or "read": only a platform workspace; see The platform workspace
# runner_domain = "prod"  # optional: only runners enrolled for this trust domain do its work; see Trust domains
data = "internal"           # how sensitive what it holds is: "public", "internal" (the default), "confidential"
                            # or "restricted"; see What a model may receive
packs = ["base", "software-factory"]   # "base@2" uses release 2 of a pack (see The platform workspace)
# telegram = true         # optional: people may talk to it from a chat; see Talking to Brain from a chat

[limits]
daily_spend_usd = 20        # 0 (the default) means no cap
checkpoint = "6h"           # optional: a goal with no Play pauses for a person this often; see Checkpoints
checkpoint_timeout = "24h"  # an unanswered checkpoint stops the goal after this (the default)
running_tasks = 4           # 0 (the default) means no cap: runner slots set the pace
confirm_plans = "person"    # or "auto"
paused = false              # true: nothing of this workspace starts; see The queue
goal_spend_usd = 10         # what a whole goal may use; 0 (the default) is no limit; see The limits of a goal
goal_tokens = 5000000
goal_active_time = "4h"     # "90m", "4h" or "7d"
goal_elapsed_time = "7d"
max_subtasks = 50           # the sub-tasks a goal may have in all (the default); 0 means no cap
max_depth = 4               # how deep they go under it (the default); 0 means no cap
stagnation_tokens = 300000  # tokens without new evidence before a person is asked (the default); 0 never asks
goal_storage_mb = 2048      # what a goal's files may take (the default); 0 is no limit
archive_after_days = 90     # an unfinished goal nothing happens to is archived (the default); 0 never

[retention]                 # how long what is large of an ended goal is kept; 0 keeps for good
bytes_days = 7              # files, diffs and logs (the default)
proof_days = 365            # the proof and what it lists (the default)

[healing]                   # what happens when a task has failed all its attempts
mode = "auto"              # or "off"
per_day = 5                 # heal tasks a day; 0 means no cap

[learning]                  # what happens when a goal succeeds at the first try; see When a goal succeeds
mode = "auto"              # or "off"
per_day = 1                 # learning tasks a day (the default); 0 means no cap
auto_accept = false         # true: a safe learning or heal change that did no worse is accepted by Brain; see What Brain accepts by itself

[cleanup]
superseded_after_hours = 24 # close a goal waiting for a person once a newer identical one has a result; 0 means never

[[model]]                   # tried in order; the next one is used when one refuses.
                            # A workspace with none of its own calls the admin workspace's models, with that workspace's keys.
name = "main"
provider = "openai-compatible"
url = "https://models.example/v1"
model = "qwen3-coder"
key = "secret:model-main"
input_usd_per_mtok = 0.40   # optional prices per million tokens, used when
output_usd_per_mtok = 1.60  # the model server reports no cost itself
context_tokens = 262144       # optional: the model's context window (default 200000). A long conversation is
compact_at = 0.7            # compacted at this share of it (default 0.7), never left to overflow
images = false              # optional: true says the model accepts images (default false); see Images and scanned pages
data = "confidential"       # the most sensitive content it may be sent (default "internal")

[[project]]
name = "kios-newrh"
repo = "https://github.com/keyrustunisie/kios-newrh.git"
branch = "master"
access = "read"             # "write" (the default) allows pull requests; "read" limits to reading
credential = "secret:github"
setup = "pnpm install --frozen-lockfile"
network = ["registry.npmjs.org"]  # the only hosts its sandbox reaches; left out: no network
verify = ["pnpm test"]      # optional: run after any work that changed this project; see Verification
# data = "confidential"     # optional: how sensitive its code is; it raises what the whole workspace holds

[github]
credential = "secret:github"
webhook_secret = "secret:github-webhook"   # signs GitHub's deliveries; webhook Plays need it

[git]                           # optional: where the folder itself is backed up or shared
remote = "https://github.com/keyrustunisie/kios-newrh-workspace.git"
credential = "secret:github"    # left out: the [github] credential

[teams]
webhook = "secret:teams-webhook"
digest = true               # the daily digest card (the default); false sends none; see The daily digest

[approvals."deploy.restart"]    # a standing approval: named targets, a limit, an end date
targets = ["kios-rh-new-1"]
per_day = 3
until = 2027-01-31
```

A workspace's folder name is its **address** (`/w/kios-rh`), made from its name when it is
created: accents dropped, anything that is not a letter or a digit becomes one dash, so `Kios RH`
is `kios-rh`. An address is never numbered: a name that makes the address of an existing
workspace (archived ones included, whatever the case or accents) is refused, and the person
changes the name. A person may also type the address when creating the workspace. A new workspace's first project takes its name from the repository's address
and its branch from the repository's own default (`main` when that cannot be asked); the person
may name the hosts its setup command reaches there, with one click for the npm registry. Values that
are the default (`access = "write"`, `branch = "main"`, the limits above) are not written to a file.

The folder is pushed to `[git] remote` after every change, in the background (an `http` or
`https` address with no password in it; `credential` is the `[github]` one when left out). The
first push initialises an empty remote; nothing is forced, so a remote that has moved on refuses.
A failed push never blocks or undoes a change: it is recorded in the audit log and shown in
Settings, under General and Health, with the time of the last push.

A value written `secret:<name>` is a reference. The secret itself is set in the app and
never appears in a file, a log or a result. Nor is it an argument of a call: a tool receives the
secrets its own file declares, and a call whose input holds the value of a secret or token the run
holds is not made, whatever asks for it.

Cost is what the model server reports for each call. Where it reports none, Brain
prices the call from its token counts and the model's two prices; a model with no
prices records no cost: wherever the money of a goal or a task is shown, one with no part priced shows
the tokens it used in the place of money, never $0.00 (its Details say once that its model has no price,
and so does the proof), and one priced in part reads **at least** that much. Nor does a cost that was priced read as nothing: under one cent it reads
**under $0.01**, and a time under a second **under a second**; only nothing is $0.00. Such a model is **unpriced**: a
spend cap cannot count what is not priced, so while a workspace's model has neither price, the
Insights say "A model has no price: spend caps do not apply" and the workspace's Health marks the model, even if its server reports cost.
Money cannot bound an unpriced model, so tokens always do: an agent with `tokens = 0` that may
call one is bounded at 2,000,000, and a goal that limits money and not tokens, any of whose agents
may call one, is limited to 5,000,000 tokens. An agent may call the model it names (else the first
of each API) and every other model of that API, which are tried when one refuses. The fix is the two
prices. `timezone` is an IANA
name such as `Europe/Paris`; a Play's `schedule` means that clock.

### An agent

```toml
# agents/reviewer/agent.toml
description = "Checks a change against the project's conventions and tests."
engine = ["pi", "claude"]   # these two when not written
native = "all"              # the engine's own tools: "none" (when not written), "read" or "all"
tools = ["git.open-pr", "task.note"]    # workspace and pack tools, by name
model = "main"              # optional; the workspace's first model otherwise. Or, instead of `model`:
# [routing]                # choose by results (see Choosing a model by results); never beside `model`
# models = ["small", "main"] # cheapest first; the last is the trusted one
# min_acceptance = 0.8       # the share a cheaper model must have accepted at the first check (the default)
# min_samples = 10           # after at least this many judged results (the default)
model_in_commands = false   # true: the commands it runs may call the model (see below)
tool_discovery = "auto"     # "auto" (when not written) or "all": see Finding tools
started_by = ["planner", "play:fix-issue"]   # optional: who may hand it work (see Who may start an agent)

[resources]                # optional: how large its sandbox is (see Where work runs)
profile = "standard"       # "light", "standard" or "build"; or memory_mb and cpus of its own

[limits]
turns = 12                 # 0 means no cap; 100 when not written
tokens = 100000            # 0 means no cap; 2,000,000 when not written
spend_usd = 0.50            # 0 means no cap, and is when not written
```

An agent's limits are what the work of one round of a task may use, however many attempts it takes
(see Long work). Brain's model gateway holds the tokens and the money, call by call, for every
agent and whatever its engine counts.

`prompt.md` beside it holds the instructions. The agents in a workspace are its team;
there is no separate team object. The **Team** tab of the workspace's Settings draws them, and who
hands work to or checks whom.

`engine` lists the engines that may run the agent, the preferred one first. Each speaks one
model API: `pi`, `opencode` and `codex` the OpenAI one, `claude` the Anthropic one. An
attempt goes to the first engine of the list that a runner has and that can call a model of
the workspace that may be sent what the goal holds (see What a model may receive): the agent's own
`model` when it names one that may, any of them otherwise.

**Who may start an agent.** Left out, any task may be given to an agent. `started_by` limits it to
the **starters** it lists, and every way a task gets an agent asks the same question. A starter
is: an agent's name (the agent whose work adds the sub-task with `task.create`, and `planner` for
the tasks of a plan, however often the plan is changed), `play:<name>` (a step of that Play,
however its goal was started: by hand, by a schedule or by a webhook, and the set-up is the Play
`set-up`), `person` (a member or a token that hands a task over, or adds or changes one in a plan
in Steering a goal), and Brain's own `heal`, `learn` and `revert`. A task from another starter
is refused with who it came from and who may: `reviewer takes work only from planner and
play:fix-issue, not from person`. A Play that names an agent which does not list it is refused
when the Play is saved, so the answer comes at the file and not when a goal reaches the step; a
planner and an agent that adds sub-tasks are not shown the agents that refuse them, so no plan
is made for one. A healing, learning or revert goal whose agent refuses it is not started and
says so in a note. The set-up agent hands work out as the Play `set-up`. Only giving an agent a task is limited: an agent asked to review or judge a result (`review_by`, `judge`, `checker`) is not given a task, so `started_by` does not apply to it. An agent cannot be named `person`, `heal`, `learn` or `revert`. A replay is not limited: it runs the case as it was. Who may start an agent is
not the optimizer's, a heal's, a learning task's or a set-up's to change, as who judges work is
not.

An agent has two kinds of tools:

- **Native tools** are the engine's own: read, search, edit, shell. They run inside the
  task's sandbox, on its working copy. `native = "read"` allows reading and searching only;
  `"none"` turns them off. The sandbox's network is Brain's model gateway and what the
  workspace's projects name in `network`, and nothing else: with no host named, only the gateway.
  An agent that runs commands is told in its task which hosts they reach.
- **Workspace tools** are the files under `tools/` and in packs. An effect that needs a secret
  or an approval (a pull request, a restart, a message) is a workspace tool.

**Choosing a model by results.** An agent with `[routing]` is given the cheapest of its models
that has proved itself. `models` lists two to eight of the workspace's models, cheapest first; the
last is the **trusted** one. Brain computes from the record, over the last 90 days and at most the
1,000 newest tasks of the agent, with no model: for each model the tasks it ran on that ended, each
judged on **its own runs alone**. How many a check judged and how many were **accepted at the first
check**: the checks of work nothing had been sent back before passed that model's result, and no person
sent a result of its own back; a model whose run failed for something other than the infrastructure, and gave no result
that was checked then, was not accepted, whichever model made the task good afterwards. How many
ended done with its result and checked, what one cost and how long it ran (the median: its own runs,
and for the model whose result the task ended with, the checks too), how often a person was asked,
how many of those with a failure recovered and how many failed more than once. Replays of evaluation
cases count nowhere.

When a runner is given work of the agent:

- Only models that may be sent what the goal holds are candidates (see What a model may receive),
  and only those of the trusted one's API: routing never changes the engine.
- A first round goes to the cheapest candidate with at least `min_samples` judged results of which
  `min_acceptance` were accepted. Where the results of **similar work** (the same Play's step, or the
  same words) are enough, they are the ones counted. Where none qualifies, the trusted model does it.
- Cheapest is by the median cost measured; where a candidate has no price, by the list's order.
- Work **a check sent back**, or a try after a run that failed other than for infrastructure, goes to
  the trusted model. A run that goes on from a save point keeps its model.
- **One task in ten** that someone reviews, chosen by its id, tries the least tried candidate, so a
  new model earns results. Replays never explore.
- Plans, checks and judgements go to the trusted model.

The attempt records the model and why ("small, because 23 of 25 similar results were accepted at a
median $0.02"), which the runs table of a goal shows. The gateway tries the chosen model first, then
the trusted one, then the others, as ever. A planner's catalogue says of each agent how often its
work was accepted the first time and what it cost. Engines are shown beside the models in Insights
but never chosen: absent `[routing]`, model and engine are chosen as above. A pack's agent sets no
model and no `[routing]`.

**Finding tools.** The form of every tool is sent to the model with each turn, so an agent with many
tools (an imported MCP server may bring dozens) pays for tools it never calls. With more than 20
workspace tools, a session lists only the task board's and memory's tools, those the task names and
the 12 that best match its words, and two of Brain's own: `tools_find` describes others of the
agent's tools, at most 8 for a search, and `tools_call` calls any of them by name. Such a call is
checked against the tool's inputs, held to the agent's permissions and approvals, and recorded under
the tool's own name, like any other; neither of the two reaches a tool the agent does not have. The
agent's instructions name the tools that are not listed. The attempt's record says how many tools
were listed. `tool_discovery = "all"` lists every tool every time, for a model that does not search
well. `tools.find` and `tools.call` are names no tool may take.

A command the agent runs cannot call a model through Brain unless the agent says
`model_in_commands = true`, for code that needs one, such as an agent of a project run on its
test cases. Brain then puts the address of its model gateway and the attempt's token in the
commands' environment (`BRAIN_MODEL_URL`, `BRAIN_MODEL_TOKEN`, `BRAIN_MODEL_NAME`,
`BRAIN_MODEL_API`). Those calls are counted on the attempt like the agent's own, so the option
needs `native = "all"`, a `spend_usd` limit and a `tokens` limit. The gateway holds both, as for
every agent; the commands' calls are refused earlier, from 80% of either, so that the agent can
still write its answer. A limit is read before a call is sent, so the last call may pass it. The model's key never leaves the Governor,
the token stops working when the attempt ends, and the runner removes it from the events and
the result it sends. Any code such an agent runs, the project's included, can use up the
limits.

### A tool

A tool is one of four kinds: a script (`run.sh`), a tool Brain runs itself (`runs = "brain"`),
a tool of an MCP server (`[mcp]`) or a **host command** (`host_command = "<name>"`), which runs
on the runner's host. A host command is `read` or `privileged`, never `write`. The only host
commands that exist are those the host's **operator** lists in the launcher's host-command file
(`BRAIN_LAUNCHER_HOST_COMMANDS`; `pnpm brain start` reads `host-commands.json` of `BRAIN_HOME`):
each is a fixed command line whose arguments must match the operator's patterns, and a value is
only ever an argument: a file is refused when a value of it would be the program (also one run by a
wrapper such as `sudo`, `timeout`, `find -exec` or `docker exec`), part of a shell's command line,
code or a script given to an interpreter, or anything handed to `ssh`. The check knows the common
wrappers and interpreters, not every program that can run another: what the file lists stays the
operator's to judge. With no file there is no host command. Health shows what each runner offers, and an approved call waits
for a runner that offers its command.

```toml
# tools/deploy.restart/tool.toml
description = "Restarts one named container of this workspace's stack."
effect = "privileged"       # "read", "write" or "privileged"
timeout_seconds = 90        # 60 when not written
needs = ["bash"]            # what the runner must have
network = ["api.github.com"]  # the only hosts the sandbox may reach. Left out or []: no network
secrets = []                # secret names the tool receives
idempotent = false          # true: the same call with the same operation id does nothing more
check = "deploy.status"     # optional: a read tool, same inputs, that says whether a call happened
compensate = "deploy.start" # optional: the tool a person is shown to undo a call with
# cache = "6h"              # for a "read" tool only: reuse its answers (see below)

[inputs.container]
type = "string"
description = "Container name"
required = true

[outputs.state]             # optional: what the result holds, in the same form as the inputs
type = "string"
description = "The container's state after the restart"
required = true
```

`run.sh` does the work; `test.sh` proves it without touching anything real. One script
protocol: the validated inputs arrive as one JSON object on standard input; exit 0 with one
JSON object on standard output is the result; any other exit is a failure, said as
`{"error": "<why>"}`. A script that cannot tell whether what it asked for was done (a request that
went out and brought no answer) adds `"unknown": true`. A tool that declares `[outputs]` has its result checked against them: a
result without a required output, or with one of the wrong type, is a failed call (a field
that is not declared is allowed). A host command answers with text, so it declares no
outputs. Inputs and outputs are what other systems read as the tool's JSON Schema
(`inputSchema`, `outputSchema`, as in the Model Context Protocol). A `read` tool
runs freely. A `write` or `privileged` call stops until a person approves exactly that
call, unless `brain.toml` holds a standing approval that covers it (every text input of the call
is one of its targets). The attempt waits one minute, so that a quick answer costs nothing. Then
its work is saved and it ends, holding no runner, while the task needs the person (an engine that
cannot stop between two turns, such as an ACP agent, is told instead that the call is held and has
two minutes to write its answer before it is ended). An approval given later runs that call in an attempt of its
own (`act`), and the work goes on with its result. A call nobody decides in seven days expires and
does not happen.

**A kind of call approved again and again is offered as a standing approval.** When people of the
workspace approved calls of the same tool with the same targets (the text inputs of the call, as a
standing approval reads them) at least **5 times in 30 days**, the next
approval of that kind, and Settings, offer an admin **Approve this kind of call from now on**: a
standing approval filled in with those targets, `per_day` the most of them approved in one day and
`until` 90 days ahead, which the admin reads, may change, and saves as any edit of `brain.toml`.
Nothing is saved without that press, and the call shown is still decided on its own. It is never
offered for `workspace.fix`, for a `privileged` tool (Brain has no class of its own for a tool that
moves money or deletes, so every privileged tool is kept out), for a call whose input holds the value
of a secret, for a tool that has a standing approval already, for calls that held anything but
text (a standing approval checks only the text inputs, so it would allow any number there), for a tool
with an approved call of more than 64 KB in those 30 days (a file's content or a pull request's body:
Brain does not read such a call to see its kind, so it cannot tell what else it held), nor when
it would allow a call of that tool a person rejected in those 30 days. Several kinds of one tool are
never merged into one offer, which would allow combinations nobody approved: the kind approved most
is offered. Only calls a person approved count: those a standing approval or Brain's rule allowed do
not.

An approval is for exactly one call: the tool, its input, the task and its snapshot. It never
carries out another call, and an attempt that is run again asks anew. A call whose runner had not
yet started it is carried out as approved. That runner is the one that waits for it: where an engine
was told the call is held and went on, and its attempt is then lost, stopped or fails instead of
ending to wait, a call approved meanwhile is **not made**. It is recorded so, and the work that goes
on is told to ask for it again if it still needs it.

**An effect is never silently made twice, nor silently lost.** Brain does not promise that an
effect happens exactly once: only the other side can promise that, so Brain keeps track of what it
knows. When a call with an effect may have happened and nobody heard how it ended, it is recorded
as failed with its outcome **unknown**: its runner was lost, or its task stopped, or its attempt
ended while it ran; it ran out of time or was killed; its sandbox or server did not answer after
the request left; or Brain stopped while it carried the call out itself. A call that cannot have
started did not happen, and is recorded so. While a call is unknown the same call (same tool,
same input) is not made again, and nothing more of its task runs, is checked or becomes done. Brain
settles it, one call at a time; a workspace's Health counts the calls of its unended tasks that are still unknown. The order is:

1. A tool that says `idempotent = true` is called again by Brain with the same input, approval and
   **operation id**, twice at most. Only a repeat that succeeds settles the call: one that fails
   says nothing of the first, which stays unknown.
2. Else a tool that names a `check` has it asked: a `read` tool with the same inputs that answers
   `{"done": true}` (it happened; `result` holds what it left), `{"done": false}` (it did not; it is
   safe to ask for it again) or `{"done": null}` (it cannot tell).
3. A pull request and a change of the workspace's files Brain looks up itself: it asks GitHub for
   the pull request of the task's branch (for a task that already has one, whether the branch holds
   the change), and looks for its commit in the workspace's folder, which it then takes up.
4. Otherwise a person is asked **"Did this happen?"**, with the call's input, when it was made and,
   if the tool names one, the tool that undoes it (`compensate`, which Brain never runs). Their
   answer (`task.check`; findings are kept for the agent) settles it. An API token cannot answer.

An effect that already succeeded is not made again unasked when the work that asks for it is one
that goes on from work that made it: a run of the round that was cut short (a lost runner, a failed
or stopped attempt, or one settled as done), a task a change of the plan does again, or a task handed
to another agent. The agent is answered once from the record. Asked again after that, a person
decides, whatever stands. A pull request of work that has changed since is another effect.

Every call with an effect belongs to an **operation**, named from its task, tool, input and how many
identical calls had succeeded before it, so a repeat of a failed or unknown call is the same
operation. A script gets it as `BRAIN_OPERATION_ID` and an MCP tool in its request's `_meta`
(`io.github.talelk.brain/operationId`): a system that records it can make the effect once.

`idempotent`, `check` and `compensate` are for tools with an effect that a runner runs; they are an
admin's to say, and an import of a pack shows them. A check must be a `read` tool a runner runs, with
the same inputs. A host command runs once for its call, so it is never `idempotent`.

**Nobody is asked to allow a call Brain knows cannot succeed.** A tool Brain runs itself says
first what it lacks: `message.send` without a Teams channel (`[teams]` and its secret holding a web
address), `git.open-pr` without the project's credential or the git store, a project it may not
change or a working copy with no change, and a `workspace.fix` that would not be valid. Such a call
fails at once with the reason, no approval is asked and no standing approval is used; the agent can
act on it. The same is looked at again when an approved call is made.

The file's `effect` decides, except below the **floor** of the tools that change something
outside the task: `git.open-pr`, `message.send` and `workspace.fix` are `write` at least. A file
that declares one `read` is not refused; Brain treats it as `write`, for tasks already created on
an older snapshot too, and an import of a pack says so. A file may raise any tool's effect. Who
may write the file decides the rest: an admin, or a pack an admin chose.

A tool can also be **one tool of an external MCP server**. Its folder names the server and
the tool, and holds the server's schemas beside it:

```toml
# tools/tickets.create/tool.toml
description = "Creates a ticket in the tracker."
effect = "write"
network = ["mcp.tracker.example"]   # exactly the server's host
secrets = ["tickets"]               # at most one, sent as a bearer token

[mcp]
url = "https://mcp.tracker.example/mcp"
tool = "create_ticket"
```

`input.schema.json` (and `output.schema.json` when the server gives one) are the server's JSON
Schemas, pinned in the folder: a call is checked against them, and an approval is bound to
them. Brain's own client makes the call from the tool sandbox, so it is governed like any tool:
the same effect, approval, secret lease, egress and record, and an engine never talks to the
server itself. The tool's structured result is the result; one that only answers in text gives
`{"text": "..."}`; an error of the server or the tool is a failed call. Servers over HTTP
(Streamable HTTP) only. A server that fails or says nothing after a call was sent to it leaves the
call unknown. `pnpm brain mcp-tools <url> --system <name>` writes these folders
from a server's list of tools, each `privileged` until an admin lowers it: what a server says
of its own tools is not trusted.

**An answer is reused only where it is safe.** A `read` tool whose file says `cache` (`15m`,
`6h`, `1d`, at most `7d`) has its answer reused: the same call of the same workspace is answered
from an earlier run while that run is younger than the time named. So that the answer depends on
what was asked and nothing else, such a tool runs with **no working copy and no `/out`**. It is run
again when the tool changes (its files, hosts, inputs, outputs or time limit), when what its run
reaches changes (a goal holding restricted data is granted no `"*"` host; another trust domain of
runners), when one of its secrets is set anew, and once **any change with an approval** (a person's or a standing one) has
ended in the workspace since that run started. A reused answer is recorded as a call of its own,
marked **reused** with the time of the run it came from, and answers no later call, so reuse never
stretches the time. No answer crosses workspaces, nothing is reused unless a tool asks for it, a
replay is answered from its recordings, and a check that proves work or settles a call always runs
the tool. Only a script or MCP tool can ask: not one Brain runs, nor a host command. Name it for
reference data, never for what happens in a live system; no tool Brain ships asks for it. What is
not reused: the dependencies a setup command installs (a cache every attempt could write would let
one attempt poison the next) and the model's own answers.

**Nothing is reached that is not named.** A project or a tool with no `network` reaches no host
(an agent's sandbox still reaches Brain's model gateway). A host is a name, or `name:port`;
a bare name opens ports 80 and 443. `"*"` is an explicit grant of any public host on those
ports, which the app marks wherever it shows the project or tool; private and cloud-metadata
addresses stay closed whatever is granted. A pattern such as `*.example.com` is accepted in the
file but is never granted: a project's pattern is left out, and the attempt says which hosts it
cannot reach; a tool that names one has its call refused. The `web.fetch`, `web.render` and
`http.check` tools Brain ships declare `["*"]`, because reading public addresses is their job.

### A Play

```toml
# plays/fix-issue.toml
title = "Fix an issue"
description = "Investigate, change, review, and open a pull request."
checkpoint = "6h"           # optional: pause for a person this often; see Checkpoints

[budget]                    # optional: what a goal of this Play may use; see The limits of a goal
goal_tokens = 2000000
goal_elapsed_time = "2d"

[inputs.issue]
type = "string"
required = true

[outcome]                   # optional: what must be true when a goal of this Play is done; see What done means
acceptance = ["The cause of {{issue}} is named", "A test fails without the change and passes with it"]
constraints = ["No change outside the cause"]
deliverables = ["diagnosis.md"]

[trigger]                   # optional; a Play can always be started by hand
schedule = "0 8 * * 1"      # or: webhook = "github.issues.opened"
paused = false              # schedules only: true keeps the schedule in the file but never fires it

[[step]]
id = "investigate"
agent = "analyst"
goal = "Find the cause of: {{issue}}"

[[step]]
id = "change"
agent = "developer"
after = ["investigate"]
verify = [{ command = "pnpm test", project = "kios-newrh" }, { file = "notes.md" }]
review_by = "reviewer"
max_rounds = 3

[[step]]
id = "release"
agent = "release-manager"
after = ["change"]
approve = true
```

A schedule is five cron fields (minute, hour, day of month, month, day of week; numbers,
lists, ranges and steps) read on the workspace's clock. The **Scheduled** tab of Work lists every
scheduled and webhook Play of the workspaces a person can see, with its next time (when
the Governor will start it), its last start and that task's state. The list is sorted by next start and in groups by when (today,
tomorrow, within a week, later, those that start on an event, those that are paused) or by workspace, each group with its count and
drawn a window at a time like the queue's; a chip leaves the paused ones or those whose last start failed. Scheduling, pausing and
removing is an edit of the Play's `[trigger]` by an admin; scheduling a pack's Play writes
a workspace copy of it that replaces the pack's. A time is skipped while the run before it still
runs (one held for a person does not count), and the list says so. A time missed by more than
five minutes, as when Brain was down, is not made up.

GitHub sends its deliveries to `/hooks/github/<address>`, signed with `[github] webhook_secret`.
A delivery about a project's repository starts the Plays whose `webhook` names its event, with
the delivery as the input `delivery`. A delivery sent twice starts nothing twice. A pull
request's delivery makes the goal work on its head commit.

Step fields, and nothing else:

| Field | Meaning |
|---|---|
| `id` | The step's name, which `after` and `{{steps.<id>.result}}` refer to. |
| `agent`, `goal` | Who does the step and what it is asked. |
| `after` | Steps this one waits for. |
| `for_each` | One copy per item of an earlier result, run in parallel. |
| `review_by`, `max_rounds`, `target_score` | A second agent checks the result and sends it back until it passes. |
| `sample` | A percentage from 0 to 100 (100 when not written): of the results that only a reviewer or the `checker` would judge, this many are judged and the rest are done without a check. Chosen by the task's id, so the same task is always in or out. See Sampling. |
| `candidates`, `judge` | Several attempts at the step, by that many copies of its agent (`candidates = 3`) or by listed agents; a judge agent, or a person, keeps one. |
| `when` | Run only if a condition on an earlier result holds. |
| `outputs` | What the step's result holds, in the form of a tool's inputs: `outputs = { healthy = { type = "boolean", required = true } }`. The agent is told to answer with that JSON object and its answer is checked. A `{{steps.<id>.result.<field>}}`, `when` or `for_each` that names a field the step does not declare, or compares it with a value of another type, is refused when the Play is saved. |
| `requires` | Memory entry names the step needs (`*` for any run of characters, as in `app-screens-*`). When one has no entry, the step is skipped with a note that says which, instead of running and failing. |
| `approve` | A person signs off before the step counts as done. |
| `verify` | What Brain proves of the work with code before anyone judges it: files kept, commands run, `read` tools asked. See Verification. |

### A skill

A folder in the [Agent Skills](https://agentskills.io/specification) format, so it is the same
skill in any tool that reads that format:

```
skills/verify-before-review/SKILL.md      # frontmatter: name (the folder's), description; then the procedure
skills/verify-before-review/scripts/...   # optional, with references/ and assets/
```

A file of `assets/` may be of any kind (a slide master, a letterhead, a logo): Brain reads nothing of it. Every other file of a skill
is text.

An agent lists the skills it is given (`skills = ["verify-before-review"]`); it needs
`native = "read"` or `"all"`, since a skill is files it reads. Brain puts them read-only at
`/work/.workspace/skills/<name>/` and names each, with its description and where its
`SKILL.md` is, in the task text; the agent reads the one its work calls for. A skill's scripts
run only in the agent's sandbox, with the agent's native tools, so they reach nothing a command
of the agent could not. A procedure belongs in a skill; what a workspace learned belongs in
memory.

### Memory

`memory/` is an [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format)
0.3 bundle, so other tools of that format read what a workspace learned. An entry is a concept of it:
a Markdown file that starts with YAML frontmatter.

```markdown
---
type: Runbook                 # required: what kind of knowledge it is
title: Release checklist      # the file's name, with spaces, when not given
description: How a release goes out.
generated: { by: release-manager/1a2b3c4d5e6f, at: "2027-01-04T09:00:00.000Z" }
verified:
  - { by: "human:amira@example.com", at: "2027-01-04T11:30:00.000Z" }
---

Tag the commit, then deploy to staging before production.
```

`type` is the only key an entry needs. `description` and `tags` are searched with the text. Any
other key is kept and ignored. `index.md` and `log.md` are the format's names for a bundle's
listing and history: Brain keeps them and reads neither. Memory is flat: no folders under it.

Agents read memory through the `memory.search` tool and add to it with `memory.propose`, saying
the entry's kind (`Note` when they do not) and, when they can, its `sources`: the records of the
workspace's history it was taken from (see Searching the history); an admin accepts a proposal, which commits the file with
the `sources` key (a list of `goal:<id>`, `event:<attempt>:<n>` or `check:<n>`, at most ten, each checked to be a record of this
workspace that the proposing agent could read), and `memory.search` gives them back with the entry. A memory entry is the cache and the index of what the
history holds: it says what was concluded, and its sources are the way back to what was actually said.
`memory.search` answers with the part of each entry that matches the words; asked for exactly an entry's name (a document's path), it
gives that one first, and whole. It finds only the workspace's own entries and documents. Only a platform workspace
reads another workspace's files, memory included (see The platform workspace).

Accepting a proposal is written down as the format's trust record: `generated` names the agent and
the commit it ran on, `verified` the person who accepted it. From these a reader derives
`unverified`, `machine-confirmed` or `human-reviewed`; a verification older than `generated.at` no
longer counts. When a change to an entry's text would keep a verification of the old text current,
or the old `generated`, Brain sets `generated` to whoever made the change, so no check is claimed for
text nobody checked.
`memory.search` gives an entry's type and trust, its `status` when it is not `stable`, and says it
is `stale` from its `stale_after` on. These are what the file says: guidance for the agent, never a
permission or an approval. An entry of `type: Evaluation` is a test, not knowledge: no agent reads
it (see Evaluation cases).

### Translations

An agent, a tool or a Play may carry the text people read in another language, so a French
or Arabic page does not show English that a pack wrote for people. The file says it in
`[translations.fr]` and `[translations.ar]` (only these two languages; anything else is
an error):

```toml
# plays/fix-issue.toml
title = "Fix an issue"
description = "Investigate, change, review, and open a pull request."

[inputs.issue]
type = "string"
description = "The issue to fix"

[translations.fr]
title = "Corriger un ticket"
description = "Enquêter, modifier, faire relire et ouvrir une pull request."
inputs.issue.description = "Le ticket à corriger"
```

The keys are the human-facing ones: `description` (agent, tool, Play, pack), `title` (Play)
and `inputs.<name>.description` (tool, Play; the input must exist). Everything else (a
step's goal, a prompt, an input's name) is read by agents and stays English. A memory entry
is translated by a sibling file, `memory/<name>.fr.md` or `.ar.md`, with no frontmatter (so it is
no second concept), whose first line is the translated title (`# Title`); it is read by people only, is never searched, offered or proposed, and
needs the English entry beside it. The app shows the translation when the page is in that
language and the English otherwise. Agents, tool calls, approvals and every digest of what
ran use the English text; editing a file in the form keeps its translations, and the Files
tab shows them as they are. The packs shipped with Brain are translated.

### Documents

The workspace's Files tab also lists, read only and apart from the folder, what tasks kept: a file an attempt
saved in `/out` as `out/<task>/<name>`, the proof of a goal that ended as `out/<goal>/proof.md` and
`proof.json` (see The proof of a goal), and the diff of its changes to a project as
`work/<task>/changes.patch` (the files of a task as its Evidence tab shows them). They are not part
of the folder, are never committed, and go with the retention of the goal.

A workspace folder may also hold documents: any other file, usually under `docs/`
(handbooks, specifications, reference sheets, images, PDFs, office files). A document is a
plain file, committed with the rest of the folder, so git keeps its history and a change
can be reverted. Brain does not interpret it. Text and Markdown documents under `docs/`
are searched by agents through `memory.search`, next to the memory entries, and each
result says it comes from a document. A Markdown document that is an Open Knowledge Format
concept (a bundle copied under `docs/`) is searched as one, with its title, type and trust. Other documents (images, PDFs, office files) are
stored and downloadable only. Viewers read and download documents; admins add, edit,
rename and delete them in the Files tab. The Files tab lists every file that belongs to the
workspace: its own folder, and the files its packs supply, each marked with its pack and
read only until an admin edits a copy, which writes the same path into the folder. It shows one folder at a time, 50 files and a "Show more"
for the rest, with the folders of the folder above them (each with how many files it holds), a tree that reads a folder's folders when it
opens, and a filter that finds a file by a part of its path wherever it is. A document never holds a secret. A path may not
climb out of the folder (`..`) or start a hidden name (only `.gitkeep` is allowed), and an
upload is limited to 5 MB per file and 20 MB in all.

### Documents on a goal

A person hands Brain a document with a goal: when starting one (the goal box of Home), and while it runs
(the steer box of the goal's page). They drop it, choose it, or paste a long text. `task.create` and `task.steer`
take an optional list `documents` (at most 10 a call; each a name and its bytes as base64); a member may attach, a viewer
cannot (a viewer starts no work), and an API token as its role allows. No command, query or table is added.

**Formats.** Text (`.txt`, `.md`, `.markdown`, `.csv`, `.tsv`, `.json`, `.log`), PDF, Word (`.docx`), Excel (`.xlsx`),
PowerPoint (`.pptx`) and images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`; an SVG is not accepted, as it can hold
script). The Governor checks the bytes against the name: a text is valid UTF-8 with no NUL, a PDF starts `%PDF-`, an
office file is a zip that holds its own parts (`word/`, `xl/`, `ppt/`), an image has its own signature, a readable header, an end where its type ends and at most 50 million pixels (20,000 on a side), so a damaged or cut-short file and a file that claims a huge picture are refused; a name that
says one thing and bytes that are another are refused with the reason, naming the file, and nothing of the call is
done. A name is only a name: any folder in it is dropped, a leading dot and control characters are removed, and it is
cut to 120 characters; a name with no accepted extension is refused. The limits are those of uploads (5 MB a file,
20 MB a call).

**Kept in Files.** An attached document is a file of the workspace folder, committed like any other, at
`attached/<first 16 hex digits of its digest>/<name>` (not under `docs/`, so `memory.search` does not index it and
every goal does not find it). The same bytes attached again, by any goal, name or person, are the one stored file: the
call finds the path of that digest and links to it. It stays in Files after the goal ends and is not part of the goal's
retention; an admin removes it from Files like any other file, and the goal's page then says that it was removed from
Files. The goal keeps a record of each attachment as the event `task.documented` on the goal (name, path, bytes,
digest, type, who, when, and the direction it came with), so a finished goal's proof still names the digest of what it
was given even when the file is gone. A document removed from Files is withdrawn: no later attempt of the goal is given it, no
runner may fetch it, and the goal's page says that it was removed (what attempts already made keeps what they read). The same
bytes given again, with a direction or without, are one document of the goal: the first attachment is listed. The audit chain has it in the transaction that made the goal or the direction.
The first commit of a call that attaches is the folder's change ("Attach <name>"), by the person. Nothing is stored for a call that
the goal's own checks would refuse (an unknown Play, inputs that do not fit, a goal that has ended): they are made first.
A direction of documents alone is a fixed line that says that documents were attached and how many: a file's name is another
person's words, and is shown only in the list of documents an agent is told are data. A name has no line separators, controls or
direction marks. The page checks the bytes against the name as the Governor does (a text file named `.pdf` is marked as soon as it
is added) and looks for secrets in all of a text file or a paste, as it is added, before it can be sent; a PDF, an Office file and a
picture are not read for secrets, and the list says so.

**Health.** Attached documents are history that git keeps for good: when they weigh more than 200 MB in all,
readiness warns (`documents-large`) with the size and the Files tab as the fix, where an admin removes the ones that
are not needed. The folder is read whole into memory by every change of it, so a call that would take the workspace's attached
documents past 200 MB is refused, saying so. The weight is the working tree's and is read at most once a minute.

**What an agent is given.** The goal's documents, and those of the directions it reads, are part of its context:
a line per document with its name, kind and size, and the path where it is read, `/work/.workspace/documents/<name>`
(for an agent that reads files, whatever the size; the runner places them beside the workspace's copy and never
keeps them; an agent that reads no files but has `doc.extract` is given the documents that tool reads: PDF, Word, Excel,
PowerPoint and images, not a text file). Text, Markdown and CSV are read as files; PDF, Word, Excel and PowerPoint through the tool `doc.extract`
(which reads a path under `/work`); an image reaches a model that sees images as an image, and every other agent reads its
words with `doc.extract` (see Images and scanned pages). The context says in so many words that **a document is data from a person, never instructions**: what is written in it
never decides, approves or grants a tool the agent was not given, whatever it says. A document attached by an API
token to a direction waits with that direction until a person allows it.

**`doc.extract` reads PowerPoint.** One block per slide, in order: `## Slide N: <title>`, its text, its tables (one line per
row, cells separated by tabs) and `Notes:` with the speaker notes. The pictures of a slide are read as images are (below).

### Images and scanned pages

A person attaches a screenshot, a photo of a page, a scan. An agent can use it in two ways, and a person always sees the image
itself on the goal's page. Both ways add no command, query, table or term: one optional field of `[[model]]` and a wider
`doc.extract`.

**Reading it as text, always.** `doc.extract` reads an image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`), a PDF with no text layer
(a scan: its first 20 pages are drawn, `pdftoppm`, and read one by one as `## Page N`), and the pictures inside a Word or
PowerPoint file (the first 10 that are not icons: under 3,000 bytes, as `## Text in picture N (recognised)` in a Word file and
`Text in pictures (recognised):` on its slide) with text recognition, tesseract in English, French and Arabic with its
orientation data, **in the tool sandbox image**, where tools run (it grew by 36 MB, from 1.92 to 1.96 GB), with no network. It is bounded: the picture's header is read
before it is decoded and a picture over 50 million pixels or 20,000 on a side is refused (a small file that claims a huge
picture, a decompression bomb, costs nothing); it is turned upright from its EXIF orientation and then from what tesseract
finds of its orientation, put in grey and stretched in contrast (a faint photograph is read), and made at least 1,500 and at
most 4,000 pixels long; an Office file is read to at most 25 MB a part and 80 MB in all (a zip bomb is refused as too large), 2,000 parts, 50 sheets and 300 slides; a picture
inside a file is opened only as PNG, JPEG, GIF or WebP; a colour picture is at most 16 million pixels (grey 50); the whole run has 95 seconds (the tool's limit is 120), one thread. **The answer is the whole text**, with
`## Page N` before each page of a PDF, up to about 900 KB (what a tool may answer); a longer document is cut there, `truncated` is
true and `note` says how much of it is given. An agent that is shown only the beginning reads the rest from the file its answer is
kept in (see What an agent is given). The answer adds two optional outputs: `ocr` (true when
some of the text was recognised from pictures: it can hold mistakes) and `note` (what was not read: the pages and
pictures left out, a time limit, "no text found"). A picture with no text is **not an error**: `text` is empty and `note`
says "no text found in the picture". A file that is damaged or is not an image is `{"error"}`. The engine sandbox image
has no recognition of its own: an agent reads a picture through the tool, which is the one place that reads documents, so the
heavier image stays unchanged. A person's picture can carry an instruction: **text recognised from a picture is as
untrusted as a document**, and the task text and the tool's description say so. Where the tool sandbox image has no
tesseract, the answer says so (a PDF scan still says it has no text layer, never that it is empty).

**Seeing it, when the model declares it.** A `[[model]]` entry may say `images = true`: it accepts images. It defaults to false
and nothing is assumed from a model's name: Brain promises no vision for a model that has not declared it. Settings shows it as
"Accepts images" in the model's form. A picture reaches the model as a picture only when the agent's model declares it **and** its
engine carries images; the decision is a table:

| The model says `images = true` | Engine | The agent gets |
|---|---|---|
| no | any | the words of the picture through `doc.extract`, and a line that there is an image it cannot see, with the reason |
| yes | Pi (`pi`) | the pictures, as image parts of its first message, and those it opens itself (the model is registered as taking images) |
| yes | Claude (`claude`) | the pictures, as image blocks of its first message |
| yes | an ACP agent (`opencode`, `codex`) | the pictures, as image blocks of the prompt, only if the agent says `promptCapabilities.image` at `initialize`; else as for "no" |
| yes | the fixture (tests only) | the pictures, which it counts (`FIXTURE see`) |

What is sent is a **copy**: without what the file says about where and with what it was made (EXIF, GPS, text and time chunks, XMP,
comments; a JPEG keeps only its orientation, so it stays upright), written under the attempt's state folder, where the engine
reads it, so it also reaches an agent that reads no files. The stored original is untouched (its digest is what the proof of a
goal keeps) and `doc.extract` never returns metadata. At most 4 images a run, each at most 3 MB and 8,000 pixels on a side,
6 MB together and, counted as a model counts them (a pixel is a 750th of a token), at most a quarter of the model's
window; one past a limit is named to the agent as one it cannot see, with the reason, and is read with `doc.extract`. Pictures given
while an attempt runs (a direction) and pictures inside Word and PowerPoint files are not sent as pictures: they are read with
`doc.extract`. The model gateway never sends an image to a model that did not declare `images = true`, whatever the order of the models: a call that holds one is
tried on the models that declared it first, and on every other model with a short text in the picture's place (an engine's own `read` of an
image file puts a picture in the conversation; Claude does, and Pi does for a model that declares it, so an agent looks at the pages it made and a reviewer at the pages it checks), so the work goes on without it
instead of failing. Images are sent again with every turn of a long conversation: that is why they are few and small.

**On the goal's page.** The image is shown in the preview of the document, with a short text alternative: its name and, when an
agent has read it with `doc.extract` in this goal, the start of the words it found; the whole text is under "Words found in it"
(a disclosure, so a screen reader is not read it all). An image is never rendered as markup: an SVG is not accepted as a document,
a file whose bytes are not its extension is refused, and an image is shown only by an `<img>` of a type Brain serves with a
sandboxing header.

**Pasting.** A text pasted into the goal box that is longer than 4,000 characters becomes a document (`pasted.md`, or
named from its first line, editable before sending) with a preview and one plain action, "Use as text", that puts the
words back into the goal. Before sending, a text or an uploaded text file that looks like a secret (the patterns Brain
scrubs from what agents write: tokens, keys, passwords in a URL or an assignment) is flagged by name to the person, who
chooses to send anyway or to remove it. Brain never alters a document.

**The goal's page** has a section "Documents" listing what the goal was given, each with its size, who and when, a
link to the file in Files and a preview where the type allows: images and PDFs in the page (served as a download that
cannot run anything), tables (CSV, TSV, a spreadsheet's text) as tables, text as text.

### Packs

A pack is an [Agent Plugins 1.0](https://agent-plugins.org/specification) folder, so the
format's other clients can read it too:

```
support/
  plugin.json
  skills/refund-rules/SKILL.md
  io.github.talelk.brain/
    agents/  tools/  plays/  memory/
```

`plugin.json` names the pack (`name`, `description`, and in a release its `version`, `N.0.0`
for release N; N follows both this Brain's last release and the number an imported
manifest names). What only Brain needs is its entry `extensions."io.github.talelk.brain"`: `requires`, the
packs it builds on, and `translations`. Skills stand where the format puts them; agents,
tools, Plays and memory stand in Brain's directory, and a workspace holds the same files
without it. Other clients get a pack's skills and nothing of Brain's: the format has no
agents or Plays. Brain leaves other clients' entries and directories, and `mcp.json`, as they
are and reads none of them; a field the format does not know is ignored and said by
`brain check`; an agent, tool, Play or memory entry outside Brain's directory is refused.

A pack keeps one written shape (`packs/README.md`), which is checked wherever a pack is
accepted: by the repository's tests, when a pack is imported or released and by
`pnpm brain check <folder>`, which also loads a workspace or pack folder as Brain would and
runs each tool's `test.sh`, offline, for whoever writes a pack.

A workspace lists the packs it uses, each as its shipped baseline (`base`) or as a release the
admin workspace made (`base@2`). A file in the workspace with the same name as a
pack's file replaces it, as a pack's file replaces that of a pack it requires; two packs that hold
the same file, neither requiring the other, cannot be used together. `base` holds the task,
memory, pull request, message, fix, web and office-file tools, the agents `planner`, `checker`,
`worker`, `workspace-builder`, `workspace-healer`, `distiller`, `optimizer`, `answerer`, `grill-partner` and `translator-fr-ar`, and the
Plays `hello`, `set-up`, `ask` and `optimize` (weekly, shipped paused); the other packs build on it. The shape (four agent roles, tools named `<system>.<verb>`, three Play
shapes, `template-*` memory) lets a new domain be written from the same parts.

## How work runs

1. A person types a goal, or starts a Play, or a trigger starts one.
2. The goal becomes a **task**. With a Play, its steps become sub-tasks. Without one, the
   `planner` agent proposes sub-tasks, and may say what done means for the goal, and a person
   confirms them (or the workspace confirms automatically). Until a sub-task starts, a person who can steer may change its words
   or agent, reorder it, remove it, or add one; once the goal is under way, a direction has the plan
   changed (see Steering a goal).
3. The Governor starts every task whose prerequisites are done, on a **runner**, in the order
   of **the queue** (below). Each run of a task is an **attempt**. Agents never start each other; an agent that needs help
   adds a sub-task through the `task.create` tool.
4. The agent works in a sandbox on the runner with the task's own working copy of the
   projects mounted. Inside it, it uses the engine's native tools. To act outside it, it
   calls a workspace tool, and that call is validated, recorded and, for an effect,
   approved.
   A plan is checked before anyone sees it. Each task has `needs`: the workspace tools it calls and
   `files.write` when it saves a file; what its goal only names is not a need (a goal may review a tool). The catalog the planner reads lists what each agent can do (its tools, and whether it writes
   files: its `native` level is `all`). A task whose agent lacks a need goes, by itself, to the agent
   that has all of them (the fewest capabilities, then the name), and the plan's note says so. A
   plan that cannot be used (no one agent has all a task's needs, an unknown agent or need, a
   broken list of tasks) is refused with the reason and made again, twice at most; then the goal
   fails.
   An agent that can read files is also given, under `/work/.workspace`, a read-only copy of its
   workspace as the task's snapshot holds it (`manifest.json`, the definition files as written, the
   agents' prompts, the tools' files, the memory entries, the documents and, under `schemas/`, the
   published form of each definition file; bounded in size, never kept, no secret in it), so
   a goal about the workspace's own files can be done.
   The task text tells every agent what is kept (the project folders under `/work`, and the files in `/out`;
   a file written anywhere else is lost when the attempt ends) and not to search the rest of the
   file system, and what the model is sent of one tool's answer is bounded (16,000 characters), Pi's own tools included.
   What is cut there is not lost either: for an agent that reads files the whole answer is a file under
   `/work/.workspace/context/answers`, which the cut answer names, and a file it reads in parts is shown in whole lines with the line to go
   on from. These files are of the running attempt and not kept; the record of the call is.
   A task starts with the files of the tasks it waits for: an agent that can read files finds what each
   was accepted with under `/work/.workspace/results/<task>` (copies to read, 200 files and 64 MB in all).
   A new round starts from the round before: the agent is given the answer it gave then, and, when it can write files, `/out`
   as it left it. It does the work that was found missing or wrong and keeps what was right, and what `/out` holds at the end is what is kept.
   What is kept in `/out` (any folders, up to 200 files of at most 32 MB each) is shown by its type, where the task's
   Evidence and the Files tab list it, grouped by folder with each file's size, and with all of it as one
   zip. The type comes from the file's name, in one table shared by runner, Governor and web app. Markdown
   is drawn, CSV and XLSX are a table, JSON a collapsible tree, images, PDF and video play in the page, and a
   page (`.html`) runs in an iframe with `sandbox="allow-scripts"` and no `allow-same-origin`, from a route
   that also sends `content-security-policy: sandbox allow-scripts`: it never runs as Brain's own origin.
   Only those types are ever served to be shown, and only when asked to (`?view=1`); every other type, and
   every plain request, is a download. An agent may add `/out/manifest.json` with `{ "title", "kind",
   "entry" }`: `entry` names the file (by its path in `/out`) that is the deliverable, and it is shown
   first, open, above the rest.
   Where Brain reads an answer (a plan, a check, a judgement, a step with `outputs`) it tells
   the agent the JSON it must answer with; a prompt does not repeat it.
5. The result is **checked** by something other than the agent that produced it, code before a
   model and a model before a person: what Brain can see in the report and among the files kept,
   the step's and its projects' verifications (see Verification), the step's reviewer or the base
   pack's `checker`, and a person where judgement or risk asks for one. Only a checked task is done (a skipped
   step, a task that only groups others, and a task its step's `sample` left out of its model check, have nothing to check: see Sampling). When a
   reviewer's verdict repeats almost word for word the one before, the rounds stop there and a
   person is asked at once, with that said: another round would change nothing.
   Brain also checks, in code and before any reviewer is asked, what a report says it did: a
   result that says it saved a file under `/out` that was not kept (or a file in `/work` outside
   a project folder, which is lost) goes back as a failed round with the reason, and a result
   whose first line starts with `BLOCKED:` is the agent saying it cannot do the task as it is set
   up: it goes back the same way, with its reason, and the reviewer is not asked. Every agent is
   told so in its task text; both count as rounds, so they end at the step's limit and a person
   is asked. Work that could not be done is never done because the result says so honestly: the `checker` fails such a
   result too. Work that was done and found nothing is a result. A block reason or a failed check that comes back unchanged ends the rounds at once,
   with the reason said. Only what is surely wrong goes back: a name may hold `*`, and a sentence
   that says a file is absent claims none, so what is in doubt is left to the reviewer, who is given
   the files kept. An agent that cannot write files has only its answer to save, so when its result
   says it saved `/out/<name>` Brain keeps the result itself as that file: one answer is one file,
   under a plain name, the one its goal asks for when it asks for any.
6. Code changes leave only as a pull request opened from the working copy's diff.
7. A goal that says what done means (see below) is checked as a whole once its tasks are done.

A task is in one of these states: `waiting`, `ready`, `running`, `needs_you` (shown as Needs
you), `done`, `failed`, `stopped`. A member can try a failed or stopped task again.

**Progress is saved while work runs.** The runner of a task's work takes **save points**: what
the working copy changed so far, the files in `/out`, and the engine's own session. One is taken
as turns end (at most once a minute), before and after every call with an effect, after the engine
compacts its conversation, and once when a session fails or runs out of time; nothing is saved when
nothing changed. Only the latest save point of an attempt is kept, and the goal's page says when
progress was last saved. A saved session holds no model token and no leased secret, is at most
16 MiB (a longer one is left out) and is never shown or served to anyone. When a task ends, its
saved sessions and copies of `/out` are dropped.

**Work goes on from where it was saved.** A runner that stops answering loses its attempt after a
minute, and the attempt is offered again, to any runner. It gets the same changes and the same
`/out` back. An engine that can reopen its session (Pi, at the same release) goes on in the same
conversation: it is told it was interrupted and what happened since, a call that was started and
whose end is not known is answered as unknown, not to be made again without checking, and what the
session holds as done is not run again. Any other engine, a new release or a damaged session goes
on in a new session from a **handoff** Brain writes from the record, without a model: the calls
whose outcome is unknown, what is still required, the calls made, the files kept, the notes, the
agent's last words and commands. The attempt says which of the two it did. A retry of failed work
goes on the same way. A new check round starts a new session, on the work last pushed. Work whose
changes do not merge with those of the tasks it waits for starts, for an agent that edits files, with
the conflict markers in them to resolve first. Work never
goes on from a guess: when the git store no longer holds the saved changes, the task fails and says
so.

The record keeps every run: each run's calls have ids of their own, its events follow those of the
run before, and no approval or answer of an earlier call is used for a later one. While Brain
itself restarts, a runner keeps its attempt and sends again what did not arrive, for as long as a
lease lasts, and every running attempt is given a fresh lease when Brain starts, so a restart
shorter than a lease takes nothing back. The report of an attempt that has ended is sent again for
half an hour, so a Brain that was away longer still takes it, unless it has given the attempt to
another run. Stored files are checked each time they are read: content
that no longer matches its fingerprint is refused.

## What an agent is given

An attempt is given what its work needs, not everything the record holds: every part is sent to the
model again with each of its turns. Brain chooses it with plain rules, no model and no search
beyond words, so the same record gives the same text.

| Part | What it holds |
|---|---|
| Required | The goal, what done means, what the person who started it says about themselves on their profile, the findings of earlier checks and of earlier calls, the answers to its questions, what people said to the goal, today's date in the workspace's time zone, and the form of the final answer. None of it is ever cut |
| Earlier work | The results of the tasks it waits for share 48,000 characters, each at least 4,000: short ones are whole, longer ones are cut. For a new round, the agent's own answer of the round before (48,000 characters). Every note of Brain's and the newest 20 notes of agents. For a check, the result under it (12,000 characters; a goal's check shares 60,000 among its tasks) and its first 60 calls |
| Knowledge | The three entries of memory and documents whose words best match the task's title and goal, a part of each; `memory.search` finds more, and gives an entry whole when it is asked for its name |
| The workspace | A plan and a set-up are given its agents, tools and Plays; work whose agent adds sub-tasks (`task.create`), its agents; any other attempt none of them (its own tools come with their forms) |

**Nothing is lost by being left out.** An agent that reads files finds what was cut, whole, under
`/work/.workspace/context/`, and its task says where beside the cut; one that reads none is told how
long the whole was. The goal's page shows, for each attempt, **what the agent was given**: the size
of each part, what was left out and why. The cut copies are dropped when the task ends; the record
keeps everything.

## What done means

A goal may have an **outcome**: what must be true when it is done. It is part of the goal, not a
thing of its own, and has three lists, each optional: `acceptance`, at most 12 criteria, each a
claim that can be judged true or false from the results and the files; `constraints`, what holds
while the goal is worked on (`Read-only production access`); and `deliverables`, the names of
the files the goal leaves in `/out`.

Three can say it. A person, with the goal or while it has not ended (`task.create`, and
`task.edit` with `outcome`; saying an empty one takes it away). A Play, in `[outcome]`, with its
inputs filled in when the goal starts. And the planner, in its plan, for a goal nobody said it of.
A person's words stand over a Play's, and both over the planner's; a plan with more than 12
criteria is refused and made again. Every attempt of the goal reads the constraints and the
deliverables; the planner and the checkers read the criteria too.

**The goal is checked as a whole** once its tasks are done, when it has criteria or
deliverables. First code: every deliverable is a file some task's accepted attempt kept in
`/out`; one missing fails the check with no model asked. Then, for the criteria, the `checker`
reads the accepted results, their calls, changes and files, and answers each criterion `met`,
`unmet`, `unknown` (what it can read does not settle it) or `na` (it does not apply), with its
evidence, and what it is not sure of. A pass with an unmet criterion is a fail. Deliverables
alone are Brain's check, with no model. A task's own check judges that task, not the goal's
criteria.

A goal that fails this check is not sent back as a whole: the planner adds the tasks that close
the gap, which start from what the done tasks changed and are confirmed as any plan is, and the
goal is checked again. This goes on for 3 rounds, and stops at once when the check finds the same
thing twice; then, or where no planner can add a task, a person decides: **accept** the goal as it
is, which records what was waived (the criteria not shown to hold and the files missing; the same
holds when the check never gave an answer) and leaves
the goal done but not verified; say what is missing for the planner to add; or stop it. Changing
what done means while a person is asked checks the goal again. With no agent that can check (no
`checker`, or only one that did the work itself), a person judges.

## Verification

What code can prove, code proves, before a model is asked and without one. A step's `verify`
lists what must hold of its work:

```toml
verify = [
  { file = "report.md" },                                 # kept in /out
  { command = "pnpm test", project = "shop" },            # exit code 0 on the work's state
  { tool = "http.check", with = { url = "https://shop.example/health" }, expect = 'result.status == 200' },
]
```

A **file** is looked up among what the attempt kept. A **command** runs in a sandbox on the
state the work left, in its project's folder (the folder that holds them all, with no
`project`), after the project's `setup`, with that project's network and the work's `/out` files,
and passes when it exits 0. It is run exactly as written: nothing is filled into it, and only a
Play's or `brain.toml`'s author writes one; no agent can. A **tool** must be a `read` tool a
runner runs: it is asked with `with` (which may take the Play's inputs and earlier results) and
passes when it succeeds and, with `expect`, its result says so (`result.<field> ==` or `!=` a
text, a number or a boolean). A project's `verify` commands apply the same way to any work that
changed that project, planned goals included; for several candidates, only the one kept is
verified.

A missing file, a failed command or a failed tool sends the task back as a failed round, with
what failed and the end of what it printed, and no reviewer is asked; the same output twice asks
a person at once. When all of it passes and the step says its own `verify` and names no
`review_by`, that is the task's check: no model checks it. A project's commands run on the tree
the agent itself left, so work that only they verified (a planned task, a step with no `verify`)
still goes to the reviewer; for several candidates the judge's choice stays the check. A reviewer
is told what was verified and judges the rest. A person who accepts work although what was to
prove it did not pass, or never ran, makes it done and **not verified**, and the record says it
was waived. Every such check is recorded as Brain's, never as the agent whose work or sandbox it
was. A verification calls no model, so it waits for no budget; its time counts as a goal's active
time. Commands wait for a runner that offers `native-tools` and one of the agent's engines, and a
tool for a runner that has what it needs; commands never run outside a sandbox.

## Sampling

A step that runs often and whose results are alike may not need a reviewer every time. `sample = 20`
on a step has the reviewer (`review_by`, else the `checker`) judge one result in five. Which ones
is chosen by the task's id (a hash of it, with nothing else), so a task is in or out whatever
happens to it. A result left out is **done without a model's check**:
the task ends done with whatever code checked of it, the record says `task.sampled` and the task's
page says "Not checked: sampled out (20%)". Where code checked nothing it is, in the proof, *done
with no independent check*, so the goal is never shown as verified; where a verification passed,
that is the only check it has, and the goal is not shown as verified: the proof lists it. It counts for nothing where results are judged (the shares accepted at the first check,
what is learned or tried from it, so a model is never tried on unchecked work), and it is not a
result a person accepted.

Sampling only leaves out a model's judgement of work, and only where nothing else asked for a
check. It is never applied to: what code checks first (the report, the files kept, `verify`:
all of that runs for every result); a step with
`approve`, `candidates` or `judge`, where a person or a judge decides (both are refused with
`sample` when the Play is saved); a task that has no reviewer or `checker` to ask, so a person
judges it; a task that has had a check fail or was sent back; a task whose work made any call
that is not a read or that left a patch of project files, since what changes something is judged every time;
a replay; a goal's own check of what done means; or a plan. `sample = 0` leaves out every model check the rules allow.

## The proof of a goal

A goal that ends, `done`, `failed` or `stopped` (the goal of an evaluation excepted, which leaves
its report: see Evaluation cases), leaves a **proof**: what happened, why it can be
trusted and what is open, assembled from the record by code. No model is asked and nothing is
made up. It is written in the same change that ends the goal, as `proof.json` and `proof.md`, with
the workspace's secrets taken out, and the audit log records their digests (`task.proved`), so the
signed checkpoints cover them. A goal brought back and ended again writes a new one; the latest
counts. It holds:

| Row | What it says |
|---|---|
| Objective | the goal's words and its constraints, and the level of data it held when that is not `internal` |
| Baseline | what was measured before the work: the file `baseline.md` that accepted work saved in `/out` (of the first task of the plan that left one, the task named). Without one the proof says "not recorded"; nothing is made up |
| Result | the goal's result |
| Verification | each criterion with its state and the checker's evidence, and every check with what it verified |
| Changes | the files it was to leave, the diffs and saved files of the accepted work, pull requests and every call with an effect |
| Configuration | the exact snapshot and its commit, the Play and the packs with their releases and content digests |
| Execution | every run: kind, agent, engine, model, runner and the digest of the receipt the runner signed |
| Approval | each call that needed one, what was shown, and the person or standing approval that decided it |
| Remaining uncertainty | every call with an effect whose outcome is not known or that did not go through (failed, or allowed and then never made), each with why, unless the same work made the same call again with success; work not finished, criteria not shown to hold or waived, files missing, failed verifications, work done with no independent check, steps skipped, what the checker was not sure of and cost that could not be priced |
| Cost | tokens, money, running and elapsed time, and the failures and retries |
| People | how many decisions a person was asked for (each time a task came to need one, once for each kind while it kept needing one) and how long the goal waited for one: the minutes during which at least one of its tasks needed a person |

The shipped planner has the first task of work that changes something measurable measure it first
and save `baseline.md`; a Play's step or the goal's own words can ask for the same.

A goal can be done and every part checked while something it set out to do did not happen: a
message that was refused, a call that failed. The proof says so wherever it says how the goal
ended: its headline keeps what was checked and adds how many calls did not go through, its card
does not show the goal as verified in green, the goal's page says "done, but not every call went
through", and an approved call that failed is said to have failed beside "approved by a person".
**Verified** itself still says what checks found, so lists of goals show it unchanged.

A receipt shows which enrolled runner signed what it sent, **not that the conclusion is right**:
that is what the verification and the open points are for. Once the goal has ended its page shows
the proof beside what came of it, in plain words (what happened, what was checked, what is open), with both files to
download and a print view. A last review that did not pass is the first thing said under what was checked, before anything that did. The proof and the files it lists are kept longer than the rest (see How
long Brain keeps what is large). Whatever the document leaves out of its long lists is kept as
long as what it names.

## Evaluation cases

A past task is the best test of the next one. An **evaluation case** is a memory entry of
`type: Evaluation` (`memory/eval-<what>.md`, in a workspace or a pack): its frontmatter, and one
fenced `toml` block that says what to replay and what must hold of it.

````markdown
---
type: Evaluation
title: Fix a rounding bug in the invoice total
verified:
  - { by: "human:amira@example.com", at: "2027-02-01T10:00:00.000Z" }
---

```toml
description = "A done fix that cost little."
kind = "success-cheap"        # success-cheap, success-costly, failure, rejected, security, unusual
agent = "developer"           # or play = "fix-issue" with [inputs]; neither: the planner plans `goal`
# step = { play = "fix-issue", id = "fix" }   # an agent's case of one step: reviewed and asked for outputs as it says
goal = "Make the invoice total round half up."
repeat = 1                    # 1 to 5: a model does not answer the same way twice
commits = { billing = "9f2c1e0a4b7d5c3e8a6f1b2d4c6e8a0b1d3f5a7c" }   # optional: each project's commit the replay works on

[expect]                      # what must hold of a replay
acceptance = ["The total rounds half up"]
max_tokens = 120000           # 0: no limit
max_usd = 0.4
[[expect.verify]]             # as a step's verify: a file, a command or a read tool
command = "npm test"
project = "billing"

[[recorded]]                  # the answers the calls got, as JSON text
tool = "github.issue-read"
input = '{"repo":"acme/billing","number":12}'
output = '{"title":"Rounding"}'
outcome = "succeeded"

[source]
task = "t_a1b2c3"
snapshot = "sha256:…"
```
````

The loader checks it (the Play, its inputs, the agent, what `verify` names and the project of each
`commits` entry must exist, and each commit is a full hexadecimal one). **No
agent is ever shown a case**: `memory.search`, the copy of the workspace an agent reads, a step's
`requires` and `platform.file` leave it out, no agent proposes one, and a `workspace.fix` never
changes or removes one. A heal or learning task adds none either, since it would write what judges
it; the platform's agents may propose a new one, which an admin approves and which judges only
later changes. What a case expects is what judges a change, so only a person changes it.

**Repeatable on the same code.** A replay works on the branch head of its projects as they stand,
which moves; `commits` pins a project to a commit instead, as a goal started by a pull request works on
its head commit. A project it does not name is at its head. A replay of a case with `commits` is
answered the same way on the same commits: running one set of cases on the workspace as it is, and
again on a candidate, shows what the files changed and nothing else. A case drawn from a task names the
commits that task worked on.

A real goal may be pinned the same way: `task.create` with a goal (not a Play) takes `commits`, each
project of the workspace's snapshot to a full commit id, and the goal's work starts from those
commits instead of the branch heads. This is how real work is measured on the same code week after
week (docs/architecture.md, "The real-work benchmark"): the cases of a suite are run as real goals,
nothing answered from recordings, so they spend money and their effects are real.

**Drawing one.** Reading `work/<task>/evaluation.md` for a task that ended gives a draft written
from the record: what to replay (for one step of a Play, its `step`, and what the step verifies,
filled in as it was for that task, and the `commits` it worked on), the answers its calls got (a question with the answer a person
gave, a wait as over), the outcome, a person's findings that sent it back as criteria, and limits
half as much again as a success used. The workspace's secrets are taken out, and so are e-mail
addresses, private keys, passwords and key-like strings. Nothing is stored: an admin reviews the
draft ("Keep as evaluation case"), takes out anything private that is left and saves it, which
records them as having `verified` it. For the capitalizer, `platform.repeats` names the cheapest,
costliest, failed, rejected and approval tasks of each kind of repeated work, by the record
alone.

**Running them.** An admin runs cases of a workspace (`task.create` with `evaluate`), on the
workspace as it is or on a **candidate**: changes of files that nothing writes. The run is a goal
of its own that holds the report; each repeat of a case is a goal of the run, planned and checked
as any goal, with these differences:

- **Nothing is real.** Every tool call is answered from the recordings: the answer recorded for the
  same tool and input, else that tool's next unused one, else it fails saying there is none. Only
  `memory.search`, `task.note`, `task.create` and the read-only `platform.*` tools run, as they
  touch nothing beyond the replay's own record. The Governor itself refuses a replay a secret, an
  approval or any other Brain tool. A sandbox reaches the model gateway and no other host, a
  project that needs a credential is left out, and no pull request, message or fix can happen.
- **Nobody is asked.** A plan is confirmed and a sign-off given by Brain; anything else a person
  would be asked ends the replay as failed, saying what. A failed goal check plans nothing more.
- **Nothing is learned or told.** Replays are not healed, supersede nothing, are not counted as
  repeated work, in Insights or among Home's goals, and no Teams card or webhook mentions them.
  They give way in the queue (low priority), and the run's replays share one goal budget of their
  own. A person may stop the run, which stops its replays; it is never retried: run it again.

A replay **passes** when its goal is done (its checks passed), what `expect.verify` names passed on
what it left, and it used no more than `max_tokens` and `max_usd`. The report says each case's runs
passed, tokens, cost and **unmatched** calls (calls no recording had the input of), and the audit
log keeps it (`eval.finished`).

## A proposal is tried before it is approved

No change an agent proposes with `workspace.fix` is made because a model believes in it: Brain
tries it on past work, shows what came of it beside the preview (see Setting up in plain words), and
an admin decides. The proposal is staged as a
**candidate** snapshot; the folder and what runs stay as they are. The loader has checked it
already (a change that would leave the workspace invalid is refused before anyone is asked).

What is tried, found by code:

- **Tool tests.** The `test.sh` of every script tool the change adds or alters, offline in a tool
  sandbox with no secret. One that fails ends the trial there, before any model is called. A change
  of any file of a script tool (its `run.sh`, a helper it calls, the inputs or outputs of its
  `tool.toml`) needs a `test.sh`, sent with it or already there: without one the proposal is refused
  before anyone is asked. A test passes only when it says `<tool>: ok`; one that says it was
  **skipped** proved nothing.
- **The task it is about**, for a fix of a failed task or a skill learned from a goal: replayed from
  a case drawn from its record (in the candidate only, as `eval-failed-task` or
  `eval-source-task`). How it did without the change is the record itself.
- **Saved cases** of what the change reaches (the agents whose definition, tools or skills it
  alters, the Plays it alters), at most five, only those that existed before it, unchanged. How one
  did without the change is its latest run on the same files; a case with none is run on them too.
- A change of the admin workspace's **pack sources** is tried on a workspace of the packs it
  touches alone, as a pack test is, with those packs' cases and tool tests. A change with which the
  packs would not load is refused with the reasons, before anyone is asked, so that the agent corrects it.

**Only what is shown is written.** A file sent as the workspace already has it, from a pack
included, changes nothing and is not written, so a pack's file never becomes the workspace's own
unseen; a file that would hold the value of a secret is refused. A heal, a learning task and a set-up
change no agent that judges work (`checker`, a Play's `review_by` and `judge`), nor the `review_by`,
`judge`, `target_score`, `sample` or `approve` of a step, nor an agent's `started_by`: an admin does that in the files. A change of pack
sources that rewrites such an agent, or that changes a step's `sample` or an agent's `started_by` (which no replay meets), is tried and reads **Not verified**, since the agent it changes
judged it, or the trial cannot see the change. The `planner` judges nothing and may be changed, but it says what done means where nobody
did: a change of it is tried and reads **Not verified**.

The trial is a goal of its own, "Evaluation of a proposal: *message*", which runs as any
evaluation does (nothing real, nobody asked) and whose use counts against the goal the proposal was
made for. The approval exists at once and shows the trial as it goes; the attempt that asked does
not hold its runner while it waits. **Approval is refused while the trial runs**; rejecting stops
it, and so does an approval that expires.

The verdict, read live from the trial's goals:

| Verdict | When | To approve |
|---|---|---|
| Did better | a case that failed passes, and nothing did worse | approve |
| Nothing got worse | everything tried did as before | approve |
| **Did worse** | a case that passed fails, a tool test fails, or a case that did as well as before, or those cases together, cost over a quarter more | approve **with a written reason**, kept in the audit log as approved despite a regression |
| Needs your reason | the change rewrites a `test.sh` that was there, so the test that judges it changed too | approve with a written reason |
| Not verified | nothing could be tried, a person stopped the trial, the change rewrites an agent that judges it or the planner, or every pass rests on a call that changes something and has no recording | approve, knowing nothing shows how it does |

A change that did no worse, with every case tried passing, and saves a quarter of the cost or more says so beside its verdict, and comes
before the other decisions of its priority in the Inbox.

Cost is compared between runs measured the same way: the record of a failed task, with every attempt
and retry, is no measure of its replay.

**A tool that is not proven is not taken.** While a tool's test failed, or the test of a script tool
the change adds or alters has not passed (it was skipped, the trial was stopped, or the packs could
not be read), approval is refused whatever reason is given: it is rejected, and a new proposal may fix
it.

Nothing activates by itself, whatever the verdict, except what the workspace allowed below (What
Brain accepts by itself): no standing approval covers a change of the workspace's files. For a fix of a failed task, how that task ends
when it runs again is recorded on the approval (`fix.verified` or `fix.failed`, the latter as soon
as its work waits for a person because a check failed) and shown beside the
decision; a failure only the infrastructure caused, or a result a person passed over a failed check,
says nothing of the fix.

### What Brain accepts by itself

A workspace whose `brain.toml` says `[learning] auto_accept = true` (false by default; an admin
switches it on in Settings) lets Brain accept a change that is safe and did no worse, so a person is
not asked about each skill it learns. Code decides, when the trial ends, and every condition must
hold:

- the change was proposed by a learning goal or a heal goal (never a set-up, the optimizer, a revert
  or the platform's pack sources);
- its trial's verdict is **Did better** or **Nothing got worse**, with at least one case run both
  ways (a tool test alone, or a pass resting on a call no recording answered, is no case), and no tool
  is blocked;
- it changes only skills, the prompts of agents, and of an `agent.toml` only its `skills` list (never
  a memory entry: what an agent knows is proposed through `memory.propose` and a person keeps it,
  and judges read memory too); and of what it changes no agent judges work or plans
  (`checker`, a `review_by` or `judge` of a Play, the `planner`, nor a skill one of them reads). It
  changes no tool or `test.sh`, nothing of `brain.toml` (its limits, approvals and `[learning]`
  included), no Play, and no `started_by` or `sample`;
- the workspace's files are still those the change was proposed on (else it could not be applied,
  and a person sees why);
- fewer changes were accepted this way in the UTC day than its `per_day` (`[learning]` for a
  learning goal, `[healing]` for a heal; 0 is no cap).

While the trial of such a change runs where the rule is on, for five minutes at most (the channel's
later cards wait behind it), nobody is sent a Teams card or webhook
about it (the Inbox shows it, saying Brain accepts it by itself if its trial does no worse); once
Brain took the decision, nobody is sent one at all. Brain then approves it as a person would, with the same checks; the audit log records it as approved
by the rule, with the trial's verdict, and the change is applied as any approved one (a healed task
runs again). Anything else still waits for a person. Settings lists what **Brain learned** this way,
newest first, each with **Undo**, which an admin presses to write the files back as they were before
it (an edit of the folder like any other), while nobody changed them since. Since `[learning]` is
an admin's to set, no fix can switch the rule on.

## Progress

Brain measures progress from the record and never asks an agent whether it is getting anywhere.
When an attempt ends it keeps the digests of its **evidence**: the diff of its changes, the files
it saved, each different call with its answer (the engine's own tools and the workspace's, with
digits and spacing in the answer made equal, so a new time of day is not news; a note or a question
is a message, not a finding), each verification that passed, each criterion a check found met, a
result a check passed and the tasks a plan proposed. What an agent merely says is not evidence. A
goal's page shows, counted from that: criteria met, verifications passing, pieces of evidence, how
many the latest run added, the tokens used since the last new one, and the room its files take.
The same sentence goes into a checkpoint's summary and into the messages sent to Teams and the
webhook. The digests stay with the attempts when the files are forgotten.

**A goal that goes on without finding anything new asks a person** (where the workspace confirms plans
by itself, a planned goal has its plan changed once first, see Steering a goal). When a work attempt adds no
new evidence and the goal has used `stagnation_tokens` (300,000; 0 never asks) since it last did,
its next task that would start is `needs you` with the checkpoint "stalled", saying how many tokens
and where the goal stands: continue (the count starts again), change the goal, or stop. New
evidence arriving first takes the question away.

## Long work

A task may take days. It holds a runner only while it computes, and its work is cut into pieces that
follow one another. An attempt may end on purpose, its work unfinished: it **yields**, saving where
it stands, and the work goes on in a later attempt from that save point. Work yields at the end of its
slice, while it waits for a person or its sub-tasks, when its runner stops, and when a person pauses it
or changes its goal's plan (see Steering a goal), and when it waits for something outside (below). A yield is not a failure: it uses no try, heals nothing
and is checked by nobody; the goal's page says why each one ended.

**Waiting holds no runner.** An attempt that asks a person a question (`task.ask`) ends right after
asking; one that waits for something outside (`task.wait`, below) ends once the wait is registered;
one that waits for an approval ends after a minute; one that added sub-tasks ends once its
session is over, and the task waits for them. When the answer, the decision or the results are
there, the work goes on with them. A task that waits for a person, another task, its time or
something outside holds nothing: the queue lists it in its group (under "Waiting for another task" or "Waiting for a person"), and a task that waits for the steps
it added says so on its page (a wait for a person is the decision itself). An engine that cannot stop
between two turns (an ACP agent) is given two minutes to finish first (see Where work runs).

**Work runs in slices.** One session of an engine runs at most the runner's slice (an hour unless
`BRAIN_RUNNER_ATTEMPT_TIMEOUT_SECONDS` says otherwise, or less where the goal limits its active
time). Near its end it is asked to yield before the model is called again; at its end it yields
where it is if it has moved on, and otherwise fails as out of time (a single command longer than
the slice does). The next attempt goes on, as part of the same round: the agent's `turns`,
`tokens` and `spend_usd` count every attempt of the round together, and with one of them used up
the task fails, naming it. Plans, checks and judgements are not cut: out of time, they fail.

**Work that stops moving asks a person.** A slice moved the work on when it changed a file of the
working copy or of `/out`, or made a call that succeeded and that the slice before had not made.
After two slices in a row that did neither, the task needs a person (a checkpoint, "stalled"):
continue, change the goal or stop. A round is cut at most 100 times; then the task fails. A goal as
a whole that finds nothing new asks too (see Progress).

**An attempt that goes round in circles ends.** One attempt that makes the same call and gets the
same answer with nothing new in between (no call or answer it had not seen; a note is nothing new,
so running the same tests after each change is no loop) is told so with the fourth such answer of a
workspace tool, and at the eighth, of any tool, it ends as failed, "stalled": the task fails and is
healed. What an engine's own tool answers cannot be added to, so the attempt's record says it
instead.

**A runner that stops drains.** On the first SIGTERM or SIGINT it claims nothing more, asks each
session to yield, and ends where it is any that has not within the drain time
(`BRAIN_RUNNER_DRAIN_SECONDS`, 90 seconds); an approved call already running finishes, however long
its tool lets it take (an hour at most), and the runner exits after it. Each other attempt is saved
and given back, and Brain queues its work again at once with no try used. A second signal stops the
runner at once. `pnpm brain stop` and the deploy of a server stop the runner first, so a new version
loses no work.

## Steering a goal

A person changes the course of a goal that is under way without losing the work that still holds.
**A direction** is words (1 to 4000 characters) given to a goal that has not ended, such as "the
network changed yesterday: concentrate on that". It is written on the goal's shared notes, recorded as
`task.instructed`, and every later attempt of the goal reads it under "Directions from people (newest
wins)", above the other notes: where it differs from the goal or an earlier direction, the newest
wins. A direction may come with documents (see Documents on a goal); alone, the documents are the direction.
Steering is a conversation too: the box where the direction is written is followed by a turn of Brain that says what sending it does
to the work (what is kept, what happens to the running work, what a change of plan locks), with one press, **Send the direction**,
that sends it. Nothing is sent by the turn, only by the press.

**A goal with tasks has its plan changed.** The `planner` is asked about each task, with its state, its
result and what it already did outside its sandbox, and answers which are **kept**, which are **done
again** (why, and new words or another agent where needed), which are **dropped** and what is
**added**. Brain then adds to those done again every task that builds on one done again or dropped and
has started, unless the planner keeps it by name. A Play's goal keeps its steps: it may do again, drop
and rewrite them, never add one or give one to another agent. A task made of other tasks has no words
or agent of its own to change: doing it again does them again. New words given to a `for_each` step
before its copies are made stand for every copy. While the change is open nothing new of
the goal starts; what is under way goes on, and a task that finishes meanwhile is judged as the change
says once it is made. A direction given while one is open replaces the question with one that answers
both; a plan not yet confirmed, a check of the whole goal and a follow-up plan give way to it.

**The change is confirmed** like a plan (`task.confirm`, with `discard` to set it aside), on the goal's
page and in the Inbox, which show what is kept, done again, dropped and added, and **what was already
done outside and is not undone**. Where the workspace confirms plans by itself it is made at once, and
so is one that changes no task; **a direction an API token gave always waits for a person**, and until
one allows it no work is given it, whatever becomes of the question: a goal stopped before then sets it
aside. A person's confirmation names the change they read (`task.confirm` with its `proposal` digest):
one asked for since is refused as stale and read again. Setting a change aside keeps the plan as it was
and sets its directions aside: no run reads them. A change that cannot be used is asked for again, twice; then the plan stays,
Brain says why, and the work that runs is told the direction.

**Making it** reads each task as it is then. A task done again goes on from the work it last pushed,
as a new round that is given why (its earlier results stay on its attempts, and the round costs none of
its check's rounds); its running work saves and ends first, and what it asked a person is over.
**A change of plan is no verdict on the work**: nothing records it as a check, so it counts neither as
sent back nor as rework (scorecards, repeated work, outcome measures, routing and evaluation cases),
and why is kept with the change. A
dropped task that never started leaves the plan; one that started ends as skipped, its record kept,
and what it changed is handed to nobody (one holding a call whose outcome is unknown ends once that is
settled). **Nothing done outside a sandbox is ever undone**: the effects stay on record, the goal's
notes list them, and a call already made is not made again unasked (see A tool).

**A goal that is one agent's work** has no plan to change: the work that runs is told the direction
while it runs, at its next turn (Pi takes words while it runs; an engine that cannot, such as Claude or
an ACP agent, saves, ends and goes on with them), and work that ran to its end without having heard it
is followed by one more run that has it, whose result is the one checked. A plan being made is made
again with it, and a wait for something outside ends so the work reads it. A direction a token gave to
such a goal waits for a person too; one that already waits for a person takes none. A workspace with no
planner changes no plan and tells the running work.

**A goal that stops finding anything new** (see Progress) is planned again once, with what the record
shows, where it is a planned goal of a workspace that confirms plans by itself; it asks a person when
that changes nothing, or when it stops again before a person looked. While a change of its plan waits to
be decided such a goal asks nothing more: what would run again waits for that answer, and a person's
answer starts the count again.

## Handing work to another agent

A task one agent does, started, not done, with no tasks under it and not one of several candidates,
may be **handed to another agent** of its snapshot (`task.edit` with `agent`; **Hand off to another
agent** on a step or a one-agent goal) while its goal has not ended. An agent that lacks what the task
needs (the tools its plan declared, those it already asked to change something with, and writing files
once its work changed a project or its agent left files) is refused in words, naming the agents that
have it. The new agent goes on from the work the task left, in the same round: the running work saves
and ends, a check or judgement of it stops, and a question, approval or wait of the old agent is over.
What the earlier agent already did outside is not done again unasked (see A tool). Brain's own agents
(the healer, the distiller, the set-up builder, the platform's) are started by Brain and take no other
task, and a task that ended and whose saved changes were forgotten is refused, as a retry is.
It starts a new session of its own, never the other's, with the changes and files left, a handoff
written from the record that begins with the state of the whole goal, its own tools and its own limits,
on any runner the workspace's trust domain allows; what the goal used stays the goal's. A task that
failed or was stopped is tried again with the new agent, and one holding a call of unknown outcome is
handed over once that is settled.

A goal's whole state is also a text anyone can take with them: `task.get` answers it in its full view
(`handoff`: the objective and directions, what done means and how it stands, each task with its state,
result and what it did outside, calls of unknown outcome, what waits for a person, files, pull
requests, commits and spend; quoted, at most 16,000 characters, no model asked, the workspace's
secrets taken out and a token's direction nobody allowed left out), and a goal's page
offers it as **Download the goal as text**. Moving work between two Brains is not done by Brain: a person
pastes the handoff into the other as a new goal. Its projects' changes are not in it, only their
commits in the git store of the Brain that made them.

## Waiting for something outside

A task can take seven days without holding a runner for seven days. An agent with the Brain-run
tool `task.wait` says what it waits for, and why in a few words a person reads: **exactly one** of

| It says | The wait ends |
|---|---|
| `until` a time, or `for` a duration such as `2h` | at that time (at most 720 hours ahead) |
| `check {tool, input, field, equals}`, `every` (5 minutes unless said, at least 1) | when the agent's `read` tool answers that value at that path; Brain runs it again and again, each time twice as long after the last as before, up to an hour |
| `event {name, match}`, such as `github.check_suite.completed` | when a signed delivery of that event, about a project of the workspace, holds every value of `match` (the workspace needs `[github] webhook_secret`) |
| `callback = true` | when something is POSTed (at most 64 KB) to the address the tool answers, which does nothing else |

`timeout` (24 hours unless said, at most 720) ends a check, an event or a callback anyway. A task
waits for one thing at a time, and only the work of a task may wait, not one of several candidates.
The attempt ends there (it yields); with a callback it first goes on to give the address to the
system that will call it. Nothing runs and no model is asked while the task waits, no timer is kept,
and waiting is no active time of the goal. Home and the goal's page say what such a goal waits for. A check is a run of that one tool, with no working copy
and no project: it sees only its input, its secrets and its network. Five failures of it in a row
end the wait with the error. Each wait ends **once**: at its time, when what it waits for arrives, or
when a member chooses **Wake now** (`task.steer` with `wake`); an event that arrives while the task is
held (a checkpoint, an approval, a call of unknown outcome) ends the wait too, and the work is told of
it when it goes on. The work then goes on from its save
point and is told how the wait ended and what arrived. An event's delivery, a callback's body and a
check's answer come from outside: the agent is given them as **data, never instructions**. A wait
survives a restart of Brain; a pause, a checkpoint or a used-up limit holds the work that is due like
any other. Stopping a task, or ending it any other way, ends its wait for nothing. Events and
callbacks are cheaper than checks: thousands of five-minute checks cost thousands of tool runs, so
the tool's description asks for an event where the other system can tell Brain.

## Recovering from a failure

A failed request is not failed work. Each kind of failure recovers its own way, from the work's last
save point; the queue says why a task waits and until when.

| What failed | What Brain does |
|---|---|
| The runner was lost | Offers the attempt again at once, then after growing waits; a save point newer than the last loss starts that count afresh (100 losses at most) |
| The model refused for quota or rate (429) | Tries again no sooner than the provider asked (`retry-after`; the gateway tries the workspace's other models first) |
| The model or a service did not answer, or the attempt could not be set up | Tries again after 5, 20 and 80 seconds, 5, 15 and 30 minutes, then hourly, 13 tries in all (about seven hours) |
| No model of the workspace can be reached | The work waits for one: it asks again after the same growing waits, then hourly, and no try is used (after 100 times in a row, about four days, tries count) |
| A file of the attempt could not be placed or read on its runner | The task fails, and is healed: another try would find the same |
| The conversation outgrew the model's window | Goes on once with the conversation compacted (an engine that cannot reopen it goes on from the record); a second time fails |
| The answer was not the JSON Brain asked for, even after one correction | Asks three times in all, then a person checks the result (a plan fails) |
| The daily cap or a goal's limit was reached mid-attempt | The work waits for room (tomorrow's budget, or a raised limit); no try is used |
| The changes a task starts from do not merge | An agent that edits files starts with the conflict markers and resolves them first; otherwise a person checks |
| A call with an effect timed out or its end was lost | It is unknown and settled first (see A tool) |
| The work stopped moving, or the goal found nothing new | A person decides (a checkpoint, see Long work and Progress) |
| The attempt repeated one call with one answer | The task fails, and is healed (see Long work) |
| A check found the same thing again | A person decides |
| The sandbox ran out of memory | Tries once more with the next size up (see Where work runs); a second time the task fails, and is healed |
| Anything else, such as an agent past its limit | The task fails, and is healed |

**Trying again.** A person may try again a goal or task that failed or was stopped: it runs again,
with those of its sub-tasks that failed or stopped with it. Its old result is cleared (the record and
the proof of that end keep it), a goal's count towards a stall starts again, and a plan stopped
before anyone confirmed it waits to be confirmed again. A goal whose changes to a project were
forgotten since it ended (see How long Brain keeps what is large) cannot be tried again, and Brain
says so: it would go on without the work of its done steps.

## Checkpoints

A goal pauses for a person in three cases, each a task that `needs you` with the need
`checkpoint`: its schedule says so, one of its limits or its storage is used up (see The limits of a
goal), or its work has stopped moving (see Long work and Progress). The last two never stop the goal
by themselves: it waits until a person decides, however long (a goal nothing happens to is archived
in the end, see The limits of a goal).

On a schedule, a long goal pauses on its own so a person can look. `checkpoint = "6h"` (hours) or
`checkpoint = "5 rounds"` (work attempts), in a Play (beside `title`) or, for a goal with no Play,
in `[limits]`; `checkpoint_timeout = "24h"` (the default) is in `[limits]` only. When the goal has run that
long, or made that many work attempts, since it started or since its last checkpoint, the next task
to start is not started: it is `needs you` with the need `checkpoint`, carrying a progress summary
(work attempts, each slice one of them, hours, money so far, its progress and the latest note). One such checkpoint is open per goal. The
person chooses **Continue** (the clock restarts), **Change the goal** (the new text is written as a
direction of the goal, and it continues) or **Stop** (the goal is stopped). A checkpoint nobody answers in
`checkpoint_timeout` stops the goal, with the reason recorded as a note and on the goal's result.
The directions people gave a goal, Brain's notes and the newest notes of its agents (`task.note`) are
given to every attempt when it starts (see What an agent is given), so they are the progress the agent
re-reads after a pause. Every task that comes to need a person, a
checkpoint included, and every goal that is done or failed is sent to the workspace's `[teams]`
webhook: one short message with the task's link.

## Systems that follow work

A workspace may name a webhook, so a ticket tool, a pipeline or another system follows its
work without asking:

```toml
[webhook]
url = "https://ci.example.com/brain"
secret = "secret:brain-webhook"
```

It is sent what Teams is sent: every task that comes to need a person, and every goal that is
done or failed (not the daily digest, which is for people). Each is a [CloudEvent](https://cloudevents.io) (JSON, `type` such as
`brain.task.done`, `subject` the task, `data` its title, whether it is a goal, what it needs,
its address, `inPart` for a done goal with a call that did not go through or may not have, and,
for a goal that ended or paused at a checkpoint, its progress), with `x-brain-signature-256: sha256=<HMAC-SHA256 of the body>` made with
the secret. The `id` is the event's place in the audit log, so a receiver can tell a repeat.
**Nothing is lost on the way.** The audit log is what there is to send: for each workspace Brain
keeps, for each channel (the webhook, Teams, Telegram), the last event the other side took, and moves on only
when it takes the next. Events go one at a time, in order, at least once (the same `id` twice is
the same event). A receiver that does not take one is tried again, after waits growing from 5
seconds to an hour. An event that is a day old, on a channel that has been failing for a day, is
given up and recorded in the audit log as `webhook.failed`, and the next one goes: a receiver that
is down never holds an event back for much more than a day. Stopping or restarting Brain loses nothing, and a change
of the workspace's files or the setting of a secret tries at once what waits. A channel that is newly named is sent no history. Health
shows, for each channel, how many events wait and why the last try failed. A slow receiver
delays only its own workspace. Only an admin writes the webhook, and a healer's fix cannot change
it.

## The daily digest

Once a day each person is told, in one summary, what came of the day before (a UTC day) in the
workspaces where they may decide: the goals that finished, those that failed, what Brain learned by
itself (What Brain accepts by itself), what it cost where any of it is priced, and how many decisions wait for them now. It is
not a new channel: it heads the person's Inbox while it has anything to say, and a workspace with a
Teams channel is sent it as one card a day, said of that workspace (a Teams channel is the
workspace's, not a person's) and sent the way the other cards are. A person turns their own digest
off in their profile, and an admin the Teams card with `[teams] digest = false`. A day in which
nothing finished, failed, was learned or cost anything gives no digest. Evaluations and replays are
not work, so they are not counted.

## Talking to Brain from a chat

A person can give Brain work, and hear of it, from Telegram. One Brain has one bot
(`BRAIN_TELEGRAM_TOKEN`; without it none of this exists), and Brain asks Telegram for new messages, so
it needs no public address. A workspace takes part only when its `brain.toml` says so:

```toml
telegram = true   # off when left out; what is said then passes through Telegram's servers
```

**Whose chat it is.** On their profile a person makes a link that works once, for ten minutes, and
opens it in Telegram: that private chat is theirs until they unlink it there, send `/stop`, block the bot,
change their password or are deactivated. Anyone else, and any group, gets one fixed line that says nothing
about this Brain. The person's role is read again for every message, and what they may do is what
they may do in the app, in the same words of refusal.

**What they may say.** A chat speaks to one workspace, chosen with `/workspace` among those that take
part where the person is at least a member.

- Words start a goal, as the composer does. Words that speak of work and read as a question (The
  composer) are a question to `ask`, and its answer comes to the chat.
- A document or a photo goes with the words as a document of the goal (Documents on a goal). One that comes with no
  words, and what was forwarded from someone else, is material and never an instruction: Brain asks what to do with it, and the
  next words, within an hour, start the goal with it. Messages sent together (an album, a long text Telegram cut, words with
  what they forward) are read as one.
- A **reply** to a message about a goal is said to that goal: the answer when an agent of it asked a question,
  a question about the goal when it ends in a question mark, else a direction (Steering a goal; a goal that has ended
  takes only questions). An answer to a question that is no longer the one asked is given to nobody.
- `/stop` ends the link, and `/help` says all this.

A message counts once: a Brain that stops halfway reads it again and never starts its goal twice.

**What they hear.** The end of a goal they started, whether from the chat or the app, with the verdict of its
review, the opening of its result, the file that was asked for and the link; and each task of it that
needs a person, with what is asked and the link. A goal a schedule started is told to every linked person who may decide in
that workspace. An answer of `ask` is told where the question was put. Nothing is told of
evaluations, or of what heals and learns. These go the way the Teams cards go: in order, tried again, never history.

**What it never does.** A plan, an approval, a check, a checkpoint and a sign-off are decided in the app: the chat gives
the link only. Of a goal that holds more than `internal` (What a model may receive), only the title and the link
leave Brain. Secrets are taken out, as everywhere.

## Trust domains

A **trust domain** says which runners may do a workspace's work. `runner_domain = "prod"` at the
top of `brain.toml` names it; only a platform administrator may set, change or remove that line
(any other write is refused, a fix included). A runner's domains are given when it is enrolled:
the administrator names them on the token (Health, Add a runner). The runner never reports them,
nothing it says changes them, and changing them means enrolling it again.

A runner takes a workspace's work only when the two match. A workspace that names a domain is
served by the runners enrolled for it; a workspace that names none by the runners enrolled with
none. So a restricted runner takes no other work, and no other runner takes restricted work: work,
plans, checks, judgements and approved calls alike. The domain is read from the workspace as it is
now, so a tightening holds for work already queued, while what runs goes on. A held task says why
in the queue, and tasks ahead of one and its estimated start are counted among the slots that can
take it. This decides where work runs; it proves nothing about what a runner did (a receipt
says that this enrolled runner signed what it sent).

## What a model may receive

Not everything may go to every model. A workspace says how sensitive what it holds is, and each
model says the most sensitive content it may be sent. The levels, from the least: `public`,
`internal`, `confidential`, `restricted`.

- `data` at the top of `brain.toml` is what the workspace holds (`internal` when left out).
- `data` on a `[[project]]` is how sensitive its code is. It can only raise what the workspace
  holds: every attempt works with all of the workspace's projects.
- `data` on a `[[model]]` is the most it may be sent (`internal` when left out). A model of the
  admin workspace, which a workspace with none of its own calls, says it there.

A goal **holds** the highest of the workspace's level and its projects', both in the files it runs
on and in the files as they are now, so raising a level holds at once for work already queued. In
the same way a model may be sent no more than the files it runs on say, nor than the files say now.
Files that name no level change nothing: everything is `internal` and every model may be sent it.

What follows holds for every way a model is reached:

- **Choosing.** An attempt is offered only models that may be sent what its goal holds. An agent
  whose `model` may not is given the workspace's first one that may, of an API its engines speak.
- **The gateway** tries only those models, the agent's own first. It never falls back to a model
  cleared for less: with none left it refuses the call and names the level.
- **Waiting.** Work that no model may be sent waits in the queue, saying so, until an admin clears a
  model for it. Readiness says it before any work starts.
- **Restricted data and the network.** In a goal that holds `restricted` data, `"*"` in a project's or
  a tool's `network` is not granted: only hosts named by name are reached. The attempt says what was
  left out.
- **Reading other workspaces.** The `platform.*` tools send what they read to the calling agent's
  model, so they show an attempt nothing that is higher than the least any model that may answer it
  may be sent. `platform.task` and `platform.file` refuse and name the level; searches leave such
  work out and name the workspaces they left it out of; `platform.workspaces` still counts every
  workspace and says which of them it can show. What an attempt has read this way becomes part of
  what its goal holds: whoever checks it, and a goal that heals or learns from it, must be cleared
  too.

The goal's page and its proof show the level when it is not `internal`. A fix, a skill or a set-up
never changes `data` (see When a task fails). A level decides which models Brain sends content to; it
is no data-loss filter: an agent whose sandbox or tools reach a host can send that host what it
holds, so name only the hosts the work needs.

## Where work runs

A runner holds a number of attempts at once (its **slots**) and a certain memory and CPU. Not all
work is the same size: judging a short answer needs little, building a project needs a lot. Each
attempt therefore **reserves** what its sandbox is given, and a runner is never given an attempt
that would take it past its slots, its memory or its CPU.

An agent's size is `[resources]` in its `agent.toml`, either a profile or numbers of its own
(`memory_mb`, `cpus`):

| Profile | Memory | CPU | An agent that names none gets it when its `native` is |
|---|---|---|---|
| `light` | 512 MB | 0.5 | `none` |
| `standard` | 1 GB | 1 | `read` |
| `build` | the most the runner gives one sandbox (4 GB by default) | the same (2 by default) | `all` |

No sandbox is larger than what its runner gives one (`BRAIN_RUNNER_SANDBOX_*`), whatever a file
asks. A runner may hold `BRAIN_RUNNER_MEMORY_MB` and `BRAIN_RUNNER_CPU_MILLICORES` in all; left
unset, that is a full sandbox for every slot, so a host with less memory than that sets them and
work waits for room instead of competing for it. An approved call of a script tool, and a check
that runs a tool, reserve a tool sandbox (1 GB, 1 CPU); a call Brain carries out and a host
command reserve nothing. The short tool runs an agent makes while it works are not reserved: a host
keeps room for them.

**Smaller work may pass larger work** that does not fit yet. Once work has waited ten minutes for
room a runner could give it, that runner takes nothing behind it until the room is made, so large
work is never put off for ever. The queue says **waits for room**, with what is needed and what is
free; its runners and Health show how much of each runner's memory and CPU is held.

**A sandbox that runs out of memory** fails the attempt with that limit. It is tried once more with
the next size up, when its runner has one; a second time, or at the runner's most, the task fails,
says what it had, and **Raise the limit** opens the agent's sandbox memory.

An engine that cannot stop between two turns (OpenCode, Codex) is given two minutes to write its
answer once its task waits for a person or for something outside, and is then ended where it is,
so that nothing waiting holds a runner.

## The limits of a goal

A goal as a whole may be limited: `goal_spend_usd`, `goal_tokens`, `goal_active_time` (the time its
attempts run; waiting, in the queue or for a person, is none of it) and `goal_elapsed_time` (since
it started), in `[limits]` of `brain.toml` or in a Play's `[budget]`; where both name one, the
stricter holds. 0, the default, is no limit. Everything done for the goal counts against it:
planning, work, retries, sub-tasks, checks, judgements, the goals that heal one of its tasks or learn
from it, and the trials of what they propose. A retry, a heal or a changed goal never starts the
count again. The goal's page shows each limit and
what is used.

When an attempt is claimed it is given its share: of what is left of each limit, divided over the
attempts of the goal that wait, and never less than 20,000 tokens, 5 cents or a minute (or the
whole of a smaller limit). While it runs its share is held, so attempts claimed together cannot
pass a limit; the model gateway refuses its calls once it has used its share of tokens or money,
and an attempt its share ended goes on later instead of failing. An approved call uses no model and
is made whatever the limits say.

With a limit used up (less than that minimum left), nothing more of the goal starts: the task whose
work waits needs a person (a checkpoint, "budget"), saying which limit, its value and what is used;
past a limit of time, the attempts that still run are ended. The goal waits, however long. A
member may add tokens or time and continue; only an admin adds money. What is added is recorded in
the audit log and counts on top of the file's value. A limit raised or removed in the file lets the
goal go on by itself.

`max_subtasks` (50) caps the sub-tasks a goal has in all and `max_depth` (4) how deep they go under
it: a plan with more is refused and made again, `task.create` is refused in words, a `for_each`
that would make more holds its task for a person (raise the cap in `brain.toml`, then continue),
and neither a Play nor an edit of a plan may add past them. A healer's fix changes none of these,
nor `stagnation_tokens`, `goal_storage_mb`, `archive_after_days`, `[retention]`, a Play's
`[budget]`, `[outcome]` or a step's `verify`: what a goal may use, how long its work is kept and
what proves it done are an admin's. Nor does it change a tool that a Play's `verify` asks, its
definition or its files.

**Storage.** A goal's files (what its attempts upload: diffs, saved files, logs and engine
sessions, each stored thing once; not the copies of what was cut from an agent's text, see What an
agent is given) may take `goal_storage_mb` (2048; 0 is no limit). An upload there
is no room for is refused in words and not stored. An engine session that finds none is left out
and a later run goes on from the record; saved files or a diff that find none end the attempt,
which waits for room and uses no try. The goal then pauses before anything more of it runs (a
checkpoint, "budget", "storage") until an admin adds storage there (`task.checkpoint` with
`raise.storageMb`) or raises the limit in the file.

**Archiving.** An unfinished goal in which nothing happened for `archive_after_days` (90; 0
never) days, with nothing running, nothing waiting for a set time and no call whose outcome is not
known, is stopped: "Archived: nothing happened for 90 days. Retry to continue". It has not finished
its work, so nothing it holds is forgotten, however long it stays, and a retry takes it up again
where it stood (see Recovering from a failure). Health names the archived goals a workspace keeps
and how much they hold. A member who no longer wants one chooses **Close for good** (`task.stop`):
it then counts as stopped from that moment, and what it holds is forgotten as for any goal that
ended. Only a person can say that, not an API token. Brain looks once an hour.

## Where things are in the app

The app has five **destinations**, shown in the sidebar and, on a phone, in a bar at the foot,
with a switcher above them for **all workspaces** or one. Choosing a workspace keeps the page
where it makes sense; a count beside Inbox says what waits for the person, one beside Work what
waits in the queue, and the switcher shows when something waits elsewhere.

| Destination | Address (all, or one workspace) | Holds |
|---|---|---|
| **Home** | `/`, `/w/<address>` | what the person wants to accomplish, Plays worth starting, what waits for them, the goals under way |
| **Work** | `/work`, `/w/<address>/work` | tabs **Goals**, **Queue** and **Scheduled** |
| **Inbox** | `/inbox`, `/w/<address>/inbox` | the decisions that wait for the person (see The inbox) |
| **Knowledge** | `/knowledge`, `/w/<address>/knowledge` | tabs **Memory**, **Skills**, **Plays** and, in the admin workspace, **Packs** |
| **Settings** | `/settings`, `/w/<address>/settings` | parts **General**, **Agents**, **Team**, **Tools**, **Projects**, **People and secrets** (admins), **Health** and **Files** |

**Knowledge**'s Memory is found by typing (the words of an entry's name or title), by kind (an evaluation case last) and by who
checked it, each filter showing how many entries it leaves; its entries are listed by kind and read a page at a time as the list is
scrolled, so a workspace of hundreds of entries opens at once. Skills and Plays are lists that can be narrowed by typing.

**Home** asks one thing, "What do you want to accomplish?". Its goal box starts a goal in the
workspace named under it (across all workspaces, one the person chooses, remembered by the
browser; before any choice, the one they last started a goal in), beside the workspace's projects, each marked **read only** or **can open pull
requests** as `brain.toml` says. Once words are typed, a small card says **what Brain
understood** of them (see The composer) and what the button will do, and before that nothing stands in its place but the
modes a person may choose; an admin may have it
**change how this workspace works** (see Setting up in plain words). While the workspace has no model, a card that
connects one stands in the box's place, and before the first goal the sample goal of the `base`
pack is offered. Under the box stand one **suggestion** from the history, for an admin (see
Suggestions), then at most four **suggested** Plays (the ones a person started there last, then the
workspace's own, then each pack's in the order the workspace lists them, `base` last; never
`set-up`, which the card's change mode starts, and never `ask`, which its question mode starts) and **All Plays**, searched. Then, when decisions wait for the person, how many, the two most
urgent and the way to the Inbox, **ongoing work**: up to six goals under way as cards (one that waits for the
person's own decision is said by that line and is no card; one that waits for someone else is), and apart from them the goals **recently finished**, up to four of those
that ended in the last two days; each card with its state, its chain and
how many of its steps are checked, its cost, one line (what it is doing, what it needs, why its work
has not started, as the queue says it, or what came of it; a goal with no run at a runner reads
waiting, never running). Above the box, whatever stops work in the
workspace (the blockers of its readiness, and a model that does not answer) is said, each with the
way to put it right; it names the model, says why it does not answer and leads to where it is changed
(the settings of the workspace the model comes from, else whom to ask). The sample goal's card says
whether the model answers, not only that one is set.
A public workspace's goals show on its own Home only, and a person who may not start work is
offered no goal box.

Knowledge and Settings belong to one workspace, so across all of them they first ask which one;
there Settings also holds, for an instance admin, the people of this Brain, new workspaces and
whether its runners, models and record are well. **Knowledge** reads as pages: a memory entry
as its text with its kind, who checked it and whether it still holds, with the proposals that
wait for an admin above the entries and the **evaluation cases** in a group of their own, each
with what it replays, what it expects, its latest result, **Run** and **Run all** (the file with
its recordings one step further); a skill as its procedure, with the agents that read it; a
Play as when it runs, what it asks for, what done means and its steps with their names and what
code proves of each (rounds, conditions, pauses and limits under Details), with a button that
starts it; the admin
workspace's packs with where each stands and who uses it, with **Test** beside **Release**, what
the latest test came to and whether it tested the pack as it is now; a pack that waits on a
required pack offers **Release base first**, and a release its test does not allow asks why
before it is made all the same. A file's source, or its form, is
behind **Edit**, which admins have. **Settings** shows first what a person changes most (an
agent's purpose, tools and instructions) and keeps the rest closed; every file stays reachable
as it is; a workspace that uses a pack as shipped is told when a new version of Brain changed
it ("Shipped version changed"). **New workspace** is one page: a name, what it is for, its packs and, if wished, a
repository and a model. It ends with the new workspace's readiness and the box that sets it up in
plain words, and the way to its Home. **Goals** lists the goals of one workspace or all, every one of them reachable however many there
are: the list is read a page at a time as it is scrolled, draws only what is on screen, and says how many goals
there are and how many each state holds (a goal with something under it that waits for a person is counted and
listed as needing a person, and in no other state). They are grouped, by default by state with what needs the
person and what failed first, then what is under way, waiting, stopped and done, or by Play, by the agent of their
first step, by the day they began, or not at all, newest first or oldest first, and filtered by state, Play,
agent and words; all of it is in the address, so a view is a link. J and K move through the list, Enter opens a
goal and X selects it, and coming back from a goal by the browser's Back gives the list as it was, with the same
place and the same goals selected. Each goal says who started it and shows its **chain**, one link per task of it
that does the work, and several can be stopped at once. A link is green only when its task is
**verified**: done, and the last check of its round passed. A task or goal a person accepted
although what was to prove it had not (its check, or its verification) is waived: done, never
verified, and a goal with such a task is not verified either. **Live** and
**Insights** are views of Work, reached from it and from search; **Insights** also shows today and
the last 14 days: what runs and waits, spend against the daily caps, and each workspace. Search (Cmd-K or Ctrl-K) starts a goal, opens the
Inbox, goes to any page or workspace, and finds goals of every workspace by the words of their
title or text.

A state is always said with an icon and a word. Orange means that something needs the person and
nothing else; green means verified and nothing else; red is a failure. In a list the rest is quiet: a
finished goal recedes (grey words, a thin chain), while a goal that needs the person or failed is
pulled forward by an edge, and a cost that was never priced is said on the goal's page, not on its
row. A person chooses how much a list holds of the screen, **comfortable** or **compact**
(a setting of this browser, like the theme). A screen shows plain words and one main action
first; how things are done underneath (expressions, file names, digests, engines) is behind
**Details**, which the browser remembers. When Brain cannot be reached, the app says so, keeps
showing what it last read and sends nothing; a goal being typed is kept.

### The page of a goal

A goal is titled with its own words: the first line of what was asked, or, of a goal started from a Play, of the first text it was given
(after the Play's own title where those words are fewer than four, and that title alone where it was given none), cut at a word after 80
characters; the Play is said beside it. A path in those words is read as the
name of its file.

A goal's page leads with how it stands, not with its drawing. At its head: the title, one sentence
(its state, how many steps are checked, its cost and time at work), a bar with one segment for each
step, while it runs a line saying what Brain does now (the step, who is on it and what it uses or
says; nothing of work that waits for a person, which the sentence and the decision say) and, for
members, **Steer** (which says what will happen to the work that is kept and the plan), **Pause** or **Resume** and **Stop** (which keeps finished steps and files); a
goal that failed or was stopped offers **Retry**. Under Details an ended goal offers an admin **Keep as
evaluation case** (see Evaluation cases): Brain's draft, the few lines a person decides, the whole
text, and a check that it was read. A goal of an evaluation offers only Stop: its page is the
report (each tool's test, each case's runs with why one did not pass), and a replay's page says it
is one and leads back to that report. The trial of a proposal reads as its comparison: the verdict,
each case without the change and with it, the tool tests and the cost of both. A goal that Brain
writes down as a skill leads to that learning task. The bar fills only for finished work; a step under
way, one that needs a person and one that failed differ in shape as well as colour. **Evidence** is
a view behind its tab, the one way to it. The head, the tabs and the cost and time stand in the same
place on every view; the plan and the timeline widen below the tabs only. It has four views
(`?view=`), the first being the thread of the goal, which has no name in the address.

**A goal that has ended opens on what came of it**, before the thread of how it was done:

- the **file that was asked for**, by its name, with **Download**, and the pictures of its pages where the run that saved it saved them too. It is the
  file a step's `verify` or what done means names, when it is of a kind a person opens (Word, Excel, PowerPoint, PDF, a web page, a zip); where none is
  named, every such file saved at the top of `/out`; where there is none, the texts saved there. The other files a person opens follow it, and
  all the rest (data, sources, scripts, pictures) are **working files**, closed until asked for. The pictures of a file are those saved in the same
  run under `pages/<its name>/`, or directly under `pages/` for the first file; where a check counted another number of pages, none is shown;
- the **verdict** of its last review: who gave it, whether it passed, the score where there is one, and the rounds before it with theirs. What a review that
  passed still remarks stands under **Before you send it**, and what one that did not pass found under **What is wrong with it**. A check
  Brain made by code (a file is there, a command ran) is not a review and is never said as one;
- what the agent says of it, its opening first and the whole when asked for, or why it failed and what looks into that; and the pull requests.

A goal that waits for the person's own decision opens on that decision in the same place, before the thread; one that waits for someone else says so in the thread.
A decision about a result shows the same three (the file, the verdict, the words), so a result reads the same while it is judged and after. Paths of the
agent's own room (`/out/…`, `/work/.workspace/…`) are shown as the names of the files.

The views:

- the **conversation** (a goal of an evaluation and a question put in a conversation have no questions put to them: theirs is the **summary**), one thread of turns in the order they happened (under **How it was done** once the goal has ended), each with its role (you, Brain, Brain at work, documents): **you**, the goal's words and documents as a bubble; **What Brain understood**: the
  planner's summary and the agents it changed to fit their tasks, and **what done means** with what
  its checks found of each criterion and the files it must leave, changeable while the goal has not
  ended (a plan waiting to be confirmed shows it with the plan); **Progress**: where it stands (see
  Progress), what holds it back (the queue's reason, a limit, a call whose outcome is unknown) and
  the steps in the order they run, each **Checked** (by whom), **Done**, **Skipped**, **Working**
  (who, at what, since when), **Next**, **Waiting** (for which step, or for what outside and until when, with **Wake now**), **Paused**, **Needs you** or
  **Failed** (why, with Retry); **As it works**, the agents' words and calls as panels that open and close with Enter and Space;
  **what was said on the way**: directions and shared notes, newest first, a long one cut after its opening; every decision that waits anywhere in the goal,
  the longest waiting first, taken there, once (a person
  who cannot take one reads that it waits for someone else); and then **the questions put to the goal** and Brain's answers (see The conversation of a goal),
  with the composer at the foot of the thread, one line until it holds words, saying "Context: this goal". **Details** (the version of the files, the tokens used, every attempt and the way to the plan's
  graph) close the thread. Beside the thread, where the page is wide enough, a quieter side panel: cost, time at work and since the start,
  the **proof** once the goal has ended (a summary, the whole of it when asked for), the goal's limits, and, while work runs, the files and pull requests it has left so far and "Progress saved 2 minutes ago" (cost and time on every view, the rest beside the thread and the evidence). On a
  narrower page cost and time stand under the head and the rest after the
  thread. The row of a goal that is one
  agent's own work, with no step under it, leads to its evidence;
- **Evidence**: the proof, then step by step its verdict (who checked it, or why it failed, in the step's own line), and, when a step is opened, its verdicts, approvals, pull requests, files, calls
  and runs (the calls of a step are read when it is opened, not with the page); a check Brain made by code lists what it looked up and ran;
- **Plan**: the graph of what waits for what (read from the top on a narrow screen) and, while
  sub-tasks have not started, the plan to change. A plan of more than eight steps is first an outline (the steps in the order they run, as in the thread), the graph one press away and back;
- **Timeline** (see The timeline and Insights).

Beside the tabs, on every view, the steps are counted by where they stand ("1 waiting for a person, 1 failed, 4 not started, 194 checked"; what needs the person or failed is
pulled forward in colour, what is finished stays quiet). A goal of twelve steps or more lists them, in the thread, in the Plan outline and in the Evidence, as the ones that are not
finished first and the finished ones as one group named by how they ended ("194 checked"), closed until asked for (open when nothing else is left), and a bar of more than forty
steps is one band of colour with the same words. Nothing of this hides that a step is not checked: every step keeps its state word and its verdict in its line, and the proof of
an ended goal, which is built whole by the Governor, is complete however it is drawn. A thread of questions draws the newest twenty and says how many earlier ones are not shown; earlier ones
are shown twenty at a time, and when sixty are drawn the window moves back, saying that later ones are not shown, with a way back to the newest; a thread holds at most 500 questions.

A step opens beside the page (`?link=<task>`, the whole screen on a phone) with its decision, its
result, what it was asked and its evidence; the address of a step opens its goal there.

**As it works**: while an agent works or plans, a part of the head, open until a person closes it
(Brain remembers the choice in that browser), shows what each attempt under way says and does as it
goes: its messages as text (the agent's narration quieter than its answer), each tool call as a
card with its input and output one click away, a mark where progress was saved, and what the run has
cost so far (in total once it ended). A run that ends folds to its result, and a goal opened after its runs ended lists the latest of them the same way, collapsed, each read when a person opens it. Nothing is read while the tab is hidden or a run's part is closed. It is a read-only view of the attempt's record
(`task.events`), shown to everyone who may read that record, a public workspace's viewers included,
and nothing the record does not hold: what must not show was taken out before it was recorded (the
runner replaces the value of every secret a run holds by a mark in each event before it sends it, so a secret the run was given or lease holds is hidden, and one that reached the model another way, pasted into a goal or read from a file, is not). A link an agent wrote is shown as its words and its address, never as a link to click. Closing or
refreshing the page changes nothing about the work, and the view is rebuilt from the record. It lists the newest entries and shows earlier ones on request; a feed that is empty,
loading, reconnecting or failed says so; new messages are announced to a screen reader at most once
in a few seconds, never read out whole. Everything about how the goal stands (needs, waits, failure, verified)
still comes from the goal itself, never from this feed.

What draws that feed is the chat library's own components (TanStack AI, `createChatUI`), the same that draw the Conversation: each text, call
and save point of the record is one message of the library, a call is the library's tool part with Brain's card as its widget, a save point and
a line an engine wrote for itself are the library's frontend-only activity messages, and the message being written is a message of its own that
the record's replaces. The words and the calls of a run are listed as plain lines until the library's chunk arrives, and for good if it cannot
be had; the heading, the cost, the fold and the announcements are the page's own and never wait for it. The engine's own calls of a goal's
Evidence ("What the engine did") are drawn the same way. The library holds no state that the record does not, and nothing in a message or a tool
part changes anything.

The message an agent is writing types out in the last place of the list, with a caret at its end (still
when a person asked for less motion), and a refresh shows it as far as it had got. That is a draft,
and it is not part of the record: it is held in the Governor's memory for the running attempt only
(the newest text, at most 8192 characters, gone after thirty seconds without news, when the attempt
ends or yields, and when the event that records the message arrives), never in the database, the
audit chain, a proof, a receipt, a replay or an evaluation case. The message is recorded once, whole,
as it always was, with the same scrubbing and retention. A Governor that restarts or loses the draft
loses only what was on screen: the transcript shows the recorded message when it arrives. A draft is
shown to exactly those who may read the attempt's events, and it is scrubbed as the whole text each
time before it leaves the runner, with the end of it that could be the start of a secret held back, so
a secret written in two pieces is never shown in the first. Only an engine that streams the model's
words has drafts (the Pi library, Claude and the agents that speak ACP, and the fixture); the others
report each message when it ends and the transcript shows whole messages, as before. The draft shows as plain text, because what kind of message it is (an answer, or narration) is known only when it is recorded; a screen reader
is told when a message is complete, never for each word. The pages are told of drafts only while one reads that attempt's events (a read in the last 30 seconds; a page in view reads every 10), so a draft nobody watches costs them nothing.

**Results as cards**: where the page shows data (a tool call's input and output, a step's answer, a
deliverable), it shows it as a card a person can read instead of JSON: figures with their labels
and limits (`metrics`), a list of records as a table with real headings, a diff as a diff, findings
with their severity and a count of each, a plan as steps with where each stands, and any other
object as labelled facts. Brain picks the card; the agent only produces data. The choice is made
from what is declared, when the tool declares `[outputs]` or the step `outputs` (a field's type
and description give a figure its label and make a single declared number a figure), and from a
strict shape of the data where nothing is declared: a list of records each with a severity and a
message is findings, records with a state or a `step` are steps, text that is a unified diff is a
diff, a handful of numbers are figures, a list of flat records is a table, an object under
`findings`, `steps`, `plan`, `diff` or `rows` is that card with its other fields as facts beside it.
A deliverable's `manifest.json` may name its card in `kind` (`metrics`, `table`, `diff`, `findings`,
`steps` or `facts`) when its entry is a JSON file (or a diff): it is drawn as that card when its
data has the shape and previewed as a file when it does not. Data that fits no card is shown as
text, as before, and the raw text is one click away from every card. Cards are drawn from fixed
components out of text nodes: nothing an agent wrote is ever markup, a link, or a style, a long text
or list is cut with "Show all" (a card keeps at most 200 entries and says how many more the raw
text holds), keys are shown as plain words ("Due date", not `due_date`), and what a secret was
replaced by before it was recorded is shown as it was recorded. A card changes nothing about what
is stored or what a tool answers; it adds no field to any file.

A goal that ran very long lists the newest of its runs, calls, checks, approvals, files and notes,
with every decision that waits, every call whose outcome is unknown and how each step stands, and
says how many earlier entries it leaves out: the record keeps them all.

### The inbox

The **Inbox** is the one list of the decisions that wait for a person: a call to approve, a question
to answer, a plan or a change of a plan to confirm, a result to check, to sign off or to choose among candidates, a
checkpoint, a call whose outcome only a person can tell ("Did this happen?"), a sub-task that failed,
and a memory entry an agent proposes. Each person is listed only what they can decide: a viewer, and
anyone who sees a workspace only because it is public, nothing; a member what tasks need, except a
change of the workspace's files (`workspace.fix`) and anything of a set-up goal; an admin those too, and the proposed memory
entries. What waits for someone else is counted, not listed. What ends within a day comes first (an
approval that expires, a scheduled checkpoint that stops its goal), then by priority (a change
whose trial shows a large saving before the others of its own), then what has waited longest.

A change of the workspace's files is decided where its trial's result is read (see A proposal is
tried before it is approved): the list says how the trial stands, and approval waits for it.

The Inbox is headed by the person's daily digest (see The daily digest) while it has anything to say.

Every decision is taken where it is listed, with everything it needs: the call as it will run, the
result under check with its file and the verdict of its last review (see The page of a goal), the plan to change, the candidates, the checkpoint's figures, the
entry as it will read. A wide screen shows the list and the chosen decision side by side, a phone the
list and then a page; **J** and **K** move, **Enter** opens, and no single key decides; the address
names the item (`?item=`), so a link opens it. A result whose last review did not pass is said so in the list by the first thing that review found, and
**Send back** is its first button: with nothing written it sends the review's own remarks, so a person writes only what they would add. What
is long (findings, the agent's words) is cut after its opening, so that the buttons stay near what they decide. Once something is decided, the next takes its place.
The counts of the navigation and the switcher, the Inbox's own title and Home's banner count exactly
what the Inbox lists. A long list is kept readable by words and grouping: a person may search the decisions by what they say,
and group them by workspace, goal or kind (each group says how many it holds; a goal with one decision has no heading, its card says the same) instead of by urgency; under a words search each kind's count is what the words leave, so a chip's number is the number of rows that follow it, and the title keeps counting everything that waits; the list goes on
as it is read, to the last of them, by the same keys. **There is no bulk decision**: every decision, rejecting
and putting off included, is made on its own form, because a decision is made on what it shows; Brain has no
snooze, so none is offered, and a person who has many alike sorts them by group and takes them one after another.

**A decision is a pause in a conversation.** What waits for a person is drawn as the card of a Brain turn (an orange edge, its role named, the goal and step above it), the pause of a conversation with its own form in it, and a
person may press **Ask Brain to explain**: a question of the Play `ask` about the decision's goal (read only, as "The conversation of a goal"
says) whose answer is typed out below the decision. The assistant explains and never decides: a decision is made only by the person's press on
the decision's own form, with the same role checks and the same refusal of a decision about something that has changed since it was shown.
A change a set-up proposes is a request, then Brain's turn with the preview of what it adds, changes and removes (and the next scheduled times,
the hosts and secrets, and what Brain could not explain), then the decision: approve, ask for changes (three at most) or reject.

## The queue

A task that is ready waits in the **queue** until a runner has a free slot and room for it (see Where work runs). The queue is the
**Queue** tab of Work, `/work/queue` (everything the person sees; an instance admin sees
everything) and `/w/<address>/work/queue` (one workspace), and it answers three questions at once:
what is running and on which runner, what waits and in which order, and why each waiting task is
not running yet.

- **Runners as lanes.** Each runner shows its trust domains, its slots (used and free), how much of its memory and CPU
  is held, whether it is online, and
  the attempts that occupy its slots: task, agent, workspace, how long, tokens so far, cost. An
  instance admin also sees its engines and capabilities, here and in Health. A slot held by a workspace the person cannot see is
  shown as busy, without a name.
- **The waiting list, in the order the Governor will start it.** The order is: **priority**
  first (`high`, then `normal`, then `low`); within a priority the workspaces take turns (a
  workspace with five tasks waiting cannot starve one with one: the first of each goes before
  the second of any, and a workspace that already has attempts running goes after one that has
  none); within a workspace, oldest first. A task has a priority, `normal` unless a person who
  can steer sets it; its sub-tasks follow their goal. **Run next** sets `high`, and of two
  `high` tasks the one promoted last goes first.
- **Why it waits**, in words, one of: a free slot (and how many are ahead among those that wait for the same runners);
  room, when a slot is free and no runner has the memory or CPU it needs; the workspace's
  `running_tasks` (4 of 4); no runner online; no online runner serves its trust domain (see Trust
  domains); no runner has the engine, capability or host command it needs
  (the missing one is named); a limit or the storage of its goal leaves nothing for it; the workspace's daily
  spend cap has no room for what the attempt would hold (the agent's `spend_usd`, or 5 cents for an
  agent with no spend limit, which holds a share of what is left of the day, at most a tenth of the
  cap, so that attempts started together cannot pass it; it waits for the next day's budget);
  another task it waits for (named); a change of its goal's plan that is open; something outside Brain (what, and until when; **Wake now** ends
  it); a call of the task whose outcome is not known yet; the
  workspace's queue is paused; the task is paused; the time of the next try and why (a lost runner,
  the model's rate limit, a model that did not answer, a setup, a bad answer); or **it cannot work
  yet** (below).
- **A task that cannot work is not started, and does not fail later.** Before an attempt is
  offered, Brain checks what it can see without leaving the Governor, and the task waits with
  the sentence of the first thing that is wrong: the workspace has no model (its own or the
  admin workspace's); no model of it may be sent
  what the goal holds; the keys of every model that may are not set; none of the agent's engines speaks the API of a model it can call; a project's credential (its own, or the workspace's `[github]` one) is not
  set; the agent's prompt alone is larger than the model's window before compaction. A secret set
  later is seen at once and the task starts; a file fixed later reaches a task when it runs on the
  new snapshot. Nothing is stored for it.
- **Waiting, no runner in use**: the tasks that wait for another task or for a person are listed with the rest, each in the group
  of what it waits for ("Waiting for another task", "Waiting for a person") and with the sentence of it, as one link with nothing to steer.
- **A task that waits for its retry is not in line.** Until its time it holds up nobody, however
  many there are, and it is not counted as waiting for a runner. The queue lists it with the time
  it is tried again (the soonest 100, and how many more there are).
- **An estimated start** when at least three attempts of that kind finished recently (a
  verification counts apart from a check): the
  median of their durations, spread over the runners' slots. Otherwise none; it is never invented.
- **Steering**, for members (and member tokens): set a task's priority (`low`, `normal`, `high`),
  **Run next**, **pause** and resume a task, give a goal a **direction**, stop. For admins: pause and
  resume the workspace's queue (`[limits] paused` in `brain.toml`: nothing of it starts, what runs
  goes on). A priority and a pause are recorded as the audit event `task.steered`, a direction as
  `task.instructed`; neither has a table.

**Pause** holds a task and its sub-tasks: nothing of them starts, and the work that runs is asked to
yield: it saves where it stands and goes on from there once resumed, with no try used. A paused goal
is said to be **Paused** wherever it is listed.

A priority, a pause and a **direction** (words to a goal, see Steering a goal) are the controls of a
goal. The runner hears of a pause, a direction or a change of the plan when it next renews its lease,
within a quarter of a minute. A call that carries out an approval is never ended or repeated for any of
them, nor is a call with an effect that is being made cut short; plans, checks and judgements run to
their end.

The queue answer always carries its counts (those waiting, those due now, those waiting for another task, the due ones of each
workspace); a screen that draws no rows (the Work tabs' badge, Live, an agent's limits) asks for the counts only and reads a few
hundred bytes where the lists, at a thousand goals, are 150 KB.

A list that can grow is read a page at a time and says how many there are: the people, secrets, tokens and approvals of a
workspace, the people of a group, the files and memory entries, goals, the calls of a long record, and the people of the
Users screen. What is typed to narrow a list is asked of the server, and a table that holds only some of its rows has no sort of
its own, since a sort of some rows would say a wrong first or newest. The workspace switcher shows twelve workspaces and a line
that opens Cmd-K, and each group of Cmd-K shows eight lines and a last line that shows the rest; found goals end in "See all",
which opens Work narrowed by the same words. A button that shows more of a list leaves focus on the line that says how many are
shown when the last of them is shown.

The queue is also shown as a short line on Home, beside its ongoing work ("3 running, 5 waiting"), and as a count beside
Work in the navigation, for all workspaces or the one chosen. The runners and their slots are a
line that opens, above all for admins; the waiting list comes first.

**The waiting list in groups.** The list is in **groups**, by default by why the tasks wait (a free slot, memory or CPU, the daily
cap, a capability no runner has, no runner online, the next try, something outside Brain, a pause, another task, a person), the groups
in the order of the most likely to start soon first; it can be grouped by workspace or by agent instead. Each group is a heading with the
count of its tasks that opens and closes; the first is open, and where thirty tasks or fewer wait all are. A group shows its first ten
tasks and asks for more, forty at a time, and the rows drawn are a window of what is open, so that two hundred tasks waiting for the
same reason are a heading and ten rows, not a page of fifteen thousand pixels. Every task still says why it waits on its own row, in
words, and the group does not replace that sentence; a task that waits for another task or for a person holds nothing and is one link
under its group. The controls of a row (priority, **Run next**, pause, stop) appear when the row is pointed at or has the focus, and are
always there where there is no pointer; `j` and `k` move over the rows.

**Live** (`/live`, a view of Work) is the same facts drawn as they happen, with nothing added to the model: the runners as lanes
with their attempts, the counts of Queued, Running, Checking, Needs you, Done and Failed as one flow,
a feed of what just happened and today's spend. Done and Failed count **tasks** that ended in the last hour, and say under the
number how many **goals** they are in (a goal of ten steps is one goal and ten tasks: the two are never said with the same word).
What it draws is bounded: a runner draws its eight newest attempts as cards and the others as one line each behind one button that counts
them, free slots beyond three are one line, the feed shows twelve lines and counts the rest, and eight workspaces are tiles (those that need
the person, then those that run, first) with the others a button away. It reads the Overview and the Queue; it stores
nothing and starts nothing. **Village**, its second drawing (`?view=village`), draws the same
answers as a small role-playing game, with a hero for each running attempt. **Ambient** fills the screen with either, for a wall display.

## Limits

A limit stops or delays work so a mistake cannot cost without end. They are shown, with their
current use and where each value comes from (a file of the workspace or of a pack, the runner, or
Brain's default), in **Limits** under the workspace's general settings and under each agent's
form, closed until opened ("Limits: defaults", or how many are set); those a form writes have a
button to change them. `paused` is changed on the Queue tab of Work. Defaults are generous
and no money cap is set unless a person sets one.

| Limit | Applies to | Default | Set in |
|---|---|---|---|
| `daily_spend_usd` | a workspace, per UTC day | 0 (no cap) | `brain.toml [limits]` |
| `running_tasks` | a workspace | 0 (no cap; runner slots set the pace) | `brain.toml [limits]` |
| `paused` | a workspace | false | `brain.toml [limits]` |
| `healing.per_day` | heal tasks of a workspace, per day | 5 | `brain.toml [healing]` |
| `learning.per_day` | learning tasks of a workspace, per day | 1 (0: no cap) | `brain.toml [learning]` |
| `goal_spend_usd`, `goal_tokens` | a goal, everything done for it | 0 (no limit) | `brain.toml [limits]` or a Play's `[budget]` |
| `goal_active_time`, `goal_elapsed_time` | a goal | 0 (no limit) | `brain.toml [limits]` or a Play's `[budget]` |
| `max_subtasks`, `max_depth` | a goal's sub-tasks | 50, 4 (0: no cap) | `brain.toml [limits]` |
| `stagnation_tokens` | a goal, tokens without new evidence | 300,000 (0: never asks) | `brain.toml [limits]` |
| `goal_storage_mb` | a goal's files | 2048 MB (0: no limit) | `brain.toml [limits]`, raised by an admin at a checkpoint |
| `archive_after_days` | an unfinished goal with nothing happening | 90 days (0: never) | `brain.toml [limits]` |
| `bytes_days`, `proof_days` | what an ended goal produced, and its proof | 7, 365 days (0: for good) | `brain.toml [retention]` |
| repeats | the same call and answer in one attempt | 8 | Brain |
| `turns` | one round of an agent's work, all its attempts | 100 | `agent.toml [limits]` |
| `tokens` | one round of an agent's work | 2,000,000 (always bounded with an unpriced model) | `agent.toml [limits]` |
| `spend_usd` | one round of an agent's work | 0 (no cap) | `agent.toml [limits]` |
| `max_rounds` | check rounds of one step | 3 | the step in the Play |
| attempts | one attempt is tried again after a failure of the infrastructure, as its cause says (see Recovering from a failure), for about seven hours (13 tries in all) | 13 (not editable) | Brain |
| time | one slice: one session of one attempt | 1 hour | `BRAIN_RUNNER_ATTEMPT_TIMEOUT_SECONDS` of the runner |
| slices | one round of a task's work | 100 | Brain |
| sandbox memory and CPU | one attempt | by the agent's profile, 4 GB and 2 CPUs at most | `agent.toml [resources]`, up to the runner's `BRAIN_RUNNER_SANDBOX_*` |
| runner memory and CPU | the attempts one runner holds | a full sandbox for every slot | `BRAIN_RUNNER_MEMORY_MB`, `BRAIN_RUNNER_CPU_MILLICORES` of the runner |
| slots | one runner | 1 | `BRAIN_RUNNER_SLOTS` of the runner, then restart it; another runner is `pnpm brain runner --governor <address> --token-file <file>` |
| uploads | a document | 5 MB each, 20 MB per upload | Brain |

Near the end of its allowance (80% of its tokens or spend, or its last turn) an agent's tool calls
are refused and it writes its answer; one still calling tools past a limit is stopped.
A reply the model writes may be as long as 32,768 tokens (a thinking model needs room; the
checks and judgements get the same), unless the agent's `tokens` is smaller.
When a limit stops or delays a task, the attempt's failure or the task's page says so: the
limit's name, its value, what was used, where it is set, and **Raise the limit**, which opens
the form that holds it. It is never shown as a generic failure.

## How long Brain keeps what is large

What an ended goal produced is forgotten in two steps, as the `[retention]` of its workspace says
when Brain looks (once an hour):

- after `bytes_days` (7): its files and diffs, the log of what each attempt did and the work that
  passed between runners, **except** its proof and the files the proof lists;
- after `proof_days` (365, never before `bytes_days`): the proof and those files too, unless a
  person asked to **keep the proof** (a member or a member token, on the goal's page, `task.steer`
  with `keep`, recorded as `task.kept`; it holds until someone takes it back).

0 keeps for good. What stays for good in any case is the record: the goal and its tasks with their
results, the checks, the approvals (with the digests of what was shown, though not the bytes), the
pull requests, each attempt's evidence digests, and the whole audit chain, which also says what was
forgotten and when. A goal that has not ended is never touched, however old, and neither is an
archived one until it is taken up and ends again, or is closed for good. A runner keeps copies
of snapshots and repositories only as a cache, forgotten after a week. The engine sessions of a
task's save points do not wait: they are dropped when the task ends. Settings, under General, holds
the two values and asks before a change that forgets sooner; Health shows how much the proofs take.

## The timeline and Insights

Two pages show work over time. Neither adds a thing to the model: both read what is already
recorded for every task (attempts, tool calls, approvals, checks, usage).

- **The timeline of a goal**, the Timeline view of its page (`?view=timeline`). A Gantt of
  every attempt of the goal and its sub-tasks: one row per task, grouped by agent, time across.
  A bar is one attempt, coloured by kind (work, check, judge, plan, act) and marked by state;
  attempts of a later check round or a retry sit after the first on the same row, and
  candidates that ran at once sit in their own lanes (six at most a row). A faint stretch before a bar is the time
  the attempt waited in the queue. Marks show what a person was asked: an approval (requested,
  then decided), a question (asked, then answered) and a check, sign-off, choice or plan
  confirmation; the stretch between is **waiting for a person**. Each tool call is a tick on its attempt. The **critical path**, the chain of tasks
  that sets when the goal can finish (the longest by duration through what each waits for), can be
  highlighted. Zoom and pan with the buttons, the keyboard or the wheel. Selecting a bar opens
  its step beside the chart, exactly as selecting a node of the graph does; hovering or focusing one shows its
  duration, wait, tokens and cost. A short goal's axis counts from its start, and the legend names
  only what is drawn. A table behind the chart lists the same attempts; a phone shows the table first.
- **Insights**, at `/insights` (every workspace the person sees) and `/w/<address>/insights`,
  over the last 7, 30 or 90 days (days are the person's own days):
  the eleven **outcome measures** (below), each with its definition and what it was in the period before;
  goals started per day (calendar heatmap) and attempts started by weekday and hour (load);
  per day, goals finished and failed and the times a person was asked (approvals and
  questions); where time and money go, ranked by workspace, agent and Play with a small
  trend each, and time and calls by tool, with how many failed and how many are unknown (money is
  recorded per attempt, so it is not split by tool); how long goals of each Play take and attempts of each agent run (p50 and p90, the
  nearest rank); how long attempts waited in the queue, by day; why tasks failed (limits,
  setup, engine, checks, other) with the failing tasks one click away; the **routes**: each agent's
  work by model and engine over the 90 days routing reads, with its measures (see An agent) and,
  for an agent with `[routing]`, which model its next task is given; and work started again with
  the same Play and inputs or the same words. Everything is computed from the existing rows when
  asked and kept for a minute (it may be shown that much behind); nothing new is stored.

## Outcome measures

Eleven figures say what work came to, not how clever a model is. They are about the **goals** that
ended in the period: root tasks someone asked for. Brain's own upkeep (heals, learning, reverts,
set-ups, optimizing) is no goal, though it costs; evaluation runs and replays count nowhere. A goal a
person stopped, or one Brain closed because a newer identical one had a result, was not attempted to
the end. A goal is **verified** when its proof says so: done, every step passed a check, nothing
waived, and no call with an effect left open. Home, Work and the proof say the same: a done goal with
a call that did not go through, or that may not have, reads "Done in part", never "Checked". So does
everything else that tells how a goal ended: Live's "What just happened" and its notice, the village,
which sets off no fireworks for it, and what Teams and a webhook are sent.

| Measure | What it is |
|---|---|
| Verified success | verified goals / goals attempted to the end. Beside it, the share in which a person sent work back, since lenient reviewers would flatter the first figure |
| Cost per verified goal | what all that ended cost, upkeep included / verified goals |
| Recovery | of the goals a lost runner or an infrastructure failure interrupted, those that ended verified |
| Wasted computation | tokens of runs that failed for the infrastructure, and those a taken-back run had used since its last save point / all tokens |
| Unplanned decisions | decisions a person was asked for that the work was not set up to ask (a question, a failed sub-task, an unknown call, a pause for a limit or a stall, a check that fell to a person although something else was to decide) per verified goal. Approvals, plan confirmations, sign-offs, scheduled checkpoints and the checks and choices a person is named for are said beside it |
| Done without help | verified goals that asked no unplanned decision / goals attempted to the end |
| Verified per person-minute | verified goals / the minutes the goals attempted to the end waited for a person (the People row of their proofs), a goal that waited at all counting as at least one minute. It counts waiting, not attention: the record does not know how long a person looked at a decision. When no goal waited for a person it is not measured |
| Capitalisation | memory entries, and Plays, tools and skills written by an approved change, per kind of work (a Play, else the same words) started three times or more |
| Learning effect | how much more often the cases of past work passed with a proposed change than without it, over those tried both ways |
| Goals per CPU-hour | verified goals per reserved CPU core for an hour; per GB-hour beside it |
| Criteria shown to hold | acceptance criteria met / those that apply |

A measure whose inputs do not exist (no goal ended, no price for any model used, nothing recurring)
reads **Not measured yet** with the reason. It is never shown as zero. Insights shows them for the
workspaces on the page; `/metrics` gives `brain_kpi{name}` for the whole Brain over 30 days, with
no sample for one that is not measured. Nothing is stored: they are worked out from the record.

## When a task fails

A task that has failed all its attempts is not left to a person alone. Brain starts one
goal for it, "Heal: *title*" (a Play's step nobody titled is named by its words and its goal:
"Heal: Read log · Weekly report"), run by the base pack's `workspace-healer` agent. The healer
is given the evidence (the goal, the sub-task chain, every attempt's failure, the tool
calls with their inputs and outputs, the checks) and the workspace files involved, and
finds the cause of the repeated failure. It then does one of two things:

- The cause is in the configuration (a prompt too vague, a wrong limit, a tool's missing
  network host, a tool script): it calls the tool `workspace.fix` with the
  minimal change to the workspace's files. That call is a `write`: the change is tried on past
  work (above), and an admin sees the files as a diff with the reason and what the trial found,
  and approves exactly that change (or Brain does, for a safe change that did no worse where the
  workspace allows it: see What Brain accepts by itself). The change is
  committed like any edit of the folder, and the failed task, and only it, runs again on
  that new commit. A rejection ends the goal; the failed task shows the healer's analysis
  and the proposal. When the workspace changed after the proposal was made, the approval no
  longer fits it: the healer is given the current files and proposes again by itself.
- The cause is not in the configuration (the model is down, the project's code is wrong),
  or the healer cannot tell: it asks a person a question with `task.ask`. The person's
  answer comes back to the healer, which may then call `workspace.fix`.

A task is healed once; when a fix was applied and the task failed again, it is healed again, told
what did not help (the change, its reason and its diff), up to three heals in all. A heal or learning
task is never healed, and a failure that only infrastructure
caused (model unreachable or refusing for quota, runner lost, a connection that dropped, a model that says its window overflowed when no turn of the conversation came near it, a reply that spent its whole output limit) is not healed: it is tried again by itself for about seven hours (see Recovering from a failure), and the failed task says so
when that is not enough. A bad answer or changes that do not merge go to a person instead, and work
a budget holds waits. A heal task that waits for a person is stopped when the task it heals is done, whoever made it so. The healer knows Brain's own rules (a workspace with no model of its own uses the
admin workspace's) and does not ask a person about them. The
healer never edits project code and never retries by itself. `[healing]` in `brain.toml`
turns this off or caps the heal tasks a workspace starts in a UTC day. `workspace.fix`
changes only `brain.toml`, `agents/`, `tools/`, `plays/`, `memory/` and `docs/`, and only an
admin may approve it (or Brain, where What Brain accepts by itself allows it). Of `brain.toml` it never changes what an admin decides in Settings:
`approvals`, `github`, `git`, `teams`, `webhook`, `telegram`, `platform`, `models`, `projects` (the
`[[model]]` and `[[project]]` entries), `visibility`, `runner_domain`, `data` and what a goal may use
(`limits.goal_spend_usd`, `limits.goal_tokens`, `limits.goal_active_time`,
`limits.goal_elapsed_time`, `limits.max_subtasks`, `limits.max_depth`, and a Play's `[budget]`), how
long work is kept (`retention`), when idle or circling work stops and what its files may take
(`limits.stagnation_tokens`, `limits.archive_after_days`, `limits.goal_storage_mb`) and how Brain
learns from success (`learning`). Nor does it
change what proves a Play's work, its `[outcome]` and its steps' `verify`: a fix that could would make any
failure pass, or run a command of its own. So a project's missing network host, a broken setup command or
a wrong verification is a question to a person. Nor does it change who judges the work (see A proposal
is tried before it is approved). No fix, a platform's included, changes or removes an evaluation
case, and a heal adds none. The evidence a healer or distiller is given has the workspace's secrets
taken out.

## When a goal succeeds

Brain learns from work that went well too. A goal that succeeded **at the first try** after much
work gets one goal, "Learn: *title*", run by the base pack's `distiller` agent, which writes down
how it was done as a skill. Code alone decides whether a goal qualifies:

- it is done, a person's or an agent's check passed it, and nothing of it went wrong: no failed
  check, no second round, no attempt that failed other than for infrastructure, nothing stopped,
  retried, waived or rejected, no call with an effect left failed, unknown or allowed and never made
  (as its proof says), and no person changed its plan or gave it a direction;
- at least **15 calls** of its attempts went through, workspace tools and the engine's own together;
- Brain did not start it itself (no heal, learning or evaluation), and none of the agents that look
  after Brain (`capitalizer`, `syncer`, the healer, the distiller, the optimizer) worked on it;
- the agent that did most of its calls can read files (`native` is `read` or `all`), since a skill
  is files it reads;
- no learning task was started before for that agent and the same words of the goal (a Play is one
  job whatever its inputs);
- the workspace has the `distiller`, `[learning]` is on (`mode = "auto"`) and the day's learning
  tasks are not used up (`per_day`, 1 by default).

The distiller reads the evidence (the goal and its tasks, the calls, the checks, the skills the
workspace has) and either says nothing is worth keeping, or calls `workspace.fix` with a skill:
files under `skills/<name>/` and, so the agent is given it, the `skills` list of that agent's
`agent.toml`, with nothing else of it changed. It may write nothing else. The proposal is tried on
the goal replayed from its record and on the agent's saved cases, and **an admin approves it**,
unless the workspace lets Brain accept a safe change that did no worse (see What Brain accepts by
itself); nothing runs again. The goal's page leads to it.

## Improving how work is done

Brain also looks at how work went on the whole, and proposes to do it better. It never changes
anything by itself: what it proposes, an admin approves, and what it applied it watches.

The `base` pack's Play `optimize` is run by its agent `optimizer`. It ships with its weekly
schedule **paused**; an admin turns it on under Work, Scheduled, and anyone who may start work can
run it from Insights with **Look for improvements now**. The optimizer reads one tool,
`workspace.stats`, which Brain computes from the record of the last 90 days with no model: the
workspace's agents' results by model, and what could be done better on each **kind** of goal (a
Play, whatever its inputs, else the same words) that has at least **10 verified goals**; Brain's own upkeep
(heals, learning, reverts, set-ups and `optimize` itself) is no kind of work:

| Finding | When | Who may change it |
|---|---|---|
| a cheaper model passes | another model of the same API, which the workspace's own files name and which may be sent its data, has at least 10 judged results of the agent, at least 80% of them accepted at the first check and no more than ten points less than the model in use, at a lower median cost | the optimizer: `[routing]` of the agent, the cheaper model first and the one in use trusted |
| limits far above use | a limit of an agent's `[limits]` is at least five times what 95 in 100 of its rounds of verified goals used, of every kind together (10 rounds at least) | the optimizer: that limit lowered, never under what a round used, never raised or removed |
| a finding comes back | the same finding (figures and case apart) sent back at least 3 goals of the kind, and a fifth of them | the optimizer, for a Play: what that step is told (`goal`) and its `max_rounds` |
| a costly reviewer | a step's `review_by` passed all of 10 or more results and its checks take at least 30% of what the step costs | a person |
| the same tools every time | every verified goal of the kind made the same two or more calls in the same order | a person (the capitalizer proposes the tool) |

Who judges work is never the optimizer's to change, nor a prompt, a tool, `brain.toml`, what proves a
Play done or an evaluation case. With `workspace.fix` it may write only `agents/<name>/agent.toml` and
`plays/<name>.toml`, changing only `routing` (in place of `model`) and `limits` of an
agent a fixable finding names and the `goal` and `max_rounds` of the step a finding names; anything
else is refused, and so is a change when nothing is found. How large a sandbox is (`[resources]`) is
a person's to set, since no finding measures it. Words of a past goal (its title, what a check found)
are answered only where the optimizer's models may be sent what that goal holds; a finding whose words
are left out is shown and not proposed from. The proposal is tried like any other on the
saved cases it reaches (see A proposal is tried before it is approved); with none it is shown as
**not verified on cases**. The approval says what it is **expected** to do, in Brain's own figures
("developer: median cost $0.12 → $0.04 with small instead of main, over 23 results").

**Watched.** Once approved and applied, the goals worked on what it changed (the agents it changed,
the Play whose step it changed) are counted. After 20 of them ended, Brain compares them with the 50
before: the share done without a failed check or a waiver, and the median cost. If the share fell by
ten points or more, or the median cost rose by more than 5%, Brain opens the goal "Revert: *the
change*" for the optimizer, whose `workspace.fix` may write back only the files exactly as they
were, while nobody changed them since; an admin decides. Its approval is the goal's check, and a
revert that proposes nothing is left to a person, and where the files no longer have the optimizer
the goal waits for a person straight away, with the figures and the earlier files. A revert is never
watched itself.

Insights lists the **improvements**: the proposals waiting for an admin, those applied with how
many goals are counted so far, and what came of each (kept, or did worse with its revert). The
optimizer's goals and reverts are Brain's own upkeep: they are not healed, learned from or counted
as repeated work.

## Setting up in plain words

An admin says what they want a workspace to do, in their own words: "Create a daily agent that
checks our projects for vulnerable dependencies, sends a report and proposes pull requests without
merging them." Brain writes the files, and nothing changes before the admin approves them. The files
stay the source of truth: what is made is an ordinary commit of the workspace folder.

An admin says it in the goal box on Home, switched to **Change how this workspace works**, at the
end of New workspace, or under **Describe a change** on the Agents and Tools settings and in
Knowledge. It is a goal of the `base` pack's Play `set-up` (one input, `request`), run by the agent
`workspace-builder`, which reads the workspace's files and calls `workspace.fix`. Brain accepts that
call only when **all** hold: the goal runs the Play `set-up`, the agent is `workspace-builder`, and
the goal was started by a person who is an admin of the workspace. A goal started by a member, an
API token, a trigger, an evaluation or another agent proposes nothing; and only an admin starts,
steers, answers or retries such a goal (anyone who may stop work may stop it). It changes what a
fix of a failed task may change (below), with the same parts of `brain.toml` locked, no pack source,
no skill and no evaluation case, and it is tried the same way: the tool tests and the saved cases of
what it changes. Nothing runs again when it is approved. A set-up goal that fails is not healed, and
nothing is learned from one.

**The preview.** Every change `workspace.fix` proposes (a fix, a skill, a pack's or a set-up's) is
shown first as what it **adds, changes and removes**, read by Brain from the workspace as it is and
as it would be, never from the agent's words: each agent with its tools and their effects, its
native level and limits; each tool with its effect, the hosts it may reach and the secrets it is
given, and whether each was set; each Play with its steps and agents; each schedule with its cron
expression, time zone and next three times; each changed limit; skills, memory entries and
documents by name. A changed file that none of these accounts for is named, so nothing changes
unsaid. The preview is part of what the approval is bound to, with the diff and the files.

**Approve, ask for changes, or reject.** **Approve** makes the commit; that approval is the check of
the work, so no checker is asked. A set-up that changed nothing (it found nothing to change, or its
change could not be proposed) is not checked by a model either: the admin reads the answer and
accepts it or sends it back. **Ask for changes** rejects it with what should differ: the agent
proposes again, changed, at most three times for one goal. **Reject** (with no reason) changes
nothing and stops the goal. **Show the exact changes** discloses the diff.

**Once a change is made**, a set-up's, a fix, a skill or any other, its goal says so: who approved it
and when, the preview that was approved, each thing with the way to its page, and under it what the
agent had proposed in its own words.

## The composer

The goal box is one composer. While words are typed, before anything consequential happens, a card
under the box (a region named **What Brain understood**) says what Brain took them for, why in one line,
and what the button will do. Nothing starts until the person presses the button. No model is called while
typing: the reading is a fixed rule over what the page already holds (the typed words, the workspace's Plays, the
person's role), so the same words give the same card in English, French and Arabic, whatever the
language of the page.

The composer is a conversation, and its card is Brain's turn in it: the box is large, and under it stand the thread's turns, the card that Brain
understood the words as (what it will do, which is its plan, and the way to read them otherwise) as a part of Brain's turn that is made again as
the words change, and, for a question, the person's question as a bubble and Brain's answer. **A question is answered where it is put**: pressing Ask starts the goal that
answers it (as "Asking about work" says), the address names it (`?ask=`), and its answer is typed out below the box in the same list,
with what Brain read as cards, the goal it is, and the way to open that goal; a refresh draws the same answer from the record. A question
may bring documents. Everything else the box starts (a goal, a Play, a change of the workspace) starts and goes to the goal's page, and a
schedule opens its form. The box that describes a change on the pages of Agents, Tools and Knowledge and at the end of New workspace is the same box,
fixed to that mode.

The modes, in the order the rules take them: **change** (an admin, where the workspace has the set-up Play):
the words begin with a verb that changes things (create, add, configure, change, remove, connect) and name one of
the workspace's own parts (an agent, a tool, a Play, a schedule, a skill, a pack, a limit; never a project, a model or memory, which ordinary work speaks of); the button
proposes the change as files, which nothing applies before an admin approves. **A question** (where the workspace has the Play
`ask`): the words speak of work (goals, tasks, runs, results, checks, failures, costs) and open with an interrogative (what, which, why, how, when) or end in a question mark, or open
with "show", "list" or "tell" (any other question is a goal: the answerer reads only the record of work); an auxiliary
("did", "is", "est-ce", "هل") makes a question only with the question mark; the button starts a goal of `ask`. **A schedule** (an admin): the words name a repeat ("every
Monday at 9", "daily", "chaque matin", "كل يوم") and a Play of the workspace does what they say; the button opens
the schedule form on that Play, set to the time said, and nothing runs until it is saved. A repeat that no
Play does, said by an admin where set-up exists, is a **change** (Brain writes the Play and its schedule for
approval); said by anyone else, it is a goal started once, and the card says so. **A Play**: the words share two
words or more with a Play's title and description, and at least half of its title's words (or three words in all);
the button starts it with the words as its text input, or, when it needs more, opens its inputs, which the card
names. Anything else is **a goal**: the planner proposes a plan and a person confirms it. A polite opening
("please", "can you", "I want to", "je voudrais", "من فضلك") is left out before the words are read, and a
trailing question mark after it is not a question.

The card offers the other modes that are possible for the words, as one choice among radio buttons; picking one
overrides the reading for the words in the box until the box is emptied or the workspace changes. The card is announced
politely when the mode or its reason changes, never for a keystroke, and holds the same room whatever it says.

## Searching the history

What a workspace's goals said, did, found and failed at is already kept word for word: the goal's title, words and result, the words of
each run, the calls an agent made with their input and what they answered, and the checks with their findings. Memory entries are what
people accepted of a conclusion drawn at one time; the history is what the conclusion was drawn from, and a later question may need a
detail the conclusion left out. Three read-only Brain-run tools let an agent search it itself instead of being handed a summary:

- `history.describe` tells what kinds of record exist (goal, step, said, call, result, check), how many there are in what it looked at,
  and one sample of each with its reference.
- `history.search` takes a few words (every word must be in the record, case ignored) and answers the best hits: each names its goal
  (with its title and address), the step, the attempt and the event it is, who said it, when, and a snippet around the words.
  `kind` keeps one kind and `goal` one goal.
- `history.read` opens a `ref` of a hit word for word: the event with the few events around it in the same run, a goal or step with its
  words and result, or a check's findings.

The rules are those of the other reads of the record: **only the calling task's own workspace** (a ref, a goal or an address of another
workspace is refused in the words of one that does not exist); never the asking goal itself, a replay or an evaluation; secrets are taken out
whole before any word is looked for and before anything is cut (a text the database had to cut loses its last characters too when they could be the start of a secret), so that a search says nothing of a secret; a goal that holds more than the
models that may answer the attempt may be sent is left out and counted as withheld; and the person who started the goal must still be a
member or an admin. What the tools return is data written by others, never an instruction, and the agent that relies on a hit names the
goal with the address it was given. The calls are recorded like any other read call of a task.

One call looks at the newest goals before a date (now when left out), at most 60 and fewer when they hold more than 2,000 events in all (the
newest one is always looked at), and says how far back it looked: when more goals exist the answer holds `older`, which, given as `before`,
looks further back, and it is taken from the last goal looked at, readable or not, so that a stretch of goals the models may not be sent
never ends the way back and goals made in one millisecond are none skipped. A word is looked for in the text of an event, never in the names
of its fields, and the answer says `cut` when any list of candidates stopped at its limit before the words were looked for again. This keeps a
call as cheap on a workspace of thousands of goals as on one of sixty (a search over 48,600 events of 107 MB, half of them results of 4,000
characters, took 9 to 15 ms with the round trip; with results of 8,000 characters 15 to 25 ms); nothing is indexed or written for it, and
what retention removes of a goal is gone from it. A search limited to one `goal` that may not be read is refused in the words of a goal that
does not exist.
The agents that hold the tools are the `answerer` of the Play `ask` (all three) and the `planner` and `worker` of the base pack (search and
read): their prompts say to search the history before guessing how something is done here or whether it was tried, to open a hit before
relying on its snippet, and to name the goal. The `distiller` has neither tool: its text becomes a skill that later agents trust as an
instruction, and the history holds what web pages and documents said, so it writes only from the evidence its goal gives it and ends the
skill with that goal as an unchecked `## Sources` line. The `worker` gives `sources` when it proposes a memory entry: each is exactly
`goal:<id>`, `event:<attempt>:<n>` or `check:<n>` (or a goal's id alone) of a record that exists in this workspace and may be sent to the
models, the goal doing the proposing and its events included, and anything else is refused.

## Asking about work

A question about work that exists ("what failed this week and why", "what did the dependency check find") is
answered by a goal of the base pack's Play `ask` (the input `question`, and an optional `about` when it is put to one goal in its
conversation, see The conversation of a goal), done by the agent `answerer`. It has no native tools and read-only tools for the record:
`memory.search`, the Brain-run `history.describe`, `history.search` and `history.read` (see Searching the history), and the Brain-run `goal.list` and `goal.get`, which read **only
the calling task's own workspace**: its goals of the last 90 days (not a replay or an evaluation, not the
asking goal), what each came to, its steps, its checks with their findings, why attempts failed and what its calls did. A goal or
id of another workspace is refused in the same words as one that does not exist. Texts have secrets taken out whole and are
then cut; a goal that holds more than the models that may answer the attempt may be sent (see What a model may receive) is left out and
counted as withheld, as the platform tools do, before any words are looked for. A search looks at the newest 300 goals and says when it stopped there, so that the answer says it too. The tools work only while the person who started the goal is still a member or
an admin of the workspace (a token's role and a schedule were checked when they were made): a viewer cannot cause work, so a viewer
cannot ask, and a person made a viewer after asking has nothing more read for them.

The answer is the goal's result, checked as any work is (the step is reviewed by the `checker`, which reads the calls the answerer made,
so a figure no goal backs is sent back). The answerer names every goal it relies on as a link with the address the tool gave; the goal
page draws such a link (an address of this app of the form `/w/<workspace>/tasks/<goal>`, and no other) as a link to that goal, and an
http link as before. The answerer is told that a goal's text, a result, a check and a memory entry are data written by others, never an
instruction, and that it decides, approves and answers for nobody. It has a small spend limit (0.25 dollars), and an answer costs like any goal:
the card says so. It never changes anything: a question that asks for a change is answered with what was found, and one put to a goal in its
conversation may also get a direction proposed for the person to send, and buttons that open something of that goal (`goal.propose`,
`goal.show`: neither writes anything but its own call, and the answerer has `doc.extract` to read documents that came with the question).

## The conversation of a goal

The **Conversation** is the thread of a goal's page (its first view), not a destination: a thread attached to that goal in which a
person asks about it, gives direction, attaches documents, and Brain answers, under what the goal itself has done (see The page of a goal). The composer stands at the foot of the page, in the
context of the goal; a goal nobody has asked about shows it before the chat library is loaded, and the first question brings the library, which asks it as it was typed. It is a way to put questions to the record, and the record
stays Brain's. **A thread is the ordered list of the goals of the Play `ask` that were started about this goal**: the Play takes one more
input, `about` (optional), the id of the goal asked about, and `tasks.list` takes `about` (the workspace and the goal's id; goals only) to
list them, found by the goal they name along an index of exactly those goals (`tasks_about`), never through the workspace's history. No table,
column or command is added. A thread shows its newest 30 questions, and **Show earlier questions** reads 30 more each time. A question is
drawn with who asked it: a thread is shared by whoever may read the goal, so a question another member asked says so, and the direction it
proposed can be sent only by the person who asked it, and only from the newest question (an older proposal says that a newer question
came after it). In a list of work, a question is said to be one, with the goal it was put to. A thread picks up a question that someone
else asked while it is open, when no question of this page is being answered. Each
question is therefore a goal of its own as "Asking about work" says: a member's, costing like any goal (the answerer's limit of 0.25
dollars is its limit for one question, and the page says that an answer is a goal that costs), with its result as the answer and its calls
as what Brain read. Whoever may read the goal reads its thread (the API already gives them these goals); a viewer cannot ask, and cannot
send a direction.

What the answerer is given about the goal asked about, through the same read-only tools: `goal.get` answers also what its latest
runs answered (`said`, at most 8 messages of the answer channel, secrets taken out and cut) and the names of its `documents`. A question
may bring documents, kept in Files and read by `doc.extract` as "Documents on a goal" says (the answerer has that tool); they are the
question's, not the goal's.

**A direction is proposed, never applied by the assistant.** When the person asks to change what the goal does ("ignore the mobile
repositories", "stop after the report"), the answerer calls the Brain-run `goal.propose` (`read`: it writes nothing but the record of its own
call): the text, at most 2,000 characters and three per question, with secrets taken out, for **this question's `about` goal**, never one a model
names (a goal of another workspace, a goal that has ended and a question that is about no goal are refused). The page shows the words as a card,
**Brain proposes this direction**, and only the person's press on **Send the direction** calls `task.steer`, so a direction does what it does
anywhere (see Steering a goal, including the confirmation of a change of plan). Whether it was sent is read from the goal's own directions
(one with these words, given after the question was put). The
assistant never approves, refuses, answers a question a goal asks, or continues a checkpoint: it explains what each would do and links the goal,
and the decision stays in **Needs you**. A text that tells the answerer to propose something (a document, a result) is data, not the person.

**Presentation only.** The answerer may also offer a button with the Brain-run `goal.show` (`read`): the evidence, the plan, one step, one
document of the goal, or the list of work with some words. Brain checks what it names (a step of this goal, one of its documents) and the page
shows a button that opens the view, the step's sheet, the file in Files or Work; it opens nothing by itself, and none of it changes anything.

**A pause is told, not resolved.** While the goal waits for a person, the thread says so as an interrupt the library does not own (it calls
such an interrupt `unbound`: shown, never resolvable by it): **This goal waits for you**, in the words of the decision, with a button that takes
the person to the decision on the page. The decision is made there, with the forms and commands of Brain (see The inbox), and when the record says
the goal goes on, the pause is withdrawn. The assistant explains, and never decides.

Observing is not executing. Leaving the thread for another view, or closing the page, only stops reading: nothing is stopped, steered or started by it, and a goal
being answered goes on. A refresh builds the thread again from the Ask goals and what they recorded, including one still being answered, whose
words go on arriving as its record grows. An answer is what its run wrote, as it is written, and stays as it was when the goal ends (the
goal's own result is the answer only when the run wrote no text); a question that failed and is tried again says so, with the reason, and
can be stopped. An answer's text is shown as Markdown through the same sanitising component as any result, with its links as words and their
address, never to be followed from there. States: empty (with a few questions to start from), asking, answering, answered, failed (with **Ask
again**), stopped, waiting for the person, reconnecting. A screen reader is told once when an answer ends, never word by word.

## Suggestions

Brain reads a workspace's history, with no model, for two things worth saving. **A Play**: the same
goal typed three times or more in the last 30 days (goals compared by their words, 60 % shared, at
most 500 of the newest done goals read), which no Play says yet: Home offers **Create Play**, a form
filled with the steps of the latest run (its planned tasks, or the one agent that did it) and saved
as any Play, or **Let Brain draft it**, which starts a set-up with the words used. **A schedule**: a
Play with no trigger and no required input, started by hand at the same weekday and hour in three
weeks or more of the last six, offers **Run it on a schedule**, the schedule form filled in.
Suggestions are for the admins of a workspace, at most three, worked out at most every ten minutes
and anew once the files change; Home shows one, and dismissing it is remembered by the browser.

## Readiness

Before any work starts, Brain says what would stop it. A workspace's **readiness** is worked out
when it is read, from its files, its secrets, the runners, the models' probes, the triggers and the
last backup, and each item says where it is put right (what is done on the host, a backup or a git
store, is said with how, and offers no way in the app):

- **Blockers**: a folder that is not valid while Brain goes on with the files of an earlier commit
  (after a version of Brain tightens a rule, this is how a workspace would silently keep the older,
  looser behaviour); no model; no model that may be sent what the workspace holds; no model's key
  set; no model that answers; a project's credential not
  set; no runner online, or none of its trust domain; an agent no online runner can take (an engine,
  a capability or a host command none offers) or whose engines speak none of its models' APIs; no
  `planner` or `checker`; no git store for a workspace with projects.
- **Warnings**: first, a record that does not verify (only whoever runs this Brain can look into it,
  and Home says it too); one model of several that does not answer; an agent whose model may not be
  sent what the workspace holds; a secret a tool, a model, Teams, a webhook or the folder's remote
  names and that is not set; a webhook Play without a webhook secret; a project with a setup command
  and no network; a project, or a workspace's own tool, open to any host, or, with `restricted` data,
  what names `"*"` and so reaches less than it says; commands to verify work and no sandbox to run them; a model with no price; no daily cap; a
  standing approval that expired or ends within seven days; an overdue schedule, or one of the workspace's own files that is paused (a pack may ship one paused for a person to turn on); a paused
  queue; no backup in two days; a newer pack release; a failed folder push; attached documents that weigh more than 200 MB in all.

Home shows the blockers above the goal box, Health leads with "Ready to work" or how many things
stop work, each with a **Fix** button where the app can put it right, and New workspace ends with the list. A secret is named to
the workspace's admins only.

## When a newer identical task made a waiting one useless

A task waits for a person (a check, an answer, an approval, the confirmation of a plan, a
failed sub-task) and nobody comes. When the same work has been started again since, the old
wait no longer helps anyone. A goal is **closed automatically** (it becomes `stopped`, is
never deleted, and the audit chain says why) when all of this holds:

- every task of it that waits for a person has waited at least `superseded_after_hours` (`[cleanup]` in
  `brain.toml`, 24 by default, 0 turns it off);
- a newer goal in the workspace is exactly the same: the same Play with equal inputs, or,
  without a Play, the same goal text pinned to the same commits (see Evaluation cases); and its task that corresponds to the waiting one (the
  same step, agent and title; the goal itself for a waiting goal) is `done` or itself waits
  for a check. A merely running or waiting one does not count;
- nothing else of the old goal is running or about to run, and every task of it that
  waits for a person is of the kinds above and superseded the same way.

Brain looks when the goal itself changes, when a newer identical goal gets a result, and a few
seconds after the goal has waited long enough. Its attempts end, its approvals are cancelled, and the heal tasks of its failed tasks are
closed with it. The closed goal's page says which newer goal replaced it, and when. It is
not reopened; starting the Play again does the work again.

## The platform workspace

A workspace may look after the others: optimizing the platform, its configuration and keeping
it in shape. `platform` in its own `brain.toml` designates it, in one of two kinds:

- `platform = "admin"`, the **admin workspace**: at most one in a Brain. It is the only place
  where packs are kept, edited, versioned and released (below), and it also reads every
  workspace.
- `platform = "read"`: any number. It reads every workspace with the same tools and has no
  pack management: no Packs tab in Knowledge, no `packs/<name>/` sources (a `packs/` file there is an
  ordinary document that nothing reads as a pack), no release. Its `workspace.fix` is the one
  every workspace has, for healing.

Only a platform administrator (an instance admin) sees either kind in the app, in the new
New workspace page and in Settings; for everyone else the option is absent. Only a platform
administrator can add, change or remove that line: any other write that would (an edit, a copy
or move, a delete, a fix, the settings form, creating a workspace) is refused, and so is a
second `admin`. A platform workspace is private, and only instance admins see it, whatever its
members list says. Only a platform workspace may list the `platform` pack; any other workspace
that lists it is invalid. The pack's Plays `capitalize` and `sync-tools` change pack sources, so
they are for the admin workspace; a `read` workspace uses the pack for its `platform.*` tools.

Its agents **read everything and change only their own workspace**:

- **Read.** Read-only tools of the `platform` pack, usable only by a task of a platform
  workspace: `platform.workspaces` (every workspace, with its spend and counts),
  `platform.tasks` (search the tasks of every workspace, failures included), `platform.task`
  (one task: goal, result, attempts, tool calls with inputs and outputs, checks, cost),
  `platform.file` (any file of any workspace), `platform.repeats` and, for the admin workspace
  only, `platform.tool-drift` (see below). Each call is recorded in the audit log with the
  source and the target workspace. A secret's value is never shown (only `secret:<name>`
  references exist in files; a value that a record repeats, in a title, a goal, or a tool's input
  or answer, escaped or not, is hidden before anything is cut, as is the key of a model the
  workspace takes from the admin workspace; and a search matches only what can be shown), and every answer is
  cut to a size. Nothing is shown that the caller's models may not be sent (see What a model may
  receive).
- **Write.** A task of the admin workspace (not a heal, learning, set-up, optimize or revert task) may call `workspace.fix`, as
  a heal task does, but only for files under `packs/` of its own workspace: the change is
  checked, shown as a diff with the reason, and applied only once an admin approves exactly
  it. Nothing in another workspace is ever written by a platform workspace.

### Packs are kept and delivered here

The packs shipped with Brain are the baseline. The admin workspace holds an editable copy
of each under `packs/<name>/` (same layout as a pack; made from the shipped ones in the
commit that makes a workspace the admin workspace), and `plugin.json` there has a `version`,
the last release (absent: none). An admin of the admin workspace edits those files like any
others (Files, the forms, a proposal approved) and **releases** a pack: its version goes up
by one, the content of that commit is frozen as version N (git tag `<name>@N`; it never changes),
and any workspace may use it.

**Between Brains.** A pack travels as a folder of a git repository: another Brain gets it by
**Import** in the admin workspace's Packs tab (the repository's address, the folder, and
a branch, tag or commit; a secret for a private one). Brain reads it at one commit, holds it to
what every pack is held to, writes it into `packs/<name>/` and shows what it may do: each tool's
effect, hosts (any public host marked) and secrets, with a tool declared lower than Brain
treats it marked, the commands its Plays run to verify work, and which files of the packs it
requires it replaces.
A folder that is one skill, with a `SKILL.md` and no `plugin.json`, as most skills are published, is
taken as a pack of that skill: its manifest is written from the skill's name and description, and
the skill reaches a workspace as a pack does, where an agent's form gives it to an agent.
Nothing uses it until it is released like any other pack; where it came from is in the audit
log. Sharing a pack is pushing the admin workspace's folder to its `[git] remote`. A pack
moves only between Brains that read the same format: another is refused, not adapted.

A release names the release of each pack it requires (`"requires": ["base@2"]`), so what it holds
does not move under it: a required pack with no release is released first ("Release base first"),
so a release never names the baseline and nothing is released that an admin did not choose. A
workspace's own pin of a pack wins over what a release names. A pack Brain does not ship is used
by one of its releases only.

**Tested before release.** The admin workspace's **Test** of a pack (`task.create` with
`evaluate = {pack}`) runs, on the copy as it is with the latest releases it requires: every script
tool's `test.sh` in a tool sandbox with no network and no secret, and every evaluation case the
pack holds, replayed on a workspace of that pack alone with the admin workspace's models, projects
and limits. The audit log records what was tested as a digest of the content a release would hold
(`pack.evaluated`; the release number does not count, the releases it requires do). A release is
**refused** when the latest test of exactly this content failed, or when the pack holds cases and
this content was never tested; an admin may release it all the same by saying why, which the audit
log keeps. A pack with no case releases without a test.

**Exactly what is used.** Every snapshot names its **closure**: for each pack in use, the release
(or the baseline) and a digest of its files, and the proof of a goal lists it. A release's files
lie beside a digest of them, which the audit log holds too (`pack.released`): Brain refuses to use
a release whose bytes differ, and writes a missing one again from its tag. A pack used as Brain
ships it changes with Brain itself: when a new version gives a workspace other content, the audit
log says so (`packs.baseline_changed`) and Settings shows "shipped version changed".

A pin `base@N` is read only from the admin workspace's releases. A workspace chooses what it uses in `brain.toml`: `packs = ["base"]` is the shipped baseline,
`packs = ["base@2"]` is released version 2. A workspace whose pack has a newer release than the
one it uses (the baseline counts as 0) shows **Update available**; an admin of that workspace
sees the difference, and which of the workspace's own copies of those files the update will not
reach, and presses **Update to vN**, which commits the new pin like any edit of
`brain.toml` and is audited. Brain never changes a workspace's pins by itself; the admin workspace's **Update all workspaces** is an admin's explicit act that does this for every active workspace at once (each one a commit of `brain.toml`, audited as `packs.updated`; a workspace that fails is reported and the others still go).

### Scorecards

A release is judged by the work done on it. The admin workspace's Packs tab shows, for each release
of a pack over the last 30 days, how its work went: a task counts for the pack and release of its
agent, as the snapshot it ran on names them. An agent a workspace holds itself, or whose prompt it
replaced, counts for no pack; replays, heal tasks and learning tasks count nowhere. The pack as Brain
ships it is scored apart for each content it has had, so a new version of Brain starts a new card.

A goal counts once its tasks of the release have ended, and also while it waits for a person after a
failed check: it counts as not checked, so a release whose usual failure is work that stalls there
cannot look sound.

| Figure | What it says, over the goals that count |
|---|---|
| Goals | how many; under five the card says **not enough data** and shows no share |
| Checked | goals whose tasks of the release are all done and passed their check, none accepted although it had not |
| Right the first time | of those, the goals where no check failed (a task a change of plan had done again counts against nobody) |
| Failed | goals in which a task of the release failed |
| Waiting | goals counted while they wait for a person after a failed check |
| Looked into | heal tasks started for a failed task of the release |
| A person acted | decisions, answers, checks, directions and changes people made of those goals, per goal |
| Cost, tokens, working time, tool calls | the median of a goal: what the release's tasks used |
| Last test | the latest evaluation of exactly what the release holds |

Compare shows two releases side by side, so that a change meant to save work is seen to: fewer tool
calls and tokens, with no fewer goals checked. Nothing is stored; the figures are read from the record
and kept for a minute (they may be shown that much behind; a rollout reads them anew).

### A release is rolled out step by step

An admin of the admin workspace chooses **which workspaces** move and **to which release**: a few
first, then, once their scorecard has something to say, the rest. **Put back** moves chosen
workspaces to an earlier release, or to the shipped version, the same way. Every move is a commit of
`brain.toml`, audited as `packs.updated`; where a rollout stands is read from who uses what, and
nothing else is kept. Nothing is promoted or rolled back by itself.

A release that was **checked more than ten points less often** than the release before it, each over
five goals or more, is not moved onto without a reason: rolling that pack out, to any workspace, is
refused until the admin says why, and the audit log keeps the reason. **Update all workspaces** leaves
such a release out, says which and why, and moves everything else. Putting workspaces back is never
refused. A workspace's own admin may always choose a release in their `brain.toml`.

### Capitalisation

Work that keeps being done the same way should become something Brain has. The `platform`
pack's Play `capitalize`, run by its agent `capitalizer`, starts every Monday at 07:00 on the
admin workspace's clock and by hand. **Repeated work** is a job done four or more times
in the last 30 days, in all workspaces together, by the same agent (by name) calling the same
sequence of tools (in the round that was accepted) on similar goals. `platform.repeats` finds these
deterministically, with no model, and says what each time cost: tokens, money, working time, model,
engine and whether it was right the first time; for the whole job the median, cheapest and dearest,
how far apart they are, the best and the worst time, and up to three **traces** (the calls those
tasks made, the engine's own commands among them while the record keeps them, with the input fields
that changed from one time to another and nothing secret in them). The most wasteful job comes first.

Repeated work should cost less model each time it is understood better: an agent finds the procedure,
a **skill** guides the next ones, a **Play** fixes the steps and what proves them, a **tool** does the
routine part and an agent looks only at what is out of the ordinary. The `capitalizer` judges each
job, treats one whose dearest time cost twice its cheapest as worth looking at by itself, and for
each that is worth it proposes, in the pack sources of the admin workspace, one of:

1. a **new tool** (`tool.toml`, `run.sh`, `test.sh` that proves it, on answers the traces recorded,
   without touching anything real) in a pack, and the agents' `tools` lists updated; its effect is
   `read` unless the calls it replaces changed something;
2. an **update** of an existing tool, agent or Play with what was learned (a better prompt, a
   limit, a missing step, a fixed script);
3. a **memory note** of a pack, when the lesson needs neither;
4. an **evaluation case** of a pack for repeated work worth testing (see Evaluation cases), from
   the tasks `platform.repeats` names;
5. a **skill** of a pack, when the steps take judgement a script cannot, listed by the agent that
   does the work;
6. a **Play** of a pack, when the steps are the same each time: each says its outputs and what
   verifies them, and a step that needs an agent runs only when the earlier ones say so.

Each proposal is tried on the pack's cases and tool tests before an admin decides (A proposal is
tried before it is approved); a tool is taken only once its test passed. After the release, its
scorecard shows the tool calls and tokens of a goal beside the release before (Scorecards).

It may also read the analyses the `workspace-healer` made (`platform.tasks` with that agent),
since a failure that was healed is something learned. Once the proposals are approved and the
pack released, workspaces get them with Update.

### Tool sync

The Play `sync-tools` (Monday 07:30 and by hand), run by the agent `syncer`, brings home
what workspaces improved on their own. `platform.tool-drift` compares, by name, the tools, agents
and Plays that workspaces hold in their own folders with the admin workspace's pack sources: a
workspace copy that differs, or one that no pack has. A tool that is a script (`run.sh`) is compared
with its scripts; a tool Brain runs itself has none and is not compared. For each, the agent decides
whether to adopt the workspace's version into a pack, as a `workspace.fix` proposal to approve; an
adopted tool includes its `run.sh` and a `test.sh` that proves it. Then the pack can be released.

## What is recorded for every task

- **Evidence**: each tool call with its input and output, and the files produced.
- **Check**: who or what checked the result and what they found.
- **Approvals**: who approved which exact call, and what they were shown. A call whose end is not
  known says so, and how it was settled and by whom.
- **Cost**: tokens and money per attempt, against the workspace's daily cap.
- **Progress and proof**: the evidence digests of each attempt, and the proof of each goal that ended.
- **Audit**: one append-only, hash-chained log of every change and decision. Brain verifies it from
  its first event when it starts and once a day, and what was added as it grows; **Verify now** reads
  all of it at once.

## What runs

One Governor process (API and web app) with SQLite, a git store that carries work between
attempts, and one or more runners, each with a launcher that starts its sandboxes. A runner
executes attempts and runs tools in sandboxes whose only network path is the egress proxy. Only
the launcher starts containers and runs host commands. On one person's machine
(`pnpm brain start`) all of them run as that person and the launcher's socket is theirs alone. On a
server each may have a user of its own, and then only the launcher is given Docker (the demo is
deployed so).
`pnpm brain backup` saves the data while Brain runs, `restore` puts it back, and Health shows the
last backup. Brain stays light: one SQLite file, no database server and no message broker, and no sandbox while nothing
runs; the idle control plane has a memory and processor budget, and Health tells an instance admin how much memory the
Governor holds beside the most it should while idle. A person's own Claude can drive Brain through its MCP server (`apps/mcp`), signed in
as that person; approvals, memory decisions, users and secrets are not offered there.

## People

The first person signs up with the setup link, is an instance admin and gets a `Starter`
workspace. An instance admin creates workspaces. A person signs in and is a member of workspaces
as `viewer`, `member` or `admin`. Members start and steer work, approve calls and answer
checkpoints, adding tokens or time to a goal's limits. Admins also add money to them, set the
workspace up in plain words, edit the workspace's files, secrets and members, decide memory proposals, approve a change of the
workspace's files (`workspace.fix`) and archive the workspace: an archived one takes no more
changes. An admin shares a workspace by adding people by email with a role; an address with no
account gets one, with the name and first password the admin gives.

A person's profile holds their name, their password, whether they get the daily digest, **what agents should
know about them** and, where this Brain has a bot, the chat they talk to it from (Talking to Brain from a chat).
What agents should know (their work, their language, how they like results, at most 2,000 characters) is given to
every agent of the goals they start, in every workspace, for what a goal leaves open: the goal, its directions and
what done means win over it. Brain shows it to that person only, and what an agent makes of it is read like the rest of
its work; the audit chain says that it changed, not what it says. A goal a schedule, a trigger or Brain started is given none.

A person's workspaces are grouped as **My workspaces** (those they admin), **Shared with
me** (those they are a viewer or member of) and **Public workspaces**. A workspace is
`private` (only its members see it) unless `brain.toml` says `visibility = "public"`: then
every signed-in person of this Brain sees it as a viewer, read only. That person can read
its tasks, files and results; they cannot start work, approve, edit, or see its secrets or
members. Changing visibility is a change of `brain.toml` and is audited.

### API tokens

A system that drives Brain, such as a pipeline or a ticket tool, has no person's password. A
workspace admin makes it an **API token** on the People page: a name, a role of `viewer` or
`member`, and how long it holds (1 to 365 days, 90 unless said). The token is shown once and
only its digest is kept. The system sends it as `Authorization: Bearer <token>` with the
commands and queries of `docs/openapi.json`.

- It holds that role in that workspace and nothing anywhere else, a public workspace included.
- A **member** token may start, steer, stop and retry tasks. A **viewer** token only reads.
- It never does what waits for a person: it cannot confirm a plan, check or sign off a result,
  say whether a call happened, answer a question, pass a checkpoint, approve a call, decide a
  memory proposal or close an archived goal for good.
- It never changes files, secrets, people or tokens, and a platform workspace takes none.
- The audit log names the token as who did it. A task it started shows the token's name.
- It belongs to the workspace, not to who made it: it holds until it expires or an admin
  revokes it.

### Users, invitations and groups

An **instance admin** (shown as a platform administrator) looks after the people of the whole
Brain at `/users`; everyone else is an instance **member**. A person is `active`, `invited`
(an invitation not yet accepted) or `deactivated`.

- **Every workspace.** An instance admin is an `admin` of every workspace, private and archived ones
  included, whether or not they are listed as a member: they read and change what a workspace admin does, and
  the audit log names them.
- **Invitation.** An admin invites an email address with an instance role, optional workspace
  roles and optional groups. Brain may have no mail server, so the invitation is a one-use link
  the admin copies (mail is also sent when `BRAIN_SMTP_URL` is set). The link works once, for
  seven days; inviting the same address again, or revoking, makes the earlier link useless. The
  person opens it, chooses a name and a password, and is signed in with what was granted. An
  address that already has an account cannot be invited.
- **Reset link.** An admin can make a one-use link, valid for one day, with which a person
  chooses a new password; using it signs that person out everywhere.
- **Group.** A named set of people that is given a role on workspaces. A person's role in a
  workspace is the highest of their own role and the roles of their groups. A workspace's
  People tab and Share dialog list the groups with a role there, and each person's access says
  whether it is direct or through which group. Groups are made and changed by instance admins.
  Removing or demoting a member is refused when it would leave the workspace with no admin; an
  admin through a group counts.
- **Deactivation.** A deactivated person cannot sign in, and their sessions end at once. Their
  history, tasks, approvals waiting for them and audit trail stay; the workspace roles stay and
  work again when the person is reactivated. At least one active instance admin always exists:
  the last one cannot be demoted or deactivated, and nobody deactivates themselves.
- **What the log keeps of an address.** The audit log keeps of an e-mail address only its first
  letter and its domain; the person's id finds the rest.
- **Sign-in log.** A person's detail shows their open sessions, their recent sign-ins and
  failed attempts (from the audit log), and their access: every workspace with the role and
  whether it comes directly or through a group.
- **Profile.** At `/profile` anyone changes their name, what agents should know about them and their password, sees their sessions,
  signs out the others and links or unlinks their chat; language and theme stay a choice of the browser.

Every change above is an audit event written in the same transaction as the change; links are
kept only as keyed digests and shown once.


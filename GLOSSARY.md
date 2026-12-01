# Brain glossary

The words Brain uses, and the ones to avoid. The model is in
[docs/model.md](docs/model.md); this file only fixes the vocabulary.

**Workspace**: One area of work: a folder that is a git repository holding its agents,
tools, Plays, skills and memory, plus the projects it works on.
_Avoid_: organization, tenant, space, team

**Project**: A code repository a workspace works on, listed in `brain.toml`.
_Avoid_: repo binding, rig

**Agent**: A prompt, the tools it may use and its limits, in `agents/<name>/`.
_Avoid_: bot, team member, role (a role is just an agent's name)

**Tool**: One governed action that reaches outside a task's sandbox, in `tools/<name>/`.
_Avoid_: plugin, connector, skill (a skill is its own thing)

**Native tool**: An engine's own tool (read, search, edit, shell), usable only inside the
task's sandbox.
_Avoid_: built-in tool (ambiguous with Brain-run tool)

**Brain-run tool**: A tool the Governor carries out itself (`runs = "brain"`), such as
`task.create` or `git.open-pr`.
_Avoid_: system tool, internal tool

**Effect**: What a tool call changes: `read` changes nothing, `write` and `privileged`
change something and need an approval.
_Avoid_: side effect, action class

**Play**: A saved way to do a job: steps, who does each, and what starts it.
_Avoid_: workflow, playbook, recipe, template, formula
In Arabic the word stays in Latin letters, "Play", with the Arabic article ("الـ Play"), in every string; it is a name of the product, as Brain is.

**Step**: One entry of a Play; it becomes a task when the Play runs.
_Avoid_: node, stage, job

**Skill**: A procedure in the Agent Skills format that an agent reads when its work calls for it: `skills/<name>/SKILL.md` and what is beside it.

**Trigger**: What starts a Play without a person: a schedule or a webhook.
_Avoid_: automation, listener, event rule

**Visibility**: Whether a workspace is `private` (only its members see it) or `public` (every
signed-in person of this Brain reads it, as a viewer), set in `brain.toml`.
_Avoid_: sharing mode, permission level

**Group**: A named set of people that is given a role on workspaces; a person's role in a
workspace is the highest of their own and their groups'.
_Avoid_: team (a team is agents), org unit, department

**Invitation**: A one-use link, kept only as a digest and valid for seven days, with which a
person who has no account chooses a name and password and joins with the roles it grants.
_Avoid_: invite code, magic link, sign-up

**Platform workspace**: A workspace with `platform` set in its `brain.toml` (only by an instance
admin, shown as a platform administrator), whose agents read every workspace and change only
their own, each change approved by an admin. Of kind `admin` (the one that also keeps and
releases the packs) or `read` (any number, no packs).
_Avoid_: super workspace, root workspace

**Memory**: What a workspace has learned, as Open Knowledge Format concepts in `memory/`; only
its own agents and a platform workspace's read it.
_Avoid_: knowledge base, context, scope

**Pack**: A reusable bundle of agents, tools, Plays, memory and skills that a workspace lists, kept as an Agent Plugins folder.
_Avoid_: template, starter kit, release

**Trust domain**: A name that restricts where work runs: a workspace that names one
(`runner_domain`) is served only by runners enrolled for it, and such a runner takes no other work.
_Avoid_: runner group, pool, label, tag, zone

**Task**: A goal and its result. A task can have sub-tasks; the top one is the goal a
person typed.
_Avoid_: mission, work item, card, ticket, bead

**Outcome**: What must be true when a goal is done: its acceptance criteria, what holds while
it is worked on, and the files it leaves in `/out`. Part of the goal, said by a person, a Play or the
planner; the goal is checked against it.
_Avoid_: contract, objective, definition of done, success criteria, target

**Proof**: What a goal that ended leaves as evidence: what happened, why it can be trusted and
what is open, assembled from the record, kept longer than the rest. A receipt in it shows who
signed, not that the conclusion is right.
_Avoid_: report, certificate, audit report, summary

**Attempt**: One run of a task on a runner. A long task's work is a chain of attempts: a
**slice** is one that ran its time and handed on, and an attempt that ends on purpose, its work
unfinished (a wait, a slice, a stopping runner), **yields**.
_Avoid_: job, run, session, execution

**Evaluation case**: A past task kept as a test: a memory entry of `type: Evaluation` with what to
replay, the answers its tools gave and what must hold. A **replay** runs it with nothing real; no
agent is ever shown the case.
_Avoid_: fixture, benchmark, eval, test case

**Save point**: Where the work of a running attempt stood when its runner last saved it (the
changes, `/out` and the engine's session), which the next run goes on from.
_Avoid_: checkpoint (the pause for a person), snapshot (a workspace's files), backup

**Queue**: The list of ready tasks waiting for a free runner slot, in the order the Governor
will start them, each with the reason it is not running yet. Priority and pause steer it.
_Avoid_: backlog, pipeline, line

**Limit**: A value that stops or delays work (a cap on spend, turns, tokens, time, tasks at once,
sub-tasks, rounds or retries), of an agent's round, a whole goal or a workspace; each says where it
is set and what is used.
_Avoid_: quota, budget (a budget is the complexity budget; `[budget]` is only the key a Play writes its goal limits under)

**Check**: The judgement of a task's result by something other than the agent that
produced it: Brain's own code (what it can look up or run), another agent, or a person.
_Avoid_: verdict, evaluation, validation, review (a review is one kind of check)

**Approval**: A person's yes or no to one exact tool call with an effect, bound to what
they were shown.
_Avoid_: permit, sign-off (a sign-off is a person's check of a step with `approve`)

**Standing approval**: An approval given in advance in `brain.toml` for one tool, with
named targets, a daily limit and an end date.
_Avoid_: auto-approve, allow-list, autonomy

**Needs you**: The state of a task waiting for a person: a plan to confirm, an approval,
a check, a question or a sign-off.
_Avoid_: attention item, blocked, parked

**Shared notes**: The board of one goal that every agent working on it reads and writes, and where a
person's directions to the goal are written.
_Avoid_: blackboard (in the product), brief, chat

**Snapshot**: The exact content of a workspace at one commit, addressed by its digest;
every task records the one it ran on.
_Avoid_: release, config digest, version

**Working copy**: A task's own checkout of the workspace's projects, where native tools
work; changes leave it only as a pull request.
_Avoid_: worktree, branch, sandbox (the sandbox contains it)

**Runner**: The executable that runs attempts and tools in sandboxes.
_Avoid_: worker, agent, executor

**Engine**: The model harness a runner drives for an attempt (for example pi or claude).
_Avoid_: model, provider, harness (in the product)

**Sandbox**: The container an attempt's engine or a tool call runs in; its only network
path is the egress proxy.
_Avoid_: environment, VM

**Governor**: The one server process: API, web app, orchestration and the record.
_Avoid_: control plane, backend, server (unqualified)

**Record**: What is kept for every task: evidence, check, approvals, cost and the audit
log.
_Avoid_: trace, history, trust layer

**API token**: A workspace's credential for another system, with the role `viewer` or `member`; it never does what waits for a person.
_Avoid_: API key, service account, personal access token

**Audit log**: The append-only, hash-chained list of every change and decision.
_Avoid_: event store, activity log

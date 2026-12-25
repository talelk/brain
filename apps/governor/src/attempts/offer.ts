import { effectOf, fieldSchema, type JobOffer, type OfferProject, type OfferTool, secretName, type Size, type SnapshotManifest, wordsOf } from "@brain/contracts";
import { askerOf } from "../auth/about";
import type { Gov } from "../dispatch";
import { mocksOf } from "../evaluation/run";
import { searchMemory } from "../memory/memory";
import { givenDocuments } from "../tasks/documents";
import { outcomeOfGoal } from "../tasks/outcome";
import { operationIdOf } from "../tasks/reconcile";
import { replanOffer, withheld } from "../tasks/replan";
import { namedModel, resultsSaid } from "../tasks/routing";
import { attemptOf, type AttemptPayload, type AttemptRow, isReplay, payloadOf, stepOf, taskOf, type TaskRow } from "../tasks/rows";
import { PLANNER_STARTER, startableBy, starterOfAgent } from "../tasks/starters";
import { endedWaits, reachWait } from "../tasks/wait";
import { linkArtifact, putArtifact } from "../trust/artifacts";
import { manifestOf } from "../workspace/store";
import { levelOf, modelsAt } from "./cleared";
import { assembleContext, type Assembly, type Gathered, MEMORY_HITS } from "./context";
import { routesAmong } from "./models";
import { verifyTools } from "./placement";
import { answersOf, boardOf, findingsOf, handedTo, type NoteRow, resultsFor, reviewOf, runBefore } from "./record";
import { resumeOf, runStart } from "./savepoint";
import { baseCommits, credentialOf, earlierState, inheritedStates, stateOf, storeTokenOf } from "./states";

/** What a claimed attempt is handed (docs/architecture.md section 6): the JobOffer, built from the task, its snapshot and the record so far. */

type Agent = SnapshotManifest["agents"][string];
type Offered = JobOffer["context"];

/** The attempt an offer is built for, and what it is about. */
interface Subject {
  readonly gov: Gov;
  readonly attempt: AttemptRow;
  readonly task: TaskRow;
  readonly manifest: SnapshotManifest;
  readonly agent: Agent;
  readonly payload: AttemptPayload;
  /** It judges a whole goal. */
  readonly whole: boolean;
  /** It runs an engine session: an approved call and a check that runs verifications run none, and nothing is chosen for a model. */
  readonly composed: boolean;
}

/** The hosts something is granted. Restricted data goes to named hosts only: `"*"` is not granted, and whose lists named it is said. */
class Hosts {
  readonly withheldFrom = new Set<string>();
  constructor(private readonly restricted: boolean) {}
  granted<T extends readonly string[]>(whose: string, network: T): T {
    if (!this.restricted || !network.includes("*")) return network;
    this.withheldFrom.add(whose);
    return network.filter((host) => host !== "*") as unknown as T;
  }
}

/** The tools of the attempt: its agent's, and those its call or its verifications run. An `act` that settles a call may run its tool's check, which the agent itself may not have. */
const toolsOf = ({ manifest, agent, payload }: Subject, hosts: Hosts): OfferTool[] =>
  [...new Set([...agent.tools, ...(payload.act ? [payload.act.tool] : []), ...verifyTools(payload.verify?.items ?? [])])].filter((name) => manifest.tools[name]).map((name) => {
    const tool = manifest.tools[name] as SnapshotManifest["tools"][string];
    return {
      name, description: tool.description, effect: effectOf(name, tool.effect), inputSchema: tool.input_schema, ...(tool.output_schema ? { outputSchema: tool.output_schema } : {}), files: tool.files.map((file) => ({ path: file.path, digest: file.digest, bytes: file.bytes })),
      network: hosts.granted(`tool ${name}`, tool.network), secrets: tool.secrets, needs: tool.needs, timeoutSeconds: tool.timeout_seconds, ...(tool.runs ? { runs: tool.runs } : {}), ...(tool.host_command ? { hostCommand: tool.host_command } : {}), ...(tool.mcp ? { mcp: tool.mcp } : {}), ...(tool.cache !== undefined ? { cached: true as const } : {}),
    };
  });

/** The projects of the attempt, each at the commit its goal works on, and the changes of earlier work they start from. */
function codeOf({ gov, attempt, task, manifest, payload, whole }: Subject, review: NonNullable<Offered["review"]>, hosts: Hosts): { projects: OfferProject[]; inheritedStates: JobOffer["inheritedStates"] } {
  const { db } = gov;
  // A check (of a wait, or of a call whose end is not known) sees no working copy: fetching and merging one for every poll would be wasted.
  // A tool's test looks at no project either.
  const looksOnly = payload.act !== undefined && (payload.wait !== undefined || payload.act.how === "check");
  if (looksOnly || payload.verify?.items.some((item) => item.kind === "proof") === true) return { projects: [], inheritedStates: [] };
  // A check works on the change it checks; the work itself continues from what an earlier attempt of the task left.
  const inherited = inheritedStates(db, task, whole);
  const reviewed = attempt.kind === "check" && !whole && review[0] ? stateOf(attemptOf(db, review[0].attemptId).payload_json) : undefined;
  if (reviewed && review[0]) inherited.push({ attemptId: review[0].attemptId, commits: reviewed });
  // The work itself continues from what the task's work last pushed: its state is the last one merged.
  const own = attempt.kind === "work" || attempt.kind === "act" ? earlierState(db, task, attempt) : undefined;
  if (own) inherited.push(own);
  const commits = baseCommits(gov, taskOf(db, task.root_id), manifest);
  // A replay leases no secret, so it is given no project that needs one.
  const replay = isReplay(task);
  const given = manifest.projects.filter((project) => !replay || credentialOf(manifest, project) === undefined);
  const projects = given.map((project): OfferProject => {
    const credential = credentialOf(manifest, project);
    return {
      name: project.name, repo: project.repo, branch: project.branch, access: project.access, network: hosts.granted(`project ${project.name}`, project.network), ...(project.setup ? { setup: project.setup } : {}),
      ...(credential ? { credential: secretName(credential) } : {}), ...(commits[project.name] ? { baseCommit: commits[project.name] as string } : {}),
    };
  });
  if (!replay) return { projects, inheritedStates: inherited };
  const names = new Set(given.map((project) => project.name));
  return { projects, inheritedStates: inherited.map((state) => ({ ...state, commits: Object.fromEntries(Object.entries(state.commits).filter(([name]) => names.has(name))) })).filter((state) => Object.keys(state.commits).length > 0) };
}

/** What of the workspace the attempt may read about. */
function catalogOf({ gov, attempt, manifest, agent }: Subject): Gathered["catalog"] {
  const describe = (entries: Record<string, { description?: string; title?: string; tools?: readonly string[]; native?: string }>) => Object.entries(entries).map(([name, entry]) => ({ name, description: entry.description || entry.title || "", ...(entry.tools ? { tools: [...entry.tools] } : {}), ...(entry.native === "all" ? { writes: true } : {}) }));
  // Whoever hands out work is shown the agents that take it from them: a plan, the planner's; a task that adds sub-tasks, its agent's (the set-up's is the Play `set-up`).
  const starter = attempt.kind === "plan" ? PLANNER_STARTER : attempt.kind === "work" && agent.tools.includes("task.create") ? starterOfAgent(attempt.agent) : undefined;
  const agents = describe(starter === undefined ? manifest.agents : Object.fromEntries(startableBy(manifest.agents, starter)));
  // A planner chooses among agents by what their work has come to, where there is enough to say.
  const told = attempt.kind !== "plan" ? agents : agents.map((one) => { const said = resultsSaid(gov, attempt.workspace_id, one.name); return said === "" ? one : { ...one, description: `${one.description} (${said})` }; });
  return { agents: told, tools: describe(manifest.tools), plays: describe(manifest.plays) };
}

/** What the goal must come to, as the attempt reads it. A check of the goal is asked about the criteria it was queued with, whatever is said of the goal by the time it is claimed. */
function outcomeFor({ gov, task, payload }: Subject): Offered["outcome"] {
  const outcome = outcomeOfGoal(gov.db, task.root_id) ?? undefined;
  return payload.goal ? { ...(outcome ?? { constraints: [], deliverables: [] }), acceptance: payload.goal.criteria } : outcome;
}

/** What the attempt is told, cut to what its agent can read, with the last direction it hears. */
interface Told { readonly context: Offered; readonly findings: string[]; readonly results: Offered["results"]; readonly said: number; readonly record: Assembly["record"] | undefined }

/** Gathers what the record, the goal and the memory say to the attempt. What is cut is stored whole, for as long as the task runs, and named in the offer. */
function contextOf(subject: Subject, review: NonNullable<Offered["review"]>, resumes: boolean, before = ""): Told {
  const { gov, attempt, task, agent, payload, composed } = subject;
  const { db } = gov;
  const outcome = outcomeFor(subject);
  const results = resultsFor(db, task, payload.followUp === true, composed && agent.native !== "none");
  // A direction set aside reaches no one; one an API token gave that waits to be allowed reaches only the planner that answers it.
  const kept = payload.replan ? new Set<number>() : withheld(db, task.root_id);
  const board = boardOf(db, task.root_id);
  const directions = board.directions.filter((note) => !kept.has(note.id));
  const plain = ({ author, text, at }: NoteRow): { author: string; text: string; at: number } => ({ author, text, at });
  const answers = answersOf(db, task.id);
  const waits = endedWaits(db, task.id);
  const handed = resumes ? undefined : handedTo(gov, task, attempt);
  const findings = findingsOf(db, task);
  // The documents people gave the goal, and with the directions this attempt reads: data for it to read, placed by the runner.
  const documents = composed ? givenDocuments(gov, { id: task.root_id, workspace_id: task.workspace_id }, new Set(directions.map((note) => note.id))) : [];
  const person = composed ? askerOf(db, taskOf(db, task.root_id).created_by) : undefined;
  const words = composed ? [...wordsOf(`${task.title} ${task.goal}`)].join(" ") : "";
  const memory = searchMemory(gov, attempt.workspace_id, words, MEMORY_HITS).map(({ name, title, text }) => ({ name, title, text }));
  const rest = {
    results, ...(before === "" ? {} : { previous: { result: before } }), directions: directions.map(plain), ...(person ? { person } : {}), ...(documents.length > 0 ? { documents } : {}), answers, ...(waits.length > 0 ? { waits } : {}), ...(handed ? { handoff: handed } : {}), ...(payload.replan ? { replan: replanOffer(gov, task, attempt) } : {}),
    ...(outcome ? { outcome } : {}), ...(payload.verification ? { verification: payload.verification } : {}), ...(review.length > 0 ? { review } : {}), ...(memory.length > 0 ? { memory } : {}),
  };
  const told = { findings, results, said: Math.max(0, ...directions.map((note) => note.id)) };
  if (!composed) return { ...told, record: undefined, context: { ...rest, notes: [], catalog: { agents: [], tools: [], plays: [] } } };
  const { context, files, record } = assembleContext({
    kind: attempt.kind, agent: attempt.agent, tools: agent.tools, readsFiles: agent.native !== "none", goalCheck: payload.goal !== undefined,
    task: { title: task.title, goal: task.goal }, findings, notes: board.notes, earlierNotes: board.earlier, rest, catalog: catalogOf(subject),
  });
  const referenced = files.map((file) => {
    const bytes = new TextEncoder().encode(file.text);
    const digest = putArtifact(gov, bytes);
    linkArtifact(db, { digest, workspaceId: attempt.workspace_id, taskId: attempt.task_id, attemptId: attempt.id, name: `context/${file.name}`, kind: "context", mediaType: "text/markdown" }, gov.clock.nowMs());
    return { name: file.name, digest, bytes: bytes.length };
  });
  return { ...told, record, context: { ...context, ...(referenced.length > 0 ? { referenced } : {}) } };
}

const dateIn = (timeZone: string, at: number): string => new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(at);

/** Builds the offer of an attempt that was just given to a runner, and notes on the attempt which stored bytes it names. */
export function buildOffer(gov: Gov, attempt: AttemptRow): JobOffer {
  const { db } = gov;
  // The wait this work was queued for has come to its time: it is closed before anything reads the record of the task.
  reachWait(gov, attempt);
  const task = taskOf(db, attempt.task_id);
  const manifest = manifestOf(gov, task.snapshot_digest);
  const agent = manifest.agents[attempt.agent] as Agent;
  const payload = payloadOf(attemptOf(db, attempt.id));
  const whole = payload.goal !== undefined || payload.expect === true;
  const subject: Subject = { gov, attempt, task, manifest, agent, payload, whole, composed: payload.act === undefined && payload.verify === undefined };
  const level = levelOf(gov, task);
  const { allowed } = modelsAt(gov, attempt.workspace_id, manifest, level);
  const hosts = new Hosts(level === "restricted");

  const review = reviewOf(db, payload.review ?? [], whole);
  const tools = toolsOf(subject, hosts);
  const code = codeOf(subject, review, hosts);
  const saved = resumeOf(gov, task, attempt);
  const before = attempt.kind === "work" && task.round > 1 ? runBefore(db, attempt) : undefined;
  const { context, findings, results, said, record } = contextOf(subject, review, saved !== undefined, before?.result);
  // An agent that cannot write files has only its answer: what Brain kept of the one before is not its to go on from.
  const kept = !saved && agent.native === "all" ? before?.kept ?? [] : [];

  const offered = [...review.flatMap((entry) => [...(entry.diff ? [entry.diff] : []), ...entry.files]), ...results.flatMap((entry) => entry.files ?? []), ...kept].map((file) => file.digest).concat(saved?.digests ?? [], (context.referenced ?? []).map((file) => file.digest));
  const withheldHosts = [...hosts.withheldFrom].sort();
  db.prepare("UPDATE attempts SET payload_json=? WHERE id=?").run(JSON.stringify({ ...payload, snapshot: task.snapshot_digest, offered, narrowed: withheldHosts.length > 0 ? true : undefined, said, run: runStart(db, attempt, saved?.resume), ...(record ? { context: record } : {}) }), attempt.id);

  const allowance = payload.allowance as NonNullable<typeof payload.allowance>;
  const declared = attempt.kind === "work" ? stepOf(gov, task)?.outputs : undefined;
  const mocks = mocksOf(gov, task);
  return {
    attemptId: attempt.id, fence: attempt.fence, kind: attempt.kind, workspaceId: attempt.workspace_id, offerExpiresAt: attempt.offer_expires_at_ms ?? 0, reserve: payload.reserve as Size,
    task: { id: task.id, title: task.title, goal: task.goal, round: task.round, today: dateIn(manifest.timezone, gov.clock.nowMs()), findings, ...(declared ? { outputSchema: fieldSchema(declared, "outputs") } : {}), ...(whole ? { goalCheck: true as const } : {}), ...(payload.followUp ? { followUp: true as const } : {}) },
    ...(kept.length > 0 ? { kept } : {}), context,
    snapshotDigest: task.snapshot_digest,
    agent: {
      name: attempt.agent, promptDigest: agent.prompt.digest, engines: agent.engine, native: agent.native, modelInCommands: agent.model_in_commands,
      // What was fixed at the claim: what is left of the agent's limits for the round, and its share of the goal's.
      limits: { turns: allowance.turns, tokens: allowance.tokens, spendMicroUsd: allowance.microUsd, ...(allowance.activeMs > 0 ? { activeMs: allowance.activeMs } : {}) }, tools: agent.tools, toolDiscovery: agent.tool_discovery,
    },
    skills: (agent.skills ?? []).flatMap((name) => { const skill = manifest.skills?.[name]; return skill ? [{ name, description: skill.description, files: skill.files.map((file) => ({ path: file.path, digest: file.digest, bytes: file.bytes })) }] : []; }),
    tools, ...code,
    ...(mocks ? { mocks } : {}),
    ...(gov.store && manifest.projects.length > 0 ? { store: { url: gov.store.url, goalId: task.root_id, token: storeTokenOf(gov.store.privateKeyPem, { workspaceId: attempt.workspace_id, goalId: task.root_id, attemptId: attempt.id }, gov.clock.nowMs()) } } : {}),
    // A routed attempt is offered the model it was given alone; the gateway still falls back, the trusted one first.
    model: { gatewayUrl: `${gov.gatewayUrl}/model/v1`, routes: routesAmong(allowed, payload.route?.model ?? namedModel(agent, allowed)) },
    ...(withheldHosts.length > 0 ? { withheldHosts } : {}),
    ...(payload.verify ? { verify: payload.verify.items } : {}),
    ...(payload.act ? { act: { callId: payload.act.callId, ...(payload.act.approvalId ? { approvalId: payload.act.approvalId } : {}), tool: payload.act.tool, input: payload.act.input, operationId: payload.act.operationId ?? operationIdOf(db, payload.act.callId) } } : {}),
    ...(saved ? { resume: payload.recovery?.compact ? { ...saved.resume, compact: true as const } : saved.resume } : {}),
  };
}

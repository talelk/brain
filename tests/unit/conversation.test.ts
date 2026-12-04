import type { AttemptDraft, AttemptEvent, AttemptState, TaskState } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { ChatClient, StreamProcessor, toolDefinition, type AnyClientTool, type StreamChunk, type UIMessage } from "../../apps/web/src/interaction/library";
import { answerId, Projector, questionId, runChunks, type AskSlice } from "../../apps/web/src/interaction/projection";
import { Thread, type AskRecord, type EventsPage, type Source } from "../../apps/web/src/interaction/thread";

/** The conversation of a goal (docs/architecture.md, "The interaction layer"): Brain's record projected into the chat library's messages. */
const text = (seq: number, words: string, channel: "assistant" | "diagnostic" = "assistant"): AttemptEvent => ({ seq, at: seq, kind: "text", channel, text: words });
const call = (seq: number, callId: string, tool: string, input: AttemptEvent extends never ? never : unknown = {}): AttemptEvent => ({ seq, at: seq, kind: "tool.call", callId, tool, effect: "read", input: input as never });
const result = (seq: number, callId: string, outcome: "succeeded" | "failed", output: unknown): AttemptEvent => ({ seq, at: seq, kind: "tool.result", callId, outcome, output: output as never });
const slice = (events: readonly AttemptEvent[], over: Partial<AskSlice> = {}, draft?: AttemptDraft): AskSlice => ({ goal: "g1", state: "running", result: null, settled: false, attempts: [{ id: "a1", kind: "work", running: true, events, draft }], ...over });
const ended = (events: readonly AttemptEvent[], over: Partial<AskSlice> = {}): AskSlice => slice(events, { state: "done", settled: true, attempts: [{ id: "a1", kind: "work", running: false, events }], ...over });

/** What the library makes of chunks, with the question first. */
function messages(chunks: readonly StreamChunk[], question = "What now?"): UIMessage[] {
  const processor = new StreamProcessor();
  processor.addUserMessage(question, questionId("g1"));
  for (const chunk of chunks) processor.processChunk(chunk);
  return processor.getMessages();
}
const parts = (list: readonly UIMessage[]): Array<{ type: string; content?: string; name?: string; output?: unknown; state?: string }> => (list.find((message) => message.id === answerId("g1"))?.parts ?? []) as never;
const types = (chunks: readonly StreamChunk[]): string[] => chunks.map((chunk) => chunk.type);

describe("the projection of a question's record", () => {
  it("says a text once, however often the record is read, whatever the order, and gaps in the numbers change nothing", () => {
    const projector = new Projector("t", "g1");
    const first = projector.push(slice([text(2, "Two advisories."), text(1, "Looking.")]));
    expect(projector.push(slice([text(2, "Two advisories."), text(1, "Looking.")]))).toEqual([]);
    expect(projector.push(slice([text(9, "Third.")]))).not.toEqual([]);
    const said = parts(messages([...first]));
    expect(said.map((part) => part.content)).toEqual(["Looking.\n\nTwo advisories."]);
  });

  it("restarts from a cursor: what is read in pieces says what is read whole", () => {
    const events = [text(1, "A."), call(2, "c1", "goal.get", { id: "x" }), result(3, "c1", "succeeded", { id: "x" }), text(4, "B."), text(5, "C.")];
    const whole = new Projector("t", "g1");
    const all = whole.push(ended(events, { result: "A. B. C." }));
    const pieces = new Projector("t", "g1");
    const sent: StreamChunk[] = [];
    for (let at = 1; at <= events.length; at += 1) sent.push(...pieces.push(slice(events.slice(at - 1, at))));
    sent.push(...pieces.push(ended([], { result: "A. B. C." })));
    expect(parts(messages(sent))).toEqual(parts(messages(all)));
    expect(types(sent).filter((type) => type === "RUN_STARTED")).toHaveLength(1);
    expect(types(sent).filter((type) => type === "RUN_FINISHED")).toHaveLength(1);
  });

  it("types a draft out and ends it with the record's own text, without saying it twice", () => {
    const projector = new Projector("t", "g1");
    const chunks = [
      ...projector.push(slice([], {}, { text: "Two adv", after: 0 })),
      ...projector.push(slice([], {}, { text: "Two advisories were", after: 0 })),
      ...projector.push(slice([text(1, "Two advisories were found.")])),
      ...projector.push(ended([], { result: "Two advisories were found." })),
    ];
    expect(parts(messages(chunks)).map((part) => part.content)).toEqual(["Two advisories were found."]);
    // A draft that began before an event the record holds is no longer shown.
    const late = new Projector("t", "g1");
    expect(late.push(slice([text(1, "Known.")], {}, { text: "old draft", after: 0 })).filter((chunk) => chunk.type === "TEXT_MESSAGE_CONTENT")).toHaveLength(1);
  });

  it("makes a call a tool part with what it answered, and a failed call says so; narration is no part of a conversation", () => {
    const projector = new Projector("t", "g1");
    const chunks = projector.push(ended([
      text(1, "I will look at the goal.", "diagnostic"),
      call(2, "c1", "goal.get", { id: "t_x" }), result(3, "c1", "succeeded", { id: "t_x", title: "Report" }),
      call(4, "c2", "goal.get", { id: "t_y" }), result(5, "c2", "failed", { error: "no such goal" }),
      call(6, "c3", "goal.list", {}),
      text(7, "Done."),
    ], { result: "Done." }));
    const list = parts(messages(chunks));
    const tools = list.filter((part) => part.type === "tool-call");
    expect(tools.map((part) => part.name)).toEqual(["goal.get", "goal.get", "goal.list"]);
    expect(tools[0]?.output).toEqual({ outcome: "succeeded", output: { id: "t_x", title: "Report" } });
    expect(tools[1]?.output).toEqual({ outcome: "failed", output: { error: "no such goal" } });
    // A call the record shows no answer to (cut off, or not read yet) has no result part.
    expect(tools[2]?.output).toBeUndefined();
    expect(JSON.stringify(list)).not.toContain("I will look");
    // An answer to a call whose start was never read (a gap) is no part.
    const gap = new Projector("t", "g1").push(slice([result(3, "lost", "succeeded", {})]));
    expect(types(gap)).toEqual(["RUN_STARTED"]);
  });

  it("offers a presentation tool only when it succeeded, as the client tool its action names, with what Brain checked of it", () => {
    const projector = new Projector("t", "g1");
    const chunks = projector.push(ended([
      call(1, "s1", "goal.show", { action: "plan" }), result(2, "s1", "succeeded", { action: "plan", goal: "g1", note: "Offered" }),
      call(3, "s2", "goal.show", { action: "step", step: "t_other" }), result(4, "s2", "failed", { error: "not a step of this goal" }),
      call(5, "s3", "goal.show", { action: "step", step: "t_one" }), result(6, "s3", "succeeded", { action: "step", goal: "g1", step: "t_one", note: "Offered" }),
      text(7, "See the plan."),
    ], { result: "See the plan." }));
    const tools = parts(messages(chunks)).filter((part) => part.type === "tool-call");
    expect(tools.map((part) => part.name)).toEqual(["showPlan", "highlightStep"]);
    expect(tools[1]).toMatchObject({ input: { step: "t_one" }, state: "input-complete" });
  });

  it("ends the run by what the goal came to: finished, error, stopped; a goal that waits for a person ends it and a run that goes on begins another", () => {
    const done = new Projector("t", "g1").push(ended([text(1, "Yes.")], { result: "Yes." }));
    expect(types(done).at(-1)).toBe("RUN_FINISHED");
    const failed = new Projector("t", "g1").push(ended([], { state: "failed", failure: "The model could not be reached." }));
    expect(failed.at(-1)).toMatchObject({ type: "RUN_ERROR", message: "The model could not be reached." });
    expect(new Projector("t", "g1").push(ended([], { state: "stopped" })).at(-1)).toMatchObject({ type: "RUN_ERROR", message: "stopped" });
    // Not settled: an attempt still being read to its end holds the run open.
    expect(types(new Projector("t", "g1").push(slice([text(1, "x")], { state: "done", settled: false })))).not.toContain("RUN_FINISHED");
    const waits = new Projector("t", "g1");
    const first = waits.push(ended([], { state: "needs_you" }));
    expect(types(first).at(-1)).toBe("RUN_FINISHED");
    expect(waits.push(ended([], { state: "needs_you" }))).toEqual([]);
    const again = waits.push(slice([text(2, "Back.")]));
    expect(again[0]).toMatchObject({ type: "RUN_STARTED", runId: "ask-g1:1" });
  });

  it("answers by the goal's result when the engine gave no text of its own", () => {
    const chunks = new Projector("t", "g1").push(ended([], { result: "The answer is no." }));
    expect(parts(messages(chunks)).map((part) => part.content)).toEqual(["The answer is no."]);
    // No result and no text: nothing is said, the run only ends.
    expect(types(new Projector("t", "g1").push(ended([], { result: "" })))).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
  });
});

/** An Ask goal's record that a test moves along. */
class Fake implements Source {
  readonly goals = new Map<string, { state: TaskState; result: string | null; question: string; attempt: AttemptState; events: AttemptEvent[]; draft?: AttemptDraft }>();
  readonly listeners = new Set<() => void>();
  reads = 0;
  readonly commands: string[] = [];
  nextId = 1;
  failStart: Error | undefined;
  failReads = false;
  async asks(limit: number): Promise<{ readonly ids: readonly string[]; readonly more: boolean }> { const all = [...this.goals.keys()]; return { ids: all.slice(-limit), more: all.length > limit }; }
  async ask(id: string): Promise<AskRecord> {
    this.reads += 1;
    if (this.failReads) throw new Error("offline");
    const goal = this.goals.get(id);
    if (!goal) throw new Error("not found");
    return { id, state: goal.state, by: "u1", at: 1, question: goal.question, result: goal.result, microUsd: 0, documents: [], attempts: [{ id: `at-${id}`, taskId: id, kind: "work", state: goal.attempt }] };
  }
  async events(attempt: { id: string }, after: number): Promise<EventsPage> {
    const goal = this.goals.get(attempt.id.slice(3));
    return { events: (goal?.events ?? []).filter((event) => event.seq > after), more: false, ...(goal?.draft ? { draft: goal.draft } : {}) };
  }
  async start(question: string): Promise<string> {
    this.commands.push(`task.create ${question}`);
    if (this.failStart) throw this.failStart;
    const id = `g${(this.nextId += 1)}`;
    this.goals.set(id, { state: "running", result: null, question, attempt: "running", events: [] });
    return id;
  }
  changes(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  hidden(): boolean { return false; }
  change(): void { for (const listener of [...this.listeners]) listener(); }
}
const settle = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => boolean): Promise<void> => { for (let tries = 0; tries < 200 && !check(); tries += 1) await settle(10); expect(check()).toBe(true); };
const answerOf = (client: ChatClient, goal: string): UIMessage | undefined => client.getSnapshot().messages.find((message) => message.id === answerId(goal));
const textOf = (message: UIMessage | undefined): string => (message?.parts ?? []).flatMap((part) => (part.type === "text" ? [part.content] : [])).join("");

describe("a thread of questions put to a goal", () => {
  it("rebuilds from the record: the same messages a run made as it went, then observes a run that is already going with no message from the person", async () => {
    const source = new Fake();
    const finished = [text(1, "Looking."), call(2, "c1", "goal.get", { id: "t_x" }), result(3, "c1", "succeeded", { id: "t_x" }), text(4, "It is done.")];
    source.goals.set("g1", { state: "done", result: "It is done.", question: "Is it done?", attempt: "succeeded", events: finished });
    source.goals.set("g2", { state: "running", result: null, question: "And now?", attempt: "running", events: [], draft: { text: "Still wor", after: 0 } });
    const thread = new Thread("goal", source, 20);
    const initial = await thread.load();
    // The finished answer is whole; the one being answered has its question and nothing else yet.
    expect(initial.map((message) => message.id)).toEqual([questionId("g1"), answerId("g1"), questionId("g2")]);
    expect(textOf(initial[1])).toBe("Looking.\n\nIt is done.");
    expect(initial[1]?.parts.filter((part) => part.type === "tool-call")).toHaveLength(1);
    // What a live run made of the same record is what the rebuilt thread holds.
    expect(parts(messages(new Projector("t", "g1").push(ended(finished, { result: "It is done." })))).map((part) => ({ ...part, id: undefined }))).toEqual(initial[1]?.parts.map((part) => ({ ...part, id: undefined })));

    const client = new ChatClient({ threadId: "goal", connection: thread.connection(), initialMessages: initial, live: true } as never);
    client.subscribe();
    await until(() => textOf(answerOf(client, "g2")).startsWith("Still"));
    expect(thread.status.running.has("g2")).toBe(true);
    // The run goes on without anyone sending anything: its words arrive as the record grows.
    const goal = source.goals.get("g2");
    if (!goal) throw new Error("no goal");
    goal.events.push(text(1, "Still working on it."));
    delete goal.draft;
    goal.state = "done"; goal.result = "Still working on it."; goal.attempt = "succeeded";
    source.change();
    await until(() => textOf(answerOf(client, "g2")) === "Still working on it.");
    await until(() => !thread.status.running.has("g2"));
    expect(source.commands).toEqual([]);
    client.dispose();
    thread.dispose();
  });

  it("reads the newest questions, says when earlier ones exist and reads them when asked, and sees a question that someone else asked", async () => {
    const source = new Fake();
    for (let n = 1; n <= 35; n += 1) source.goals.set(`q${n}`, { state: "done", result: `Answer ${n}.`, question: `Question ${n}?`, attempt: "succeeded", events: [text(1, `Answer ${n}.`)] });
    const thread = new Thread("goal", source, 20);
    const first = await thread.load();
    // Thirty questions, oldest of them first, however they were read.
    expect(first.filter((message) => message.role === "user")).toHaveLength(30);
    expect(first.find((message) => message.role === "user")?.id).toBe("u:q6");
    expect(thread.status.more).toBe(true);
    const all = await thread.loadEarlier();
    expect(all.filter((message) => message.role === "user")).toHaveLength(35);
    expect(all.find((message) => message.role === "user")?.id).toBe("u:q1");
    expect(thread.status.more).toBe(false);
    // Another member asks: the thread says so once, and holds the question after it is read again.
    let told = 0;
    thread.watch(() => { told += 1; });
    source.goals.set("q36", { state: "running", result: null, question: "Another?", attempt: "running", events: [] });
    await until(() => told > 0);
    const again = await thread.load();
    expect(again.filter((message) => message.role === "user").at(-1)?.id).toBe("u:q36");
    thread.dispose();
  });

  it("tells what the goal waits for as a pause the library does not own: it is shown, cannot be resolved by the library, and is withdrawn when the record says the goal goes on", async () => {
    const source = new Fake();
    const thread = new Thread("goal", source, 20);
    const client = new ChatClient({ threadId: "goal", connection: thread.connection(), initialMessages: await thread.load(), live: true } as never);
    client.subscribe();
    thread.waitsFor([{ id: "goal:need1", reason: "approval", message: "A call waits for your approval" }]);
    await until(() => client.getInterrupts().length === 1);
    const [pause] = client.getInterrupts() as unknown as Array<{ kind: string; canResolve: boolean; message?: string; reason: string }>;
    expect(pause).toMatchObject({ kind: "unbound", canResolve: false, message: "A call waits for your approval", reason: "approval" });
    // Said again, it is not a second pause.
    thread.waitsFor([{ id: "goal:need1", reason: "approval", message: "A call waits for your approval" }]);
    await settle(50);
    expect(client.getInterrupts()).toHaveLength(1);
    thread.waitsFor([]);
    await until(() => client.getInterrupts().length === 0);
    client.dispose();
    thread.dispose();
  });

  it("tells a pause again when the page sets the library's messages by hand, which makes the library forget its interrupts, so a pause never goes while the record says it stays", async () => {
    const source = new Fake();
    const thread = new Thread("goal", source, 20);
    const client = new ChatClient({ threadId: "goal", connection: thread.connection(), initialMessages: await thread.load(), live: true } as never);
    client.subscribe();
    thread.waitsFor([{ id: "goal:need1", reason: "approval", message: "A call waits for your approval" }]);
    await until(() => client.getInterrupts().length === 1);
    // Setting the messages by hand drops the interrupt: the page tells it again, and it is the same pause once more.
    client.setMessagesManually(await thread.load());
    await until(() => client.getInterrupts().length === 0);
    thread.tellAgain();
    await until(() => client.getInterrupts().length === 1);
    expect(client.getInterrupts()[0]).toMatchObject({ kind: "unbound", canResolve: false, reason: "approval" });
    client.dispose();
    thread.dispose();
  });

  it("starts a goal only for a person's question: once, with the documents given, and what the library sends on its own after a presentation tool starts nothing", async () => {
    const source = new Fake();
    const thread = new Thread("goal", source, 20);
    const client = new ChatClient({ threadId: "goal", connection: thread.connection(), initialMessages: await thread.load(), live: true } as never);
    client.subscribe();
    thread.attach([{ name: "notes.md", content: "aGk=" }]);
    const sending = client.sendMessage("Ignore the mobile repositories.");
    await until(() => source.commands.length === 1);
    expect(source.commands).toEqual(["task.create Ignore the mobile repositories."]);
    const id = [...source.goals.keys()][0] as string;
    const goal = source.goals.get(id);
    if (!goal) throw new Error("no goal");
    goal.events.push(text(1, "Proposed."));
    goal.state = "done"; goal.result = "Proposed."; goal.attempt = "succeeded";
    source.change();
    await sending;
    expect(textOf(answerOf(client, id))).toBe("Proposed.");
    // The user message of the session is the question of the goal it started.
    const user = client.getSnapshot().messages.find((message) => message.role === "user");
    expect(thread.goalOf(user?.id ?? "")).toBe(id);
    await client.reload().catch(() => undefined);
    await settle(50);
    expect(source.commands).toHaveLength(1);
    client.dispose();
    thread.dispose();
  });

  it("answers a presentation tool by the person's press and starts nothing: what the library sends on after it is absorbed, and the thread stays free to ask", async () => {
    const source = new Fake();
    source.goals.set("g1", { state: "done", result: "See the plan.", question: "Where?", attempt: "succeeded", events: [call(1, "s1", "goal.show", { action: "plan" }), result(2, "s1", "succeeded", { action: "plan", goal: "goal" }), text(3, "See the plan.")] });
    const thread = new Thread("goal", source, 20);
    const showPlan = toolDefinition({ name: "showPlan", description: "Offer the plan", inputSchema: { type: "object", properties: {} } as never }).client() as unknown as AnyClientTool;
    const initial = await thread.load();
    const offered = initial.find((message) => message.id === answerId("g1"))?.parts.find((part) => part.type === "tool-call");
    expect(offered).toMatchObject({ name: "showPlan", state: "input-complete" });
    const client = new ChatClient({ threadId: "goal", connection: thread.connection(), initialMessages: initial, tools: [showPlan] } as never);
    client.subscribe();
    await client.addToolResult({ toolCallId: "s1", tool: "showPlan", output: { shown: true } });
    await settle(80);
    expect(source.commands).toEqual([]);
    expect(client.getSnapshot().isLoading).toBe(false);
    expect(client.getSnapshot().status).toBe("ready");
    // The next question still goes through.
    const sending = client.sendMessage("And the next?");
    await until(() => source.commands.length === 1);
    const next = [...source.goals.keys()].at(-1) as string;
    const goal = source.goals.get(next);
    if (!goal) throw new Error("no goal");
    goal.state = "done"; goal.result = "Fine."; goal.attempt = "succeeded"; goal.events.push(text(1, "Fine."));
    source.change();
    await sending;
    expect(textOf(answerOf(client, next))).toBe("Fine.");
    client.dispose();
    thread.dispose();
  });

  it("says why a question was not taken, and starts nothing", async () => {
    const source = new Fake();
    source.failStart = new Error("A viewer cannot ask.");
    const thread = new Thread("goal", source, 20);
    const client = new ChatClient({ threadId: "goal", connection: thread.connection(), initialMessages: await thread.load(), live: true } as never);
    client.subscribe();
    await client.sendMessage("Hello?").catch(() => undefined);
    await until(() => thread.status.refused !== undefined);
    expect(thread.status.refused).toBe("A viewer cannot ask.");
    expect(source.goals.size).toBe(0);
    client.dispose();
    thread.dispose();
  });

  it("stops reading when it is closed and stops nothing of the work, and says it is reconnecting while reads fail", async () => {
    const source = new Fake();
    source.goals.set("g1", { state: "running", result: null, question: "Q?", attempt: "running", events: [] });
    const thread = new Thread("goal", source, 20);
    const client = new ChatClient({ threadId: "goal", connection: thread.connection(), initialMessages: await thread.load(), live: true } as never);
    client.subscribe();
    await until(() => thread.status.running.has("g1"));
    source.failReads = true;
    source.change();
    await until(() => thread.status.reconnecting);
    source.failReads = false;
    await until(() => !thread.status.reconnecting);
    thread.dispose();
    client.dispose();
    await settle(30);
    const reads = source.reads;
    source.change();
    await settle(80);
    expect(source.reads).toBe(reads);
    // Nothing was stopped, steered or started: the goal is as it was.
    expect(source.commands).toEqual([]);
    expect(source.goals.get("g1")?.state).toBe("running");
  });
});

describe("the projection of one run (the page \"As it works\")", () => {
  const native = (seq: number, callId: string, name: string): AttemptEvent => ({ seq, at: seq, kind: "native.call", callId, name, input: { path: "a" } as never });
  const nativeResult = (seq: number, callId: string, ok: boolean): AttemptEvent => ({ seq, at: seq, kind: "native.result", callId, ok, output: "out" as never });
  const save = (seq: number): AttemptEvent => ({ seq, at: seq, kind: "savepoint" } as AttemptEvent);
  const built = (chunks: readonly StreamChunk[]): UIMessage[] => { const processor = new StreamProcessor(); for (const chunk of chunks) processor.processChunk(chunk); return processor.getMessages(); };

  it("is one message for each text, call and save point, in the order of the record, a call with its answer", () => {
    const list = built(runChunks("a1", [text(3, "Done."), native(2, "n1", "read"), nativeResult(3.5 as never, "n1", false), text(1, "Looking."), save(4), text(5, "log", "diagnostic")]));
    expect(list.map((message) => [message.id, message.role, message.parts[0]?.type])).toEqual([
      ["e:1", "assistant", "text"], ["e:2", "assistant", "tool-call"], ["e:3", "assistant", "text"], ["e:4", "activity", "activity"], ["e:5", "activity", "activity"],
    ]);
    const call = list[1]?.parts[0] as { name: string; output: { outcome: string }; metadata?: { native?: boolean } };
    expect(call).toMatchObject({ name: "read", output: { outcome: "failed" }, metadata: { native: true } });
    expect(list.slice(3).map((message) => (message.parts[0] as { activityType: string }).activityType)).toEqual(["saved", "diagnostic"]);
  });

  it("says every seq once, however the events come, and shows the draft as its own message until the record holds more", () => {
    const events = [text(2, "Two."), text(1, "One."), text(2, "Two."), call(3, "c1", "deploy.show"), result(4, "c1", "succeeded", { ok: 1 })];
    expect(built(runChunks("a1", events)).map((message) => message.id)).toEqual(["e:1", "e:2", "e:3"]);
    expect(built(runChunks("a1", events, { text: "Writing", after: 4 })).map((message) => message.id)).toEqual(["e:1", "e:2", "e:3", "d:a1"]);
    expect(built(runChunks("a1", events, { text: "Writing", after: 2 })).map((message) => message.id)).toEqual(["e:1", "e:2", "e:3"]);
    // An answer whose call the window let go is not shown alone.
    expect(built(runChunks("a1", [result(4, "gone", "succeeded", {})]))).toEqual([]);
  });

  it("keeps two calls of one attempt apart when the engine reuses a call id, each with its own input and its own answer", () => {
    const again = (seq: number, path: string): AttemptEvent => ({ seq, at: seq, kind: "native.call", callId: "c1", name: "read", input: { path } as never });
    const list = built(runChunks("a1", [again(1, "a"), nativeResult(2, "c1", true), again(3, "b"), nativeResult(4, "c1", false)]));
    const parts = list.map((message) => message.parts[0] as { input: unknown; output: { outcome: string } });
    expect(parts.map((part) => [part.input, part.output.outcome])).toEqual([[{ path: "a" }, "succeeded"], [{ path: "b" }, "failed"]]);
  });
});

import { domainDigest, REPLAY_LIVE_TOOLS, type JsonValue, type ReplayMock, type ReportedOutcome } from "@brain/contracts";

/**
 * The recordings a replay is answered from (docs/model.md, "Evaluation cases"). A call gets the answer recorded for the same tool and input;
 * else the next unused answer of that tool, in the order they were recorded; else it fails, said as such. Nothing is ever carried out.
 */
export class Mocks {
  private readonly held: Array<ReplayMock & { readonly digest: string; used: boolean }>;

  constructor(recorded: ReadonlyArray<ReplayMock>) {
    this.held = recorded.map((mock) => ({ ...mock, digest: digestOf(mock.input), used: false }));
  }

  /** Whether a replay answers this tool from the recordings. */
  answers(tool: string): boolean {
    return !REPLAY_LIVE_TOOLS.includes(tool);
  }

  answer(tool: string, input: JsonValue): { readonly outcome: ReportedOutcome; readonly output: JsonValue } {
    const digest = digestOf(input);
    const same = this.held.filter((mock) => mock.tool === tool && mock.digest === digest);
    // The same call made again than it was recorded gets the last answer recorded for it.
    const found = same.find((mock) => !mock.used) ?? same.at(-1) ?? this.held.find((mock) => mock.tool === tool && !mock.used);
    if (!found) return { outcome: "failed", output: { error: `This is a replay: there is no recording of ${tool} for this call, and nothing is run for real.` } };
    found.used = true;
    return { outcome: found.outcome, output: found.output };
  }
}

const digestOf = (input: JsonValue): string => domainDigest("brain:tool-input:v1", input);

import { EVALUATION_TYPE, EvaluationFile, readConcept, type CaseFacts, type SnapshotManifest } from "@brain/contracts";
import { parse as parseToml } from "smol-toml";

/** Reading an evaluation case (docs/model.md, "Evaluation cases"): the one fenced `toml` block of a memory entry of `type: Evaluation`. */
const BLOCK = /^(`{3,})toml[^\n]*\r?\n([\s\S]*?)^\1`*[ \t]*\r?$/gmu;

/** TOML dates become the text they were written as. */
const plain = (value: unknown): unknown => (value instanceof Date ? value.toISOString() : Array.isArray(value) ? value.map(plain) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)])) : value);

/** The case an entry holds, or everything wrong with it. */
export function readCase(text: string): { readonly file: EvaluationFile } | { readonly problems: readonly string[] } {
  const concept = readConcept(text);
  if ("problem" in concept) return { problems: [concept.problem] };
  const blocks = [...concept.body.matchAll(BLOCK)];
  if (blocks.length !== 1) return { problems: [`an entry of type ${EVALUATION_TYPE} holds its case in one \`\`\`toml block: it has ${blocks.length}`] };
  let raw: unknown;
  try {
    raw = plain(parseToml((blocks[0] as RegExpMatchArray)[2] as string));
  } catch (e) {
    return { problems: [`the case is not valid TOML: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`] };
  }
  const parsed = EvaluationFile.safeParse(raw);
  return parsed.success ? { file: parsed.data } : { problems: parsed.error.issues.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message)) };
}

export const factsOf = (file: EvaluationFile): CaseFacts => ({
  kind: file.kind, description: file.description, ...(file.play !== undefined ? { play: file.play } : {}), ...(file.agent !== undefined ? { agent: file.agent } : {}), repeat: file.repeat, recorded: file.recorded.length,
  acceptance: file.expect.acceptance, deliverables: file.expect.deliverables, checks: file.expect.verify.map((entry) => entry.command ?? entry.file ?? entry.tool ?? ""),
  maxTokens: file.expect.max_tokens, maxUsd: file.expect.max_usd,
});

const MEMORY_FILE = /(?:^|\/)memory\/[^/]+\.md$/u;
/** Whether a file of a folder or of a pack's sources is an evaluation case. */
export function isCaseFile(path: string, text: string): boolean {
  if (!MEMORY_FILE.test(path)) return false;
  const concept = readConcept(text);
  return !("problem" in concept) && concept.facts.type === EVALUATION_TYPE;
}

/** Whether a memory entry of a snapshot is an evaluation case: what no agent is shown. */
export const isCase = (entry: SnapshotManifest["memory"][number]): boolean => entry.concept?.type === EVALUATION_TYPE;

import { canonicalJsonBytes, durationMs, sha256Digest, type JsonValue, type SnapshotManifest, type ToolCallResponse } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { callOf } from "../tasks/reconcile";
import { attemptOf, payloadOf, type AttemptRow } from "../tasks/store";
import { authorizeCall, finishCall } from "../trust/approvals";
import { activeManifest } from "../workspace/store";

/**
 * Reusing the answer of a `read` tool whose file says `cache` (docs/model.md, "A tool"). Such a tool runs with no working copy, so its
 * answer depends on its definition, its input and what its secrets open. The same call of the same workspace is answered from an earlier
 * run of it while that run is younger than the tool's `cache`, and no effect a person or a standing approval allowed has ended there
 * since. A reused answer is recorded as a call of its own, which no later call is answered from.
 */
type Tool = SnapshotManifest["tools"][string];

/** The newest run of a call that is young enough, along `tool_calls_cache`. */
export const CACHED = `SELECT output_json AS output, created_at_ms AS started, finished_at_ms AS at FROM tool_calls
  WHERE workspace_id=? AND cache_key=? AND finished_at_ms > ? AND outcome='succeeded' ORDER BY finished_at_ms DESC LIMIT 1`;
/** Whether an allowed effect of the workspace ended since a moment, along `tool_calls_effects`: what a read answered before may not hold now. */
export const CHANGED_SINCE = "SELECT 1 FROM tool_calls WHERE workspace_id=? AND effect != 'read' AND approval_id IS NOT NULL AND finished_at_ms >= ? AND outcome IN ('succeeded','failed') LIMIT 1";

/** Where a run reaches: the hosts its sandbox was granted, and the trust domain of the runners that give them. */
interface Reach { readonly network: readonly string[]; readonly domain: string | null }
/** What two calls must share to have one answer: the tool as it is defined, what its run reaches, its input, and the values its secrets had. */
function keyOf(db: Db, workspaceId: string, name: string, tool: Tool, reach: Reach, inputDigest: string): string {
  const set = db.prepare("SELECT updated_at_ms AS at FROM secrets WHERE workspace_id=? AND name=?");
  const defined = {
    name, effect: tool.effect, files: tool.files.map((file) => [file.path, file.digest]), network: reach.network, domain: reach.domain, needs: tool.needs, timeout: tool.timeout_seconds, mcp: tool.mcp ?? null,
    inputs: tool.input_schema, outputs: tool.output_schema ?? null, secrets: tool.secrets.map((secret) => [secret, (set.get(workspaceId, secret) as { at: number } | undefined)?.at ?? null]),
  };
  return sha256Digest(canonicalJsonBytes([defined, inputDigest] as unknown as JsonValue));
}

/**
 * Answers a runner that asks whether to run a cached tool: `cached` with the earlier answer, recorded as this call's and marked reused, or
 * `approved`, with the run it is about to make noted under its key.
 */
export function cachedCall(gov: Gov, attempt: AttemptRow, call: { callId: string; tool: string; input: JsonValue }, tool: Tool): ToolCallResponse {
  const { db } = gov;
  const { rowId } = authorizeCall(gov, attempt, { ...call, effect: "read" });
  const row = callOf(db, rowId)!;
  const answer = (output: JsonValue, at: number): ToolCallResponse => ({ callId: call.callId, state: "cached", output, at });
  // Asked again under the same id, because the answer was lost: what was answered stands.
  if (row.outcome !== "pending") {
    const at = payloadOf(attemptOf(db, attempt.id)).reused?.[rowId];
    return at === undefined ? { callId: call.callId, state: "approved" } : answer(JSON.parse(row.output_json as string) as JsonValue, at);
  }
  // An attempt whose offer was granted no "*" (restricted data) runs the tool with the named hosts alone.
  const network = payloadOf(attempt).narrowed ? tool.network.filter((host) => host !== "*") : tool.network;
  const key = keyOf(db, attempt.workspace_id, call.tool, tool, { network, domain: activeManifest(gov, attempt.workspace_id).runner_domain ?? null }, row.input_digest);
  const found = db.prepare(CACHED).get(attempt.workspace_id, key, gov.clock.nowMs() - durationMs(tool.cache!)) as { output: string; started: number; at: number } | undefined;
  if (!found || db.prepare(CHANGED_SINCE).get(attempt.workspace_id, found.started)) {
    db.prepare("UPDATE tool_calls SET cache_key=? WHERE id=?").run(key, rowId);
    return { callId: call.callId, state: "approved" };
  }
  const output = JSON.parse(found.output) as JsonValue;
  db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.reused', json_patch(COALESCE(json_extract(payload_json, '$.reused'), '{}'), json_object(?, ?))) WHERE id=?").run(rowId, found.at, attempt.id);
  finishCall(gov, rowId, "succeeded", output);
  return answer(output, found.at);
}

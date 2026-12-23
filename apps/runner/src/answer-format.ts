import { CRITERION_STATUSES, MAX_CRITERIA, type JobOffer, type JsonValue } from "@brain/contracts";
import { schemaProblem } from "@brain/contracts/validate";
import { isJsonObject } from "./engines/json-reply";
import type { AnswerFormat } from "./engines/run";
import { asksOutcome, CHECK_SHAPE, GOAL_CHECK_SHAPE, JUDGE_SHAPE, PLAN_OUTCOME_SHAPE, PLAN_SHAPE, REPLAN_SHAPE } from "./task-text";

const isLines = (value: JsonValue | undefined): boolean => Array.isArray(value) && value.every((line) => typeof line === "string" && line.trim() !== "");
/** What is wrong with a goal check's `criteria` and `uncertainty`: every criterion asked is answered, by its id, with a status. */
function criteriaProblems(value: { readonly [key: string]: JsonValue }, asked: readonly string[]): string[] {
  const criteria = value["criteria"];
  const uncertainty = value["uncertainty"];
  const problems = uncertainty === undefined || isLines(uncertainty) ? [] : ['"uncertainty" must be a list of strings'];
  if (!Array.isArray(criteria)) return [...problems, '"criteria" must be a list'];
  const answered = new Set<string>();
  for (const entry of criteria as readonly JsonValue[]) {
    if (isJsonObject(entry) && typeof entry["id"] === "string" && (CRITERION_STATUSES as readonly unknown[]).includes(entry["status"]) && typeof entry["evidence"] === "string") answered.add(entry["id"]);
    else return [...problems, `each of "criteria" is {"id", "status": ${CRITERION_STATUSES.map((status) => `"${status}"`).join(" | ")}, "evidence"}`];
  }
  const unanswered = asked.filter((id) => !answered.has(id));
  return unanswered.length === 0 ? problems : [...problems, `"criteria" says nothing of ${unanswered.join(", ")}`];
}

/** The final answers that must be JSON, by kind (packs/README.md, "Final-answer formats"). */
export function answerFormat(offer: JobOffer): AnswerFormat | undefined {
  if (offer.kind === "plan" && offer.context.replan) return { shape: REPLAN_SHAPE, problems: (value) => (!isJsonObject(value) ? ["the answer is not an object"] : [
    ...(typeof value["summary"] === "string" ? [] : ['"summary" must be a string']),
    ...["keep", "redo", "drop", "add"].filter((key) => value[key] !== undefined && !Array.isArray(value[key])).map((key) => `"${key}" must be a list`),
  ]) };
  if (offer.kind === "plan") return { shape: asksOutcome(offer) ? PLAN_OUTCOME_SHAPE : PLAN_SHAPE, problems: (value) => {
    if (!isJsonObject(value)) return ["the answer is not an object"];
    const problems: string[] = [];
    if (typeof value["summary"] !== "string") problems.push('"summary" must be a string');
    const outcome = value["outcome"];
    if (outcome !== undefined && outcome !== null && asksOutcome(offer)) {
      const lists = isJsonObject(outcome) ? ["acceptance", "constraints", "deliverables"].filter((key) => outcome[key] !== undefined && !isLines(outcome[key])) : [];
      if (!isJsonObject(outcome)) problems.push('"outcome" must be an object, or left out');
      else if (lists.length > 0) problems.push(`"outcome": ${lists.map((key) => `"${key}"`).join(", ")} must be lists of non-empty strings`);
      else if (((outcome["acceptance"] as JsonValue[] | undefined)?.length ?? 0) > MAX_CRITERIA) problems.push(`"outcome": "acceptance" holds at most ${MAX_CRITERIA} criteria`);
    }
    const tasks = value["tasks"];
    if (!Array.isArray(tasks)) return [...problems, '"tasks" must be a list'];
    tasks.forEach((task, index) => {
      if (!isJsonObject(task)) { problems.push(`task ${index + 1} is not an object`); return; }
      for (const field of ["title", "goal", "agent"]) if (typeof task[field] !== "string" || !task[field]) problems.push(`task ${index + 1}: "${field}" must be a non-empty string`);
      if (!Array.isArray(task["after"]) || task["after"].some((title) => typeof title !== "string")) problems.push(`task ${index + 1}: "after" must be a list of task titles ([] when it waits for nothing)`);
    });
    return problems;
  } };
  if (offer.kind === "check") return { shape: offer.task.goalCheck ? GOAL_CHECK_SHAPE : CHECK_SHAPE, problems: (value) => (!isJsonObject(value) ? ["the answer is not an object"] : [
    ...(typeof value["pass"] === "boolean" ? [] : ['"pass" must be true or false']),
    ...(typeof value["score"] === "number" && value["score"] >= 0 && value["score"] <= 1 ? [] : ['"score" must be a number from 0 to 1']),
    ...(typeof value["findings"] === "string" ? [] : ['"findings" must be a string']),
    ...(offer.task.goalCheck ? criteriaProblems(value, (offer.context.outcome?.acceptance ?? []).map((criterion) => criterion.id)) : []),
  ]) };
  if (offer.kind === "judge") {
    const candidates = (offer.context.review ?? []).map((entry) => entry.attemptId);
    return { shape: JUDGE_SHAPE, problems: (value) => (!isJsonObject(value) ? ["the answer is not an object"] : [
      ...(typeof value["keep"] === "string" && candidates.includes(value["keep"]) ? [] : [`"keep" must be the attempt id of one candidate: ${candidates.join(", ")}`]),
      ...(typeof value["findings"] === "string" ? [] : ['"findings" must be a string']),
    ]) };
  }
  const schema = offer.kind === "work" ? offer.task.outputSchema : undefined;
  if (!schema) return undefined;
  return { shape: JSON.stringify(schema), blocked: true, problems: (value) => { const problem = schemaProblem(schema, value, "output"); return problem ? [problem] : []; } };
}

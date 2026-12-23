#!/usr/bin/env node
// The complexity budget (docs/architecture.md section 11): counts what the product is made of and fails when a count passes the
// budget written in docs/complexity.json. Raising a budget is a decision made in that file, not here.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(`${root}${path}`, "utf8");
/** The text between the line that opens a block and the line that closes it at the same indentation. */
const block = (text, opening) => {
  const from = text.indexOf(opening);
  if (from < 0) throw new Error(`"${opening}" was not found`);
  const to = text.indexOf("\n})", from);
  if (to < 0) throw new Error(`the block "${opening}" has no closing "})" line`);
  return text.slice(from + opening.length, to);
};
const entries = (text, opening) => (block(text, opening).match(/^ {2}"?[A-Za-z_.]+"?: /gmu) ?? []).length;

/** The entries of the list the sidebar and the phone's bar are drawn from: one `{ id: …` line each. */
const listed = (text, opening) => {
  const from = text.indexOf(opening);
  if (from < 0) throw new Error(`"${opening}" was not found`);
  const to = text.indexOf("\n]", from);
  if (to < 0) throw new Error(`the list "${opening}" has no closing "]" line`);
  return (text.slice(from, to).match(/^ {2}\{ id: /gmu) ?? []).length;
};

/**
 * How many files the largest import cycle of the apps holds: files that reach each other through what they import, so that none can be read,
 * tested or changed without the others. An import of types alone ties nothing together when the program runs, and is not counted.
 */
const largestCycle = () => {
  const files = new Set(["apps", "packages"].flatMap((top) => readdirSync(`${root}${top}`).flatMap((name) => (existsSync(`${root}${top}/${name}/src`) ? readdirSync(`${root}${top}/${name}/src`, { recursive: true }).map((file) => `${top}/${name}/src/${file}`) : []))).filter((file) => /\.tsx?$/u.test(file)));
  const typesOnly = (what) => /^type\b/u.test(what) || (/^\{[^}]*\}\s*$/u.test(what) && what.replace(/[{}]/gu, "").split(",").every((one) => one.trim() === "" || one.trim().startsWith("type ")));
  const importsOf = (file) => [...read(file).matchAll(/^(?:import|export)\s+([^;]*?)from\s+"(\.[^"]+)"/gmsu)].flatMap(([, what, to]) => {
    const base = posix.join(posix.dirname(file), to);
    const found = typesOnly(what) ? undefined : [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((path) => files.has(path));
    return found ? [found] : [];
  });
  // Tarjan's walk: a file closes a cycle of every file above it on the stack that it is the first of.
  const imports = new Map([...files].map((file) => [file, importsOf(file)]));
  const seen = new Map();
  const low = new Map();
  const stack = [];
  let largest = 1;
  const walk = (file) => {
    seen.set(file, seen.size);
    low.set(file, seen.get(file));
    stack.push(file);
    for (const next of imports.get(file)) {
      if (!seen.has(next)) walk(next);
      if (stack.includes(next)) low.set(file, Math.min(low.get(file), low.get(next)));
    }
    if (low.get(file) === seen.get(file)) largest = Math.max(largest, stack.splice(stack.indexOf(file)).length);
  };
  for (const file of files) if (!seen.has(file)) walk(file);
  return largest;
};

const api = read("packages/contracts/src/api.ts");
const screens = `${root}apps/web/src/screens`;
const counted = new Map(Object.entries({
  tables: (read("apps/governor/src/schema.sql").match(/^CREATE (?:VIRTUAL )?TABLE /gmu) ?? []).length,
  commandsAndQueries: entries(api, "export const commands = table({") + entries(api, "export const queries = table({"),
  glossaryTerms: (read("GLOSSARY.md").match(/^\*\*[^*]+\*\*:/gmu) ?? []).length,
  screens: existsSync(screens) ? readdirSync(screens).filter((name) => name.endsWith(".tsx")).length : 0,
  stepFields: entries(read("packages/contracts/src/files.ts"), "export const StepSpec = z.strictObject({"),
  primaryDestinations: listed(read("apps/web/src/lib/destinations.ts"), "export const DESTINATIONS = ["),
  filesInLargestImportCycle: largestCycle(),
}));
const budget = JSON.parse(read("docs/complexity.json"));
let over = false;
for (const [name, limit] of Object.entries(budget)) {
  const count = counted.get(name);
  if (count === undefined) throw new Error(`docs/complexity.json names "${name}", which this script does not count`);
  const passed = count <= limit;
  over ||= !passed;
  console.log(`${passed ? "ok  " : "OVER"} ${name}: ${count} of ${limit}`);
}
if (over) {
  console.error("The complexity budget is passed: remove something, or raise the budget in docs/complexity.json and say why in the commit.");
  process.exit(1);
}

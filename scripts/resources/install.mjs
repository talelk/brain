// What an installation is made of, read from the repository: one database in one file, and no other database or message broker
// (docs/architecture.md section 11). Pure but for the reading.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const sources = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(folder, entry.name)) : entry.name.endsWith(".ts") ? [join(folder, entry.name)] : []));
const PARTS = ["apps/governor", "apps/runner", "apps/launcher", "apps/store", "packages/contracts"];

/** One line for the dependencies and one for the databases opened; `refused` are the packages of databases and brokers. */
export function installLines(root, refused) {
  const found = PARTS.flatMap((part) => Object.keys(JSON.parse(readFileSync(join(root, part, "package.json"), "utf8")).dependencies ?? {}).filter((name) => refused.includes(name)).map((name) => `${part} depends on ${name}`));
  const opened = PARTS.flatMap((part) => sources(join(root, part, "src")).flatMap((file) => readFileSync(file, "utf8").split("\n").flatMap((line) =>
    (line.includes("new Database(") ? [{ file: relative(root, file), line: line.trim() }] : []))));
  const other = opened.filter((one) => !one.line.includes('"brain.db"'));
  return [
    { ok: found.length === 0, text: found.length === 0 ? "no external database or message broker among the dependencies" : found.join("; ") },
    { ok: opened.length > 0 && other.length === 0, text: other.length === 0 ? `one SQLite file: every database opened is brain.db (${opened.length} places)` : other.map((one) => `${one.file} opens another database: ${one.line}`).join("; ") },
  ];
}

// What SQLite's plan of a statement says it reads through (docs/architecture.md section 11): pure functions of the check of query plans.

/** The statement with its string literals and comments emptied, so that nothing in them is taken for SQL. */
const bare = (sql) => sql.replace(/'(?:[^']|'')*'/gu, "''").replace(/--[^\n]*/gu, "").replace(/\/\*[\s\S]*?\*\//gu, "");

/** Whether a statement reads or writes rows, and so has a plan worth asking for. */
export const hasPlan = (sql) => /^\s*(?:SELECT|UPDATE|DELETE|INSERT|REPLACE|WITH)\b/iu.test(sql);

/** The values to bind so that a statement can be explained: nothing, once for each `?`, and under each name. */
export function binding(sql) {
  const text = bare(sql);
  const numbered = [...text.matchAll(/\?(\d+)/gu)].map((found) => Number(found[1]));
  const positional = numbered.length > 0 ? Math.max(...numbered) : (text.match(/\?/gu) ?? []).length;
  const names = [...new Set([...text.matchAll(/(?<![\w])[@:$]([A-Za-z_]\w*)/gu)].map((found) => found[1]))];
  const values = Array.from({ length: positional }, () => null);
  return names.length > 0 ? [...values, Object.fromEntries(names.map((name) => [name, null]))] : values;
}

const NOT_ALIAS = "(?:WHERE|ON|SET|JOIN|INDEXED|NOT|ORDER|GROUP|LEFT|RIGHT|CROSS|INNER|OUTER|VALUES|USING|LIMIT|UNION|SELECT|DEFAULT|RETURNING|HAVING|WINDOW|EXCEPT|INTERSECT|DO)\\b";

/** Which tables each name of a statement may stand for: the table itself and every alias it is given. */
export function aliases(sql) {
  const text = bare(sql);
  const found = new Map();
  const add = (name, table) => { const key = name.toLowerCase(); found.set(key, (found.get(key) ?? new Set()).add(table.toLowerCase())); };
  const source = new RegExp(`(?:\\b(?:FROM|JOIN|UPDATE|INTO)\\s+|,\\s*)(?:main\\.|temp\\.)?"?([A-Za-z_]\\w*)"?(?:\\s+(?:AS\\s+)?(?!${NOT_ALIAS})([A-Za-z_]\\w*))?`, "giu");
  for (const [, table, alias] of text.matchAll(source)) { add(table, table); if (alias) add(alias, table); }
  return found;
}

/** A search of one workspace's whole history by a statement that asks for some days of it: the index it names leaves the days to be read. */
const everyDay = (sql, step) => /\bday\s*(?:=|>|<|BETWEEN\b)/iu.test(sql) && /\(workspace_id=\?\)$/u.test(step);

/**
 * The scans in a plan that read through a table that grows with history: `watched` tables, read whole or along a whole index, or along all
 * of a workspace's rows where the statement asks for some days of them. An index with a `WHERE` of its own (`partial`) holds only what is
 * open or waiting, so reading it through is bounded and is not one.
 */
export function scansOf(sql, plan, watched, partial) {
  const names = aliases(sql);
  const text = bare(sql);
  const scans = [];
  for (const step of plan) {
    // `SCAN name`, then `USING [COVERING] INDEX index` where it reads along one.
    const words = step.split(" ");
    const along = words.includes("INDEX") ? words.at(words.indexOf("INDEX") + 1) : undefined;
    if (!(words[0] === "SCAN" || (words[0] === "SEARCH" && everyDay(text, step))) || (along && partial.has(along))) continue;
    const name = String(words[1]).toLowerCase();
    const tables = names.get(name) ?? new Set([name]);
    for (const table of tables) if (watched.includes(table)) scans.push({ table, step });
  }
  return scans;
}

/** The allowance that covers a scan: the same table, in a statement that holds the words it names. */
export const allowedBy = (allowed, sql, table) => allowed.find((one) => one.table === table && sql.replace(/\s+/gu, " ").includes(one.statement));

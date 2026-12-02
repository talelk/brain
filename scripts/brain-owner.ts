/** Which checkout started a process of this Brain, and whether the command of another one may act on it. */

const trim = (path: string): string => (path.length > 1 ? path.replace(/\/+$/u, "") : path);

/**
 * The checkout root a part runs from. A bundle is started with the checkout as its working folder and a relative path
 * (`apps/<part>/dist/main.mjs`); a source start names an absolute path in its command line, whatever the working folder.
 */
export function checkoutOf(part: string, process: { cwd: string; cmdline: string[] }): string {
  const marker = `/apps/${part}/`;
  for (const arg of process.cmdline) {
    const at = arg.indexOf(marker);
    if (arg.startsWith("/") && at > 0) return trim(arg.slice(0, at));
  }
  const at = `${trim(process.cwd)}/`.indexOf(marker);
  return trim(at > 0 ? process.cwd.slice(0, at) : process.cwd);
}

/**
 * Whether a command may stop, replace or restore into the instance behind a pid file. It may when the process runs from this
 * checkout, when BRAIN_HOME was set (an operator who chose the folder), or with --force; otherwise the answer says what to do.
 */
export function mayAct(input: { running: Record<string, string>; root: string; env: Record<string, string | undefined>; force: boolean }): { ok: true } | { ok: false; message: string } {
  if (input.force || input.env["BRAIN_HOME"]) return { ok: true };
  const other = Object.entries(input.running).find(([, checkout]) => trim(checkout) !== trim(input.root));
  if (!other) return { ok: true };
  return {
    ok: false,
    message: `the Brain running here was started from ${other[1]} (its ${other[0]}), not from this checkout, ${trim(input.root)}.\nRun the command from ${other[1]}, or set BRAIN_HOME to the folder you mean, or add --force.`,
  };
}

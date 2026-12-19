// What `pnpm bench:resources` measured against the budgets of docs/resources.json (docs/architecture.md section 11): pure functions.

/** One line for each figure: a figure is over its budget when it passes it by more than the tolerance; sandboxes and goals allow none. */
export function measuredLines(measured, budget, tolerance = 1) {
  const { installation, screens } = budget;
  const lines = [];
  const under = (text, figure, limit, unit) => lines.push({ ok: typeof figure === "number" && figure <= limit * tolerance, text: `${text}: ${figure ?? "not measured"} ${unit} of ${limit}${tolerance === 1 ? "" : ` (x${tolerance} allowed)`}` });
  for (const [name, one] of [["empty", measured.empty], ["empty, Pi and Claude beside a launcher", measured.enginesBesideLauncher], ["empty, Pi and Claude with no launcher", measured.enginesAlone], ["with goals waiting", measured.seeded]]) {
    under(`Governor memory, idle, ${name}`, one?.rssMb.governor, installation.governorRssMb, "MB");
    under(`control plane memory, idle, ${name}`, one?.totalRssMb, installation.controlPlaneRssMb, "MB");
    under(`processor of the idle control plane, ${name}`, one?.cpuPercent, installation.idleCpuPercent, "% of a core");
  }
  lines.push({ ok: measured.sandboxesStarted === installation.idleSandboxes, text: `sandboxes started while nothing ran: ${measured.sandboxesStarted ?? "not measured"} of ${installation.idleSandboxes}` });
  lines.push({ ok: (measured.suspended ?? 0) >= installation.suspended, text: `goals waiting while measured: ${measured.suspended ?? "not measured"}, at least ${installation.suspended}` });
  for (const [name, figure] of Object.entries(measured.queryP95Ms ?? { queries: undefined })) under(`query ${name}, p95`, figure, installation.queryP95Ms, "ms");
  for (const [name, figure] of Object.entries(measured.firstCallMs ?? {})) under(`query ${name}, first call`, figure, installation.queryP95Ms, "ms");
  for (const [name, figure] of Object.entries(measured.commandP95Ms ?? { commands: undefined })) under(`command ${name}, p95`, figure, installation.commandP95Ms, "ms");
  under("settle of one goal, p95", measured.settleP95Ms, installation.settleP95Ms, "ms");
  under("claim with 1000 attempts queued, p95", measured.claims?.queuedP95Ms, installation.claimP95Ms, "ms");
  under("first claim of an agent routed by results", measured.claims?.routedColdMs, installation.coldClaimMs, "ms");
  under("longest pause of the Governor while a plan is claimed", measured.claims?.planStallMs, installation.planPauseMs, "ms");
  if (measured.screens) {
    for (const shown of measured.screens.audit) under(`first heading of ${shown.screen}, 10 Mbit/s, 40 ms, CPU x4`, shown.headingMs, screens.auditHeadingMs, "ms");
    for (const shown of measured.screens.slow) under(`first heading of ${shown.screen}, 1.6 Mbit/s, 150 ms`, shown.headingMs, screens.slowHeadingMs, "ms");
    under("village, processor at a quarter speed", measured.screens.villageCpuPercent, screens.villageCpuPercent, "% of a core");
  }
  return lines;
}

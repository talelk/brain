# History search and the UI at scale (waves 15 to 18)

Dated record. Claims name the commit they were true at; nothing here describes the present. Sources: the ledger at `~/.cache/brain-road/ledger.md` (not in the repository), `~/.cache/brain-chief/spike-scale-ui.md` and the briefs in `~/.cache/brain-road/briefs/`.

## History search
- On 2026-12-07 the user asked for the equivalent of "The bitter lesson for agent memory" (hatchery.build, 2026-12-02): keep the verbatim record and let the agent search it, instead of consolidating at write time. A subagent read the article; its numbers are the article's own and were not verified.
- As of `8f91bcb6` (wave 15, commit `8b160276`), agents hold three read-only Brain-run tools, `history.describe`, `history.search` and `history.read` (`apps/governor/src/tools/history.ts`). No table, FTS5 index, query or glossary term was added: an FTS5 table measured +70% database size on 48,600 synthetic events, so a call scans the newest goals with word matching (4 to 25 ms on the harness). `memory.propose` takes optional `sources` that are checked and written to the entry. Not measured: a real model's use of the tools, and the demo host.
- On 2026-12-07 the user allowed a small raise of the complexity budget (tables 37, queries 67, glossary 41); wave 15 needed none.

## UI at scale
- On 2026-12-07 the user asked to rethink the whole UI for hundreds of goals and make it more polished. The audit (`spike-scale-ui.md`) found the UI fast but unreachable at scale: Work could reach only the newest 200 goals, Inbox `j` stopped at 50, Queue was 15,000 px tall at 1,000 goals.
- As of `a6b48c2d` (wave 16): density modes and shared polish; Work pages by cursor with counts and grouping, windowed (1,359 to 384 elements at 1,000 goals); Inbox windowed with search and grouping, no bulk actions by model.
- As of `1c208dfa` (wave 17): goal page with 200 steps went from 17,037 to 268 elements in Evidence; Queue and Scheduled grouped and windowed; Live bounded; Insights' blocking task was formatter construction, now shared.
- As of `afa8979d` (wave 18): cursors and totals on members, secrets, tokens and approvals, `task.calls` beyond 500 calls, Users groups (835 KB to 52 KB), a per-digest manifest cache (overview at 301 workspaces 660 to 111 ms). Budgets raised by measured amounts only (queries 65, task page 103.7 KB).
- Open on 2026-12-14 (as of `f922e16c`): `overview` and `me` payloads grow with workspaces (365 KB at 300); a goal's records past their caps are counted but unreadable; Cmd-K "Show more" draws every found entry; two bench lines (claim p95 with 1,000 queued, task page first heading at 1.6 Mbit/s) were over in 2 of 4 runs on a machine that was never quiet.

## Deploys
- On 2026-12-06 waves 13 and 14 (`b4d2ed09`), on 2026-12-08 waves 15 to 17 (`f30fc964`) and wave 18 (`f922e16c`) were deployed to the local Brain and the demo, with no schema change; the demo's Governor read 148, 146 and 143 MB right after each restart (budget 150). A reading a day later, to settle the creep, was not yet taken.
- Lint note of 2026-12-21: the open memory item above is followed up in [autonomy-and-real-work-benchmark.md](autonomy-and-real-work-benchmark.md) (jemalloc, wave 20).

# The Brain Reliability Benchmark

Feature lists say little about agents that work for hours or days under rules. This benchmark puts a system to fifteen
tests of what such work needs: it goes on past crashes, waits without holding resources, never does an effect twice,
stays within its budget, refuses what it should refuse, and can be measured.

## Running it

```sh
pnpm bench                                  # all fifteen, about two minutes
pnpm bench --scenario kill-runner,replay    # some of them
pnpm bench --deterministic                  # what CI runs on every push
```

It needs Node 24, Git and Bash. No paid model is called and no container is built: the model is a script, and time is
simulated by a clock moved forward by hand. Brain runs as it does in production (the Governor over HTTP, the git store,
the launcher with a stub `docker`, runners as processes of their own that are killed or told to stop), and where an
engine matters the real Pi library runs it. No fault switch exists in the product: faults come from killing processes,
stopping the Governor, cutting a connection, flipping bytes in the store, or a script that misbehaves. What was done is
counted from marks the tools leave each time they run, never from what was asked of them.

A scenario is `pass`, `fail` or `not yet supported` with the reason; none is skipped in silence. A `fail` is a bug.
The run writes `bench/reliability-<commit>.json` and the same as a Markdown table, with the outcome measures of the record
it left (docs/model.md, "Outcome measures").

## Comparing another system

Each scenario is described below without Brain's words where it can be, so that another system can be put to the same
test by whoever runs it, with the same tasks, permissions, limits and model. This repository publishes Brain's results
only: running others needs paid models and their own set-up, and a comparison run by its own competitor says little.

## Scenarios

| Scenario | Required demonstration | Method |
|---|---|---|
METHODS

## What the benchmark does not show

- How good a model's work is: the model is a script, so the replay scenario shows that a change is measured, not that
  any model saves tokens with it.
- Engines in their sandboxes: Pi runs in the runner's process; `tests/runner/engine-container.test.ts` runs it across two
  real engine containers where Docker and the engine image are there.
- Claude, Codex or OpenCode sessions: they need their vendors' models.
- A real host: users, the egress proxy and a deployment are checked by their own tests and by the deploy.

## Results

RESULTS

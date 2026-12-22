# Live server operations

The demo is `https://$BRAIN_DEMO_DOMAIN`, on the demos host under `$BRAIN_DEPLOY_DIR`. The model is
[docs/model.md](../model.md); this page is only how the demo host is run.

## Layout on the host

| Path | What |
|---|---|
| `src/` | the files of the deployed commit, synced by the deploy (never the working tree) |
| `data/` | the Governor's data (`brain.db`, `cas/`, `workspaces/`, `released/`, `instance.key`, `audit/`, `store.key`, `store.pub`) |
| `store/` | the git store's repositories (written by `brain-store`, read by the deploy user) |
| `run/` | the launcher's socket and token (`run/launcher`), the runner's folder (`run/runner`), its enrolment token (`run/governor`), egress grants |
| `archive/` | what earlier versions left (`data-<time>/`, `config-<time>/`). Never delete it. |
| `docker-compose.yml`, `.env`, `runner.env`, `metrics.token` | written by the deploy |

What runs: the container `brain-governor-1` on `127.0.0.1:3100` behind the host's nginx, the container
`brain-egress-proxy`, and the systemd units `brain-launcher`, `brain-store` (the git store,
`127.0.0.1:3110`) and `brain-runner` (one runner, engines `pi,claude`, in sandboxes). With `backup.env` on the host: `brain-backup.timer` (nightly, encrypted, to a
second host) and `brain-restore-test.timer` (monthly).

## Who may do what

Each service is a system user of its own with no login, made by the deploy:

| User | Groups it runs with | Writes | Reads of the others |
|---|---|---|---|
| `brain-launcher` | `docker`, `brain` | `run/launcher`, `run/egress-grants` | `run/runner/attempts`; the stacks and certificates the operator lets it read |
| `brain-runner` | `brain` | `run/runner` | the launcher's socket and token |
| `brain-store` | none | `store/` | `/etc/brain/store.pub`, the public key root copies there at its start |

Only `brain-launcher` is in the `docker` group, which is as good as root on the host: neither the runner, the git store
nor anything that breaks into them has Docker. systemd holds all three to no new privileges, a read-only system, hidden
home folders, a private `/tmp` and writing to the folders above only. The deploy user stays in the `docker` group, to
deploy. `data/` is open to the deploy user alone, and the Governor's container runs as that user. The egress proxy runs
as `brain-launcher`'s user. `/etc/brain/host-commands.json` is root's, so no service of Brain can add a command.

Stronger still would be **rootless Docker** for the launcher, which turns the `docker` group from root into one more
unprivileged user. It is not the default: a sandbox's bind mounts then need user-namespace id mapping, and the host
commands, which manage the containers of the host's root daemon, would need their own way in. Neither is designed.

To go back to a version where the three ran as the deploy user: deploy that commit, then
`sudo chown -R <deploy user> $BRAIN_DEPLOY_DIR/run $BRAIN_DEPLOY_DIR/store` and restart the three units. Nothing was moved
(the launcher's record of privileged commands was copied into `run/launcher/`).

## Deploy

```bash
scripts/deploy-demo.sh --dry-run   # prints every local and remote action; connects to nothing
scripts/deploy-demo.sh             # needs BRAIN_DEPLOY_SUDO_PASSWORD
```

The host, port, user, folder, domain and sudo password come from the environment (`BRAIN_DEPLOY_HOST`, `BRAIN_DEPLOY_PORT`,
`BRAIN_DEPLOY_USER`, `BRAIN_DEPLOY_DIR`, `BRAIN_DEMO_DOMAIN`, `BRAIN_DEPLOY_SUDO_PASSWORD`; all required, nothing of the host is in the
repository); a dev machine keeps them in the private file `BRAIN_OPS_ENV_FILE` names, which the script reads by itself (`scripts/on-host.sh`, shared with
`pnpm ops backup` and `pnpm ops remote`). Never copy the values anywhere else. The steps are listed at the top of the script.
It deploys one commit, `HEAD` unless `BRAIN_DEPLOY_REF` names another; to go back, deploy the earlier commit.

The first deploy of the simplified model (no `$BRAIN_DEPLOY_DIR/.simplified-model` yet) moves the earlier
`data/` to `archive/data-<time>/`, retires the earlier units, and starts on an empty `data/`; it prints the
setup link with the setup token. Later deploys keep `data/` as it is.

A deploy restarts the Governor, the git store, the launcher, the runner and the egress proxy, and loses no work.
It first stops the runner, before the code is synced: stopping it **drains** it. The runner claims nothing more,
asks what runs to save its progress and yield, ends where it is what has not within
`BRAIN_RUNNER_DRAIN_SECONDS` (90), and exits; the Governor queues that work again at once, with no try used, and
the new runner goes on from the save point. An approved call already running is waited for, however long its tool
lets it take (an hour at most; ten minutes for a host command). A command of an agent longer than the drain time is
cut and goes on from what was last saved. No work starts from this step until the new runner is up, which includes
the image builds. The Governor gives every attempt a fresh lease when it starts, so its own restart takes nothing
back.

`systemctl stop brain-runner` can therefore take about two minutes, and longer while an approved call runs
(`TimeoutStopSec=3900`, `KillMode=mixed`: the signal goes to the runner alone). To stop it at once, signal it again
(`sudo systemctl kill --kill-whom=main brain-runner`); what ran is then taken back when its lease runs out, and a
call that was cut is settled as an unknown one.

## A commit with another database schema

There are no migrations: a Governor opens only a database whose `instance.schema_digest` is the digest of its own
`auth.sql` and `schema.sql` (a table, column or index changed counts). The deploy reads the host's database (with the
host's `python3`, read only) before it stops anything and compares it with the commit's schema (`pnpm ops indexes plan`):

- the same: it goes on;
- only indexes the database lacks: it goes on, and once the image is built it stops the Governor and adds them
  (`pnpm ops indexes apply`: refused while anything has the database open, a backup to
  `archive/brain-before-indexes-<time>.db` first, one transaction that commits only when the database is then exactly the
  commit's schema with every row it had). If that fails the earlier Governor is started again and the deploy stops;
- anything else: it ends there, with the old stack running. Then back up (`pnpm ops backup --fetch <folder>`), and either
  stop the runner, launcher, store and Governor, run the statements the release notes give on `data/brain.db`, set
  `UPDATE instance SET value='<the digest>' WHERE key='schema_digest'` and deploy again; or start over (see Starting over
  below), and deploy again.

Locally the same holds: `pnpm brain start` fails with "was made by another version of Brain", and the data is kept as it
is; after `pnpm brain stop`, `pnpm ops indexes apply` adds what a commit of indexes alone adds.

## Shipped packs

A workspace reads a pack from a release of the admin workspace's own copy, so syncing the source changes nothing
there. The deploy delivers the packs of the commit (`pnpm packs:deliver`: written into the copies, the changed ones
released, every workspace moved to them) when `BRAIN_ADMIN_EMAIL` and `BRAIN_ADMIN_PASSWORD` of a platform
administrator are in its environment (the private credentials file may hold them); otherwise it prints the command to
run from a checkout of that commit. An edit made in the admin workspace's copy of a shipped pack is replaced by the
delivery and stays in that folder's history. Releasing a pack in the app without a delivery re-releases the old copy.

The first deploy of a version with draining cannot drain: the runner then running is older, and its unit has
neither setting, so what runs at that moment is taken back and run again.

## Day to day

```bash
pnpm ops check                                      # every workspace: blockers, warnings, inbox, what runs (BRAIN_URL, BRAIN_ADMIN_*)
pnpm ops memory                                     # the Governor's resident memory against its budget
pnpm ops backup --fetch ~/brain-backups             # pnpm brain backup on the host, and a copy here
echo 'as_root systemctl status brain-runner' | pnpm ops remote -
ssh <host> 'cd $BRAIN_DEPLOY_DIR && docker compose logs --tail=100 governor'
ssh <host> 'journalctl -u brain-runner -n 100'      # or brain-launcher, brain-store
ssh <host> 'cd $BRAIN_DEPLOY_DIR/src && BRAIN_HOME=$BRAIN_DEPLOY_DIR pnpm brain backup /tmp/brain.tar.gz'
ssh <host> 'cd $BRAIN_DEPLOY_DIR/src && BRAIN_HOME=$BRAIN_DEPLOY_DIR pnpm brain audit-verify'
```

Restore on the host: `docker compose stop governor`, then `BRAIN_HOME=$BRAIN_DEPLOY_DIR pnpm brain restore <file>`
(it refuses while the Governor answers; the data and the store that were in place are moved to
`data.before-restore-<time>` and `store.before-restore-<time>`),
then `docker compose start governor` and deploy again: the restored `store/` belongs to whoever ran the restore until the
deploy hands it to `brain-store`.

## Brain's own metrics

The Governor answers `GET /metrics` (Prometheus text; the list is in [docs/architecture.md](../architecture.md) section 9) to a bearer token
only. The deploy makes the token once in `$BRAIN_DEPLOY_DIR/metrics.token` (mode 600, never printed), gives it to the Governor as
`BRAIN_METRICS_TOKEN`, and adds a scrape job to the host's vmagent (`victoria/vmagent.yml beside it`) between the lines
`# >>> brain-governor` and `# <<< brain-governor`. It checks the new file with `vmagent -dryRun` first, keeps the original once as
`vmagent.yml.before-brain`, writes the file in place (it is a single-file bind mount), makes it mode 640 because the token is inside, and
reloads vmagent with SIGHUP (no restart). If vmagent does not accept the file, the deploy leaves it alone and says so. The same job by hand, appended
under `scrape_configs:` (the token is `cat $BRAIN_DEPLOY_DIR/metrics.token`), then `docker kill --signal=HUP victoria-vmagent`:

```yaml
  - job_name: brain-governor
    metrics_path: /metrics
    authorization: { type: Bearer, credentials: "<the token>" }
    static_configs:
      - targets: ["127.0.0.1:3100"]
```

The public name cannot reach it: nginx adds `X-Forwarded-For`, and the Governor answers 404 to any request that has it or `X-Real-IP`. The scrape goes to
`127.0.0.1:3100` directly. Series are labelled `env="demos"`, `host="<the host>"`, `job="brain-governor"`; VictoriaMetrics keeps one day.

Look without Grafana (`https://$VICTORIA_DOMAIN/vm/` is behind the host's basic auth; the API path is `/vm/api/v1/query`):

```bash
q() { curl -fsS -u "$VM_USER:$VM_PASS" --data-urlencode "query=$1" https://$VICTORIA_DOMAIN/vm/api/v1/query; }
q 'sum by (state) (brain_tasks{job="brain-governor"})'                                   # queue depth and what is running
q 'sum by (wait) (brain_tasks_waiting)'                                                  # why tasks wait (daily-cap, slot, no-runner, ...)
q 'brain_oldest_queued_seconds'                                                          # longest wait for a slot
q 'sum(brain_tokens_today{direction=~"input|output"})'                                   # tokens today (resets at 00:00 UTC)
q 'sum by (workspace) (brain_micro_usd_today) / 1e6'                                     # dollars today
q 'brain_goals_today{result="failed"}'                                                   # goals failed today
q 'histogram_quantile(0.95, sum by (le, route) (rate(brain_http_request_duration_seconds_bucket[5m])))'   # p95 latency by route
q 'sum by (route) (rate(brain_http_request_duration_seconds_count{status="5xx"}[5m]))'   # server errors per second
q 'brain_runner_free_slots == 0 and on() brain_tasks_waiting{wait="slot"} > 0'           # runners full with work waiting
q 'brain_runners{state="online"} == 0'                                                   # no runner online
q 'brain_schedules_overdue > 0'                                                          # a scheduled Play did not start
q 'brain_event_loop_lag_seconds{quantile="0.99"}'                                        # the Governor is blocked when this passes ~0.2
q 'brain_sqlite_bytes{file="wal"}'                                                       # a WAL that keeps growing is a stuck checkpoint
q 'brain_process_resident_memory_bytes / 2^20'                                           # Governor memory in MiB
```

Counters of the histogram reset when the Governor restarts (`resets()` and `rate()` handle it); the `*_today` gauges are recounted from the database.

## Starting over (the playground reset)

To start a Brain from empty without losing the old one, move the data aside; never delete it. `data/` and the git
store belong together (the store checks its tokens with `data/store.pub`), so they move together.

```bash
export BRAIN_HOME=$BRAIN_DEPLOY_DIR            # locally: ~/.local/share/brain
SRC=$BRAIN_HOME/src                            # locally: your checkout
(cd "$SRC" && pnpm brain backup /tmp/brain-before-reset.tar.gz)   # skip when data/ holds no brain.db
(cd "$BRAIN_HOME" && docker compose stop governor)   # locally instead: (cd "$SRC" && pnpm brain stop)
stamp=$(date +%Y%m%d-%H%M%S)
mkdir -p "$BRAIN_HOME/archive" && mv "$BRAIN_HOME/data" "$BRAIN_HOME/archive/data-$stamp"
[ -d "$BRAIN_HOME/store" ] && mv "$BRAIN_HOME/store" "$BRAIN_HOME/archive/store-$stamp"   # on the demo with sudo: brain-store owns it
# on the demo: run scripts/deploy-demo.sh again from your machine; locally: pnpm brain start
```

On the demo the deploy makes `data/`, restarts the store and enrols the runner with the new Governor. Both print the
setup link. Open it, create the admin, then `pnpm playground` (environment listed at the top of `scripts/playground.ts`)
creates or updates the playground workspaces and delivers the shipped packs of this checkout (see Shipped packs). To
deliver the packs alone, `pnpm packs:deliver`. Restoring the old Brain is `pnpm brain restore` of the backup, or moving the two
archived folders back while the Governor is stopped.

- A second runner: create a token on the Health screen, then in a checkout on the other host run
  `pnpm brain runner --governor <address> --token-file <file>`. It keeps its key under `BRAIN_HOME`, so only the
  first start needs the token, and the trust domains given with it on the Health screen. A launcher beside it
  (`apps/launcher`, named by `BRAIN_LAUNCHER_SOCKET`) gives it sandboxes. The launcher's socket and token are
  its own user's only, unless `BRAIN_LAUNCHER_SOCKET_GROUP` names a group for a runner of another user. The variables are in [docs/environment.md](../environment.md). On the demo the git store is
  offered as `127.0.0.1:3110`, which another host cannot reach: a second host can run no attempt on a project until
  `BRAIN_STORE_URL` names an address it can reach.
- Host commands: only those of `/etc/brain/host-commands.json` exist, installed by each deploy from
  `deploy/demo/host-commands.json` (`host.status`, `host.logs`, `host.disk`, `host.cert-expiry`, `host.backup-status`,
  `host.restart`, `host.redeploy`; a change of the list is a commit). Privileged ones wait for approval, and Health shows
  what a runner offers. `host.logs` and `host.restart` take a container's name, never one of Brain's own. The launcher
  runs them as `brain-launcher`: `host.redeploy` (a folder beside Brain's) needs that user to read
  the stack's compose file and `.env`, and `host.cert-expiry` the certificates; the deploy prints the `setfacl` line for
  each it cannot read. `host.redeploy` pulls with that user's own registry logins, not the deploy user's: for a stack
  with a private image run `sudo -u brain-launcher env HOME=/var/lib/brain-launcher docker login <registry>` once (the
  deploy says so when the deploy user has logins and the launcher none). A container's name of hexadecimal digits alone
  is refused, since Docker would take it as the start of an id.
- Engines in sandboxes reach the model gateway at `host.docker.internal:3100`, the Governor's port on
  Docker's bridge address. The last step of the deploy checks that path.
- The egress proxy asks `1.1.1.1` and `8.8.8.8` (`BRAIN_DEPLOY_PROXY_DNS`), not the host's resolver
  (`213.186.33.99`), which on 2026-11-25 failed 5 to 30 percent of lookups and took up to 25 seconds:
  health checks and anything a sandbox fetched failed now and then (`deny ... unresolved` in
  `docker logs brain-egress-proxy`). Asking for IPv4 only did not help. The host and its other demos
  still use that resolver. The names sandboxes ask for are therefore seen by Cloudflare and Google.

## Locally

`pnpm brain start | stop | status | logs | backup | restore <file> | audit-verify` runs the same stack, each process from
its bundle (made at every start for each part that is not running; `docs/architecture.md` section 1), without containers for the Governor, all as the one user who started it (the launcher's socket is that user's alone, and
host commands exist only when `<BRAIN_HOME>/host-commands.json` lists them); `pnpm brain runner` joins another Brain, `check <folder>` checks a workspace
or pack folder and `mcp-tools <url> --system <name>` writes the tool folders of an MCP server. The environment
variables are in [docs/environment.md](../environment.md). Tests: `pnpm verify`,
`pnpm test:browser`. Use `export TMPDIR=$HOME/.cache/tmp` when `/tmp` is full.

## Lint note of 2026-12-07

As of `b4d2ed09` this page is written in the present tense without a date per claim; read each statement as true at the commit
that last touched it (`git log -- docs/wiki/ops-live-server.md`), not as a description of the host today. Facts that moved since:
the deploy now starts every bundle with `--no-sparkplug` and `MALLOC_ARENA_MAX=1` (`scripts/deploy-demo.sh`, wave 13), and the last
step of the deploy, delivering packs, timed out reaching the demo's address on 2026-12-04 and 2026-12-06 (`pnpm packs:deliver` by hand).

## Lint note of 2026-12-21

The note of 2026-12-07 above says the deploy starts every bundle with `MALLOC_ARENA_MAX=1`; as of `8cbb9dea` (wave 20) the Governor image
loads jemalloc instead and the glibc `MALLOC_` lines were dropped from the Dockerfile. The packs step that timed out on 2026-12-04 and
2026-12-06 went through on the first try on 2026-12-08, 2026-12-18 and 2026-12-19, and the deploy now retries it.

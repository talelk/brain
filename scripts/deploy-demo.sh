#!/usr/bin/env bash
# Deploys one commit of this repository to the demo host (what is not committed is never sent): the Governor in a container behind the host's nginx, and on the host itself the
# launcher, one runner, the egress proxy and the backup timers. Each of Brain's processes runs from its bundle (scripts/bundle.mjs).
#
#   scripts/deploy-demo.sh             deploy
#   scripts/deploy-demo.sh --dry-run   print every action, local and remote, and do none of them: no connection is made, no
#                                      credential is read
#
# Layout on the host, under BRAIN_DEPLOY_DIR:
#   src/                 the files of the deployed commit (rsync; nothing else is ever synced)
#   data/                the Governor's data, mounted into its container; `pnpm brain backup` reads it from the host
#   store/               the git store's repositories: brain-store writes them, the deploy user reads them (backups)
#   run/launcher/        the launcher's socket, its token and its record of privileged commands (brain-launcher; read by group brain)
#   run/runner/          the runner's folder (brain-runner); group brain reads attempts/, which the launcher mounts into sandboxes
#   run/egress-grants/   what each sandbox may reach (brain-launcher; the egress proxy runs as that user)
#   run/governor/        the Governor's one-use runner token (the deploy user)
#   archive/             what earlier versions left: data-<time>/, config-<time>/. Never deleted by any deploy.
#   docker-compose.yml, .env, runner.env, metrics.token          written by this script
#   governor.env         written by hand, when there is one: more of the Governor's environment, such as BRAIN_TELEGRAM_TOKEN
#   /etc/brain/          root's: host-commands.json (the only host commands that exist) and the store's copy of the public key
#
# Who may do what: the deploy user deploys and so uses Docker. Of Brain's services only brain-launcher is in the docker group, which is
# as good as root on the host; brain-runner and brain-store are not, and all three are system users with no login, confined by systemd
# (no new privileges, a read-only system, a private /tmp, writing only to their own folders). Rootless Docker would confine the launcher
# further and is not set up here (docs/wiki/ops-live-server.md).
#
# Steps, in order:
#   1. Once, before the first deploy of this version (no .simplified-model in BRAIN_DEPLOY_DIR yet): stop and disable the units
#      of the earlier stack that no longer exist, stop the earlier Governor, MOVE data/ to archive/data-<time>/ (data kept
#      in the earlier stack's Docker volume is copied there instead, and the volume is left as it is), move the earlier
#      run/ and configuration to archive/config-<time>/, and make an empty data/. Nothing is deleted.
#   1a. Take the commit out of git, read the host's data/brain.db (only read, with the host's python3) and compare it with the commit's
#      schema (a Governor refuses another: there are no migrations). The same: go on. Only indexes to add (scripts/schema-indexes.ts):
#      go on, and step 5 adds them. Anything else: stop here, while the old stack still runs untouched, and say what to do: back it up
#      (pnpm ops backup), then either upgrade it by hand (the statements of the release notes, then instance.schema_digest) or start
#      over (docs/wiki/ops-live-server.md, "A commit with another database schema"). A host with no database passes.
#   1b. Stop the runner, which drains (below), before anything it runs from changes.
#   2. Sync the commit. To go back, deploy the earlier commit: BRAIN_DEPLOY_REF=<commit>.
#   3. Install docker-compose.yml, .env and /etc/brain/host-commands.json (deploy/demo/host-commands.json of the commit).
#   4. Build the Governor image and the sandbox images.
#   4b. Node, the dependencies of the launcher, the store, the runner and the operator's commands on the host, and the bundles.
#   5. With indexes to add: stop the Governor and add them (pnpm ops indexes apply: refused while anything has the database open,
#      a backup to archive/brain-before-indexes-<time>.db first, one transaction, checked against the schema; on failure the earlier
#      Governor is started again and the deploy stops). Move a release folder of data/released that has no release.digest to
#      archive/released-<time>/, start the Governor (which writes it again from its tag) and wait for /health/ready. (The metrics token
#      is made in step 3 and handed to it; a vmagent job for /metrics is added to victoria/vmagent.yml beside BRAIN_DEPLOY_DIR between
#      marker lines, only when that stack is there.)
#   7. The users brain-launcher, brain-runner and brain-store and the group brain, and the ownership of their folders (a host of an
#      earlier version, where all three ran as the deploy user, changes hands here: ownership only, nothing is moved or deleted).
#   8. Start the egress proxy, the only way a sandbox reaches a network.
#   9. The systemd units brain-launcher, brain-store (the git store, port 3110 on this host only) and brain-runner; the runner enrols by itself the first time, with the token the
#      Governor leaves while it has no runner.
#  10. The backup timers, when backup.env exists in BRAIN_DEPLOY_DIR.
#  11. Checks, and on a fresh install the setup link.
#  12. The shipped packs of the commit, delivered into the admin workspace and released (pnpm packs:deliver), when
#      BRAIN_ADMIN_EMAIL and BRAIN_ADMIN_PASSWORD are set; otherwise it says what to run. A call that times out is tried again.
#  13. With the same account: every workspace's readiness, inbox and work (pnpm ops check) and the Governor's memory against its
#      budget (pnpm ops memory). Then one summary of the deploy, also when it stopped early, saying where.
# The runner is stopped first and drains: what it runs saves its progress and is given back, to go on once it is started again. An approved
# call that is running finishes first, however long its tool lets it take (an hour at most); a command of an agent longer than the drain time
# is cut, and its work goes on from what was last saved.
#
# Environment (the host, the user, the directory, the domain, the sudo password and the file they may be kept in: scripts/on-host.sh):
#   BRAIN_DEPLOY_REF (HEAD)   the commit to deploy
#   BRAIN_ADMIN_EMAIL  BRAIN_ADMIN_PASSWORD   an instance admin of the Brain deployed, for steps 12 and 13
#   BRAIN_DEPLOY_ENGINES (pi,claude)  BRAIN_DEPLOY_RUNNER_SLOTS (8)
#   BRAIN_DEPLOY_SANDBOX_CPU_MILLICORES (2000)  BRAIN_DEPLOY_SANDBOX_MEMORY_MB (4096)  the most one sandbox gets
#   BRAIN_DEPLOY_RUNNER_MEMORY_MB  BRAIN_DEPLOY_RUNNER_CPU_MILLICORES  what the runner may hold at once (slots x the sandbox
#                            when unset): set the memory on a host with less than that, and work waits for room instead
#   BRAIN_DEPLOY_PROXY_DNS (1.1.1.1,8.8.8.8)  the resolvers the egress proxy asks: the host's own one drops queries, and
#                            every address a sandbox asks for then failed or took seconds. Empty: the host's.
set -euo pipefail

DRY=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    *) echo "usage: scripts/deploy-demo.sh [--dry-run]" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."
# shellcheck source=scripts/on-host.sh
. scripts/on-host.sh
ENGINES="${BRAIN_DEPLOY_ENGINES:-pi,claude}"
SLOTS="${BRAIN_DEPLOY_RUNNER_SLOTS:-8}"
SANDBOX_CPU="${BRAIN_DEPLOY_SANDBOX_CPU_MILLICORES:-2000}"
SANDBOX_MEMORY="${BRAIN_DEPLOY_SANDBOX_MEMORY_MB:-4096}"
RUNNER_MEMORY="${BRAIN_DEPLOY_RUNNER_MEMORY_MB:-}"
RUNNER_CPU="${BRAIN_DEPLOY_RUNNER_CPU_MILLICORES:-}"
PROXY_DNS="${BRAIN_DEPLOY_PROXY_DNS-1.1.1.1,8.8.8.8}"
# Set by step 1a: the commit's schema adds indexes to the host's database, which step 5 adds while the Governor is stopped.
UPGRADE=0
HOST_VARS+=(ENGINES SLOTS SANDBOX_CPU SANDBOX_MEMORY RUNNER_MEMORY RUNNER_CPU PROXY_DNS UPGRADE)
host_settings

for value in "$SLOTS" "$SANDBOX_CPU" "$SANDBOX_MEMORY"; do
  [[ "$value" =~ ^[1-9][0-9]*$ ]] || { echo "the slots and the sandbox limits must be positive integers" >&2; exit 1; }
done
[[ "$RUNNER_MEMORY" =~ ^([1-9][0-9]*)?$ && "$RUNNER_CPU" =~ ^([1-9][0-9]*)?$ ]] || { echo "the runner's memory and CPU are positive integers" >&2; exit 1; }
[[ "$ENGINES" =~ ^[a-z,]+$ ]] || { echo "the engines are not written as expected" >&2; exit 1; }

[[ "$PROXY_DNS" =~ ^([0-9]{1,3}(\.[0-9]{1,3}){3}(,[0-9]{1,3}(\.[0-9]{1,3}){3})*)?$ ]] || { echo "the proxy's resolvers are IPv4 addresses separated by commas" >&2; exit 1; }

REF="${BRAIN_DEPLOY_REF:-HEAD}"
COMMIT="$(git rev-parse --verify --quiet "$REF^{commit}")" || { echo "BRAIN_DEPLOY_REF does not name a commit: $REF" >&2; exit 1; }
if [ -n "$(git status --porcelain)" ]; then echo "note: the changes of the working tree that are not committed are NOT deployed" >&2; fi
need_sudo_password
if [ "$DRY" = 1 ]; then
  echo "DRY RUN: nothing below is done. It is what a deploy to $TARGET (port $PORT), directory $REMOTE_DIR, would do."
else
  command -v rsync >/dev/null || { echo "rsync is required" >&2; exit 1; }
fi
TSX=node_modules/.bin/tsx
STAGE=""
on_exit() {
  local status=$?
  print_summary "$status"
  if [ "$DRY" != 1 ] && [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
  exit "$status"
}
trap on_exit EXIT
note "commit ${COMMIT:0:12} to $HOST, directory $REMOTE_DIR"

# ---- 1. once, before the first deploy of this version: archive what the earlier version left, and start empty ----
on_host "Before the first deploy of this version: archive the earlier data (moved, never deleted) and retire the earlier units" <<'SCRIPT'
MARK="$REMOTE_DIR/.simplified-model"
mkdir -p "$REMOTE_DIR"
if [ -e "$MARK" ]; then
  echo "    already done on $(cat "$MARK"): nothing is archived, data/ is kept as it is"
else
  TS="$(date -u +%Y%m%dT%H%M%SZ)"
  ARCHIVE="$REMOTE_DIR/archive"
  mkdir -p "$ARCHIVE"
  chmod 700 "$ARCHIVE"

  # Units of the earlier stack that this version does not have.
  for unit in brain-runner-agents.service brain-runner-evaluators.service brain-runner-sre-host.service \
              brain-watchdog.timer brain-watchdog.service brain-standing-tests.timer brain-standing-tests.service \
              brain-replica-ship.timer brain-replica-ship.service; do
    as_root systemctl disable --now "$unit" >/dev/null 2>&1 || true
    as_root rm -f "/etc/systemd/system/$unit"
  done
  # The launcher and the runner hold files under run/, which is moved below; they are installed again in step 8.
  as_root systemctl stop brain-runner.service brain-launcher.service >/dev/null 2>&1 || true
  as_root rm -rf /etc/systemd/system/brain-launcher.service.d
  as_root rm -f /etc/sudoers.d/brain-watchdog
  as_root systemctl daemon-reload
  docker rm -f brain-egress-proxy >/dev/null 2>&1 || true

  # The earlier Governor is stopped, not removed: its container still names where its data is.
  OLD=""
  if [ -f "$REMOTE_DIR/docker-compose.yml" ]; then OLD="$(cd "$REMOTE_DIR" && docker compose ps -aq governor 2>/dev/null | head -n 1 || true)"; fi
  if [ -n "$OLD" ]; then docker stop "$OLD" >/dev/null; fi

  # ARCHIVE. A data directory is moved. Data the earlier stack kept in a Docker volume is copied out through a container
  # that mounts it (the earlier Governor's, or one made for the copy and never started); the volume itself is left exactly
  # as it is: no deploy ever runs `docker volume rm` or `docker compose down -v`.
  VOLUME="$(docker volume ls -q | grep -E '(^|_)brain-data$' | head -n 1 || true)"
  if [ -d "$REMOTE_DIR/data" ]; then
    mv "$REMOTE_DIR/data" "$ARCHIVE/data-$TS"
    echo "    moved $REMOTE_DIR/data to $ARCHIVE/data-$TS"
  elif [ -n "$OLD" ]; then
    docker cp "$OLD:/data" "$ARCHIVE/data-$TS"
    echo "    copied the earlier Governor's /data to $ARCHIVE/data-$TS"
  elif [ -n "$VOLUME" ] && [ -n "$(docker images -q | head -n 1)" ]; then
    HOLDER="$(docker create -v "$VOLUME:/data:ro" "$(docker images -q | head -n 1)" true)"
    docker cp "$HOLDER:/data" "$ARCHIVE/data-$TS"
    docker rm "$HOLDER" >/dev/null
    echo "    copied the Docker volume $VOLUME to $ARCHIVE/data-$TS"
  else
    echo "    there is no earlier data directory on this host"
  fi
  if [ -n "$VOLUME" ]; then echo "    the Docker volume $VOLUME of the earlier stack is left as it is"; fi
  for kept in run .env docker-compose.yml runner-agents.env runner-evaluators.env runner-sre-host.env replica.env replica; do
    if [ -e "$REMOTE_DIR/$kept" ]; then
      mkdir -p "$ARCHIVE/config-$TS"
      as_root mv "$REMOTE_DIR/$kept" "$ARCHIVE/config-$TS/$kept"
      as_root chown -R "$DEPLOY_USER" "$ARCHIVE/config-$TS"
    fi
  done

  # This version starts on an empty data directory.
  mkdir -p "$REMOTE_DIR/data"
  chmod 700 "$REMOTE_DIR/data"
  echo "$TS" > "$MARK"
  echo "    archive:"; ls -la "$ARCHIVE" | sed 's/^/      /'
fi
# What the deploy user owns; the folders of the launcher, the runner and the store are made in step 7, which owns them.
mkdir -p "$REMOTE_DIR/src" "$REMOTE_DIR/data" "$REMOTE_DIR/run/governor"
chmod 700 "$REMOTE_DIR/data" "$REMOTE_DIR/run/governor"
SCRIPT

# ---- 1a. the database of the host must be one the commit's Governor opens, before anything is stopped ----
# The files of the commit, which step 2 syncs: the schema is read from them.
if [ "$DRY" = 1 ]; then
  STAGE="<a temporary folder>"
else
  STAGE="$(mktemp -d)"
  chmod 755 "$STAGE"
fi
locally "Take commit $COMMIT out of git" bash -c 'set -o pipefail; git archive "$1" | tar -x -C "$2"' _ "$COMMIT" "$STAGE"
# What the host's database holds, read with the host's python3 (the database is only read): its schema digest and its objects.
STEP="Read the schema of the host's database"
FOUND="$(from_host "Read the schema of the host's database (read only)" <<'SCRIPT'
DB="$REMOTE_DIR/data/brain.db"
[ -e "$DB" ] || exit 0
command -v python3 >/dev/null || { echo "!! python3 is needed on the host to read the schema of $DB: nothing was changed" >&2; exit 1; }
python3 -I -c 'import json, sqlite3, sys
db = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
has = db.execute("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?", ("table", "instance")).fetchone()
row = db.execute("SELECT value FROM instance WHERE key = ?", ("schema_digest",)).fetchone() if has else None
objects = [{"type": t, "name": n, "tbl_name": b, "sql": s} for (t, n, b, s) in db.execute("SELECT type, name, tbl_name, sql FROM sqlite_master")]
print(json.dumps({"digest": row[0] if row else None, "objects": objects}))' "$DB" || { echo "!! the schema of $DB could not be read: nothing was changed" >&2; exit 1; }
SCRIPT
)"
# Compared here with the commit's schema (scripts/schema-indexes.ts): the same, indexes to add (step 5 adds them), or refused.
STEP="Compare the host's database with the commit's schema"
echo "==> $STEP"
if [ "$DRY" = 1 ]; then
  printf '    [here] %s indexes plan --source %q   < what the host read\n' "$TSX scripts/ops.ts" "$STAGE"
  note "schema: not compared (dry run)"
elif [ -z "$FOUND" ]; then
  echo "    there is no database yet"
  note "schema: no database yet"
else
  PLANNED=0
  SAID="$(printf '%s' "$FOUND" | "$TSX" scripts/ops.ts indexes plan --source "$STAGE")" || PLANNED=$?
  echo "$SAID" | sed 's/^/    /'
  case "$PLANNED" in
    0) note "schema: the database is of this schema" ;;
    3) UPGRADE=1; note "schema: $SAID (added in step 5, after a backup, while the Governor is stopped)" ;;
    *)
      echo "!! $REMOTE_DIR/data/brain.db was made by another database schema, which the Governor of this commit refuses and which is not a change of indexes alone. Nothing was changed: the old stack still runs." >&2
      echo "!! Back it up first (pnpm ops backup). Then either upgrade it by hand with the statements of the release notes, or start over" >&2
      echo "!! (docs/wiki/ops-live-server.md, A commit with another database schema), and deploy again." >&2
      exit 1 ;;
  esac
fi

# ---- 1b. drain the runner, while the code it runs is still the one it started with and the Governor answers ----
on_host "Drain the runner: what it runs saves its progress and is given back (about two minutes; longer while an approved call runs), while the Governor still answers" <<'SCRIPT'
if as_root systemctl is-active --quiet brain-runner.service; then
  as_root systemctl stop brain-runner.service
  echo "    the runner drained and stopped"
else
  echo "    no runner is running"
fi
SCRIPT

# ---- 2. the source: the files of the commit taken out in 1a, never the working tree ----
# The excludes also keep what the host made in src/ (dependencies, builds) from being deleted.
locally "Sync commit ${COMMIT:0:12} to $TARGET:$REMOTE_DIR/src (nothing else is ever synced)" \
  rsync -az --delete --checksum --info=stats1 -e "ssh -p $PORT -o ConnectTimeout=15" \
  --exclude .git/ --exclude node_modules/ --exclude dist/ --exclude test-results/ --exclude playwright-report/ \
  --exclude .cache/ --exclude .claude/ --exclude .pi-agent/ --exclude .tower/ --exclude .vitest/ --exclude .zcode/ \
  --exclude '*.log' --exclude '*.pdf' \
  "$STAGE/" "$TARGET:$REMOTE_DIR/src/"

# ---- 3. configuration ----
on_host "Install docker-compose.yml, .env and the host commands of the sre pack" <<'SCRIPT'
cd "$REMOTE_DIR"
install -m 0644 src/deploy/demo/docker-compose.yml docker-compose.yml
# Deploying builds images and runs the Governor and the egress proxy with Docker, so the deploy user is in the docker group.
if ! id -nG "$DEPLOY_USER" | tr ' ' '\n' | grep -qx docker; then as_root usermod -aG docker "$DEPLOY_USER"; fi
# The only host commands that exist (host.status, host.logs, host.restart, ...): root's file, which no service of Brain can change.
as_root install -d -o root -g root -m 0755 /etc/brain
# A stack's folder is beside Brain's on the host (host.redeploy).
sed "s|@STACKS@|$(dirname "$REMOTE_DIR")|g" src/deploy/demo/host-commands.json > run/host-commands.json
as_root install -o root -g root -m 0644 run/host-commands.json /etc/brain/host-commands.json
rm -f run/host-commands.json
BRIDGE_IP="$(docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}} {{end}}' | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | head -n 1)"
[ -n "$BRIDGE_IP" ] || { echo "Docker's bridge network has no IPv4 gateway address" >&2; exit 1; }
umask 077
# The token GET /metrics asks for: made once, kept in metrics.token (readable by the deploy user only), never printed.
[ -s metrics.token ] || openssl rand -hex 32 > metrics.token
printf 'BRAIN_BASE_URL=https://%s\nBRAIN_UID=%s\nBRAIN_GID=%s\nBRAIN_BRIDGE_IP=%s\nBRAIN_METRICS_TOKEN=%s\nBRAIN_COMMIT=%s\n' "$DOMAIN" "$(id -u)" "$(id -g)" "$BRIDGE_IP" "$(cat metrics.token)" "$COMMIT" > .env
SCRIPT

# ---- 4. images ----
on_host "Build the Governor image and the sandbox images (cached layers make a repeat deploy fast)" <<'SCRIPT'
cd "$REMOTE_DIR"
docker compose build governor
bash src/scripts/build-sandbox-images.sh >/dev/null
SCRIPT

# ---- 4b. Node, the dependencies of the launcher, the store and the runner, and their bundles (and of the index step of 5) ----
on_host "Node 24, pnpm, the dependencies and the bundles of the launcher, the store and the runner on the host" <<'SCRIPT'
# A private folder: a predictable name in /tmp, written as root, could be a link someone else planted.
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
  curl -fsSL https://deb.nodesource.com/setup_24.x -o "$WORK/node-setup.sh"
  as_root bash "$WORK/node-setup.sh" >/dev/null
  as_root apt-get install -y nodejs >/dev/null
fi
command -v pnpm >/dev/null || as_root npm install -g pnpm@12.11.2 >/dev/null
cd "$REMOTE_DIR/src"
# Installed again when the lockfile is not the one the dependencies were installed from, an earlier one included.
if ! sha256sum --status -c node_modules/.brain-lock.sha256 2>/dev/null; then
  pnpm install --frozen-lockfile > "$WORK/install.log" 2>&1 || { tail -n 30 "$WORK/install.log" >&2; exit 1; }
  sha256sum pnpm-lock.yaml > node_modules/.brain-lock.sha256
fi
# What the services run, made from the commit just synced.
node scripts/bundle.mjs launcher store runner
# The code and its dependencies hold no secret; the users of the services read them.
chmod -R a+rX "$REMOTE_DIR/src"
SCRIPT

# ---- 5. the Governor ----
on_host "Start the Governor and wait for /health/ready$([ "$UPGRADE" = 1 ] && echo ', after adding the indexes of the commit')" <<'SCRIPT'
cd "$REMOTE_DIR"
# The indexes the commit's schema adds (step 1a), while nothing has the database open: the Governor is stopped for it. The step refuses
# while any process has it open, backs it up to archive/, and changes nothing unless the result is exactly the commit's schema.
if [ "$UPGRADE" = 1 ]; then
  [ -f src/scripts/ops.ts ] || { echo "!! commit ${COMMIT:0:12} has no index step (scripts/ops.ts): the Governor was not stopped" >&2; exit 1; }
  docker compose stop governor >/dev/null
  mkdir -p archive
  BACKUP="$REMOTE_DIR/archive/brain-before-indexes-$(date -u +%Y%m%dT%H%M%SZ).db"
  if ! (cd src && BRAIN_DATA_DIR="$REMOTE_DIR/data" node_modules/.bin/tsx scripts/ops.ts indexes apply --backup "$BACKUP" | sed 's/^/    /'); then
    echo "!! the indexes were not added and the database is as it was; the earlier Governor is started again" >&2
    docker compose start governor >/dev/null || true
    exit 1
  fi
fi
# A release folder without the digest of its files (release.digest) is used by nothing: it is moved aside, never deleted, and the
# Governor writes it again from its tag as it starts.
ASIDE="archive/released-$(date -u +%Y%m%dT%H%M%SZ)"
for release in data/released/*@*; do
  if [ -d "$release" ] && [ ! -e "$release/release.digest" ]; then
    mkdir -p "$ASIDE"
    mv "$release" "$ASIDE/"
    echo "    moved $release to $ASIDE: the Governor writes it again from its tag"
  fi
done
docker compose up -d governor
for try in $(seq 1 60); do
  if curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:3100/health/ready; then echo "    the Governor is ready"; exit 0; fi
  sleep 2
done
echo "!! the Governor is not ready after two minutes. The end of its log:" >&2
docker compose logs --no-color --tail=40 governor >&2 || true
exit 1
SCRIPT

# ---- 5b. the metrics scrape job ----
on_host "Let the host's vmagent scrape the Governor's /metrics (a marked block of victoria/vmagent.yml beside Brain's folder; skipped when that stack is not there)" <<'SCRIPT'
VMA="$(dirname "$REMOTE_DIR")/victoria/vmagent.yml"
if [ ! -f "$VMA" ] || ! docker inspect victoria-vmagent >/dev/null 2>&1; then
  echo "    no vmagent on this host: Brain's metrics are not scraped (see docs/wiki/ops-live-server.md)"
  exit 0
fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
umask 077
# Only the block between the two marker lines is ours; the rest of the file is left byte for byte as it is. The token is in the block, so
# the file is made readable by its owner and group only (vmagent reads it as root); it is never printed.
awk '/^# >>> brain-governor/{skip=1} !skip{print} /^# <<< brain-governor/{skip=0}' "$VMA" > "$WORK/base.yml"
{
  cat "$WORK/base.yml"
  cat <<BLOCK
# >>> brain-governor (written by Brain's scripts/deploy-demo.sh; edits between these lines are replaced)
  - job_name: brain-governor
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials: "$(cat "$REMOTE_DIR/metrics.token")"
    static_configs:
      - targets: ["127.0.0.1:3100"]
# <<< brain-governor
BLOCK
} > "$WORK/new.yml"
if cmp -s "$WORK/new.yml" "$VMA"; then echo "    the scrape job is already there"; exit 0; fi
# vmagent checks the file itself before the live one is touched; the host's file is kept once as vmagent.yml.before-brain.
if ! docker run --rm -v "$WORK/new.yml:/etc/vmagent.yml:ro" "$(docker inspect victoria-vmagent --format '{{.Image}}')" -promscrape.config=/etc/vmagent.yml -remoteWrite.url=http://127.0.0.1:9/api/v1/write -dryRun >/dev/null 2>&1; then
  echo "!! vmagent did not accept the new configuration: the host's vmagent.yml is untouched. Add the scrape job by hand (docs/wiki/ops-live-server.md)." >&2
  exit 0
fi
[ -e "$VMA.before-brain" ] || cp -p "$VMA" "$VMA.before-brain"
# Written in place: vmagent.yml is a single-file bind mount, which a replaced file would leave behind.
cat "$WORK/new.yml" > "$VMA"
chmod 640 "$VMA"
docker kill --signal=HUP victoria-vmagent >/dev/null
echo "    vmagent reloaded its configuration with the brain-governor job"
SCRIPT

# ---- 7. the users of the services and their folders ----
on_host "The users brain-launcher, brain-runner and brain-store, and who may open what (ownership changes only: nothing is moved or deleted)" <<'SCRIPT'
cd "$REMOTE_DIR"
# The services are stopped while their folders change hands: the launcher takes its containers with it, and what ran is run again.
for unit in brain-runner brain-launcher brain-store; do as_root systemctl stop "$unit.service" >/dev/null 2>&1 || true; done
getent group brain >/dev/null || as_root groupadd --system brain
for user in brain-launcher brain-runner brain-store; do
  id -u "$user" >/dev/null 2>&1 || as_root useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$user"
  # None of them is a member of the docker group: the launcher's service alone is given it, in its unit.
  if id -nG "$user" | tr ' ' '\n' | grep -qx docker; then as_root gpasswd -d "$user" docker >/dev/null; fi
done
as_root usermod -aG brain brain-launcher
as_root usermod -aG brain brain-runner
# Search only: the services reach src/ and their own folders, and list nothing else here. data/, archive/ and the configuration files
# stay the deploy user's alone.
chmod o+x "$REMOTE_DIR"
as_root install -d -o "$DEPLOY_USER" -g brain -m 0710 run
as_root install -d -o brain-launcher -g brain -m 0750 run/launcher
as_root install -d -o brain-launcher -g brain-launcher -m 0700 run/egress-grants
as_root chown -R brain-launcher:brain-launcher run/egress-grants
# The record of the privileged commands that already ran goes on in the socket's new folder.
if as_root test -f run/launcher.sock.effects && ! as_root test -e run/launcher/launcher.sock.effects; then
  as_root install -o brain-launcher -g brain-launcher -m 0600 run/launcher.sock.effects run/launcher/launcher.sock.effects
fi
as_root install -d -o brain-runner -g brain -m 0750 run/runner run/runner/attempts
as_root chown -R brain-runner:brain-runner run/runner
as_root chgrp brain run/runner
as_root chgrp -R brain run/runner/attempts
# Set-group-id: what the runner makes in an attempt stays readable by the launcher's group.
as_root chmod 0750 run/runner
as_root chmod 2750 run/runner/attempts
# The store's repositories: its own to write, the deploy user's group to read (pnpm brain backup).
as_root install -d -o brain-store -g "$(id -gn)" -m 2750 store
as_root chown -R "brain-store:$(id -gn)" store
as_root chmod -R g+rX,g-w,o-rwx store
as_root find store -type d -exec chmod g+s {} +
# Each user must be able to run Brain from src/, or its service would only restart for ever.
NODE="$(command -v node)"
for user in brain-launcher brain-runner brain-store; do
  as_root runuser -u "$user" -- sh -c 'cd "$1" && "$2" --check "apps/$3/dist/main.mjs"' sh "$REMOTE_DIR/src" "$NODE" "${user#brain-}" || { echo "!! $user cannot run Brain from $REMOTE_DIR/src: every folder above it must be searchable by that user, and Node installed for the whole host" >&2; exit 1; }
done
# What the host commands read beyond Docker. The launcher is given nothing here by itself: the operator decides, and the line says how.
for stack in "$(dirname "$REMOTE_DIR")"/*/; do
  [ "$stack" = "$REMOTE_DIR/" ] && continue
  for file in "$stack"docker-compose.yml "$stack"compose.yaml "$stack".env; do
    [ -e "$file" ] || continue
    as_root runuser -u brain-launcher -- test -r "$file" || echo "!! host.redeploy cannot read $file: sudo setfacl -R -m u:brain-launcher:rX $stack"
  done
done
# host.redeploy pulls as brain-launcher, which has none of the deploy user's registry logins.
if grep -qs '"auths"' "$HOME/.docker/config.json" && ! as_root test -s /var/lib/brain-launcher/.docker/config.json; then
  echo "!! host.redeploy cannot pull a private image: for each registry, sudo -u brain-launcher env HOME=/var/lib/brain-launcher docker login <registry>"
fi
if as_root test -d /etc/letsencrypt/live && ! as_root runuser -u brain-launcher -- ls /etc/letsencrypt/live >/dev/null 2>&1; then
  echo "!! host.cert-expiry cannot read the certificates: sudo setfacl -R -m u:brain-launcher:rX /etc/letsencrypt/live /etc/letsencrypt/archive"
fi
SCRIPT

# ---- 8. the egress proxy ----
on_host "Start the egress proxy" <<'SCRIPT'
# Sandboxes are on a network with no way out but this proxy. It may reach the Governor's model gateway on Docker's bridge
# address (host.docker.internal:3100) because that is granted here; every other private address is refused.
docker network inspect brain-internal >/dev/null 2>&1 || docker network create --internal brain-internal >/dev/null
docker rm -f brain-egress-proxy >/dev/null 2>&1 || true
DNS=()
for resolver in ${PROXY_DNS//,/ }; do DNS+=(--dns "$resolver"); done
# It runs as the launcher's user, which alone may open the folder of the grants.
docker run -d ${DNS[@]+"${DNS[@]}"} --restart unless-stopped --name brain-egress-proxy --user "$(id -u brain-launcher):$(id -g brain-launcher)" --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true --memory 256m --pids-limit 128 --add-host host.docker.internal:host-gateway \
  -e BRAIN_EGRESS_ALLOW_INTERNAL=host.docker.internal:3100 -v "$REMOTE_DIR/run/egress-grants:/grants:ro" brain-egress-proxy >/dev/null
docker network connect --alias brain-egress-proxy brain-internal brain-egress-proxy
SCRIPT

# ---- 9. the launcher, the store and the runner ----
on_host "Install and start brain-launcher, brain-store and brain-runner (one runner, engines $ENGINES)" <<'SCRIPT'
NODE="$(command -v node)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BRAIN_GID="$(getent group brain | cut -d: -f3)"
SANDBOX_USER="$(id -u brain-runner):$(id -g brain-runner)"
# Home folders are hidden from the services, unless Brain or the Node that runs it is in one: then they are read-only.
case "$REMOTE_DIR $NODE" in /home/*|/root/*|/run/user/*|*" /home/"*|*" /root/"*|*" /run/user/"*) PROTECT_HOME=read-only ;; *) PROTECT_HOME=true ;; esac
# What systemd holds each of the three to; each then names the folders it may write.
HARDENING="Environment=MALLOC_ARENA_MAX=1
Environment=MALLOC_MMAP_THRESHOLD_=131072
Environment=MALLOC_TRIM_THRESHOLD_=131072
Environment=MALLOC_TOP_PAD_=0
UMask=0027
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=$PROTECT_HOME
PrivateTmp=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true"
cat > "$WORK/brain-launcher.service" <<UNIT
[Unit]
Description=Brain launcher (starts sandboxes and runs the operator's host commands)
After=docker.service network-online.target
Wants=docker.service
[Service]
User=brain-launcher
Group=brain-launcher
SupplementaryGroups=docker brain
WorkingDirectory=$REMOTE_DIR/src
StateDirectory=brain-launcher
Environment=HOME=/var/lib/brain-launcher
Environment=BRAIN_LAUNCHER_SOCKET=$REMOTE_DIR/run/launcher/launcher.sock
Environment=BRAIN_LAUNCHER_SOCKET_GROUP=$BRAIN_GID
Environment=BRAIN_LAUNCHER_SANDBOX_USER=$SANDBOX_USER
Environment=BRAIN_LAUNCHER_ATTEMPTS_ROOT=$REMOTE_DIR/run/runner/attempts
Environment=BRAIN_LAUNCHER_EGRESS_GRANTS_DIR=$REMOTE_DIR/run/egress-grants
Environment=BRAIN_LAUNCHER_HOST_COMMANDS=/etc/brain/host-commands.json
$HARDENING
ReadWritePaths=$REMOTE_DIR/run/launcher $REMOTE_DIR/run/egress-grants
ExecStart=$NODE --max-semi-space-size=1 --optimize-for-size --v8-pool-size=1 --no-sparkplug apps/launcher/dist/main.mjs
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
cat > "$WORK/brain-store.service" <<UNIT
[Unit]
Description=Brain git store (where an attempt leaves the state the next one starts from)
After=network-online.target
[Service]
User=brain-store
Group=brain-store
WorkingDirectory=$REMOTE_DIR/src
StateDirectory=brain-store
Environment=HOME=/var/lib/brain-store
Environment=BRAIN_STORE_DIR=$REMOTE_DIR/store
Environment=BRAIN_STORE_PUBLIC_KEY_FILE=/etc/brain/store.pub
Environment=PORT=3110
# The Governor writes its public key when it starts. The store cannot open data/: root hands it that one file, read as the deploy user.
TimeoutStartSec=90
ExecStartPre=+/bin/sh -c 'until [ -s "$REMOTE_DIR/data/store.pub" ]; do sleep 1; done; umask 022; runuser -u $DEPLOY_USER -- cat "$REMOTE_DIR/data/store.pub" > /etc/brain/store.pub.new && mv -f /etc/brain/store.pub.new /etc/brain/store.pub'
$HARDENING
ReadWritePaths=$REMOTE_DIR/store
ExecStart=$NODE --max-semi-space-size=1 --optimize-for-size --v8-pool-size=1 --no-sparkplug apps/store/dist/main.mjs
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
cat > "$WORK/brain-runner.service" <<UNIT
[Unit]
Description=Brain runner
After=brain-launcher.service brain-store.service
Wants=brain-launcher.service brain-store.service
[Service]
User=brain-runner
Group=brain-runner
SupplementaryGroups=brain
WorkingDirectory=$REMOTE_DIR/src
StateDirectory=brain-runner
Environment=HOME=/var/lib/brain-runner
EnvironmentFile=$REMOTE_DIR/runner.env
# Stopping it drains it: the signal goes to the runner alone, which saves what runs within BRAIN_RUNNER_DRAIN_SECONDS (90), lets an
# approved call that is running finish within its own time (an hour at most), and exits.
KillMode=mixed
TimeoutStopSec=3900
$HARDENING
ReadWritePaths=$REMOTE_DIR/run/runner
ExecStart=$NODE --max-semi-space-size=1 --optimize-for-size --v8-pool-size=1 --no-sparkplug apps/runner/dist/main.mjs
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
as_root install -m 0644 "$WORK/brain-launcher.service" "$WORK/brain-store.service" "$WORK/brain-runner.service" /etc/systemd/system/
as_root systemctl daemon-reload
as_root systemctl stop brain-runner.service >/dev/null 2>&1 || true

ENV_FILE="$REMOTE_DIR/runner.env"
TOKEN_FILE="$REMOTE_DIR/run/governor/runner.token"
umask 077
cat > "$ENV_FILE" <<ENV
BRAIN_GOVERNOR_URL=http://127.0.0.1:3100
BRAIN_LAUNCHER_SOCKET=$REMOTE_DIR/run/launcher/launcher.sock
BRAIN_RUNNER_STATE_DIR=$REMOTE_DIR/run/runner
BRAIN_RUNNER_NAME=demo
BRAIN_RUNNER_ENGINES=$ENGINES
BRAIN_RUNNER_SLOTS=$SLOTS
BRAIN_RUNNER_CAPABILITIES=bash,python3,curl,git
BRAIN_RUNNER_SANDBOX_CPU_MILLICORES=$SANDBOX_CPU
BRAIN_RUNNER_SANDBOX_MEMORY_MB=$SANDBOX_MEMORY
ENV
[ -z "$RUNNER_MEMORY" ] || printf 'BRAIN_RUNNER_MEMORY_MB=%s\n' "$RUNNER_MEMORY" >> "$ENV_FILE"
[ -z "$RUNNER_CPU" ] || printf 'BRAIN_RUNNER_CPU_MILLICORES=%s\n' "$RUNNER_CPU" >> "$ENV_FILE"
# A runner that may hold more than the host has would compete for memory instead of making work wait for room.
HOST_MB="$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)"
HELD_MB="${RUNNER_MEMORY:-$((SLOTS * SANDBOX_MEMORY))}"
[ "$HELD_MB" -le "$HOST_MB" ] || echo "!! the runner may hold $HELD_MB MB and this host has $HOST_MB MB: set BRAIN_DEPLOY_RUNNER_MEMORY_MB"
# The Governor leaves a one-use token while it has no runner (BRAIN_LOCAL_RUNNER_TOKEN_FILE). It lasts fifteen minutes, so one
# that has aged is made again by restarting the Governor. A credential from an earlier data directory would not be known to it.
if [ -s "$TOKEN_FILE" ]; then
  if [ -n "$(find "$TOKEN_FILE" -mmin +10)" ]; then
    (cd "$REMOTE_DIR" && docker compose restart governor >/dev/null)
    for try in $(seq 1 60); do curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:3100/health/ready && break; sleep 2; done
  fi
  as_root rm -f "$REMOTE_DIR/run/runner/credential"
  printf 'BRAIN_RUNNER_ENROLL_TOKEN=%s\n' "$(cat "$TOKEN_FILE")" >> "$ENV_FILE"
  ENROLLING=1
else
  ENROLLING=0
fi
as_root systemctl enable brain-launcher.service brain-store.service brain-runner.service >/dev/null 2>&1
as_root systemctl restart brain-store.service
as_root systemctl restart brain-launcher.service
for try in $(seq 1 30); do as_root test -S "$REMOTE_DIR/run/launcher/launcher.sock" && break; sleep 1; done
as_root test -S "$REMOTE_DIR/run/launcher/launcher.sock" || { echo "!! the launcher did not open its socket: journalctl -u brain-launcher -n 40" >&2; exit 1; }
as_root systemctl start brain-runner.service
if [ "$ENROLLING" = 1 ]; then
  for try in $(seq 1 30); do as_root test -s "$REMOTE_DIR/run/runner/credential" && break; sleep 1; done
  # The token is used: it leaves the env file and the disk.
  sed -i '/^BRAIN_RUNNER_ENROLL_TOKEN=/d' "$ENV_FILE"
  rm -f "$TOKEN_FILE"
  as_root test -s "$REMOTE_DIR/run/runner/credential" || { echo "!! the runner did not enrol: journalctl -u brain-runner -n 40" >&2; exit 1; }
  echo "    the runner enrolled"
fi
SCRIPT

# ---- 10. backups ----
on_host "The nightly backup and the monthly restore rehearsal (only with $REMOTE_DIR/backup.env)" <<'SCRIPT'
if [ -r "$REMOTE_DIR/backup.env" ]; then
  chmod +x "$REMOTE_DIR/src/deploy/demo/backup/backup-live.sh" "$REMOTE_DIR/src/deploy/demo/backup/restore-test.sh"
  # The units name the scripts in this deploy folder.
  for unit in brain-backup.service brain-restore-test.service; do sed "s|@DIR@|$REMOTE_DIR|g" "$REMOTE_DIR/src/deploy/demo/backup/$unit" > "$REMOTE_DIR/run/$unit"; done
  as_root install -m 0644 "$REMOTE_DIR/run/brain-backup.service" "$REMOTE_DIR/src/deploy/demo/backup/brain-backup.timer" \
    "$REMOTE_DIR/run/brain-restore-test.service" "$REMOTE_DIR/src/deploy/demo/backup/brain-restore-test.timer" /etc/systemd/system/
  rm -f "$REMOTE_DIR/run/brain-backup.service" "$REMOTE_DIR/run/brain-restore-test.service"
  as_root systemctl daemon-reload
  as_root systemctl enable --now brain-backup.timer brain-restore-test.timer >/dev/null 2>&1
  echo "    the backup timers are on"
else
  echo "    no $REMOTE_DIR/backup.env on the host: nightly backups are NOT scheduled (it names BRAIN_BACKUP_HOST)"
fi
SCRIPT

# ---- 11. checks ----
on_host "Checks" <<'SCRIPT'
for unit in brain-launcher brain-store brain-runner; do echo "    $unit: $(systemctl is-active "$unit" || true)"; done
echo "    governor: $(curl -fsS --max-time 5 http://127.0.0.1:3100/health/ready || echo 'NOT READY')"
# The git store is where work passes from one attempt to the next: another service on its port, or a store that did not start, must stop the deploy.
STORE_OK=0
for try in $(seq 1 20); do [ "$(curl -fsS --max-time 3 http://127.0.0.1:3110/health 2>/dev/null)" = "ok" ] && { STORE_OK=1; break; }; sleep 1; done
if [ "$STORE_OK" = 1 ]; then echo "    git store: answers on 127.0.0.1:3110"; else echo "!! the git store does not answer on 127.0.0.1:3110 (is another service on that port?): journalctl -u brain-store -n 40" >&2; exit 1; fi
# What an engine in a sandbox needs: the proxy's container reaching the Governor on Docker's bridge address.
if docker exec brain-egress-proxy node -e "fetch('http://host.docker.internal:3100/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
  echo "    sandboxes reach the model gateway"
else
  echo "!! the egress proxy cannot reach the Governor at host.docker.internal:3100: engines in sandboxes will get no model. Check the host's firewall for the Docker bridge." >&2
fi
# A resolver that drops queries shows as health checks and installs failing now and then: twenty lookups of this Brain's own name.
if docker exec -e NAME="$DOMAIN" brain-egress-proxy node -e "const {lookup}=require('node:dns/promises');(async()=>{let bad=0;for(let i=0;i<20;i++){const t=Date.now();try{await lookup(process.env.NAME,{all:true})}catch{bad++;continue}if(Date.now()-t>1000)bad++}console.log('    the egress proxy resolves names: '+(20-bad)+' of 20 within a second');process.exit(bad?1:0)})()"; then
  :
else
  echo "!! the egress proxy's resolver fails or is slow: set BRAIN_DEPLOY_PROXY_DNS to resolvers that answer, and deploy again." >&2
fi
if [ -s "$REMOTE_DIR/data/setup.token" ]; then
  echo "    This is a fresh install. Create the first account here:"
  echo "      https://$DOMAIN/#token=$(cat "$REMOTE_DIR/data/setup.token")"
fi
SCRIPT

# ---- 12. the packs shipped with the commit ----
# A workspace reads a pack from a release of the admin workspace's copy, which the sync above does not touch. A call that fails on the
# connection is tried again after 5, 10 and 20 seconds (scripts/brain-client.ts), with the same idempotency key.
DELIVER="BRAIN_URL=https://$DOMAIN BRAIN_ADMIN_EMAIL=... BRAIN_ADMIN_PASSWORD=... pnpm packs:deliver   (from a checkout of ${COMMIT:0:12})"
ADMIN=0
if [ "$DRY" = 1 ] || { [ -n "${BRAIN_ADMIN_EMAIL:-}" ] && [ -n "${BRAIN_ADMIN_PASSWORD:-}" ]; }; then ADMIN=1; fi
if [ "$ADMIN" = 1 ]; then
  if locally "Deliver the shipped packs: write them into the admin workspace's copies, release those that changed, move every workspace to them"     env BRAIN_URL="https://$DOMAIN" "$TSX" scripts/deliver-packs.ts "$STAGE/packs"; then
    note "packs: $([ "$DRY" = 1 ] && echo "not delivered (dry run)" || echo delivered)"
  else
    echo "!! the packs were not delivered; run: $DELIVER" >&2
    note "!! packs: NOT delivered; run: $DELIVER"
  fi
else
  echo "!! the shipped packs were not delivered (no BRAIN_ADMIN_EMAIL and BRAIN_ADMIN_PASSWORD): workspaces keep the releases they have. Run: $DELIVER"
  note "!! packs: not delivered (no admin account given)"
fi

# ---- 13. what the Brain says of itself: every workspace's readiness and the Governor's memory (scripts/ops.ts) ----
# Read only; what they find is said in the summary and does not fail the deploy.
if [ "$ADMIN" = 1 ]; then
  for what in check memory; do
    SAID="" STATUS=0
    SAID="$(locally "Read the $what of the Brain at https://$DOMAIN (pnpm ops $what)" env BRAIN_URL="https://$DOMAIN" "$TSX" scripts/ops.ts "$what" 2>&1)" || STATUS=$?
    echo "$SAID"
    if [ "$DRY" = 1 ]; then note "$what: not read (dry run)"
    else note "$([ "$STATUS" = 0 ] || printf '!! ')$what: $(printf '%s\n' "$SAID" | tail -n 1)"; fi
  done
else
  note "check and memory: not read (no admin account given)"
fi

note "https://$DOMAIN"

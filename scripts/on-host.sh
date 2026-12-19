# shellcheck shell=bash
# What scripts/deploy-demo.sh and scripts/ops.sh share (sourced by both, never run): where the host is, and how a script runs there.
# The caller sets DRY (1: print every action, do none, read no credential) and may add names to HOST_VARS before it calls host_settings.
#
# Environment (nothing of an instance is in this repository: each comes from the environment or the private file, and a run without one
# stops; a dry run prints stand-ins):
#   BRAIN_OPS_ENV_FILE   a dotenv file read when BRAIN_DEPLOY_SUDO_PASSWORD is not set; it may hold any variable below. Its values
#                            are never printed. No default: unset, only the environment is read.
#   BRAIN_DEPLOY_HOST  BRAIN_DEPLOY_PORT  BRAIN_DEPLOY_USER  BRAIN_DEPLOY_DIR  BRAIN_DEMO_DOMAIN   the host, its ssh port, the user that
#                            deploys, Brain's folder there and Brain's public name (all required)
#   BRAIN_DEPLOY_SUDO_PASSWORD   the deploy user's sudo password, for the scripts that need root (need_sudo_password)

HOST_VARS=(REMOTE_DIR DOMAIN DEPLOY_USER COMMIT)
SUMMARY=()
STEP=""

# Reads the settings, and the private file when there is no password in the environment (never in a dry run).
host_settings() {
  local file="${BRAIN_OPS_ENV_FILE:-}" name missing=()
  if [ "$DRY" != 1 ] && [ -z "${BRAIN_DEPLOY_SUDO_PASSWORD:-}" ] && [ -n "$file" ] && [ -r "$file" ]; then
    set -a; # shellcheck disable=SC1090
    . "$file"; set +a
  fi
  for name in BRAIN_DEPLOY_HOST BRAIN_DEPLOY_PORT BRAIN_DEPLOY_USER BRAIN_DEPLOY_DIR BRAIN_DEMO_DOMAIN; do [ -n "${!name:-}" ] || missing+=("$name"); done
  if [ "${#missing[@]}" -gt 0 ] && [ "$DRY" != 1 ]; then
    echo "set ${missing[*]} (in the environment, or in the file BRAIN_OPS_ENV_FILE names): nothing of the host is in the repository" >&2
    exit 1
  fi
  # A dry run without them prints stand-ins, and connects to nothing.
  HOST="${BRAIN_DEPLOY_HOST:-host.example}"
  PORT="${BRAIN_DEPLOY_PORT:-22}"
  USER_SSH="${BRAIN_DEPLOY_USER:-deploy}"
  DEPLOY_USER="$USER_SSH"
  REMOTE_DIR="${BRAIN_DEPLOY_DIR:-/srv/brain}"
  DOMAIN="${BRAIN_DEMO_DOMAIN:-brain.example}"
  TARGET="$USER_SSH@$HOST"
  COMMIT="${COMMIT:-}"
  SUDO_PASSWORD=""
  [[ "$PORT" =~ ^[1-9][0-9]*$ ]] || { echo "the port must be a positive integer" >&2; exit 1; }
  [[ "$REMOTE_DIR" =~ ^/[A-Za-z0-9._/-]+$ && "$DOMAIN" =~ ^[a-z0-9.-]+$ && "$USER_SSH" =~ ^[a-z_][a-z0-9_-]*$ && "$HOST" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "the host, the deploy directory, the domain or the user is not written as expected" >&2; exit 1; }
}

# The sudo password the scripts run as root with; a dry run prints a stand-in.
need_sudo_password() {
  if [ "$DRY" = 1 ]; then SUDO_PASSWORD="<the sudo password>"; return 0; fi
  : "${BRAIN_DEPLOY_SUDO_PASSWORD:?set BRAIN_DEPLOY_SUDO_PASSWORD to the sudo password of the deploy user}"
  SUDO_PASSWORD="$BRAIN_DEPLOY_SUDO_PASSWORD"
}

# What every script run on the host starts with: the settings named in HOST_VARS, and as_root. The sudo password travels in the script,
# on the connection's standard input: it is never in a command line, on either machine, and never in a file.
prelude() {
  local name
  printf 'set -euo pipefail\n'
  for name in "${HOST_VARS[@]}"; do printf '%s=%q\n' "$name" "${!name}"; done
  printf 'SUDO_PASSWORD=%q\n' "$SUDO_PASSWORD"
  printf 'as_root() { sudo -k -S -p "" "$@" <<<"$SUDO_PASSWORD"; }\n'
}

# The script as the host runs it: one group with no standard input, so the host's shell has read all of it before any command of it could.
host_script() { prelude; printf '{\n%s\n} </dev/null\n' "$1"; }

# on_host "what it does" <<'SCRIPT' ... SCRIPT     runs the script on the host, or prints it in a dry run.
on_host() {
  local body
  body="$(cat)"
  STEP="$1"
  echo "==> $1"
  if [ "$DRY" = 1 ]; then
    host_script "$body" | sed "s/^/    [on $HOST] /"
    return 0
  fi
  host_script "$body" | ssh -p "$PORT" -o ConnectTimeout=15 "$TARGET" 'bash -s'
}

# from_host "what it reads" <<'SCRIPT' ... SCRIPT  runs the script on the host and prints only what it writes, for the caller to read; a dry
# run prints the script on the error output and nothing else.
from_host() {
  local body
  body="$(cat)"
  STEP="$1"
  echo "==> $1" >&2
  if [ "$DRY" = 1 ]; then
    host_script "$body" | sed "s/^/    [on $HOST] /" >&2
    return 0
  fi
  host_script "$body" | ssh -p "$PORT" -o ConnectTimeout=15 "$TARGET" 'bash -s'
}

# locally "what it does" command...     runs a command on this machine, or prints it in a dry run.
locally() {
  STEP="$1"
  echo "==> $1"
  shift
  if [ "$DRY" = 1 ]; then
    printf '    [here]'; printf ' %q' "$@"; printf '\n'
    return 0
  fi
  "$@"
}

# note "line"   keeps a line for the summary printed at the end.
note() { SUMMARY+=("$1"); }

# print_summary <exit status>   prints what was noted and, for a run that failed, where it stopped.
print_summary() {
  local line
  echo
  echo "==> Summary"
  for line in "${SUMMARY[@]+"${SUMMARY[@]}"}"; do echo "    $line"; done
  if [ "$1" != 0 ]; then echo "    !! stopped at: ${STEP:-the start} (exit $1)"; fi
}

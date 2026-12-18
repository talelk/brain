#!/usr/bin/env bash
# `pnpm ops <command>`: the operator's commands (docs/architecture.md section 1, "Operator commands").
#
#   check | memory | indexes ...   scripts/ops.ts, on this machine (it says what each does and reads)
#   backup [--fetch <folder>]      on the host: `pnpm brain backup` of its data into <BRAIN_DEPLOY_DIR>/backups/, and with --fetch a copy
#                                  of that archive here. The archive holds the key that encrypts the Brain's secrets.
#   remote <script> [--dry-run]    on the host: runs the script (a file, or - for standard input) as one group, after the same prelude
#                                  scripts/deploy-demo.sh gives its steps: REMOTE_DIR, DOMAIN, DEPLOY_USER, and as_root, which runs a
#                                  command as root with the sudo password given on standard input.
#
# The host comes from scripts/on-host.sh (BRAIN_DEPLOY_HOST, BRAIN_DEPLOY_PORT, BRAIN_DEPLOY_USER, BRAIN_DEPLOY_DIR, BRAIN_OPS_ENV_FILE).
set -euo pipefail
cd "$(dirname "$0")/.."

COMMAND="${1:-}"
[ $# -gt 0 ] && shift
case "$COMMAND" in
  check|memory|indexes) exec node_modules/.bin/tsx scripts/ops.ts "$COMMAND" "$@" ;;
esac

DRY=0
FETCH=""
SCRIPT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --fetch) FETCH="${2:?say into which folder: --fetch <folder>}"; shift ;;
    *) [ -z "$SCRIPT" ] || { echo "one script at a time" >&2; exit 2; }; SCRIPT="$1" ;;
  esac
  shift
done
# shellcheck source=scripts/on-host.sh
. scripts/on-host.sh
host_settings

case "$COMMAND" in
  backup)
    [ -z "$SCRIPT" ] || { echo "usage: pnpm ops backup [--fetch <folder>] [--dry-run]" >&2; exit 2; }
    # The data and the store are the deploy user's to read: no root is needed.
    MADE="$(from_host "Back up the Brain's data on $HOST (pnpm brain backup)" <<'SCRIPT'
cd "$REMOTE_DIR/src"
FILE="$REMOTE_DIR/backups/brain-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
mkdir -p "$REMOTE_DIR/backups"
chmod 700 "$REMOTE_DIR/backups"
BRAIN_HOME="$REMOTE_DIR" BRAIN_DATA_DIR="$REMOTE_DIR/data" pnpm --silent brain backup "$FILE" >&2
echo "$FILE"
SCRIPT
)"
    if [ "$DRY" = 1 ]; then exit 0; fi
    echo "the backup is on the host: $MADE"
    if [ -n "$FETCH" ]; then
      mkdir -p "$FETCH"
      locally "Copy it here, into $FETCH" rsync -a --chmod=F600 -e "ssh -p $PORT -o ConnectTimeout=15" "$TARGET:$MADE" "$FETCH/"
      echo "copied to $FETCH/$(basename "$MADE")"
    fi
    ;;
  remote)
    [ -n "$SCRIPT" ] || { echo "usage: pnpm ops remote <script file, or - for standard input> [--dry-run]" >&2; exit 2; }
    need_sudo_password
    if [ "$SCRIPT" = - ]; then BODY="$(cat)"; else BODY="$(cat -- "$SCRIPT")"; fi
    on_host "Run ${SCRIPT/#-/standard input} on $HOST" <<<"$BODY"
    ;;
  *)
    echo "usage: pnpm ops check | memory | indexes plan|apply | backup [--fetch <folder>] | remote <script>   (add --dry-run to backup or remote to see what it would run)" >&2
    exit 2
    ;;
esac

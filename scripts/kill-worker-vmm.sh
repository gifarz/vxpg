#!/usr/bin/env bash
set -euo pipefail

# Execute a real OS SIGKILL (kill -9) directly against the live virtax-vmm process
# hosting the active PostgreSQL VM on the specified 2-worker CI node.
# Usage: scripts/kill-worker-vmm.sh <worker-name> <machine-id>

WORKER="${1:?worker name required (worker-0 or worker-1)}"
MACHINE_ID="${2:-}"

case "$WORKER" in
  worker-0) SSH_HOST="virtax-node0" ;;
  worker-1) SSH_HOST="virtax-node1" ;;
  *) echo "Unknown worker: $WORKER" >&2; exit 1 ;;
esac

ssh -n -o BatchMode=yes -o ConnectTimeout=5 "$SSH_HOST" "sudo bash -s" <<'EOF'
set -euo pipefail
best_pid=""
best_rss=0
for pid in $(pgrep -x virtax-vmm 2>/dev/null || true); do
  # Prefer virtax-vmm processes holding an active VM TAP interface (skips idle spare VMMs).
  has_tap=0
  if grep -qs '^iff:[[:space:]]*virtax-x' /proc/"$pid"/fdinfo/* 2>/dev/null; then
    has_tap=1
  fi
  rss=$(awk '/^VmRSS:/{print $2}' /proc/"$pid"/status 2>/dev/null || echo 0)
  score=$(( has_tap * 100000000 + rss ))
  if [ "$score" -gt "$best_rss" ]; then
    best_rss="$score"
    best_pid="$pid"
  fi
done
if [ -z "$best_pid" ]; then
  echo "ERROR: no running virtax-vmm process found on $(hostname)" >&2
  exit 1
fi
kill -9 "$best_pid"
echo "KILLED_PID=${best_pid} HOST=$(hostname)"
EOF

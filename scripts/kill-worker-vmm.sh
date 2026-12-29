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

# Do NOT pass -n to ssh here: we pipe the remote script over stdin (<<'EOF').
ssh -o BatchMode=yes -o ConnectTimeout=5 "$SSH_HOST" "sudo bash -s -- '${MACHINE_ID}'" <<'EOF'
set -euo pipefail
TARGET_MCH="${1:-}"
best_pid=""
best_rss=0

# 1. If virtax-worker logged the exact VMM PID for TARGET_MCH, use it when still alive.
if [ -n "$TARGET_MCH" ]; then
  logged_pid=$(journalctl -u virtax-worker --no-pager -n 400 2>/dev/null \
    | grep -F "$TARGET_MCH" \
    | grep -oE 'pid=[0-9]+' \
    | tail -n 1 \
    | cut -d= -f2 || true)
  if [ -n "$logged_pid" ] && kill -0 "$logged_pid" 2>/dev/null; then
    comm=$(cat "/proc/${logged_pid}/comm" 2>/dev/null || true)
    if [ "$comm" = "virtax-vmm" ]; then
      best_pid="$logged_pid"
    fi
  fi
fi

# 2. Fallback: select the active virtax-vmm holding a virtax-x* TAP interface (highest VmRSS).
if [ -z "$best_pid" ]; then
  for pid in $(pgrep -x virtax-vmm 2>/dev/null || true); do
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
fi

if [ -z "$best_pid" ]; then
  echo "ERROR: no running virtax-vmm process found on $(hostname) for ${TARGET_MCH}" >&2
  ps -eo pid,ppid,comm,rss,args | grep -E 'virtax|PID' >&2 || true
  exit 1
fi

kill -9 "$best_pid"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if ! kill -0 "$best_pid" 2>/dev/null; then
    break
  fi
  sleep 0.1
done
echo "KILLED_PID=${best_pid} HOST=$(hostname) MACHINE_ID=${TARGET_MCH}"
EOF

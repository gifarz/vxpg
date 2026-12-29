# Reproducing `vxpg` Proofs, Benchmarks & Live KVM CI

This guide documents how to reproduce all committed evidence in `docs/` — offline (no cluster), automatically on free GitHub Actions `ubuntu-26.04` KVM runners, or on a self-hosted 1-worker / 2-worker `virtax 0.1.21+` cluster.

## 1. Offline Verification (60 seconds, no cluster required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```
(On an Ubuntu 24.04/26.04 KVM host, run `./try` — or `./try --prove` — for one-command `virtax` bootstrap, stateful eBPF probe startup, offline tests, and live demo.)

- Runs `58` Vitest tests (including autonomous hot-standby failover with `< 2 s` detection assertion, concurrent multi-client `lrupsc_1_0` shadow statement isolation, coordinated hibernate/wake, cross-turn shadow prepared statements, O(1) diff, 10-kill OS `SIGKILL` chaos matrix, 65-generation `pg_basebackup` compaction, fail-closed `acquireDrain()`, and auto-pinning + eBPF idle deferral; plus `25` Go/eBPF tests and live PG 17.12 `vxpg_cow.so` + `/proc/self/pagemap` container tests in CI = `83` unit/integration tests).
- `scripts/verify-evidence.mjs` recomputes every median, min/max, ratio, invariant count, `vxpg_cow.so` `n=5` (`data_checksums=on`), `32MB/appdb` (`sharedBlksRead === 0`, `buffersSkippedEvicted > 0`, `visibilityMapPagesSet > 0`, `relallvisibleUpdates > 0`, `indexOnlyScanWithoutAnalyze === true`, `indexOnlyScanHeapFetches === 0`, `sharedCatalogBuffersScanned > 0`, `opensslReseeds > 0`), auth-time `mmapEpochActive === true` + `atforkAuthReseeds > 0` + `10/10` cross-fork SCRAM nonces (`0` collisions), Netlink `0 ms` attach + IPv6 anti-spoofing, `169.254.169.254` `403` admin lockdown, stateful eBPF `TCX_DROP` (`nonTcp`, `frag`, `spoof`, `conntrack`), **live real-VM eBPF hibernated TCP keepalive + ringbuf wake gate (`Exp O`: `realVirtaxVm === true`, `sameClientPort === true`, `proxyRingbufWakes >= 1`)**, live VM-to-VM binary `pg_basebackup` `58→1→65` compaction preserving `work_mem=17MB` + `/*+ vxpg_fork */` offload, 50-branch active `put_away` (`heldPutAwayMiB = 1,879.21 MiB`), mid-write concurrent real `kill -9 virtax-vmm` + autonomous failover (`3/3`, `detectionMs < 5000`, `activeWritersDuringKill >= 4`), and all **8** byte-for-byte `docs/` ↔ `site/` mirrors across:
  - Unified 3/3 Green Public GitHub Actions Stock `virtax 0.1.26` Run `52521926403` (`55b801a`):
    - `docs/proof-virtax-0.1.26-ci-l1.json` + `docs/bench-results-virtax-0.1.26-ci-l1.json` + `docs/proof-ebpf-hibernate-gate-0.1.26-ci.json`
    - `docs/proof-density50-virtax-0.1.26-ci-l1.json` (`put_away = 25GiB`, `keep = 1850MiB`, `overcommit = 2.0`, `1,879.21 MiB` actively paged, `14.02×` kernel RAM dedup)
    - `docs/proof-exp-l-2worker-ci-0.1.26.json` (`5× move + 3× mid-write real kill -9 virtax-vmm + autonomous hot-standby RPO = 0 + auto-rearm`)
  - Historical `virtax 0.1.24` 50-Branch Warm CoW Density (`docs/proof-density50-virtax-0.1.24-ci-l1.json`, Run `52197367008`)
  - High-N 2-Worker NVMe-oF TCP RPO = 0 Torture Proof (`docs/proof-exp-l-2worker-0.1.24.json`)
  - 2-Worker NVMe-oF TCP 450k-row / 12-branch proof (`docs/proof-virtax-0.1.21.json` + `docs/bench-results-virtax-0.1.21-l3.json`)

## 2. Public Free GitHub Actions Live KVM CI (`.github/workflows/live-virtax.yml`)

Every successful `CI & Publish GHCR Service Images` run on `main` (or manual `workflow_dispatch`) triggers `.github/workflows/live-virtax.yml` running **all 3 live stock `virtax 0.1.26` jobs in parallel** on `ubuntu-26.04` (Linux `7.0.0-1024-azure` with `/dev/kvm`):
1. **`live-kvm-proof`:** builds `vxpg` + `services/ebpf/vxpg_tap.bpf.o`, bootstraps stock `virtax 0.1.26` via `scripts/ci-bootstrap-virtax.sh`, launches `vxpg-tap-probe` (`Anchor: link.Head()` + Netlink), runs `vxpg init`, `vxpg doctor`, `vxpg bench --runs 3`, `vxpg prove --ext-trials 5` (`Exp A–K`, `Exp M v4`), and `node dist/cli.js prove-hibernate-gate` (Live Real-VM `Exp O`), asserting every invariant with `jq -e`.
2. **`live-density50`:** pre-zeroes `/var/lib/virtax/put-away` (`25 GiB`) for `virtax 0.1.26` FIEMAP `Prepared::Kept`, configures `keep = "1850MiB"` + `overcommit = 2.0`, boots 50 live `512 MiB` PG17 branches (`25.6 GiB` virtual on `15 GiB` RAM), verifies `50/50` full table scans, and asserts `/dev/virtax-control` ABI v2 `HELD RAM` + `heldPutAwayMiB > 0`.
3. **`live-2worker-exp-l`:** spins up a nested 2-worker NVMe-oF TCP stock `virtax 0.1.26` cluster via `scripts/ci-bootstrap-2worker-nvmeof.sh` and runs `5× live move + 3× mid-write real kill -9 virtax-vmm` (`scripts/kill-worker-vmm.sh`) under 4 concurrent active TLS writers, survived autonomously by `startProxy({ autoFailover: { enabled: true } })` (`0` lost commits, `0` drops, `3/3` auto-rearms, `pg_amcheck = 0`).

## 3. Self-Hosted `virtax 0.1.21+` Cluster (1-Worker or 2-Worker NVMe-oF TCP)

1. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to `55b801a9cc38d0abf6fb71feb2ba17efe6195a0a`) to your `cluster.toml`, setting `adminToken` for `vxpg-host`'s `:9465` host-only admin listener, then apply:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

2. Build and start `vxpg-tap-probe` on each `virtax` worker (required for Netlink stateful eBPF `TCX_DROP`, `vxpg_tcx_hibernate_gate`, `idleSeconds`, and `/dev/virtax-control` ABI v2 telemetry):

```bash
sudo apt-get install -y clang llvm libbpf-dev linux-libc-dev
make -C services/ebpf all test
sudo systemd-run --unit=vxpg-tap-probe \
  "$PWD/services/ebpf/vxpg-tap-probe" \
  --bpf-obj "$PWD/services/ebpf/vxpg_tap.bpf.o" \
  --listen 127.0.0.1:9464 \
  --pin /sys/fs/bpf/vxpg_tap_stats \
  --stats-file /run/vxpg-tap-stats.json \
  --virtax-control-file /run/vxpg-virtax-control.json \
  --admin-token "$VXPG_TAP_ADMIN_TOKEN"
```

3. Run benchmarks, the full proof suite, 50-branch density, or the 2-worker RPO = 0 harness:

```bash
export PATH="/usr/lib/postgresql/17/bin:$PATH"
export VIRTAX_API="127.0.0.1"
export VIRTAX_API_KEY="$(cat /path/to/.virtax-state/api-key)"
export VXPG_HOST_ADMIN_TOKEN="<your-admin-token>"
export VXPG_HOST_ADMIN_URL="http://127.0.0.1:9465"

npm ci && npm run build
node dist/cli.js init --force
node dist/cli.js doctor
node dist/cli.js bench --runs 3 --out docs/bench-results-virtax-0.1.26-ci-l1.json

# Full suite (Exp A-K + M v4):
node dist/cli.js prove \
  --rows 80000 --writers 4 --trials 2 --cache-pairs 2 --density-count 4 --ext-trials 5 \
  --memory 512 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:55b801a9cc38d0abf6fb71feb2ba17efe6195a0a \
  --worker-mem-cmd "cat /proc/meminfo" \
  --out docs/proof-virtax-0.1.26-ci-l1.json

# Live Real-VM eBPF Hibernated TCP Keepalive + Ringbuf Wake Gate (Exp O):
node dist/cli.js prove-hibernate-gate --probe-url http://127.0.0.1:9464 --sleep-sec 5 \
  --out docs/proof-ebpf-hibernate-gate-0.1.26-ci.json

# 50-Branch warm CoW density proof (25.6 GiB virtual RAM on 0.1.26 with put_away + keep=1850MiB + overcommit=2.0):
node dist/cli.js prove-density50 --count 50 --rows 200000 --memory 512 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:55b801a9cc38d0abf6fb71feb2ba17efe6195a0a \
  --out docs/proof-density50-virtax-0.1.26-ci-l1.json

# 2-Worker NVMe-oF TCP Real OS kill -9 + Autonomous Hot-Standby RPO = 0 proof:
export VXPG_WORKER_ADMIN_URLS="worker-0=http://192.168.100.10:9465,worker-1=http://192.168.100.11:9465"
node dist/cli.js prove --only-exp-l --clients 4 --moves 5 --failovers 3 \
  --kill-vmm-cmd "$PWD/scripts/kill-worker-vmm.sh {worker} {machineId}" \
  --out docs/proof-exp-l-2worker-ci-0.1.26.json
```

For multi-worker NVMe-oF TCP bootstrapping on a KVM host (requires a `>= 256 GiB` sparse pool so each worker gets a 64 GiB slab), see [`scripts/ci-bootstrap-2worker-nvmeof.sh`](../scripts/ci-bootstrap-2worker-nvmeof.sh).

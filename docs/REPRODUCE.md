# Reproducing `vxpg` Proofs, Benchmarks & Live KVM CI

This guide documents how to reproduce all committed evidence in `docs/` — offline (no cluster), automatically on free GitHub Actions `ubuntu-26.04` KVM runners, or on a self-hosted 1-worker / 2-worker `virtax 0.1.21+` cluster.

## 1. Offline Verification (60 seconds, no cluster required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```
(On an Ubuntu 24.04/26.04 KVM host, run `./try` — or `./try --prove` — for one-command `virtax` bootstrap, stateful eBPF probe startup, offline tests, and live demo.)

- Runs `71` Vitest tests (including live in-flight `COPY ... TO STDOUT` warm-fork rescue during `ALTER TABLE`, AWS4-HMAC-SHA256 S3 archival + fork fencing, `vxpg merge` parser/coalescer/conflict/`xmin`-CAS + `upto_lsn` pinning, autonomous hot-standby failover, 63-byte `NAMEDATALEN` shadow statement isolation, coordinated hibernate/wake, O(1) diff, 10-kill OS `SIGKILL` chaos matrix, 65-generation `pg_basebackup` compaction, fail-closed `acquireDrain()`, and auto-pinning + eBPF idle deferral; plus `28` Go/eBPF tests including dual-stack `0x0800`/`0x86DD` `AF_PACKET` frame rewriting, `IntersectPageRuns` GPA↔`HOLDS` attribution, `TestMergePagePFNs`, and live PG 17.12 `vxpg_cow.so` + posting-list + `vxpg_shared_buffer_vaddrs` container tests in CI = `99` unit/integration tests).
- `scripts/verify-evidence.mjs` recomputes every median, min/max, ratio, invariant count, `vxpg_cow.so` `n=5` (`data_checksums=on`), **guest `/proc/<pid>/pagemap` GPA ↔ host `/dev/virtax-control` ABI v2 `HOLDS` attribution (`m_rows` `11,430 → 0`, `BufferBlocks` `11,495 → 65`)**, **`postingListsHinted >= 1`**, `32MB/appdb` (`sharedBlksRead === 0`, `buffersSkippedEvicted > 0`, `visibilityMapPagesSet > 0`, `relallvisibleUpdates > 0`, `indexOnlyScanWithoutAnalyze === true`, `indexOnlyScanHeapFetches === 0`, `sharedCatalogBuffersScanned > 0`, `opensslReseeds > 0`), auth-time `mmapEpochActive === true` + `atforkAuthReseeds > 0` + `10/10` cross-fork SCRAM nonces (`0` collisions), Netlink `0 ms` attach + IPv6 anti-spoofing, `169.254.169.254` `403` admin lockdown, stateful eBPF `TCX_DROP`, **live real-VM multi-frame burst RFC 7323 eBPF keepalive + zero-RTO `AF_PACKET` replay (`Exp O`: `ringbufCapturedBytes >= 2400`, `multiFrameBurstReplayed === true`, `wakePacketsReplayed >= 2`)**, **live conflict-checked fork-rehearsed `xmin`-CAS branch merge (`Exp P`)**, **live 40k-row in-flight `COPY` warm-fork rescue during `ALTER TABLE` (`Exp Q`)**, **live two-layer fork-fenced S3 WAL archival + fresh-cluster DR PITR (`Exp R`)**, live VM-to-VM binary `pg_basebackup` `58→1→65` compaction, 50-branch active `put_away`, mid-write concurrent real `kill -9 virtax-vmm` + autonomous failover, and all **11** byte-for-byte `docs/` ↔ `site/` mirrors across all **14** committed receipts:
  - Unified 3/3 Green Public GitHub Actions Stock `virtax 0.1.27` (`rules 15`) Run `52767890332` (`c57e763`, **Exp A–R**):
    - `docs/proof-virtax-0.1.27-ci-l1.json` + `docs/bench-results-virtax-0.1.27-ci-l1.json` + `docs/proof-ebpf-hibernate-gate-0.1.27-ci.json` + `docs/proof-live-merge-0.1.27-ci.json` + `docs/proof-copy-rescue-0.1.27-ci.json` + `docs/proof-archive-dr-0.1.27-ci.json`
    - `docs/proof-density50-virtax-0.1.27-ci-l1.json` (`put_away = 25GiB`, `keep = 2200MiB`, `overcommit = 2.0`, `1,490.43 MiB` actively paged, `11.75×` kernel RAM dedup)
    - `docs/proof-exp-l-2worker-ci-0.1.27.json` (`5× move + 3× mid-write real kill -9 virtax-vmm + autonomous hot-standby RPO = 0 + auto-rearm`)
  - Additional `virtax 0.1.27` Fast-Runner Receipts (`b0203ca`, Run `52723810954`):
    - `docs/proof-density50-virtax-0.1.27-keep1850-ci.json` (`keep = 1850MiB`: `14.06×` dedup, `1,791.75 MiB` `put_away`)
    - `docs/proof-exp-l-2worker-ci-0.1.27-fast.json` (uncontended `680 ms` med failover, `191/191` commits)
  - Historical `virtax 0.1.24` 50-Branch Warm CoW Density (`docs/proof-density50-virtax-0.1.24-ci-l1.json`, Run `52197367008`)
  - High-N 2-Worker NVMe-oF TCP RPO = 0 Torture Proof (`docs/proof-exp-l-2worker-0.1.24.json`)
  - 2-Worker NVMe-oF TCP 450k-row / 12-branch proof (`docs/proof-virtax-0.1.21.json` + `docs/bench-results-virtax-0.1.21-l3.json`)

## 2. Public Free GitHub Actions Live KVM CI (`.github/workflows/live-virtax.yml`)

Every successful `CI & Publish GHCR Service Images` run on `main` (or manual `workflow_dispatch`) triggers `.github/workflows/live-virtax.yml` running **all 3 live stock `virtax 0.1.27` (`rules 15`) jobs in parallel** on `ubuntu-26.04` (Linux `7.0.0` with `/dev/kvm`):
1. **`live-kvm-proof`:** builds `vxpg` + `services/ebpf/vxpg_tap.bpf.o`, bootstraps stock `virtax 0.1.27` via `scripts/ci-bootstrap-virtax.sh`, launches `vxpg-tap-probe` (`Anchor: link.Head()` + Netlink), runs `vxpg init`, `vxpg doctor`, `vxpg bench --runs 3`, `vxpg prove --ext-trials 5` (`Exp A–K`, `Exp M v5`), `prove-hibernate-gate` (Multi-Frame Burst `Exp O`), `prove-merge` (`Exp P`), `prove-copy-rescue` (`Exp Q`), and `prove-archive-dr` (`Exp R`), asserting every invariant with `jq -e`.
2. **`live-density50`:** pre-zeroes `/var/lib/virtax/put-away` (`25 GiB`) for `virtax 0.1.27` FIEMAP `Prepared::Kept`, configures `keep = "2200MiB"` + `overcommit = 2.0`, boots 50 live `512 MiB` PG17 branches (`25.6 GiB` virtual on `15 GiB` RAM) in 4-wide waves, verifies `50/50` full table scans, and asserts `/dev/virtax-control` ABI v2 `HELD RAM` + `heldPutAwayMiB > 0`.
3. **`live-2worker-exp-l`:** spins up a nested 2-worker NVMe-oF TCP stock `virtax 0.1.27` cluster via `scripts/ci-bootstrap-2worker-nvmeof.sh` and runs `5× live move + 3× mid-write real kill -9 virtax-vmm` (`scripts/kill-worker-vmm.sh`) under 4 concurrent active TLS writers, survived autonomously by `startProxy({ autoFailover: { enabled: true } })` (`0` lost commits, `0` drops, `100%` auto-rearms, `pg_amcheck = 0`).

## 3. Self-Hosted `virtax 0.1.21+` Cluster (1-Worker or 2-Worker NVMe-oF TCP)

1. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to `c57e763bd4584d0648bb22a1b4577b6905a974ff`) to your `cluster.toml`, setting `adminToken` for `vxpg-host`'s `:9465` host-only admin listener, then apply:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

2. Build and start `vxpg-tap-probe` on each `virtax` worker (required for Netlink stateful eBPF `TCX_DROP`, `vxpg_tcx_hibernate_gate`, `idleSeconds`, and `/dev/virtax-control` ABI v2 telemetry + GPA attribution):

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

3. Run benchmarks, the full proof suite (`Exp A–R`), 50-branch density, or the 2-worker RPO = 0 harness:

```bash
export PATH="/usr/lib/postgresql/17/bin:$PATH"
export VIRTAX_API="127.0.0.1"
export VIRTAX_API_KEY="$(cat /path/to/.virtax-state/api-key)"
export VXPG_HOST_ADMIN_TOKEN="<your-admin-token>"
export VXPG_HOST_ADMIN_URL="http://127.0.0.1:9465"

npm ci && npm run build
node dist/cli.js init --force
node dist/cli.js doctor
node dist/cli.js bench --runs 3 --out docs/bench-results-virtax-0.1.27-ci-l1.json

# Full suite (Exp A-K + M v5):
node dist/cli.js prove \
  --rows 80000 --writers 4 --trials 2 --cache-pairs 2 --density-count 4 --ext-trials 5 \
  --memory 512 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:c57e763bd4584d0648bb22a1b4577b6905a974ff \
  --worker-mem-cmd "cat /proc/meminfo" \
  --out docs/proof-virtax-0.1.27-ci-l1.json

# Live Real-VM Multi-Frame Burst RFC 7323 eBPF Keepalive + AF_PACKET Replay (Exp O):
node dist/cli.js prove-hibernate-gate --probe-url http://127.0.0.1:9464 --sleep-sec 5 \
  --out docs/proof-ebpf-hibernate-gate-0.1.27-ci.json

# Live Conflict-Checked, Fork-Rehearsed, Atomic xmin-CAS Branch Merge (Exp P):
node dist/cli.js prove-merge --out docs/proof-live-merge-0.1.27-ci.json

# Live In-Flight COPY ... TO STDOUT Warm-Fork Rescue During ALTER TABLE (Exp Q):
node dist/cli.js prove-copy-rescue --rows 40000 --out docs/proof-copy-rescue-0.1.27-ci.json

# Live Two-Layer Fork-Fenced S3 WAL Archival + Fresh-Cluster DR PITR (Exp R):
node dist/cli.js prove-archive-dr --probe-url http://127.0.0.1:9464 \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:c57e763bd4584d0648bb22a1b4577b6905a974ff \
  --out docs/proof-archive-dr-0.1.27-ci.json

# 50-Branch warm CoW density proof (25.6 GiB virtual RAM on 0.1.27 with put_away + keep=2200MiB + overcommit=2.0):
node dist/cli.js prove-density50 --count 50 --rows 200000 --memory 512 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:c57e763bd4584d0648bb22a1b4577b6905a974ff \
  --out docs/proof-density50-virtax-0.1.27-ci-l1.json

# 2-Worker NVMe-oF TCP Real OS kill -9 + Autonomous Hot-Standby RPO = 0 proof:
export VXPG_WORKER_ADMIN_URLS="worker-0=http://192.168.100.10:9465,worker-1=http://192.168.100.11:9465"
node dist/cli.js prove --only-exp-l --clients 4 --moves 5 --failovers 3 \
  --kill-vmm-cmd "$PWD/scripts/kill-worker-vmm.sh {worker} {machineId}" \
  --out docs/proof-exp-l-2worker-ci-0.1.27.json
```

For multi-worker NVMe-oF TCP bootstrapping on a KVM host (requires a `>= 256 GiB` sparse pool so each worker gets a 64 GiB slab), see [`scripts/ci-bootstrap-2worker-nvmeof.sh`](../scripts/ci-bootstrap-2worker-nvmeof.sh).

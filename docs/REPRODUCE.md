# Reproducing `vxpg` Proofs, Benchmarks & Live KVM CI

This guide documents how to reproduce all committed evidence in `docs/` — offline (no cluster), automatically on free GitHub Actions `ubuntu-26.04` KVM runners, or on a self-hosted 1-worker / 2-worker VirtaX `0.1.21+` cluster.

## 1. Offline Verification (60 seconds, no cluster required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```
(On an Ubuntu 24.04/26.04 KVM host, run `./try` — or `./try --prove` — for one-command VirtaX bootstrap, stateful eBPF probe startup, offline tests, and live demo.)

- Runs `53` Vitest tests (including hot-standby RPO = 0 + auto-rearm + bounded `pg_hba.conf` markers in `test/failover-rpo0.test.ts`, the 10-kill OS `SIGKILL` chaos matrix in `test/crash-wal.test.ts`, 65-generation CoW compaction in `test/compact.test.ts`, fail-closed `acquireDrain()`, and auto-pinning + eBPF idle deferral in `test/proxy.test.ts`).
- `scripts/verify-evidence.mjs` recomputes every median, min/max, ratio, invariant count, `vxpg_cow.so` `n=5` (`data_checksums=on`), `32MB/appdb` (`sharedBlksRead === 0`, `buffersSkippedEvicted > 0`, `visibilityMapPagesSet > 0`, `indexOnlyScanHeapFetches === 0`, `sharedCatalogBuffersScanned > 0`, `opensslReseeds > 0`), `169.254.169.254` `403` admin lockdown, stateful eBPF `TCX_DROP` (`nonTcp`, `frag`, `spoof`, `conntrack`), live VM-to-VM binary `pg_basebackup` `58→1→65` compaction, 50-branch `/dev/virtax-control` dedup (`0.1.25` `7.26×` / `0 MiB` `put_away` + `0.1.24` `13.07×`), public GHA `0.1.25` `5× move + 3× hot-standby RPO = 0` (`autoRearm = 100%`), active-load 2-worker `100× move + 20× RPO=0 failover` torture metrics, and all **7** byte-for-byte `docs/` ↔ `site/` mirrors across:
  - Unified 3/3 Green Public GitHub Actions Stock VirtaX `0.1.25` Run `52411467825` (`ef7bda7`):
    - `docs/proof-virtax-0.1.25-ci-l1.json` + `docs/bench-results-virtax-0.1.25-ci-l1.json` (L1 KVM `Exp A–K` + `Exp M v3`)
    - `docs/proof-density50-virtax-0.1.25-ci-l1.json` (50-branch warm density with `put_away = 4GiB` + `overcommit = 2.0`, `0 MiB` spilled)
    - `docs/proof-exp-l-2worker-ci-0.1.25.json` (2-worker NVMe-oF TCP `5× move + 3× hot-standby RPO = 0 failover + auto-rearm`)
  - Historical VirtaX `0.1.24` 50-Branch Warm CoW Density (`docs/proof-density50-virtax-0.1.24-ci-l1.json`, Run `52197367008`)
  - High-N 2-Worker NVMe-oF TCP RPO = 0 Torture Proof (`docs/proof-exp-l-2worker-0.1.24.json`)
  - 2-Worker NVMe-oF TCP 450k-row / 12-branch proof (`docs/proof-virtax-0.1.21.json` + `docs/bench-results-virtax-0.1.21-l3.json`)

## 2. Public Free GitHub Actions Live KVM CI (`.github/workflows/live-virtax.yml`)

Every successful `CI & Publish GHCR Service Images` run on `main` (or manual `workflow_dispatch`) triggers `.github/workflows/live-virtax.yml` running **all 3 live stock VirtaX `0.1.25` jobs in parallel** on `ubuntu-26.04` (Linux `7.0.0-1024-azure` with `/dev/kvm`):
1. **`live-kvm-proof`:** builds `vxpg` + `services/ebpf/vxpg_tap.bpf.o`, bootstraps stock VirtaX `0.1.25` via `scripts/ci-bootstrap-virtax.sh`, launches `vxpg-tap-probe` (`Anchor: link.Head()`), runs `vxpg init`, `vxpg doctor`, `vxpg bench --runs 3`, and `vxpg prove --ext-trials 5` (`Exp A–K` + `Exp M v3`), and verifies all invariants with `jq -e`.
2. **`live-density50`:** enables `VXPG_ENABLE_PUT_AWAY=1` (`overcommit = 2.0`, `put_away = { file = "/var/lib/virtax/put-away", size = "4GiB" }`) in `cluster.toml`, boots 50 live `512 MiB` PG17 branches (`25.6 GiB` virtual on `15 GiB` RAM), runs 50 full table scans, and verifies `/dev/virtax-control` ABI v2 `HELD` + `heldPutAwayMiB == 0`.
3. **`live-2worker-exp-l`:** spins up a nested 2-worker NVMe-oF TCP stock VirtaX `0.1.25` cluster via `scripts/ci-bootstrap-2worker-nvmeof.sh` and runs `5× live move + 3× hot-standby RPO = 0 failovers + auto-rearm` under `4` active TLS Extended Query writers (`pg_amcheck = 0`, `0` lost commits, `0` drops).

## 3. Self-Hosted VirtaX `0.1.21+` Cluster (1-Worker or 2-Worker NVMe-oF TCP)

1. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to `ef7bda7fea6d709fc31e60c548307bd01331a768`) to your `cluster.toml`, setting `adminToken` for `vxpg-host`'s `:9465` host-only admin listener, then apply:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

2. Build and start `vxpg-tap-probe` on each VirtaX worker (required for stateful eBPF `TCX_DROP`, `idleSeconds`, and `/dev/virtax-control` ABI v2 telemetry):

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

3. Run benchmarks, the full 14-experiment proof suite, 50-branch density, or the 2-worker RPO = 0 torture harness:

```bash
export PATH="/usr/lib/postgresql/17/bin:$PATH"
export VIRTAX_API="127.0.0.1"
export VIRTAX_API_KEY="$(cat /path/to/.virtax-state/api-key)"
export VXPG_HOST_ADMIN_TOKEN="<your-admin-token>"
export VXPG_HOST_ADMIN_URL="http://127.0.0.1:9465"

npm ci && npm run build
node dist/cli.js init --force
node dist/cli.js doctor
node dist/cli.js bench --runs 3 --out docs/bench-results-virtax-0.1.25-ci-l1.json

# Full suite (Exp A-K + M v3):
node dist/cli.js prove \
  --rows 80000 --writers 4 --trials 2 --cache-pairs 2 --density-count 4 --ext-trials 5 \
  --memory 512 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:ef7bda7fea6d709fc31e60c548307bd01331a768 \
  --worker-mem-cmd "cat /proc/meminfo" \
  --out docs/proof-virtax-0.1.25-ci-l1.json

# 50-Branch warm CoW density proof (25.6 GiB virtual RAM on 0.1.25 with put_away + overcommit=2.0):
node dist/cli.js prove-density50 --count 50 --rows 200000 --memory 512 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:ef7bda7fea6d709fc31e60c548307bd01331a768 \
  --out docs/proof-density50-virtax-0.1.25-ci-l1.json

# 2-Worker NVMe-oF TCP Hot-Standby RPO = 0 proof (5x live move + 3x hot-standby failover + auto-rearm):
export VXPG_WORKER_ADMIN_URLS="worker-0=http://192.168.100.10:9465,worker-1=http://192.168.100.11:9465"
node dist/cli.js prove --only-exp-l --clients 4 --moves 5 --failovers 3 --out docs/proof-exp-l-2worker-ci-0.1.25.json
```

For multi-worker NVMe-oF TCP bootstrapping on a KVM host (requires a `>= 256 GiB` sparse pool so each worker gets a 64 GiB slab), see [`scripts/ci-bootstrap-2worker-nvmeof.sh`](../scripts/ci-bootstrap-2worker-nvmeof.sh).

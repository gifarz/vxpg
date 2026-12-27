# Reproducing `vxpg` Proofs, Benchmarks & Live KVM CI

This guide documents how to reproduce all committed evidence in `docs/` — offline (no cluster), automatically on free GitHub Actions `ubuntu-26.04` KVM runners, or on a self-hosted 1-worker / 2-worker VirtaX `0.1.21+` cluster.

## 1. Offline Verification (60 seconds, no cluster required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

- Runs `49` Vitest tests (including the 10-kill OS `SIGKILL` chaos matrix in `test/crash-wal.test.ts`, 65-generation CoW compaction in `test/compact.test.ts`, and auto-pinning + eBPF idle deferral in `test/proxy.test.ts`).
- `scripts/verify-evidence.mjs` recomputes every median, min/max, ratio, invariant count, `vxpg_cow.so` `n=5` (`data_checksums=on`) comparison, `32MB/appdb` `sharedBlksRead === 0`, `/dev/virtax-control` ABI v2 check, active eBPF `TCX_DROP` negative control, live depth `4→1` compaction, active-load 2-worker `5× move + 3× failover` stress metrics, and all 5 byte-for-byte `docs/` ↔ `site/` mirrors across:
  - GitHub Actions `ubuntu-26.04` L1 KVM CI (`docs/proof-virtax-0.1.23-ci-l1.json` + `docs/bench-results-virtax-0.1.23-ci-l1.json`)
  - 2-Worker NVMe-oF TCP active-load `Exp L` (`docs/proof-exp-l-2worker-0.1.23.json`)
  - 2-Worker NVMe-oF TCP 450k-row / 12-branch proof (`docs/proof-virtax-0.1.21.json` + `docs/bench-results-virtax-0.1.21-l3.json`)

## 2. Public Free GitHub Actions Live KVM CI (`.github/workflows/live-virtax.yml`)

Every successful `CI & Publish GHCR Service Images` run on `main` (or manual `workflow_dispatch`) triggers `.github/workflows/live-virtax.yml` on `ubuntu-26.04` (Linux `7.0.0-1024-azure` with `/dev/kvm`):
1. Builds `vxpg` (`src/` + `bench/`) and compiles `services/ebpf/vxpg_tap.bpf.c` → `vxpg_tap.bpf.o` + `vxpg-tap-probe`.
2. Runs `scripts/ci-bootstrap-virtax.sh` to install stock VirtaX `0.1.23` (`virtax-host-dkms` ABI v2) with pinned GHCR `vxpg-host` and `vxpg-guest` services.
3. Launches `sudo ./services/ebpf/vxpg-tap-probe` to attach CO-RE `TCX` ingress/egress at `Anchor: link.Head()` onto VirtaX microVM TAPs and expose `http://127.0.0.1:9464/{tap-stats,policy,virtax-control}` + pinned `/sys/fs/bpf/vxpg_tap_stats`.
4. Runs `vxpg init`, `vxpg doctor`, `vxpg bench --runs 3`, and `vxpg prove --ext-trials 5` (`Exp A–K` + `Exp M v2`), asserts every invariant via `jq -e`, and uploads raw JSON/log receipts.

## 3. Self-Hosted VirtaX `0.1.21+` Cluster (1-Worker or 2-Worker NVMe-oF TCP)

1. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to `36fa749a6138737df529ba37d9003611b09450b8`) to your `cluster.toml`, then apply:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

2. Build and start `vxpg-tap-probe` on each VirtaX worker (required for active eBPF `TCX_DROP`, `idleSeconds`, and `/dev/virtax-control` ABI v2 telemetry):

```bash
sudo apt-get install -y clang llvm libbpf-dev linux-libc-dev
make -C services/ebpf all test
sudo systemd-run --unit=vxpg-tap-probe \
  "$PWD/services/ebpf/vxpg-tap-probe" \
  --bpf-obj "$PWD/services/ebpf/vxpg_tap.bpf.o" \
  --listen 127.0.0.1:9464 \
  --pin /sys/fs/bpf/vxpg_tap_stats \
  --stats-file /run/vxpg-tap-stats.json \
  --virtax-control-file /run/vxpg-virtax-control.json
```

3. Run benchmarks, the full 13-experiment proof suite, or the focused 2-worker `Exp L` active-load stress harness:

```bash
export PATH="/usr/lib/postgresql/17/bin:$PATH"
export VIRTAX_API="127.0.0.1"
export VIRTAX_API_KEY="$(cat /path/to/.virtax-state/api-key)"

npm ci && npm run build
node dist/cli.js init --force
node dist/cli.js doctor
node dist/cli.js bench --runs 3 --out docs/bench-results-virtax-0.1.23-ci-l1.json

# Full 13-experiment suite (Exp A-M v2):
node dist/cli.js prove \
  --rows 450000 --writers 8 --trials 4 --cache-pairs 6 --density-count 12 --ext-trials 5 \
  --memory 1024 --shared-buffers 320MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:36fa749a6138737df529ba37d9003611b09450b8 \
  --worker-mem-cmd "cat /proc/meminfo" \
  --out docs/proof-virtax-0.1.23.json

# Focused 2-worker NVMe-oF TCP active-load stress (5x machine.move + 3x failover, 8 TLS writers):
node dist/cli.js prove --only-exp-l --clients 8 --moves 5 --failovers 3 --out docs/proof-exp-l-2worker-0.1.23.json
```

For multi-worker NVMe-oF TCP bootstrapping on a KVM host (requires a `>= 256 GiB` sparse pool so each worker gets a 64 GiB slab), see [`scripts/ci-bootstrap-2worker-nvmeof.sh`](../scripts/ci-bootstrap-2worker-nvmeof.sh).

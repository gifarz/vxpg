# Reproducing `vxpg` Proofs, Benchmarks & Live KVM CI

This guide documents how to reproduce all committed evidence in `docs/` — offline (no cluster), automatically on free GitHub Actions `ubuntu-26.04` KVM runners, or on a self-hosted VirtaX `0.1.21+` cluster.

## 1. Offline Verification (60 seconds, no cluster required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

`scripts/verify-evidence.mjs` recomputes every median, min/max, ratio, invariant count, `vxpg_cow.so` 3-way CoW comparison, `verify_heapam = 0`, PRNG epoch bump, CO-RE eBPF TCX counters (`totalPgPackets > 0`, `totalPgTcpRst === 0`), and byte-for-byte `docs/` ↔ `site/` mirror parity for both:
- 2-worker NVMe-oF TCP (`docs/proof-virtax-0.1.21.json` + `docs/bench-results-virtax-0.1.21-l3.json`)
- GitHub Actions `ubuntu-26.04` L1 KVM CI (`docs/proof-virtax-0.1.21-ci-l1.json` + `docs/bench-results-virtax-0.1.21-ci-l1.json`)

## 2. Public Free GitHub Actions Live KVM CI (`.github/workflows/live-virtax.yml`)

Every successful `CI & Publish GHCR Service Images` run on `main` (or manual `workflow_dispatch`) triggers `.github/workflows/live-virtax.yml` on `ubuntu-26.04` (Linux `7.0.0-1024-azure` with `/dev/kvm`):
1. Builds `vxpg` and compiles `services/ebpf/vxpg_tap.bpf.c` → `vxpg_tap.bpf.o` + `vxpg-tap-probe`.
2. Runs `scripts/ci-bootstrap-virtax.sh` to install stock VirtaX `0.1.21` (`virtax-host-dkms`) with pinned GHCR `vxpg-host` and `vxpg-guest` services.
3. Launches `sudo ./services/ebpf/vxpg-tap-probe` to attach passive `TCX` ingress/egress programs onto all VirtaX microVM TAPs and expose `http://127.0.0.1:9464/tap-stats` + pinned `/sys/fs/bpf/vxpg_tap_stats`.
4. Runs `vxpg init`, `vxpg doctor`, `vxpg bench --runs 3`, and `vxpg prove` (`Exp A–K` + `Exp M` using `ghcr.io/gifarz/vxpg/pg17`), uploading raw JSON/log receipts as workflow artifacts.

## 3. Self-Hosted VirtaX `0.1.21+` Cluster Setup

1. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to `8a15d086cbb7043962470775a77f66722868aa2d`) to your `cluster.toml`, then apply:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

2. *(Optional, for live eBPF TCX dataplane counters)* Build and start `vxpg-tap-probe` on each VirtaX worker:

```bash
sudo apt-get install -y clang llvm libbpf-dev linux-libc-dev
make -C services/ebpf all test
sudo ./services/ebpf/vxpg-tap-probe \
  --bpf-obj "$PWD/services/ebpf/vxpg_tap.bpf.o" \
  --listen 127.0.0.1:9464 \
  --pin /sys/fs/bpf/vxpg_tap_stats \
  --stats-file /run/vxpg-tap-stats.json &
```

3. Run benchmarks and the full 13-experiment proof suite (`Exp A–M`):

```bash
export PATH="/usr/lib/postgresql/17/bin:$PATH"
export VIRTAX_API="127.0.0.1"
export VIRTAX_API_KEY="$(cat /path/to/.virtax-state/api-key)"

npm ci && npm run build
node dist/cli.js init --force
node dist/cli.js doctor
node dist/cli.js bench --runs 3 --out docs/bench-results-virtax-0.1.21-l3.json
node dist/cli.js prove \
  --rows 450000 \
  --writers 8 \
  --trials 4 \
  --cache-pairs 6 \
  --density-count 12 \
  --memory 1024 \
  --shared-buffers 320MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:8a15d086cbb7043962470775a77f66722868aa2d \
  --worker-mem-cmd "cat /proc/meminfo" \
  --out docs/proof-virtax-0.1.21.json
```

When running outside the worker node (e.g., against nested KVM workers over SSH), pass `--worker-mem-cmd "ssh -n -o BatchMode=yes virtax-node0 cat /proc/meminfo"`.

# Reproducing `vxpg` Proofs, Benchmarks & Live KVM CI

This guide documents how to reproduce all committed evidence in `docs/` — offline (no cluster), automatically on free GitHub Actions `ubuntu-26.04` KVM runners, or on a self-hosted 1-worker / 2-worker `virtax 0.1.21+` cluster.

## 1. Live Judge Verification on Ubuntu KVM (`./try --judge`)

On any Ubuntu 24.04/26.04 host with `/dev/kvm`:

```bash
./try --judge
```

`./try --judge` installs and starts unmodified stock `virtax 0.1.27`, launches `vxpg-tap-probe`, builds `vxpg`, runs the pre-registered **`n = 10` paired headline comparison** (`vxpg prove-headline --trials 10`, `data_checksums = on`, 6 external oracles, and 5 deliberate fault-injection negative controls), prints the full median / `[p5–p95]` scorecard, and exits `0` (`PASS`) or non-zero (`FAIL`). Pass `--trials 3` for a faster smoke run, or run `./try` / `./try --prove` for the interactive demo or extended `Exp A–R` suite.

## 2. Offline Verification (60 seconds, no cluster required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

- Runs `71` TypeScript unit/integration tests (covering `COPY ... TO STDOUT` rescue, AWS4-HMAC-SHA256 S3 archival + fork fencing, `vxpg merge` parser/coalescer/conflict/`xmin`-CAS + `upto_lsn` pinning, autonomous hot-standby failover, 63-byte `NAMEDATALEN` shadow statement isolation, coordinated hibernate/wake, O(1) diff, 10-kill OS `SIGKILL` chaos matrix, 65-generation `pg_basebackup` compaction, fail-closed `acquireDrain()`, and auto-pinning + eBPF idle deferral).
- In GitHub Actions Run [`52842001580`](https://github.com/gifarz/vxpg/actions/runs/52842001580) (`a1c5052`), CI additionally runs `28` Go/eBPF tests (`99` unit tests total), all **5 container negative controls** (`ALL_5_NEGATIVE_CONTROLS_CAUGHT_OK`), and **15/15 official upstream PostgreSQL 17 `pg_regress` core tests** (`boolean`, `int2`, `int4`, `int8`, `oid`, `bit`, `numeric`, `insert`, `insert_conflict`, `update`, `delete`, `truncate`, `mvcc`, `transactions`, `vacuum`) plus 8-client `pgbench` (`2,806 TPS`) under `33` concurrent `vxpg_scrub_shared_buffers()` calls (`0` `pg_amcheck` errors).
- `scripts/verify-evidence.mjs` recomputes every distribution (`min`, `p5`, `median`, `mean`, `p95`, `max`), ratio, invariant count, 5/5 negative-control assertions, and all **13** byte-for-byte `docs/` ↔ `site/` mirrors across all **16** committed receipts:
  - **Primary 4/4 Green Public GitHub Actions Stock `virtax 0.1.27` (`rules 15`) Runs [`52847739691`](https://github.com/gifarz/vxpg/actions/runs/52847739691) (`a1c5052`) & [`52872487708`](https://github.com/gifarz/vxpg/actions/runs/52872487708) (`496b8cf`):**
    - **Headline `n = 10` + 5 Negative Controls (Job [`163597317187`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597317187)):** `docs/proof-headline-0.1.27-ci.json` ↔ `site/proof-headline-ci.json`
    - **Large-Scale `2 GiB shared_buffers` / `1,000,000`-Row Check (`n = 3`, Job [`163681117122`](https://github.com/gifarz/vxpg/actions/runs/52872487708/job/163681117122)):** `docs/proof-headline-scale2g-0.1.27-ci.json` ↔ `site/proof-headline-scale2g-ci.json` (`142,858 → 0` `HOLDS` GPAs = `558.04 → 0.00 MiB`, `-92.5%` VMM `Private_Dirty`, `7.44×` first `SELECT`, `amcheck = 0`)
    - **Core `Exp A–M v5` + `Exp O–R` + Bench (Job [`163597317467`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597317467)):** `docs/bench-results-virtax-0.1.27-ci-l1.json`, `docs/proof-virtax-0.1.27-ci-l1.json`, `docs/proof-ebpf-hibernate-gate-0.1.27-ci.json`, `docs/proof-live-merge-0.1.27-ci.json`, `docs/proof-copy-rescue-0.1.27-ci.json`, `docs/proof-archive-dr-0.1.27-ci.json`
    - **50-Branch `put_away` Density (Job [`163597317132`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597317132)):** `docs/proof-density50-virtax-0.1.27-ci-l1.json` (`put_away = 25GiB`, `keep = 2200MiB`, `overcommit = 2.0`, `2,181.66 MiB` RAM = `11.73×` dedup + `1,547.14 MiB` `put_away`)
    - **2-Worker `Exp L` (Job [`163597316671`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597316671)):** `docs/proof-exp-l-2worker-ci-0.1.27.json` (`5× move` `375 ms` med + `3×` mid-write real `kill -9 virtax-vmm`, `1,204 ms` med, `0–1 ms` proxy overhead, `157/157` post-Point commits, `0` lost, `0` drops, `100%` auto-rearm)
  - **Historical Reference Receipts (preserved in `docs/EVIDENCE.md`, Appendix):**
    - `docs/proof-density50-virtax-0.1.27-keep1850-ci.json` and `docs/proof-exp-l-2worker-ci-0.1.27-fast.json` (Run `52723810954`, `b0203ca`)
    - `docs/proof-density50-virtax-0.1.24-ci-l1.json` (Run `52197367008`)
    - `docs/proof-exp-l-2worker-0.1.24.json` (100× move / 20× RPO=0 torture)
    - `docs/proof-virtax-0.1.21.json` + `docs/bench-results-virtax-0.1.21-l3.json` (450k-row / 12-branch proof)

## 3. Public Free GitHub Actions Live KVM CI (`.github/workflows/live-virtax.yml`)

Every successful `CI & Publish GHCR Service Images` run on `main` (or manual `workflow_dispatch`) triggers `.github/workflows/live-virtax.yml` running **all 4 live stock `virtax 0.1.27` (`rules 15`) jobs in parallel** on `ubuntu-26.04` (Linux `7.0.0` with `/dev/kvm`):
1. **`live-headline-n10` (`8m 11s`):** runs `vxpg prove-headline --trials 10` (`data_checksums = on`, 6 external oracles, 5 deliberate fault-injection negative controls), prints the full `n = 10` table to the GitHub Actions job summary, and uploads `live-virtax-headline-n10-<run_id>`.
2. **`live-kvm-proof` (`8m 45s`):** builds `vxpg` + `services/ebpf/vxpg_tap.bpf.o`, bootstraps stock `virtax 0.1.27`, launches `vxpg-tap-probe` (`Anchor: link.Head()` + Netlink), and runs `vxpg init`, `vxpg doctor`, `vxpg bench --runs 3`, `vxpg prove --ext-trials 5` (`Exp A–K`, `Exp M v5`), `prove-hibernate-gate` (`Exp O`), `prove-merge` (`Exp P`), `prove-copy-rescue` (`Exp Q`), and `prove-archive-dr` (`Exp R`).
3. **`live-density50` (`5m 36s`):** pre-zeroes `/var/lib/virtax/put-away` (`25 GiB`) for `virtax 0.1.27` FIEMAP `Prepared::Kept`, configures `keep = "2200MiB"` + `overcommit = 2.0`, boots 50 live `512 MiB` PG17 branches (`25.6 GiB` virtual on `15 GiB` RAM), verifies `50/50` full scans, and checks `/dev/virtax-control` ABI v2 `HELD RAM` + `heldPutAwayMiB > 0`.
4. **`live-2worker-exp-l` (`6m 08s`):** spins up a nested 2-worker NVMe-oF TCP stock `virtax 0.1.27` cluster via `scripts/ci-bootstrap-2worker-nvmeof.sh` and runs `5× live move + 3× mid-write real kill -9 virtax-vmm` (`scripts/kill-worker-vmm.sh`) under 4 concurrent active TLS writers (`0` lost commits, `0` drops, `100%` auto-rearms, `pg_amcheck = 0`).

## 4. Self-Hosted `virtax 0.1.21+` Cluster (1-Worker or 2-Worker NVMe-oF TCP)

1. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to `496b8cfc9598ebcc1c18bc4344d3781b7d948d63`) to your `cluster.toml`, setting `adminToken` for `vxpg-host`'s `:9465` host-only admin listener, then apply:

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

3. Run the headline `n = 10` proof, micro-benchmarks, or any extended suite:

```bash
export PATH="/usr/lib/postgresql/17/bin:$PATH"
export VIRTAX_API="127.0.0.1"
export VIRTAX_API_KEY="$(cat /path/to/.virtax-state/api-key)"
export VXPG_HOST_ADMIN_TOKEN="<your-admin-token>"
export VXPG_HOST_ADMIN_URL="http://127.0.0.1:9465"

npm ci && npm run build
node dist/cli.js init --force
node dist/cli.js doctor

# Pre-registered Headline Proof (n=10 paired trials, data_checksums=on, 6 external oracles, 5 negative controls):
node dist/cli.js prove-headline \
  --trials 10 --rows 80000 --memory 512 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:a1c5052079f3de88159e83cdd12a83d1ebcaa52b \
  --out docs/proof-headline-0.1.27-ci.json

# Micro-benchmarks (n=3) & extended suite (Exp A-K + M v5):
node dist/cli.js bench --runs 3 --out docs/bench-results-virtax-0.1.27-ci-l1.json
node dist/cli.js prove \
  --rows 80000 --writers 4 --trials 2 --cache-pairs 2 --density-count 4 --ext-trials 5 \
  --memory 512 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:a1c5052079f3de88159e83cdd12a83d1ebcaa52b \
  --worker-mem-cmd "cat /proc/meminfo" \
  --out docs/proof-virtax-0.1.27-ci-l1.json

# Extended standalone proofs (Exp O, P, Q, R, N, L):
node dist/cli.js prove-hibernate-gate --probe-url http://127.0.0.1:9464 --sleep-sec 5 --out docs/proof-ebpf-hibernate-gate-0.1.27-ci.json
node dist/cli.js prove-merge --out docs/proof-live-merge-0.1.27-ci.json
node dist/cli.js prove-copy-rescue --rows 40000 --out docs/proof-copy-rescue-0.1.27-ci.json
node dist/cli.js prove-archive-dr --probe-url http://127.0.0.1:9464 --pg-cow-image ghcr.io/gifarz/vxpg/pg17:a1c5052079f3de88159e83cdd12a83d1ebcaa52b --out docs/proof-archive-dr-0.1.27-ci.json
node dist/cli.js prove-density50 --count 50 --rows 200000 --memory 512 --shared-buffers 128MB --pg-cow-image ghcr.io/gifarz/vxpg/pg17:a1c5052079f3de88159e83cdd12a83d1ebcaa52b --out docs/proof-density50-virtax-0.1.27-ci-l1.json

# 2-Worker NVMe-oF TCP Real OS kill -9 + Autonomous Hot-Standby RPO = 0 proof:
export VXPG_WORKER_ADMIN_URLS="worker-0=http://192.168.100.10:9465,worker-1=http://192.168.100.11:9465"
node dist/cli.js prove --only-exp-l --clients 4 --moves 5 --failovers 3 \
  --kill-vmm-cmd "$PWD/scripts/kill-worker-vmm.sh {worker} {machineId}" \
  --out docs/proof-exp-l-2worker-ci-0.1.27.json
```

For multi-worker NVMe-oF TCP bootstrapping on a KVM host (requires a `>= 256 GiB` sparse pool so each worker gets a 64 GiB slab), see [`scripts/ci-bootstrap-2worker-nvmeof.sh`](../scripts/ci-bootstrap-2worker-nvmeof.sh).

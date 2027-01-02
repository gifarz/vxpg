# Reproducing `vxpg` Proofs, Benchmarks & Live KVM CI

This guide documents how to reproduce all committed evidence in `docs/` — offline (no cluster), automatically on free GitHub Actions `ubuntu-26.04` KVM runners, or on a self-hosted 1-worker / 2-worker `virtax 0.1.21+` cluster.

## 1. Live Judge Verification on Ubuntu KVM (`./try --judge`)

On any Ubuntu 24.04/26.04 host with `/dev/kvm`:

```bash
./try --judge
```

`./try --judge` installs and starts unmodified stock `virtax 0.1.30`, launches optional `vxpg-tap-probe`, builds `vxpg`, runs the pre-registered **`n = 10` paired headline comparison** (`vxpg prove-headline --trials 10`, `data_checksums = on`, 6 external oracles, and 5 deliberate fault-injection negative controls), prints the full median / `[p5–p95]` scorecard, and exits `0` (`PASS`) or non-zero (`FAIL`). Pass `--trials 3` for a faster smoke run, or run `./try` / `./try --prove` for the interactive demo or extended `Exp A–R` suite.

## 2. Offline Verification (60 seconds, no cluster required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

- Runs `73` TypeScript unit/integration tests (covering default `vxpg_cow` auto-scrubbing, Tier 1/2 `vxpg doctor`, `COPY ... TO STDOUT` rescue, AWS4-HMAC-SHA256 S3 archival + fork fencing, `vxpg merge` parser/coalescer/conflict/`xmin`-CAS + `upto_lsn` pinning, autonomous hot-standby failover, 63-byte `NAMEDATALEN` shadow statement isolation, coordinated hibernate/wake, O(1) diff, 10-kill OS `SIGKILL` chaos matrix, 65-generation `pg_basebackup` compaction, fail-closed `acquireDrain()`, and auto-pinning + eBPF idle deferral).
- In GitHub Actions Run [`53253554897`](https://github.com/gifarz/vxpg/actions/runs/53253554897) (`86f9221`), CI additionally compiles `vxpg_cow.c` with `-Wall -Wextra -Werror`, runs `29` Go/eBPF tests (`102` unit tests total), verifies all **5 container negative controls** (`ALL_5_NEGATIVE_CONTROLS_CAUGHT_OK`), and passes **15/15 official upstream PostgreSQL 17 `pg_regress` core tests** (`boolean`, `int2`, `int4`, `int8`, `oid`, `bit`, `numeric`, `insert`, `insert_conflict`, `update`, `delete`, `truncate`, `mvcc`, `transactions`, `vacuum`) plus 8-client `pgbench` (`2,883 TPS`) under `37` concurrent `vxpg_scrub_shared_buffers()` calls (`0` `pg_amcheck` errors).
- `scripts/verify-evidence.mjs` recomputes every distribution (`min`, `p5`, `median`, `mean`, `p95`, `max`), ratio, invariant count, `0.78125%` `BufferDesc` floor, 5/5 negative-control assertions, and all **15** byte-for-byte `docs/` ↔ `site/` mirrors across all **19** committed receipts:
  - **Primary 5/5 Green Public GitHub Actions Stock `virtax 0.1.30` (`rules 16`) Run [`53253909112`](https://github.com/gifarz/vxpg/actions/runs/53253909112) (`86f9221`):**
    - **Headline `n = 10` + 5 Negative Controls + `2 GiB / 1M` Scale (Job [`164922525190`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525190)):** `docs/proof-headline-0.1.30-ci.json` ↔ `site/proof-headline-ci.json` and `docs/proof-headline-scale2g-0.1.30-ci.json` ↔ `site/proof-headline-scale2g-ci.json`
    - **Killer Regimes: `1.2 GiB / 256 MB` Partial-Resident + `1%` Incremental Re-Branch (Job [`164922525005`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525005)):** `docs/proof-partial-resident-0.1.30-ci.json` ↔ `site/proof-partial-resident-ci.json` (`134.23×` faster scrub, `0` heap reads, `37,143 → 0` GPAs) and `docs/proof-incremental-0.1.30-ci.json` ↔ `site/proof-incremental-ci.json` (`81.05×` faster scrub, `71,171` all-visible skipped, `2,145 → 0` GPAs)
    - **Core `Exp A–M v5` + `Exp O–R` + Bench (Job [`164922474848`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922474848)):** `docs/bench-results-virtax-0.1.30-ci-l1.json`, `docs/proof-virtax-0.1.30-ci-l1.json`, `docs/proof-ebpf-hibernate-gate-0.1.30-ci.json`, `docs/proof-live-merge-0.1.30-ci.json`, `docs/proof-copy-rescue-0.1.30-ci.json`, `docs/proof-archive-dr-0.1.30-ci.json`
    - **50-Branch `put_away` Density (Job [`164922473168`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922473168)):** `docs/proof-density50-virtax-0.1.30-ci-l1.json` (`2,160.40 MiB` RAM = `11.85×` dedup + `1,550.54 MiB` `put_away`)
    - **2-Worker `Exp L` (Job [`164922474320`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922474320)):** `docs/proof-exp-l-2worker-ci-0.1.30.json` (`5× move` `779 ms` med + `3×` mid-write real `kill -9 virtax-vmm`, `4,263 ms` med, `0–1 ms` proxy overhead, `155/155` post-Point commits, `0` lost, `0` drops, `100%` auto-rearm)
  - **Archived Historical Receipts (preserved in `docs/EVIDENCE.md`, Appendix):** `0.1.27` (`proof-headline-0.1.27-ci.json`, `keep1850`, `2worker-fast`), `0.1.24` (`density50`, `100× move / 20× failover`), `0.1.21` (`450k-row / 12-branch`).

## 3. Public Free GitHub Actions Live KVM CI (`.github/workflows/live-virtax.yml`)

Every successful `CI & Publish GHCR Service Images` run on `main` (or manual `workflow_dispatch`) triggers `.github/workflows/live-virtax.yml` running **all 5 live stock `virtax 0.1.30` (`rules 16`) jobs in parallel** on `ubuntu-26.04` (Linux `7.0.0` with `/dev/kvm`):
1. **`live-headline-n10`:** runs `vxpg prove-headline --trials 10` (`data_checksums = on`, 6 external oracles, 5 negative controls) followed by the `2 GiB shared_buffers / 1,000,000`-row scale check (`n = 3`), uploading `live-virtax-headline-n10-<run_id>`.
2. **`live-killer-regimes`:** runs Workload A (`prove-partial-resident`, `1.2 GiB / 256 MB`, `n = 3`) and Workload B (`prove-incremental`, `1M` base + `1%` delta, `n = 5`), uploading `live-virtax-killer-regimes-<run_id>`.
3. **`live-kvm-proof`:** builds `vxpg` + `services/ebpf/vxpg_tap.bpf.o`, bootstraps stock `virtax 0.1.30`, launches `vxpg-tap-probe`, and runs `doctor`, `bench --runs 3`, `prove --ext-trials 5` (`Exp A–K`, `Exp M v5`), `prove-hibernate-gate` (`Exp O`), `prove-merge` (`Exp P`), `prove-copy-rescue` (`Exp Q`), and `prove-archive-dr` (`Exp R`).
4. **`live-density50`:** pre-zeroes `/var/lib/virtax/put-away` (`25 GiB`), configures `keep = "2200MiB"` + `overcommit = 2.0`, boots 50 live `512 MiB` PG17 branches (`25.6 GiB` virtual on `15 GiB` RAM), verifies `50/50` full scans, and checks `/dev/virtax-control` ABI v2 `HELD RAM` + `heldPutAwayMiB`.
5. **`live-2worker-exp-l`:** spins up a nested 2-worker NVMe-oF TCP stock `virtax 0.1.30` cluster via `scripts/ci-bootstrap-2worker-nvmeof.sh` and runs `5× live move + 3× mid-write real kill -9 virtax-vmm` (`scripts/kill-worker-vmm.sh`) under 4 concurrent active TLS writers (`0` lost commits, `0` drops, `100%` auto-rearms, `pg_amcheck = 0`).

## 4. Self-Hosted `virtax 0.1.21+` Cluster (1-Worker or 2-Worker NVMe-oF TCP)

1. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to `86f9221125b7b398bf18541420ea3f6771099c2f`) to your `cluster.toml`, setting `adminToken` for `vxpg-host`'s `:9465` host-only admin listener, then apply:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

2. **(Optional Tier 2)** Build and start `vxpg-tap-probe` on each `virtax` worker (required only for Netlink stateful eBPF `TCX_DROP`, `vxpg_tcx_hibernate_gate`, `idleSeconds`, and `/dev/virtax-control` ABI v2 telemetry + GPA attribution; Tier 1 core branching runs with zero host root):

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

3. Run the 4-regime benchmarks, micro-benchmarks, or any extended suite:

```bash
export PATH="/usr/lib/postgresql/17/bin:$PATH"
export VIRTAX_API="127.0.0.1"
export VIRTAX_API_KEY="$(cat /path/to/.virtax-state/api-key)"
export VXPG_HOST_ADMIN_TOKEN="<your-admin-token>"
export VXPG_HOST_ADMIN_URL="http://127.0.0.1:9465"

npm ci && npm run build
node dist/cli.js init --force
node dist/cli.js doctor

# 4-Regime CoW Proofs (Cold 128MB n=10 + 5 NCs, 2 GiB/1M n=3, 1.2 GiB/256MB Partial-Resident, 1% Incremental):
node dist/cli.js prove-headline --trials 10 --rows 80000 --memory 384 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:86f9221125b7b398bf18541420ea3f6771099c2f --out docs/proof-headline-0.1.30-ci.json
node dist/cli.js prove-partial-resident --trials 3 --total-rows 2100000 --hot-rows 260000 --cpus 2 --memory 2048 --shared-buffers 256MB --data-disk-gib 6 \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:86f9221125b7b398bf18541420ea3f6771099c2f --out docs/proof-partial-resident-0.1.30-ci.json
node dist/cli.js prove-incremental --trials 5 --base-rows 1000000 --delta-rows 10000 --cpus 2 --memory 2560 --shared-buffers 1024MB --data-disk-gib 4 \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:86f9221125b7b398bf18541420ea3f6771099c2f --out docs/proof-incremental-0.1.30-ci.json

# Micro-benchmarks (n=3) & extended platform suite (Exp A-K, M v5, O, P, Q, R, N, L):
node dist/cli.js bench --runs 3 --out docs/bench-results-virtax-0.1.30-ci-l1.json
node dist/cli.js prove --rows 80000 --writers 4 --trials 2 --cache-pairs 2 --density-count 4 --ext-trials 5 \
  --memory 512 --shared-buffers 128MB --pg-cow-image ghcr.io/gifarz/vxpg/pg17:86f9221125b7b398bf18541420ea3f6771099c2f \
  --worker-mem-cmd "cat /proc/meminfo" --out docs/proof-virtax-0.1.30-ci-l1.json
```

For multi-worker NVMe-oF TCP bootstrapping on a KVM host (requires a `>= 256 GiB` sparse pool so each worker gets a 64 GiB slab), see [`scripts/ci-bootstrap-2worker-nvmeof.sh`](../scripts/ci-bootstrap-2worker-nvmeof.sh).

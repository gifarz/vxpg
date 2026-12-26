# Reproducing `vxpg` Benchmarks & Workload Proofs

This guide documents the exact commands, environment variables, and verification steps needed to reproduce all committed evidence in `docs/` — both offline (no cluster required) and live on any VirtaX `0.1.21+` cluster.

## 1. Offline Verification (60 seconds, zero cluster required)

```bash
npm ci
npm run build
npm test
npm run verify:evidence
```

`scripts/verify-evidence.mjs` validates:
- All micro-benchmark `n >= 3` runs, recomputed medians/min/max, and runtime-captured `commit` + `serviceImagesTag`.
- **Experiment A (`concurrentWriterFork`):** `0` failed writer transactions, postmaster start continuity, distinct `WhoIs` machine ID, `forkAudit` health (`terminatedBackends >= 1`, `droppedReplicationSlots >= 1`, `disabledSubscriptions >= 1` with `config.logicalSubscriptionEnabled === true`, zero `auditErrors`), uncommitted parent transaction isolation + `FOR UPDATE NOWAIT` lock-free check, and recomputed medians/ratios/min/max/maxCommit/maxGap.
- **Experiment B (`warmSharedBuffers`):** recomputed warm/cold first-query medians, ratio of medians, median per-pair speedup, zero/lower warm shared disk reads, and recomputed repeat-query medians (`VACUUM FREEZE` eliminates the 2× repeat-query CoW penalty).
- **Experiment C (`cowMemoryDensity`):** `queryVerifiedBranches.cow === branchCount` and `queryVerifiedBranches.independent === branchCount`, recomputed idle and post-identical-scan worker RAM deltas and savings percentages (`86.5%` idle / `88.2%` post-query after the hint-bit freeze fix).
- **Experiment D (`twoPhaseCaptureAB`):** recomputed single-phase vs two-phase `HOOK_BEFORE_CAPTURE` medians, `PrepareCapture` pre-flush median, honest end-to-end `medianTwoPhaseTotalMs`, hook reduction ratio & percentage, and `allTwoPhaseWithinHookBudget === true`.
- **Experiment E (`multiplexedTlsContinuity`):** `>= 4` verified `sslmode=require` TLS sessions surviving both Hibernate→Wake (`phase=hibernated`) and zero-DSN Promote (`promotedFromMachineId !== promotedToMachineId`) with `0` dropped connections, plus live PG `CancelRequest (80877102)` forwarding verified (`cancelRequestVerified === true`).
- **Experiment F (`liveSigkillRecovery`):** `>= 2` real OS `SIGKILL` (`kill -9`) scenarios against the live VirtaX cluster (`creating-machine` after `disk.copy` and `waiting-ready` after `machine.create`), verifying `PRAGMA integrity_check = ok`, `journal_mode = wal`, and `0` leaked VirtaX machines, disks, or points after `reconcile --apply`.
- **Experiment G (`liveTrafficShadow`):** `>= 4` concurrent `sslmode=require` TLS+SCRAM clients shadowing live traffic onto both a safe candidate (`>= 60` replayed queries, `0` error/checksum divergences, gate PASS) and a broken candidate (silent row mutation + `DROP COLUMN sku` → `SQLSTATE 42703` + `DataRow` SHA-256 divergences detected, `--shadow-gate` blocks promote with `main` untouched).
- **Experiment H (`livePointBisect`):** `16` chronological VirtaX Points with hidden corruption injected at Point `#11`, verifying `vxpg bisect` isolates exact `firstBadPointId` in `<= ceil(log2(15)) = 4` CoW forks with `0` leaked VMs.
- **Experiment I (`cowHintBitAB`):** live `virtax_host.ko` CoW A/B comparison on `80,000` rows measuring `EXPLAIN (ANALYZE, BUFFERS)` shared dirtied blocks, `/proc/<vmm_pid>/smaps_rollup` `Private_Dirty`, and `/proc/<vmm_pid>/stat` `minflt`, verifying unfrozen read-only `SELECT` dirties blocks (`5,715`) while CoW-freeze `PrepareCapture({ freeze: true })` drops dirtied blocks to `0`, cuts `Private_Dirty` CoW copy-ups by `>= 80%` (`94.9%` / `19.6×` observed), accelerates execution (`2.34×`), and observes live `vxpg-host /cow-telemetry`.
- **Experiment J (`ebpfIsolationAndSecrets`):** per-branch VirtaX eBPF networks (`distinctNetworks`, `egress: false` on both branches), positive `127.0.0.1:5432` probe control (`probeToolVerifiedLocal5432`), cross-branch TCP & internet egress blocked, VirtaX Secret Store per-branch password rotation (cross-branch rejected, own rotated password accepted), and dashboard API Bearer authentication (`401` unauth, `200` Bearer, `403` `/api/sql` disabled by default).
- **Experiment K (`extendedQueryRehydration`):** real PostgreSQL 17 Extended Query named prepared statement (`Parse`/`Bind`/`Execute` on `vxpg_live_stmt`) + session `SET TimeZone = 'Asia/Jakarta'` surviving both Hibernate→Wake and zero-DSN Promote (`promotedFromMachineId !== promotedToMachineId`) with `0` dropped connections and `>= 2` statement + GUC rehydrations.
- **Experiment L (`multiWorkerMoveAndFailover`, strictly verified live on `>= 2` workers):** executes live `machine.move()` (`worker-0 → worker-1`, `298 ms`, `rounds=2`) + `machine.moving()` stream + cross-worker `failover` (`worker-1 → worker-0`, `1,844 ms`, `RPO 1.7 s`) over shared NVMe-oF TCP storage while preserving an active TLS Extended Query `Parse`/`Bind` session with `0` drops.
- Byte-for-byte mirror equality between `docs/bench-results-virtax-0.1.21-l3.json` ↔ `site/bench-results.json` and `docs/proof-virtax-0.1.21.json` ↔ `site/proof-results.json`.

## 2. Live Cluster Setup

1. Install VirtaX `0.1.21+` on an Ubuntu 24.04 host with KVM (`linux-image-generic-hwe-24.04` / kernel `6.17+` for `virtax-host-dkms`).
2. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to immutable GHCR commit tags `5b819f237fff2d2c9cc577742fc3334bb30e1bea`) to your `cluster.toml`, then run:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

3. Install PostgreSQL 17 client tools (`psql`, `pg_dump`, `pg_restore` matching server major version 17):

```bash
export PATH="/usr/lib/postgresql/17/bin:$PATH"
export VIRTAX_API="127.0.0.1"
export VIRTAX_API_KEY="$(cat /path/to/.virtax-state/api-key)"
export VXPG_ENVIRONMENT="<host description>"
```

4. Run cluster preflight and template initialization:

```bash
npm ci && npm run build
node dist/cli.js init --force
node dist/cli.js doctor
```

## 3. Running Micro-Benchmarks (`n = 3`)

```bash
node dist/cli.js bench --runs 3 --out docs/bench-results-virtax-0.1.21-l3.json
```

`bench.ts` automatically records `commit` (`git rev-parse HEAD`), live registered `serviceImages` / `serviceImagesTag` (queried from `client.guestService.list()` & `client.hostService.list()`), `clusterBuild`, `clusterRules`, and `environment`.

## 4. Running the 12-Experiment Proof Suite (`vxpg prove`)

### Standard run (~213 MiB, 450k accounts, 8 concurrent writers)
```bash
node dist/cli.js prove \
  --rows 450000 \
  --writers 8 \
  --trials 4 \
  --cache-pairs 6 \
  --density-count 12 \
  --memory 1024 \
  --shared-buffers 320MB \
  --worker-mem-cmd "cat /proc/meminfo" \
  --out docs/proof-virtax-0.1.21.json
```

When running the CLI outside the VirtaX worker node (for example, from an outer host against a nested KVM worker reachable via SSH), pass `--worker-mem-cmd`:

```bash
--worker-mem-cmd "ssh -n -o BatchMode=yes virtax-node cat /proc/meminfo"
```

### Large-DB run on a 32 GiB non-nested host (~475 MiB, 1M accounts)
```bash
node dist/cli.js prove \
  --rows 1000000 \
  --writers 8 \
  --trials 4 \
  --cache-pairs 6 \
  --density-count 12 \
  --memory 2048 \
  --shared-buffers 1GB \
  --worker-mem-cmd "cat /proc/meminfo" \
  --out docs/proof-virtax-0.1.21.json
```

### What `vxpg prove` executes end-to-end
- **Experiment A (`concurrentWriterFork`):** 8 persistent pooled `psql` writers executing deadlock-free double-entry ledger transfers (`ORDER BY id FOR UPDATE`), in-guest `pg_sleep` backend termination (`terminatedBackends >= 1`), physical replication slot drop (`droppedReplicationSlots: 1`), live logical replication publisher VM (`prove-pub`, `wal_level=logical`) + `CREATE SUBSCRIPTION vxpg_sub` (`disabledSubscriptions: 1`, upstream write isolation), and an uncommitted parent transaction held across capture (`fork_excludes_uncommitted_parent_txn`, `FOR UPDATE NOWAIT` lock-free).
- **Experiment B (`warmSharedBuffers`):** 6 alternating warm-first/cold-first pairs with `VACUUM FREEZE` on the warm parent Point, measuring first-query speedup, shared buffer hits/reads, and repeat-query convergence.
- **Experiment C (`cowMemoryDensity`):** 12 CoW branches vs 12 independent branches (`384 MiB` each), sampling worker RAM both idle and after all `12/12` branches on both groups execute the identical full-table scan `SELECT count(*), sum(length(payload)) FROM d_rows;`.
- **Experiment D (`twoPhaseCaptureAB`):** updates `150,000` accounts before each capture across 3 alternating pairs comparing single-phase `HOOK_BEFORE_CAPTURE` against LSN-aware two-phase `/vxpg.Guest/PrepareCapture`.
- **Experiment E (`multiplexedTlsContinuity`):** 4 persistent `psql "...?sslmode=require"` processes surviving Hibernate→Wake and zero-DSN Promote with `0` drops, plus live `libpq` `SIGINT` → 16-byte `CancelRequest (80877102)`.
- **Experiment F (`liveSigkillRecovery`):** spawns real `dist/live-sigkill-worker.js` processes against the live cluster, sends OS `SIGKILL` after `disk.copy` and after `machine.create`, verifies SQLite WAL integrity, and asserts `0` leaked machines, disks, or points after `reconcile --apply`.
- **Experiment G (`liveTrafficShadow`):** 4 concurrent `sslmode=require` TLS+SCRAM clients shadowing live decrypted SQL onto a safe indexed candidate (`64` queries, `0` divergences, gate PASS) and a broken candidate (silent `DataRow` mutation + `DROP COLUMN sku` `SQLSTATE 42703`, `--shadow-gate` blocks promote).
- **Experiment H (`livePointBisect`):** 16 chronological VirtaX Points with hidden `-500` corruption at Point `#11`, running `vxpg bisect` to pinpoint exact `firstBadPointId` in `4` CoW forks with `0` leaked VMs.
- **Experiment I (`cowHintBitAB`):** compares read-only `SELECT` on an unfrozen CoW fork vs a `PrepareCapture({ freeze: true })` fork using `EXPLAIN (ANALYZE, BUFFERS)`, host `/proc/<vmm_pid>/smaps_rollup` `Private_Dirty`, `/proc/<vmm_pid>/stat` `minflt`, and live `vxpg-host /cow-telemetry`.
- **Experiment J (`ebpfIsolationAndSecrets`):** creates two isolated branches with `egress: false` and rotated VirtaX Secret Store passwords, runs positive `127.0.0.1:5432` probe control, verifies lateral TCP and external egress are blocked by VirtaX eBPF, verifies cross-branch password rejection + own password acceptance, and verifies Bearer API `401`/`200` and `/api/sql` `403`.
- **Experiment K (`extendedQueryRehydration`):** opens a real PG17 Extended Query session (`Parse`/`Bind`/`Execute` `vxpg_live_stmt` + `SET TimeZone = 'Asia/Jakarta'`) over TLS+SCRAM and verifies identical results and zero disconnects across both Hibernate→Wake and zero-DSN Promote.
- **Experiment L (`multiWorkerMoveAndFailover`):** when `>= 2` alive workers exist, runs live `vxpg move` (`machine.move()` + `machine.moving()`) and `vxpg failover` while an active Extended Query TLS session stays open.

## 5. Cluster-Native Deployment, Migrations & Crash Reconciliation

```bash
# Deploy vxpg itself inside VirtaX (detached WAL Disk + VirtaX Secret Store + Ingress --wakes)
node dist/cli.js deploy --image ghcr.io/gifarz/vxpg/controlplane:5b819f237fff2d2c9cc577742fc3334bb30e1bea --wakes

# Shadow-gated migration workflow with lock-wait guard
node dist/cli.js migrate main --file ./migration.sql --shadow-seconds 15 --max-p95-ratio 1.25 --max-lock-wait-ms 500 --promote

# Live host CoW telemetry snapshot
node dist/cli.js cow-telemetry main

# Multi-worker zero-disconnect live migration & failover (>=2 workers)
node dist/cli.js move main --to worker-1
node dist/cli.js failover main --to worker-1

# Crash-safe SQLite WAL OS SIGKILL tests & orphan GC (machines, disks, points, networks)
npm test -- test/crash-wal.test.ts
node dist/cli.js reconcile          # dry-run
node dist/cli.js reconcile --apply  # removes orphans and resolves interrupted WAL ops
```

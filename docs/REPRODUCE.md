# Reproducing `vxpg` Benchmarks & Workload Proofs

This guide documents the exact commands, environment variables, and verification steps needed to reproduce all committed evidence in `docs/` — both offline (no cluster required) and live on any Virtax `0.1.20+` cluster.

## 1. Offline Verification (60 seconds, zero cluster required)

```bash
npm ci
npm run build
npm test
npm run verify:evidence
```

`scripts/verify-evidence.mjs` validates:
- All micro-benchmark `n >= 3` runs, recomputed medians/min/max, and runtime-captured `commit` + `serviceImagesTag`.
- Every Experiment A trial: `0` failed writer transactions, postmaster start continuity, distinct `WhoIs` machine ID, `forkAudit` health (`terminatedBackends >= 1`, `droppedReplicationSlots >= 1`, `disabledSubscriptions >= 1` when logical subscription proof is enabled, zero `auditErrors`), recomputed medians/ratios/min/max/maxCommit/maxGap.
- Every Experiment B pair: recomputed warm/cold first-query medians, ratio of medians, median per-pair speedup, zero/lower warm shared disk reads, and recomputed repeat-query medians.
- Experiment C symmetry: `queryVerifiedBranches.cow === branchCount` and `queryVerifiedBranches.independent === branchCount`, recomputed idle and post-query worker RAM deltas and savings percentages.
- Experiment D (`twoPhaseCaptureAB`): recomputed single-phase vs two-phase `HOOK_BEFORE_CAPTURE` medians, `PrepareCapture` pre-flush median, honest end-to-end `medianTwoPhaseTotalMs`, hook reduction ratio & percentage, and `allTwoPhaseWithinHookBudget === true`.
- Experiment E (`multiplexedTlsContinuity`): `>= 4` verified `sslmode=require` TLS sessions surviving both Hibernate→Wake (`phase=hibernated`) and zero-DSN Promote (`promotedFromMachineId !== promotedToMachineId`) with `0` dropped connections, plus live PG `CancelRequest (80877102)` forwarding verified (`cancelRequestVerified === true`).
- Experiment F (`liveSigkillRecovery`): `>= 2` real OS `SIGKILL` (`kill -9`) scenarios against the live VirtaX cluster (`creating-machine` after `disk.copy` and `waiting-ready` after `machine.create`), verifying `PRAGMA integrity_check = ok`, `journal_mode = wal`, and 0 leaked VirtaX machines, disks, or points after `reconcile --apply`.
- Experiment G (`liveTrafficShadow`): `>= 4` concurrent `sslmode=require` TLS+SCRAM clients shadowing live traffic onto both a safe candidate (`>= 60` replayed queries, `0` error/checksum divergences, gate PASS) and a broken candidate (silent row mutation + `DROP COLUMN sku` → `SQLSTATE 42703` + `DataRow` SHA-256 divergences detected, `--shadow-gate` blocks promote with `main` untouched).
- Experiment H (`livePointBisect`): `16` chronological VirtaX Points with hidden corruption injected at Point `#11`, verifying `vxpg bisect` isolates exact `firstBadPointId` in `<= ceil(log2(15)) = 4` CoW forks with `0` leaked VMs.
- Byte-for-byte mirror equality between `docs/bench-results-virtax-0.1.21-l3.json` ↔ `site/bench-results.json` and `docs/proof-virtax-0.1.21.json` ↔ `site/proof-results.json`.

## 2. Live Cluster Setup

1. Install Virtax `0.1.20+` on an Ubuntu 24.04 host with KVM (`linux-image-generic-hwe-24.04` / kernel `6.17+` for `virtax-host-dkms`).
2. Append [`cluster/services.snippet.toml`](../cluster/services.snippet.toml) (pinned to immutable GHCR commit tags) to your `cluster.toml`, then run:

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

`bench.ts` automatically records `commit` (`git rev-parse HEAD`), live registered `serviceImages` / `serviceImagesTag` (queried from `client.guestService.list()` & `client.hostService.list()`), and `environment`.

## 4. Running the Workload, Safety & Density Proof Suite (`vxpg prove`)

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

When running the CLI outside the Virtax worker node (for example, from an outer host against a nested KVM worker reachable via SSH), pass `--worker-mem-cmd`:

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

Experiment A automatically exercises:
- 8 persistent pooled `psql` writers executing deadlock-free double-entry ledger transfers (`ORDER BY id FOR UPDATE`)
- An in-guest local `psql` backend (`pg_sleep`) verifying `forkAudit.terminatedBackends >= 1`
- An inactive physical replication slot (`vxpg_probe`) verifying `forkAudit.droppedReplicationSlots >= 1`
- A live logical replication publisher VM (`prove-pub`, `wal_level=logical`) + `CREATE SUBSCRIPTION vxpg_sub` verifying `forkAudit.disabledSubscriptions >= 1`, `pg_subscription.subenabled = false`, and upstream write isolation (`--skip-subscription` disables if needed)
- An open uncommitted parent transaction (`BEGIN; UPDATE uncommitted_probe ...`) held across capture and committed post-fork, verifying uncommitted rows are invisible in the fork and `SELECT ... FOR UPDATE NOWAIT` succeeds with zero inherited locks

Experiments D and E automatically run right after Experiment C on the same warm database:
- **Experiment D (`twoPhaseCaptureAB`):** updates 150,000 accounts before each capture across 3 alternating pairs comparing single-phase `HOOK_BEFORE_CAPTURE` (`twoPhase: false`) against two-phase `/vxpg.Guest/PrepareCapture` (`twoPhase: true`)
- **Experiment E (`multiplexedTlsContinuity`):** opens 4 persistent `psql "...?sslmode=require"` processes against the multiplexed TLS proxy, hibernates `main` while all 4 stay open, wakes via concurrent queries, forks + promotes a new primary while all 4 stay open, asserts 0 dropped connections, and verifies live `libpq` `SIGINT` → 16-byte `CancelRequest (80877102)` query cancellation
- **Experiment F (`liveSigkillRecovery`):** spawns real `dist/live-sigkill-worker.js` child processes running `forkBranch` against the live VirtaX cluster, sends OS `SIGKILL` after `disk.copy` and after `machine.create`, verifies SQLite WAL integrity, runs `reconcileCluster({ apply: true })`, and verifies zero leaked VirtaX machines, disks, or points directly via the live VirtaX API
- **Experiment G (`liveTrafficShadow`):** runs 4 concurrent persistent `sslmode=require` TLS+SCRAM clients against `main` while shadowing live decrypted SQL onto a safe indexed candidate (`64` queries, `0` divergences, gate PASS) and a broken candidate (silent `DataRow` corruption + `DROP COLUMN sku` `SQLSTATE 42703`), asserting `--shadow-gate` blocks promote with `main` untouched
- **Experiment H (`livePointBisect`):** captures 16 chronological VirtaX Points with hidden `-500` ledger corruption injected at Point `#11` and runs `vxpg bisect` to isolate exact `firstBadPointId` in strictly `4` CoW forks with `0` leaked VMs

## 5. Crash-Safe SQLite WAL Reconciliation & OS `SIGKILL` Tests

```bash
npm test -- test/crash-wal.test.ts  # spawns real worker processes, sends OS SIGKILL mid-fork & mid-promote, verifies WAL integrity & 0 leaks
node dist/cli.js reconcile          # dry-run: lists orphan VMs/Points, stale records, SQLite WAL pending ops
node dist/cli.js reconcile --apply  # safely removes orphans and resolves interrupted journals
```

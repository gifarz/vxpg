# `vxpg` CLI Reference

Complete command and flag reference for `vxpg`. Run `node dist/cli.js help` (or `vxpg help`) at any time.

## Cluster & Lifecycle Commands

| Command | Description |
|---|---|
| `vxpg doctor [--json]` | Verify VirtaX API connectivity, worker health, registered `vxpg-host` / `vxpg-guest` services, template Point, and `psql` |
| `vxpg reconcile [--apply] [--json]` | Detect & clean orphan `vxpg` machines, disks, points, isolated eBPF networks, and interrupted SQLite WAL pending ops |
| `vxpg init [--memory 512] [--cpus 1] [--force]` | Build and pin the warm PostgreSQL 17 template Point |
| `vxpg create <name> [--idle 120] [--rotate-password] [--shared-network] [--allow-egress]` | Start a branch from the pinned template on an isolated VirtaX eBPF network (`egress: false` default) |
| `vxpg branch <parent> <child> [--freeze] [--rotate-password] [--idle 120] [--shared-network] [--allow-egress]` | Two-phase `PrepareCapture` (optional `--freeze` using `vxpg_cow.so` in-memory scrub with `VACUUM FREEZE` fallback) + isolated CoW fork + optional Secret Store password rotation |
| `vxpg capture <name> [--freeze] [--note "..."]` | Capture a named checkpoint-coordinated Point (with optional CoW hint-bit scrub/freeze) |
| `vxpg list` / `vxpg tree` | Show live branch phase and parent/child lineage DAG |
| `vxpg status <name>` | Query `/vxpg.Guest/Status` directly via VirtaX Control API |
| `vxpg sql <name> "<SQL>" [--db postgres]` | Run SQL via `/vxpg.Guest/Query` (with `machine.exec` fallback) |
| `vxpg diff <branchA> <branchB>` | Compare table row counts, byte sizes, and WAL LSN |
| `vxpg rollback <name> [pointId] [--no-safety-point]` | Replace branch from target Point (captures a pre-rollback safety Point by default) |
| `vxpg destroy <name>` | Cleanly remove branch machine, disks, points, and isolated eBPF network |
| `vxpg hibernate <name>` / `vxpg wake <name>` | Manual suspend / resume with guest lifecycle hooks |

## Zero-Disconnect Proxy, Shadowing, Migrations & Bisect

| Command | Description |
|---|---|
| `vxpg proxy [--host 127.0.0.1] [--port 5432] [--ui-host 127.0.0.1] [--ui-port 7543] [--default main] [--api-token <tok>] [--enable-sql-console] [--no-tls] [--passthrough]` | Extended Query TLS + SCRAM-SHA-256 multiplexed PG v3 proxy (`Parse`/`Bind` + `SET` rehydration, `CancelRequest`) + Bearer-protected Live Lineage UI |
| `vxpg promote <source> [target] [--shadow-gate] [--max-p95-ratio 2.5] [--min-queries 1] [--no-safety-point] [--destroy-old]` | Zero-DSN, zero-disconnect promotion on `:5432` (preflight check + optional `--shadow-gate` + safety Point + ACID SQLite swap + hibernated archive) |
| `vxpg shadow <source> <candidate> [--port 5432] [--ui-port 7543] [--duration 60] [--max-queue 256] [--json]` | Live wire-level TLS + SCRAM-SHA-256 traffic shadowing with SQLSTATE, streaming `DataRow` SHA-256, and p50/p95 latency telemetry |
| `vxpg migrate <branch> --file <sql> [--shadow-seconds 15] [--max-p95-ratio 1.25] [--max-lock-wait-ms 500] [--promote] [--keep] [--json]` | End-to-end shadow-gated migration workflow (CoW-frozen fork, `lock_timeout` guard, live TLS shadowing, optional auto-promote) |
| `vxpg test-migration <parent> <sql> [--verify "<SQL>"] [--db postgres] [--freeze] [--keep] [--json]` | Ephemeral CoW fork, run migration, optional verify query, `vxpg diff`, cleanup |
| `vxpg bisect <branch> --check "<SQL>" [--good <pointId>] [--bad <pointId>] [--expect t] [--max-ms <N>] [--verify-endpoints] [--json]` | Automated `O(log N)` binary search over VirtaX CoW Points to isolate SQL invariant or latency SLA regressions |

## Multi-Worker & Cluster-Native Deployment

| Command | Description |
|---|---|
| `vxpg move <branch> [--to <worker>] [--held-still-ms 50]` | Zero-disconnect live multi-worker migration (`machine.move()` + `moving()` stream) |
| `vxpg failover <branch> [--to <worker>] [--from-point <pointId>]` | Cross-worker failover from pinned Point while preserving active TLS `Parse`/`Bind` sessions |
| `vxpg deploy [--image ghcr.io/gifarz/vxpg/controlplane:latest] [--hostname <dns>] [--public-port-range ports] [--wakes] [--json]` | Deploy `vxpg` itself as a VirtaX microVM with detached SQLite WAL `Disk`, VirtaX Secret Store, Bearer auth, and optional Ingress `--wakes` |

## Telemetry, Proofs & Benchmarks

| Command | Description |
|---|---|
| `vxpg host-events [name]` / `vxpg host-probe <name>` | Inspect `WhoIs`-verified hook events or exercise `Hosted/Call` (`vxpg-host` to `vxpg-guest`) |
| `vxpg cow-telemetry [name]` | Query live worker `vxpg-host /cow-telemetry` (`/proc/meminfo`, `/proc/vmstat`, per-VMM `minflt`/RSS, and CO-RE eBPF TCX tap stats) |
| `vxpg demo [--keep]` | Run the 7-stage narrated showcase end-to-end |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible micro-benchmarks (`n=3`) |
| `vxpg prove [--rows 450000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12] [--memory 1024] [--shared-buffers 320MB] [--pg-cow-image ghcr.io/gifarz/vxpg/pg17:latest] [--skip-cow-extension] [--skip-subscription] [--worker-mem-cmd "..."] [--out docs/proof-virtax-0.1.21.json]` | Run the full 13-experiment proof harness (`Exp A–M`), including native `vxpg_cow.so` 3-way CoW comparison, `pg_amcheck`, PRNG epoch verification, and eBPF TCX telemetry |
| `npm run verify:evidence` | Offline strict verifier recomputing medians, ratios, invariants, and byte-for-byte `docs/` ↔ `site/` mirrors |

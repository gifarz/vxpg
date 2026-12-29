# `vxpg` CLI Reference

Complete command and flag reference for `vxpg`. Run `node dist/cli.js help` (or `vxpg help`) at any time.

## Cluster & Lifecycle Commands

| Command | Description |
|---|---|
| `vxpg doctor [--json]` | Verify VirtaX API connectivity, worker health, registered `vxpg-host` / `vxpg-guest` services, template Point, and `psql` |
| `vxpg reconcile [--apply] [--json]` | Detect & clean orphan `vxpg` machines, disks, points, isolated eBPF networks, Secret Store entries, and interrupted SQLite WAL pending ops |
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
| `vxpg sync-wal <enable\|disable> <branch> [--mode hot-standby\|wal-disk] [--standby-worker <worker>] [--wal-gib 1]` | Arm or tear down RPO = 0 synchronous replication (`hot-standby` warm PG17 streaming standby default, or `wal-disk` `pg_receivewal --synchronous` onto a standalone VirtaX Disk) |
| `vxpg move <branch> [--to <worker>] [--held-still-ms 50]` | Zero-disconnect live multi-worker migration (`machine.move()` + `moving()` stream) with pre-cutover stateful eBPF policy handoff |
| `vxpg failover <branch> [--to <worker>] [--from-point <pointId>] [--auto-rearm]` | Cross-worker failover via in-place `pg_promote(true, 30)` hot-standby promotion (`< 4.5 s`, RPO = 0, optional `--auto-rearm`), cold-PITR WAL disk replay, or pinned Point restore — keeping active TLS `Parse`/`Bind` sessions alive |
| `vxpg compact <branch> [--no-safety-point] [--to <worker>]` | Zero-downtime VM-to-VM binary `pg_basebackup` lineage compaction rebasing deep CoW branches (`58→1`) onto a fresh depth-1 base disk while preserving roles, GRANTs, multi-DB, and open TLS sessions |
| `vxpg deploy [--image ghcr.io/gifarz/vxpg/controlplane:latest] [--hostname <dns>] [--public-port-range ports] [--wakes] [--json]` | Deploy `vxpg` itself as a VirtaX microVM with detached SQLite WAL `Disk`, VirtaX Secret Store, Bearer auth, and optional Ingress `--wakes` |

## Telemetry, Proofs & Benchmarks

| Command | Description |
|---|---|
| `vxpg host-events [name]` / `vxpg host-probe <name>` | Query authenticated host-admin listener (`:9465` + Bearer token) for `WhoIs`-verified hook events or `Hosted/Call` guest probes (guest `169.254.169.254` returns `403` for admin routes) |
| `vxpg cow-telemetry [name]` | Query authenticated worker host-admin `/cow-telemetry` (`/proc/meminfo`, `/proc/vmstat`, per-VMM `minflt`/RSS, `/dev/virtax-control` ABI v2 `HELD`/`REGIONS`/`HOLDS`, and stateful CO-RE eBPF TCX stats) |
| `vxpg demo [--keep]` | Run the 7-stage narrated showcase end-to-end |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible micro-benchmarks (`n=3`) |
| `vxpg prove [--rows 450000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12] [--ext-trials 5] [--only-density50] [--only-exp-l] [--clients 8] [--moves 100] [--failovers 20] [--memory 1024] [--shared-buffers 320MB] [--pg-cow-image ghcr.io/gifarz/vxpg/pg17:latest] [--skip-cow-extension] [--skip-subscription] [--worker-mem-cmd "..."] [--out docs/proof-virtax-0.1.25-ci-l1.json]` | Run the full 14-experiment proof harness (`Exp A–N`), standalone 50-branch density (`--only-density50`), or standalone 2-worker active-load RPO = 0 torture proof (`--only-exp-l`) |
| `./try [--prove] [--keep]` / `npm run verify:evidence` | `./try` runs one-command Ubuntu KVM bootstrap + eBPF + tests + live demo; `npm run verify:evidence` verifies all 14 proofs and 7 byte-for-byte `docs/` ↔ `site/` mirrors offline |

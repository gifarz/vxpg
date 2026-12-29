# `vxpg` CLI Reference

Complete command and flag reference for `vxpg`. Run `node dist/cli.js help` (or `vxpg help`) at any time.

## Cluster & Lifecycle Commands

| Command | Description |
|---|---|
| `vxpg doctor [--json]` | Verify `virtax` API connectivity, worker health, registered `vxpg-host` / `vxpg-guest` services, template Point, and `psql` |
| `vxpg reconcile [--apply] [--json]` | Detect & clean orphan `vxpg` machines, disks, points, isolated eBPF networks, Secret Store entries, and interrupted SQLite WAL pending ops |
| `vxpg init [--memory 512] [--cpus 1] [--logical] [--force]` | Build and pin the warm PostgreSQL 17 template Point (`--logical` enables `wal_level=logical` + `track_commit_timestamp=on` for `vxpg merge`) |
| `vxpg create <name> [--idle 120] [--rotate-password] [--shared-network] [--allow-egress]` | Start a branch from the pinned template on an isolated `virtax` eBPF network (`egress: false` default) |
| `vxpg branch <parent> <child> [--freeze] [--track-delta] [--rotate-password] [--idle 120] [--shared-network] [--allow-egress]` | Two-phase `PrepareCapture` (`--freeze` uses `vxpg_cow.so` scrub; `--track-delta` creates child-local `test_decoding` slot `vxpg_branch_delta` with `0` slots on parent) + isolated CoW fork |
| `vxpg merge <source> --into <target> [--db postgres] [--verify "<SQL>"] [--dry-run] [--json]` | Conflict-checked (`xmin` + `HEAP_XMIN_FROZEN`), throwaway-fork-rehearsed (`pg_amcheck`), atomic `REPEATABLE READ` `xmin`-CAS branch merge back into a live parent branch |
| `vxpg capture <name> [--freeze] [--note "..."]` | Capture a named checkpoint-coordinated Point (with optional CoW hint-bit scrub/freeze) |
| `vxpg list` / `vxpg tree` | Show live branch phase and parent/child lineage DAG |
| `vxpg status <name>` | Query `/vxpg.Guest/Status` directly via `virtax` Control API |
| `vxpg sql <name> "<SQL>" [--db postgres]` | Run SQL via `/vxpg.Guest/Query` (with `machine.exec` fallback) |
| `vxpg diff <branchA> <branchB>` | Compare O(1) catalog row estimates, byte sizes, schema hashes, write signatures, and WAL LSN |
| `vxpg rollback <name> [pointId] [--no-safety-point]` | Replace branch from target Point (captures a pre-rollback safety Point by default) |
| `vxpg destroy <name>` | Cleanly remove branch machine, disks, points, and isolated eBPF network |
| `vxpg hibernate <name>` / `vxpg wake <name>` | Manual suspend / resume with guest lifecycle hooks (coordinates hot standby in lockstep when armed) |

## Zero-Disconnect Proxy, Autonomous Failover, Fork Offload, Shadowing & Bisect

| Command | Description |
|---|---|
| `vxpg proxy [--host 127.0.0.1] [--port 5432] [--ui-host 127.0.0.1] [--ui-port 7543] [--default main] [--api-token <tok>] [--enable-sql-console] [--auto-failover] [--auto-rearm] [--fork-offload] [--no-tls] [--passthrough]` | Extended Query TLS + SCRAM-SHA-256 multiplexed PG v3 proxy (`Parse`/`Bind` + `SET` rehydration, `CancelRequest`), autonomous primary death detection & hot-standby failover (`--auto-failover`), transparent `/*+ vxpg_fork */` & DDL contention fork offload (`--fork-offload`), and Bearer-protected Live Lineage UI |
| `vxpg promote <source> [target] [--shadow-gate] [--max-p95-ratio 2.5] [--min-queries 1] [--no-safety-point] [--destroy-old]` | Zero-DSN, zero-disconnect promotion on `:5432` (preflight check + optional `--shadow-gate` + safety Point + ACID SQLite swap + hibernated archive) |
| `vxpg shadow <source> <candidate> [--port 5432] [--ui-port 7543] [--duration 60] [--max-queue 256] [--json]` | Live wire-level TLS + SCRAM-SHA-256 traffic shadowing with cross-turn prepared-statement tracking (`0` `26000`/`42P05`), SQLSTATE, streaming `DataRow` SHA-256, and p50/p95 latency telemetry |
| `vxpg migrate <branch> --file <sql> [--shadow-seconds 15] [--max-p95-ratio 1.25] [--max-lock-wait-ms 500] [--promote] [--keep] [--json]` | End-to-end shadow-gated migration workflow (CoW-frozen fork, `lock_timeout` guard, live TLS shadowing, optional auto-promote) |
| `vxpg test-migration <parent> <sql> [--verify "<SQL>"] [--db postgres] [--freeze] [--keep] [--json]` | Ephemeral CoW fork, run migration, optional verify query, `vxpg diff`, cleanup |
| `vxpg bisect <branch> --check "<SQL>" [--good <pointId>] [--bad <pointId>] [--expect t] [--max-ms <N>] [--verify-endpoints] [--json]` | Automated `O(log N)` binary search over `virtax` CoW Points to isolate SQL invariant or latency SLA regressions |

## Multi-Worker & Cluster-Native Deployment

| Command | Description |
|---|---|
| `vxpg sync-wal <enable\|disable> <branch> [--mode hot-standby\|wal-disk] [--standby-worker <worker>] [--wal-gib 1]` | Arm or tear down RPO = 0 synchronous replication (`hot-standby` warm PG17 streaming standby default, or `wal-disk` `pg_receivewal --synchronous` onto a standalone `virtax` Disk) |
| `vxpg move <branch> [--to <worker>] [--held-still-ms 50]` | Zero-disconnect live multi-worker migration (`machine.move()` + `moving()` stream) with pre-cutover stateful eBPF policy handoff |
| `vxpg failover <branch> [--to <worker>] [--from-point <pointId>] [--auto-rearm]` | Cross-worker failover via single-tunnel in-place `pg_promote(true, 30)` hot-standby promotion (RPO = 0, optional `--auto-rearm`), cold-PITR WAL disk replay, or pinned Point restore — keeping active TLS `Parse`/`Bind` sessions alive |
| `vxpg compact <branch> [--no-safety-point] [--to <worker>]` | Zero-downtime VM-to-VM binary `pg_basebackup` lineage compaction rebasing deep CoW branches (`58→1`) onto a fresh depth-1 base disk while preserving roles, GRANTs, user `postgresql.conf`/`postgresql.auto.conf` GUCs, multi-DB, and open TLS sessions |
| `vxpg deploy [--image ghcr.io/gifarz/vxpg/controlplane:latest] [--hostname <dns>] [--public-port-range ports] [--wakes] [--json]` | Deploy `vxpg` itself as a `virtax` microVM with detached SQLite WAL `Disk`, `virtax` Secret Store, Bearer auth, and optional Ingress `--wakes` |

## Telemetry, Proofs & Benchmarks

| Command | Description |
|---|---|
| `vxpg host-events [name]` / `vxpg host-probe <name>` | Query authenticated host-admin listener (`:9465` + Bearer token) for `WhoIs`-verified hook events or `Hosted/Call` guest probes (guest `169.254.169.254` returns `403` for admin routes) |
| `vxpg cow-telemetry [name]` | Query authenticated worker host-admin `/cow-telemetry` (`/proc/meminfo`, `/proc/vmstat`, per-VMM `minflt`/RSS, `/dev/virtax-control` ABI v2 `HELD`/`REGIONS`/`HOLDS`, and stateful CO-RE eBPF TCX stats) |
| `vxpg demo [--keep]` | Run the 7-stage narrated showcase end-to-end |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible micro-benchmarks (`n=3`) |
| `vxpg prove [...]` / `vxpg prove-density50` / `vxpg prove-hibernate-gate` / `vxpg prove-merge` | Run the full proof harness (`Exp A–M`), 2-worker mid-write real `kill -9` failover (`--only-exp-l --kill-vmm-cmd`), 50-branch density (`prove-density50`), live-VM RFC 7323 + `AF_PACKET` keepalive gate (`prove-hibernate-gate`), or live `xmin`-CAS merge proof (`prove-merge`) |
| `./try [--prove] [--keep]` / `npm run verify:evidence` | `./try` runs one-command Ubuntu KVM bootstrap + eBPF + tests + live demo; `npm run verify:evidence` verifies all 10 receipts and 9 byte-for-byte `docs/` ↔ `site/` mirrors offline |

<div align="center">

# `vxpg`

**The safest, most Virtax-native way to branch PostgreSQL 17: PgBouncer-style multiplexed TLS proxy with zero dropped connections across Hibernate/Wake and Promote, two-phase `PrepareCapture` pre-checkpointing, `protoc`-generated Go guest/host services, and crash-atomic SQLite WAL recovery.**

Multiplexed TLS + SCRAM-SHA-256 proxy · Two-phase `PrepareCapture` · `forkAudit` + `WhoIs` · SQLite WAL `SIGKILL` recovery · Reversible rollbacks & zero-DSN promote

[![CI & GHCR Publish](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Demo Video (2:55)](https://img.shields.io/badge/Demo_Video-2%3A55_MP4-10b981)](https://vxpg.pages.dev/vxpg-demo.mp4)
[![Website & Docs](https://img.shields.io/badge/Docs-vxpg.pages.dev-10b981)](https://vxpg.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Virtax 0.1.20](https://img.shields.io/badge/Virtax-0.1.20-10b981)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17--alpine-336791)
![Node 22+](https://img.shields.io/badge/Node-22%2B-339933)
![Go 1.24](https://img.shields.io/badge/Go-1.24-00ADD8)

[**Watch 2:55 Live Demo Video**](https://vxpg.pages.dev/vxpg-demo.mp4) ·
[Verify in 60s](#-verify-in-60-seconds-no-cluster-required) ·
[Live Site](https://vxpg.pages.dev) ·
[Tutorial](https://vxpg.pages.dev/tutorial) ·
[Architecture](#-architecture) ·
[Workload Proof](#-workload-correctness--density-proof) ·
[Benchmarks](#-benchmarks) ·
[Quickstart](#-quickstart) ·
[CLI Reference](#-cli-reference) ·
[Consistency & Limits](#-consistency-model-security-boundaries--limitations)

</div>

---

<table>
  <tr>
    <td align="center" width="25%"><b>0 Drops · 4/4 TLS</b><br/><sub>open <code>sslmode=require</code> sessions survive<br/>Hibernate→Wake &amp; Promote + <code>CancelRequest</code> (96 ms)</sub></td>
    <td align="center" width="25%"><b>9.58× (89.6%)</b><br/><sub>lower inside-hook capture time<br/>(366 ms vs 3,505 ms <code>PrepareCapture</code> A/B)</sub></td>
    <td align="center" width="25%"><b>76 / 76 · 4.21×</b><br/><sub>under-load invariants (0 failed txns)<br/>&amp; warm first query (0 vs 6,240 reads)</sub></td>
    <td align="center" width="25%"><b>43 / 43 · 2/2 Live</b><br/><sub>CI tests (33 TS · 10 Go) + live VirtaX<br/>OS <code>SIGKILL</code> SQLite WAL recovery (0 leaks)</sub></td>
  </tr>
</table>

> **Demo video (2:55, 1080p narrated):** [Watch `vxpg-demo.mp4` on `vxpg.pages.dev`](https://vxpg.pages.dev/vxpg-demo.mp4) — live Virtax `0.1.20` walkthrough (`doctor` → CoW fork + `WhoIs` + `forkAudit` → two-phase `PrepareCapture` → `DROP TABLE`/`diff`/safety-Point `rollback` → zero-disconnect multiplexed TLS across `hibernate`/`wake` & `promote` → live OS `SIGKILL` SQLite WAL recovery → Proof v4 & `verify:evidence`).  
> Built for the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027).

### ⚡ Verify in 60 Seconds (No Cluster Required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

Expected output:
```text
Test Files  6 passed (6) | Tests  33 passed (33)   # incl. TLS+SCRAM, CancelRequest, & OS SIGKILL SQLite WAL tests
[OK]   docs/bench-results-virtax-0.1.20-l3.json (7 metrics, n>=3, commit=4a82a70, ...)
[OK]   docs/proof-virtax-0.1.20.json (76/76 invariants, 3.43x median / 2.84x ratio vs pg_dump/restore, 4.21x warm first query, repeat 37.15ms warm vs 45.9ms cold, 82% idle / 42.9% post-query RAM saved, PrepareCapture 366ms vs 3505ms (9.58x), TLS 4/4 survived + CancelRequest 96ms, live SIGKILL 2/2 clean, ...)
[OK]   mirror site/bench-results.json === docs/bench-results-virtax-0.1.20-l3.json (byte-for-byte)
[OK]   mirror site/proof-results.json === docs/proof-virtax-0.1.20.json (byte-for-byte)
Evidence verification PASSED.
```

---

## ✨ Why `vxpg` Stands Out

Instead of treating Virtax like a plain VM wrapper, `vxpg` solves the hard database-protocol, hypervisor-hook, and crash-atomicity problems directly on Virtax's native primitives:

| System Layer | How `vxpg` Solves It |
|---|---|
| **PgBouncer-Style Multiplexed TLS Proxy (`src/proxy.ts`, `src/pg-backend.ts`, `src/pg-scram.ts`, `src/tls-cert.ts`)** | Terminates real **TLS (`SSLRequest → 'S'`)** with an auto-generated X.509v3 cert, authenticates clients with **RFC 7677 SCRAM-SHA-256**, forwards PostgreSQL **`CancelRequest (80877102)`** (Ctrl+C) to active pinned backends, parks idle sessions at SQL transaction boundaries (`ReadyForQuery 'I'`), enforces `DISCARD ALL` across client reuse, and drain-gates **Hibernate/Wake** and **zero-DSN Promote** so open `psql "sslmode=require"` sessions survive with **0 dropped connections**. |
| **Two-Phase Pre-Checkpoint RPC (`/vxpg.Guest/PrepareCapture`)** | Heavy dirty `shared_buffers` can saturate Virtax's 5s `before-capture` hook window. `vxpg` calls `/vxpg.Guest/PrepareCapture` over `client.machine.service` *outside* the 5s cap to pre-flush dirty buffers, then `HOOK_BEFORE_CAPTURE` only flushes tiny delta WAL — cutting median inside-hook time **9.58× (89.6%)** from `3,505 ms` → `366 ms` on 150k dirty rows. |
| **Official `protoc`-Generated Go Guest & Host Services (`proto/`, `services/`)** | Zero hand-rolled protobuf wire bytes. Both static `FROM scratch` Go binaries (`vxpg-guest` + `vxpg-host`) compile against real `protoc`-generated gRPC stubs (`initpb`, `hostedpb`, `vxpgpb`). Runs full post-fork **`forkAudit`** (`WhoIs` identity refresh with retries, stale backend termination, inactive replication slot drop, enabled logical subscription disable, `pg_is_in_recovery()` + `pg_postmaster_start_time()`, atomic write-and-rollback probe, `_vxpg_lineage` stamp) and host-verified telemetry via `Hosted/WhoIs` + `Hosted/Call`. |
| **Crash-Atomic `node:sqlite` WAL Intent Ledger (`src/store.ts`, `src/reconcile.ts`, `test/crash-wal.test.ts`)** | Persists all branch routes, Points, and `pending_ops` (covering `fork`, `promote`, and `rollback`) in **`PRAGMA journal_mode=WAL; synchronous=FULL;`**, cleans orphaned VirtaX **Machines, Disks, and Points**, executes `promote` cutover in **one ACID transaction**, and is proven under both CI multi-process OS **`SIGKILL`** tests AND live-cluster VirtaX `0.1.20` **`SIGKILL`** recovery (Exp F, `2/2` clean, `0` leaks). |
| **Pinned Warm Points, `test-migration` & Reversible `rollback`** | `vxpg init` pins a warm PG17 Point (`7.2×` faster boot). `vxpg test-migration` forks, applies SQL, diffs, and cleans up automatically. `vxpg rollback` captures a pre-rollback safety Point by default. |
| **Live Lineage Dashboard (`http://127.0.0.1:7543`)** | Self-contained web UI with SSE live events, SVG lineage DAG, one-click fork/hibernate/wake/promote (with confirmation)/rollback, SQL runner, and verified `WhoIs` + `forkAudit` timeline. |

### The CoW Memory-Fork Identity Fix & `forkAudit`

When a Virtax Point clones guest RAM copy-on-write, any in-guest daemon wakes up inside the forked VM still holding its *parent's* `mch_...` ID in memory. `vxpg-guest` solves this at the hypervisor boundary: on `HOOK_AFTER_START_FROM_POINT`, it queries `GET http://169.254.169.254/identity` (`vxpg-host` → `virtax.cluster.Hosted/WhoIs`) with short bounded retries to obtain the **true post-fork `mch_...` ID** before running `forkAudit` and stamping `_vxpg_lineage`.

---

## 🏗 Architecture

```mermaid
flowchart LR
  C["psql / App Pool<br/>(sslmode=require)"] -->|"TLS + SCRAM-SHA-256<br/>PG v3 :5432"| P["vxpg Multiplexed Proxy<br/>(txn-boundary pool + drain gate)"]
  UI["Web Lineage UI<br/>:7543"] <-->|"REST + SSE"| P
  P <-->|"ACID WAL"| DB["SQLite WAL Ledger<br/>(~/.vxpg/state.db)"]
  P -->|"tunnel(5432) &<br/>PrepareCapture RPC"| API["Virtax Control API<br/>:7400"]
  API --> W["virtax-worker"]
  W --> H["vxpg-host (protoc gRPC)<br/>169.254.169.254:80<br/>(WhoIs + Hosted/Call)"]
  W --> M1["main (PG17 microVM)<br/>+ vxpg-guest hooks"]
  W --> M2["dev (CoW fork)<br/>+ vxpg-guest hooks"]
  M1 -->|"POST /event · GET /identity"| H
  M2 -->|"POST /event · GET /identity"| H
```

---

## 🧪 Workload, Correctness & Resilience Proof (Proof v4 — 6 Live Experiments)

Measured with **`vxpg prove`** on **Virtax `0.1.20`** (build `d9ad17fef3331ffd`, rules `9`, runtime-recorded commit `85373a7`, live-queried pinned GHCR services `1a7ee77`) inside **L3 nested KVM** (`6 vCPU / 22 GiB` QEMU/KVM Ubuntu 24.04 guest on an `8 vCPU / 32 GiB` boxd machine).  
Raw unedited artifact emitted directly by `vxpg prove` at [`docs/proof-virtax-0.1.20.json`](docs/proof-virtax-0.1.20.json) — see [`docs/REPRODUCE.md`](docs/REPRODUCE.md) for exact commands, or verify offline:

```bash
npm run verify:evidence
```

| Experiment | Metric | Result | Notes |
|---|---|---:|---|
| **A. Live Under-Load Fork** (`212.7 MiB`, 450k accounts, **8 persistent pooled writers**, live logical publisher VM, 4 trials) | Correctness invariants | **76 / 76 PASS** | 19/19 per trial: `pg_postmaster_start_time()` continuity, distinct `WhoIs` ID, `forkAudit` zero errors, **`terminatedBackends >= 1`**, **`droppedReplicationSlots: 1`**, **`disabledSubscriptions: 1`** (post-fork publisher writes reach parent only), **uncommitted parent txn invisible + `FOR UPDATE NOWAIT` lock-free**, ledger `SUM = 450,000,000`, 1:1 `transfers`↔`transfer_audit`, witness markers, write isolation |
| **A. Live Under-Load Fork** | Writer transactions & stall | **906 committed · 0 failed** | deadlock-free `ORDER BY id FOR UPDATE` transfers across capture/fork; max writer commit **2,011 ms**, max per-writer gap **2,016 ms** (`1,526–2,016 ms`) on L3 host |
| **A. Live Under-Load Fork** | Fork ready vs `pg_dump -Fc` + `pg_restore -j 2` | **10,601 ms vs 30,056 ms** | median of per-trial ratios **3.43×**, ratio of medians **2.84×**, per-trial range **1.46×–6.77×** (every trial faster); includes two-phase `PrepareCapture` + `CHECKPOINT` hook + full `forkAudit` on L3 host |
| **B. Warm `shared_buffers`** (6 alternating pairs, 5,000-key lookup) | First query execution time | **1,932.76 ms vs 8,000.83 ms** | median of per-pair ratios **4.21×**, ratio of medians **4.14×** (warm-first & cold-first alternated, range `3.27×–5.22×`) |
| **B. Warm `shared_buffers`** | PostgreSQL shared block reads | **0 vs 6,240 reads** | warm fork served all `20,010` blocks from inherited RAM cache (`hit=20,010, read=0`) |
| **B. Warm `shared_buffers`** | Repeat query (honest note) | **37.15 ms vs 45.90 ms** | warm repeat `33.39–59.55 ms` vs cold `29.09–62.15 ms`; once both caches warm, repeat latency converges (~35–46 ms) — the `4.21×` gain is **first-query only** |
| **C. CoW RAM Density** (**12 running branches**, 384 MiB RAM each, **symmetric full-table scan**) | Idle (post-boot) worker RAM delta | **+304.73 MiB vs +1,691.19 MiB** | `25.39 MiB/branch` vs `140.93 MiB/branch` — **82.0% lower RAM** |
| **C. CoW RAM Density** (identical `SELECT count(*), sum(length(payload)) FROM d_rows;` on all 12/12 both sides) | Post-query worker RAM delta | **+1,342.11 MiB vs +2,348.49 MiB** | `111.84 MiB/branch` vs `195.71 MiB/branch` — **42.9% lower RAM** (12/12 verified on both groups) |
| **D. Two-Phase `PrepareCapture` A/B** (**150,000 dirty rows updated** right before capture, 3 alternating pairs) | `HOOK_BEFORE_CAPTURE` duration | **366 ms vs 3,505 ms** | Single-phase saturated the 3,500 ms hook budget on every trial (`3,504–3,525 ms`); two-phase cut median inside-hook time **9.58× / 89.6%** (`77 ms`, `366 ms`; pair 3 hit 3,535 ms under L3 I/O saturation) |
| **E. Multiplexed TLS Proxy Continuity + `CancelRequest`** (**4 persistent `psql "sslmode=require"` sessions**) | Hibernate→Wake, Promote & Ctrl+C cancel | **4 / 4 survived · 0 drops · 96 ms cancel** | All 4 open TLS + SCRAM-SHA-256 sessions survived **Hibernate (`5,680 ms`, `hibernated`) → Wake (`6,063 ms`)** AND **Promote (`13,917 ms`, `mch_8ef4… → mch_362a…`, `163 ms` query on new primary)** with **0 drops**; real `libpq` `SIGINT` → 16-byte **`CancelRequest (80877102)`** cancelled `pg_sleep(30)` in **`96 ms`** |
| **F. Live-Cluster OS `SIGKILL` Recovery** (real `kill -9` on live VirtaX `0.1.20`, 2 crash points) | SQLite WAL integrity & cluster cleanup | **2 / 2 clean · 0 leaks** | Hard-killed real `forkBranch` worker after `disk.copy` (`creating-machine`, reconciled in **`47 ms`**) and after `machine.create` (`waiting-ready`, reconciled in **`321 ms`**): `PRAGMA integrity_check = ok`, `journal_mode = wal`, real orphaned VirtaX machine, disk, and point verified deleted on live cluster |

---

## ⚡ Benchmarks

Measured with `vxpg bench --runs 3` (`n=3` on every metric) on **Virtax `0.1.20`** (build `d9ad17fef3331ffd`, rules `9`, runtime-recorded commit `4a82a70`, pinned GHCR tag `1a7ee77`), `docker.io/library/postgres:17-alpine` (1 vCPU, 512 MiB RAM).  
Raw unedited output committed at [`docs/bench-results-virtax-0.1.20-l3.json`](docs/bench-results-virtax-0.1.20-l3.json).

> **Environment & methodology note:** Recorded on a single-node cluster running inside **3rd-level nested KVM (L3)** (`6 vCPU / 22 GiB` nested Ubuntu 24.04 QEMU/KVM VM on an `8 vCPU / 32 GiB` boxd machine) — bare-metal hosts will be substantially faster. `client.image.oci(...)` is prefetched before timing, so cold boot measures a **cached OCI image boot** (`initdb` + WAL startup, excluding registry pull). Note that the `1,661 ms` micro-benchmark fork below measures an **idle template branch**; under-load fork latencies on a `212.7 MiB` database with 8 writers are reported separately in Experiment A above.

| Operation | Median | Min | Max | Notes |
|---|---:|---:|---:|---|
| Cold OCI Postgres boot → ready | **12,027 ms** | 11,552 ms | 12,685 ms | cached OCI image + `initdb` + WAL startup |
| Warm pinned template → ready | **1,664 ms** | 1,620 ms | 1,998 ms | **7.2× faster** — CoW disk copy + memory resume |
| Live Point capture (`CHECKPOINT` hook) | **1,001 ms** | 605 ms | 1,131 ms | includes `HOOK_BEFORE_CAPTURE` |
| Idle template branch fork → ready | **1,661 ms** | 1,431 ms | 1,831 ms | idle CoW fork + `HOOK_AFTER_START_FROM_POINT` + `forkAudit` |
| Hibernate (`CHECKPOINT` hook) | **1,500 ms** | 1,080 ms | 2,664 ms | includes `HOOK_BEFORE_CAPTURE` |
| Wake (API → running) | **1,338 ms** | 1,196 ms | 1,518 ms | includes `HOOK_AFTER_WAKE` |
| Wake-on-Connect (`psql SELECT 1`) | **1,633 ms** | 1,596 ms | 1,798 ms | hibernated → TLS+SCRAM multiplexed proxy → query result |

<details>
<summary><b>Verified live Proof v4 output (<code>doctor</code>, <code>forkAudit</code>, <code>PrepareCapture</code>, TLS + <code>CancelRequest</code>, live <code>SIGKILL</code>)</b></summary>

From the live Virtax `0.1.20` Proof v4 run (`85373a7` / `1a7ee77` GHCR services):

```text
[OK]   virtax-api      Connected (build d9ad17fef3331ffd, rules 9)
[OK]   workers         1/1 worker(s) alive
[OK]   host-service    vxpg-host registered at 169.254.169.254 (ghcr.io/gifarz/vxpg/host:1a7ee777378be69cc16e6fef32627218f67b5366)
[OK]   guest-service   vxpg-guest registered (ghcr.io/gifarz/vxpg/guest:1a7ee777378be69cc16e6fef32627218f67b5366) hooks=[before-capture, after-start-from-point, after-wake]
[OK]   template        Template pnt_77c70ddf3f98891fb7a8 ready=true pinned=true (docker.io/library/postgres:17-alpine)
[OK]   psql-client     psql (PostgreSQL) 17.12 (Ubuntu 17.12-1.pgdg24.04+1)

[prove] Experiment D · Two-phase PrepareCapture A/B (150,000 dirty rows)
  pair 1 (single-first):    single hook=3525.1ms vs two-phase hook=365.7ms  (prep=4277ms)  =>  9.64x lower hook time
  pair 2 (two-phase-first): single hook=3504.9ms vs two-phase hook=77.2ms   (prep=15534ms) => 45.40x lower hook time
  pair 3 (single-first):    single hook=3503.8ms vs two-phase hook=3534.7ms (prep=18600ms) =>  0.99x (L3 I/O spike)

[prove] Experiment F · Live-cluster OS SIGKILL SQLite WAL recovery
  sigkill-after-disk-copy    @ creating-machine: WAL=ok/wal, disk=dsk_50fa… removed=true, point=pnt_9901… removed=true, reconcile=47ms, clean=true
  sigkill-after-machine-create @ waiting-ready:  WAL=ok/wal, machine=mch_aad0… removed=true, disk=dsk_7b55… removed=true, point=pnt_e9e1… removed=true, reconcile=321ms, clean=true

[prove] Experiment E · 4 persistent sslmode=require psql sessions + PG CancelRequest (80877102)
  hibernate=5680ms (hibernated) -> wakeQuery=6063ms -> promote=13917ms (mch_8ef4… -> mch_362a…) -> promoteQuery=163ms | cancelRequest=true (96ms) | dropped=0 survived=true
```

</details>

---

## 🚀 Quickstart

### Prerequisites
- A running **Virtax `0.1.17+`** cluster (single-node or multi-node)
- **Node.js 22+** (uses built-in `node:sqlite`; `psql` optional for connecting via the wire proxy)
- `VIRTAX_API` and `VIRTAX_API_KEY` set in your environment
- *(Optional)* **Go 1.24+**, **`protoc`**, & **Docker** if modifying `.proto` schemas or building custom service images

### 1. Register the Native Virtax Services

Pre-built static `FROM scratch` **`linux/amd64`** images (compiled from official `protoc`-generated Go stubs and pinned with `go.sum`) are published automatically by [CI](.github/workflows/ci-publish.yml) to GitHub Container Registry under immutable commit tags and `:latest`:

- `ghcr.io/gifarz/vxpg/host:1a7ee777378be69cc16e6fef32627218f67b5366` (`sha256:f6698e167377c8baa69e503a769c9a279d6ae65b1d8bdce022a93b71a84be4ba`)
- `ghcr.io/gifarz/vxpg/guest:1a7ee777378be69cc16e6fef32627218f67b5366` (`sha256:d0e8bc068c504c7f3bdaefea6cb93411483e98109c3cf11c3384fa1353d8d192`)

Copy [`cluster/services.snippet.toml`](cluster/services.snippet.toml) into your `cluster.toml`, then apply and verify:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

### 2. Install & Verify

```bash
npm ci
npm run build
npm test
```

### 3. Run Pre-Flight Check & Full 7-Stage Live Demo

```bash
export VIRTAX_API=127.0.0.1
export VIRTAX_API_KEY="<your-api-key>"

node dist/cli.js doctor   # checks API, workers, host/guest services, template, psql
node dist/cli.js demo     # runs the full 7-stage showcase end-to-end (~35s)
```

<details>
<summary><b>Interactive step-by-step flow (TLS multiplexed proxy + <code>psql</code> + Live UI)</b></summary>

```bash
# 1. Initialize and pin warm PG17 template
node dist/cli.js init --memory 512 --cpus 1

# 2. Create main branch from pinned template
node dist/cli.js create main --idle 120

# 3. Start multiplexed TLS + SCRAM-SHA-256 proxy (:5432) + Live Lineage UI (:7543)
node dist/cli.js proxy --port 5432 --ui-port 7543 &

# 4. Connect with standard psql over TLS (sslmode=require) and write data
psql "postgres://postgres:vxpg@127.0.0.1:5432/main?sslmode=require" \
  -c "CREATE TABLE users (id serial primary key, name text);" \
  -c "INSERT INTO users (name) VALUES ('alice'), ('bob'), ('carol');"

# 5. Instant copy-on-write fork (two-phase PrepareCapture + after-start-from-point forkAudit)
node dist/cli.js branch main dev

# 6. Destructive change on dev, diff, and reversible rollback (captures safety Point first)
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev?sslmode=require" -c "DROP TABLE users;"
node dist/cli.js diff main dev
node dist/cli.js rollback dev
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev?sslmode=require" -c "SELECT count(*) FROM users;"

# 7. Scale to zero + transparent Wake-on-Connect (even existing open TLS psql sessions survive!)
node dist/cli.js hibernate main
psql "postgres://postgres:vxpg@127.0.0.1:5432/main?sslmode=require" -c "SELECT count(*) FROM users;"

# 8. Inspect native guest hooks, host WhoIs audit log, and lineage tree
node dist/cli.js status main
node dist/cli.js host-events main
node dist/cli.js host-probe main
node dist/cli.js tree
```

</details>

---

## 💻 CLI Reference

| Command | Description |
|---|---|
| `vxpg doctor [--json]` | Verify API connectivity, worker health, registered services, template & `psql` |
| `vxpg reconcile [--apply] [--json]` | Detect & clean orphan `vxpg` VMs/Points, stale state records, and interrupted SQLite WAL pending ops |
| `vxpg demo [--keep]` | Run the full 7-stage narrated showcase end-to-end |
| `vxpg init [--memory 512] [--cpus 1] [--force]` | Build & pin the warm PostgreSQL 17 template Point |
| `vxpg create <name> [--idle 120]` | Start a branch from the pinned template |
| `vxpg branch <parent> <child> [--idle 120]` | Two-phase `PrepareCapture` + parent Point capture + instant CoW fork |
| `vxpg capture <name> [--note "..."]` | Capture a named two-phase checkpoint-coordinated Point |
| `vxpg list` / `vxpg tree` | Show branch phase & parent/child lineage DAG |
| `vxpg status <name>` | Query `/vxpg.Guest/Status` directly via Virtax Control API |
| `vxpg sql <name> "<SQL>" [--db postgres]` | Run SQL via `/vxpg.Guest/Query` |
| `vxpg diff <branchA> <branchB>` | Compare table row counts, byte sizes, and WAL LSN |
| `vxpg rollback <name> [pointId] [--no-safety-point]` | Replace branch from target Point (captures pre-rollback safety Point by default) |
| `vxpg promote <source> [target] [--no-safety-point] [--destroy-old]` | Zero-DSN, zero-disconnect promotion on `:5432` (preflight check + safety Point + ACID SQLite swap + hibernated archive) |
| `vxpg test-migration <parent> <sql-file-or-sql> [--verify "<SQL>"] [--keep]` | Ephemeral CoW fork → run migration → optional verify query → `vxpg diff` → cleanup |
| `vxpg hibernate <name>` / `vxpg wake <name>` | Manual suspend / resume |
| `vxpg host-events [name]` | View `WhoIs`-verified hook events (incl. `forkAudit`) from `vxpg-host` |
| `vxpg host-probe <name>` | Exercise `virtax.cluster.Hosted/Call` (`vxpg-host` → `vxpg-guest`) |
| `vxpg proxy [--port 5432] [--ui-port 7543] [--no-tls] [--passthrough]` | PgBouncer-style multiplexed TLS + SCRAM-SHA-256 proxy + Live Web Lineage UI |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible micro-benchmarks |
| `vxpg prove [--rows 450000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12] [--memory 1024] [--shared-buffers 320MB] [--worker-mem-cmd "..."]` | Run Proof v4 suite: Exp A (concurrent writers + logical sub + uncommitted txn), Exp B (warm buffers), Exp C (symmetric CoW density), Exp D (`PrepareCapture` A/B), Exp E (TLS continuity + `CancelRequest`), Exp F (live OS `SIGKILL` recovery) — see [`docs/REPRODUCE.md`](docs/REPRODUCE.md) |
| `npm run verify:evidence` | Offline verifier checking all 6 Proof v4 experiments, bench medians & byte-for-byte mirrors |
| `vxpg destroy <name>` | Cleanly remove branch machine, disks, and points |

---

## 📁 Repository Structure

```text
.github/workflows/ci-publish.yml   CI (npm test, go vet, go test, verify:evidence) + GHCR publish
cluster/services.snippet.toml      cluster.toml snippet pinned to verified GHCR SHA tags + digests
proto/                             Protobuf definitions (virtax_init.proto, virtax_hosted.proto, vxpg_guest.proto)
scripts/gen-proto.sh               Reproducible protoc Go gRPC stub generator
scripts/verify-evidence.mjs        Offline evidence verifier (recomputes all Exp A–E & bench stats + mirror diff)
docs/                              Raw Proof v4 & benchmark artifacts (Virtax 0.1.20, L3 nested KVM) + REPRODUCE.md
services/
  guest/                           Static Go Virtax Guest Service (protoc stubs, PrepareCapture, forkAudit, Status/Query/Metrics)
  host/                            Static Go Virtax Host Service (protoc stubs, WhoIs, Hosted/Call, /events, /metrics)
src/
  pg-wire.ts                       Pure-TS PostgreSQL v3 SSL / GSSENC / Startup / SASL / framed message codec
  pg-scram.ts                      Pure-Node RFC 7677 SCRAM-SHA-256 server & client authentication
  tls-cert.ts                      Pure-Node DER/ASN.1 self-signed X.509v3 localhost TLS certificate generator
  pg-backend.ts                    Reusable authenticated PostgreSQL v3 Virtax tunnel client (incl. DISCARD ALL)
  proxy.ts                         PgBouncer-style transaction-boundary TLS multiplexer + drain gate + idle reaper + SSE API
  store.ts                         Crash-atomic node:sqlite WAL ledger (PRAGMA journal_mode=WAL; synchronous=FULL;)
  virtax.ts                        Template, two-phase capture, fork, rollback, ACID promote, hibernate/wake orchestrator
  guest-rpc.ts                     Client helpers for client.machine.service("/vxpg.Guest/*")
  reconcile.ts                     Crash-safe orphan VM/Point & SQLite WAL pending-op reconciler
  diff.ts / bench.ts / prove.ts    Diff engine, micro-benchmarks, and 6-experiment Proof v4 harness
  doctor.ts / demo.ts / ui.ts      Pre-flight doctor, 7-stage live demo, Live Lineage DAG UI
  cli.ts                           vxpg CLI entrypoint
test/                              Unit, multiplexed TLS proxy, fake Virtax control plane, and multi-process OS SIGKILL WAL tests
```

---

## 🛡 Consistency Model, Security Boundaries & Limitations

- **Two-phase checkpointing & the 5s hook window:** On heavy dirty buffers, running a full `CHECKPOINT` inside Virtax's 5s `HOOK_BEFORE_CAPTURE` timeout hits our 3.5s internal hook budget (measured in Experiment D: `3,504–3,525 ms` single-phase on 150k dirty rows). By default, `captureBranchPoint()` invokes `/vxpg.Guest/PrepareCapture` over `client.machine.service` *outside* the 5s cap to pre-flush bulk dirty pages first, cutting median `HOOK_BEFORE_CAPTURE` time to `366 ms` (`9.58×` lower; under sustained L3 I/O saturation in pair 3, pre-flush reached 18.6s and delta flush still ran safely inside the 3.5s hook cap). If `PrepareCapture` is unavailable, `HOOK_BEFORE_CAPTURE` still runs as a fallback.
- **Transaction-boundary multiplexing semantics:** In default `multiplex` mode, client TLS/TCP sessions are parked at `ReadyForQuery('I')`, pinned for the full duration of any `BEGIN ... COMMIT` transaction or `COPY IN` stream, and sanitized with `DISCARD ALL` when a pooled backend is handed to a different client. Session-scoped objects created outside a transaction (e.g., `CREATE TEMP TABLE`, `LISTEN/NOTIFY`, session-level advisory locks) are not preserved across a hibernate/wake or promote boundary (same model as PgBouncer transaction pooling; pass `--passthrough` if session-level pinning is needed).
- **Rollback semantics:** `vxpg rollback` replaces the branch's machine with a fresh copy booted from the target Point, discarding writes made on that branch *after* the target Point. By default, `rollbackBranch()` captures a pre-rollback **safety Point** before tearing down the old VM (`--no-safety-point` disables this) so an unintended rollback can itself be undone.
- **Host telemetry ring & image architecture:** `vxpg-host` keeps the last 500 `/events` entries and Prometheus `/metrics` counters in memory (cleared if the host service restarts — live telemetry, not durable audit storage). Published GHCR service images are built for **`linux/amd64`**; arm64 clusters should rebuild from `services/guest` and `services/host`.
- **Prototype security boundaries:** Built for single-tenant developer/hackathon evaluation — branches default to password `vxpg`, the proxy terminates TLS on `127.0.0.1:5432` using an auto-generated self-signed X.509v3 certificate (valid for `sslmode=require`; supply a CA-signed cert for `verify-full`), the local dashboard (`127.0.0.1:7543`, including `/api/sql`) is unauthenticated (API responses strip branch passwords and escape rendered HTML), and `vxpg-host` (`169.254.169.254`) authenticates `POST /event` callers via `Hosted/WhoIs` while allowing cluster-local VMs to read `/events` and `/probe`. Production deployments should inject per-branch passwords via Virtax Secret Stores (`client.secret`), authenticate dashboard APIs, and restrict machine network egress.

---

## Built During the Hackathon

**100% of this repository was designed and built during the Virtax Holiday Hackathon (21 Dec 2026 – 2 Jan 2027)**, including:
- `proto/` definitions + official `protoc`-generated Go gRPC stubs (`initpb`, `hostedpb`, `vxpgpb`) for both `vxpg-guest` and `vxpg-host`
- `vxpg-guest` static Go Virtax Guest Service (`PrepareCapture`, `CHECKPOINT` + full `forkAudit` hooks, `WhoIs` identity refresh, `Status`/`Query`/`Metrics`) and `vxpg-host` (`Hosted/WhoIs`, `Hosted/Call`, Prometheus metrics)
- PgBouncer-style multiplexed TLS + SCRAM-SHA-256 PostgreSQL v3 proxy (`src/proxy.ts`, `src/pg-backend.ts`, `src/pg-scram.ts`, `src/tls-cert.ts`) keeping open TLS sessions alive across Hibernate/Wake and Promote
- Crash-atomic `node:sqlite` WAL intent ledger (`src/store.ts`), `vxpg reconcile`, and multi-process OS `SIGKILL` crash-injection test suite (`test/crash-wal.test.ts`)
- 6-experiment live Proof v4 harness (`src/prove.ts`), micro-benchmarks (`src/bench.ts`), strict offline verifier (`scripts/verify-evidence.mjs`), Live Lineage UI, docs/tutorial site (`vxpg.pages.dev`), and CI + GHCR publishing

Third-party dependencies (`virtax`, `vitest`, `typescript`, `tsx`, `google.golang.org/grpc`, `google.golang.org/protobuf`, `github.com/jackc/pgx/v5`, `postgres:17-alpine`) are used under their respective open-source licenses.

## License

[MIT](LICENSE)

<div align="center">

# `vxpg`

**The safest, most Virtax-native way to branch PostgreSQL 17: every fork is audited inside the guest, verified by the host (`WhoIs`), reversible, and promotable without changing a DSN.**

Copy-on-write database forks · Checkpoint-coordinated Points · Reversible rollbacks · Wake-on-Connect `psql` proxy · Native Go Guest & Host services

[![CI & GHCR Publish](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Demo Video (2:54)](https://img.shields.io/badge/Demo_Video-2%3A54_MP4-10b981)](https://vxpg.pages.dev/vxpg-demo.mp4)
[![Website & Docs](https://img.shields.io/badge/Docs-vxpg.pages.dev-10b981)](https://vxpg.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Virtax 0.1.20](https://img.shields.io/badge/Virtax-0.1.20-10b981)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17--alpine-336791)
![Node 22+](https://img.shields.io/badge/Node-22%2B-339933)
![Go 1.24](https://img.shields.io/badge/Go-1.24-00ADD8)

[**Watch 2:54 Live Demo Video**](https://vxpg.pages.dev/vxpg-demo.mp4) ·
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
    <td align="center" width="25%"><b>76 / 76</b><br/><sub>under-load invariants passed<br/>(all 3 <code>forkAudit</code> hazards + uncommitted txn)</sub></td>
    <td align="center" width="25%"><b>2.83× / 2.79×</b><br/><sub>faster warm first query<br/>(0 vs 6,255 shared disk reads)</sub></td>
    <td align="center" width="25%"><b>86.3% / 47.4%</b><br/><sub>lower worker RAM (12 branches)<br/>(idle / post-identical-scan)</sub></td>
    <td align="center" width="25%"><b>31 / 31</b><br/><sub>unit tests passing in CI<br/>(20 TS · 11 Go) + <code>verify:evidence</code></sub></td>
  </tr>
</table>

> **Demo video (2:54, 1080p narrated):** [Watch `vxpg-demo.mp4` on `vxpg.pages.dev`](https://vxpg.pages.dev/vxpg-demo.mp4) — live Virtax `0.1.20` walkthrough (`doctor` → CoW fork + `WhoIs` + `forkAudit` → `DROP TABLE`/`diff`/safety-Point `rollback` → `test-migration` + zero-DSN `promote` → `hibernate`/`psql` Wake-on-Connect + Live Lineage Dashboard → `prove` & `verify:evidence`).  
> Built for the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027).

### ⚡ Verify in 60 Seconds (No Cluster Required)

```bash
npm ci && npm test && npm run verify:evidence
```

Expected output:
```text
Test Files  5 passed (5) | Tests  20 passed (20)
[OK]   docs/bench-results-virtax-0.1.20-l3.json (7 metrics, n>=3, commit=6355a6c, ...)
[OK]   docs/proof-virtax-0.1.20.json (76/76 invariants, 3.03x median / 2.6x ratio-of-medians vs pg_dump/restore, 2.83x median / 2.79x ratio warm first query, repeat 64.61ms warm vs 31.35ms cold, 86.3% idle / 47.4% post-query RAM saved, ...)
[OK]   mirror site/bench-results.json === docs/bench-results-virtax-0.1.20-l3.json (byte-for-byte)
[OK]   mirror site/proof-results.json === docs/proof-virtax-0.1.20.json (byte-for-byte)
Evidence verification PASSED.
```

---

## ✨ Why `vxpg` Stands Out

Instead of treating Virtax like a plain VM wrapper, `vxpg` wires PostgreSQL directly into Virtax's lowest-level primitives:

| Virtax Primitive | How `vxpg` Uses It |
|---|---|
| **Guest Service (`vxpg-guest`)** | Runs inside every Postgres microVM (`[[cluster.guest_services]]`). Executes `CHECKPOINT` on `before-capture`; runs a full post-fork **`forkAudit`** on `after-start-from-point` (`WhoIs` identity refresh with retries, stale backend termination, inactive replication slot drop, enabled subscription disable, `pg_is_in_recovery()` + `pg_postmaster_start_time()` check, atomic write-and-rollback probe, and `_vxpg_lineage` stamp); logs readiness on `after-wake`. |
| **Custom Guest gRPC RPCs** | Exposes `/vxpg.Guest/Status`, `/vxpg.Guest/Query`, and `/vxpg.Guest/Metrics` over Virtax's Unix socket via `client.machine.service` — zero extra open ports inside the VM. |
| **Host Service (`vxpg-host`)** | Runs on every worker at `169.254.169.254` (`[[cluster.host_services]]`). Authenticates lifecycle events with unspoofable `virtax.cluster.Hosted/WhoIs`, exposes Prometheus `/metrics`, and probes guest services directly via `virtax.cluster.Hosted/Call` (`GET /probe?machine=<id>`). |
| **Pinned Warm Points** | `vxpg init` initializes PostgreSQL 17 once, captures a Point, and pins it (`client.point.pin`) so new branches boot **7.6× faster** than cold OCI boot. |
| **Hibernate / Wake + Tunnel** | Pure-TS PostgreSQL v3 wire proxy routes `psql .../branch` over `client.machine.tunnel(id, 5432)`, handles `GSSENCRequest` & `SSLRequest`, coalesces concurrent wakes (single-flight), and auto-hibernates idle branches. |
| **Wire-Level `promote` & `test-migration`** | Because `vxpg` owns a single-port `:5432/branch` proxy, `vxpg promote <branch>` switches `main` with zero DSN change (preflight check + safety Point + archived fallback) and `vxpg test-migration` forks, runs SQL, diffs, and cleans up in one command. |
| **Live Lineage Dashboard** | Self-contained web UI (`http://127.0.0.1:7543`) with SSE live events, SVG lineage DAG, one-click fork/hibernate/wake/promote (with confirmation)/rollback, SQL runner, and verified `WhoIs` + `forkAudit` timeline. |

### The CoW Memory-Fork Identity Fix & `forkAudit`

When a Virtax Point clones guest RAM copy-on-write, any in-guest daemon wakes up inside the forked VM still holding its *parent's* `mch_...` ID in memory. `vxpg-guest` solves this at the hypervisor boundary: on `HOOK_AFTER_START_FROM_POINT`, it queries `GET http://169.254.169.254/identity` (`vxpg-host` → `virtax.cluster.Hosted/WhoIs`) with short bounded retries to obtain the **true post-fork `mch_...` ID** before stamping `_vxpg_lineage` (and surfaces any `WhoIs` lookup failure in the hook event if unreachable).

---

## 🏗 Architecture

```mermaid
flowchart LR
  C["psql / App Client"] -->|"PG v3 wire<br/>:5432"| P["vxpg Proxy<br/>(single-flight wake + reaper)"]
  UI["Web Lineage UI<br/>:7543"] <-->|"REST + SSE"| P
  P -->|"tunnel(5432) &<br/>machine.service"| API["Virtax Control API<br/>:7400"]
  API --> W["virtax-worker"]
  W --> H["vxpg-host<br/>169.254.169.254:80<br/>(WhoIs + Hosted/Call)"]
  W --> M1["main (PG17 microVM)<br/>+ vxpg-guest hooks"]
  W --> M2["dev (CoW fork)<br/>+ vxpg-guest hooks"]
  M1 -->|"POST /event · GET /identity"| H
  M2 -->|"POST /event · GET /identity"| H
```

---

## 🧪 Workload, Correctness & Density Proof

Measured with **`vxpg prove`** on **Virtax `0.1.20`** (build `d9ad17fef3331ffd`, rules `9`, runtime-recorded commit `2b564c7`, live-queried pinned GHCR services `7e4e53d`) inside **L3 nested KVM** (`6 vCPU / 22 GiB` QEMU/KVM Ubuntu 24.04 guest on an `8 vCPU / 32 GiB` boxd machine).  
Raw unedited artifact emitted directly by `vxpg prove` at [`docs/proof-virtax-0.1.20.json`](docs/proof-virtax-0.1.20.json) — see [`docs/REPRODUCE.md`](docs/REPRODUCE.md) for exact commands, or verify offline:

```bash
npm run verify:evidence
```

| Experiment | Metric | Result | Notes |
|---|---|---:|---|
| **A. Live Under-Load Fork** (`212.9 MiB`, 450k accounts, **8 persistent pooled writers**, live logical publisher VM, 4 trials) | Correctness invariants | **76 / 76 PASS** | 19/19 per trial: `pg_postmaster_start_time()` continuity, distinct `WhoIs` ID, `forkAudit` zero errors, **`terminatedBackends: 1`** (in-guest session killed), **`droppedReplicationSlots: 1`** (`vxpg_probe` dropped in fork, kept on parent), **`disabledSubscriptions: 1`** (live `vxpg_sub` disabled, zero apply workers, post-fork publisher writes reach parent only), **uncommitted parent txn invisible + `FOR UPDATE NOWAIT` lock-free**, double-entry ledger `SUM = 450,000,000`, 1:1 `transfers`↔`transfer_audit`, pre/post witness markers, write isolation |
| **A. Live Under-Load Fork** | Writer transactions & stall | **3,164 committed · 0 failed** | deadlock-free `ORDER BY id FOR UPDATE` transfers across capture/fork; max writer commit **1,655 ms**, max per-writer gap **1,660 ms** (`1,031–1,660 ms`) on L3 host |
| **A. Live Under-Load Fork** | Fork ready vs `pg_dump -Fc` + `pg_restore -j 2` | **12,142 ms vs 31,569 ms** | median of per-trial ratios **3.03×**, ratio of medians **2.60×**, per-trial range **1.53×–3.42×** (every trial faster); includes `CHECKPOINT` hook + full `forkAudit` on L3 host |
| **B. Warm `shared_buffers`** (6 alternating pairs, 5,000-key lookup) | First query execution time | **2,530.52 ms vs 7,053.34 ms** | median of per-pair ratios **2.83×**, ratio of medians **2.79×** (warm-first & cold-first alternated, range `2.23×–3.22×`) |
| **B. Warm `shared_buffers`** | PostgreSQL shared block reads | **0 vs 6,255 reads** | warm fork served all `20,044` blocks from inherited RAM cache (`hit=20,044, read=0`) |
| **B. Warm `shared_buffers`** | Repeat query (honest note) | **64.61 ms vs 31.35 ms** | warm repeat `44.14–90.74 ms` vs cold `29.90–61.69 ms`; cold wins repeats once cached (~2.1× faster), so the `2.83×`/`2.79×` gain is **first-query only** |
| **C. CoW RAM Density** (**12 running branches**, 384 MiB RAM each, **symmetric full-table scan**) | Idle (post-boot) worker RAM delta | **+265.03 MiB vs +1,934.96 MiB** | `22.09 MiB/branch` vs `161.25 MiB/branch` — **86.3% lower RAM** |
| **C. CoW RAM Density** (identical `SELECT count(*), sum(length(payload)) FROM d_rows;` on all 12/12 both sides) | Post-query worker RAM delta | **+1,344.76 MiB vs +2,554.48 MiB** | `112.06 MiB/branch` vs `212.87 MiB/branch` — **47.4% lower RAM** (12/12 verified on both groups) |

---

## ⚡ Benchmarks

Measured with `vxpg bench --runs 3` (`n=3` on every metric) on **Virtax `0.1.20`** (build `d9ad17fef3331ffd`, rules `9`, runtime-recorded commit `6355a6c`, pinned GHCR tag `7e4e53d`), `docker.io/library/postgres:17-alpine` (1 vCPU, 512 MiB RAM).  
Raw unedited output committed at [`docs/bench-results-virtax-0.1.20-l3.json`](docs/bench-results-virtax-0.1.20-l3.json).

> **Environment & methodology note:** Recorded on a single-node cluster running inside **3rd-level nested KVM (L3)** (`6 vCPU / 22 GiB` nested Ubuntu 24.04 QEMU/KVM VM on an `8 vCPU / 32 GiB` boxd machine) — bare-metal hosts will be substantially faster. `client.image.oci(...)` is prefetched before timing, so cold boot measures a **cached OCI image boot** (`initdb` + WAL startup, excluding registry pull). Note that the `1,333 ms` micro-benchmark fork below measures an **idle template branch**; under-load fork latencies on a `212.9 MiB` database with 8 writers are reported separately in Experiment A above.

| Operation | Median | Min | Max | Notes |
|---|---:|---:|---:|---|
| Cold OCI Postgres boot → ready | **11,200 ms** | 11,080 ms | 12,383 ms | cached OCI image + `initdb` + WAL startup |
| Warm pinned template → ready | **1,479 ms** | 1,459 ms | 2,211 ms | **7.6× faster** — CoW disk copy + memory resume |
| Live Point capture (`CHECKPOINT` hook) | **1,057 ms** | 740 ms | 1,323 ms | includes `HOOK_BEFORE_CAPTURE` |
| Idle template branch fork → ready | **1,333 ms** | 1,324 ms | 1,334 ms | idle CoW fork + `HOOK_AFTER_START_FROM_POINT` + `forkAudit` |
| Hibernate (`CHECKPOINT` hook) | **1,347 ms** | 1,088 ms | 1,538 ms | includes `HOOK_BEFORE_CAPTURE` |
| Wake (API → running) | **1,186 ms** | 1,100 ms | 1,235 ms | includes `HOOK_AFTER_WAKE` |
| Wake-on-Connect (`psql SELECT 1`) | **1,215 ms** | 1,188 ms | 1,260 ms | hibernated → TCP proxy → query result |

<details>
<summary><b>Verified live <code>vxpg-host</code> <code>WhoIs</code>, <code>forkAudit</code>, <code>test-migration</code> &amp; <code>promote</code> output</b></summary>

From the live Virtax `0.1.20` capture (`7e4e53d` services, featured in the 2:54 demo video; this single-DB walkthrough has no logical subscription, whereas the 76/76 Proof v2 run above proves `disabledSubscriptions: 1` on every trial):

```text
[OK]   virtax-api      Connected (build d9ad17fef3331ffd, rules 9)
[OK]   workers         1/1 worker(s) alive
[OK]   host-service    vxpg-host registered at 169.254.169.254 (ghcr.io/gifarz/vxpg/host:7e4e53d4f781ccc6097d3ccf4c2b29280ebfc6a4)
[OK]   guest-service   vxpg-guest registered (ghcr.io/gifarz/vxpg/guest:7e4e53d4f781ccc6097d3ccf4c2b29280ebfc6a4) hooks=[before-capture, after-start-from-point, after-wake]
[OK]   template        Template pnt_77c70ddf3f98891fb7a8 ready=true pinned=true (docker.io/library/postgres:17-alpine)
[OK]   psql-client     psql (PostgreSQL) 17.12 (Ubuntu 17.12-1.pgdg24.04+1)

Created branch "main" (mch_daf7ad3873fbc4699832) in 1697 ms | LSN 0/153ACB8
Forked "dev" (mch_b1822d794ef8814c6c44) from "main" via pnt_ae3489f43cc8b8198cc8 | capture 967 ms, fork 1968 ms | LSN 0/1567308
  lastForkAudit: { whoIsVerified: true, terminatedBackends: 1, droppedReplicationSlots: 1, disabledSubscriptions: 0, inRecovery: false, writeProbeOk: true, lsn: "0/1564F88" }
  _vxpg_lineage: #5 mch_b1822d794ef8814c6c44 (forked-from-point) · #3 mch_daf7ad3873fbc4699832 (forked-from-point) · #1 mch_6b09c5683c86faac4e84 (template-initialized)

DROP TABLE orders; -> diff: public.orders (main=3, dev=-, only-a)
Rolled back "dev" to point pnt_ae3489f43cc8b8198cc8 in 1559 ms (old mch_b1822d794ef8814c6c44 -> new mch_80704875a55c466e3827) | safety point pnt_6de452fe4402b46fe8f8
restored_orders = 3

[PASS] migration on ephemeral branch "mig-ekt23" (forked from "main" in 608ms capture + 1378ms fork, sql 44ms, kept=false)
Promoted "release" -> "main" (mch_89ae74aff4cb87de4ea1) in 1808 ms | safety point pnt_23e4e12e94cd52ba76b7, archived old main as "main-prev-l08k"
Hibernated "main" in 741 ms -> psql Wake-on-Connect in 1344 ms (woken_orders = 4)

[WhoIs] #107 vxpg-main    (mch_daf7ad3873fbc4699832) · before-capture          · 193.6ms · LSN 0/1564F88
[WhoIs] #108 vxpg-dev     (mch_b1822d794ef8814c6c44) · after-start-from-point  · 779.2ms · WhoIs=mch_b1822d79..., terminated=1, slotsDropped=1
[WhoIs] #110 vxpg-dev-rb  (mch_80704875a55c466e3827) · after-start-from-point  · 532.4ms · WhoIs=mch_80704875..., terminated=1, slotsDropped=1
[WhoIs] #114 vxpg-release (mch_89ae74aff4cb87de4ea1) · after-start-from-point  · 556.6ms · WhoIs=mch_89ae74af..., slotsDropped=1
[WhoIs] #118 vxpg-release (mch_89ae74aff4cb87de4ea1) · after-wake              · 389.5ms · LSN 0/15701F0
```

</details>

---

## 🚀 Quickstart

### Prerequisites
- A running **Virtax `0.1.17+`** cluster (single-node or multi-node)
- **Node.js 22+** (`psql` optional for connecting via the wire proxy)
- `VIRTAX_API` and `VIRTAX_API_KEY` set in your environment
- *(Optional)* **Go 1.24+** & **Docker** if building custom service images instead of using GHCR

### 1. Register the Native Virtax Services

Pre-built static `FROM scratch` **`linux/amd64`** images (pinned with `go.sum`) are published automatically by [CI](.github/workflows/ci-publish.yml) to GitHub Container Registry under immutable commit tags and `:latest`:

- `ghcr.io/gifarz/vxpg/host:7e4e53d4f781ccc6097d3ccf4c2b29280ebfc6a4`
- `ghcr.io/gifarz/vxpg/guest:7e4e53d4f781ccc6097d3ccf4c2b29280ebfc6a4`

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
<summary><b>Interactive step-by-step flow (proxy + <code>psql</code> + Live UI)</b></summary>

```bash
# 1. Initialize and pin warm PG17 template
node dist/cli.js init --memory 512 --cpus 1

# 2. Create main branch from pinned template
node dist/cli.js create main --idle 120

# 3. Start PG wake-on-connect proxy (:5432) + Live Lineage UI (:7543)
node dist/cli.js proxy --port 5432 --ui-port 7543 &

# 4. Connect with standard psql and write data
psql "postgres://postgres:vxpg@127.0.0.1:5432/main" \
  -c "CREATE TABLE users (id serial primary key, name text);" \
  -c "INSERT INTO users (name) VALUES ('alice'), ('bob'), ('carol');"

# 5. Instant copy-on-write fork (triggers before-capture + after-start-from-point)
node dist/cli.js branch main dev

# 6. Destructive change on dev, diff, and reversible rollback (captures safety Point first)
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev" -c "DROP TABLE users;"
node dist/cli.js diff main dev
node dist/cli.js rollback dev
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev" -c "SELECT count(*) FROM users;"

# 7. Scale to zero + transparent Wake-on-Connect
node dist/cli.js hibernate main
psql "postgres://postgres:vxpg@127.0.0.1:5432/main" -c "SELECT count(*) FROM users;"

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
| `vxpg reconcile [--apply] [--json]` | Detect & clean orphan `vxpg` VMs/Points, stale state records, and interrupted pending ops |
| `vxpg demo [--keep]` | Run the full 7-stage narrated showcase end-to-end |
| `vxpg init [--memory 512] [--cpus 1] [--force]` | Build & pin the warm PostgreSQL 17 template Point |
| `vxpg create <name> [--idle 120]` | Start a branch from the pinned template |
| `vxpg branch <parent> <child> [--idle 120]` | Capture parent Point + instant CoW fork |
| `vxpg capture <name> [--note "..."]` | Capture a named checkpoint-coordinated Point |
| `vxpg list` / `vxpg tree` | Show branch phase & parent/child lineage DAG |
| `vxpg status <name>` | Query `/vxpg.Guest/Status` directly via Virtax Control API |
| `vxpg sql <name> "<SQL>" [--db postgres]` | Run SQL via `/vxpg.Guest/Query` |
| `vxpg diff <branchA> <branchB>` | Compare table row counts, byte sizes, and WAL LSN |
| `vxpg rollback <name> [pointId] [--no-safety-point]` | Replace branch from target Point (captures pre-rollback safety Point by default) |
| `vxpg promote <source> [target] [--no-safety-point] [--destroy-old]` | Zero-DSN-change promotion on `:5432` (preflight check + safety Point + hibernated archive) |
| `vxpg test-migration <parent> <sql-file-or-sql> [--verify "<SQL>"] [--keep]` | Ephemeral CoW fork → run migration → optional verify query → `vxpg diff` → cleanup |
| `vxpg hibernate <name>` / `vxpg wake <name>` | Manual suspend / resume |
| `vxpg host-events [name]` | View `WhoIs`-verified hook events (incl. `forkAudit`) from `vxpg-host` |
| `vxpg host-probe <name>` | Exercise `virtax.cluster.Hosted/Call` (`vxpg-host` → `vxpg-guest`) |
| `vxpg proxy [--port 5432] [--ui-port 7543]` | PG v3 Wake-on-Connect proxy + Live Web Lineage UI |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible micro-benchmarks |
| `vxpg prove [--rows 450000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12] [--memory 1024] [--shared-buffers 320MB] [--worker-mem-cmd "..."]` | Run under-load fork correctness (incl. logical subscription & uncommitted txn probes), warm `shared_buffers`, and symmetric CoW density proof suite (see [`docs/REPRODUCE.md`](docs/REPRODUCE.md)) |
| `npm run verify:evidence` | Offline verifier checking committed benchmark + proof JSON invariants & medians |
| `vxpg destroy <name>` | Cleanly remove branch machine, disks, and points |

---

## 📁 Repository Structure

```text
.github/workflows/ci-publish.yml   CI (npm test, go vet, go test, verify:evidence) + GHCR publish
cluster/services.snippet.toml      cluster.toml snippet pinned to verified GHCR SHA tags
docs/                              Raw benchmark & workload proof artifacts (Virtax 0.1.20, L3 nested KVM) + REPRODUCE.md
scripts/verify-evidence.mjs        Offline evidence verifier (recomputes medians/ratios + mirror diff)
scripts/build-services.sh          Local Docker build & push helper for custom tags
services/
  guest/                           Static Go Virtax Guest Service (Configure, Hook, Status, Query, Metrics)
  host/                            Static Go Virtax Host Service (WhoIs, Hosted/Call, /events, /metrics)
src/
  pg-wire.ts                       Pure-TS PostgreSQL v3 GSSENC / SSL / Startup / Error codec
  proxy.ts                         Single-flight Wake-on-Connect TCP proxy + idle reaper + SSE API
  virtax.ts                        Template, fork, rollback (+ safety Point), hibernate/wake orchestrator
  guest-rpc.ts                     Protobuf wire helpers for client.machine.service("/vxpg.Guest/*")
  diff.ts                          Cross-branch table row / byte-size / LSN diff engine
  bench.ts                         End-to-end benchmark harness (incl. real psql Wake-on-Connect)
  doctor.ts                        Cluster pre-flight checker
  reconcile.ts                     Crash-safe orphan VM/Point & pending-op journal reconciler
  demo.ts                          7-stage live showcase runner
  store.ts                         Atomic JSON state store & lineage tree builder
  ui.ts                            Built-in Live Lineage DAG & Hook Timeline dashboard
  cli.ts                           vxpg CLI entrypoint
test/                              Unit, TCP wake-proxy, and virtax/testing fake control plane tests
```

---

## 🛡 Consistency Model, Security Boundaries & Limitations

- **Checkpoint-coordinated snapshots & the 5s hook window:** `HOOK_BEFORE_CAPTURE` runs `CHECKPOINT` inside a **3.5s context budget** so it finishes within Virtax init's **5s per-hook timeout** (10s worker cap). On write-heavy workloads with large dirty `shared_buffers`, `CHECKPOINT` can exceed 3.5s; Virtax still proceeds with the capture. Because a Virtax Point snapshots *both* VM RAM and disks at the same instant, a machine resumed or forked from that Point continues with its buffer pool intact, while a cold boot from disk alone relies on standard PostgreSQL WAL crash recovery.
- **Rollback semantics:** `vxpg rollback` replaces the branch's machine with a fresh copy booted from the target Point, discarding writes made on that branch *after* the target Point. By default, `rollbackBranch()` captures a pre-rollback **safety Point** before tearing down the old VM (`--no-safety-point` disables this) so an unintended rollback can itself be undone.
- **Host telemetry ring & image architecture:** `vxpg-host` keeps the last 500 `/events` entries and Prometheus `/metrics` counters in memory (cleared if the host service restarts — live telemetry, not durable audit storage). Published GHCR service images are built for **`linux/amd64`**; arm64 clusters should rebuild from `services/guest` and `services/host`. All three `forkAudit` hazards (`terminatedBackends`, `droppedReplicationSlots`, and `disabledSubscriptions`) plus uncommitted parent transaction isolation are live-proven on every Experiment A trial.
- **Manual protobuf wire codec in Go services:** Virtax currently ships official SDKs for TypeScript and Rust (`virtax`), not Go. To keep `vxpg-guest` and `vxpg-host` as tiny zero-dependency `FROM scratch` binaries without requiring `protoc`, they use a focused protobuf wire codec (`services/guest/proto_wire.go`, `services/host/main.go`, covered by `go test` in CI) matching `guest.proto`, `init.proto`, `hosted.proto`, and `cluster.proto` in Virtax `0.1.17`. Breaking changes to those internal protos in future Virtax releases would require updating the wire helpers.
- **Prototype security boundaries:** Built for single-tenant developer/hackathon evaluation — branches default to password `vxpg`, the local wire proxy (`127.0.0.1:5432`) declines `GSSENCRequest`/`SSLRequest` with `'N'` (plaintext on localhost), the local dashboard (`127.0.0.1:7543`, including `/api/sql`) is unauthenticated (API responses omit branch passwords and escape rendered HTML), and `vxpg-host` (`169.254.169.254`) authenticates `POST /event` callers via `Hosted/WhoIs` while allowing cluster-local VMs to read `/events` and `/probe`. Production deployments should terminate TLS at the proxy, inject per-branch passwords via Virtax Secret Stores (`client.secret`), authenticate dashboard APIs, and restrict machine network egress.

---

## Built During the Hackathon

**100% of this repository was designed and built during the Virtax Holiday Hackathon (21 Dec 2026 – 2 Jan 2027)**, including:
- `vxpg-guest` static Go Virtax Guest Service (`virtax.init.Guest` + `vxpg.Guest`, `pgx/v5` SCRAM-SHA-256 client with `QueryExecModeSimpleProtocol`, `WhoIs` post-fork identity refresh with retries)
- `vxpg-host` static Go Virtax Host Service (`virtax.cluster.Hosted` `WhoIs` & `Call` client, Prometheus metrics, event ring buffer)
- TypeScript `vxpg` control plane, PostgreSQL v3 Wake-on-Connect TCP proxy, idle reaper, diff engine, `doctor`, `demo`, benchmark harness, live SVG lineage dashboard, and CLI
- TypeScript (`vitest` + `virtax/testing`), TCP wake-proxy socket tests, Go wire/gRPC unit tests, and GitHub Actions CI + GHCR publishing
- Full live end-to-end verification and committed benchmarks + proof suite on Virtax `0.1.17`, `0.1.19` & `0.1.20`

Third-party dependencies (`virtax`, `vitest`, `typescript`, `tsx`, `google.golang.org/grpc`, `github.com/jackc/pgx/v5`, `postgres:17-alpine`) are used under their respective open-source licenses.

## License

[MIT](LICENSE)

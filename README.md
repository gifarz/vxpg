# vxpg — Branchable, Scale-to-Zero Postgres on Virtax

**`vxpg`** is a Virtax App for **instant copy-on-write PostgreSQL 17 branching, crash-consistent memory snapshots, point-in-time rollback, and transparent scale-to-zero wake-on-connect proxying** — powered by native **Virtax Guest Services** (`before-capture`, `after-start-from-point`, `after-wake` hooks) and a native **Virtax Host Service** (`virtax.cluster.Hosted/WhoIs` + `Call` at `169.254.169.254`).

Built for the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027).

---

## Why This Uses Virtax Differently

Instead of treating Virtax like a plain VM wrapper, `vxpg` integrates directly with Virtax's lowest-level primitives:

1. **Native Guest Service (`vxpg-guest`) inside every Postgres microVM** (`[[cluster.guest_services]]`)
   - **`HOOK_BEFORE_CAPTURE`**: Runs `CHECKPOINT` and records the exact PostgreSQL WAL LSN before memory is frozen by `capture` or `hibernate` (bounded inside a 3.5s context timeout to respect Virtax init's 5s hook window).
   - **`HOOK_AFTER_START_FROM_POINT`**: Because a Virtax Point clones guest RAM copy-on-write, an in-guest process wakes up inside a fork still holding its *parent's* `mch_...` ID and PRNG state in memory. On thaw, `vxpg-guest` immediately calls `GET http://169.254.169.254/identity` (`vxpg-host` → `Hosted/WhoIs`) to self-discover its **true post-fork `mch_...` ID**, terminates inherited parent client TCP backends (`pg_terminate_backend`), reseeds Postgres's PRNG (`setseed`), and stamps the new branch identity into `_vxpg_lineage`.
   - **`HOOK_AFTER_WAKE`**: Verifies engine readiness and stamps post-hibernate wake lineage.
   - Serves custom gRPC RPCs (`/vxpg.Guest/Status`, `/vxpg.Guest/Query`, `/vxpg.Guest/Metrics`) directly through the Virtax Control API (`client.machine.service`) — zero extra exposed ports.
2. **Native Host Service (`vxpg-host`) on every worker** (`[[cluster.host_services]]` at `169.254.169.254`)
   - Resolves unspoofable caller identity via `virtax.cluster.Hosted/WhoIs` on the worker Unix socket.
   - Accepts and logs verified lifecycle events (`POST /event`, `GET /events`) and exposes Prometheus metrics (`GET /metrics`).
   - Supports direct worker-to-guest probing via `virtax.cluster.Hosted/Call` (`GET /probe?machine=<id>`).
3. **Pinned Warm Template Points (`client.point.pin`)**
   - `vxpg init` initializes PostgreSQL 17 once, captures a Point, and pins it on every worker so new branches start **6.5× faster** than cold `initdb`.
4. **PostgreSQL v3 Wire-Protocol Wake-on-Connect Proxy**
   - Routes `psql "postgres://postgres:vxpg@127.0.0.1:5432/<branch>"` (or `<branch>/<db>`) over Virtax's gRPC `client.machine.tunnel(machineId, 5432)`.
   - Handles both `GSSENCRequest` (`80877104`) and `SSLRequest` (`80877103`) negotiation, `StartupMessage` rewriting, valid Postgres `ErrorResponse` packets, pre-startup socket timeouts, single-flight wake coalescing, and concurrency-safe automatic idle hibernation.
5. **Live Lineage DAG Dashboard**
   - Self-contained web UI served alongside the proxy (`http://127.0.0.1:7543`) with SSE live events, SVG lineage graph, one-click fork/hibernate/wake/rollback, SQL runner, and verified `vxpg-host` `WhoIs` timeline.

---

## Architecture

```mermaid
flowchart LR
  C["psql / App Client"] --> P["vxpg Proxy (PG v3 wire)<br/>:5432"]
  UI["Web Lineage UI<br/>:7543"] --> P
  P -->|"tunnel(5432) / machine.service"| API["Virtax Control API<br/>:7400"]
  API --> W["virtax-worker"]
  W --> H["vxpg-host<br/>169.254.169.254:80<br/>(WhoIs + Hosted/Call)"]
  W --> M1["main (PG17 microVM)<br/>+ vxpg-guest hooks"]
  W --> M2["dev (CoW fork)<br/>+ vxpg-guest hooks"]
  M1 -->|"POST /event"| H
  M2 -->|"POST /event"| H
```

---

## Measured Benchmarks (Virtax `0.1.17`, Build `9765f1adf02b3a3f`, Rules `9`)

Measured via `vxpg bench --runs 3` using `docker.io/library/postgres:17-alpine` (1 vCPU, 512 MiB RAM).  
*Note: These numbers were recorded on a single-node cluster running inside **3rd-level nested KVM (L3)** — bare-metal hosts will be significantly faster.*

| Operation | Median | Min | Max | Notes |
|---|---:|---:|---:|---|
| Cold OCI Postgres boot → ready | **12305 ms** | 12289 ms | 12321 ms | `initdb` + WAL startup |
| Warm pinned template → ready | **1889 ms** | 1834 ms | 2035 ms | **6.5× faster** — CoW disk copy + memory resume |
| Live Point capture (`CHECKPOINT` hook) | **620 ms** | 477 ms | 683 ms | includes `HOOK_BEFORE_CAPTURE` |
| Instant live branch fork → ready | **1877 ms** | 1651 ms | 1986 ms | CoW fork + `HOOK_AFTER_START_FROM_POINT` |
| Hibernate (`CHECKPOINT` hook) | **1051 ms** | 934 ms | 1238 ms | includes `HOOK_BEFORE_CAPTURE` |
| Wake (API → running) | **1521 ms** | 1504 ms | 1595 ms | includes `HOOK_AFTER_WAKE` |
| Wake-on-Connect (`psql SELECT 1`) | **1795 ms** | 1600 ms | 1934 ms | hibernated → TCP proxy → query result |

---

## Verified Live `vxpg-host` `WhoIs` Output

Example output from `vxpg host-events main` (served by `vxpg-host` at `169.254.169.254/events` after verifying caller IP via `virtax.cluster.Hosted/WhoIs`):

```json
{
  "callerIp": "10.64.0.2",
  "verifiedMachineId": "mch_d7a540cd189bed35759c",
  "verifiedMachineName": "vxpg-main",
  "moment": "before-capture",
  "durationMs": 155.27,
  "lsn": "0/1590EA0",
  "detail": "CHECKPOINT flushed WAL"
}
```

```json
{
  "callerIp": "10.64.0.3",
  "verifiedMachineId": "mch_944be15042d375b432de",
  "verifiedMachineName": "vxpg-dev",
  "moment": "after-start-from-point",
  "durationMs": 630.222,
  "lsn": "0/1590EA0",
  "detail": "terminated 0 stale backend(s), stamped _vxpg_lineage"
}
```

```json
{
  "callerIp": "10.64.0.2",
  "verifiedMachineId": "mch_d7a540cd189bed35759c",
  "verifiedMachineName": "vxpg-main",
  "moment": "after-wake",
  "durationMs": 538.681,
  "lsn": "0/1592EE8",
  "detail": "verified PG ready and stamped _vxpg_lineage"
}
```

---

## Setup & How to Run

### Prerequisites
- A running **Virtax `0.1.17+`** cluster (single-node or multi-node)
- **Node.js 22+**, **Go 1.24+** & **Docker** (for building the static `FROM scratch` service images)
- `VIRTAX_API` and `VIRTAX_API_KEY` set in your environment
- `psql` (optional, for connecting through the wake-on-connect proxy)

### 1. Register the Native Virtax Services (`cluster.toml`)
Pre-built static `FROM scratch` images are published automatically by GitHub Actions ([`.github/workflows/ci-publish.yml`](.github/workflows/ci-publish.yml)) to GitHub Container Registry:
- `ghcr.io/gifarz/vxpg-host:latest`
- `ghcr.io/gifarz/vxpg-guest:latest`

Copy [`cluster/services.snippet.toml`](cluster/services.snippet.toml) into your Virtax `cluster.toml` (or build custom tags locally with `./scripts/build-services.sh my-tag`), then apply:
```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

### 2. Install & Build `vxpg`
```bash
npm install
npm run build
npm test
```

### 3. One-Command Narrated Showcase (`vxpg demo`)
Run the full 7-stage end-to-end showcase (pinned template → create & seed via `psql` → instant CoW fork + post-fork `WhoIs` identity verification → destructive `DROP TABLE` & cross-branch diff → instant rollback → hibernate & transparent Wake-on-Connect → `Hosted/Call` `/probe` & `WhoIs` audit log):
```bash
export VIRTAX_API=127.0.0.1
export VIRTAX_API_KEY="<your-api-key>"

node dist/cli.js demo
```

### 4. Interactive Quickstart Flow
```bash
export VIRTAX_API=127.0.0.1
export VIRTAX_API_KEY="<your-api-key>"

# Initialize and pin warm PG17 template
node dist/cli.js init --memory 512 --cpus 1

# Create main branch from pinned template
node dist/cli.js create main --idle 120

# Start PG wake-on-connect proxy (:5432) + Live Lineage UI (:7543)
node dist/cli.js proxy --port 5432 --ui-port 7543 &

# Connect with standard psql and write data
psql "postgres://postgres:vxpg@127.0.0.1:5432/main" \
  -c "CREATE TABLE users (id serial primary key, name text);" \
  -c "INSERT INTO users (name) VALUES ('alice'), ('bob'), ('carol');"

# Instant copy-on-write fork (triggers before-capture + after-start-from-point hooks)
node dist/cli.js branch main dev

# Destructive change on dev, diff, and instant rollback
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev" -c "DROP TABLE users;"
node dist/cli.js diff main dev
node dist/cli.js rollback dev
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev" -c "SELECT count(*) FROM users;"

# Scale to zero + transparent wake-on-connect
node dist/cli.js hibernate main
psql "postgres://postgres:vxpg@127.0.0.1:5432/main" -c "SELECT count(*) FROM users;"

# Inspect native guest hooks and unspoofable host WhoIs events
node dist/cli.js status main
node dist/cli.js host-events main
node dist/cli.js tree
```

### CLI Commands
- `vxpg init [--memory 512] [--cpus 1] [--force]` — Build & pin warm PG17 template
- `vxpg create <name> [--idle 120]` — Create a branch from the pinned template
- `vxpg branch <parent> <child> [--idle 120]` — Live capture + instant CoW fork
- `vxpg capture <name> [--note "..."]` — Capture a named crash-consistent Point
- `vxpg list` / `vxpg tree` — Show branch status & parent/child lineage DAG
- `vxpg status <name>` — Query `/vxpg.Guest/Status` via Virtax Control API
- `vxpg sql <name> "<SQL>" [--db postgres]` — Run SQL via `/vxpg.Guest/Query`
- `vxpg diff <branchA> <branchB>` — Compare table row counts, byte sizes, and WAL LSN
- `vxpg rollback <name> [pointId]` — Replace branch with target Point (zero data loss)
- `vxpg hibernate <name>` / `vxpg wake <name>` — Manual suspend/resume
- `vxpg host-events [name]` — View `WhoIs`-verified events from `vxpg-host`
- `vxpg host-probe <name>` — Exercise `virtax.cluster.Hosted/Call` (`vxpg-host` → worker socket → `vxpg-guest`)
- `vxpg proxy [--port 5432] [--ui-port 7543]` — PG wire wake proxy + Live Web UI
- `vxpg bench [--runs 3] [--out bench-results.json]` — Run reproducible benchmarks
- `vxpg demo [--keep]` — Run the full 7-stage narrated showcase end-to-end
- `vxpg destroy <name>` — Cleanly remove branch machine, disks, and points

---

## Repository Structure

```text
services/guest/        Static Go Virtax Guest Service (Configure, Hook, Status, Query, Metrics)
services/host/         Static Go Virtax Host Service (WhoIs, Hosted/Call, /events, /metrics)
cluster/               cluster.toml snippet for registering host_services & guest_services
scripts/               Docker build & push helper for static FROM scratch service images
src/
  pg-wire.ts           Pure-TS PostgreSQL v3 SSLRequest / StartupMessage / ErrorResponse codec
  proxy.ts             Single-flight wake-on-connect TCP proxy + idle reaper + HTTP/SSE API
  virtax.ts            Template, create, fork, rollback, hibernate/wake orchestrator (virtax SDK)
  guest-rpc.ts         Protobuf wire helpers for client.machine.service("/vxpg.Guest/*")
  diff.ts              Cross-branch table row/size/LSN diff engine
  bench.ts             End-to-end benchmark suite (incl. real psql Wake-on-Connect)
  store.ts             Atomic JSON state store & lineage tree builder
  ui.ts                Built-in Live Lineage DAG & Hook Timeline dashboard
  cli.ts               vxpg CLI entrypoint
test/                  Unit tests + virtax/testing fake control plane integration test
```

---

## Built During the Hackathon

**100% of this repository was designed and built during the Virtax Holiday Hackathon (21 Dec 2026 – 2 Jan 2027)**, including:
- The Go `vxpg-guest` native Virtax Guest Service (`virtax.init.Guest` + `vxpg.Guest` gRPC over Unix socket, `pgx/v5` SCRAM-SHA-256 Postgres client with `QueryExecModeSimpleProtocol`)
- The Go `vxpg-host` native Virtax Host Service (`virtax.cluster.Hosted` `WhoIs` & `Call` client, Prometheus metrics, event ring buffer)
- The TypeScript `vxpg` control plane, PostgreSQL v3 wake-on-connect TCP proxy, idle reaper, schema/row diff engine, benchmark harness, live SVG lineage dashboard, and CLI
- Unit tests and `virtax/testing` fake control plane integration tests
- Full live end-to-end verification and benchmarks on Virtax `0.1.17`

Third-party dependencies (`virtax`, `vitest`, `typescript`, `tsx`, `google.golang.org/grpc`, `github.com/jackc/pgx/v5`, `postgres:17-alpine`) are used under their respective open-source licenses.

## License

MIT

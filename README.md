# `vxpg`

**Fork a running PostgreSQL 17 microVM on stock `virtax 0.1.29`, and its first read-only query copies 0 table pages instead of 44.65 MiB.**

`virtax` shares guest memory across microVM forks as write-protected 4 KiB CoW pages in `/dev/virtax-memory`. On an unfrozen PostgreSQL 17 fork, the first read-only `SELECT` mutates `HEAP_XMIN_COMMITTED` hint bits across every resident heap page, forcing `virtax_host.ko` to copy 44.65 MiB (`11,430` pages) into private RAM and slowing the scan from `451 ms` to `3,908 ms`.

`vxpg_cow.so` (`1,979` LOC C in [`extensions/vxpg_cow/vxpg_cow.c`](extensions/vxpg_cow/vxpg_cow.c)) settles tuple hint bits, Visibility Map bits, `pg_class.relallvisible`, PostgreSQL 17 B-tree posting-list `LP_DEAD` flags, and post-fork auth/session CSPRNG state directly inside resident `shared_buffers` with `0` disk reads before `machine.capture()` — on **unmodified stock `virtax 0.1.29` (`rules 16`, zero VMM or kernel patches)**.

### Pre-Registered Headline Result (`n = 10` Paired Trials, `data_checksums = on`)

Measured on GitHub Actions `ubuntu-26.04` L1 KVM (`Linux 7.0.0-1024-azure`, 4 vCPU, 15 GiB RAM, `PostgreSQL 17.12`, `80,000` rows, `128 MB` `shared_buffers`) in public 4/4 green Run [`53026303868`](https://github.com/gifarz/vxpg/actions/runs/53026303868) @ `ce7dd9d` (job [`164191550342`](https://github.com/gifarz/vxpg/actions/runs/53026303868/job/164191550342), raw JSON [`docs/proof-headline-0.1.29-ci.json`](docs/proof-headline-0.1.29-ci.json)):

| Mode (`n = 10`, `data_checksums = on`) | Pre-Capture Scrub (med `[p5–p95]`) | Fork 1st `SELECT` (med `[p5–p95]`) | `pageinspect` Hinted Before Fork | `EXPLAIN` & `pg_buffercache` Dirtied | Host `HOLDS` `m_rows` Dirty GPAs | VMM `Private_Dirty` Delta (med `[p5–p95]`) | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `3,907.8 ms` `[3,784–4,065]` | `0 / 80,000` (10/10) | `5,715 / 5,715` (10/10) | `11,430 pg` (`44.65 MiB`, 10/10) | `+55.82 MiB` `[53.77–56.46]` | — |
| `VACUUM (FREEZE, ANALYZE)` | `844.3 ms` `[596–955]` | `399.4 ms` `[384–420]` | `80,000 / 80,000` (10/10) | `0 / 0` (10/10) | `0 pg` (`0.00 MiB`, 10/10) | `+2.37 MiB` `[2.23–2.47]` | — |
| **`vxpg_cow.so`** | **`193.8 ms` `[181–294]` (`4.36×` faster, `0` reads)** | **`451.3 ms` `[439–458]` (`8.66×` vs unfrozen)** | **`80,000 / 80,000` (10/10)** | **`0 / 0` (10/10)** | **`0 pg` (`0.00 MiB`, 10/10)** | **`+5.94 MiB` `[4.92–6.76]` (`-89.4%`)** | **`0` errors (10/10)** |

> **Honest trade-off vs `VACUUM (FREEZE, ANALYZE)`:** `vxpg_cow.so` is `4.36×` faster to prepare (`193.8 ms` vs `844.3 ms`, `312 ms` vs `923 ms` including `CHECKPOINT`), performs `0` disk reads across all 10 trials, and cuts `BufferBlocks` dirty GPAs in `/dev/virtax-control` `HOLDS` by `99.9%` (`11,442 → 6` pages). `VACUUM (FREEZE, ANALYZE)` saves an extra ~`3.6 MiB` of non-table VMM `Private_Dirty` (`2.37` vs `5.94 MiB`) and scans `52 ms` faster (`399` vs `451 ms`) because it also rewrites/analyzes catalogs and touches disk. `vxpg_cow.so` intentionally leaves cold non-resident disk pages untouched.

> **Large-scale check (`2 GiB shared_buffers`, `1,000,000` rows / `558.04 MiB` table, `2 vCPU`, `4 GiB` `pgdata` disk, `data_checksums = on`, `n = 3`, stock `virtax 0.1.29` `rules 16`, Job [`164178993799`](https://github.com/gifarz/vxpg/actions/runs/53022535351/job/164178993799) @ `a761104`, [`docs/proof-headline-scale2g-0.1.29-ci.json`](docs/proof-headline-scale2g-0.1.29-ci.json)):** Unfrozen forks fault all **`142,858 / 142,858` `m_rows` GPAs (`558.04 MiB`)** in host `HOLDS` (`+652.23 MiB` VMM `Private_Dirty`, `71,429` dirtied buffers, `30.13 s` first `SELECT`). `vxpg_cow.so` drops `m_rows` `HOLDS` to **`0 pg` (`0.00 MiB`, 3/3)**, `BufferBlocks` `142,870 → 6` (`-100.0%`), VMM `Private_Dirty` to **`+48.17 MiB` (`-92.6%`, saving `604 MiB`/fork)**, first `SELECT` to **`3.35 s` (`8.98×`)**, `pageinspect` **`1,000,000/1,000,000`**, `0` disk reads, and `pg_amcheck = 0` (3/3) — scrubbing in `9.39 s` vs `9.73 s` for `VACUUM FREEZE` (`1.04×`; on a 100%-resident `558 MiB` table with `data_checksums = on`, both arms are dominated by writing `558 MiB` of full-page checksum WAL).

![vxpg n=10 Zero-Copy-Up Proof Summary](docs/vxpg-proof-summary.svg)

**Demo Video (1080p, `2:58`, recorded on `0.1.27`):** [`vxpg-demo.mp4`](https://vxpg.pages.dev/vxpg-demo.mp4) ([GitHub Release `v1.7.0`](https://github.com/gifarz/vxpg/releases/tag/v1.7.0)) · **4/4 Green 0.1.29 CI Run:** [`53026303868`](https://github.com/gifarz/vxpg/actions/runs/53026303868) · **Full 10-Trial + `Exp A–R` Ledger:** [`docs/EVIDENCE.md`](docs/EVIDENCE.md) · **Docs & Tutorial:** [`vxpg.pages.dev`](https://vxpg.pages.dev) · **CLI:** [`docs/CLI.md`](docs/CLI.md) · **Upstream Fixes (shipped in `virtax 0.1.28`):** [`#3077`](https://github.com/boxd-sh/virtax/issues/3077) · [`#3078`](https://github.com/boxd-sh/virtax/issues/3078)

---

## 1. Verify It Yourself

**Live on any Ubuntu 24.04/26.04 KVM host (runs the headline `n = 10` comparison, 6 external oracles, and 5 negative controls, exiting `PASS`/`FAIL`):**

```bash
./try --judge
```

**Offline in 60 seconds (runs 71 TypeScript unit/integration tests and recomputes every distribution across 17 committed JSON receipts and 13 `docs/` ↔ `site/` mirrors):**

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

**Inspect raw public GitHub Actions CI runs & downloadable artifacts (auto-run on every push to `main`):**
- **Headline `n = 10` + 5 Negative Controls + `2 GiB / 1M`-Row Scale (`17m 17s`):** Job [`164191550342`](https://github.com/gifarz/vxpg/actions/runs/53026303868/job/164191550342) (artifact `live-virtax-headline-n10-53026303868`)
- **Upstream PG17 `pg_regress` + 8-client `pgbench` + 5 container negative controls + 99 unit tests:** Run [`53025833052`](https://github.com/gifarz/vxpg/actions/runs/53025833052)
- **Full `Exp A–R` L1 KVM Suite (`10m 11s`):** Job [`164191550632`](https://github.com/gifarz/vxpg/actions/runs/53026303868/job/164191550632) · **50-Branch `put_away` (`5m 45s`):** Job [`164191550597`](https://github.com/gifarz/vxpg/actions/runs/53026303868/job/164191550597) · **2-Worker `Exp L` (`7m 33s`):** Job [`164191550734`](https://github.com/gifarz/vxpg/actions/runs/53026303868/job/164191550734)

---

## 2. Independent External Oracles & 5 Deliberate Negative Controls

Every claim above is checked by oracles that are **not** `vxpg` code:
- **PostgreSQL `pageinspect`** (`heap_page_items()` checking `t_infomask & 256` [`HEAP_XMIN_COMMITTED`] across all 80,000 tuples; `bt_page_items()` checking multi-TID `dead` posting-list tuples).
- **PostgreSQL `pg_buffercache`** (verifying `5,715 → 0` dirty buffers after a read-only `SELECT`).
- **PostgreSQL `pg_amcheck`** (`verify_heapam(..., true, false)` + `bt_index_check(..., true)` = `0` errors across every fork and stress run).
- **Host Linux `/proc/<vmm>/smaps_rollup`** (`Private_Dirty` delta) + **guest `/proc/<pid>/pagemap` intersected with host `/dev/virtax-control` ABI v2 `HOLDS`**.
- **Official upstream PostgreSQL 17 `pg_regress` + `pgbench` (Run [`53025833052`](https://github.com/gifarz/vxpg/actions/runs/53025833052)):** `15/15` core MVCC/heap/transaction/vacuum regression tests (`boolean`, `int2`, `int4`, `int8`, `oid`, `bit`, `numeric`, `insert`, `insert_conflict`, `update`, `delete`, `truncate`, `mvcc`, `transactions`, `vacuum`) plus 8-client `pgbench` (`5,464 TPS`) passed with `shared_preload_libraries = 'vxpg_cow'` while `vxpg_scrub_shared_buffers()` executed **`35` times concurrently** (`0` `pg_amcheck` errors).

To verify that our test harness actually detects regressions when a mechanism is broken, `vxpg_cow.so` exposes 5 test-only fault-injection GUCs (all `false` by default). In Run [`53026303868`](https://github.com/gifarz/vxpg/actions/runs/53026303868/job/164191550342), disabling each guard one at a time is caught **5/5** times:

| Negative Control | Deliberately Broken Rule | Independent Oracle | Observed When Broken vs Healthy | Caught |
|---|---|---|---|---|
| `skip_hint_scrub` | `vxpg_cow.fault_skip_hint_scrub=on` | `pageinspect`, `pg_buffercache`, `HOLDS` | `pageinspect` drops `80,000 → 0`; `pg_buffercache` jumps `0 → 5,715`; host `HOLDS` jumps `0 → 11,430` GPAs (`44.65 MiB`) | **CAUGHT** |
| `skip_vm_update` | `vxpg_cow.fault_skip_vm_update=on` | `pg_class.relallvisible`, `EXPLAIN (ANALYZE, BUFFERS)` | `relallvisible` stays `0`, loses `Index Only Scan`; healthy sets `relallvisible=556`, `Index Only Scan (Heap Fetches: 0)` | **CAUGHT** |
| `skip_posting_lists` | `vxpg_cow.fault_skip_posting_lists=on` | `pageinspect` `bt_page_items()` | `0` dead multi-TID posting tuples when disabled vs `5` marked dead when healthy | **CAUGHT** |
| `skip_lsn_recheck` | `vxpg_cow.fault_skip_lsn_recheck=on` (`test_inject_lsn_race=on`) | `PageGetLSN` lock-upgrade mismatch guard | Healthy skips all `77` raced pages (`vmSet=0`); disabled guard stamps all `77` despite LSN mismatch | **CAUGHT** |
| `skip_atfork_reseed` | `vxpg_cow.fault_skip_atfork_reseed=on` | Seeded `random()` collision + live fork `localCryptoEpoch` | Seeded sessions collide (`0.742944... == 0.742944...`) & fork `localCryptoEpoch=0 < forkEpoch=8`; healthy diverges (`0.83859... != 0.36239...`) | **CAUGHT** |

---

## 3. How `vxpg_cow.so` Works

1. **Touch only RAM-resident pages (`0` disk reads):** Walks PostgreSQL's in-memory buffer pool (`BufferDescriptors`), identifies resident heap tables, shared catalogs, and B-tree indexes by full physical locator (`RelFileLocator`), and pins each buffer only while it is still resident (`vxpg_pin_if_resident()` under `BufMappingPartitionLock`). Any page evicted under memory pressure is skipped (`8` skipped under 32 MB pressure in Run `53026303868`), keeping disk reads at `0`.
2. **Settle hint bits and visibility metadata before capture:** Flushes commit WAL once, marks committed tuples visible (`HEAP_XMIN_COMMITTED`, safe with `data_checksums = on`), verifies the page LSN has not changed after upgrading to an exclusive lock before setting Visibility Map bits, and updates `pg_class.relallvisible` in place so forked branches use `Index Only Scan (Heap Fetches: 0)` without running `VACUUM` or `ANALYZE`.
3. **Clean deduplicated B-tree posting lists across all databases:** For PostgreSQL 17 deduplicated B-tree leaf entries (`BTreeTupleIsPosting`), marks entries dead (`LP_DEAD`) only when every pointed-to tuple is resident and globally dead (`17` posting lists cleaned in Run `53026303868`). `vxpg-guest` runs the scrub across all user databases in parallel.
4. **Reseed post-fork randomness before client auth & map guest RAM to host `HOLDS`:** Shares a fork counter across processes (`/dev/shm/vxpg_fork_epoch`) that `vxpg-guest` increments immediately after fork (`HOOK_AFTER_START_FROM_POINT`), triggering `pthread_atfork()` and `ClientAuthentication_hook` to reseed both PostgreSQL and OpenSSL before any TLS or SCRAM nonce is generated. To let the host verify zero table copy-ups, `vxpg_shared_buffer_vaddrs()` exports buffer addresses so the guest maps them via `/proc/<pid>/pagemap` and the host intersects them against `/dev/virtax-control` `HOLDS`.

---

## 4. Also Built on the Same Engine (All Verified in Run [`53026303868`](https://github.com/gifarz/vxpg/actions/runs/53026303868))

`vxpg` packages `vxpg_cow.so` inside a complete PostgreSQL branching control plane using stock `virtax`'s `Machine`, `Point`, `Disk`, `Network`, `Secret Store`, `Hibernate`/`Wake`, `Move`, `Tunnel`, `guest_services`, and `host_services` (`Hosted/WhoIs`, `Hosted/Call`). Full metrics and raw trial tables are in [`docs/EVIDENCE.md`](docs/EVIDENCE.md).

| Capability | Mechanism | Run `53026303868` Measurement (Stock `virtax 0.1.29`, `rules 16`) |
|---|---|---|
| **50-branch `put_away` density (`Exp N`)** | `vxpg_cow.so` + `/dev/virtax-control` ABI v2 + `0.1.29` `put_away` | `50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM) → `2,162.81 MiB` RAM (`43.26 MiB/br`, `11.84×` dedup) + `1,588.08 MiB` `put_away` |
| **In-flight `COPY` warm-fork rescue (`Exp Q`)** | Proxy pauses `COPY TO STDOUT` at row `N`, forks (`synchronize_seqscans=off`), verifies row `N` SHA-256, terminates primary blocker, splices remaining rows on same TLS socket | `40,000/40,000` rows (`11,614` pre + `28,386` spliced), MD5 + SHA-256 matched, `ALTER TABLE` committed in `1,249 ms`, `0` drops, `0` leaked forks |
| **Two-layer fork-fenced S3 WAL DR (`Exp R`)** | AWS4-HMAC-SHA256 `pg_basebackup` + WAL archival; L1 guest hook fence + L2 kernel eBPF `TCX_DROP` blocks rogue forks from vault writes | `3.04 MiB` base + `5` WAL segments (`7` PUTs), `+20` `TCX_DROP`s blocking rogue fork (`0` poison), fresh-cluster DR PITR in `3,605 ms`, `150/150` rows, `amcheck=0` |
| **Hibernated eBPF burst keepalive (`Exp O`)** | CO-RE TCX `bpf_redirect()` RFC 7323 keepalive ACKs + 16-frame `BPF_RINGBUF` capture + dual-stack `AF_PACKET` (`0x0800`/`0x86DD`) replay (zero proxy in TCP path) | Real hibernated PG17 VM (`249 ms`), `5/5` RFC 7323 keepalives, `4,133 B` burst (`2` frames replayed), `17.62 ms` detect, `797.53 ms` wake query on port `45308 → 45308` |
| **2-worker `move` + `kill -9` RPO=0 (`Exp L`)** | Synchronous hot standby + pre-warmed promoter socket + autonomous `healthSupervisor` + auto-rearm across NVMe-oF TCP workers | `5× move` `807 ms` med (`392–1,400 ms`); `3×` real `kill -9 virtax-vmm` under 4 TLS writers: `2–13 ms` detect, `3,827 ms` med (`3,552–4,179 ms`, `0–2 ms` proxy overhead), `142/142` post-Point commits (`0` lost, `100%` rearm) |
| **Conflict-checked `vxpg merge` (`Exp P`)** | Child-local `test_decoding` (`0` slots on `main`), throwaway CoW rehearsal (`amcheck`), atomic `REPEATABLE READ` `xmin`-CAS apply + `40001` race guard | `0→0` main slots, `WRITE_WRITE`+`INSERT` aborted (`0` writes), rehearsal `971 ms` (`amcheck=0`), apply `156 ms` (`26` guarded ops, `50/50` main writes kept), `40001` race aborted |
| **Core ops & compaction (`Bench`, `Exp A–M`)** | Pin warm Point, `PrepareCapture`, SQLite WAL crash recovery, `O(log N)` bisect, VM-to-VM `pg_basebackup` compaction, locked `169.254` (`403` admin) | Capture `205 ms`, fork `504 ms`, wake `377 ms`, WoC `559 ms`; `58→1→65` compact in `3,872 ms` (`29→4` layers, `work_mem=17MB` kept); `38/38` under-load inv (`5.84×` vs `pg_dump`); `3/3` `SIGKILL` recovery |

---

## 5. Prior Art & How `vxpg` Differs

| Project | Approach | What `vxpg` Does Differently |
|---|---|---|
| **[`warmbranch`](https://github.com/itsolaph/warmbranch)** | Rust Postgres branching with native `virtax` guest/host services, `CHECKPOINT` hook, `WhoIs`, wake-on-SQL proxy, SQLite journal | Adds `vxpg_cow.so` to eliminate read-only hint-bit CoW copy-ups (`11,430 → 0` GPAs), PG17 posting-list scrubbing, `mmap`/`atfork` CSPRNG repair, 2-worker `kill -9` RPO=0 failover, `COPY` rescue, S3 DR, and `xmin`-CAS merge |
| **[`pgfork`](https://github.com/Timidan/pgfork)** | Rust host-level Postgres branching daemon with session survival across hibernate, `--at` time-travel, and DDL fork offload | Keeps 100% stock `virtax` service boundaries (native guest/host gRPC + locked `169.254` + Netlink TCX firewall), adds `vxpg_cow.so` zero-copy-up scrubbing, in-flight TLS `COPY` warm-fork rescue, and fork-fenced S3 DR |
| **[`offshoot`](https://github.com/beyond-vibe/offshoot)** | Postgres branching CLI + web UI with promotion and isolated branch lifecycles | Adds native `virtax` guest/host services, `vxpg_cow.so`, multiplexed TLS+SCRAM wire proxy, `O(log N)` Point bisection, `xmin`-CAS merge, and 2-worker RPO=0 failover |
| **[`branchdb`](https://github.com/sajadxdp0/branchdb)** | TypeScript CLI over `virtax` Points with per-branch isolated networks and rotated credentials | Keeps per-branch eBPF network isolation + Secret Store rotation (`Exp J`) while adding `vxpg_cow.so`, stateful TCX firewall, wire proxy, and multi-worker HA |
| **Neon / ZFS / OverlayFS branching** | Copy-on-write at the storage/page-server layer (`pageserver` / filesystem blocks); each branch still cold-boots its own `shared_buffers` | Forks live warm guest RAM via `virtax` memory CoW (`3.79×` first-query speedup, `0` disk reads on fork) and resolves the resulting in-RAM hint-bit copy-up hazard inside PostgreSQL itself |

---

## 6. What It Costs, Known Limits & Upstream `virtax` Notes

- **Resident-only scrubbing & `VACUUM FREEZE` trade-off:** `vxpg_cow.so` only touches pages already resident in `shared_buffers` (`0` disk reads). Cold pages still on disk are intentionally untouched and will fault normally if read later. When a table fits in RAM and capture latency is unconstrained, `VACUUM (FREEZE, ANALYZE)` costs `4.36×` more capture time (`844` vs `194 ms`) but yields ~`3.6 MiB` less non-table VMM `Private_Dirty` (`2.37` vs `5.94 MiB`) and ~`52 ms` faster first scan (`399` vs `451 ms`).
- **Warm-cache repeat-query parity:** In `Exp B`, warm forks beat cold boots `3.79×` on the first query (`134.10` vs `507.08 ms`, `0` vs `4,666` shared reads), while repeat queries converge slightly in favor of cold boots (`13.08` warm vs `11.20 ms` cold) once buffers warm up — the speedup is first-query only.
- **RPO = 0 & DR costs:** `hot-standby` mode (`synchronous_commit = on`) adds one inter-worker RTT per commit and requires a warm standby VM; `wal-disk` reduces standby RAM to 256 MiB at the cost of cold-PITR failover (`~19.5 s` in `0.1.24`). Single-VM branches without `sync-wal` or `vxpg archive` retain stock `virtax`'s local write-ack window prior to remote pool flush; `vxpg archive` bounds off-cluster DR RPO to the WAL switch interval.
- **Proxy, `COPY` rescue & `vxpg merge` boundaries:** `COPY ... TO STDOUT` rescue requires `SET synchronize_seqscans = off` on the fork and verifies row `N`'s SHA-256 (falling back to primary completion on mismatch, e.g., non-deterministic `ORDER BY`). `vxpg merge` requires `init --logical`, primary keys on merged tables, and rejects `TRUNCATE` or column drops as `SCHEMA_CONFLICT`. `CREATE TEMP`, `LISTEN`, advisory locks, and `PREPARE` auto-pin proxy sessions until `DISCARD ALL`.
- **Kernel & network scope:** `vxpg-tap-probe` requires `CAP_BPF`/`CAP_NET_ADMIN` + root `/dev/virtax-control` (degrades cleanly when absent; per `laurci` on `#3077`, `/dev/virtax-control` is an internal worker ABI, so `vxpg` verifies ABI v2 explicitly). `Exp O` live CI exercises IPv4 multi-frame bursts over `virtax`'s IPv4 branch network (IPv6 `0x86DD` ringbuf + `AF_PACKET` frame rewriting is unit-tested in `services/ebpf/stats_test.go`). GHCR images target `linux/amd64`; localhost TLS uses a self-signed X.509v3 cert (`sslmode=require`).
- **Upstream `virtax` issues (filed per `CONTRIBUTING.md` "Issues, not pull requests"):** Authored by `vxpg`: [`boxd-sh/virtax#3077`](https://github.com/boxd-sh/virtax/issues/3077) (**fixed in `virtax 0.1.28`**: `Held`/`Listed` byte vs 4 KiB page units documented in `abi.rs`/`abi.zig`), [`boxd-sh/virtax#3078`](https://github.com/boxd-sh/virtax/issues/3078) (**fixed in `virtax 0.1.28`**: upfront `away::prepared()` log, `virtax-install up` wait on active put-away zero-fill, operator docs), [`boxd-sh/virtax#2706`](https://github.com/boxd-sh/virtax/issues/2706) (zero-chunk `Hosted.Call` framing — closed after docs update), [`boxd-sh/virtax#2049`](https://github.com/boxd-sh/virtax/issues/2049) (closed `not_planned`). Also regression-guarded: [`boxd-sh/virtax#2174`](https://github.com/boxd-sh/virtax/issues/2174) (reported by `@shiran-yu`, fixed in `0.1.22`). Full notes in [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md).

---

## 7. Quickstart & Layout

Requires stock `virtax 0.1.21+` (`0.1.29`, `rules 16` tested in CI), Node.js `>= 22.5` (`node:sqlite`), and `VIRTAX_API` / `VIRTAX_API_KEY`.

1. Append [`cluster/services.snippet.toml`](cluster/services.snippet.toml) (pinned to GHCR commit tag `ce7dd9d6f822a9754f2a6966f645e422a496579d` for `host`, `guest`, `controlplane`, `pg17`) to `cluster.toml` and run `./virtax-install up cluster.toml`.
2. Run `./try --judge` (on Ubuntu KVM) or use the CLI directly:
   ```bash
   node dist/cli.js init --logical --force && node dist/cli.js doctor
   node dist/cli.js create main && node dist/cli.js branch main dev --track-delta
   node dist/cli.js prove-headline --trials 10 --out docs/proof-headline.json
   node dist/cli.js merge dev --into main --verify "SELECT count(*) > 0 FROM accounts;"
   node dist/cli.js proxy --auto-failover --auto-rearm --fork-offload
   ```

| Directory | Language | Role |
|---|---|---|
| [`extensions/vxpg_cow/`](extensions/vxpg_cow/) | C (`1,979` LOC) | PostgreSQL 17 extension: in-memory hint-bit/VM/`relallvisible`/posting-list scrubber, `vxpg_shared_buffer_vaddrs()`, `mmap`/`atfork` CSPRNG repair, 5 fault-injection GUCs |
| [`services/ebpf/`](services/ebpf/) | eBPF C (`1,190` LOC) + Go | Netlink TCX firewall + S3 archive fence + RFC 7323 hibernated keepalive offload + 16-frame `AF_PACKET` replay + `/dev/virtax-control` GPA↔`HOLDS` daemon |
| [`services/guest/`](services/guest/), [`services/host/`](services/host/) | Go (`5,852` LOC total Go) | `protoc` gRPC `virtax` guest/host services (`Hosted/WhoIs`, `Hosted/Call`), parallel multi-DB hooks, guest `/proc/<pid>/pagemap` GPA exporter, locked `169.254:80` boundary |
| [`src/`](src/), [`bench/`](bench/) | TypeScript (`15,086` LOC in `src/`) | Control plane, TLS+SCRAM wire proxy (`COPY` rescue, auto-failover, shadow gate), `vxpg merge`, `vxpg archive`, SQLite WAL recovery, `prove-headline` & `Exp A–R` harness |

Built during the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027). Licensed under [MIT](LICENSE).

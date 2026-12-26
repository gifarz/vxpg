# Live Proof Suite Results (`Exp A–M`)

All 13 live experiments are recorded directly by `vxpg prove` against stock VirtaX `0.1.21` (build `8c7846ee18fee6db`, rules `10`, commit `8a15d086cbb7043962470775a77f66722868aa2d`, GHCR service & `pg17` tag `8a15d086cbb7043962470775a77f66722868aa2d`) in two independent environments:

1. **Public GitHub Actions `ubuntu-26.04` L1 KVM CI** (Linux `7.0.0-1024-azure`, 4 vCPU / 15 GiB RAM, run [`51956258679`](https://github.com/gifarz/vxpg/actions/runs/51956258679)): [`docs/proof-virtax-0.1.21-ci-l1.json`](proof-virtax-0.1.21-ci-l1.json) + [`docs/bench-results-virtax-0.1.21-ci-l1.json`](bench-results-virtax-0.1.21-ci-l1.json).
2. **2-Worker NVMe-oF TCP Cluster (L3 Nested KVM)** (`worker-0` 5 vCPU / 15 GiB + `worker-1` 3 vCPU / 10 GiB on Ubuntu 24.04.5 HWE `6.17.0-42-generic` sharing Linux kernel `nvmet-tcp`): [`docs/proof-virtax-0.1.21.json`](proof-virtax-0.1.21.json) + [`docs/bench-results-virtax-0.1.21-l3.json`](bench-results-virtax-0.1.21-l3.json).

Run `npm run verify:evidence` to recompute every aggregate and assert byte-for-byte `docs/` ↔ `site/` mirror parity offline.

## Complete 13-Experiment Matrix (`Exp A–M`)

| Exp | What Is Proven | L1 KVM CI (`ubuntu-26.04`, 1 worker, 44.1 MiB) | 2-Worker NVMe-oF TCP (L3 KVM, 212.7 MiB) |
|---|---|---|---|
| **M. Native `vxpg_cow.so` + PRNG + eBPF TCX** | 3-way CoW hint-bit scrub (`Unfrozen` vs `VACUUM FREEZE` vs `vxpg_cow.so`), `pg_amcheck`, PRNG `fork_epoch` reseed, and live kernel TCX eBPF probe | Scrub **`7.77 ms`** vs `343.06 ms` (**`44.15×`** faster, `57 ms` vs `388 ms` `PrepareCapture`); dirtied `5,715 → 0`; `Private_Dirty` `-87.3%`; scan **`6.67×`** faster; `verify_heapam = 0`; PRNG epoch `1/1` (`5/5` reseeded); eBPF TCX **`63` TAPs, `158` pg pkts, `0` pg RST** | Scrub **`13.46 ms`** vs `1,643.50 ms` (**`122.1×`** faster, `115 ms` vs `1,811 ms` `PrepareCapture`); dirtied `5,715 → 0`; `Private_Dirty` `-89.9%`; scan **`2.43×`** faster; `verify_heapam = 0`; PRNG epoch `1/1` (`5/5` reseeded); eBPF TCX **`68` TAPs (`worker-0`) + `25` (`worker-1`), `290` pg pkts, `0` pg RST** |
| **L. 2-Worker `machine.move()` & Failover** | Cross-worker live migration + failover keeping open Extended Query TLS `Parse`/`Bind` alive | Skipped (1 worker) | Live `machine.move()` `worker-0 → worker-1` in **`387 ms`** (`rounds=2`); failover `worker-1 → worker-0` in **`3,038 ms`** (`RPO 2.9 s`); **`0` drops**, `mw_stmt` survived |
| **I. `virtax_host.ko` Hint-Bit A/B** | Unfrozen vs CoW-freeze `PrepareCapture` on 80k rows with `/proc/<vmm>/smaps_rollup` & `/cow-telemetry` | Dirtied `5,715 → 0`; `Private_Dirty` `+50.88 → +2.59 MiB` (**`94.9%` / `19.6×`** less); `-48.1%` `minflt`; **`7.40×`** faster (`2,676 → 361 ms`) | Dirtied `5,715 → 0`; `Private_Dirty` `+50.35 → +7.26 MiB` (**`85.6%` / `6.9×`** less); `-40.6%` `minflt`; **`2.48×`** faster (`5,315 → 2,141 ms`) |
| **A. Under-Load Concurrent-Writer Fork** | Persistent pooled writers, double-entry ledger sum, backend termination, slot drop, logical subscription disable & upstream isolation, uncommitted txn lock-free check | **`38/38`** invariants (`2` trials, `4` writers, `68` committed / `0` failed); fork **`2,702 ms`** vs `12,308 ms` `pg_dump` (**`4.57×`**); max writer gap `1,406 ms` | **`76/76`** invariants (`4` trials, `8` writers, `1,166` committed / `0` failed); fork **`9,622 ms`** vs `91,208 ms` `pg_dump` (**`7.80×`** median / `9.48×` ratio, trials 3–4 `7.09–9.12 s`); max writer gap `2,595 ms` |
| **B. Warm `shared_buffers` Continuity** | Alternating warm-first vs cold-first pairs (5,000-key lookup) + repeat-query disclosure | First query **`124.0 ms`** (`0` reads) vs `435.67 ms` (`4,666` reads) — **`3.51×`**; repeats `12.12 ms` warm vs `10.18 ms` cold | First query **`2,488.57 ms`** (`0` reads) vs `6,411.60 ms` (`6,234` reads) — **`2.60×`** median / `2.58×` ratio; repeats `38.85 ms` warm vs `36.82 ms` cold |
| **C. CoW RAM Density (Symmetric Scan)** | Running CoW forks vs independent DBs (`384 MiB` each), idle & post-identical full-table scan | 4 branches: idle **`91.2%`**, post-scan **`96.8%` saved** (`6.19` vs `194.25 MiB/branch`, `4/4` verified) | 12 branches: idle **`75.3%`**, post-scan **`80.2%` saved** (`40.25` vs `203.54 MiB/branch`, `12/12` verified) |
| **D. LSN-Aware Two-Phase `PrepareCapture`** | Single-phase `HOOK_BEFORE_CAPTURE` vs two-phase `PrepareCapture` on bulk dirty buffers | 80k dirty rows: hook **`22 ms`** vs `3,103 ms` (**`141.05×`** lower); end-to-end **`4,251 ms`** vs `5,615 ms` | 150k dirty rows: hook **`35 ms`** vs `3,504 ms` aborted (**`100.11×`** lower); honest end-to-end `23,047 ms` vs `12,060 ms` |
| **E. Multiplexed TLS + `CancelRequest`** | 4 persistent `sslmode=require` `psql` sessions across Hibernate→Wake & zero-DSN Promote + `SIGINT` cancel | `4/4` survived (`0` drops); hibernate `2,195 ms`, wake query `883 ms`, promote `3,601 ms` (`219 ms` next query); `CancelRequest` **`53 ms`** | `4/4` survived (`0` drops); hibernate `7,844 ms`, wake query `5,015 ms`, promote `9,179 ms` (`227 ms` next query); `CancelRequest` **`80 ms`** |
| **K. Extended Query `Parse`/`Bind` + `SET`** | Real PG17 named prepared statement `vxpg_live_stmt` + `SET TimeZone='Asia/Jakarta'` across Hibernate & Promote | `3\|Asia/Jakarta` → `3\|Asia/Jakarta` → `5\|Asia/Jakarta`; `2` stmts + `2` GUCs rehydrated; **`0` drops** | `3\|Asia/Jakarta` → `3\|Asia/Jakarta` → `5\|Asia/Jakarta`; `2` stmts + `2` GUCs rehydrated; **`0` drops** |
| **J. VirtaX eBPF Isolation + Secret Stores + Auth** | Per-branch `egress: false` networks, `127.0.0.1:5432` positive control, Secret Store rotated passwords, Bearer API | **13/13 PASS** (lateral TCP & internet blocked, cross-branch password `28P01`, API `401`/`200`, `/api/sql` `403`) | **13/13 PASS** (lateral TCP & internet blocked, cross-branch password `28P01`, API `401`/`200`, `/api/sql` `403`) |
| **F. Live-Cluster OS `SIGKILL` Recovery** | Real `kill -9` mid-fork after `disk.copy` and `machine.create`, SQLite WAL `PRAGMA integrity_check` + `reconcile --apply` | **`2/2` clean** (`70 ms`, `454 ms` reconcile), WAL `ok/wal`, **`0` leaked** VMs/disks/points | **`2/2` clean** (`116 ms`, `442 ms` reconcile), WAL `ok/wal`, **`0` leaked** VMs/disks/points |
| **G. Wire-Level TLS Shadowing & `--shadow-gate`** | 4 concurrent `sslmode=require` clients replayed onto safe + broken candidates (`DROP COLUMN sku` + row mutation) | Safe `64` queries (`0` div, PASS, p95 `7.01` vs `32.49 ms`); broken `10`× `42703` + `10`× SHA-256 → **promote blocked**, primary untouched | Safe `64` queries (`0` div, PASS, p95 `18.37` vs `192.23 ms`); broken `10`× `42703` + `10`× SHA-256 → **promote blocked**, primary untouched |
| **H. `O(log N)` CoW Point Bisection** | 16 chronological VirtaX Points with silent corruption at `#11` | Isolated Point `#11` in **`4` forks** (`497–586 ms` each, **`3,156 ms` total**, `0` leaked VMs) | Isolated Point `#11` in **`4` forks** (`1,618–1,943 ms` each, **`8,369 ms` total**, `0` leaked VMs) |

## Micro-Benchmarks (`vxpg bench --runs 3`, `n = 3`)

Cached OCI image boot (`client.image.oci(...)` prefetched before timing, excluding registry pull), `docker.io/library/postgres:17-alpine` (1 vCPU, 512 MiB RAM).

| Operation | L1 KVM CI Median (`min–max`) | 2-Worker L3 KVM Median (`min–max`) |
|---|---:|---:|
| Cold OCI Postgres boot → ready | **`2,535 ms`** (`2,528–2,611`) | `20,118 ms` (`19,805–21,125`) |
| Warm pinned template → ready | **`483 ms`** (`444–625`) | `2,638 ms` (`2,485–2,741`) |
| Live Point capture (`CHECKPOINT` hook) | **`325 ms`** (`270–344`) | `1,196 ms` (`1,179–1,200`) |
| Idle template branch fork → ready | **`328 ms`** (`327–343`) | `3,309 ms` (`3,126–3,637`) |
| Hibernate (`CHECKPOINT` hook) | **`432 ms`** (`408–574`) | `1,939 ms` (`1,790–2,912`) |
| Wake (API → running) | **`320 ms`** (`307–356`) | `2,035 ms` (`1,170–2,402`) |
| Wake-on-Connect (`psql SELECT 1`) | **`522 ms`** (`509–568`) | `1,457 ms` (`1,398–1,567`) |

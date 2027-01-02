# `vxpg` Evidence Ledger (`4-Regime Headline` + `Exp A–R`)

Every measurement below comes verbatim from runtime-recorded JSON receipts generated on unmodified stock `virtax 0.1.30` (`rules 16`, zero VMM or kernel patches) in public GitHub Actions KVM CI and verified offline by `npm run verify:evidence` (`19` JSON receipts, `15` byte-for-byte `docs/` ↔ `site/` mirrors).

## Primary Unified 5/5 Green Public CI Run ([`53253909112`](https://github.com/gifarz/vxpg/actions/runs/53253909112) @ `86f9221`)

- **Environment:** GitHub Actions `ubuntu-26.04` L1 KVM (`Linux 7.0.0-1024-azure`, 4 vCPU, 15 GiB RAM)
- **Stock `virtax` build:** `0.1.30` (`dba406df9d07b3d9`, `rules 16`)
- **PostgreSQL:** `17.12` (`ghcr.io/gifarz/vxpg/pg17:86f9221125b7b398bf18541420ea3f6771099c2f`, compiled with `-Wall -Wextra -Werror`)
- **Companion Unit & Upstream PG17 Regression Run:** [`53253554897`](https://github.com/gifarz/vxpg/actions/runs/53253554897) (`73` TS + `29` Go/eBPF = `102` unit tests, `5/5` container negative controls, `15/15` official PG17 `pg_regress` tests + 8-client `pgbench` [`2,883 TPS`] with `37` concurrent `vxpg_scrub_shared_buffers()` calls and `0` `pg_amcheck` corruptions)

---

### 1. Cold Resident `128 MB` Headline Proof (`n = 10`, [`docs/proof-headline-0.1.30-ci.json`](proof-headline-0.1.30-ci.json), Job [`164922525190`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525190))

**Exact command:**
```bash
node dist/cli.js prove-headline --trials 10 --rows 80000 --memory 384 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:86f9221125b7b398bf18541420ea3f6771099c2f \
  --worker-mem-cmd "cat /proc/meminfo" --out /tmp/ci-headline-n10.json
```

#### Distribution Summary (`n = 10`, `data_checksums = on`, `80,000` rows, `128 MB` `shared_buffers`)

| Metric | Unfrozen Baseline (med `[p5–p95]`, min..max) | `VACUUM (FREEZE, ANALYZE)` (med `[p5–p95]`, min..max) | `vxpg_cow.so` (med `[p5–p95]`, min..max) |
|---|---:|---:|---:|
| Pre-capture scrub (`ms`) | `0` | `308.37` `[287.23–315.55]`, `286.43..316.26` | **`65.50`** `[60.02–149.73]`, `60.02..194.05` (**`4.71×` faster**) |
| Total `PrepareCapture` + `CHECKPOINT` (`ms`) | `140` | `444` `[431.05–484.60]`, `427..490` | **`246.5`** `[222.70–322.95]`, `220..363` |
| Fork 1st read-only `SELECT` (`ms`) | `4,112.24` `[3,914.38–4,311.88]`, `3,844.83..4,336.18` | `380.98` `[372.63–405.93]`, `368.69..416.10` | **`387.24`** `[379.01–396.32]`, `378.58..398.87` (**`10.62×` vs unfrozen**) |
| `pageinspect` `HEAP_XMIN_COMMITTED` before fork | `0 / 80,000` (all 10) | `80,000 / 80,000` (all 10) | **`80,000 / 80,000`** (all 10) |
| `EXPLAIN` / `pg_buffercache` dirtied after read | `5,715 / 5,715` (all 10) | `0 / 0` (all 10) | **`0 / 0`** (all 10) |
| Host `/dev/virtax-control` `HOLDS` `m_rows` dirty GPAs | `11,430` (`44.65 MiB`, all 10) | `0` (`0.00 MiB`, all 10) | **`0`** (`0.00 MiB`, all 10) |
| Host `HOLDS` `BufferBlocks` / `BufferDesc` dirty GPAs | `11,550` / `257` (`1.00 MiB`) | `98` / `257` (`1.00 MiB`) | **`98`** (`-99.2%`) / **`257`** (`1.00 MiB`, `0.78125%` floor) |
| Host VMM `smaps_rollup` `Private_Dirty` delta (`MiB`) | `+55.88` `[55.17–58.91]`, `55.05..60.60` | `+2.49` `[2.43–2.54]`, `2.39..2.55` | **`+2.42`** `[2.32–2.75]`, `2.31..2.88` (**`-95.7%`**, beats `VACUUM`) |
| `heap_shared_blks_read` / `pg_amcheck` errors | — | — | **`0` / `0` across all 10/10 trials** |

#### All 10 Raw Paired Trials (Zero Outliers Removed)

| Trial | Unfrozen `SELECT` (`ms`) | Unfrozen `HOLDS` `m_rows` (`pg`) | Unfrozen `Private_Dirty` (`MiB`) | `VACUUM` Scrub / `SELECT` (`ms`) | `VACUUM` `Private_Dirty` (`MiB`) | `vxpg_cow` Scrub / `SELECT` (`ms`) | `vxpg_cow` `HOLDS` `m_rows` / `BufferBlocks` (`pg`) | `vxpg_cow` `Private_Dirty` (`MiB`) | `pg_amcheck` |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `4,090.54` | `11,430` | `55.05` | `288.21` / `377.44` | `2.48` | `194.05` / `379.54` | `0` / `98` | `2.88` | `0` |
| 2 | `4,278.71` | `11,430` | `55.42` | `309.20` / `368.69` | `2.48` | `73.92` / `389.81` | `0` / `98` | `2.45` | `0` |
| 3 | `4,282.17` | `11,430` | `55.32` | `290.28` / `380.86` | `2.47` | `62.41` / `393.20` | `0` / `98` | `2.41` | `0` |
| 4 | `4,115.17` | `11,430` | `55.34` | `303.87` / `377.63` | `2.52` | `85.71` / `387.09` | `0` / `98` | `2.42` | `0` |
| 5 | `4,336.18` | `11,430` | `55.41` | `286.43` / `416.10` | `2.51` | `60.02` / `398.87` | `0` / `98` | `2.39` | `0` |
| 6 | `3,999.39` | `11,430` | `60.60` | `309.15` / `382.97` | `2.47` | `60.03` / `383.55` | `0` / `98` | `2.42` | `0` |
| 7 | `4,143.32` | `11,430` | `56.42` | `307.78` / `377.88` | `2.55` | `60.40` / `387.38` | `0` / `98` | `2.33` | `0` |
| 8 | `3,844.83` | `11,430` | `56.68` | `314.69` / `390.00` | `2.49` | `66.10` / `383.99` | `0` / `98` | `2.59` | `0` |
| 9 | `4,045.45` | `11,430` | `56.33` | `308.96` / `393.49` | `2.53` | `64.90` / `387.84` | `0` / `98` | `2.31` | `0` |
| 10 | `4,109.30` | `11,430` | `56.84` | `316.26` / `381.09` | `2.39` | `95.57` / `378.58` | `0` / `98` | `2.41` | `0` |

### 2. All 5 Live Negative Controls (`5/5` Caught in Job [`164922525190`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525190))

| Control | Fault GUC | Independent Oracle | Observed Result | Caught |
|---|---|---|---|---|
| `skip_hint_scrub` | `vxpg_cow.fault_skip_hint_scrub=on` | `pageinspect` + `pg_buffercache` + `EXPLAIN` + `HOLDS` | `pageinspect=0/80,000`, `dirtied=5,715`, `bcDirty=5,715`, `HOLDS m_rows=11,430 pg (44.65 MiB)` | **true** |
| `skip_vm_update` | `vxpg_cow.fault_skip_vm_update=on` | `pg_class.relallvisible` + `EXPLAIN (ANALYZE, BUFFERS)` | Broken: `relallvisible=0, isIos=false`; Healthy: `relallvisible=556, isIos=true, Heap Fetches=0` | **true** |
| `skip_posting_lists` | `vxpg_cow.fault_skip_posting_lists=on` | `pageinspect` `bt_page_items()` | Broken: `0` dead multi-TID posting tuples; Healthy: `5` dead multi-TID posting tuples | **true** |
| `skip_lsn_recheck` | `vxpg_cow.fault_skip_lsn_recheck=on` + `test_inject_lsn_race=on` | `PageGetLSN` lock-upgrade mismatch guard | Healthy: `vmSkippedLsnChanged=77, vmPagesSet=0`; Broken: `vmSkippedLsnChanged=0, vmPagesSet=77` | **true** |
| `skip_atfork_reseed` | `vxpg_cow.fault_skip_atfork_reseed=on` | Seeded `random()` collision + live fork `localCryptoEpoch` | Broken collided (`0.742944875302392 == 0.742944875302392`), fork `localCryptoEpoch=0 < forkEpoch=8`; Healthy diverged (`0.94010... != 0.82714...`) | **true** |

---

### 3. Large-Scale Cold Resident `2 GiB / 1M` Rows (`n = 3`, [`docs/proof-headline-scale2g-0.1.30-ci.json`](proof-headline-scale2g-0.1.30-ci.json), Job [`164922525190`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525190))

Config: `n = 3` paired trials, `1,000,000` rows (`558.04 MiB` heap), `2 GiB shared_buffers`, `2,816 MiB` guest RAM (below x86-64 `3 GiB` PCI MMIO hole), `2 vCPU`, `4 GiB` `pgdata` disk, `data_checksums = on`.

| Mode (`n = 3`, `1M` rows, `2 GiB` `shared_buffers`) | Pre-Capture Scrub (med `[min..max]`) | Fork 1st `SELECT` (med `[min..max]`) | `pageinspect` Hinted | Host `HOLDS` `m_rows` / `BufferDesc` | VMM `Private_Dirty` Delta | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `30,757.6 ms` `[30,050..30,904]` | `0 / 1,000,000` (3/3) | `142,858 pg` (`558.04 MiB`) / `4,097 pg` (`16.00 MiB`) | `+651.47 MiB` `[638.62..653.41]` | — |
| `VACUUM (FREEZE, ANALYZE)` | `563.3 ms` `[561..585]` | `2,726.2 ms` `[2,650..2,760]` | `1,000,000 / 1,000,000` (3/3) | `0 pg` (`0.00 MiB`) / `4,097 pg` (`16.00 MiB`) | `+30.62 MiB` `[30.40..30.80]` | — |
| **`vxpg_cow.so`** | **`467.2 ms` `[429..474]` (`1.21×`, `0` reads)** | **`2,745.6 ms` `[2,714..2,756]` (`11.20×` vs unfrozen)** | **`1,000,000 / 1,000,000` (3/3)** | **`0 pg` (`0.00 MiB`) / `4,097 pg` (`16.004 MiB` exact `0.78125%` floor)** | **`+30.58 MiB` `[30.35..31.23]` (`-95.3%`, beats `VACUUM`)** | **`0` errors (3/3)** |

---

### 4. Killer Regime A — Partially-Resident `1.2 GiB` Table / `256 MB` `shared_buffers` (`n = 3`, [`docs/proof-partial-resident-0.1.30-ci.json`](proof-partial-resident-0.1.30-ci.json), Job [`164922525005`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525005))

Config: `2,100,000` total rows (`1,217.19 MiB` table; `1.84M` cold rows checkpointed on `6 GiB` `pgdata` disk, `260k` hot rows resident in `256 MB` `shared_buffers`), `2 vCPU`, `2,048 MiB` RAM, `data_checksums = on`.

| Mode (`n = 3`, `1,217.19 MiB` table / `256 MB` `shared_buffers`) | Scrub (med `[min..max]`) | Total `PrepareCapture` | `heap_blks_read` During Scrub | Hot Cache Retained | Fork Hot `SELECT` | Host `HOLDS` `m_rows` | VMM `Private_Dirty` | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `329 ms` | `0` | `100%` | `5,527.8 ms` | `37,143 pg` (`145.09 MiB`) | `+190.45 MiB` | — |
| `VACUUM (FREEZE, ANALYZE)` | `12,348.3 ms` `[12,213..13,776]` | `17,260 ms` | `157,697` reads | `100%` | `587.4 ms` | `0 pg` (`0.00 MiB`) | `+12.66 MiB` | — |
| **`vxpg_cow.so`** | **`92.0 ms` `[90.0..92.5]` (`134.23×` faster)** | **`319 ms` (`54.1×`)** | **`0` reads** | **`100%`** | **`965.9 ms` (`5.72×` vs unfrozen)** | **`0 pg` (`0.00 MiB`, 3/3)** | **`+34.28 MiB` (`-82.0%`)** | **`0` errors (3/3)** |

---

### 5. Killer Regime B — Incremental `1%` Delta Re-Branching (`n = 5`, [`docs/proof-incremental-0.1.30-ci.json`](proof-incremental-0.1.30-ci.json), Job [`164922525005`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525005))

Config: `1,000,000` rows settled at `Point 1`, followed by `1%` delta (`5,000 UPDATE` + `5,000 INSERT`) before `Point 2`, `1,024 MB` `shared_buffers`, `2,560 MiB` RAM, `data_checksums = on`. Demonstrates both `O(1)` `PageIsAllVisible` skipping (`71,171` pages) and pre-capture `heap_page_prune_opt()` eliminating PostgreSQL 17's second read-only CoW mutation (`358 → 0` dirtied blocks).

| Mode (`n = 5`, `1M` base + `1%` delta) | Scrub (med `[min..max]`) | Total `PrepareCapture` | `already_all_visible` Skipped | `heap_blks_read` | Fork `SELECT` | `EXPLAIN` Dirtied | Host `HOLDS` `m_rows` | VMM `Private_Dirty` | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `165 ms` | — | `0` | `2,319.3 ms` | `1,073` | `2,145 pg` (`8.38 MiB`) | `+50.00 MiB` | — |
| `VACUUM (FREEZE, ANALYZE)` | `23,239.9 ms` `[21,494..25,836]` | `27,319 ms` | — | — | `2,044.9 ms` | `0` | `0 pg` (`0.00 MiB`) | `+30.48 MiB` | — |
| **`vxpg_cow.so`** | **`286.7 ms` `[276.2..290.9]` (`81.05×` faster)** | **`481 ms` (`56.8×`)** | **`71,171` pages (`O(1)`)** | **`0` reads** | **`2,046.6 ms`** | **`0` (5/5)** | **`0 pg` (`0.00 MiB`, 5/5)** | **`+30.88 MiB`** | **`0` errors (5/5)** |

---

### 6. Platform Suite (`Exp A–R`) — Same 5/5 Green Run [`53253909112`](https://github.com/gifarz/vxpg/actions/runs/53253909112)

| Experiment | Artifact | Key Measured Results (Run `53253909112`, Stock `virtax 0.1.30`, `rules 16`) |
|---|---|---|
| **Bench (`n=3`)** | [`bench-results-virtax-0.1.30-ci-l1.json`](bench-results-virtax-0.1.30-ci-l1.json) | Cold `2,233 ms`, Warm `461 ms` (`4.84×`), Capture `252 ms`, Idle Fork `410 ms`, Hibernate `412 ms`, Wake `291 ms`, Wake-on-Connect `496 ms` |
| **Exp A (Under-load fork)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `38/38` invariants, `68` txns / `0` failed, `3.92×` median (`3.37×` ratio) vs `pg_dump`/`pg_restore`; `terminatedBackends>=1`, `droppedReplicationSlots=1`, `disabledSubscriptions=1`, uncommitted parent txn isolated |
| **Exp B (Warm `shared_buffers`)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | Warm 1st query `111.90 ms` vs cold `354.63 ms` (`3.17×`, `0` vs `4,666` shared reads); repeat queries `11.26 ms` warm vs `10.26 ms` cold (first-query-only gain) |
| **Exp C (4-branch density)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `80.9%` idle / `90.3%` post-identical-scan RAM savings |
| **Exp D (`PrepareCapture` A/B)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | In-hook latency cut `561 ms → 28 ms` (`20.04×`, `-95.0%`) |
| **Exp E & K (TLS + Extended Query)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `4/4` TLS `Parse`/`Bind` + `SET` sessions survive Hibernate → Wake → Promote (`2,546 ms`), `0` drops, `CancelRequest` `49 ms` |
| **Exp F (Live OS `SIGKILL`)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `3/3` live `SIGKILL` scenarios reconciled via SQLite WAL (`18 / 124 / 189 ms`), `0` leaked machines/disks/points/secrets |
| **Exp G (TLS Shadow Gate)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | Safe candidate `64` queries PASS; broken candidate (`10× 42703` + DataRow SHA-256 diff) blocked before promote, primary untouched |
| **Exp H (`O(log N)` Point Bisect)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | Culprit `#11/16` isolated in `4` CoW forks, `0` leaked VMs |
| **Exp I (Hint-bit A/B)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `-95.6%` VMM `Private_Dirty`, `6.52×` faster scan (`2,360.8 ms → 361.9 ms`) |
| **Exp J (Isolation & Auth)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `13/13` checks PASS: per-branch `egress=false` networks, cross-branch TCP & internet blocked, Secret Store password rotation, Bearer auth, `/api/sql` `403` |
| **Exp M v5 (`vxpg_cow` + eBPF + Compact)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `m_rows` `HOLDS` `11,430 → 0`; `n=5` scrub `76.02` vs `301.99 ms` (`3.97×`); `32MB/appdb`: `3,043/5,358` blks, `9` evicted skipped (`0` reads), `VM=2,661`, `relallvisible=1,072` (`IOS=0`), `postingListsHinted=17`, `opensslReseeds=7`, `10/10` SCRAM (`0` coll.), `softDirtySupported=false` (honest `null`s); Netlink `776` ev / `70` att, `169.254` `403` `5/5`, `TCX_DROP +7`, `0` PG RSTs across `73` TAPs / `596` pkts; `pg_basebackup` `58→1→65` in `4,180 ms` (`29→4` layers, `work_mem=17MB`, `/*+ vxpg_fork */` `1,220 ms`) |
| **Exp N (50-Branch `put_away`)** | [`proof-density50-virtax-0.1.30-ci-l1.json`](proof-density50-virtax-0.1.30-ci-l1.json) | `50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM, `keep=2200MiB`, `put_away=25GiB`, `overcommit=2.0`): `HELD RAM = 2,160.40 MiB` (`43.21 MiB/br`, `11.85×` dedup, `91.6%` saved) + `1,550.54 MiB` `put_away` |
| **Exp L (2-Worker `move` + `kill -9`)** | [`proof-exp-l-2worker-ci-0.1.30.json`](proof-exp-l-2worker-ci-0.1.30.json) | `5× move` `779 ms` med (`367–848 ms`, `21` move txns); `3×` mid-write real OS `kill -9 virtax-vmm` (`pid=5775/6021/5882`, 4 active TLS writers): `4,263 ms` med (`4,174–4,677 ms`, `0–1 ms` proxy overhead), `155/155` post-Point commits (`0` lost, `0` drops), `100%` auto-rearm, `8/8` eBPF persisted, `amcheck=0`, `2× ABI v2` |
| **Exp O (Hibernated Burst eBPF Gate)** | [`proof-ebpf-hibernate-gate-0.1.30-ci.json`](proof-ebpf-hibernate-gate-0.1.30-ci.json) | Real hibernated PG17 VM (`318 ms` hibernate, zero proxy in TCP path): `5/5` RFC 7323 keepalive ACKs, `4,133 B` burst captured (`13.4 ms` detect), `2` frames replayed via `AF_PACKET`, `791.06 ms` wake query on exact port `33120 → 33120` |
| **Exp P (Live `xmin`-CAS Merge)** | [`proof-live-merge-0.1.30-ci.json`](proof-live-merge-0.1.30-ci.json) | `0→0` main slots, `WRITE_WRITE` + `INSERT` aborted (`0` target writes), throwaway CoW rehearsal `977 ms` (`amcheck=0` / 2 idx), atomic `xmin`-CAS apply `133 ms` (`26` guarded ops, `50/50` main writes kept), `40001` race aborted, `0` leaks |
| **Exp Q (In-Flight `COPY` Rescue)** | [`proof-copy-rescue-0.1.30-ci.json`](proof-copy-rescue-0.1.30-ci.json) | `40,000/40,000` rows (`13,104` pre + `26,896` spliced on same open TLS socket), row-`N` SHA-256 + full MD5 verified, `ALTER TABLE` committed in `1,446 ms` (`fork=1,317 ms`), `0` leaked forks |
| **Exp R (Fork-Fenced S3 WAL DR)** | [`proof-archive-dr-0.1.30-ci.json`](proof-archive-dr-0.1.30-ci.json) | `3,041 KiB` basebackup (SHA-256 verified) + `5` WAL segments (`7` vault PUTs), L1 guest hook fence + L2 kernel eBPF `+5` `TCX_DROP`s (`0` poison), fresh-cluster DR PITR in `2,906 ms`, `150/150` pre+post-backup rows (sum `200,500`), `amcheck=0` |

---

## Appendix: Archived Historical Receipts (Separately Preserved, Not Mixed Into Headline)

All earlier-release reference receipts remain verified offline by `npm run verify:evidence` for longitudinal auditability and are kept separate from Run `53253909112`:

- `docs/proof-headline-0.1.27-ci.json` (Run `52847739691` @ `a1c5052`): `n=10` on `0.1.27` (`11,430 → 0` GPAs, `211.5 ms` vs `756.0 ms` `3.57×`, `480.7` vs `4,280.4 ms` `8.90×`, `5/5` NCs).
- `docs/proof-density50-virtax-0.1.27-keep1850-ci.json` (Run `52723810954` @ `b0203ca`, `keep=1850MiB`): `50/50` branches → `1,820.96 MiB` RAM (`14.06×` dedup) + `1,791.75 MiB` `put_away`.
- `docs/proof-exp-l-2worker-ci-0.1.27-fast.json` (Run `52723810954` @ `b0203ca`): `5× move` `667 ms`, `3× kill -9` `680 ms` med (`621–706 ms`), `191/191` commits.
- `docs/proof-density50-virtax-0.1.24-ci-l1.json` (Run `52197367008`): `50/50` branches on `0.1.24` (`13.07×` dedup, `put_away=0 MiB`).
- `docs/proof-exp-l-2worker-0.1.24.json` (`0.1.24` high-`n` torture): `100× live move` (`386 ms` med) + `20×` `wal-disk` RPO=0 failover (`19.5 s` med), `8` TLS writers, `854` txns (`0` lost).
- `docs/proof-virtax-0.1.21.json` & `docs/bench-results-virtax-0.1.21-l3.json` (`0.1.21` 2-worker 450k-row / 12-branch suite).

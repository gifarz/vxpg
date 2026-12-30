# Live Proof Suite Results (`Headline n = 10` + `Exp A–R`)

> See [`docs/EVIDENCE.md`](EVIDENCE.md) for the complete 10-trial raw headline table, 5/5 negative controls, and upstream PostgreSQL 17 `pg_regress` + `pgbench` oracle breakdown.

All live proofs are recorded directly against unmodified stock `virtax 0.1.27` (`rules 15`) in **4/4 GREEN public GitHub Actions Run [`52847739691`](https://github.com/gifarz/vxpg/actions/runs/52847739691)** (`a1c5052`, `8m 45s` total wall time):

1. **Job 1 — Pre-Registered `n = 10` Headline Proof + 5 Live Negative Controls (`8m 11s`, Job [`163597317187`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597317187)):** [`docs/proof-headline-0.1.27-ci.json`](proof-headline-0.1.27-ci.json) (`data_checksums = on`, `80,000` rows, `128 MB` `shared_buffers`: host `HOLDS` `m_rows` dirty GPAs `11,430 → 0` [`44.65 → 0.00 MiB`] on 10/10 trials, `BufferBlocks` `11,442 → 6` [`-99.9%`], scrub `211.5 ms` [`p5 207.4 – p95 235.9`] vs `VACUUM FREEZE` `756.0 ms` [`3.57×` faster, `0` disk reads], fork first `SELECT` `480.7 ms` vs `4,280.4 ms` [`8.90×`], `Private_Dirty` `+5.64` vs `+55.58 MiB` [`-89.9%`], `pageinspect` `0 → 80,000`, `pg_buffercache` `5,715 → 0`, `pg_amcheck = 0` across 10/10 forks, and **5/5 deliberate negative controls caught**).
2. **Job 2 — Full L1 KVM Suite (`Exp A–K`, `M v5`, Burst `O`, Merge `P`, `COPY` Rescue `Q`, S3 DR `R`, `8m 45s`, Job [`163597317467`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597317467)):** [`docs/proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json), [`docs/bench-results-virtax-0.1.27-ci-l1.json`](bench-results-virtax-0.1.27-ci-l1.json), [`docs/proof-ebpf-hibernate-gate-0.1.27-ci.json`](proof-ebpf-hibernate-gate-0.1.27-ci.json), [`docs/proof-live-merge-0.1.27-ci.json`](proof-live-merge-0.1.27-ci.json), [`docs/proof-copy-rescue-0.1.27-ci.json`](proof-copy-rescue-0.1.27-ci.json), [`docs/proof-archive-dr-0.1.27-ci.json`](proof-archive-dr-0.1.27-ci.json).
3. **Job 3 — 50-Branch Warm CoW Density + Active `put_away` (`5m 36s`, Job [`163597317132`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597317132)):** [`docs/proof-density50-virtax-0.1.27-ci-l1.json`](proof-density50-virtax-0.1.27-ci-l1.json) (`50/50` branches = `25.6 GiB` virtual on `15 GiB` RAM, `HELD RAM = 2,181.66 MiB`, `43.63 MiB/br`, `11.73×` dedup, `91.5%` saved, `1,547.14 MiB` `put_away`).
4. **Job 4 — 2-Worker NVMe-oF TCP `move()` + Mid-Write `kill -9` RPO = 0 (`6m 08s`, Job [`163597316671`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597316671)):** [`docs/proof-exp-l-2worker-ci-0.1.27.json`](proof-exp-l-2worker-ci-0.1.27.json) (`5× move 375 ms med [313–685]`, `3×` real `kill -9 virtax-vmm` `1,204 ms med [1,202–1,301]`, `3–20 ms` detect, `0–1 ms` proxy overhead, `157/157` post-Point commits, `0` lost/drops, `100%` auto-rearm, `8/8` eBPF persisted, `amcheck = 0`).

Run `npm run verify:evidence` to verify all **15** committed receipts and **12** byte-for-byte `docs/` ↔ `site/` mirrors offline.

## Micro-Benchmarks (`vxpg bench --runs 3`, `n = 3`, Run `52847739691`)

| Operation | L1 KVM CI (`0.1.27`, `rules 15`, `a1c5052`) Median (`min–max`) |
|---|---:|
| Cold OCI Postgres boot → ready | `2,169 ms` (`2,155–2,616`) |
| Warm pinned template → ready | `414 ms` (`405–433`) |
| Live Point capture (`CHECKPOINT` hook) | `278 ms` (`272–302`) |
| Idle template branch fork → ready | `393 ms` (`390–433`) |
| Hibernate (`CHECKPOINT` hook) | `423 ms` (`414–482`) |
| Wake (API → running) | `283 ms` (`277–311`) |
| Wake-on-Connect (`psql SELECT 1`) | `424 ms` (`415–465`) |

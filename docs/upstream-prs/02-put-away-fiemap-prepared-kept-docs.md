# Upstream PR Draft 02 — Document & Improve Diagnostics for `put_away` FIEMAP `Prepared::Kept` vs `Remade::Unwritten` on First Worker Start

- **Target repository:** `boxd-sh/virtax`
- **Filed upstream (per `CONTRIBUTING.md` "Issues, not pull requests"):** [`boxd-sh/virtax#3078`](https://github.com/boxd-sh/virtax/issues/3078) — **confirmed by `laurci`**, queued for the release after `0.1.27` (worker upfront `why` log + `virtax-install up` wait on active put-away write + docs)
- **Target area:** `worker/bin/src/away.rs` + `virtax-install` / `put_away` operator documentation
- **Kind:** Operator documentation + actionable startup log diagnostic
- **Observed on:** `virtax 0.1.26` (rules 14) on Ubuntu 26.04 (`7.0.0-1024-azure`, Standard SSD)

## Summary & Minimal Reproducer

In `virtax 0.1.26`, `worker/bin/src/away.rs` rejects `tmpfs`/`ramfs` backing (`#2940`) and validates via `FS_IOC_FIEMAP` that every extent of the configured `put_away` file is physically written before opening it. If an operator pre-creates the file with `fallocate` (unwritten extents) or lets the worker create a large file (e.g., `size = "25GiB"`, `keep = "1850MiB"`, `overcommit = 2.0`), `away::prepared()` enters `Remade::Unwritten` and synchronously zero-writes the entire file on first startup.

On cloud block storage (such as Azure Standard SSD on GitHub Actions `ubuntu-26.04` runners, ~120–200 MB/s sustained sequential write), zero-writing `25 GiB` takes ~130–200 s — exceeding `virtax-install up`'s 120-second worker readiness wait, even though the worker is making steady progress rather than hung.

### Reproducer

```bash
# 1. Configure [worker.memory.put_away] path="/var/lib/virtax/put-away" size="25GiB" keep="1850MiB"
# 2. Pre-create with fallocate (unwritten FIEMAP extents) or omit file:
sudo fallocate -l 25G /var/lib/virtax/put-away
# 3. Run virtax-install up -> worker enters Remade::Unwritten and zero-fills 25 GiB synchronously,
#    tripping virtax-install's 120s health wait on <215 MB/s disks.
```

### Verified Operator Workaround (`Prepared::Kept` in `< 10 ms`)

```bash
sudo dd if=/dev/zero of=/var/lib/virtax/put-away bs=16M count=1600 status=progress conv=fsync
sudo chmod 0600 /var/lib/virtax/put-away
# Next virtax-worker start verifies FIEMAP extents as Prepared::Kept in < 10 ms.
```

## Proposed Upstream Improvements

1. **Startup progress log in `worker/bin/src/away.rs`:** When `Remade::Unwritten` (or fresh file creation) begins zero-filling a `put_away` file larger than 1 GiB, emit a single structured `INFO` log line stating the size being zero-filled and suggesting pre-zeroing with `dd ... conv=fsync` for faster restarts / `Prepared::Kept`.
2. **`virtax-install` / `put_away` docs note:** Explicitly document that `fallocate` creates unwritten FIEMAP extents (which `away::prepared()` intentionally rewrites), and show the `dd if=/dev/zero ... conv=fsync` command for operators sizing multi-tens-of-GiB `put_away` files alongside `overcommit > 1.0`.

## Live Evidence

- Verified on stock `virtax 0.1.26` (`rules = 14`): with `/var/lib/virtax/put-away` pre-zeroed (`25 GiB`, `keep = 1850MiB`, `overcommit = 2.0`), `virtax-worker` opened the file via `Prepared::Kept` in `< 10 ms` and ran 50 live 512 MiB PostgreSQL 17 microVMs (`25.6 GiB` virtual on `15 GiB` host RAM) with `1,824.79 MiB` `Held.in_memory` and `1,864.53 MiB` genuinely paged into `put_away` (`Held.put_away`).

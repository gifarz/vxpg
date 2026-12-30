# Upstream PR Draft 01 — Document `Listed.held` / `Listed.away` Unit Convention (4 KiB Pages vs Bytes) in `worker/kernel/src/abi.rs`

- **Target repository:** `boxd-sh/virtax`
- **Filed upstream (per `CONTRIBUTING.md` "Issues, not pull requests"):** [`boxd-sh/virtax#3077`](https://github.com/boxd-sh/virtax/issues/3077) — **confirmed by `laurci`**, queued for the release after `0.1.27` (noting `/dev/virtax-control` is the worker's internal ABI-versioned interface)
- **Target files:** `worker/kernel/src/abi.rs` and `worker/kernel/zig/abi.zig`
- **Kind:** Documentation / ABI contract clarification (zero runtime behavior change)
- **Observed on:** `virtax 0.1.24` – `0.1.26` (ABI v2, rules 14)

## Motivation

While implementing third-party Go ioctl bindings for `/dev/virtax-control` (`services/ebpf/virtax_control_linux.go` in `vxpg`), we noticed an easy-to-miss unit difference across the two memory-accounting structs in `worker/kernel/src/abi.rs`:

- `Held` (`ioctl` `HELD`, `_IOWR('x', 12, 40)`): `in_memory`, `put_away`, and `room` are returned in **bytes**.
- `Listed` (`ioctl` `REGIONS`, `_IOWR('x', 16, 40)`): `size` is returned in **bytes**, whereas `held` and `away` are returned in **4 KiB pages** (and scaled via `entry.held * PAGE` / `entry.away * PAGE` inside `worker/kernel/src/control.rs`).

Because `Listed.size`, `Listed.held`, and `Listed.away` are adjacent `u64` fields, any external tool consuming `/dev/virtax-control` directly without reading `worker/kernel/src/control.rs` can easily under-report per-region memory by 4096× (or divide bytes by pages when computing deduplication ratios).

## Proposed Diff (`worker/kernel/src/abi.rs`)

```diff
 /// One region entry returned by `REGIONS`.
 #[repr(C)]
 pub struct Listed {
     pub region: [u8; NAME],
     pub own: [u8; NAME],
     pub memory: [u8; NAME],
+    /// Virtual region size in bytes.
     pub size: u64,
+    /// Pages currently held in RAM for `own` layer (in 4 KiB pages, NOT bytes; multiply by 4096 for bytes).
     pub held: u64,
+    /// Pages currently paged out to `put_away` for `own` layer (in 4 KiB pages, NOT bytes; multiply by 4096 for bytes).
     pub away: u64,
     pub taken: u32,
     pub mapped: u32,
 }
```

*(Note: `Held.in_memory`, `Held.put_away`, and `Held.room` can similarly carry explicit `/// ... in bytes.` doc comments so every field in `abi.rs` states its unit explicitly.)*

## Verification

- No ABI layout, ioctl number, or runtime behavior changes (`size_of::<Listed>() == 224`, `size_of::<Held>() == 40`).
- Verified against live `virtax 0.1.26` ABI v2 (`rules = 14`) across 50 concurrent 512 MiB PostgreSQL 17 microVMs (`25,600 MiB` virtual, `1,824.79 MiB` `Held.in_memory`, `1,864.53 MiB` `Held.put_away`).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "virtax";
import { reconcileCluster } from "../src/reconcile.js";
import { StateStore } from "../src/store.js";
import { compactBranch, forkBranch, VIRTAX_MOST_COW_LAYERS } from "../src/virtax.js";

/**
 * Simulates virtax_host.ko's hard MOST_LAYERS=64 CoW chain depth ceiling
 * (worker/kernel/src/abi.rs) so we can verify both the guard error when autoCompact=false
 * and seamless 65-generation continuation when automatic lineage compaction is enabled.
 */
function makeDepthEnforcingClient() {
  let seq = 1;
  const machineDepth = new Map<string, number>();
  const pointDepth = new Map<string, number>();
  const diskDepth = new Map<string, number>();
  const machines = new Map<
    string,
    { id: string; name: string; phase: string; devices?: Array<Record<string, unknown>>; labels?: Record<string, string>; tags?: string[] }
  >();
  const points = new Map<string, { id: string; name: string; phase: string; bootDiskId: string; disks: { boot: string } }>();
  const disks = new Map<string, { id: string; name: string; frozen: boolean }>();
  const networks = new Map<string, { id: string; name: string }>();
  const basebackupCommandsSeen: string[] = [];
  const addedNets: Array<{ machineId: string; network: string }> = [];
  const removedDevices: Array<{ machineId: string; name: string }> = [];
  let maxObservedKernelDepth = 0;

  // Seed clean base disk & initial template depth=1
  diskDepth.set("dsk_base_clean", 1);
  machineDepth.set("mch_gen_0", 1);
  machines.set("mch_gen_0", {
    id: "mch_gen_0",
    name: "vxpg-gen-0",
    phase: "running",
    devices: [{ kind: "net", name: "eth0", network: "net_shared", ip: "10.77.0.2", egress: false }],
    labels: { "vxpg.branch": "gen-0" },
    tags: ["vxpg"],
  });

  const enc = new TextEncoder();

  const client = {
    machine: {
      async get(id: string) {
        const m = machines.get(id);
        if (!m) throw new Error(`missing machine ${id}`);
        return m;
      },
      async list() {
        return Array.from(machines.values());
      },
      async capture(id: string, opts?: { name?: string }) {
        const cur = machineDepth.get(id) ?? 1;
        const next = cur + 1;
        if (next > VIRTAX_MOST_COW_LAYERS) {
          throw new Error(`virtax_host.ko Unencodable::Deep: layer depth ${next} exceeds MOST_LAYERS=${VIRTAX_MOST_COW_LAYERS}`);
        }
        if (next > maxObservedKernelDepth) maxObservedKernelDepth = next;
        const pid = `pnt_${seq++}`;
        const did = `dsk_pt_${seq++}`;
        pointDepth.set(pid, next);
        diskDepth.set(did, next);
        machineDepth.set(id, next);
        const pt = { id: pid, name: opts?.name ?? pid, phase: "ready", bootDiskId: did, disks: { boot: did } };
        points.set(pid, pt);
        return { arrived: pt, ...pt };
      },
      async create(opts: {
        name: string;
        from: { kind?: string; pointId?: string; disk?: string };
        command?: string[];
        devices?: Array<Record<string, unknown>>;
        labels?: Record<string, string>;
        tags?: string[];
      }) {
        const depth = opts.from?.kind === "oci" ? 1 : (diskDepth.get(opts.from?.disk ?? "") ?? 1);
        if (depth > VIRTAX_MOST_COW_LAYERS) {
          throw new Error(`virtax_host.ko Unencodable::Deep: depth ${depth} > ${VIRTAX_MOST_COW_LAYERS}`);
        }
        if (depth > maxObservedKernelDepth) maxObservedKernelDepth = depth;
        const id = `mch_${seq++}`;
        machineDepth.set(id, depth);
        if (opts.command?.join(" ").includes("pg_basebackup")) {
          basebackupCommandsSeen.push(opts.command.join(" "));
        }
        const m = { id, name: opts.name, phase: "running", devices: opts.devices ?? [], labels: opts.labels, tags: opts.tags };
        machines.set(id, m);
        return { arrived: m, ...m };
      },
      async addNet(id: string, opts: { network: string; egress?: boolean }) {
        const m = machines.get(id);
        if (!m) throw new Error(`missing machine ${id}`);
        const dev = { kind: "net", name: "net1", network: opts.network, ip: "10.77.0.5", egress: opts.egress ?? false };
        addedNets.push({ machineId: id, network: opts.network });
        return { ...m, devices: [dev] };
      },
      async removeDevice(id: string, name: string) {
        removedDevices.push({ machineId: id, name });
        return machines.get(id);
      },
      async stop(id: string) {
        const m = machines.get(id);
        if (m) m.phase = "stopped";
        return { arrived: m };
      },
      async remove(id: string) {
        machines.delete(id);
        machineDepth.delete(id);
      },
      async exec(_id: string, cmd: string[]) {
        const joined = cmd.join(" ");
        if (joined.includes("pg_database")) {
          return { code: 0, output: enc.encode("postgres\nappdb\n"), errors: new Uint8Array() };
        }
        if (joined.includes("pg_dump")) {
          return { code: 0, output: enc.encode("-- logical dump\nSELECT 1;\n"), errors: new Uint8Array() };
        }
        return { code: 0, output: enc.encode("0/1A00000\n"), errors: new Uint8Array() };
      },
      device: {
        net(cfg: Record<string, unknown>) {
          return { kind: "net", ip: "10.77.0.5", ...cfg };
        },
      },
    },
    disk: {
      async copy(srcId: string, opts?: { name?: string }) {
        const id = `dsk_cp_${seq++}`;
        diskDepth.set(id, diskDepth.get(srcId) ?? 1);
        const d = { id, name: opts?.name ?? id, frozen: false };
        disks.set(id, d);
        return d;
      },
      async list() {
        return [];
      },
      async remove(id: string) {
        disks.delete(id);
      },
    },
    image: {
      async oci(refOrDisk: string) {
        return { kind: "oci", disk: refOrDisk };
      },
      async point(pt: { id: string }, opts?: { disk?: string }) {
        return { kind: "point", pointId: pt.id, disk: opts?.disk };
      },
    },
    point: {
      async list() {
        return Array.from(points.values());
      },
      async remove(id: string) {
        points.delete(id);
      },
    },
    network: {
      async create(opts?: { name?: string }) {
        const id = `net_${seq++}`;
        const n = { id, name: opts?.name ?? id };
        networks.set(id, n);
        return n;
      },
      async list() {
        return Array.from(networks.values());
      },
      async members(id: string) {
        return addedNets.filter((a) => a.network === id).map((a) => ({ machine: a.machineId, net: "net1", ip: "10.77.0.5", mac: "52:54:00:00:00:05" }));
      },
      async remove(id: string) {
        networks.delete(id);
      },
    },
  } as unknown as Client;

  return {
    client,
    machines,
    machineDepth,
    basebackupCommandsSeen,
    addedNets,
    removedDevices,
    getMaxObservedKernelDepth: () => maxObservedKernelDepth,
  };
}

describe("64-Layer Virtax CoW Ceiling Guard & Lineage Compaction (vxpg compact)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    StateStore.closeAll();
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function createStore(): StateStore {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-compact-"));
    dirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    const now = new Date().toISOString();
    store.setTemplate({
      networkId: "net_tpl",
      baseDiskId: "dsk_base_clean",
      pointId: "pnt_tpl",
      pointDiskId: "dsk_base_clean",
      image: "ghcr.io/gifarz/vxpg/pg17:latest",
      cpus: 1,
      memoryMiB: 512,
      password: "vxpg",
      pinned: true,
      guestServiceEnabled: false,
      createdAt: now,
      coldBootMs: 2500,
      captureMs: 300,
    });
    store.upsertBranch({
      name: "gen-0",
      machineId: "mch_gen_0",
      networkId: "net_tpl",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cowDepth: 1,
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });
    return store;
  }

  it("refuses depth >= 64 cleanly when autoCompact=false and compacts a 65-generation chain transparently back to depth 1", async () => {
    const mock = makeDepthEnforcingClient();
    const store = createStore();

    // 1. Verify guard catches depth 64 when autoCompact is disabled.
    const deepBranch = store.requireBranch("gen-0");
    deepBranch.cowDepth = 63;
    store.upsertBranch(deepBranch);
    await expect(
      forkBranch(mock.client, store, "gen-0", "blocked-64", { autoCompact: false, isolateNetwork: false }),
    ).rejects.toThrow(/MOST_LAYERS=64/);

    // Reset gen-0 back to depth 1 and run a real 65-generation sequential fork chain!
    deepBranch.cowDepth = 1;
    store.upsertBranch(deepBranch);

    let autoCompactions = 0;
    let prev = "gen-0";
    for (let g = 1; g <= 65; g++) {
      const next = `gen-${g}`;
      const res = await forkBranch(mock.client, store, prev, next, {
        isolateNetwork: false,
        autoCompact: true,
        compactThreshold: 60,
      });
      if (res.autoCompactedParent) {
        autoCompactions++;
      }
      prev = next;
    }

    // Must have automatically compacted before hitting virtax_host.ko's MOST_LAYERS=64 ceiling!
    expect(autoCompactions).toBeGreaterThanOrEqual(1);
    expect(mock.getMaxObservedKernelDepth()).toBeLessThanOrEqual(VIRTAX_MOST_COW_LAYERS);

    const gen65 = store.requireBranch("gen-65");
    expect(gen65.cowDepth).toBeLessThan(15); // Reset cleanly after compaction at generation 59/60!

    // Explicit manual compaction on gen-65 resets it back to cowDepth=1 via VM-to-VM binary pg_basebackup
    // (over the branch's isolated single-NIC virtax network, zero bytes through Node.js).
    const cmp = await compactBranch(mock.client, store, "gen-65", { captureSafetyPoint: true });
    expect(cmp.newCowDepth).toBe(1);
    expect(cmp.compactionMethod).toBe("pg_basebackup-vm2vm");
    expect(mock.basebackupCommandsSeen.length).toBeGreaterThanOrEqual(2);
    expect(mock.basebackupCommandsSeen[0]).toContain("pg_basebackup -w -h \"$VXPG_SRC_IP\"");
    expect(cmp.databasesCopied).toEqual(["postgres", "appdb"]);
    expect(store.requireBranch("gen-65").cowDepth).toBe(1);
    expect(store.requireBranch("gen-65").lastCompactedAt).toBeTruthy();

    // SQLite WAL integrity & zero pending ops / orphans after 65 generations + compaction.
    expect(store.checkIntegrity()).toEqual({ ok: true, integrity: "ok", journalMode: "wal" });
    expect(store.listPendingOps()).toHaveLength(0);
    const rec = await reconcileCluster(mock.client, store, { apply: false });
    expect(rec.summary.orphanMachines).toBe(0);
    expect(rec.summary.pendingOps).toBe(0);
  });
});

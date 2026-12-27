import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "virtax";
import { bisectPoints, formatBisectReport } from "../src/bisect.js";
import { StateStore } from "../src/store.js";

function makeBisectMockClient(badFromIndex: number, totalPoints: number, slowFromIndex?: number) {
  const activeMachines = new Map<string, { pointId: string; idx: number }>();
  const activeDisks = new Set<string>();
  let seq = 0;

  const pointIndexMap = new Map<string, number>();
  for (let i = 0; i < totalPoints; i++) {
    pointIndexMap.set(`pnt_hist_${String(i).padStart(2, "0")}`, i);
  }

  const client = {
    network: {
      async list() {
        return [{ id: "net_1", name: "vxpg-net" }];
      },
    },
    point: {
      async get(id: string) {
        if (!pointIndexMap.has(id)) throw new Error(`Unknown point ${id}`);
        return { id, phase: "ready", disks: { boot: `dsk_src_${id}` } };
      },
    },
    disk: {
      async copy(src: string) {
        seq++;
        const id = `dsk_copy_${seq}`;
        activeDisks.add(id);
        return { id, from: src };
      },
      async remove(id: string) {
        activeDisks.delete(id);
      },
    },
    image: {
      async point(pt: { id: string }, opts: { disk: string }) {
        return { kind: "point", pointId: pt.id, diskId: opts.disk };
      },
    },
    machine: {
      device: {
        net(cfg: { name: string; network: string }) {
          return cfg;
        },
      },
      async create(spec: { from: { pointId: string; diskId: string } }) {
        seq++;
        const id = `mch_bisect_${seq}`;
        const idx = pointIndexMap.get(spec.from.pointId)!;
        activeMachines.set(id, { pointId: spec.from.pointId, idx });
        return { arrived: { id, phase: "running" } };
      },
      async stop(_id: string) {
        return { arrived: { id: _id, phase: "stopped" } };
      },
      async remove(id: string) {
        activeMachines.delete(id);
      },
      async exec(id: string, cmd: string[]) {
        const info = activeMachines.get(id);
        if (!info) throw new Error(`Machine ${id} not found`);
        const joined = cmd.join(" ");
        const enc = new TextEncoder();
        if (joined.includes("pg_current_wal_lsn")) {
          return { code: 0, output: enc.encode(`0/${(info.idx + 1).toString(16)}00000\n`), errors: new Uint8Array() };
        }
        if (slowFromIndex !== undefined && info.idx >= slowFromIndex) {
          await new Promise((r) => setTimeout(r, 45));
        }
        const ok = info.idx < badFromIndex;
        return { code: 0, output: enc.encode(ok ? "t\n" : "f\n"), errors: new Uint8Array() };
      },
    },
  } as unknown as Client;

  return {
    client,
    pointIds: Array.from(pointIndexMap.keys()),
    getRemainingMachines: () => activeMachines.size,
  };
}

describe("O(log N) VirtaX CoW Point Bisector (vxpg bisect)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    StateStore.closeAll();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function setupStoreWithPoints(pointIds: string[]): StateStore {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-bisect-"));
    tempDirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    const baseMs = Date.parse("2026-12-25T10:00:00Z");
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: pointIds[0]!,
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: new Date(baseMs).toISOString(),
      lastPhase: "running",
      lastActivityAt: new Date(baseMs).toISOString(),
      password: "vxpg",
      guestServiceEnabled: false,
    });
    for (let i = 0; i < pointIds.length; i++) {
      store.addPoint({
        id: pointIds[i]!,
        name: `pt-${i}`,
        branchName: "main",
        parentMachineId: "mch_main",
        bootDiskId: `dsk_src_${pointIds[i]}`,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    return store;
  }

  it("pinpoints corruption at index 11 across 16 Points in strictly 4 CoW forks with zero leaked VMs", async () => {
    const mock = makeBisectMockClient(11, 16);
    const store = setupStoreWithPoints(mock.pointIds);

    const report = await bisectPoints(mock.client, store, {
      branchName: "main",
      checkSql: "SELECT (sum(balance) = 100000)::text FROM bisect_accounts;",
      expectValue: "t",
    });

    expect(report.totalPoints).toBe(16);
    expect(report.forksTested).toBe(4);
    expect(report.maxTheoreticalSteps).toBe(4);
    expect(report.lastGoodIndex).toBe(10);
    expect(report.lastGoodPointId).toBe("pnt_hist_10");
    expect(report.firstBadIndex).toBe(11);
    expect(report.firstBadPointId).toBe("pnt_hist_11");
    expect(report.leakedMachines).toBe(0);
    expect(mock.getRemainingMachines()).toBe(0);
    expect(formatBisectReport(report)).toContain("pnt_hist_11");
  });

  it("handles boundary culprits (index 1 and index N-1) and endpoint verification", async () => {
    const mockFirst = makeBisectMockClient(1, 16);
    const storeFirst = setupStoreWithPoints(mockFirst.pointIds);
    const rep1 = await bisectPoints(mockFirst.client, storeFirst, {
      pointIds: mockFirst.pointIds,
      checkSql: "SELECT ok FROM inv;",
      verifyEndpoints: true,
    });
    expect(rep1.firstBadIndex).toBe(1);
    expect(rep1.lastGoodIndex).toBe(0);
    expect(rep1.forksTested).toBe(5); // 2 endpoint checks + 3 binary search steps (7 -> 3 -> 1)
    expect(rep1.forksTested).toBeLessThanOrEqual(rep1.maxTheoreticalSteps);
    expect(mockFirst.getRemainingMachines()).toBe(0);

    const mockLast = makeBisectMockClient(15, 16);
    const storeLast = setupStoreWithPoints(mockLast.pointIds);
    const repLast = await bisectPoints(mockLast.client, storeLast, {
      pointIds: mockLast.pointIds,
      checkSql: "SELECT ok FROM inv;",
    });
    expect(repLast.firstBadIndex).toBe(15);
    expect(repLast.lastGoodIndex).toBe(14);
    expect(repLast.forksTested).toBe(4);
    expect(mockLast.getRemainingMachines()).toBe(0);
  });

  it("pinpoints query latency SLA regression via maxQueryMs even when SQL returns expected value", async () => {
    // SQL always returns 't' (badFromIndex = 99), but points >= 6 take ~45ms > maxQueryMs=20ms
    const mock = makeBisectMockClient(99, 10, 6);
    const store = setupStoreWithPoints(mock.pointIds);

    const report = await bisectPoints(mock.client, store, {
      branchName: "main",
      checkSql: "SELECT count(*) > 0 FROM orders;",
      expectValue: "t",
      maxQueryMs: 20,
    });

    expect(report.firstBadIndex).toBe(6);
    expect(report.lastGoodIndex).toBe(5);
    expect(report.forksTested).toBeLessThanOrEqual(4);
    expect(mock.getRemainingMachines()).toBe(0);
  });
});

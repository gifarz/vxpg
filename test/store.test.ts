import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateStore } from "../src/store.js";
import type { BranchRecord } from "../src/types.js";

function makeBranch(name: string, parentBranch: string | null): BranchRecord {
  const now = new Date().toISOString();
  return {
    name,
    machineId: `mch_${name}`,
    networkId: "net_1",
    parentBranch,
    sourcePointId: null,
    cpus: 1,
    memoryMiB: 512,
    autoHibernateSec: 60,
    createdAt: now,
    lastPhase: "running",
    lastActivityAt: now,
    password: "vxpg",
    guestServiceEnabled: true,
  };
}

describe("StateStore (SQLite WAL Ledger)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    StateStore.closeAll();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("persists branches, points, pending ops in SQLite WAL mode and builds lineage tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-store-"));
    dirs.push(dir);
    const path = join(dir, "state.db");

    const store = new StateStore(path);
    const check = store.checkIntegrity();
    expect(check.ok).toBe(true);
    expect(check.integrity).toBe("ok");
    expect(check.journalMode).toBe("wal");

    store.upsertBranch(makeBranch("main", null));
    store.upsertBranch(makeBranch("dev", "main"));
    store.upsertBranch(makeBranch("exp", "dev"));
    store.addPoint({
      id: "pnt_1",
      name: "p1",
      branchName: "main",
      parentMachineId: "mch_main",
      bootDiskId: "dsk_1",
      createdAt: new Date().toISOString(),
    });
    store.beginOp({
      id: "op_1",
      kind: "fork",
      startedAt: new Date().toISOString(),
      branch: "dev",
      step: "capturing-parent",
      createdMachineIds: [],
      createdDiskIds: [],
      createdPointIds: ["pnt_1"],
    });

    const reloaded = new StateStore(path);
    expect(reloaded.checkIntegrity().ok).toBe(true);
    expect(reloaded.listPendingOps()).toHaveLength(1);
    const tree = reloaded.buildTree();
    expect(tree.map((t) => [t.branch.name, t.depth])).toEqual([
      ["main", 0],
      ["dev", 1],
      ["exp", 2],
    ]);
    expect(reloaded.listPointsForBranch("main")).toHaveLength(1);
    reloaded.deleteBranch("exp");
    expect(reloaded.getBranch("exp")).toBeUndefined();
    reloaded.completeOp("op_1");
    expect(reloaded.listPendingOps()).toHaveLength(0);
  });

  it("automatically migrates a legacy state.json file into SQLite WAL", () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-migrate-"));
    dirs.push(dir);
    const legacyPath = join(dir, "state.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 1,
        template: null,
        branches: { main: makeBranch("main", null) },
        points: {},
        pendingOps: {},
      }),
      "utf8",
    );

    const store = new StateStore(join(dir, "state.db"));
    expect(store.checkIntegrity().ok).toBe(true);
    expect(store.getBranch("main")?.machineId).toBe("mch_main");
  });
});

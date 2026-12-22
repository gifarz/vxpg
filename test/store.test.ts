import { mkdtempSync, rmSync } from "node:fs";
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

describe("StateStore", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("persists branches, points, and builds lineage tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-store-"));
    dirs.push(dir);
    const path = join(dir, "state.json");

    const store = new StateStore(path);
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

    const reloaded = new StateStore(path);
    const tree = reloaded.buildTree();
    expect(tree.map((t) => [t.branch.name, t.depth])).toEqual([
      ["main", 0],
      ["dev", 1],
      ["exp", 2],
    ]);
    expect(reloaded.listPointsForBranch("main")).toHaveLength(1);
    reloaded.deleteBranch("exp");
    expect(reloaded.getBranch("exp")).toBeUndefined();
  });
});

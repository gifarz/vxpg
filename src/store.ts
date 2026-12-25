import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BranchRecord, ClusterState, PendingOp, PointRecord, TemplateRecord } from "./types.js";

export function defaultStatePath(): string {
  const dir = process.env.VXPG_STATE_DIR || join(homedir(), ".vxpg");
  return join(dir, "state.json");
}

function emptyState(): ClusterState {
  return {
    version: 1,
    template: null,
    branches: {},
    points: {},
    pendingOps: {},
  };
}

export class StateStore {
  readonly path: string;
  private state: ClusterState;

  constructor(path: string = defaultStatePath()) {
    this.path = path;
    this.state = this.load();
  }

  private load(): ClusterState {
    if (!existsSync(this.path)) {
      return emptyState();
    }
    const raw = readFileSync(this.path, "utf8");
    const parsed = JSON.parse(raw) as Partial<ClusterState>;
    return {
      version: 1,
      template: parsed.template ?? null,
      branches: parsed.branches ?? {},
      points: parsed.points ?? {},
      pendingOps: parsed.pendingOps ?? {},
    };
  }

  reload(): ClusterState {
    this.state = this.load();
    return this.state;
  }

  save(): void {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    renameSync(tmp, this.path);
  }

  getState(): ClusterState {
    return this.state;
  }

  getTemplate(): TemplateRecord | null {
    return this.state.template;
  }

  setTemplate(template: TemplateRecord): void {
    this.state.template = template;
    this.save();
  }

  listBranches(): BranchRecord[] {
    return Object.values(this.state.branches).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getBranch(name: string): BranchRecord | undefined {
    return this.state.branches[name];
  }

  requireBranch(name: string): BranchRecord {
    const b = this.state.branches[name];
    if (!b) {
      throw new Error(`Branch "${name}" does not exist`);
    }
    return b;
  }

  upsertBranch(branch: BranchRecord): void {
    this.state.branches[branch.name] = branch;
    this.save();
  }

  deleteBranch(name: string): BranchRecord | undefined {
    const existing = this.state.branches[name];
    if (!existing) return undefined;
    delete this.state.branches[name];
    this.save();
    return existing;
  }

  addPoint(point: PointRecord): void {
    this.state.points[point.id] = point;
    this.save();
  }

  getPoint(id: string): PointRecord | undefined {
    return this.state.points[id];
  }

  listPointsForBranch(branchName: string): PointRecord[] {
    return Object.values(this.state.points)
      .filter((p) => p.branchName === branchName)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  listPoints(): PointRecord[] {
    return Object.values(this.state.points).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  deletePoint(id: string): void {
    delete this.state.points[id];
    this.save();
  }

  reassignPoints(fromBranch: string, toBranch: string): number {
    let changed = 0;
    for (const p of Object.values(this.state.points)) {
      if (p.branchName === fromBranch) {
        p.branchName = toBranch;
        changed++;
      }
    }
    if (changed > 0) this.save();
    return changed;
  }

  beginOp(op: PendingOp): void {
    if (!this.state.pendingOps) this.state.pendingOps = {};
    this.state.pendingOps[op.id] = op;
    this.save();
  }

  updateOp(id: string, patch: Partial<PendingOp>): void {
    const existing = this.state.pendingOps?.[id];
    if (!existing) return;
    this.state.pendingOps![id] = { ...existing, ...patch };
    this.save();
  }

  completeOp(id: string): void {
    if (!this.state.pendingOps?.[id]) return;
    delete this.state.pendingOps[id];
    this.save();
  }

  listPendingOps(): PendingOp[] {
    return Object.values(this.state.pendingOps ?? {}).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  buildTree(): Array<{ branch: BranchRecord; depth: number; children: string[] }> {
    const branches = this.listBranches();
    const byParent = new Map<string | null, BranchRecord[]>();
    for (const b of branches) {
      const parent = b.parentBranch && this.state.branches[b.parentBranch] ? b.parentBranch : null;
      const list = byParent.get(parent) ?? [];
      list.push(b);
      byParent.set(parent, list);
    }

    const out: Array<{ branch: BranchRecord; depth: number; children: string[] }> = [];
    const visit = (parent: string | null, depth: number) => {
      for (const b of byParent.get(parent) ?? []) {
        const kids = (byParent.get(b.name) ?? []).map((k) => k.name);
        out.push({ branch: b, depth, children: kids });
        visit(b.name, depth + 1);
      }
    };
    visit(null, 0);
    return out;
  }
}

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BranchRecord, ClusterState, PendingOp, PointRecord, TemplateRecord } from "./types.js";

interface SqliteStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): { changes: number };
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (location: string) => SqliteDatabase;
}

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as NodeSqliteModule;

export function defaultStatePath(): string {
  const dir = process.env.VXPG_STATE_DIR || join(homedir(), ".vxpg");
  return join(dir, "state.db");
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

function isLegacyJsonFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const raw = readFileSync(filePath, "utf8").trimStart();
    return raw.startsWith("{");
  } catch {
    return false;
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS branches (
  name TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS points (
  id TEXT PRIMARY KEY,
  branch_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_ops (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  data TEXT NOT NULL
);
`;

export class StateStore {
  private static readonly openStores = new Set<StateStore>();
  readonly path: string;
  private state: ClusterState;
  private db: SqliteDatabase | null = null;

  constructor(path: string = defaultStatePath()) {
    this.path = path;
    this.ensureInitialized();
    this.state = this.load();
  }

  static closeAll(): void {
    for (const s of Array.from(StateStore.openStores)) {
      s.close();
    }
  }

  private openDb(): SqliteDatabase {
    mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = FULL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(SCHEMA_SQL);
    return db;
  }

  private getDb(): SqliteDatabase {
    if (!this.db) {
      this.db = this.openDb();
      StateStore.openStores.add(this);
    }
    return this.db;
  }

  close(): void {
    StateStore.openStores.delete(this);
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close error
      }
      this.db = null;
    }
  }

  private withDb<T>(fn: (db: SqliteDatabase) => T): T {
    const db = this.getDb();
    return fn(db);
  }

  private withTx<T>(fn: (db: SqliteDatabase) => T): T {
    return this.withDb((db) => {
      db.exec("BEGIN IMMEDIATE;");
      try {
        const res = fn(db);
        db.exec("COMMIT;");
        return res;
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    });
  }

  private ensureInitialized(): void {
    // 1. If this exact path holds a legacy JSON state file, migrate it in-place to SQLite WAL.
    if (isLegacyJsonFile(this.path)) {
      const legacy = JSON.parse(readFileSync(this.path, "utf8")) as Partial<ClusterState>;
      const backup = `${this.path}.legacy.bak`;
      try {
        renameSync(this.path, backup);
      } catch {
        unlinkSync(this.path);
      }
      this.importLegacyState(legacy);
      return;
    }

    // 2. If opening the default state.db for the first time and sibling state.json exists, migrate it.
    const siblingJson = join(dirname(this.path), "state.json");
    if (!existsSync(this.path) && this.path.endsWith("state.db") && isLegacyJsonFile(siblingJson)) {
      const legacy = JSON.parse(readFileSync(siblingJson, "utf8")) as Partial<ClusterState>;
      this.importLegacyState(legacy);
      return;
    }

    // 3. Ensure SQLite WAL database and schema exist on disk.
    this.withDb(() => undefined);
  }

  private importLegacyState(parsed: Partial<ClusterState>): void {
    const imported: ClusterState = {
      version: 1,
      template: parsed.template ?? null,
      branches: parsed.branches ?? {},
      points: parsed.points ?? {},
      pendingOps: parsed.pendingOps ?? {},
    };
    this.writeFullState(imported);
  }

  private writeFullState(st: ClusterState): void {
    this.withTx((db) => {
      db.exec("DELETE FROM meta; DELETE FROM branches; DELETE FROM points; DELETE FROM pending_ops;");
      const putMeta = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
      putMeta.run("version", String(st.version));
      if (st.template) {
        putMeta.run("template", JSON.stringify(st.template));
      }
      const putBranch = db.prepare("INSERT INTO branches(name, created_at, data) VALUES (?, ?, ?)");
      for (const b of Object.values(st.branches)) {
        putBranch.run(b.name, b.createdAt, JSON.stringify(b));
      }
      const putPoint = db.prepare("INSERT INTO points(id, branch_name, created_at, data) VALUES (?, ?, ?, ?)");
      for (const p of Object.values(st.points)) {
        putPoint.run(p.id, p.branchName, p.createdAt, JSON.stringify(p));
      }
      const putOp = db.prepare("INSERT INTO pending_ops(id, started_at, data) VALUES (?, ?, ?)");
      for (const op of Object.values(st.pendingOps ?? {})) {
        putOp.run(op.id, op.startedAt, JSON.stringify(op));
      }
    });
  }

  private load(): ClusterState {
    if (!existsSync(this.path)) {
      return emptyState();
    }
    return this.withDb((db) => {
      const st = emptyState();
      const tplRow = db.prepare("SELECT value FROM meta WHERE key = ?").get("template");
      if (tplRow && typeof tplRow.value === "string") {
        st.template = JSON.parse(tplRow.value) as TemplateRecord;
      }
      for (const row of db.prepare("SELECT data FROM branches ORDER BY created_at ASC").all()) {
        const b = JSON.parse(String(row.data)) as BranchRecord;
        st.branches[b.name] = b;
      }
      for (const row of db.prepare("SELECT data FROM points ORDER BY created_at ASC").all()) {
        const p = JSON.parse(String(row.data)) as PointRecord;
        st.points[p.id] = p;
      }
      for (const row of db.prepare("SELECT data FROM pending_ops ORDER BY started_at ASC").all()) {
        const op = JSON.parse(String(row.data)) as PendingOp;
        st.pendingOps![op.id] = op;
      }
      return st;
    });
  }

  checkIntegrity(): { ok: boolean; integrity: string; journalMode: string } {
    return this.withDb((db) => {
      const ic = db.prepare("PRAGMA integrity_check").get();
      const jm = db.prepare("PRAGMA journal_mode").get();
      const integrity = String(ic ? Object.values(ic)[0] : "unknown");
      const journalMode = String(jm ? Object.values(jm)[0] : "unknown").toLowerCase();
      return { ok: integrity === "ok" && journalMode === "wal", integrity, journalMode };
    });
  }

  reload(): ClusterState {
    this.state = this.load();
    return this.state;
  }

  save(): void {
    this.writeFullState(this.state);
  }

  getState(): ClusterState {
    return this.state;
  }

  getTemplate(): TemplateRecord | null {
    return this.state.template;
  }

  setTemplate(template: TemplateRecord): void {
    this.state.template = template;
    this.withTx((db) => {
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run("template", JSON.stringify(template));
    });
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
    this.withTx((db) => {
      db.prepare("INSERT OR REPLACE INTO branches(name, created_at, data) VALUES (?, ?, ?)").run(
        branch.name,
        branch.createdAt,
        JSON.stringify(branch),
      );
    });
  }

  deleteBranch(name: string): BranchRecord | undefined {
    const existing = this.state.branches[name];
    if (!existing) return undefined;
    delete this.state.branches[name];
    this.withTx((db) => {
      db.prepare("DELETE FROM branches WHERE name = ?").run(name);
    });
    return existing;
  }

  addPoint(point: PointRecord): void {
    this.state.points[point.id] = point;
    this.withTx((db) => {
      db.prepare("INSERT OR REPLACE INTO points(id, branch_name, created_at, data) VALUES (?, ?, ?, ?)").run(
        point.id,
        point.branchName,
        point.createdAt,
        JSON.stringify(point),
      );
    });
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
    this.withTx((db) => {
      db.prepare("DELETE FROM points WHERE id = ?").run(id);
    });
  }

  reassignPoints(fromBranch: string, toBranch: string): number {
    let changed = 0;
    this.withTx((db) => {
      const upd = db.prepare("INSERT OR REPLACE INTO points(id, branch_name, created_at, data) VALUES (?, ?, ?, ?)");
      for (const p of Object.values(this.state.points)) {
        if (p.branchName === fromBranch) {
          p.branchName = toBranch;
          upd.run(p.id, p.branchName, p.createdAt, JSON.stringify(p));
          changed++;
        }
      }
    });
    return changed;
  }

  /**
   * Executes a promote cutover (optional archive of old target, deletion of source,
   * installation of promoted target, child re-parenting, point reassignment, and
   * pending-op step update) inside ONE ACID SQLite WAL transaction so a SIGKILL
   * can never leave the primary route missing or half-switched.
   */
  atomicPromoteSwap(params: {
    sourceName: string;
    targetName: string;
    promoted: BranchRecord;
    archivedOld?: BranchRecord;
    opId: string;
    nextStep: string;
  }): void {
    const { sourceName, targetName, promoted, archivedOld, opId, nextStep } = params;
    this.withTx((db) => {
      const delBranch = db.prepare("DELETE FROM branches WHERE name = ?");
      const putBranch = db.prepare("INSERT OR REPLACE INTO branches(name, created_at, data) VALUES (?, ?, ?)");
      const putPoint = db.prepare("INSERT OR REPLACE INTO points(id, branch_name, created_at, data) VALUES (?, ?, ?, ?)");
      const putOp = db.prepare("INSERT OR REPLACE INTO pending_ops(id, started_at, data) VALUES (?, ?, ?)");

      if (archivedOld) {
        delBranch.run(targetName);
        putBranch.run(archivedOld.name, archivedOld.createdAt, JSON.stringify(archivedOld));
        delete this.state.branches[targetName];
        this.state.branches[archivedOld.name] = archivedOld;
      }

      delBranch.run(sourceName);
      delete this.state.branches[sourceName];

      putBranch.run(promoted.name, promoted.createdAt, JSON.stringify(promoted));
      this.state.branches[promoted.name] = promoted;

      for (const b of Object.values(this.state.branches)) {
        if (b.name !== targetName && b.parentBranch === sourceName) {
          b.parentBranch = targetName;
          putBranch.run(b.name, b.createdAt, JSON.stringify(b));
        }
      }

      for (const p of Object.values(this.state.points)) {
        if (p.branchName === sourceName) {
          p.branchName = targetName;
          putPoint.run(p.id, p.branchName, p.createdAt, JSON.stringify(p));
        }
      }

      const existingOp = this.state.pendingOps?.[opId];
      if (existingOp) {
        const nextOp = { ...existingOp, step: nextStep };
        this.state.pendingOps![opId] = nextOp;
        putOp.run(nextOp.id, nextOp.startedAt, JSON.stringify(nextOp));
      }
    });
  }

  /**
   * Executes a rollback route cutover (updating branch machineId/sourcePointId and
   * advancing the pending_ops journal step to "route-swapped") inside ONE ACID
   * SQLite WAL transaction so SIGKILL can never leave state and journal out of sync.
   */
  atomicRollbackSwap(params: { branch: BranchRecord; opId: string; nextStep: string }): void {
    const { branch, opId, nextStep } = params;
    this.withTx((db) => {
      db.prepare("INSERT OR REPLACE INTO branches(name, created_at, data) VALUES (?, ?, ?)").run(
        branch.name,
        branch.createdAt,
        JSON.stringify(branch),
      );
      this.state.branches[branch.name] = branch;

      const existingOp = this.state.pendingOps?.[opId];
      if (existingOp) {
        const nextOp = { ...existingOp, step: nextStep };
        this.state.pendingOps![opId] = nextOp;
        db.prepare("INSERT OR REPLACE INTO pending_ops(id, started_at, data) VALUES (?, ?, ?)").run(
          nextOp.id,
          nextOp.startedAt,
          JSON.stringify(nextOp),
        );
      }
    });
  }

  beginOp(op: PendingOp): void {
    if (!this.state.pendingOps) this.state.pendingOps = {};
    this.state.pendingOps[op.id] = op;
    this.withTx((db) => {
      db.prepare("INSERT OR REPLACE INTO pending_ops(id, started_at, data) VALUES (?, ?, ?)").run(
        op.id,
        op.startedAt,
        JSON.stringify(op),
      );
    });
  }

  updateOp(id: string, patch: Partial<PendingOp>): void {
    const existing = this.state.pendingOps?.[id];
    if (!existing) return;
    const next = { ...existing, ...patch };
    this.state.pendingOps![id] = next;
    this.withTx((db) => {
      db.prepare("INSERT OR REPLACE INTO pending_ops(id, started_at, data) VALUES (?, ?, ?)").run(
        next.id,
        next.startedAt,
        JSON.stringify(next),
      );
    });
  }

  completeOp(id: string): void {
    if (!this.state.pendingOps?.[id]) return;
    delete this.state.pendingOps[id];
    this.withTx((db) => {
      db.prepare("DELETE FROM pending_ops WHERE id = ?").run(id);
    });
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

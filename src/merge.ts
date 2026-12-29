import type { Client, MachineId } from "virtax";
import type { StateStore } from "./store.js";
import { destroyBranch, forkBranch, runBranchSQL, syncBranchPhase, wakeBranch } from "./virtax.js";

export type MergeOpKind = "INSERT" | "UPDATE" | "DELETE";

export interface DecodedColumnValue {
  name: string;
  type: string;
  isNull: boolean;
  unchangedToast?: boolean;
  /** Raw unquoted value (for strings, unescaped from PG '' quoting; for non-strings, literal token). */
  value: string;
  quoted: boolean;
}

export interface ParsedDecodingChange {
  schema: string;
  table: string;
  op: MergeOpKind;
  columns: DecodedColumnValue[];
  oldKey?: DecodedColumnValue[];
}

export interface TableColumnSchema {
  name: string;
  type: string;
  notNull: boolean;
  defaultExpr: string | null;
  attnum: number;
}

export interface TableSchemaInfo {
  schema: string;
  table: string;
  columns: TableColumnSchema[];
  pkColumns: string[];
  secondaryIndexes: Array<{ name: string; definition: string }>;
}

export interface CoalescedRowOp {
  schema: string;
  table: string;
  pkKey: string;
  pkValues: DecodedColumnValue[];
  op: MergeOpKind;
  columns: DecodedColumnValue[];
  /** Target's observed xmin at Stage 2 conflict check; used for Stage 3/4 xmin-CAS. */
  expectedTargetXmin?: string;
}

export interface TargetRowVersion {
  exists: boolean;
  xmin?: string;
  commitTs?: string | null;
}

export type MergeConflictKind = "WRITE_WRITE_CONFLICT" | "INSERT_CONFLICT" | "SCHEMA_CONFLICT" | "XMIN_CAS_CONFLICT";

export interface MergeConflict {
  kind: MergeConflictKind;
  schema: string;
  table: string;
  pk?: string;
  detail: string;
  targetXmin?: string;
  forkSnapshotXmax?: string;
  targetCommitTs?: string | null;
}

export interface SchemaDeltaPlan {
  createTables: Array<{ schema: string; table: string; sql: string }>;
  addColumns: Array<{ schema: string; table: string; column: string; sql: string }>;
  createIndexes: Array<{ schema: string; table: string; name: string; sql: string }>;
  conflicts: MergeConflict[];
}

export interface MergeRehearsalSummary {
  rehearsalBranch: string;
  rehearsalMachineId?: string;
  forkMs: number;
  applyMs: number;
  amcheckSupported: boolean;
  amcheckHeapCorruptions: number;
  amcheckIndexesChecked: number;
  verifySqlPassed: boolean;
  destroyedCleanly: boolean;
  error?: string;
}

export interface MergeBranchResult {
  ok: boolean;
  sourceBranch: string;
  targetBranch: string;
  database: string;
  slotName: string;
  dryRun: boolean;
  forkSnapshotXmax?: string;
  forkedAt?: string;
  abortedReason?: string;
  conflicts: MergeConflict[];
  schemaChanges: {
    tablesCreated: number;
    columnsAdded: number;
    indexesCreated: number;
  };
  dmlCounts: {
    rawDecodingChanges: number;
    coalescedInserts: number;
    coalescedUpdates: number;
    coalescedDeletes: number;
    xminCasGuardedOps: number;
  };
  rehearsal?: MergeRehearsalSummary;
  applied: boolean;
  applyMs?: number;
  slotChangesConsumed?: number;
  leakedRehearsalMachines: number;
  durationMs: number;
}

export interface MergeBranchOptions {
  database?: string;
  slotName?: string;
  verifySql?: string;
  dryRun?: boolean;
  skipRehearsal?: boolean;
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function qualTable(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

export function formatSqlLiteral(col: DecodedColumnValue): string {
  if (col.isNull) return "NULL";
  const escaped = col.value.replace(/'/g, "''");
  const t = col.type.trim();
  if (!col.quoted) {
    // Numeric/boolean literals from test_decoding (e.g. 42, -10.5, true, false)
    if (/^-?\d+(\.\d+)?$/.test(col.value) || /^(true|false)$/i.test(col.value)) {
      return t ? `${col.value}::${t}` : col.value;
    }
  }
  return t ? `'${escaped}'::${t}` : `'${escaped}'`;
}

function parseColumnList(input: string): DecodedColumnValue[] {
  const out: DecodedColumnValue[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    while (i < n && input[i] === " ") i++;
    if (i >= n) break;

    // Parse column name (optionally double-quoted) up to '['
    let colName = "";
    if (input[i] === '"') {
      i++;
      while (i < n) {
        if (input[i] === '"' && input[i + 1] === '"') {
          colName += '"';
          i += 2;
        } else if (input[i] === '"') {
          i++;
          break;
        } else {
          colName += input[i++];
        }
      }
      if (input[i] !== "[") break;
    } else {
      const bracketIdx = input.indexOf("[", i);
      if (bracketIdx < 0) break;
      colName = input.slice(i, bracketIdx);
      i = bracketIdx;
    }

    // Parse type inside [...] (supports array brackets like integer[] or character varying[])
    i++; // skip '['
    let depth = 1;
    const typeStart = i;
    while (i < n && depth > 0) {
      if (input[i] === "[") depth++;
      else if (input[i] === "]") depth--;
      if (depth > 0) i++;
    }
    const colType = input.slice(typeStart, i);
    i++; // skip closing ']'
    if (input[i] !== ":") break;
    i++; // skip ':'

    // Parse value: 'quoted''string' | null | unchanged-toast-datum | unquoted-token
    if (i < n && input[i] === "'") {
      i++; // skip opening quote
      let val = "";
      while (i < n) {
        if (input[i] === "'" && input[i + 1] === "'") {
          val += "'";
          i += 2;
        } else if (input[i] === "'") {
          i++;
          break;
        } else {
          val += input[i++];
        }
      }
      out.push({ name: colName, type: colType, isNull: false, value: val, quoted: true });
    } else {
      const start = i;
      while (i < n && input[i] !== " ") i++;
      const token = input.slice(start, i);
      if (token === "null") {
        out.push({ name: colName, type: colType, isNull: true, value: "", quoted: false });
      } else if (token === "unchanged-toast-datum") {
        out.push({
          name: colName,
          type: colType,
          isNull: false,
          unchangedToast: true,
          value: "",
          quoted: false,
        });
      } else {
        out.push({ name: colName, type: colType, isNull: false, value: token, quoted: false });
      }
    }
  }

  return out;
}

/**
 * Parses a single PostgreSQL `test_decoding` logical replication output line into a
 * structured DML change. Returns null for control lines (`BEGIN`, `COMMIT`, empty)
 * and throws on unsupported bulk `TRUNCATE` statements.
 */
export function parseTestDecodingLine(rawLine: string): ParsedDecodingChange | null {
  const line = rawLine.trim();
  if (!line || line.startsWith("BEGIN") || line.startsWith("COMMIT")) {
    return null;
  }
  if (!line.startsWith("table ")) {
    return null;
  }

  // Extract "<schema>.<table>: <OP>: <rest>" respecting quoted identifiers.
  let idx = "table ".length;
  const parseIdent = (): string => {
    if (line[idx] === '"') {
      idx++;
      let out = "";
      while (idx < line.length) {
        if (line[idx] === '"' && line[idx + 1] === '"') {
          out += '"';
          idx += 2;
        } else if (line[idx] === '"') {
          idx++;
          break;
        } else {
          out += line[idx++];
        }
      }
      return out;
    }
    const start = idx;
    while (idx < line.length && line[idx] !== "." && line[idx] !== ":") idx++;
    return line.slice(start, idx);
  };

  const schema = parseIdent();
  if (line[idx] !== ".") return null;
  idx++;
  const table = parseIdent();
  if (line.slice(idx, idx + 2) !== ": ") return null;
  idx += 2;

  const opEnd = line.indexOf(":", idx);
  if (opEnd < 0) return null;
  const opToken = line.slice(idx, opEnd).trim();
  const rest = line.slice(opEnd + 1).trim();

  if (opToken === "TRUNCATE") {
    throw new Error(`TRUNCATE on ${schema}.${table} cannot be auto-merged safely`);
  }
  if (opToken !== "INSERT" && opToken !== "UPDATE" && opToken !== "DELETE") {
    return null;
  }

  // Skip internal vxpg metadata tables.
  if (table.startsWith("_vxpg_")) {
    return null;
  }

  if (opToken === "UPDATE" && rest.startsWith("old-key: ")) {
    // Locate top-level " new-tuple: " delimiter outside single-quoted literals.
    let inQuote = false;
    let splitAt = -1;
    const marker = " new-tuple: ";
    for (let i = "old-key: ".length; i < rest.length; i++) {
      if (rest[i] === "'") {
        if (inQuote && rest[i + 1] === "'") {
          i++;
          continue;
        }
        inQuote = !inQuote;
      } else if (!inQuote && rest.startsWith(marker, i)) {
        splitAt = i;
        break;
      }
    }
    if (splitAt > 0) {
      const oldKey = parseColumnList(rest.slice("old-key: ".length, splitAt));
      const columns = parseColumnList(rest.slice(splitAt + marker.length));
      return { schema, table, op: "UPDATE", oldKey, columns };
    }
  }

  const columns = parseColumnList(rest);
  return { schema, table, op: opToken, columns };
}

export function buildPkKey(pkValues: DecodedColumnValue[]): string {
  return pkValues.map((c) => `${c.name}=${c.isNull ? "NULL" : c.value}`).join("|");
}

/**
 * Coalesces a chronological sequence of decoded branch changes per `(schema, table, pk)`
 * into minimal net row operations ready for conflict detection and atomic apply.
 */
export function coalesceBranchOps(
  changes: ParsedDecodingChange[],
  tableSchemas: Map<string, TableSchemaInfo>,
): { ops: CoalescedRowOp[]; conflicts: MergeConflict[] } {
  const conflicts: MergeConflict[] = [];
  const stateByKey = new Map<string, CoalescedRowOp>();
  const keyOrder: string[] = [];

  const getPkValues = (
    schema: string,
    table: string,
    cols: DecodedColumnValue[],
    pkColumns: string[],
  ): DecodedColumnValue[] | null => {
    const out: DecodedColumnValue[] = [];
    for (const pk of pkColumns) {
      const found = cols.find((c) => c.name === pk);
      if (!found) return null;
      out.push(found);
    }
    return out;
  };

  for (const ch of changes) {
    const fullName = `${ch.schema}.${ch.table}`;
    const info = tableSchemas.get(fullName);
    if (!info || info.pkColumns.length === 0) {
      conflicts.push({
        kind: "SCHEMA_CONFLICT",
        schema: ch.schema,
        table: ch.table,
        detail: `Table ${fullName} has no primary key; cannot compute row-level conflict detection`,
      });
      continue;
    }

    // If an UPDATE changed the primary key, decompose into DELETE(oldKey) + INSERT(newTuple).
    if (ch.op === "UPDATE" && ch.oldKey && ch.oldKey.length > 0) {
      const oldPk = getPkValues(ch.schema, ch.table, ch.oldKey, info.pkColumns);
      const newPk = getPkValues(ch.schema, ch.table, ch.columns, info.pkColumns);
      if (oldPk && newPk && buildPkKey(oldPk) !== buildPkKey(newPk)) {
        const subChanges: ParsedDecodingChange[] = [
          { schema: ch.schema, table: ch.table, op: "DELETE", columns: oldPk },
          { schema: ch.schema, table: ch.table, op: "INSERT", columns: ch.columns },
        ];
        const nested = coalesceBranchOps(subChanges, tableSchemas);
        conflicts.push(...nested.conflicts);
        for (const op of nested.ops) {
          const mapKey = `${op.schema}.${op.table}::${op.pkKey}`;
          if (!stateByKey.has(mapKey)) keyOrder.push(mapKey);
          stateByKey.set(mapKey, op);
        }
        continue;
      }
    }

    const pkValues = getPkValues(ch.schema, ch.table, ch.columns, info.pkColumns);
    if (!pkValues) {
      conflicts.push({
        kind: "SCHEMA_CONFLICT",
        schema: ch.schema,
        table: ch.table,
        detail: `Decoded ${ch.op} on ${fullName} missing primary key column(s) (${info.pkColumns.join(", ")})`,
      });
      continue;
    }

    const pkKey = buildPkKey(pkValues);
    const mapKey = `${fullName}::${pkKey}`;
    const existing = stateByKey.get(mapKey);

    if (!existing) {
      keyOrder.push(mapKey);
      stateByKey.set(mapKey, {
        schema: ch.schema,
        table: ch.table,
        pkKey,
        pkValues,
        op: ch.op,
        columns: ch.columns,
      });
      continue;
    }

    if (existing.op === "INSERT" && ch.op === "UPDATE") {
      // Merge updated non-toast columns into the pending INSERT.
      const merged = existing.columns.map((oldCol) => {
        const upd = ch.columns.find((c) => c.name === oldCol.name);
        if (!upd || upd.unchangedToast) return oldCol;
        return upd;
      });
      for (const c of ch.columns) {
        if (!c.unchangedToast && !merged.some((m) => m.name === c.name)) merged.push(c);
      }
      stateByKey.set(mapKey, { ...existing, op: "INSERT", columns: merged });
    } else if (existing.op === "INSERT" && ch.op === "DELETE") {
      // Inserted then deleted entirely inside the branch -> net no-op.
      stateByKey.delete(mapKey);
    } else if (existing.op === "UPDATE" && ch.op === "UPDATE") {
      const merged = existing.columns.map((oldCol) => {
        const upd = ch.columns.find((c) => c.name === oldCol.name);
        if (!upd || upd.unchangedToast) return oldCol;
        return upd;
      });
      for (const c of ch.columns) {
        if (!c.unchangedToast && !merged.some((m) => m.name === c.name)) merged.push(c);
      }
      stateByKey.set(mapKey, { ...existing, op: "UPDATE", columns: merged });
    } else if (existing.op === "UPDATE" && ch.op === "DELETE") {
      stateByKey.set(mapKey, { ...existing, op: "DELETE", columns: pkValues });
    } else if (existing.op === "DELETE" && ch.op === "INSERT") {
      // Deleted then re-inserted with same PK -> treat as UPDATE against pre-existing target row.
      stateByKey.set(mapKey, { ...existing, op: "UPDATE", columns: ch.columns });
    } else {
      stateByKey.set(mapKey, { ...existing, op: ch.op, columns: ch.columns });
    }
  }

  const ops: CoalescedRowOp[] = [];
  for (const k of keyOrder) {
    const op = stateByKey.get(k);
    if (op) ops.push(op);
  }
  return { ops, conflicts };
}

/**
 * Computes safe additive DDL (new tables, nullable/defaulted columns, new indexes) and
 * flags destructive or incompatible schema divergences as SCHEMA_CONFLICT.
 */
export function planSchemaDelta(
  sourceSchemas: Map<string, TableSchemaInfo>,
  targetSchemas: Map<string, TableSchemaInfo>,
): SchemaDeltaPlan {
  const createTables: SchemaDeltaPlan["createTables"] = [];
  const addColumns: SchemaDeltaPlan["addColumns"] = [];
  const createIndexes: SchemaDeltaPlan["createIndexes"] = [];
  const conflicts: MergeConflict[] = [];

  for (const [fullName, src] of sourceSchemas.entries()) {
    const tgt = targetSchemas.get(fullName);
    if (!tgt) {
      const colDefs = src.columns.map((c) => {
        const parts = [`${quoteIdent(c.name)} ${c.type}`];
        if (c.defaultExpr !== null && c.defaultExpr !== "" && !c.defaultExpr.includes("nextval(")) {
          parts.push(`DEFAULT ${c.defaultExpr}`);
        }
        if (c.notNull) parts.push("NOT NULL");
        return parts.join(" ");
      });
      if (src.pkColumns.length > 0) {
        colDefs.push(`PRIMARY KEY (${src.pkColumns.map(quoteIdent).join(", ")})`);
      }
      createTables.push({
        schema: src.schema,
        table: src.table,
        sql: `CREATE TABLE IF NOT EXISTS ${qualTable(src.schema, src.table)} (${colDefs.join(", ")});`,
      });
      for (const idx of src.secondaryIndexes) {
        createIndexes.push({
          schema: src.schema,
          table: src.table,
          name: idx.name,
          sql: `${idx.definition.replace(/;$/, "")};`,
        });
      }
      continue;
    }

    // Existing table on target: check each column for type drift or additive columns.
    const tgtCols = new Map(tgt.columns.map((c) => [c.name, c]));
    const srcCols = new Map(src.columns.map((c) => [c.name, c]));

    for (const sc of src.columns) {
      const tc = tgtCols.get(sc.name);
      if (!tc) {
        if (sc.notNull && (sc.defaultExpr === null || sc.defaultExpr === "")) {
          conflicts.push({
            kind: "SCHEMA_CONFLICT",
            schema: src.schema,
            table: src.table,
            detail: `Column "${sc.name}" added on source as NOT NULL without DEFAULT cannot be merged safely onto populated target table ${fullName}`,
          });
        } else {
          const parts = [`ALTER TABLE ${qualTable(src.schema, src.table)} ADD COLUMN IF NOT EXISTS ${quoteIdent(sc.name)} ${sc.type}`];
          if (sc.defaultExpr !== null && sc.defaultExpr !== "") parts.push(`DEFAULT ${sc.defaultExpr}`);
          if (sc.notNull) parts.push("NOT NULL");
          addColumns.push({
            schema: src.schema,
            table: src.table,
            column: sc.name,
            sql: `${parts.join(" ")};`,
          });
        }
      } else if (tc.type !== sc.type) {
        conflicts.push({
          kind: "SCHEMA_CONFLICT",
          schema: src.schema,
          table: src.table,
          detail: `Column "${sc.name}" type mismatch on ${fullName}: source="${sc.type}" vs target="${tc.type}"`,
        });
      }
    }

    for (const tc of tgt.columns) {
      if (!srcCols.has(tc.name)) {
        conflicts.push({
          kind: "SCHEMA_CONFLICT",
          schema: src.schema,
          table: src.table,
          detail: `Column "${tc.name}" exists on target ${fullName} but is missing on source (dropped or diverged schema)`,
        });
      }
    }

    const tgtIdxNames = new Set(tgt.secondaryIndexes.map((i) => i.name));
    for (const idx of src.secondaryIndexes) {
      if (!tgtIdxNames.has(idx.name)) {
        createIndexes.push({
          schema: src.schema,
          table: src.table,
          name: idx.name,
          sql: `${idx.definition.replace(/;$/, "")};`,
        });
      }
    }
  }

  return { createTables, addColumns, createIndexes, conflicts };
}

/**
 * Pure conflict detector comparing coalesced branch operations against target's current
 * row versions (`xmin` + `pg_xact_commit_timestamp`), safely handling `FrozenTransactionId = 2`
 * from `VACUUM FREEZE` / `vxpg_cow`.
 */
export function detectMergeConflicts(params: {
  ops: CoalescedRowOp[];
  targetVersions: Map<string, TargetRowVersion>;
  newTables: Set<string>;
  forkSnapshotXmax?: string;
  forkedAt?: string;
}): { conflicts: MergeConflict[]; plannedOps: CoalescedRowOp[] } {
  const conflicts: MergeConflict[] = [];
  const plannedOps: CoalescedRowOp[] = [];
  const forkXmax = params.forkSnapshotXmax ? BigInt(params.forkSnapshotXmax) : 0n;
  const forkTsMs = params.forkedAt ? Date.parse(params.forkedAt) : NaN;

  for (const op of params.ops) {
    const fullName = `${op.schema}.${op.table}`;
    const mapKey = `${fullName}::${op.pkKey}`;

    if (params.newTables.has(fullName)) {
      plannedOps.push({ ...op });
      continue;
    }

    const tgt = params.targetVersions.get(mapKey) ?? { exists: false };

    if (op.op === "INSERT") {
      if (tgt.exists) {
        conflicts.push({
          kind: "INSERT_CONFLICT",
          schema: op.schema,
          table: op.table,
          pk: op.pkKey,
          detail: `Primary key (${op.pkKey}) inserted on source already exists on target ${fullName}`,
          targetXmin: tgt.xmin,
          forkSnapshotXmax: params.forkSnapshotXmax,
          targetCommitTs: tgt.commitTs,
        });
        continue;
      }
      plannedOps.push({ ...op });
      continue;
    }

    // UPDATE or DELETE against pre-existing target row
    if (!tgt.exists) {
      conflicts.push({
        kind: "WRITE_WRITE_CONFLICT",
        schema: op.schema,
        table: op.table,
        pk: op.pkKey,
        detail: `Row (${op.pkKey}) ${op.op === "UPDATE" ? "updated" : "deleted"} on source was deleted on target ${fullName} after fork`,
        forkSnapshotXmax: params.forkSnapshotXmax,
      });
      continue;
    }

    const targetXminStr = tgt.xmin ?? "0";
    const targetXmin = BigInt(targetXminStr);
    // CRITICAL: FrozenTransactionId = 2 (and BootstrapTransactionId = 1) mean the tuple was
    // frozen by VACUUM FREEZE / autovacuum and is guaranteed pre-fork visible — NOT a conflict!
    const isFrozen = targetXmin <= 2n;

    let modifiedAfterFork = false;
    let reason = "";
    if (!isFrozen) {
      if (forkXmax > 0n && targetXmin >= forkXmax) {
        modifiedAfterFork = true;
        reason = `target modified row after fork (target_xmin=${targetXminStr} >= fork_xmax=${params.forkSnapshotXmax})`;
      } else if (tgt.commitTs && !Number.isNaN(forkTsMs)) {
        const commitMs = Date.parse(tgt.commitTs);
        if (!Number.isNaN(commitMs) && commitMs > forkTsMs) {
          modifiedAfterFork = true;
          reason = `target modified row at ${tgt.commitTs} after fork (${params.forkedAt})`;
        }
      }
    }

    if (modifiedAfterFork) {
      conflicts.push({
        kind: "WRITE_WRITE_CONFLICT",
        schema: op.schema,
        table: op.table,
        pk: op.pkKey,
        detail: `${reason} on ${fullName} (${op.pkKey})`,
        targetXmin: targetXminStr,
        forkSnapshotXmax: params.forkSnapshotXmax,
        targetCommitTs: tgt.commitTs,
      });
      continue;
    }

    plannedOps.push({ ...op, expectedTargetXmin: targetXminStr });
  }

  return { conflicts, plannedOps };
}

/**
 * Generates an atomic `REPEATABLE READ` PostgreSQL transaction that applies all additive DDL
 * and DML with strict `xmin::text = '<expectedTargetXmin>'` Compare-And-Swap guards on every
 * UPDATE and DELETE. Any concurrent modification on target raises SQLSTATE 40001 and rolls
 * back 100% of the merge transaction atomically.
 */
export function buildMergeTransactionSql(params: {
  schemaDelta: SchemaDeltaPlan;
  ops: CoalescedRowOp[];
  lineageNote?: { machineId: string; sourceBranch: string };
}): string {
  const lines: string[] = ["BEGIN ISOLATION LEVEL REPEATABLE READ;"];

  for (const t of params.schemaDelta.createTables) {
    lines.push(t.sql);
  }
  for (const c of params.schemaDelta.addColumns) {
    lines.push(c.sql);
  }

  if (params.ops.length > 0) {
    lines.push("DO $vxpg_merge$");
    lines.push("DECLARE");
    lines.push("  _n INTEGER;");
    lines.push("BEGIN");

    for (const op of params.ops) {
      const tbl = qualTable(op.schema, op.table);
      const pkWhere = op.pkValues
        .map((c) => (c.isNull ? `${quoteIdent(c.name)} IS NULL` : `${quoteIdent(c.name)} = ${formatSqlLiteral(c)}`))
        .join(" AND ");

      if (op.op === "INSERT") {
        const usableCols = op.columns.filter((c) => !c.unchangedToast);
        const colList = usableCols.map((c) => quoteIdent(c.name)).join(", ");
        const valList = usableCols.map((c) => formatSqlLiteral(c)).join(", ");
        lines.push(`  INSERT INTO ${tbl} (${colList}) VALUES (${valList});`);
      } else if (op.op === "UPDATE") {
        const pkNames = new Set(op.pkValues.map((c) => c.name));
        const setCols = op.columns.filter((c) => !c.unchangedToast && !pkNames.has(c.name));
        if (setCols.length === 0) continue;
        const setClause = setCols.map((c) => `${quoteIdent(c.name)} = ${formatSqlLiteral(c)}`).join(", ");
        const casClause = op.expectedTargetXmin ? ` AND xmin::text = '${op.expectedTargetXmin.replace(/'/g, "''")}'` : "";
        lines.push(`  UPDATE ${tbl} SET ${setClause} WHERE ${pkWhere}${casClause};`);
        lines.push("  GET DIAGNOSTICS _n = ROW_COUNT;");
        lines.push("  IF _n <> 1 THEN");
        lines.push(
          `    RAISE EXCEPTION 'VXPG_XMIN_CAS_CONFLICT: ${op.schema}.${op.table} pk=${op.pkKey.replace(/'/g, "''")} expected_xmin=${(op.expectedTargetXmin ?? "").replace(/'/g, "''")}' USING ERRCODE = '40001';`,
        );
        lines.push("  END IF;");
      } else if (op.op === "DELETE") {
        const casClause = op.expectedTargetXmin ? ` AND xmin::text = '${op.expectedTargetXmin.replace(/'/g, "''")}'` : "";
        lines.push(`  DELETE FROM ${tbl} WHERE ${pkWhere}${casClause};`);
        lines.push("  GET DIAGNOSTICS _n = ROW_COUNT;");
        lines.push("  IF _n <> 1 THEN");
        lines.push(
          `    RAISE EXCEPTION 'VXPG_XMIN_CAS_CONFLICT: ${op.schema}.${op.table} pk=${op.pkKey.replace(/'/g, "''")} expected_xmin=${(op.expectedTargetXmin ?? "").replace(/'/g, "''")}' USING ERRCODE = '40001';`,
        );
        lines.push("  END IF;");
      }
    }

    lines.push("END");
    lines.push("$vxpg_merge$;");
  }

  for (const idx of params.schemaDelta.createIndexes) {
    lines.push(idx.sql);
  }

  if (params.lineageNote) {
    const safeMid = params.lineageNote.machineId.replace(/'/g, "''");
    const safeSrc = params.lineageNote.sourceBranch.replace(/'/g, "''");
    lines.push(
      `INSERT INTO _vxpg_lineage (machine_id, event, lsn) SELECT '${safeMid}', 'merged-from-${safeSrc}', pg_current_wal_lsn()::text WHERE to_regclass('public._vxpg_lineage') IS NOT NULL;`,
    );
  }

  lines.push("COMMIT;");
  return lines.join("\n") + "\n";
}

async function execPsqlJsonValue<T>(
  client: Client,
  store: StateStore,
  branchName: string,
  sql: string,
  database: string,
): Promise<T> {
  const branch = store.requireBranch(branchName);
  if (typeof client.machine.exec === "function") {
    const b64 = Buffer.from(sql, "utf8").toString("base64");
    const res = await client.machine.exec(
      branch.machineId as MachineId,
      [
        "sh",
        "-c",
        `echo '${b64}' | base64 -d | psql -U postgres -h 127.0.0.1 -d "$VXPG_DB" -X -q -t -A -v ON_ERROR_STOP=1`,
      ],
      { env: { PGPASSWORD: branch.password, VXPG_DB: database }, timeout: 60 },
    );
    const out = new TextDecoder().decode(res.output).trim();
    const err = new TextDecoder().decode(res.errors).trim();
    if (res.code !== 0) {
      throw new Error(err || out || `psql exited with code ${res.code}`);
    }
    return JSON.parse(out || "null") as T;
  }

  const r = await runBranchSQL(client, store, branchName, sql, database);
  if (r.error) throw new Error(r.error);
  const raw = String(r.rows[0]?.[0] ?? "null").trim();
  return JSON.parse(raw) as T;
}

async function execPsqlScript(
  client: Client,
  store: StateStore,
  branchName: string,
  sqlScript: string,
  database: string,
): Promise<string> {
  const branch = store.requireBranch(branchName);
  if (typeof client.machine.exec === "function") {
    const b64 = Buffer.from(sqlScript, "utf8").toString("base64");
    const res = await client.machine.exec(
      branch.machineId as MachineId,
      [
        "sh",
        "-c",
        `echo '${b64}' | base64 -d | psql -U postgres -h 127.0.0.1 -d "$VXPG_DB" -X -q -t -A -v ON_ERROR_STOP=1`,
      ],
      { env: { PGPASSWORD: branch.password, VXPG_DB: database }, timeout: 90 },
    );
    const out = new TextDecoder().decode(res.output).trim();
    const err = new TextDecoder().decode(res.errors).trim();
    if (res.code !== 0) {
      throw new Error(err || out || `psql script failed with exit code ${res.code}`);
    }
    return out;
  }

  const r = await runBranchSQL(client, store, branchName, sqlScript, database);
  if (r.error) throw new Error(r.error);
  return String(r.rows[0]?.[0] ?? "");
}

const INTROSPECT_SCHEMAS_SQL = `
SELECT COALESCE(json_agg(t ORDER BY t.schema, t.table), '[]'::json)::text
FROM (
  SELECT
    n.nspname AS schema,
    c.relname AS "table",
    COALESCE((
      SELECT json_agg(json_build_object(
        'name', a.attname,
        'type', format_type(a.atttypid, a.atttypmod),
        'notNull', a.attnotnull,
        'defaultExpr', pg_get_expr(ad.adbin, ad.adrelid),
        'attnum', a.attnum
      ) ORDER BY a.attnum)
      FROM pg_attribute a
      LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    ), '[]'::json) AS columns,
    COALESCE((
      SELECT json_agg(a.attname ORDER BY k.ord)
      FROM pg_index i
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
      WHERE i.indrelid = c.oid AND i.indisprimary
    ), '[]'::json) AS "pkColumns",
    COALESCE((
      SELECT json_agg(json_build_object(
        'name', ic.relname,
        'definition', pg_get_indexdef(i.indexrelid)
      ) ORDER BY ic.relname)
      FROM pg_index i
      JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE i.indrelid = c.oid AND NOT i.indisprimary
    ), '[]'::json) AS "secondaryIndexes"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND c.relname NOT LIKE '_vxpg_%'
) t;
`;

async function introspectUserTables(
  client: Client,
  store: StateStore,
  branchName: string,
  database: string,
): Promise<Map<string, TableSchemaInfo>> {
  const rows = await execPsqlJsonValue<TableSchemaInfo[]>(client, store, branchName, INTROSPECT_SCHEMAS_SQL, database);
  const map = new Map<string, TableSchemaInfo>();
  for (const r of rows ?? []) {
    map.set(`${r.schema}.${r.table}`, r);
  }
  return map;
}

async function fetchTargetRowVersions(
  client: Client,
  store: StateStore,
  targetBranch: string,
  database: string,
  ops: CoalescedRowOp[],
  newTables: Set<string>,
): Promise<Map<string, TargetRowVersion>> {
  const out = new Map<string, TargetRowVersion>();
  const byTable = new Map<string, CoalescedRowOp[]>();
  for (const op of ops) {
    const fullName = `${op.schema}.${op.table}`;
    if (newTables.has(fullName)) continue;
    const list = byTable.get(fullName) ?? [];
    list.push(op);
    byTable.set(fullName, list);
  }

  for (const [fullName, tableOps] of byTable.entries()) {
    const sample = tableOps[0]!;
    const tbl = qualTable(sample.schema, sample.table);
    const selects = tableOps.map((op) => {
      const pkWhere = op.pkValues
        .map((c) => (c.isNull ? `${quoteIdent(c.name)} IS NULL` : `${quoteIdent(c.name)} = ${formatSqlLiteral(c)}`))
        .join(" AND ");
      const keyLit = op.pkKey.replace(/'/g, "''");
      return `SELECT '${keyLit}' AS pk_key, t.xmin::text AS xmin, CASE WHEN current_setting('track_commit_timestamp', true) = 'on' THEN to_char(pg_xact_commit_timestamp(t.xmin) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE NULL END AS commit_ts FROM ${tbl} t WHERE ${pkWhere}`;
    });

    const query = `SELECT COALESCE(json_agg(q), '[]'::json)::text FROM (${selects.join(" UNION ALL ")}) q;`;
    const rows = await execPsqlJsonValue<Array<{ pk_key: string; xmin: string; commit_ts: string | null }>>(
      client,
      store,
      targetBranch,
      query,
      database,
    );
    const foundByPk = new Map<string, TargetRowVersion>();
    for (const r of rows ?? []) {
      foundByPk.set(r.pk_key, { exists: true, xmin: r.xmin, commitTs: r.commit_ts });
    }
    for (const op of tableOps) {
      out.set(`${fullName}::${op.pkKey}`, foundByPk.get(op.pkKey) ?? { exists: false });
    }
  }

  return out;
}

/**
 * Conflict-checked, throwaway-fork-rehearsed, atomic `xmin`-CAS live branch merge.
 *
 * 1. Extracts row-level DML deltas from the child-local `test_decoding` logical slot
 *    (`vxpg_branch_delta`, zero WAL retention on `main`) + compares schema catalogs.
 * 2. Checks every touched row on `<target>` against `forkSnapshotXmax` + `pg_xact_commit_timestamp`
 *    (safely honoring `FrozenTransactionId = 2`), aborting with zero target mutations on conflict.
 * 3. Forks an isolated throwaway rehearsal branch from current `<target>`, replays the merge
 *    transaction, runs `amcheck` (`verify_heapam` + `bt_index_check`) + optional `--verify` SQL,
 *    and destroys the rehearsal branch in `finally`.
 * 4. Executes the exact rehearsed transaction atomically on live `<target>` inside `REPEATABLE READ`
 *    with `WHERE <pk> AND xmin::text = '<expected>'` Compare-And-Swap guards so concurrent target
 *    writes abort cleanly (SQLSTATE 40001) instead of silently overwriting.
 */
const PG_LSN_RE = /^[0-9A-Fa-f]+\/[0-9A-Fa-f]+$/;

/**
 * Builds the Stage 1 logical slot peek query returning both the maximum peeked LSN
 * (for Stage 4 `upto_lsn` pinning) and ordered `test_decoding` lines.
 */
export function buildSlotPeekQuery(slotName: string): string {
  const safeSlot = slotName.replace(/[^a-zA-Z0-9_]/g, "_");
  return `SELECT json_build_object('maxLsn', MAX(lsn)::text, 'lines', COALESCE(json_agg(data ORDER BY lsn), '[]'::json))::text FROM pg_logical_slot_peek_changes('${safeSlot}', NULL, NULL, 'include-xids', 'false');`;
}

/**
 * Builds the Stage 4 logical slot consume query pinned strictly to `uptoLsn` so any
 * write arriving on the child branch during rehearsal is never silently consumed.
 */
export function buildSlotConsumeQuery(slotName: string, uptoLsn: string): string {
  const safeSlot = slotName.replace(/[^a-zA-Z0-9_]/g, "_");
  if (!PG_LSN_RE.test(uptoLsn)) {
    throw new Error(`Invalid PostgreSQL LSN for slot consume: "${uptoLsn}"`);
  }
  return `SELECT json_build_object('n', count(*))::text FROM pg_logical_slot_get_changes('${safeSlot}', '${uptoLsn}'::pg_lsn, NULL, 'include-xids', 'false');`;
}

export async function mergeBranch(
  client: Client,
  store: StateStore,
  sourceName: string,
  targetName: string,
  options: MergeBranchOptions = {},
): Promise<MergeBranchResult> {
  const t0 = Date.now();
  if (sourceName === targetName) {
    throw new Error(`Cannot merge branch "${sourceName}" into itself`);
  }

  const source = store.requireBranch(sourceName);
  const target = store.requireBranch(targetName);
  const database = options.database ?? "postgres";
  const slotName = (options.slotName ?? source.deltaSlotName ?? "vxpg_branch_delta").replace(/[^a-zA-Z0-9_]/g, "_");
  const dryRun = options.dryRun === true;

  // Ensure both source and target are awake.
  if ((await syncBranchPhase(client, store, sourceName)) !== "running") {
    await wakeBranch(client, store, sourceName);
  }
  if ((await syncBranchPhase(client, store, targetName)) !== "running") {
    await wakeBranch(client, store, targetName);
  }

  // Stage 1: Introspect schemas + peek logical changes from child-local slot.
  const [sourceSchemas, targetSchemas] = await Promise.all([
    introspectUserTables(client, store, sourceName, database),
    introspectUserTables(client, store, targetName, database),
  ]);

  const schemaDelta = planSchemaDelta(sourceSchemas, targetSchemas);
  const newTableSet = new Set(schemaDelta.createTables.map((t) => `${t.schema}.${t.table}`));

  const peekSql = buildSlotPeekQuery(slotName);
  const peeked = await execPsqlJsonValue<{ maxLsn: string | null; lines: string[] } | string[]>(
    client,
    store,
    sourceName,
    peekSql,
    database,
  );
  const rawLines = Array.isArray(peeked) ? peeked : (peeked?.lines ?? []);
  const maxPeekedLsn =
    !Array.isArray(peeked) && typeof peeked?.maxLsn === "string" && PG_LSN_RE.test(peeked.maxLsn)
      ? peeked.maxLsn
      : null;

  const parsedChanges: ParsedDecodingChange[] = [];
  const parseConflicts: MergeConflict[] = [];
  for (const line of rawLines ?? []) {
    try {
      const parsed = parseTestDecodingLine(line);
      if (parsed) parsedChanges.push(parsed);
    } catch (err) {
      parseConflicts.push({
        kind: "SCHEMA_CONFLICT",
        schema: "public",
        table: "*",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const { ops: coalescedOps, conflicts: coalesceConflicts } = coalesceBranchOps(parsedChanges, sourceSchemas);

  // Stage 2: Conflict detection against live target row versions.
  const targetVersions = await fetchTargetRowVersions(
    client,
    store,
    targetName,
    database,
    coalescedOps,
    newTableSet,
  );

  const { conflicts: rowConflicts, plannedOps } = detectMergeConflicts({
    ops: coalescedOps,
    targetVersions,
    newTables: newTableSet,
    forkSnapshotXmax: source.forkSnapshotXmax,
    forkedAt: source.forkedAt ?? source.createdAt,
  });

  const allConflicts = [...schemaDelta.conflicts, ...parseConflicts, ...coalesceConflicts, ...rowConflicts];
  const dmlCounts = {
    rawDecodingChanges: parsedChanges.length,
    coalescedInserts: plannedOps.filter((o) => o.op === "INSERT").length,
    coalescedUpdates: plannedOps.filter((o) => o.op === "UPDATE").length,
    coalescedDeletes: plannedOps.filter((o) => o.op === "DELETE").length,
    xminCasGuardedOps: plannedOps.filter((o) => o.expectedTargetXmin !== undefined).length,
  };
  const schemaChanges = {
    tablesCreated: schemaDelta.createTables.length,
    columnsAdded: schemaDelta.addColumns.length,
    indexesCreated: schemaDelta.createIndexes.length,
  };

  if (allConflicts.length > 0) {
    return {
      ok: false,
      sourceBranch: sourceName,
      targetBranch: targetName,
      database,
      slotName,
      dryRun,
      forkSnapshotXmax: source.forkSnapshotXmax,
      forkedAt: source.forkedAt ?? source.createdAt,
      abortedReason: `Detected ${allConflicts.length} merge conflict(s); zero mutations applied to "${targetName}"`,
      conflicts: allConflicts,
      schemaChanges,
      dmlCounts,
      applied: false,
      leakedRehearsalMachines: 0,
      durationMs: Date.now() - t0,
    };
  }

  const mergeSqlForRehearsal = buildMergeTransactionSql({
    schemaDelta,
    ops: plannedOps,
  });

  if (dryRun) {
    return {
      ok: true,
      sourceBranch: sourceName,
      targetBranch: targetName,
      database,
      slotName,
      dryRun: true,
      forkSnapshotXmax: source.forkSnapshotXmax,
      forkedAt: source.forkedAt ?? source.createdAt,
      conflicts: [],
      schemaChanges,
      dmlCounts,
      applied: false,
      leakedRehearsalMachines: 0,
      durationMs: Date.now() - t0,
    };
  }

  // Track merge operation in SQLite WAL so even SIGKILL during rehearsal is reconcilable.
  const opId = `merge-${sourceName}-into-${targetName}-${Date.now().toString(36)}`;
  store.beginOp({
    id: opId,
    kind: "merge",
    startedAt: new Date().toISOString(),
    branch: targetName,
    source: sourceName,
    target: targetName,
    step: "rehearsing",
    createdMachineIds: [],
    createdDiskIds: [],
    createdPointIds: [],
  });

  // Stage 3: Mandatory throwaway CoW fork rehearsal + pg_amcheck + optional --verify SQL.
  let rehearsal: MergeRehearsalSummary | undefined;
  let leakedRehearsalMachines = 0;

  if (!options.skipRehearsal) {
    const rehName = `merge-reh-${Date.now().toString(36).slice(-5)}`;
    const rf0 = Date.now();
    const { branch: rehBr, point: rehPt } = await forkBranch(client, store, targetName, rehName, {
      isolateNetwork: true,
      allowEgress: false,
      autoHibernateSec: 0,
      trackDelta: false,
    });
    const rehForkMs = Date.now() - rf0;
    store.updateOp(opId, {
      step: "rehearsal-forked",
      createdMachineIds: [rehBr.machineId],
      createdPointIds: [rehPt.id],
    });

    let applyMs = 0;
    let amcheckSupported = false;
    let amcheckHeapCorruptions = 0;
    let amcheckIndexesChecked = 0;
    let verifySqlPassed = true;
    let rehErr: string | undefined;
    let destroyedCleanly = false;

    try {
      const ra0 = Date.now();
      await execPsqlScript(client, store, rehName, mergeSqlForRehearsal, database);
      applyMs = Date.now() - ra0;

      // Run amcheck (verify_heapam + bt_index_check) across all touched tables if extension exists.
      const touchedTables = Array.from(
        new Set([
          ...plannedOps.map((o) => `${o.schema}.${o.table}`),
          ...schemaDelta.createTables.map((t) => `${t.schema}.${t.table}`),
          ...schemaDelta.addColumns.map((c) => `${c.schema}.${c.table}`),
        ]),
      );

      if (touchedTables.length > 0) {
        const extCheck = await execPsqlJsonValue<{ hasAmcheck: boolean }>(
          client,
          store,
          rehName,
          `SELECT json_build_object('hasAmcheck', EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'amcheck'))::text;`,
          database,
        ).catch(() => ({ hasAmcheck: false }));

        if (extCheck?.hasAmcheck) {
          amcheckSupported = true;
          for (const fullName of touchedTables) {
            const [s, t] = fullName.split(".");
            const rel = qualTable(s!, t!);
            const acRes = await execPsqlJsonValue<{ corruptions: number; indexes: number }>(
              client,
              store,
              rehName,
              `SELECT json_build_object(
                'corruptions', (SELECT count(*) FROM verify_heapam('${rel.replace(/'/g, "''")}', true, false)),
                'indexes', (
                  SELECT count(*) FROM (
                    SELECT bt_index_check(i.indexrelid, true)
                    FROM pg_index i
                    JOIN pg_class c ON c.oid = i.indrelid
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    JOIN pg_class ic ON ic.oid = i.indexrelid
                    JOIN pg_am am ON am.oid = ic.relam
                    WHERE n.nspname = '${s!.replace(/'/g, "''")}' AND c.relname = '${t!.replace(/'/g, "''")}' AND am.amname = 'btree'
                  ) _idx
                )
              )::text;`,
              database,
            );
            amcheckHeapCorruptions += Number(acRes?.corruptions ?? 0);
            amcheckIndexesChecked += Number(acRes?.indexes ?? 0);
          }
          if (amcheckHeapCorruptions > 0) {
            throw new Error(`amcheck detected ${amcheckHeapCorruptions} heap corruption(s) on rehearsal fork`);
          }
        }
      }

      if (options.verifySql) {
        const vOut = await execPsqlScript(client, store, rehName, options.verifySql, database);
        const trimmed = vOut.trim().toLowerCase();
        if (trimmed === "f" || trimmed === "false" || trimmed === "0") {
          verifySqlPassed = false;
          throw new Error(`Rehearsal --verify SQL returned falsy result: "${vOut.trim()}"`);
        }
      }
    } catch (err) {
      rehErr = err instanceof Error ? err.message : String(err);
    } finally {
      try {
        await destroyBranch(client, store, rehName);
        destroyedCleanly = true;
      } catch {
        leakedRehearsalMachines++;
      }
    }

    rehearsal = {
      rehearsalBranch: rehName,
      rehearsalMachineId: rehBr.machineId,
      forkMs: rehForkMs,
      applyMs,
      amcheckSupported,
      amcheckHeapCorruptions,
      amcheckIndexesChecked,
      verifySqlPassed,
      destroyedCleanly,
      ...(rehErr ? { error: rehErr } : {}),
    };

    if (rehErr) {
      store.completeOp(opId);
      return {
        ok: false,
        sourceBranch: sourceName,
        targetBranch: targetName,
        database,
        slotName,
        dryRun: false,
        forkSnapshotXmax: source.forkSnapshotXmax,
        forkedAt: source.forkedAt ?? source.createdAt,
        abortedReason: `Throwaway fork rehearsal failed: ${rehErr}`,
        conflicts: [],
        schemaChanges,
        dmlCounts,
        rehearsal,
        applied: false,
        leakedRehearsalMachines,
        durationMs: Date.now() - t0,
      };
    }
  }

  // Stage 4: Atomic single-transaction xmin-CAS apply on live target.
  const mergeSqlForTarget = buildMergeTransactionSql({
    schemaDelta,
    ops: plannedOps,
    lineageNote: { machineId: target.machineId, sourceBranch: sourceName },
  });

  store.updateOp(opId, { step: "applying-target" });
  const a0 = Date.now();
  try {
    await execPsqlScript(client, store, targetName, mergeSqlForTarget, database);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.completeOp(opId);
    const isCas = msg.includes("VXPG_XMIN_CAS_CONFLICT") || msg.includes("40001");
    return {
      ok: false,
      sourceBranch: sourceName,
      targetBranch: targetName,
      database,
      slotName,
      dryRun: false,
      forkSnapshotXmax: source.forkSnapshotXmax,
      forkedAt: source.forkedAt ?? source.createdAt,
      abortedReason: isCas
        ? `Concurrent modification detected on "${targetName}" during atomic xmin-CAS apply (rolled back cleanly): ${msg}`
        : `Atomic apply failed on "${targetName}" (rolled back cleanly): ${msg}`,
      conflicts: isCas
        ? [
            {
              kind: "XMIN_CAS_CONFLICT",
              schema: "public",
              table: "*",
              detail: msg,
            },
          ]
        : [],
      schemaChanges,
      dmlCounts,
      rehearsal,
      applied: false,
      leakedRehearsalMachines,
      durationMs: Date.now() - t0,
    };
  }
  const applyMs = Date.now() - a0;

  // Advance / consume source's logical slot strictly up to maxPeekedLsn (`upto_lsn`) so any
  // concurrent write arriving on the child branch during rehearsal is preserved for the next merge.
  let slotChangesConsumed = 0;
  if (maxPeekedLsn) {
    try {
      const consumed = await execPsqlJsonValue<{ n: number }>(
        client,
        store,
        sourceName,
        buildSlotConsumeQuery(slotName, maxPeekedLsn),
        database,
      );
      slotChangesConsumed = Number(consumed?.n ?? 0);
    } catch {
      // non-fatal
    }
  }

  store.completeOp(opId);
  return {
    ok: true,
    sourceBranch: sourceName,
    targetBranch: targetName,
    database,
    slotName,
    dryRun: false,
    forkSnapshotXmax: source.forkSnapshotXmax,
    forkedAt: source.forkedAt ?? source.createdAt,
    conflicts: [],
    schemaChanges,
    dmlCounts,
    rehearsal,
    applied: true,
    applyMs,
    slotChangesConsumed,
    leakedRehearsalMachines,
    durationMs: Date.now() - t0,
  };
}

export function formatMergeReport(r: MergeBranchResult): string {
  const lines: string[] = [];
  const tag = r.ok ? (r.dryRun ? "[DRY-RUN OK]" : "[MERGED]") : "[ABORTED]";
  lines.push(`${tag} vxpg merge ${r.sourceBranch} -> ${r.targetBranch} (db=${r.database}, slot=${r.slotName}) in ${r.durationMs} ms`);
  lines.push(
    `  Schema delta : +${r.schemaChanges.tablesCreated} tables, +${r.schemaChanges.columnsAdded} columns, +${r.schemaChanges.indexesCreated} indexes`,
  );
  lines.push(
    `  Row delta    : ${r.dmlCounts.rawDecodingChanges} decoded -> +${r.dmlCounts.coalescedInserts} INSERT, ~${r.dmlCounts.coalescedUpdates} UPDATE, -${r.dmlCounts.coalescedDeletes} DELETE (${r.dmlCounts.xminCasGuardedOps} xmin-CAS guarded)`,
  );
  if (r.rehearsal) {
    lines.push(
      `  Rehearsal    : ${r.rehearsal.rehearsalBranch} (fork ${r.rehearsal.forkMs} ms, apply ${r.rehearsal.applyMs} ms, amcheck=${r.rehearsal.amcheckSupported ? `${r.rehearsal.amcheckHeapCorruptions} corrupt / ${r.rehearsal.amcheckIndexesChecked} idx` : "n/a"}, destroyed=${r.rehearsal.destroyedCleanly})`,
    );
  }
  if (r.applied) {
    lines.push(`  Target apply : committed atomically in ${r.applyMs ?? 0} ms (consumed ${r.slotChangesConsumed ?? 0} slot records, leaked VMs=${r.leakedRehearsalMachines})`);
  }
  if (r.abortedReason) {
    lines.push(`  Reason       : ${r.abortedReason}`);
  }
  for (const c of r.conflicts) {
    lines.push(`  [CONFLICT] ${c.kind} ${c.schema}.${c.table}${c.pk ? ` (${c.pk})` : ""}: ${c.detail}`);
  }
  return lines.join("\n");
}

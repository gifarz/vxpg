import type { Client } from "virtax";
import type { StateStore } from "./store.js";
import { getBranchMetrics } from "./virtax.js";
import type { TableMetric } from "./types.js";

export interface TableDiffRow {
  table: string;
  branchARows: number | null;
  branchBRows: number | null;
  branchABytes: number | null;
  branchBBytes: number | null;
  schemaChanged?: boolean;
  writesChanged?: boolean;
  status: "same" | "changed" | "only-a" | "only-b";
}

export interface BranchDiffReport {
  branchA: string;
  branchB: string;
  lsnA: string;
  lsnB: string;
  sizeABytes: number;
  sizeBBytes: number;
  tables: TableDiffRow[];
}

export function computeTableDiff(tablesA: TableMetric[], tablesB: TableMetric[]): TableDiffRow[] {
  const mapA = new Map(tablesA.map((t) => [`${t.schema}.${t.name}`, t]));
  const mapB = new Map(tablesB.map((t) => [`${t.schema}.${t.name}`, t]));
  const allNames = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();

  return allNames.map((name) => {
    const a = mapA.get(name);
    const b = mapB.get(name);
    if (a && !b) {
      return {
        table: name,
        branchARows: a.rowCount,
        branchBRows: null,
        branchABytes: a.bytes,
        branchBBytes: null,
        status: "only-a",
      };
    }
    if (!a && b) {
      return {
        table: name,
        branchARows: null,
        branchBRows: b.rowCount,
        branchABytes: null,
        branchBBytes: b.bytes,
        status: "only-b",
      };
    }
    const schemaChanged = Boolean(a!.schemaHash && b!.schemaHash && a!.schemaHash !== b!.schemaHash);
    const writesChanged = Boolean(a!.writeSig && b!.writeSig && a!.writeSig !== b!.writeSig);
    const status =
      a!.rowCount === b!.rowCount && a!.bytes === b!.bytes && !schemaChanged && !writesChanged ? "same" : "changed";
    return {
      table: name,
      branchARows: a!.rowCount,
      branchBRows: b!.rowCount,
      branchABytes: a!.bytes,
      branchBBytes: b!.bytes,
      ...(schemaChanged ? { schemaChanged: true } : {}),
      ...(writesChanged ? { writesChanged: true } : {}),
      status,
    };
  });
}

export async function diffBranches(
  client: Client,
  store: StateStore,
  branchA: string,
  branchB: string,
): Promise<BranchDiffReport> {
  const [mA, mB] = await Promise.all([
    getBranchMetrics(client, store, branchA),
    getBranchMetrics(client, store, branchB),
  ]);
  return {
    branchA,
    branchB,
    lsnA: mA.lsn,
    lsnB: mB.lsn,
    sizeABytes: mA.dbSizeBytes,
    sizeBBytes: mB.dbSizeBytes,
    tables: computeTableDiff(mA.tables, mB.tables),
  };
}

export function formatDiffTable(report: BranchDiffReport): string {
  const lines: string[] = [];
  lines.push(`Diff: ${report.branchA} (LSN ${report.lsnA}) <-> ${report.branchB} (LSN ${report.lsnB})`);
  lines.push(`DB Size: ${report.sizeABytes} B vs ${report.sizeBBytes} B`);
  lines.push("");
  lines.push(`${"TABLE".padEnd(28)} ${report.branchA.padStart(10)} ${report.branchB.padStart(10)}  STATUS`);
  lines.push("-".repeat(64));
  if (report.tables.length === 0) {
    lines.push("(no user tables in either branch)");
  }
  for (const row of report.tables) {
    const a = row.branchARows === null ? "-" : String(row.branchARows);
    const b = row.branchBRows === null ? "-" : String(row.branchBRows);
    lines.push(`${row.table.padEnd(28)} ${a.padStart(10)} ${b.padStart(10)}  ${row.status}`);
  }
  return lines.join("\n");
}

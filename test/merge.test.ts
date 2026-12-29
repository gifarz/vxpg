import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMergeTransactionSql,
  buildSlotConsumeQuery,
  buildSlotPeekQuery,
  coalesceBranchOps,
  detectMergeConflicts,
  mergeBranch,
  parseTestDecodingLine,
  planSchemaDelta,
  type TableSchemaInfo,
  type TargetRowVersion,
} from "../src/merge.js";
import { StateStore } from "../src/store.js";

describe("vxpg merge — parser, coalescer, conflict detector, and xmin-CAS apply", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("parses test_decoding INSERT/UPDATE/DELETE lines with quotes, colons, NULLs, arrays, and unchanged-toast", () => {
    expect(parseTestDecodingLine("BEGIN")).toBeNull();
    expect(parseTestDecodingLine("COMMIT")).toBeNull();
    expect(parseTestDecodingLine("table public._vxpg_lineage: INSERT: id[bigint]:1")).toBeNull();

    const ins = parseTestDecodingLine(
      `table public.accounts: INSERT: id[integer]:42 owner[character varying]:'O''Brien: admin' balance[numeric]:1250.50 tags[text[]]:'{a,b}' note[text]:null`,
    );
    expect(ins).not.toBeNull();
    expect(ins!.op).toBe("INSERT");
    expect(ins!.schema).toBe("public");
    expect(ins!.table).toBe("accounts");
    expect(ins!.columns).toHaveLength(5);
    expect(ins!.columns[0]).toMatchObject({ name: "id", type: "integer", value: "42", quoted: false });
    expect(ins!.columns[1]).toMatchObject({
      name: "owner",
      type: "character varying",
      value: "O'Brien: admin",
      quoted: true,
    });
    expect(ins!.columns[4]).toMatchObject({ name: "note", isNull: true });

    const updToast = parseTestDecodingLine(
      `table public.docs: UPDATE: id[integer]:7 body[text]:unchanged-toast-datum title[text]:'hello world'`,
    );
    expect(updToast!.columns[1]).toMatchObject({ name: "body", unchangedToast: true });
    expect(updToast!.columns[2]).toMatchObject({ name: "title", value: "hello world" });

    const pkChange = parseTestDecodingLine(
      `table public.accounts: UPDATE: old-key: id[integer]:10 new-tuple: id[integer]:11 owner[text]:'alice'`,
    );
    expect(pkChange!.oldKey).toHaveLength(1);
    expect(pkChange!.oldKey![0]!.value).toBe("10");
    expect(pkChange!.columns[0]!.value).toBe("11");

    expect(() => parseTestDecodingLine(`table public.accounts: TRUNCATE: (no-flags)`)).toThrow(/TRUNCATE/);
  });

  it("coalesces multi-step branch edits cleanly (INSERT+UPDATE->INSERT, INSERT+DELETE->noop, UPDATE+DELETE->DELETE)", () => {
    const schemas = new Map<string, TableSchemaInfo>([
      [
        "public.accounts",
        {
          schema: "public",
          table: "accounts",
          columns: [
            { name: "id", type: "integer", notNull: true, defaultExpr: null, attnum: 1 },
            { name: "balance", type: "integer", notNull: true, defaultExpr: null, attnum: 2 },
            { name: "note", type: "text", notNull: false, defaultExpr: null, attnum: 3 },
          ],
          pkColumns: ["id"],
          secondaryIndexes: [],
        },
      ],
    ]);

    const lines = [
      `table public.accounts: INSERT: id[integer]:501 balance[integer]:100 note[text]:'v1'`,
      `table public.accounts: UPDATE: id[integer]:501 balance[integer]:250 note[text]:unchanged-toast-datum`,
      `table public.accounts: INSERT: id[integer]:502 balance[integer]:10 note[text]:'ephemeral'`,
      `table public.accounts: DELETE: id[integer]:502`,
      `table public.accounts: UPDATE: id[integer]:5 balance[integer]:555 note[text]:'edit1'`,
      `table public.accounts: UPDATE: id[integer]:5 balance[integer]:666 note[text]:'edit2'`,
      `table public.accounts: UPDATE: id[integer]:6 balance[integer]:777 note[text]:'gone'`,
      `table public.accounts: DELETE: id[integer]:6`,
    ];

    const parsed = lines.map((l) => parseTestDecodingLine(l)!).filter(Boolean);
    const { ops, conflicts } = coalesceBranchOps(parsed, schemas);
    expect(conflicts).toHaveLength(0);
    expect(ops).toHaveLength(3);
    expect(ops[0]).toMatchObject({ op: "INSERT", pkKey: "id=501" });
    expect(ops[0]!.columns.find((c) => c.name === "balance")!.value).toBe("250");
    expect(ops[0]!.columns.find((c) => c.name === "note")!.value).toBe("v1");
    expect(ops[1]).toMatchObject({ op: "UPDATE", pkKey: "id=5" });
    expect(ops[1]!.columns.find((c) => c.name === "balance")!.value).toBe("666");
    expect(ops[2]).toMatchObject({ op: "DELETE", pkKey: "id=6" });
  });

  it("detects WRITE_WRITE_CONFLICT & INSERT_CONFLICT while honoring FrozenTransactionId=2 without false positives", () => {
    const schemas = new Map<string, TableSchemaInfo>([
      [
        "public.accounts",
        {
          schema: "public",
          table: "accounts",
          columns: [
            { name: "id", type: "integer", notNull: true, defaultExpr: null, attnum: 1 },
            { name: "balance", type: "integer", notNull: true, defaultExpr: null, attnum: 2 },
          ],
          pkColumns: ["id"],
          secondaryIndexes: [],
        },
      ],
    ]);

    const parsed = [
      parseTestDecodingLine(`table public.accounts: UPDATE: id[integer]:1 balance[integer]:1050`)!, // frozen on target (xmin=2) -> SAFE
      parseTestDecodingLine(`table public.accounts: UPDATE: id[integer]:2 balance[integer]:1050`)!, // pre-fork xmin=500 < 800 -> SAFE
      parseTestDecodingLine(`table public.accounts: UPDATE: id[integer]:3 balance[integer]:9999`)!, // target updated xmin=812 >= 800 -> WRITE_WRITE_CONFLICT
      parseTestDecodingLine(`table public.accounts: DELETE: id[integer]:4`)!, // target deleted -> WRITE_WRITE_CONFLICT
      parseTestDecodingLine(`table public.accounts: INSERT: id[integer]:201 balance[integer]:500`)!, // PK exists on target -> INSERT_CONFLICT
      parseTestDecodingLine(`table public.accounts: INSERT: id[integer]:202 balance[integer]:500`)!, // disjoint PK -> SAFE
    ];

    const { ops } = coalesceBranchOps(parsed, schemas);
    const targetVersions = new Map<string, TargetRowVersion>([
      ["public.accounts::id=1", { exists: true, xmin: "2", commitTs: null }],
      ["public.accounts::id=2", { exists: true, xmin: "500", commitTs: "2026-12-29T10:00:00.000000Z" }],
      ["public.accounts::id=3", { exists: true, xmin: "812", commitTs: "2026-12-29T10:05:00.000000Z" }],
      ["public.accounts::id=4", { exists: false }],
      ["public.accounts::id=201", { exists: true, xmin: "815", commitTs: "2026-12-29T10:06:00.000000Z" }],
      ["public.accounts::id=202", { exists: false }],
    ]);

    const { conflicts, plannedOps } = detectMergeConflicts({
      ops,
      targetVersions,
      newTables: new Set(),
      forkSnapshotXmax: "800",
      forkedAt: "2026-12-29T10:01:00.000000Z",
    });

    expect(conflicts.map((c) => `${c.kind}:${c.pk}`)).toEqual([
      "WRITE_WRITE_CONFLICT:id=3",
      "WRITE_WRITE_CONFLICT:id=4",
      "INSERT_CONFLICT:id=201",
    ]);
    expect(plannedOps).toHaveLength(3);
    expect(plannedOps[0]).toMatchObject({ pkKey: "id=1", expectedTargetXmin: "2" });
    expect(plannedOps[1]).toMatchObject({ pkKey: "id=2", expectedTargetXmin: "500" });
    expect(plannedOps[2]).toMatchObject({ pkKey: "id=202", op: "INSERT" });
  });

  it("plans safe additive DDL and flags destructive/NOT-NULL-without-default schema changes as SCHEMA_CONFLICT", () => {
    const targetSchemas = new Map<string, TableSchemaInfo>([
      [
        "public.accounts",
        {
          schema: "public",
          table: "accounts",
          columns: [
            { name: "id", type: "integer", notNull: true, defaultExpr: null, attnum: 1 },
            { name: "balance", type: "integer", notNull: true, defaultExpr: null, attnum: 2 },
          ],
          pkColumns: ["id"],
          secondaryIndexes: [],
        },
      ],
    ]);

    const sourceSafe = new Map<string, TableSchemaInfo>([
      [
        "public.accounts",
        {
          schema: "public",
          table: "accounts",
          columns: [
            { name: "id", type: "integer", notNull: true, defaultExpr: null, attnum: 1 },
            { name: "balance", type: "integer", notNull: true, defaultExpr: null, attnum: 2 },
            { name: "tag", type: "text", notNull: false, defaultExpr: "'none'::text", attnum: 3 },
          ],
          pkColumns: ["id"],
          secondaryIndexes: [{ name: "idx_accounts_tag", definition: "CREATE INDEX idx_accounts_tag ON public.accounts USING btree (tag)" }],
        },
      ],
      [
        "public.agent_log",
        {
          schema: "public",
          table: "agent_log",
          columns: [
            { name: "id", type: "integer", notNull: true, defaultExpr: null, attnum: 1 },
            { name: "msg", type: "text", notNull: true, defaultExpr: null, attnum: 2 },
          ],
          pkColumns: ["id"],
          secondaryIndexes: [],
        },
      ],
    ]);

    const safePlan = planSchemaDelta(sourceSafe, targetSchemas);
    expect(safePlan.conflicts).toHaveLength(0);
    expect(safePlan.createTables).toHaveLength(1);
    expect(safePlan.addColumns).toHaveLength(1);
    expect(safePlan.createIndexes).toHaveLength(1);

    const sourceUnsafe = new Map<string, TableSchemaInfo>([
      [
        "public.accounts",
        {
          schema: "public",
          table: "accounts",
          columns: [
            { name: "id", type: "integer", notNull: true, defaultExpr: null, attnum: 1 },
            { name: "balance", type: "bigint", notNull: true, defaultExpr: null, attnum: 2 }, // type drift!
            { name: "strict_col", type: "text", notNull: true, defaultExpr: null, attnum: 3 }, // NOT NULL no default!
          ],
          pkColumns: ["id"],
          secondaryIndexes: [],
        },
      ],
    ]);

    const unsafePlan = planSchemaDelta(sourceUnsafe, targetSchemas);
    expect(unsafePlan.conflicts).toHaveLength(2);
    expect(unsafePlan.conflicts.every((c) => c.kind === "SCHEMA_CONFLICT")).toBe(true);
  });

  it("generates atomic REPEATABLE READ SQL with xmin-CAS 40001 guards on every UPDATE/DELETE", () => {
    const sql = buildMergeTransactionSql({
      schemaDelta: {
        createTables: [],
        addColumns: [{ schema: "public", table: "accounts", column: "tag", sql: `ALTER TABLE "public"."accounts" ADD COLUMN IF NOT EXISTS "tag" text DEFAULT 'none';` }],
        createIndexes: [],
        conflicts: [],
      },
      ops: [
        {
          schema: "public",
          table: "accounts",
          pkKey: "id=1",
          pkValues: [{ name: "id", type: "integer", isNull: false, value: "1", quoted: false }],
          op: "UPDATE",
          columns: [
            { name: "id", type: "integer", isNull: false, value: "1", quoted: false },
            { name: "balance", type: "integer", isNull: false, value: "1050", quoted: false },
          ],
          expectedTargetXmin: "2",
        },
        {
          schema: "public",
          table: "accounts",
          pkKey: "id=26",
          pkValues: [{ name: "id", type: "integer", isNull: false, value: "26", quoted: false }],
          op: "DELETE",
          columns: [{ name: "id", type: "integer", isNull: false, value: "26", quoted: false }],
          expectedTargetXmin: "500",
        },
      ],
    });

    expect(sql).toContain("BEGIN ISOLATION LEVEL REPEATABLE READ;");
    expect(sql).toContain(`WHERE "id" = 1::integer AND xmin::text = '2';`);
    expect(sql).toContain(`WHERE "id" = 26::integer AND xmin::text = '500';`);
    expect(sql).toContain("USING ERRCODE = '40001'");
    expect(sql).toContain("COMMIT;");
  });

  it("orchestrates end-to-end conflict abort (0 writes) and clean throwaway-rehearsed xmin-CAS merge with teardown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-merge-"));
    dirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));

    const schemaJson = JSON.stringify([
      {
        schema: "public",
        table: "accounts",
        columns: [
          { name: "id", type: "integer", notNull: true, defaultExpr: null, attnum: 1 },
          { name: "balance", type: "integer", notNull: true, defaultExpr: null, attnum: 2 },
        ],
        pkColumns: ["id"],
        secondaryIndexes: [],
      },
    ]);

    let targetMutated = false;
    let rehearsalCreated = 0;
    let rehearsalRemoved = 0;
    let slotConsumed = false;
    let consumedSql = "";
    let simulateCasRace = false;

    const fakeClient: any = {
      machine: {
        device: {
          net: (opts: unknown) => ({ kind: "net", ...(opts as Record<string, unknown>) }),
        },
        get: async (id: string) => ({ id, phase: "running", on: "worker-a", devices: [] }),
        capture: async (_id: string, opts: { name: string }) => ({
          id: `pt-${opts.name}`,
          disks: { boot: `dsk-${opts.name}` },
        }),
        create: async (opts: { name: string }) => {
          rehearsalCreated++;
          return { arrived: { id: `vm-${opts.name}`, phase: "running", on: "worker-a", devices: [] } };
        },
        stop: async () => undefined,
        remove: async () => {
          rehearsalRemoved++;
        },
        exec: async (id: string, cmd: string[]) => {
          const joined = cmd.join(" ");
          const b64Match = joined.match(/echo '([^']+)' \| base64 -d/);
          const sql = b64Match ? Buffer.from(b64Match[1]!, "base64").toString("utf8") : joined;
          const enc = (s: string) => ({ code: 0, output: new TextEncoder().encode(s), errors: new Uint8Array() });

          if (sql.includes("pg_isready") || sql.includes("pg_current_wal_lsn") && !sql.includes("BEGIN ISOLATION")) {
            return enc("0/1000000");
          }
          if (sql.includes("pg_class c") && sql.includes("pkColumns")) {
            return enc(schemaJson);
          }
          if (sql.includes("pg_logical_slot_peek_changes")) {
            return enc(
              JSON.stringify({
                maxLsn: "0/1568F40",
                lines: [
                  "BEGIN",
                  "table public.accounts: UPDATE: id[integer]:1 balance[integer]:1050",
                  "COMMIT",
                ],
              }),
            );
          }
          if (sql.includes("pg_logical_slot_get_changes")) {
            slotConsumed = true;
            consumedSql = sql;
            return enc(JSON.stringify({ n: 3 }));
          }
          if (sql.includes("pg_xact_commit_timestamp")) {
            return enc(JSON.stringify([{ pk_key: "id=1", xmin: "2", commit_ts: null }]));
          }
          if (sql.includes("pg_extension WHERE extname = 'amcheck'")) {
            return enc(JSON.stringify({ hasAmcheck: true }));
          }
          if (sql.includes("verify_heapam")) {
            return enc(JSON.stringify({ corruptions: 0, indexes: 1 }));
          }
          if (sql.includes("BEGIN ISOLATION LEVEL REPEATABLE READ")) {
            if (id === "vm-main" && simulateCasRace) {
              return {
                code: 1,
                output: new Uint8Array(),
                errors: new TextEncoder().encode("ERROR:  VXPG_XMIN_CAS_CONFLICT: public.accounts pk=id=1 expected_xmin=2"),
              };
            }
            if (id === "vm-main") targetMutated = true;
            return enc("COMMIT");
          }
          return enc("ok");
        },
      },
      disk: {
        copy: async (_id: string, opts: { name: string }) => ({ id: `dsk-copy-${opts.name}` }),
      },
      image: {
        point: async () => ({}),
      },
      network: {
        create: async (opts: { name: string }) => ({ id: `net-${opts.name}` }),
        remove: async () => undefined,
      },
      point: {
        remove: async () => undefined,
      },
    };

    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "vm-main",
      networkId: "net-main",
      parentBranch: null,
      sourcePointId: null,
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });
    store.upsertBranch({
      name: "agent",
      machineId: "vm-agent",
      networkId: "net-agent",
      parentBranch: "main",
      sourcePointId: "pt-fork",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
      forkSnapshotXmax: "800",
      forkedAt: now,
      deltaSlotName: "vxpg_branch_delta",
    });

    try {
      // 1) Simulate xmin-CAS concurrent race on target -> aborts cleanly with 40001 and zero target mutation!
      simulateCasRace = true;
      const raceRes = await mergeBranch(fakeClient, store, "agent", "main");
      expect(raceRes.ok).toBe(false);
      expect(raceRes.applied).toBe(false);
      expect(raceRes.conflicts[0]?.kind).toBe("XMIN_CAS_CONFLICT");
      expect(raceRes.rehearsal?.destroyedCleanly).toBe(true);
      expect(targetMutated).toBe(false);

      // 2) Clean disjoint merge -> rehearses, passes amcheck, applies atomically, consumes slot, 0 leaked VMs!
      simulateCasRace = false;
      const okRes = await mergeBranch(fakeClient, store, "agent", "main");
      expect(okRes.ok).toBe(true);
      expect(okRes.applied).toBe(true);
      expect(okRes.rehearsal?.amcheckSupported).toBe(true);
      expect(okRes.rehearsal?.amcheckHeapCorruptions).toBe(0);
      expect(okRes.rehearsal?.destroyedCleanly).toBe(true);
      expect(okRes.dmlCounts.xminCasGuardedOps).toBe(1);
      expect(okRes.leakedRehearsalMachines).toBe(0);
      expect(targetMutated).toBe(true);
      expect(slotConsumed).toBe(true);
      expect(consumedSql).toContain("'0/1568F40'::pg_lsn");
      expect(consumedSql).not.toContain("NULL, NULL");
      expect(rehearsalCreated).toBe(2);
      expect(rehearsalRemoved).toBe(2);
    } finally {
      store.close();
    }
  });

  it("pins Stage 4 slot consumption strictly to Stage 1 maxPeekedLsn (upto_lsn) and rejects invalid LSNs", () => {
    const peekSql = buildSlotPeekQuery("vxpg_branch_delta");
    expect(peekSql).toContain("MAX(lsn)::text");
    expect(peekSql).toContain("pg_logical_slot_peek_changes('vxpg_branch_delta', NULL, NULL");

    const consumeSql = buildSlotConsumeQuery("vxpg_branch_delta", "0/1A2B3C4");
    expect(consumeSql).toContain("pg_logical_slot_get_changes('vxpg_branch_delta', '0/1A2B3C4'::pg_lsn, NULL");

    expect(() => buildSlotConsumeQuery("vxpg_branch_delta", "0/1; DROP TABLE accounts;--")).toThrow(/Invalid PostgreSQL LSN/);
    expect(() => buildSlotConsumeQuery("vxpg_branch_delta", "")).toThrow(/Invalid PostgreSQL LSN/);
  });
});

import { describe, expect, it } from "vitest";
import { computeTableDiff } from "../src/diff.js";
import { decodeField1String, encodeField1String } from "../src/guest-rpc.js";
import { hasForkOffloadHint, isAccessExclusiveDdl, isReadOnlyAnalyticalSql } from "../src/proxy.js";

describe("diff, fork-offload classifiers, and guest-rpc wire helpers", () => {
  it("computes table diff accurately across branches including O(1) schemaHash and writeSig changes", () => {
    const rows = computeTableDiff(
      [
        { schema: "public", name: "users", rowCount: 100, bytes: 16384, schemaHash: "aaa", writeSig: "100/0/0/16384" },
        { schema: "public", name: "orders", rowCount: 50, bytes: 8192, schemaHash: "bbb", writeSig: "50/0/0/16385" },
        { schema: "public", name: "inplace", rowCount: 50, bytes: 8192, schemaHash: "ccc", writeSig: "50/0/0/16386" },
        { schema: "public", name: "schema_only", rowCount: 50, bytes: 8192, schemaHash: "ddd1", writeSig: "50/0/0/16387" },
        { schema: "public", name: "audit", rowCount: 10, bytes: 4096 },
      ],
      [
        { schema: "public", name: "users", rowCount: 100, bytes: 16384, schemaHash: "aaa", writeSig: "100/0/0/16384" },
        { schema: "public", name: "orders", rowCount: 75, bytes: 12288, schemaHash: "bbb", writeSig: "75/0/0/16385" },
        { schema: "public", name: "inplace", rowCount: 50, bytes: 8192, schemaHash: "ccc", writeSig: "50/12/0/16386" },
        { schema: "public", name: "schema_only", rowCount: 50, bytes: 8192, schemaHash: "ddd2", writeSig: "50/0/0/16387" },
        { schema: "public", name: "temp", rowCount: 3, bytes: 2048 },
      ],
    );
    expect(rows.map((r) => [r.table, r.status, Boolean(r.schemaChanged), Boolean(r.writesChanged)])).toEqual([
      ["public.audit", "only-a", false, false],
      ["public.inplace", "changed", false, true],
      ["public.orders", "changed", false, true],
      ["public.schema_only", "changed", true, false],
      ["public.temp", "only-b", false, false],
      ["public.users", "same", false, false],
    ]);
  });

  it("classifies /*+ vxpg_fork */ analytical queries and AccessExclusiveLock DDL safely", () => {
    expect(hasForkOffloadHint("/*+ vxpg_fork */ SELECT count(*) FROM orders;")).toBe(true);
    expect(hasForkOffloadHint("SELECT count(*) FROM orders;")).toBe(false);
    expect(isAccessExclusiveDdl("ALTER TABLE orders ADD COLUMN tag text;")).toBe(true);
    expect(isAccessExclusiveDdl("SELECT * FROM orders;")).toBe(false);
    expect(isReadOnlyAnalyticalSql("/*+ vxpg_fork */ SELECT sum(amount) FROM orders;")).toBe(true);
    expect(isReadOnlyAnalyticalSql("/*+ vxpg_fork */ SELECT * FROM orders FOR UPDATE;")).toBe(false);
    expect(isReadOnlyAnalyticalSql("/*+ vxpg_fork */ UPDATE orders SET x = 1;")).toBe(false);
  });

  it("round-trips multi-byte field-1 protobuf strings", () => {
    const payload = JSON.stringify({ sql: "SELECT 'hello 世界' AS msg;".repeat(20) });
    const encoded = encodeField1String(payload);
    expect(decodeField1String(encoded)).toBe(payload);
  });
});

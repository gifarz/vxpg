import { describe, expect, it } from "vitest";
import { computeTableDiff } from "../src/diff.js";
import { decodeField1String, encodeField1String } from "../src/guest-rpc.js";

describe("diff and guest-rpc wire helpers", () => {
  it("computes table diff accurately across branches", () => {
    const rows = computeTableDiff(
      [
        { schema: "public", name: "users", rowCount: 100, bytes: 16384 },
        { schema: "public", name: "orders", rowCount: 50, bytes: 8192 },
        { schema: "public", name: "audit", rowCount: 10, bytes: 4096 },
      ],
      [
        { schema: "public", name: "users", rowCount: 100, bytes: 16384 },
        { schema: "public", name: "orders", rowCount: 75, bytes: 12288 },
        { schema: "public", name: "temp", rowCount: 3, bytes: 2048 },
      ],
    );
    expect(rows.map((r) => [r.table, r.status])).toEqual([
      ["public.audit", "only-a"],
      ["public.orders", "changed"],
      ["public.temp", "only-b"],
      ["public.users", "same"],
    ]);
  });

  it("round-trips multi-byte field-1 protobuf strings", () => {
    const payload = JSON.stringify({ sql: "SELECT 'hello 世界' AS msg;".repeat(20) });
    const encoded = encodeField1String(payload);
    expect(decodeField1String(encoded)).toBe(payload);
  });
});

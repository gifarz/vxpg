import { describe, expect, it } from "vitest";
import {
  encodeErrorResponse,
  encodeStartupMessage,
  GSSENC_REQUEST_CODE,
  inspectStartupPacket,
  parseBranchRoute,
  PROTOCOL_VERSION_3,
  SSL_REQUEST_CODE,
} from "../src/pg-wire.js";

describe("pg-wire", () => {
  it("detects SSLRequest packet", () => {
    const buf = Buffer.alloc(8);
    buf.writeInt32BE(8, 0);
    buf.writeInt32BE(SSL_REQUEST_CODE, 4);
    expect(inspectStartupPacket(buf)).toEqual({ kind: "ssl-request", consumed: 8 });
  });

  it("detects GSSENCRequest packet and chained negotiation + StartupMessage", () => {
    const gss = Buffer.alloc(8);
    gss.writeInt32BE(8, 0);
    gss.writeInt32BE(GSSENC_REQUEST_CODE, 4);
    expect(inspectStartupPacket(gss)).toEqual({ kind: "gssenc-request", consumed: 8 });

    const ssl = Buffer.alloc(8);
    ssl.writeInt32BE(8, 0);
    ssl.writeInt32BE(SSL_REQUEST_CODE, 4);
    const startup = encodeStartupMessage({ user: "postgres", database: "dev" });
    const combined = Buffer.concat([gss, ssl, startup]);

    const p1 = inspectStartupPacket(combined);
    expect(p1).toEqual({ kind: "gssenc-request", consumed: 8 });
    const p2 = inspectStartupPacket(combined.subarray(8));
    expect(p2).toEqual({ kind: "ssl-request", consumed: 8 });
    const p3 = inspectStartupPacket(combined.subarray(16));
    expect(p3.kind).toBe("startup");
  });

  it("handles incomplete packets", () => {
    const full = encodeStartupMessage({ user: "postgres", database: "main" });
    expect(inspectStartupPacket(full.subarray(0, 5))).toEqual({ kind: "incomplete" });
    expect(inspectStartupPacket(full.subarray(0, full.length - 1))).toEqual({ kind: "incomplete" });
  });

  it("round-trips StartupMessage params", () => {
    const encoded = encodeStartupMessage({
      user: "postgres",
      database: "feat-orders/appdb",
      application_name: "vxpg-test",
    });
    const parsed = inspectStartupPacket(encoded);
    expect(parsed.kind).toBe("startup");
    if (parsed.kind === "startup") {
      expect(parsed.protocolVersion).toBe(PROTOCOL_VERSION_3);
      expect(parsed.consumed).toBe(encoded.length);
      expect(parsed.params).toEqual({
        user: "postgres",
        database: "feat-orders/appdb",
        application_name: "vxpg-test",
      });
    }
  });

  it("parses branch/database route formats", () => {
    expect(parseBranchRoute("main")).toEqual({ branch: "main", database: "postgres" });
    expect(parseBranchRoute("feat-orders/appdb")).toEqual({ branch: "feat-orders", database: "appdb" });
    expect(parseBranchRoute("dev:mydb")).toEqual({ branch: "dev", database: "mydb" });
    expect(parseBranchRoute(undefined, "main")).toEqual({ branch: "main", database: "postgres" });
  });

  it("encodes valid Postgres ErrorResponse framing", () => {
    const err = encodeErrorResponse("branch not found", "3D000");
    expect(err.toString("ascii", 0, 1)).toBe("E");
    const len = err.readInt32BE(1);
    expect(len).toBe(err.length - 1);
    expect(err.toString("utf8")).toContain("3D000");
    expect(err.toString("utf8")).toContain("branch not found");
  });
});

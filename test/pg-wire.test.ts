import { describe, expect, it } from "vitest";
import { createScramClientSession, createScramServerSession } from "../src/pg-scram.js";
import {
  CANCEL_REQUEST_CODE,
  encodeCancelRequest,
  encodeErrorResponse,
  encodeReadyForQuery,
  encodeSimpleQuery,
  encodeStartupMessage,
  extractPgMessages,
  GSSENC_REQUEST_CODE,
  inspectStartupPacket,
  parseBranchRoute,
  parseReadyForQueryStatus,
  PROTOCOL_VERSION_3,
  SSL_REQUEST_CODE,
} from "../src/pg-wire.js";
import { getOrCreateSelfSignedCert } from "../src/tls-cert.js";

describe("pg-wire", () => {
  it("detects SSLRequest packet", () => {
    const buf = Buffer.alloc(8);
    buf.writeInt32BE(8, 0);
    buf.writeInt32BE(SSL_REQUEST_CODE, 4);
    expect(inspectStartupPacket(buf)).toEqual({ kind: "ssl-request", consumed: 8 });
  });

  it("encodes and parses 16-byte PostgreSQL CancelRequest (80877102)", () => {
    const buf = encodeCancelRequest(4242, 987654321);
    expect(buf.length).toBe(16);
    expect(buf.readInt32BE(4)).toBe(CANCEL_REQUEST_CODE);
    expect(inspectStartupPacket(buf)).toEqual({
      kind: "cancel-request",
      pid: 4242,
      secretKey: 987654321,
      consumed: 16,
    });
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

  it("extracts framed PG v3 messages across partial chunks and parses ReadyForQuery status", () => {
    const q = encodeSimpleQuery("SELECT 1;");
    const zI = encodeReadyForQuery("I");
    const zT = encodeReadyForQuery("T");
    const combined = Buffer.concat([q, zI, zT]);

    const part1 = extractPgMessages(combined.subarray(0, q.length + 3));
    expect(part1.frames).toHaveLength(1);
    expect(part1.frames[0]!.type).toBe("Q");

    const part2 = extractPgMessages(Buffer.concat([part1.rest, combined.subarray(q.length + 3)]));
    expect(part2.frames).toHaveLength(2);
    expect(parseReadyForQueryStatus(part2.frames[0]!)).toBe("I");
    expect(parseReadyForQueryStatus(part2.frames[1]!)).toBe("T");
    expect(part2.rest.length).toBe(0);
  });

  it("completes RFC 7677 SCRAM-SHA-256 handshake and rejects wrong passwords", () => {
    const server = createScramServerSession("s3cr3t-pg-pass");
    const client = createScramClientSession("s3cr3t-pg-pass");
    const { serverFirstMsg } = server.handleClientFirst(client.clientFirstMsg());
    const clientFinal = client.handleServerFirst(serverFirstMsg);
    const verified = server.handleClientFinal(clientFinal);
    expect(verified.ok).toBe(true);
    expect(client.verifyServerFinal(verified.serverFinalMsg!)).toBe(true);

    const badServer = createScramServerSession("s3cr3t-pg-pass");
    const badClient = createScramClientSession("wrong-pass");
    const sf2 = badServer.handleClientFirst(badClient.clientFirstMsg()).serverFirstMsg;
    const cf2 = badClient.handleServerFirst(sf2);
    expect(badServer.handleClientFinal(cf2).ok).toBe(false);
  });

  it("generates a valid self-signed PEM X.509v3 certificate", () => {
    const cert = getOrCreateSelfSignedCert();
    expect(cert.cert).toContain("-----BEGIN CERTIFICATE-----");
    expect(cert.key).toContain("-----BEGIN PRIVATE KEY-----");
  });
});

// Pure TypeScript PostgreSQL v3 wire-protocol parser & encoder.
// Supports SSLRequest ('S'/'N'), GSSENCRequest, StartupMessage branch routing,
// SCRAM-SHA-256 SASL framing, message boundary extraction, ReadyForQuery state tracking, and ErrorResponse.

export const CANCEL_REQUEST_CODE = 80877102; // 0x04d2162e
export const SSL_REQUEST_CODE = 80877103; // 0x04d2162f
export const GSSENC_REQUEST_CODE = 80877104; // 0x04d21630
export const PROTOCOL_VERSION_3 = 196608; // 0x00030000

export const SSL_ACCEPT_BYTE = Buffer.from("S", "ascii");
export const SSL_DENY_BYTE = Buffer.from("N", "ascii");

export type PacketInspectResult =
  | { kind: "incomplete" }
  | { kind: "cancel-request"; pid: number; secretKey: number; consumed: number }
  | { kind: "ssl-request"; consumed: number }
  | { kind: "gssenc-request"; consumed: number }
  | {
      kind: "startup";
      protocolVersion: number;
      params: Record<string, string>;
      consumed: number;
    }
  | { kind: "unknown"; code: number; consumed: number };

export function inspectStartupPacket(buf: Buffer): PacketInspectResult {
  if (buf.length < 8) return { kind: "incomplete" };
  const length = buf.readInt32BE(0);
  if (length < 8 || length > 65536) {
    return { kind: "unknown", code: buf.readInt32BE(4), consumed: Math.min(buf.length, 8) };
  }
  if (buf.length < length) return { kind: "incomplete" };

  const code = buf.readInt32BE(4);
  if (code === CANCEL_REQUEST_CODE && length === 16) {
    return {
      kind: "cancel-request",
      pid: buf.readInt32BE(8),
      secretKey: buf.readInt32BE(12),
      consumed: 16,
    };
  }
  if (code === SSL_REQUEST_CODE && length === 8) {
    return { kind: "ssl-request", consumed: 8 };
  }
  if (code === GSSENC_REQUEST_CODE && length === 8) {
    return { kind: "gssenc-request", consumed: 8 };
  }
  if (code === PROTOCOL_VERSION_3) {
    const params: Record<string, string> = {};
    let offset = 8;
    while (offset < length) {
      const keyEnd = buf.indexOf(0, offset);
      if (keyEnd === -1 || keyEnd >= length) break;
      if (keyEnd === offset) {
        offset++;
        break; // double-null terminator
      }
      const key = buf.toString("utf8", offset, keyEnd);
      offset = keyEnd + 1;
      const valEnd = buf.indexOf(0, offset);
      if (valEnd === -1 || valEnd >= length) break;
      const val = buf.toString("utf8", offset, valEnd);
      offset = valEnd + 1;
      params[key] = val;
    }
    return { kind: "startup", protocolVersion: code, params, consumed: length };
  }
  return { kind: "unknown", code, consumed: length };
}

export interface RouteTarget {
  branch: string;
  database: string;
}

/**
 * Parses database routing target from PostgreSQL StartupMessage:
 *   "main"              -> { branch: "main", database: "postgres" }
 *   "feat-orders/appdb" -> { branch: "feat-orders", database: "appdb" }
 *   "main:postgres"     -> { branch: "main", database: "postgres" }
 */
export function parseBranchRoute(rawDatabase: string | undefined, fallbackBranch = "main"): RouteTarget {
  const clean = (rawDatabase ?? "").trim();
  if (!clean) {
    return { branch: fallbackBranch, database: "postgres" };
  }
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) {
    const branch = clean.slice(0, slashIdx).trim();
    const database = clean.slice(slashIdx + 1).trim() || "postgres";
    return { branch, database };
  }
  const colonIdx = clean.indexOf(":");
  if (colonIdx > 0) {
    const branch = clean.slice(0, colonIdx).trim();
    const database = clean.slice(colonIdx + 1).trim() || "postgres";
    return { branch, database };
  }
  return { branch: clean, database: "postgres" };
}

export function encodeCancelRequest(pid: number, secretKey: number): Buffer {
  const buf = Buffer.alloc(16);
  buf.writeInt32BE(16, 0);
  buf.writeInt32BE(CANCEL_REQUEST_CODE, 4);
  buf.writeInt32BE(pid | 0, 8);
  buf.writeInt32BE(secretKey | 0, 12);
  return buf;
}

export function encodeStartupMessage(params: Record<string, string>, protocolVersion = PROTOCOL_VERSION_3): Buffer {
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(params)) {
    chunks.push(Buffer.from(k, "utf8"), Buffer.from([0]), Buffer.from(v, "utf8"), Buffer.from([0]));
  }
  chunks.push(Buffer.from([0])); // terminator
  const body = Buffer.concat(chunks);
  const totalLen = 8 + body.length;
  const header = Buffer.alloc(8);
  header.writeInt32BE(totalLen, 0);
  header.writeInt32BE(protocolVersion, 4);
  return Buffer.concat([header, body]);
}

export function encodePgFrame(type: string, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out.write(type, 0, 1, "ascii");
  out.writeInt32BE(4 + payload.length, 1);
  payload.copy(out, 5);
  return out;
}

export function encodeErrorResponse(message: string, sqlState = "08006", severity = "FATAL"): Buffer {
  const fields = Buffer.concat([
    Buffer.from("S", "ascii"),
    Buffer.from(severity, "utf8"),
    Buffer.from([0]),
    Buffer.from("V", "ascii"),
    Buffer.from(severity, "utf8"),
    Buffer.from([0]),
    Buffer.from("C", "ascii"),
    Buffer.from(sqlState, "utf8"),
    Buffer.from([0]),
    Buffer.from("M", "ascii"),
    Buffer.from(message, "utf8"),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
  return encodePgFrame("E", fields);
}

export function encodeAuthOk(): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(0, 0);
  return encodePgFrame("R", b);
}

export function encodeAuthSASL(mechanisms: string[] = ["SCRAM-SHA-256"]): Buffer {
  const parts: Buffer[] = [Buffer.alloc(4)];
  parts[0]!.writeInt32BE(10, 0); // AuthenticationSASL
  for (const m of mechanisms) {
    parts.push(Buffer.from(m, "utf8"), Buffer.from([0]));
  }
  parts.push(Buffer.from([0]));
  return encodePgFrame("R", Buffer.concat(parts));
}

export function encodeAuthSASLContinue(serverFirst: string): Buffer {
  const body = Buffer.from(serverFirst, "utf8");
  const hdr = Buffer.alloc(4);
  hdr.writeInt32BE(11, 0); // AuthenticationSASLContinue
  return encodePgFrame("R", Buffer.concat([hdr, body]));
}

export function encodeAuthSASLFinal(serverFinal: string): Buffer {
  const body = Buffer.from(serverFinal, "utf8");
  const hdr = Buffer.alloc(4);
  hdr.writeInt32BE(12, 0); // AuthenticationSASLFinal
  return encodePgFrame("R", Buffer.concat([hdr, body]));
}

export function encodeParameterStatus(name: string, value: string): Buffer {
  return encodePgFrame(
    "S",
    Buffer.concat([Buffer.from(name, "utf8"), Buffer.from([0]), Buffer.from(value, "utf8"), Buffer.from([0])]),
  );
}

export function encodeBackendKeyData(pid: number, secretKey: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeInt32BE(pid | 0, 0);
  b.writeInt32BE(secretKey | 0, 4);
  return encodePgFrame("K", b);
}

export function encodeReadyForQuery(txStatus: "I" | "T" | "E" = "I"): Buffer {
  return encodePgFrame("Z", Buffer.from(txStatus, "ascii"));
}

export function encodeSASLInitialResponse(mechanism: string, clientFirst: string): Buffer {
  const mechBuf = Buffer.from(mechanism, "utf8");
  const dataBuf = Buffer.from(clientFirst, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeInt32BE(dataBuf.length, 0);
  return encodePgFrame("p", Buffer.concat([mechBuf, Buffer.from([0]), lenBuf, dataBuf]));
}

export function encodeSASLResponse(clientFinal: string): Buffer {
  return encodePgFrame("p", Buffer.from(clientFinal, "utf8"));
}

export function encodePasswordMessage(password: string): Buffer {
  return encodePgFrame("p", Buffer.concat([Buffer.from(password, "utf8"), Buffer.from([0])]));
}

export function encodeSimpleQuery(sql: string): Buffer {
  return encodePgFrame("Q", Buffer.concat([Buffer.from(sql, "utf8"), Buffer.from([0])]));
}

export function encodeCloseStatement(name: string): Buffer {
  return encodePgFrame("C", Buffer.concat([Buffer.from("S", "ascii"), Buffer.from(name, "utf8"), Buffer.from([0])]));
}

export function encodeSync(): Buffer {
  return encodePgFrame("S", Buffer.alloc(0));
}

export function encodeTerminate(): Buffer {
  return encodePgFrame("X", Buffer.alloc(0));
}

export interface PgFrame {
  type: string;
  payload: Buffer;
  raw: Buffer;
}

/**
 * Extracts all complete length-prefixed PostgreSQL v3 frames from an incoming byte buffer.
 * Returns the parsed frames and the remaining unconsumed tail buffer.
 */
export function extractPgMessages(buf: Buffer): { frames: PgFrame[]; rest: Buffer } {
  const frames: PgFrame[] = [];
  let offset = 0;
  while (offset + 5 <= buf.length) {
    const type = String.fromCharCode(buf[offset]!);
    const len = buf.readInt32BE(offset + 1);
    if (len < 4) {
      throw new Error(`Invalid PostgreSQL frame length ${len} for type '${type}'`);
    }
    const total = 1 + len;
    if (offset + total > buf.length) break;
    const raw = buf.subarray(offset, offset + total);
    const payload = buf.subarray(offset + 5, offset + total);
    frames.push({ type, payload, raw });
    offset += total;
  }
  return { frames, rest: offset === buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(offset)) };
}

export function parseReadyForQueryStatus(frame: PgFrame): "I" | "T" | "E" | null {
  if (frame.type !== "Z" || frame.payload.length !== 1) return null;
  const ch = String.fromCharCode(frame.payload[0]!);
  if (ch === "I" || ch === "T" || ch === "E") return ch;
  return null;
}

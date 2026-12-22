// Pure TypeScript PostgreSQL v3 startup wire-protocol parser & encoder.
// Supports SSLRequest ('N' response), StartupMessage branch routing, and ErrorResponse.

export const SSL_REQUEST_CODE = 80877103; // 0x04d2162f
export const GSSENC_REQUEST_CODE = 80877104; // 0x04d21630
export const PROTOCOL_VERSION_3 = 196608; // 0x00030000

export type PacketInspectResult =
  | { kind: "incomplete" }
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
  const header = Buffer.alloc(5);
  header.write("E", 0, "ascii");
  header.writeInt32BE(4 + fields.length, 1);
  return Buffer.concat([header, fields]);
}

export const SSL_DENY_BYTE = Buffer.from("N", "ascii");

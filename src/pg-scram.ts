import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

function hmacSha256(key: Buffer, data: string | Buffer): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function sha256(data: Buffer): Buffer {
  return createHash("sha256").update(data).digest();
}

function xorBuffers(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = a[i]! ^ b[i]!;
  }
  return out;
}

function parseScramAttrs(msg: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const part of msg.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      attrs[part.slice(0, eq)] = part.slice(eq + 1);
    }
  }
  return attrs;
}

// ─── Server-side SCRAM-SHA-256 (for proxy authenticating psql/app clients) ───

export interface ScramServerSession {
  handleClientFirst(clientFirstMsg: string): { serverFirstMsg: string };
  handleClientFinal(clientFinalMsg: string): { ok: boolean; serverFinalMsg?: string; error?: string };
}

export function createScramServerSession(password: string, iterations = 4096): ScramServerSession {
  const salt = randomBytes(16);
  const serverNonceSuffix = randomBytes(18).toString("base64");
  const saltedPassword = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = hmacSha256(saltedPassword, "Client Key");
  const storedKey = sha256(clientKey);
  const serverKey = hmacSha256(saltedPassword, "Server Key");

  let clientFirstBare = "";
  let serverFirstMsg = "";
  let combinedNonce = "";

  return {
    handleClientFirst(clientFirstMsg: string) {
      // GS2 header is e.g. "n,," or "y,,"
      const secondComma = clientFirstMsg.indexOf(",", clientFirstMsg.indexOf(",") + 1);
      if (secondComma === -1) {
        throw new Error("Malformed SCRAM client-first-message");
      }
      clientFirstBare = clientFirstMsg.slice(secondComma + 1);
      const attrs = parseScramAttrs(clientFirstBare);
      const cNonce = attrs.r;
      if (!cNonce) throw new Error("Missing client nonce in SCRAM client-first-message");
      combinedNonce = cNonce + serverNonceSuffix;
      serverFirstMsg = `r=${combinedNonce},s=${salt.toString("base64")},i=${iterations}`;
      return { serverFirstMsg };
    },

    handleClientFinal(clientFinalMsg: string) {
      const pIdx = clientFinalMsg.lastIndexOf(",p=");
      if (pIdx === -1) {
        return { ok: false, error: "Missing proof in SCRAM client-final-message" };
      }
      const clientFinalWithoutProof = clientFinalMsg.slice(0, pIdx);
      const clientProofB64 = clientFinalMsg.slice(pIdx + 3);
      const attrs = parseScramAttrs(clientFinalWithoutProof);
      if (attrs.r !== combinedNonce) {
        return { ok: false, error: "SCRAM nonce mismatch" };
      }

      const authMessage = `${clientFirstBare},${serverFirstMsg},${clientFinalWithoutProof}`;
      const clientSignature = hmacSha256(storedKey, authMessage);
      const clientProof = Buffer.from(clientProofB64, "base64");
      if (clientProof.length !== clientSignature.length) {
        return { ok: false, error: "Invalid SCRAM proof length" };
      }
      const recoveredClientKey = xorBuffers(clientProof, clientSignature);
      const recoveredStoredKey = sha256(recoveredClientKey);
      if (!timingSafeEqual(recoveredStoredKey, storedKey)) {
        return { ok: false, error: "password authentication failed" };
      }

      const serverSignature = hmacSha256(serverKey, authMessage);
      return {
        ok: true,
        serverFinalMsg: `v=${serverSignature.toString("base64")}`,
      };
    },
  };
}

// ─── Client-side SCRAM-SHA-256 (for proxy authenticating backend PG17 tunnels) ───

export interface ScramClientSession {
  clientFirstMsg(): string;
  handleServerFirst(serverFirstMsg: string): string;
  verifyServerFinal(serverFinalMsg: string): boolean;
}

export function createScramClientSession(password: string): ScramClientSession {
  const clientNonce = randomBytes(18).toString("base64");
  const clientFirstBare = `n=,r=${clientNonce}`;
  const gs2Header = "n,,";
  let expectedServerSig: Buffer = Buffer.alloc(0);

  return {
    clientFirstMsg() {
      return gs2Header + clientFirstBare;
    },

    handleServerFirst(serverFirstMsg: string) {
      const attrs = parseScramAttrs(serverFirstMsg);
      const r = attrs.r;
      const sB64 = attrs.s;
      const i = Number(attrs.i);
      if (!r || !r.startsWith(clientNonce) || !sB64 || !Number.isFinite(i) || i <= 0) {
        throw new Error(`Invalid SCRAM server-first-message: ${serverFirstMsg}`);
      }
      const salt = Buffer.from(sB64, "base64");
      const saltedPassword = pbkdf2Sync(password, salt, i, 32, "sha256");
      const clientKey = hmacSha256(saltedPassword, "Client Key");
      const storedKey = sha256(clientKey);
      const serverKey = hmacSha256(saltedPassword, "Server Key");

      const channelBinding = Buffer.from(gs2Header, "utf8").toString("base64");
      const clientFinalWithoutProof = `c=${channelBinding},r=${r}`;
      const authMessage = `${clientFirstBare},${serverFirstMsg},${clientFinalWithoutProof}`;
      const clientSignature = hmacSha256(storedKey, authMessage);
      const clientProof = xorBuffers(clientKey, clientSignature);
      expectedServerSig = hmacSha256(serverKey, authMessage);
      return `${clientFinalWithoutProof},p=${clientProof.toString("base64")}`;
    },

    verifyServerFinal(serverFinalMsg: string) {
      const attrs = parseScramAttrs(serverFinalMsg);
      if (!attrs.v) return false;
      const got = Buffer.from(attrs.v, "base64");
      return got.length === expectedServerSig.length && timingSafeEqual(got, expectedServerSig);
    },
  };
}

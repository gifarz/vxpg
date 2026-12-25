import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";

// Minimal RFC 5280 DER/ASN.1 encoder to generate a valid self-signed X.509v3
// RSA-2048 certificate for localhost TLS termination without requiring openssl.

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(buf: Buffer): Buffer {
  let b = buf;
  while (b.length > 1 && b[0] === 0 && (b[1]! & 0x80) === 0) {
    b = b.subarray(1);
  }
  if ((b[0]! & 0x80) !== 0) {
    b = Buffer.concat([Buffer.from([0]), b]);
  }
  return derTag(0x02, b);
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!;
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>>= 7;
    }
    for (let j = 0; j < enc.length - 1; j++) enc[j]! |= 0x80;
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(content: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), content]));
}

function derUtcTime(d: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = pad(d.getUTCFullYear() % 100);
  const s =
    yy +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    "Z";
  return derTag(0x17, Buffer.from(s, "ascii"));
}

function derNameCN(cn: string): Buffer {
  return derSeq(
    derSet(
      derSeq(
        derOid("2.5.4.3"), // commonName
        derTag(0x0c, Buffer.from(cn, "utf8")), // UTF8String
      ),
    ),
  );
}

export interface SelfSignedCert {
  key: string;
  cert: string;
}

let cachedCert: SelfSignedCert | null = null;

export function getOrCreateSelfSignedCert(commonName = "vxpg.localhost"): SelfSignedCert {
  if (cachedCert) return cachedCert;

  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const serial = randomBytes(16);
  serial[0]! &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  // sha256WithRSAEncryption: 1.2.840.113549.1.1.11
  const sigAlg = derSeq(derOid("1.2.840.113549.1.1.11"), Buffer.from([0x05, 0x00]));
  const now = new Date(Date.now() - 60_000);
  const exp = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const name = derNameCN(commonName);

  // SubjectAltName extension: DNS:localhost + IP:127.0.0.1
  const sanVal = derSeq(
    derTag(0x82, Buffer.from("localhost", "ascii")),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  );
  const sanExt = derSeq(derOid("2.5.29.17"), derTag(0x04, sanVal));
  const basicConstraints = derSeq(derOid("2.5.29.19"), Buffer.from([0x01, 0x01, 0xff]), derTag(0x04, derSeq()));
  const extensions = derTag(0xa3, derSeq(basicConstraints, sanExt));

  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([2]))), // version v3
    derInt(serial),
    sigAlg,
    name,
    derSeq(derUtcTime(now), derUtcTime(exp)),
    name,
    publicKey as Buffer,
    extensions,
  );

  const signer = createSign("SHA256");
  signer.update(tbs);
  const sig = signer.sign(privateKey as string);

  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  const b64 = certDer.toString("base64").match(/.{1,64}/g)!.join("\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  cachedCert = { key: privateKey as string, cert: certPem };
  return cachedCert;
}

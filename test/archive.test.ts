import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGuestArchiveHelperScript,
  buildGuestRestoreHelperScript,
  buildS3VaultServerScript,
  parseEndpointHostPort,
  signS3SigV4,
} from "../src/archive.js";

describe("Fork-Fenced Off-Cluster S3/R2 WAL Archival (vxpg archive)", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it("signs S3/R2 PUT and GET requests with deterministic AWS4-HMAC-SHA256 + x-amz-content-sha256", () => {
    const fixedDate = new Date("2026-12-30T12:00:00.000Z");
    const payload = Buffer.from("wal-segment-bytes-000000010000000000000001", "utf8");
    const signed = signS3SigV4({
      method: "PUT",
      endpoint: "http://10.64.0.3:9000",
      bucket: "vxpg-dr",
      objectKey: "main/wal/000000010000000000000001",
      region: "auto",
      accessKey: "AKIAVXPGDEMO",
      secretKey: "super-secret-r2-key",
      payload,
      now: fixedDate,
    });
    expect(signed.url).toBe("http://10.64.0.3:9000/vxpg-dr/main/wal/000000010000000000000001");
    expect(signed.contentSha256).toBe(createHash("sha256").update(payload).digest("hex"));
    expect(signed.headers["x-amz-date"]).toBe("20261230T120000Z");
    expect(signed.headers["authorization"]).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAVXPGDEMO\/20261230\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(parseEndpointHostPort("https://r2.example.com")).toEqual({ host: "r2.example.com", port: 443 });
    expect(parseEndpointHostPort("http://10.64.0.3:9000")).toEqual({ host: "10.64.0.3", port: 9000 });
  });

  it("embeds Layer-1 .vxpg_fork_fenced guard in guest archive script and SHA-256 verification in restore script", () => {
    const archivePy = buildGuestArchiveHelperScript({
      endpoint: "http://10.64.0.3:9000",
      bucket: "vxpg-dr",
      prefix: "main",
      accessKey: "AKIA",
      secretKey: "SECRET",
    });
    expect(archivePy).toContain(".vxpg_fork_fenced");
    expect(archivePy).toContain("VXPG_ARCHIVE_FENCED");
    expect(archivePy).toContain("AWS4-HMAC-SHA256");
    expect(archivePy).toContain("x-amz-content-sha256");

    const restorePy = buildGuestRestoreHelperScript({
      endpoint: "http://10.64.0.3:9000",
      bucket: "vxpg-dr",
      prefix: "main",
      accessKey: "AKIA",
      secretKey: "SECRET",
    });
    expect(restorePy).toContain("base.tar.gz SHA-256 mismatch");
    expect(restorePy).toContain("--download-base");
    expect(restorePy).toContain("--wal");

    const vaultPy = buildS3VaultServerScript(9000);
    expect(vaultPy).toContain("putsByIp");
    expect(vaultPy).toContain("x-amz-content-sha256");
  });

  it("verifies signed S3 PUT/GET round-trip and rejects corrupted x-amz-content-sha256 payloads", async () => {
    const objects = new Map<string, Buffer>();
    const srv = createServer((req, res) => {
      const key = (req.url ?? "/").replace(/^\/+/, "");
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const data = Buffer.concat(chunks);
          const gotSha = createHash("sha256").update(data).digest("hex");
          const wantSha = String(req.headers["x-amz-content-sha256"] ?? "");
          if (wantSha && wantSha !== gotSha) {
            res.writeHead(400);
            res.end("sha256 mismatch");
            return;
          }
          objects.set(key, data);
          res.writeHead(200);
          res.end();
        });
        return;
      }
      if (req.method === "GET") {
        const val = objects.get(key);
        if (!val) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200);
        res.end(val);
        return;
      }
      res.writeHead(405);
      res.end();
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const addr = srv.address() as { port: number };
    const endpoint = `http://127.0.0.1:${addr.port}`;

    const walData = Buffer.from("pg17-wal-test-payload-0001", "utf8");
    const putReq = signS3SigV4({
      method: "PUT",
      endpoint,
      bucket: "dr-test",
      objectKey: "wal/000000010000000000000001",
      accessKey: "K",
      secretKey: "S",
      payload: walData,
    });
    const rPut = await fetch(putReq.url, { method: "PUT", headers: putReq.headers, body: walData });
    expect(rPut.status).toBe(200);

    // Tampered payload with original x-amz-content-sha256 MUST be rejected (400)!
    const rBad = await fetch(putReq.url, {
      method: "PUT",
      headers: putReq.headers,
      body: Buffer.from("tampered-wal-bytes", "utf8"),
    });
    expect(rBad.status).toBe(400);

    const getReq = signS3SigV4({
      method: "GET",
      endpoint,
      bucket: "dr-test",
      objectKey: "wal/000000010000000000000001",
      accessKey: "K",
      secretKey: "S",
    });
    const rGet = await fetch(getReq.url, { method: "GET", headers: getReq.headers });
    expect(rGet.status).toBe(200);
    expect(Buffer.from(await rGet.arrayBuffer()).equals(walData)).toBe(true);
  });
});

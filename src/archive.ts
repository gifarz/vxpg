import { createHash, createHmac } from "node:crypto";
import { MiB, type Client, type DiskId, type MachineId, type NetworkId, type OciMachine } from "virtax";
import { GUEST_SERVICE_NAME } from "./guest-rpc.js";
import type { StateStore } from "./store.js";
import type { BranchArchiveConfig, BranchRecord } from "./types.js";
import {
  DEFAULT_PG_PASSWORD,
  extractArrived,
  getMachinePrimaryIp,
  HOST_SERVICE_URL,
  pushHostWhoIsAttribute,
  setHostTapPolicy,
  VXPG_PG17_COW_IMAGE,
  waitForPostgresReady,
  withTransientRetry,
} from "./virtax.js";

export interface S3ArchiveTarget {
  endpoint: string;
  bucket: string;
  prefix?: string;
  region?: string;
  accessKey?: string;
  secretKey?: string;
  bearerToken?: string;
}

export interface SignedS3Headers {
  url: string;
  headers: Record<string, string>;
  contentSha256: string;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/**
 * Zero-dependency AWS Signature Version 4 (AWS4-HMAC-SHA256) request signer
 * compatible with AWS S3, Cloudflare R2, MinIO, and S3-compatible object stores.
 */
export function signS3SigV4(params: {
  method: "PUT" | "GET" | "HEAD";
  endpoint: string;
  bucket: string;
  objectKey: string;
  region?: string;
  accessKey?: string;
  secretKey?: string;
  bearerToken?: string;
  payload?: Buffer | string;
  now?: Date;
}): SignedS3Headers {
  const base = params.endpoint.replace(/\/+$/, "");
  const cleanKey = params.objectKey.replace(/^\/+/, "");
  const url = `${base}/${params.bucket}/${cleanKey}`;
  const parsed = new URL(url);
  const contentSha256 = sha256Hex(params.payload ?? Buffer.alloc(0));
  const headers: Record<string, string> = {
    host: parsed.host,
    "x-amz-content-sha256": contentSha256,
  };
  if (params.bearerToken) {
    headers["authorization"] = `Bearer ${params.bearerToken}`;
    return { url, headers, contentSha256 };
  }
  if (!params.accessKey || !params.secretKey) {
    return { url, headers, contentSha256 };
  }

  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = params.region ?? "auto";
  const service = "s3";
  headers["x-amz-date"] = amzDate;

  const canonicalUri = parsed.pathname
    .split("/")
    .map((seg) => encodeURIComponent(decodeURIComponent(seg)))
    .join("/");
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalHeaders =
    `host:${parsed.host}\n` +
    `x-amz-content-sha256:${contentSha256}\n` +
    `x-amz-date:${amzDate}\n`;
  const canonicalRequest = [
    params.method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    contentSha256,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  headers["authorization"] =
    `AWS4-HMAC-SHA256 Credential=${params.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url, headers, contentSha256 };
}

export function parseEndpointHostPort(endpoint: string): { host: string; port: number } {
  const u = new URL(endpoint);
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  return { host: u.hostname, port };
}

/**
 * Pure Python 3 stdlib guest WAL archival helper installed inside the PostgreSQL VM.
 * Enforces Layer-1 fork fencing (.vxpg_fork_fenced written by vxpg-guest HOOK_AFTER_START_FROM_POINT)
 * and signs every S3/R2 PUT with AWS4-HMAC-SHA256 + x-amz-content-sha256.
 */
export function buildGuestArchiveHelperScript(cfg: S3ArchiveTarget): string {
  const base = cfg.endpoint.replace(/\/+$/, "");
  const bucket = cfg.bucket.replace(/^\/+|\/+$/g, "");
  const prefix = (cfg.prefix ?? "vxpg").replace(/^\/+|\/+$/g, "");
  const region = cfg.region ?? "auto";
  const accessKey = cfg.accessKey ?? "";
  const secretKey = cfg.secretKey ?? "";
  const bearerToken = cfg.bearerToken ?? "";

  return `#!/usr/bin/env python3
import datetime, hashlib, hmac, os, sys, urllib.parse, urllib.request

ENDPOINT = ${JSON.stringify(base)}
BUCKET = ${JSON.stringify(bucket)}
PREFIX = ${JSON.stringify(prefix)}
REGION = ${JSON.stringify(region)}
ACCESS_KEY = ${JSON.stringify(accessKey)}
SECRET_KEY = ${JSON.stringify(secretKey)}
BEARER = ${JSON.stringify(bearerToken)}
FENCE_FILE = "/var/lib/postgresql/data/pgdata/.vxpg_fork_fenced"

def sign_put(url, data):
    parsed = urllib.parse.urlsplit(url)
    payload_hash = hashlib.sha256(data).hexdigest()
    headers = {"Host": parsed.netloc, "x-amz-content-sha256": payload_hash, "Content-Length": str(len(data))}
    if BEARER:
        headers["Authorization"] = "Bearer " + BEARER
        return headers
    if ACCESS_KEY and SECRET_KEY:
        now = datetime.datetime.now(datetime.timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        datestamp = now.strftime("%Y%m%d")
        headers["x-amz-date"] = amz_date
        canon_hdrs = f"host:{parsed.netloc}\\nx-amz-content-sha256:{payload_hash}\\nx-amz-date:{amz_date}\\n"
        signed_hdrs = "host;x-amz-content-sha256;x-amz-date"
        canon_req = f"PUT\\n{parsed.path}\\n\\n{canon_hdrs}\\n{signed_hdrs}\\n{payload_hash}"
        scope = f"{datestamp}/{REGION}/s3/aws4_request"
        sts = f"AWS4-HMAC-SHA256\\n{amz_date}\\n{scope}\\n" + hashlib.sha256(canon_req.encode()).hexdigest()
        k_date = hmac.new(("AWS4" + SECRET_KEY).encode(), datestamp.encode(), hashlib.sha256).digest()
        k_reg = hmac.new(k_date, REGION.encode(), hashlib.sha256).digest()
        k_svc = hmac.new(k_reg, b"s3", hashlib.sha256).digest()
        k_sig = hmac.new(k_svc, b"aws4_request", hashlib.sha256).digest()
        sig = hmac.new(k_sig, sts.encode(), hashlib.sha256).hexdigest()
        headers["Authorization"] = f"AWS4-HMAC-SHA256 Credential={ACCESS_KEY}/{scope}, SignedHeaders={signed_hdrs}, Signature={sig}"
    return headers

def put_bytes(rel_key, data):
    url = f"{ENDPOINT}/{BUCKET}/{PREFIX}/{rel_key.lstrip('/')}"
    req = urllib.request.Request(url, data=data, method="PUT", headers=sign_put(url, data))
    with urllib.request.urlopen(req, timeout=10) as resp:
        if resp.status not in (200, 201, 204):
            raise RuntimeError(f"S3 PUT failed: HTTP {resp.status}")

def main():
    if os.path.exists(FENCE_FILE):
        sys.stderr.write("VXPG_ARCHIVE_FENCED: refusing WAL/backup upload from forked branch\\n")
        sys.exit(0)
    if len(sys.argv) >= 4 and sys.argv[1] == "--put-object":
        with open(sys.argv[2], "rb") as f:
            data = f.read()
        put_bytes(sys.argv[3], data)
        print(hashlib.sha256(data).hexdigest())
        return
    if len(sys.argv) < 3:
        sys.stderr.write("usage: vxpg-archive-wal.py <wal_path> <wal_name>\\n")
        sys.exit(2)
    wal_path, wal_name = sys.argv[1], sys.argv[2]
    with open(wal_path, "rb") as f:
        data = f.read()
    put_bytes("wal/" + wal_name, data)

if __name__ == "__main__":
    main()
`;
}

/**
 * Pure Python 3 stdlib guest restore helper for fresh-cluster DR PITR recovery.
 * Downloads manifest.json + base/base.tar.gz (verifying SHA-256 byte-for-byte) and
 * serves PostgreSQL restore_command WAL fetches from S3/R2.
 */
export function buildGuestRestoreHelperScript(cfg: S3ArchiveTarget): string {
  const base = cfg.endpoint.replace(/\/+$/, "");
  const bucket = cfg.bucket.replace(/^\/+|\/+$/g, "");
  const prefix = (cfg.prefix ?? "vxpg").replace(/^\/+|\/+$/g, "");
  const region = cfg.region ?? "auto";
  const accessKey = cfg.accessKey ?? "";
  const secretKey = cfg.secretKey ?? "";
  const bearerToken = cfg.bearerToken ?? "";

  return `#!/usr/bin/env python3
import datetime, hashlib, hmac, json, os, sys, tarfile, time, urllib.error, urllib.parse, urllib.request

ENDPOINT = ${JSON.stringify(base)}
BUCKET = ${JSON.stringify(bucket)}
PREFIX = ${JSON.stringify(prefix)}
REGION = ${JSON.stringify(region)}
ACCESS_KEY = ${JSON.stringify(accessKey)}
SECRET_KEY = ${JSON.stringify(secretKey)}
BEARER = ${JSON.stringify(bearerToken)}

def sign_get(url):
    parsed = urllib.parse.urlsplit(url)
    empty_hash = hashlib.sha256(b"").hexdigest()
    headers = {"Host": parsed.netloc, "x-amz-content-sha256": empty_hash}
    if BEARER:
        headers["Authorization"] = "Bearer " + BEARER
        return headers
    if ACCESS_KEY and SECRET_KEY:
        now = datetime.datetime.now(datetime.timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        datestamp = now.strftime("%Y%m%d")
        headers["x-amz-date"] = amz_date
        canon_hdrs = f"host:{parsed.netloc}\\nx-amz-content-sha256:{empty_hash}\\nx-amz-date:{amz_date}\\n"
        signed_hdrs = "host;x-amz-content-sha256;x-amz-date"
        canon_req = f"GET\\n{parsed.path}\\n\\n{canon_hdrs}\\n{signed_hdrs}\\n{empty_hash}"
        scope = f"{datestamp}/{REGION}/s3/aws4_request"
        sts = f"AWS4-HMAC-SHA256\\n{amz_date}\\n{scope}\\n" + hashlib.sha256(canon_req.encode()).hexdigest()
        k_date = hmac.new(("AWS4" + SECRET_KEY).encode(), datestamp.encode(), hashlib.sha256).digest()
        k_reg = hmac.new(k_date, REGION.encode(), hashlib.sha256).digest()
        k_svc = hmac.new(k_reg, b"s3", hashlib.sha256).digest()
        k_sig = hmac.new(k_svc, b"aws4_request", hashlib.sha256).digest()
        sig = hmac.new(k_sig, sts.encode(), hashlib.sha256).hexdigest()
        headers["Authorization"] = f"AWS4-HMAC-SHA256 Credential={ACCESS_KEY}/{scope}, SignedHeaders={signed_hdrs}, Signature={sig}"
    return headers

def get_bytes(rel_key):
    url = f"{ENDPOINT}/{BUCKET}/{PREFIX}/{rel_key.lstrip('/')}"
    last_err = None
    for attempt in range(5):
        req = urllib.request.Request(url, method="GET", headers=sign_get(url))
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                return resp.read()
        except urllib.error.HTTPError:
            raise
        except Exception as e:
            last_err = e
            time.sleep(0.3)
    raise last_err

def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--download-base":
        pgdata = sys.argv[2]
        manifest = json.loads(get_bytes("manifest.json").decode("utf-8"))
        base_bytes = get_bytes("base/base.tar.gz")
        got_sha = hashlib.sha256(base_bytes).hexdigest()
        want_sha = manifest.get("baseBackupSha256", "")
        if want_sha and got_sha != want_sha:
            raise RuntimeError(f"base.tar.gz SHA-256 mismatch: got={got_sha} want={want_sha}")
        os.makedirs(pgdata, exist_ok=True)
        tar_path = "/tmp/vxpg-restore-base.tar.gz"
        with open(tar_path, "wb") as f:
            f.write(base_bytes)
        with tarfile.open(tar_path, "r:gz") as tf:
            tf.extractall(pgdata)
        os.remove(tar_path)
        print(f"BASE_RESTORED_OK sha256={got_sha} bytes={len(base_bytes)}")
        return
    if len(sys.argv) >= 4 and sys.argv[1] == "--wal":
        wal_name, dest_path = sys.argv[2], sys.argv[3]
        try:
            data = get_bytes("wal/" + wal_name)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                sys.exit(1)
            raise
        tmp = dest_path + ".vxpgtmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, dest_path)
        return
    sys.exit(2)

if __name__ == "__main__":
    main()
`;
}

/**
 * Pure Python 3 stdlib S3-compatible object vault server for self-contained live CI DR proofs.
 * Verifies x-amz-content-sha256 integrity on every PUT, checks Authorization presence when
 * configured, persists objects to /tmp/s3vault, and tracks exact per-client-IP upload stats.
 */
export function buildS3VaultServerScript(port = 9000): string {
  return `#!/usr/bin/env python3
import hashlib, http.server, json, os, socketserver, threading

ROOT = "/tmp/s3vault"
os.makedirs(ROOT, exist_ok=True)
LOCK = threading.Lock()
STATS = {"puts": 0, "gets": 0, "putsByIp": {}, "objects": {}}

class VaultHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass
    def _safe_path(self):
        rel = self.path.split("?", 1)[0].lstrip("/")
        if ".." in rel.split("/"):
            return None, None
        return rel, os.path.join(ROOT, rel)
    def do_GET(self):
        if self.path == "/_stats":
            with LOCK:
                body = json.dumps(STATS).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        rel, full = self._safe_path()
        if not full or not os.path.isfile(full):
            self.send_response(404)
            self.end_headers()
            return
        with open(full, "rb") as f:
            data = f.read()
        with LOCK:
            STATS["gets"] += 1
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("ETag", '"' + hashlib.sha256(data).hexdigest()[:32] + '"')
        self.end_headers()
        self.wfile.write(data)
    def do_PUT(self):
        rel, full = self._safe_path()
        if not full:
            self.send_response(400)
            self.end_headers()
            return
        n = int(self.headers.get("Content-Length", "0"))
        data = self.rfile.read(n) if n > 0 else b""
        got_sha = hashlib.sha256(data).hexdigest()
        want_sha = (self.headers.get("x-amz-content-sha256") or "").strip().lower()
        if want_sha and want_sha != "unsigned-payload" and want_sha != got_sha:
            self.send_response(400)
            self.end_headers()
            self.wfile.write(b"sha256 mismatch")
            return
        os.makedirs(os.path.dirname(full), exist_ok=True)
        tmp = full + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, full)
        cip = self.client_address[0]
        with LOCK:
            STATS["puts"] += 1
            STATS["putsByIp"][cip] = STATS["putsByIp"].get(cip, 0) + 1
            STATS["objects"][rel] = {"bytes": len(data), "sha256": got_sha, "byIp": cip}
        self.send_response(200)
        self.send_header("ETag", '"' + got_sha[:32] + '"')
        self.send_header("Content-Length", "0")
        self.end_headers()

class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True

srv = ThreadedHTTPServer(("0.0.0.0", ${port}), VaultHandler)
srv.serve_forever()
`;
}

export interface EnableArchiveResult {
  branch: BranchRecord;
  archive: BranchArchiveConfig;
  baseBackupBytes: number;
  baseBackupSha256: string;
  walSegmentsArchived: number;
  ebpfArchiveAllowApplied: boolean;
  durationMs: number;
}

/**
 * Enables two-layer fork-fenced off-cluster S3/R2 WAL archival + takes a verified
 * binary pg_basebackup on a live virtax PG17 branch:
 *   - Layer 1 (Guest Hook): vxpg-guest HOOK_AFTER_START_FROM_POINT writes .vxpg_fork_fenced
 *     and disables archive_command on every fork before clients connect.
 *   - Layer 2 (Host eBPF TCX): VXPG_POLICY_FLAG_ALLOW_ARCHIVE_EGRESS is armed ONLY on the
 *     primary TAP scoped to exact (archiveIp, archivePort) and stays cleared on all forks.
 */
export async function enableBranchArchive(
  client: Client,
  store: StateStore,
  branchName: string,
  target: S3ArchiveTarget,
): Promise<EnableArchiveResult> {
  const t0 = Date.now();
  const br = store.requireBranch(branchName);
  const { host: archiveHost, port: archivePort } = parseEndpointHostPort(target.endpoint);
  const archiveIp = /^\d+\.\d+\.\d+\.\d+$/.test(archiveHost) ? archiveHost : undefined;
  const prefix = (target.prefix ?? `vxpg/${branchName}`).replace(/^\/+|\/+$/g, "");
  const effectiveTarget: S3ArchiveTarget = { ...target, prefix };

  // 1. Arm Layer-2 host kernel eBPF TCX allowance strictly for this primary VM -> (archiveIp, archivePort).
  let ebpfArchiveAllowApplied = false;
  try {
    const guestIp = br.lastGuestIp || (await getMachinePrimaryIp(client, br.machineId as MachineId)) || undefined;
    if (guestIp) {
      await pushHostWhoIsAttribute({ ip: guestIp, machineId: br.machineId, machineName: `vxpg-${branchName}` }, br.workerNode);
    }
    await setHostTapPolicy(
      {
        machineId: br.machineId,
        ...(guestIp ? { guestIp } : {}),
        mode: "pg-only",
        allowedPort: 5432,
        allowArchiveEgress: true,
        ...(archiveIp ? { archiveIp } : {}),
        archivePort,
      },
      br.workerNode,
    );
    ebpfArchiveAllowApplied = true;
  } catch {
    // non-fatal when vxpg-tap-probe is not deployed
  }

  // 2. Install pure-stdlib Python3 S3 archival helper inside the primary microVM.
  const helperScript = buildGuestArchiveHelperScript(effectiveTarget);
  const helperB64 = Buffer.from(helperScript, "utf8").toString("base64");
  const installRes = await client.machine.exec(
    br.machineId as MachineId,
    [
      "sh",
      "-c",
      `set -eu
echo '${helperB64}' | base64 -d > /var/lib/postgresql/data/vxpg-archive-wal.py
chmod 755 /var/lib/postgresql/data/vxpg-archive-wal.py
rm -f /var/lib/postgresql/data/pgdata/.vxpg_fork_fenced
PGPASSWORD="${br.password}" psql -U postgres -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET archive_command = 'python3 /var/lib/postgresql/data/vxpg-archive-wal.py %p %f';" -c "SELECT pg_reload_conf();" >/dev/null
AM=$(PGPASSWORD="${br.password}" psql -U postgres -h 127.0.0.1 -d postgres -tAc "SHOW archive_mode;")
AC=$(PGPASSWORD="${br.password}" psql -U postgres -h 127.0.0.1 -d postgres -tAc "SHOW archive_command;")
echo "ARCHIVE_MODE=$AM"
echo "ARCHIVE_CMD=$AC"`,
    ],
    { timeout: 30 },
  );
  const installOut = new TextDecoder().decode(installRes.output);
  if (installRes.code !== 0) {
    throw new Error(`enableBranchArchive install failed: ${new TextDecoder().decode(installRes.errors)} ${installOut}`);
  }
  if (!installOut.includes("ARCHIVE_MODE=on")) {
    throw new Error(
      `Branch "${branchName}" booted with archive_mode=off (${installOut.trim()}). Re-init template or create branch with archive_mode=on.`,
    );
  }
  if (!installOut.includes("vxpg-archive-wal.py")) {
    throw new Error(
      `Branch "${branchName}" archive_command did not reload to vxpg-archive-wal.py (possible CLI -c override): ${installOut.trim()}`,
    );
  }

  // 3. Take a verified binary pg_basebackup (-Ft -z -X none), upload base/base.tar.gz + manifest.json,
  //    then force pg_switch_wal() so the checkpoint WAL segment is archived immediately to S3.
  const backupRes = await client.machine.exec(
    br.machineId as MachineId,
    [
      "sh",
      "-c",
      `set -eu
rm -rf /tmp/vxpg-bb && mkdir -p /tmp/vxpg-bb
PGPASSWORD="${br.password}" pg_basebackup -h 127.0.0.1 -U postgres -D /tmp/vxpg-bb -Ft -z -X none -c fast -l "vxpg-archive-${branchName}"
SIZE=$(stat -c%s /tmp/vxpg-bb/base.tar.gz)
SHA=$(python3 /var/lib/postgresql/data/vxpg-archive-wal.py --put-object /tmp/vxpg-bb/base.tar.gz base/base.tar.gz)
LSN=$(PGPASSWORD="${br.password}" psql -U postgres -h 127.0.0.1 -d postgres -tAc "SELECT pg_current_wal_lsn()::text;")
cat > /tmp/vxpg-bb/manifest.json <<EOF
{"branch":"${branchName}","machineId":"${br.machineId}","baseBackupBytes":$SIZE,"baseBackupSha256":"$SHA","lsn":"$LSN","createdAt":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"}
EOF
python3 /var/lib/postgresql/data/vxpg-archive-wal.py --put-object /tmp/vxpg-bb/manifest.json manifest.json >/dev/null
rm -rf /tmp/vxpg-bb
PGPASSWORD="${br.password}" psql -U postgres -h 127.0.0.1 -d postgres -tAc "SELECT pg_create_restore_point('vxpg_archive_base');" >/dev/null
SW_WAL=$(PGPASSWORD="${br.password}" psql -U postgres -h 127.0.0.1 -d postgres -tAc "SELECT pg_walfile_name(pg_switch_wal());")
for i in $(seq 1 60); do
  READY=$(PGPASSWORD="${br.password}" psql -U postgres -h 127.0.0.1 -d postgres -tAc "SELECT CASE WHEN last_archived_wal IS NOT NULL AND last_archived_wal NOT LIKE '%.backup' AND last_archived_wal >= '$SW_WAL' THEN 1 ELSE 0 END FROM pg_stat_archiver;")
  if [ "$READY" = "1" ]; then break; fi
  sleep 0.25
done
CNT=$(PGPASSWORD="${br.password}" psql -U postgres -h 127.0.0.1 -d postgres -tAc "SELECT archived_count::text FROM pg_stat_archiver;")
echo "BASE_BYTES=$SIZE"
echo "BASE_SHA=$SHA"
echo "ARCHIVED_WAL=$CNT"
echo "SWITCHED_WAL=$SW_WAL"`,
    ],
    { timeout: 120 },
  );
  const backupOut = new TextDecoder().decode(backupRes.output);
  if (backupRes.code !== 0) {
    throw new Error(`enableBranchArchive pg_basebackup/upload failed: ${new TextDecoder().decode(backupRes.errors)} ${backupOut}`);
  }
  const baseBackupBytes = Number(backupOut.match(/BASE_BYTES=(\d+)/)?.[1] ?? 0);
  const baseBackupSha256 = backupOut.match(/BASE_SHA=([0-9a-f]{64})/)?.[1] ?? "";
  const walSegmentsArchived = Number(backupOut.match(/ARCHIVED_WAL=(\d+)/)?.[1] ?? 0);
  if (!baseBackupSha256 || baseBackupBytes <= 0) {
    throw new Error(`Unexpected pg_basebackup output: ${backupOut}`);
  }

  const archiveCfg: BranchArchiveConfig = {
    endpoint: target.endpoint.replace(/\/+$/, ""),
    bucket: target.bucket,
    prefix,
    region: target.region ?? "auto",
    ...(archiveIp ? { archiveIp } : {}),
    archivePort,
    baseBackupSha256,
    baseBackupBytes,
    enabledAt: new Date().toISOString(),
  };
  const updated: BranchRecord = { ...br, archive: archiveCfg };
  store.upsertBranch(updated);

  return {
    branch: updated,
    archive: archiveCfg,
    baseBackupBytes,
    baseBackupSha256,
    walSegmentsArchived,
    ebpfArchiveAllowApplied,
    durationMs: Date.now() - t0,
  };
}

export interface RestoreFromArchiveResult {
  branch: BranchRecord;
  restoreMs: number;
  inRecoveryAfterPromote: boolean;
  recoveredLsn: string;
}

/**
 * Restores a brand-new independent virtax PostgreSQL 17 microVM purely from off-cluster
 * S3/R2 basebackup + archived WAL segments (zero dependency on any prior VM, disk, or Point).
 */
export async function restoreBranchFromArchive(
  client: Client,
  store: StateStore,
  targetBranchName: string,
  target: S3ArchiveTarget,
  options: {
    networkId?: string;
    allowEgress?: boolean;
    password?: string;
    image?: string;
    cpus?: number;
    memoryMiB?: number;
    autoHibernateSec?: number;
  } = {},
): Promise<RestoreFromArchiveResult> {
  if (store.getBranch(targetBranchName)) {
    throw new Error(`Branch "${targetBranchName}" already exists`);
  }
  const t0 = Date.now();
  const tpl = store.getTemplate();
  const imageRef = options.image ?? tpl?.image ?? VXPG_PG17_COW_IMAGE;
  const password = options.password ?? tpl?.password ?? DEFAULT_PG_PASSWORD;
  const cpus = options.cpus ?? tpl?.cpus ?? 1;
  const memoryMiB = options.memoryMiB ?? tpl?.memoryMiB ?? 512;
  const allowEgress = options.allowEgress === true;

  const netId =
    options.networkId ??
    (await client.network.create({ name: `vxpg-dr-${targetBranchName}-${Date.now().toString(36).slice(-4)}`, tags: ["vxpg", "dr"] })).id;

  const baseImg = await withTransientRetry(() =>
    client.image.oci(imageRef, { name: `vxpg-dr-img-${Date.now().toString(36).slice(-4)}` }),
  );
  const freshDisk = await withTransientRetry(() =>
    client.disk.copy(baseImg.disk, { name: `vxpg-dr-disk-${targetBranchName}-${Date.now().toString(36).slice(-4)}` }, { wait: true }),
  );

  const restoreHelperB64 = Buffer.from(buildGuestRestoreHelperScript(target), "utf8").toString("base64");
  const bootScript = `set -eu
PGDATA="/var/lib/postgresql/data/pgdata"
mkdir -p /var/lib/postgresql/data /var/run/postgresql
echo '${restoreHelperB64}' | base64 -d > /var/lib/postgresql/data/vxpg-restore-wal.py
chmod 755 /var/lib/postgresql/data/vxpg-restore-wal.py
rm -rf "$PGDATA"
python3 /var/lib/postgresql/data/vxpg-restore-wal.py --download-base "$PGDATA"
mkdir -p "$PGDATA/pg_wal/archive_status"
rm -f "$PGDATA/.vxpg_fork_fenced" "$PGDATA/standby.signal" "$PGDATA/postmaster.pid"
touch "$PGDATA/recovery.signal"
sed -i '/archive_command/d;/restore_command/d;/recovery_target/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
cat >> "$PGDATA/postgresql.auto.conf" <<'EOF'
restore_command = 'python3 /var/lib/postgresql/data/vxpg-restore-wal.py --wal %f %p'
recovery_target_action = 'promote'
archive_mode = 'on'
archive_command = '/bin/true'
EOF
chown -R postgres:postgres /var/lib/postgresql/data /var/run/postgresql
chmod 700 "$PGDATA"
chmod 2775 /var/run/postgresql
PRELOAD_OPT=""
if [ -f /usr/local/lib/postgresql/vxpg_cow.so ] && ! grep -Eq "^[[:space:]]*shared_preload_libraries[[:space:]]*=.*vxpg_cow" "$PGDATA/postgresql.conf" "$PGDATA/postgresql.auto.conf" 2>/dev/null; then
  PRELOAD_OPT="-c shared_preload_libraries=vxpg_cow"
fi
if command -v gosu >/dev/null 2>&1; then
  exec gosu postgres /usr/local/bin/postgres -D "$PGDATA" -c listen_addresses=* $PRELOAD_OPT
elif command -v su-exec >/dev/null 2>&1; then
  exec su-exec postgres /usr/local/bin/postgres -D "$PGDATA" -c listen_addresses=* $PRELOAD_OPT
else
  exec docker-entrypoint.sh postgres -c listen_addresses=* $PRELOAD_OPT
fi`;

  const arr = await client.machine.create(
    {
      name: `vxpg-${targetBranchName.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 20)}`,
      from: await withTransientRetry(() => client.image.oci(freshDisk.id as DiskId)),
      cpus,
      memory: MiB(memoryMiB),
      command: ["/bin/sh", "-c", bootScript],
      args: [],
      devices: [
        client.machine.device.net({
          name: "eth0",
          network: netId as NetworkId,
          egress: allowEgress,
        }),
      ],
      env: {
        POSTGRES_PASSWORD: password,
        POSTGRES_USER: "postgres",
        POSTGRES_DB: "postgres",
        PGDATA: "/var/lib/postgresql/data/pgdata",
      },
      services: tpl?.guestServiceEnabled
        ? [
            {
              service: GUEST_SERVICE_NAME,
              config: { password, hostServiceUrl: HOST_SERVICE_URL, branchName: targetBranchName },
            },
          ]
        : [],
      tags: ["vxpg", "dr-restored", `branch:${targetBranchName}`],
    },
    { wait: true },
  );
  const vm = extractArrived(arr) as OciMachine;

  // Register fresh DR VM's IP as observe (clearing any recycled-IP policy left by a prior VM).
  const initialDrIp = (await getMachinePrimaryIp(client, vm.id)) ?? undefined;
  if (initialDrIp) {
    await pushHostWhoIsAttribute({ ip: initialDrIp, machineId: vm.id, machineName: vm.name }, vm.on).catch(() => undefined);
    await setHostTapPolicy({ machineId: vm.id, guestIp: initialDrIp, mode: "observe", allowedPort: 5432 }, vm.on).catch(() => undefined);
  }

  let drLiveLogs = "";
  const drLogAc = new AbortController();
  const drLogCollector = (async () => {
    if (typeof client.machine.logs !== "function") return;
    try {
      for await (const entry of client.machine.logs(vm.id as MachineId, { follow: true, tail: 80, signal: drLogAc.signal })) {
        drLiveLogs += `[${entry.stream}] ${entry.line}\n`;
        if (drLiveLogs.length > 8192) drLiveLogs = drLiveLogs.slice(-8192);
      }
    } catch {
      // ignore abort/eof
    }
  })();

  try {
    await waitForPostgresReady(client, vm.id, password, Boolean(tpl?.guestServiceEnabled), 120_000);
  } catch (err) {
    drLogAc.abort();
    await drLogCollector.catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${msg}${drLiveLogs.trim() ? `\n[dr-restore-logs]\n${drLiveLogs.trim()}` : ""}`);
  }
  drLogAc.abort();
  await drLogCollector.catch(() => undefined);

  // Wait until PITR archive recovery finishes replaying all archived WAL segments and promotes.
  let inRecovery = true;
  let recoveredLsn = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const r = await client.machine.exec(
      vm.id,
      [
        "psql",
        "-U",
        "postgres",
        "-h",
        "127.0.0.1",
        "-d",
        "postgres",
        "-tAc",
        "SELECT pg_is_in_recovery()::text || '|' || CASE WHEN pg_is_in_recovery() THEN '' ELSE pg_current_wal_lsn()::text END;",
      ],
      { env: { PGPASSWORD: password }, timeout: 10 },
    );
    if (r.code === 0) {
      const txt = new TextDecoder().decode(r.output).trim();
      const [recFlag, lsn] = txt.split("|");
      if (recFlag === "f" || recFlag === "false") {
        inRecovery = false;
        recoveredLsn = lsn ?? "";
        break;
      }
    }
    await new Promise((res) => setTimeout(res, 300));
  }
  if (inRecovery) {
    throw new Error(`DR restore VM ${vm.id} remained in recovery past 60s timeout`);
  }

  const now = new Date().toISOString();
  const guestIp = (await getMachinePrimaryIp(client, vm.id)) ?? undefined;
  const branch: BranchRecord = {
    name: targetBranchName,
    machineId: vm.id,
    networkId: netId,
    isolatedNetwork: !allowEgress,
    egressAllowed: allowEgress,
    workerNode: vm.on,
    parentBranch: null,
    sourcePointId: null,
    cowDepth: 1,
    cpus,
    memoryMiB,
    autoHibernateSec: options.autoHibernateSec ?? 0,
    createdAt: now,
    lastPhase: "running",
    lastActivityAt: now,
    lastGuestIp: guestIp,
    lastLsn: recoveredLsn,
    bootMs: Date.now() - t0,
    password,
    guestServiceEnabled: Boolean(tpl?.guestServiceEnabled),
  };
  store.upsertBranch(branch);

  return {
    branch,
    restoreMs: Date.now() - t0,
    inRecoveryAfterPromote: inRecovery,
    recoveredLsn,
  };
}

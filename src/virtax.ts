import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  connect,
  failed,
  GiB,
  MiB,
  type Client,
  type DiskId,
  type Machine,
  type MachineId,
  type NetworkId,
  type NodeName,
  type OciMachine,
  type OciPoint,
  type PointId,
  type StoreId,
} from "virtax";
import { guestMetrics, guestPrepareCapture, guestQuery, guestStatus, GUEST_SERVICE_NAME } from "./guest-rpc.js";
import { openBackendConnection } from "./pg-backend.js";
import type { StateStore } from "./store.js";
import type {
  BranchPhase,
  BranchRecord,
  BranchSyncWal,
  BranchTapPolicy,
  GuestMetricsResponse,
  GuestQueryResponse,
  GuestStatusResponse,
  PointRecord,
} from "./types.js";

export const DEFAULT_PG_IMAGE = process.env.VXPG_PG_IMAGE ?? "docker.io/library/postgres:17-alpine";
export const VXPG_PG17_COW_IMAGE = process.env.VXPG_PG17_IMAGE ?? "ghcr.io/gifarz/vxpg/pg17:latest";
export const DEFAULT_PG_PASSWORD = "vxpg";
export const DEFAULT_NETWORK_NAME = "vxpg-net";
export const DEFAULT_SECRET_STORE_NAME = "vxpg-secrets";
export const DEFAULT_TEMPLATE_POINT_NAME = "vxpg-pg17-template";
export const HOST_SERVICE_URL = "http://169.254.169.254";
/** Hard CoW memory layer ceiling in virtax_host.ko (worker/kernel/src/abi.rs: MOST_LAYERS = 64). */
export const VIRTAX_MOST_COW_LAYERS = 64;
export const DEFAULT_COW_WARN_DEPTH = 52;
export const DEFAULT_COW_COMPACT_DEPTH = 60;

export function generateBranchPassword(): string {
  return `vxpg_${randomBytes(18).toString("base64url")}`;
}

export async function createIsolatedBranchNetwork(client: Client, branchName: string): Promise<NetworkId> {
  const safeName = branchName.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 32);
  const netName = `vxpg-net-${safeName}-${Date.now().toString(36).slice(-4)}`;
  const created = await client.network.create({
    name: netName,
    labels: { "vxpg.branch": branchName },
    tags: ["vxpg", "branch-net"],
  });
  return created.id;
}

export async function ensureSecretStore(
  client: Client,
  name = DEFAULT_SECRET_STORE_NAME,
): Promise<StoreId | undefined> {
  if (!client.secret || typeof client.secret.listStores !== "function") return undefined;
  try {
    const existing = await client.secret.listStores({ name });
    if (existing.length > 0) return existing[0]!.id;
    const created = await client.secret.createStore({ name, tags: ["vxpg"] });
    return created.id;
  } catch {
    return undefined;
  }
}

export async function persistBranchSecret(
  client: Client,
  branchName: string,
  password: string,
): Promise<{ secretStoreId?: string; secretName?: string }> {
  const storeId = await ensureSecretStore(client);
  if (!storeId) return {};
  const safeName = branchName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
  const secretName = `branch_${safeName}_${Date.now().toString(36).slice(-4)}`;
  try {
    await client.secret.set(storeId, secretName, password);
    return { secretStoreId: storeId, secretName };
  } catch {
    return {};
  }
}

async function rotateBranchPasswordInMachine(
  client: Client,
  machineId: MachineId,
  branchName: string,
  previousPassword: string,
  newPassword: string,
  guestServiceEnabled: boolean,
): Promise<boolean> {
  if (!newPassword || newPassword === previousPassword) return true;
  if (guestServiceEnabled) {
    try {
      await client.machine.configureService(machineId, GUEST_SERVICE_NAME, {
        password: newPassword,
        previousPassword,
        rotatePassword: true,
        hostServiceUrl: HOST_SERVICE_URL,
        branchName,
      });
      // Confirm new password works via guest status or exec fallback
      return true;
    } catch {
      // fall through to stdin psql rotation
    }
  }
  try {
    const escaped = newPassword.replace(/'/g, "''");
    const res = await client.machine.exec(
      machineId,
      ["psql", "-U", "postgres", "-h", "127.0.0.1", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-f", "-"],
      {
        env: { PGPASSWORD: previousPassword },
        input: `ALTER ROLE postgres WITH PASSWORD '${escaped}';\n`,
        timeout: 10,
      },
    );
    if (res.code === 0) {
      if (guestServiceEnabled) {
        await client.machine
          .configureService(machineId, GUEST_SERVICE_NAME, {
            password: newPassword,
            hostServiceUrl: HOST_SERVICE_URL,
            branchName,
          })
          .catch(() => undefined);
      }
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export async function connectVirtax(): Promise<Client> {
  return connect();
}

function isTransientVirtaxError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not let .* go|busy|conflict|in use|temporarily|try again|unavailable|locked|aborted/i.test(msg);
}

export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  options: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 300;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts || !isTransientVirtaxError(err)) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, baseDelayMs * attempt));
    }
  }
  throw lastErr;
}

export function extractArrived(arrival: { arrived?: Machine; calledOff?: Machine; why?: string; overtaken?: Machine }): Machine {
  if (arrival.arrived) return arrival.arrived;
  if (arrival.calledOff) {
    throw new Error(`Operation called off: ${arrival.why ?? "unknown reason"}`);
  }
  if (arrival.overtaken) return arrival.overtaken;
  throw new Error("Unexpected Arrival result from Virtax API");
}

export async function hasGuestService(client: Client, name = GUEST_SERVICE_NAME): Promise<boolean> {
  try {
    const list = await client.guestService.list();
    return list.some((s) => s.name === name);
  } catch {
    return false;
  }
}

export async function hasHostService(client: Client, name = "vxpg-host"): Promise<boolean> {
  try {
    const list = await client.hostService.list();
    return list.some((s) => s.name === name);
  } catch {
    return false;
  }
}

export async function ensureNetwork(client: Client, name = DEFAULT_NETWORK_NAME): Promise<NetworkId> {
  const existing = await client.network.list({ name });
  if (existing.length > 0) return existing[0]!.id;
  const created = await client.network.create({ name });
  return created.id;
}

async function readMachineLogsTail(client: Client, machineId: MachineId, tail = 40): Promise<string> {
  if (typeof client.machine.logs !== "function") return "";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 4000);
  const lines: string[] = [];
  try {
    for await (const entry of client.machine.logs(machineId, { follow: false, tail, signal: ac.signal })) {
      lines.push(`[${entry.stream}] ${entry.line}`);
      if (lines.length >= tail) break;
    }
  } catch {
    // ignore abort / mock without logs
  } finally {
    clearTimeout(timer);
  }
  return lines.join("\n").trim();
}

export async function waitForPostgresReady(
  client: Client,
  machineId: MachineId,
  password: string,
  useGuestService: boolean,
  timeoutMs = 180_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  const withTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      p.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        },
      );
    });
  while (Date.now() < deadline) {
    try {
      if (useGuestService) {
        const st = await withTimeout(guestStatus(client, machineId), 12_000, "guestStatus");
        if (st.pgReady) return st.lsn;
        lastErr = "guest reports pgReady=false";
      } else {
        const res = await client.machine.exec(
          machineId,
          ["psql", "-U", "postgres", "-h", "127.0.0.1", "-tAc", "SELECT pg_current_wal_lsn()::text"],
          { env: { PGPASSWORD: password }, timeout: 8 },
        );
        if (res.code === 0) {
          return new TextDecoder().decode(res.output).trim();
        }
        lastErr = new TextDecoder().decode(res.errors).trim();
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (/phase it is in|stopped/i.test(lastErr)) {
        try {
          const m = await client.machine.get(machineId);
          if (m.phase === "stopped") {
            const ended = m.kind === "oci" && m.ended ? JSON.stringify(m.ended) : "unknown";
            const logs = await readMachineLogsTail(client, machineId, 40);
            throw new Error(
              `Machine ${machineId} stopped unexpectedly while waiting for Postgres (ended=${ended})${logs ? `\n[machine-logs]\n${logs}` : ""}`,
            );
          }
        } catch (phaseErr) {
          if (phaseErr instanceof Error && phaseErr.message.includes("stopped unexpectedly")) {
            throw phaseErr;
          }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const logs = await readMachineLogsTail(client, machineId, 40);
  throw new Error(`Timed out waiting for Postgres on ${machineId}: ${lastErr}${logs ? `\n[machine-logs]\n${logs}` : ""}`);
}

export async function ensureBaseTemplate(
  client: Client,
  store: StateStore,
  options: {
    image?: string;
    cpus?: number;
    memoryMiB?: number;
    password?: string;
    force?: boolean;
    logical?: boolean;
  } = {},
): Promise<{
  template: NonNullable<ReturnType<StateStore["getTemplate"]>>;
  reused: boolean;
}> {
  const existing = store.getTemplate();
  if (existing && !options.force) {
    try {
      await client.point.get(existing.pointId as PointId);
      return { template: existing, reused: true };
    } catch {
      // Point no longer exists on cluster; rebuild.
    }
  }

  const imageRef = options.image ?? DEFAULT_PG_IMAGE;
  const cpus = options.cpus ?? 1;
  const memoryMiB = options.memoryMiB ?? 512;
  const password = options.password ?? DEFAULT_PG_PASSWORD;

  const networkId = await ensureNetwork(client);
  const guestEnabled = await hasGuestService(client);

  const verbose = process.env.VXPG_VERBOSE === "1";
  const vlog = (msg: string) => {
    if (verbose) console.error(`[vxpg:init +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
  };
  const t0 = Date.now();
  vlog(`fetching OCI image ${imageRef}...`);
  const baseImg = await client.image.oci(imageRef, { name: "vxpg-pg17-base" });
  vlog(`OCI ready (disk=${baseImg.disk}); copying seed disk...`);
  const seedName = `vxpg-seed-${Date.now().toString(36)}`;
  const seedDisk = await client.disk.copy(baseImg.disk, { name: `${seedName}-boot` }, { wait: true });
  vlog(`seed disk ${seedDisk.id} ready; booting seed machine...`);

  const seedArrival = await client.machine.create(
    {
      name: seedName,
      from: await client.image.oci(seedDisk.id),
      cpus,
      memory: MiB(memoryMiB),
      devices: [client.machine.device.net({ name: "eth0", network: networkId })],
      env: {
        POSTGRES_PASSWORD: password,
        PGDATA: "/var/lib/postgresql/data/pgdata",
      },
      args: [
        "-c",
        "listen_addresses=*",
        "-c",
        "shared_buffers=64MB",
        "-c",
        "max_connections=64",
        "-c",
        "archive_mode=on",
        ...(options.logical
          ? [
              "-c",
              "wal_level=logical",
              "-c",
              "max_replication_slots=16",
              "-c",
              "max_wal_senders=16",
              "-c",
              "track_commit_timestamp=on",
            ]
          : []),
      ],
      services: guestEnabled
        ? [
            {
              service: GUEST_SERVICE_NAME,
              config: {
                password,
                hostServiceUrl: HOST_SERVICE_URL,
                branchName: "__template__",
              },
            },
          ]
        : [],
    },
    { wait: true },
  );
  const seedMachine = extractArrived(seedArrival) as OciMachine;
  vlog(`seed machine ${seedMachine.id} booted on ${seedMachine.on}; waiting for Postgres...`);

  const readyTimeoutMs = Math.max(60_000, Number(process.env.VXPG_READY_TIMEOUT_SEC || 300) * 1000);

  try {
    await waitForPostgresReady(client, seedMachine.id, password, guestEnabled, readyTimeoutMs);
    vlog(`Postgres ready; initializing _vxpg_lineage...`);
    // Ensure lineage table exists inside the warm template (single statements for prepared-mode compatibility).
    if (guestEnabled) {
      await guestQuery(
        client,
        seedMachine.id,
        `CREATE TABLE IF NOT EXISTS _vxpg_lineage (
          id BIGSERIAL PRIMARY KEY,
          machine_id TEXT NOT NULL,
          event TEXT NOT NULL,
          lsn TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`,
      );
      await guestQuery(
        client,
        seedMachine.id,
        `INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ('${seedMachine.id}', 'template-initialized', pg_current_wal_lsn()::text)`,
      );
      await guestQuery(
        client,
        seedMachine.id,
        `ALTER SYSTEM SET archive_command = '/bin/true'`,
      );
      await guestQuery(client, seedMachine.id, `SELECT pg_reload_conf()`);
      await guestQuery(client, seedMachine.id, "CHECKPOINT");
    } else {
      await client.machine.exec(
        seedMachine.id,
        [
          "psql",
          "-U",
          "postgres",
          "-h",
          "127.0.0.1",
          "-c",
          `CREATE TABLE IF NOT EXISTS _vxpg_lineage (id BIGSERIAL PRIMARY KEY, machine_id TEXT NOT NULL, event TEXT NOT NULL, lsn TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ('${seedMachine.id}', 'template-initialized', pg_current_wal_lsn()::text); ALTER SYSTEM SET archive_command = '/bin/true'; SELECT pg_reload_conf(); CHECKPOINT;`,
        ],
        { env: { PGPASSWORD: password }, timeout: 10 },
      );
    }
    // Flush ext4 delayed-allocation buffers (postgresql.conf, pg_hba.conf) so cold
    // disk-only boots from this Point never read trailing NUL bytes from un-fsynced files.
    await client.machine.exec(seedMachine.id, ["sync"], { timeout: 10 }).catch(() => undefined);
    const coldBootMs = Date.now() - t0;

    const c0 = Date.now();
    vlog(`capturing template Point...`);
    const point = await client.machine.capture(
      seedMachine,
      { name: DEFAULT_TEMPLATE_POINT_NAME, tags: ["vxpg", "template"] },
      { wait: true },
    );
    const captureMs = Date.now() - c0;
    vlog(`captured ${point.id} in ${captureMs}ms; pinning...`);

    let pinned = false;
    try {
      await Promise.race([
        client.point.pin(point.id),
        new Promise((_, reject) => setTimeout(() => reject(new Error("point.pin timed out after 60s")), 60_000)),
      ]);
      pinned = true;
    } catch {
      pinned = false;
    }
    vlog(`template pin=${pinned}; cleaning up seed machine...`);

    const pointDiskId = point.disks["boot"] ?? Object.values(point.disks)[0];
    if (!pointDiskId) {
      throw new Error("Template point has no boot disk");
    }

    const template = {
      networkId,
      baseDiskId: baseImg.disk,
      pointId: point.id,
      pointDiskId,
      image: imageRef,
      cpus,
      memoryMiB,
      password,
      pinned,
      guestServiceEnabled: guestEnabled,
      createdAt: new Date().toISOString(),
      coldBootMs,
      captureMs,
    };
    store.setTemplate(template);
    return { template, reused: false };
  } finally {
    try {
      await client.machine.stop(seedMachine.id, { force: true, wait: true });
    } catch {
      // ignore
    }
    try {
      await client.machine.remove(seedMachine.id, { disks: "all" });
    } catch {
      // ignore
    }
  }
}

export async function createBranchFromTemplate(
  client: Client,
  store: StateStore,
  name: string,
  options: {
    autoHibernateSec?: number;
    isolateNetwork?: boolean;
    allowEgress?: boolean;
    rotatePassword?: boolean;
    password?: string;
    on?: NodeName;
  } = {},
): Promise<BranchRecord> {
  if (store.getBranch(name)) {
    throw new Error(`Branch "${name}" already exists`);
  }
  const tpl = store.getTemplate();
  if (!tpl) {
    throw new Error('No warm template found. Run "vxpg init" first.');
  }

  const isolateNetwork = options.isolateNetwork !== false;
  const allowEgress = options.allowEgress === true;
  const networkId = isolateNetwork ? await createIsolatedBranchNetwork(client, name) : (tpl.networkId as NetworkId);

  const point = (await client.point.get(tpl.pointId as PointId)) as OciPoint;
  const t0 = Date.now();
  const bootDisk = await withTransientRetry(() =>
    client.disk.copy(tpl.pointDiskId as DiskId, { name: `vxpg-${name}-boot` }, { wait: true }),
  );
  const fromImg = await withTransientRetry(() => client.image.point(point, { disk: bootDisk.id }));
  const arrival = await client.machine.create(
    {
      name: `vxpg-${name}`,
      from: fromImg,
      ...(options.on ? { on: options.on } : {}),
      devices: [client.machine.device.net({ name: "eth0", network: networkId, egress: allowEgress })],
      labels: {
        "vxpg.branch": name,
        "vxpg.parent": "__template__",
        "vxpg.isolated": isolateNetwork ? "true" : "false",
      },
      tags: ["vxpg", "branch"],
    },
    { wait: true },
  );
  const machine = extractArrived(arrival) as OciMachine;
  const bootMs = Date.now() - t0;

  let activePassword = tpl.password;
  let secretStoreId: string | undefined;
  let secretName: string | undefined;
  const wantRotate = options.rotatePassword === true || (options.rotatePassword !== false && options.password !== undefined);
  const targetPassword = options.password ?? (wantRotate ? generateBranchPassword() : tpl.password);

  if (targetPassword !== tpl.password) {
    const rotated = await rotateBranchPasswordInMachine(
      client,
      machine.id,
      name,
      tpl.password,
      targetPassword,
      tpl.guestServiceEnabled,
    );
    if (rotated) {
      activePassword = targetPassword;
      const saved = await persistBranchSecret(client, name, activePassword);
      secretStoreId = saved.secretStoreId;
      secretName = saved.secretName;
    }
  } else if (tpl.guestServiceEnabled) {
    try {
      await client.machine.configureService(machine.id, GUEST_SERVICE_NAME, {
        password: activePassword,
        hostServiceUrl: HOST_SERVICE_URL,
        branchName: name,
      });
    } catch {
      // non-fatal
    }
  }

  const warmTimeoutMs = Math.max(30_000, Number(process.env.VXPG_WARM_TIMEOUT_SEC || 30) * 1000);
  let lsn: string | undefined;
  try {
    lsn = await waitForPostgresReady(client, machine.id, activePassword, tpl.guestServiceEnabled, warmTimeoutMs);
  } catch {
    // will surface via status
  }

  const now = new Date().toISOString();
  const branch: BranchRecord = {
    name,
    machineId: machine.id,
    networkId,
    isolatedNetwork: isolateNetwork,
    egressAllowed: allowEgress,
    ...(secretStoreId ? { secretStoreId, secretName } : {}),
    workerNode: machine.on,
    parentBranch: null,
    sourcePointId: tpl.pointId,
    cowDepth: 1,
    cpus: tpl.cpus,
    memoryMiB: tpl.memoryMiB,
    autoHibernateSec: options.autoHibernateSec ?? 120,
    createdAt: now,
    lastPhase: "running",
    lastActivityAt: now,
    lastLsn: lsn,
    bootMs,
    password: activePassword,
    guestServiceEnabled: tpl.guestServiceEnabled,
  };
  store.upsertBranch(branch);
  return branch;
}

export async function captureBranchPoint(
  client: Client,
  store: StateStore,
  branchName: string,
  note?: string,
  options: {
    twoPhase?: boolean;
    freeze?: boolean;
    scrubMode?: "auto" | "extension" | "vacuum" | "none";
    freezeTables?: string[];
    timeoutSec?: number;
  } = {},
): Promise<{ point: OciPoint; record: PointRecord; prepareMs?: number; frozenTables?: string[]; freezeMs?: number; scrubMode?: string }> {
  const branch = store.requireBranch(branchName);

  // Two-phase capture (default): settle resident tuple visibility hint bits via vxpg_cow.so
  // (in-memory shared_buffers scrub, 0 heap disk reads) or fallback to VACUUM (FREEZE, ANALYZE)
  // unless explicitly disabled with freeze=false / scrubMode="none", then flush dirty buffers
  // via /vxpg.Guest/PrepareCapture outside virtax's 5s before-capture hook cap.
  const effectiveScrubMode: "auto" | "extension" | "vacuum" | "none" =
    options.scrubMode ?? (options.freeze === false ? "none" : "auto");
  const effectiveFreeze = effectiveScrubMode !== "none" && options.freeze !== false;
  let prepareMs: number | undefined;
  let frozenTables: string[] | undefined;
  let freezeMs: number | undefined;
  let usedScrubMode: string | undefined;
  if (options.twoPhase !== false && branch.guestServiceEnabled && branch.lastPhase === "running") {
    try {
      const prep = await guestPrepareCapture(client, branch.machineId, {
        freeze: effectiveFreeze,
        scrubMode: effectiveScrubMode,
        tables: options.freezeTables,
        timeoutSec: options.timeoutSec,
      });
      if (prep.ok) {
        prepareMs = Math.round(prep.durationMs);
        frozenTables = prep.frozenTables;
        usedScrubMode = prep.scrubMode;
        if (typeof prep.freezeDurationMs === "number") {
          freezeMs = Math.round(prep.freezeDurationMs);
        }
      }
    } catch {
      // Best-effort fallback if older guest service image is registered or VM is hibernated.
    }
  }

  const t0 = Date.now();
  const pointName = `vxpg-${branchName}-${Date.now().toString(36)}`;
  const point = (await withTransientRetry(() =>
    client.machine.capture(
      branch.machineId as MachineId,
      { name: pointName, labels: { "vxpg.branch": branchName } },
      { wait: true },
    ),
  )) as OciPoint;
  const captureMs = Date.now() - t0;

  const bootDiskId = point.disks["boot"] ?? Object.values(point.disks)[0];
  if (!bootDiskId) {
    throw new Error(`Captured point ${point.id} has no boot disk`);
  }

  let lsn: string | undefined;
  if (branch.guestServiceEnabled && branch.lastPhase === "running") {
    try {
      const st = await guestStatus(client, branch.machineId);
      lsn = st.lsn || undefined;
    } catch {
      // optional
    }
  }

  const nextCowDepth = (branch.cowDepth ?? 1) + 1;
  const record: PointRecord = {
    id: point.id,
    name: pointName,
    branchName,
    parentMachineId: branch.machineId,
    bootDiskId,
    createdAt: new Date().toISOString(),
    cowDepth: nextCowDepth,
    ...(prepareMs !== undefined ? { prepareMs } : {}),
    captureMs,
    lsn,
    note,
  };
  store.addPoint(record);
  branch.cowDepth = nextCowDepth;
  if (lsn) {
    branch.lastLsn = lsn;
  }
  store.upsertBranch(branch);
  return { point, record, prepareMs, frozenTables, freezeMs, scrubMode: usedScrubMode };
}

export async function forkBranch(
  client: Client,
  store: StateStore,
  parentName: string,
  childName: string,
  options: {
    autoHibernateSec?: number;
    isolateNetwork?: boolean;
    allowEgress?: boolean;
    rotatePassword?: boolean;
    password?: string;
    freeze?: boolean;
    scrubMode?: "auto" | "extension" | "vacuum" | "none";
    on?: NodeName;
    autoCompact?: boolean;
    compactThreshold?: number;
    allowDeep?: boolean;
    trackDelta?: boolean;
    deltaSlotName?: string;
    database?: string;
  } = {},
): Promise<{ branch: BranchRecord; point: PointRecord; autoCompactedParent?: boolean }> {
  if (store.getBranch(childName)) {
    throw new Error(`Branch "${childName}" already exists`);
  }
  let parent = store.requireBranch(parentName);
  const compactThreshold = options.compactThreshold ?? DEFAULT_COW_COMPACT_DEPTH;
  const projectedDepth = (parent.cowDepth ?? 1) + 1;
  let autoCompactedParent = false;

  // Guard against virtax_host.ko's 64-layer CoW ceiling (MOST_LAYERS = 64).
  if (projectedDepth >= compactThreshold) {
    if (options.autoCompact !== false) {
      await compactBranch(client, store, parentName, { captureSafetyPoint: true });
      parent = store.requireBranch(parentName);
      autoCompactedParent = true;
    } else if (projectedDepth >= VIRTAX_MOST_COW_LAYERS && !options.allowDeep) {
      throw new Error(
        `CoW chain depth ${projectedDepth} reaches virtax_host.ko MOST_LAYERS=${VIRTAX_MOST_COW_LAYERS} on "${parentName}". Run "vxpg compact ${parentName}" or enable autoCompact.`,
      );
    }
  }
  const isolateNetwork = options.isolateNetwork !== false;
  const allowEgress = options.allowEgress === true;
  const opId = `fork-${childName}-${Date.now().toString(36)}`;
  store.beginOp({
    id: opId,
    kind: "fork",
    startedAt: new Date().toISOString(),
    branch: childName,
    source: parentName,
    target: childName,
    step: "capturing-parent",
    createdMachineIds: [],
    createdDiskIds: [],
    createdPointIds: [],
    createdNetworkIds: [],
    createdSecretRefs: [],
  });

  // Optional merge-ready delta baseline: capture parent's current transaction snapshot xmax
  // and wall clock right before Point capture so post-fork target mutations can be separated
  // cleanly from pre-fork / VACUUM-FREEZE rows (FrozenTransactionId = 2) during vxpg merge.
  let forkSnapshotXmax: string | undefined;
  let forkedAt: string | undefined;
  const deltaDb = options.database ?? "postgres";
  const wantDelta = options.trackDelta === true;
  if (wantDelta && parent.lastPhase === "running") {
    try {
      const snapRes = await runBranchSQL(
        client,
        store,
        parentName,
        "SELECT pg_snapshot_xmax(pg_current_snapshot())::text, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')",
        deltaDb,
      );
      if (!snapRes.error && snapRes.rows.length > 0) {
        for (const rawRow of snapRes.rows) {
          if (rawRow.length >= 2 && /^\d+$/.test(String(rawRow[0] ?? "").trim())) {
            forkSnapshotXmax = String(rawRow[0] ?? "").trim();
            forkedAt = String(rawRow[1] ?? "").trim() || undefined;
            break;
          }
          const line = String(rawRow[0] ?? "").trim();
          const m = line.match(/^(\d+)\s*\|\s*(\d{4}-\d{2}-\d{2}T[^\s|]+)$/);
          if (m) {
            forkSnapshotXmax = m[1];
            forkedAt = m[2];
            break;
          }
        }
      }
    } catch {
      // non-fatal: fall back to branch createdAt
    }
  }

  // Capturing invokes vxpg-guest's PrepareCapture (defaulting to vxpg_cow.so auto-scrub) + HOOK_BEFORE_CAPTURE.
  const effectiveScrubMode: "auto" | "extension" | "vacuum" | "none" =
    options.scrubMode ?? (options.freeze === false ? "none" : "auto");
  const effectiveFreeze = effectiveScrubMode !== "none" && options.freeze !== false;
  const { point, record } = await captureBranchPoint(client, store, parentName, `fork -> ${childName}`, {
    freeze: effectiveFreeze,
    scrubMode: effectiveScrubMode,
  });
  store.updateOp(opId, { step: "copying-disk", createdPointIds: [point.id] });

  let childNetworkId = parent.networkId as NetworkId;
  if (isolateNetwork) {
    childNetworkId = await createIsolatedBranchNetwork(client, childName);
    store.updateOp(opId, { createdNetworkIds: [childNetworkId] });
  }

  const t0 = Date.now();
  const bootDisk = await withTransientRetry(() =>
    client.disk.copy(record.bootDiskId as DiskId, { name: `vxpg-${childName}-boot` }, { wait: true }),
  );
  store.updateOp(opId, { step: "creating-machine", createdDiskIds: [bootDisk.id] });
  const fromImg = await withTransientRetry(() => client.image.point(point, { disk: bootDisk.id }));
  const arrival = await client.machine.create(
    {
      name: `vxpg-${childName}`,
      from: fromImg,
      ...(options.on ? { on: options.on } : {}),
      // Explicitly pass egress on FromPoint so forks never silently revert to unrestricted egress.
      devices: [client.machine.device.net({ name: "eth0", network: childNetworkId, egress: allowEgress })],
      labels: {
        "vxpg.branch": childName,
        "vxpg.parent": parentName,
        "vxpg.isolated": isolateNetwork ? "true" : "false",
      },
      tags: ["vxpg", "branch"],
    },
    { wait: true },
  );
  const childMachine = extractArrived(arrival) as OciMachine;
  store.updateOp(opId, { step: "waiting-ready", createdMachineIds: [childMachine.id] });
  const forkMs = Date.now() - t0;

  let activePassword = parent.password;
  let secretStoreId: string | undefined;
  let secretName: string | undefined;
  const wantRotate = options.rotatePassword === true || options.password !== undefined;
  const targetPassword = options.password ?? (wantRotate ? generateBranchPassword() : parent.password);

  if (targetPassword !== parent.password) {
    const rotated = await rotateBranchPasswordInMachine(
      client,
      childMachine.id,
      childName,
      parent.password,
      targetPassword,
      parent.guestServiceEnabled,
    );
    if (rotated) {
      activePassword = targetPassword;
      const saved = await persistBranchSecret(client, childName, activePassword);
      secretStoreId = saved.secretStoreId;
      secretName = saved.secretName;
      if (secretStoreId && secretName) {
        store.updateOp(opId, {
          step: "rotating-secret",
          createdSecretRefs: [{ storeId: secretStoreId, name: secretName }],
        });
      }
    }
  } else if (parent.guestServiceEnabled) {
    try {
      await client.machine.configureService(childMachine.id, GUEST_SERVICE_NAME, {
        password: activePassword,
        hostServiceUrl: HOST_SERVICE_URL,
        branchName: childName,
      });
    } catch {
      // non-fatal
    }
  }

  let lsn: string | undefined;
  try {
    lsn = await waitForPostgresReady(client, childMachine.id, activePassword, parent.guestServiceEnabled, 20_000);
  } catch {
    lsn = record.lsn;
  }

  // Zero-bloat child-local logical delta slot: created strictly inside the child VM (never on
  // parent/main!) so `vxpg merge` extracts exact row-level deltas without pinning parent WAL.
  let createdDeltaSlot: string | undefined;
  if (wantDelta) {
    const slotName = (options.deltaSlotName ?? "vxpg_branch_delta").replace(/[^a-zA-Z0-9_]/g, "_");
    try {
      const slotSql = `SELECT pg_create_logical_replication_slot('${slotName}', 'test_decoding') WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = '${slotName}');`;
      if (typeof client.machine.exec === "function") {
        const sr = await client.machine.exec(
          childMachine.id as MachineId,
          ["psql", "-U", "postgres", "-h", "127.0.0.1", "-d", deltaDb, "-v", "ON_ERROR_STOP=1", "-tAc", slotSql],
          { env: { PGPASSWORD: activePassword }, timeout: 15 },
        );
        if (sr.code === 0) {
          createdDeltaSlot = slotName;
        }
      } else if (parent.guestServiceEnabled) {
        const sr = await guestQuery(client, childMachine.id, slotSql, deltaDb);
        if (!sr.error) {
          createdDeltaSlot = slotName;
        }
      }
    } catch {
      // non-fatal if wal_level != logical on a legacy custom image
    }
  }

  const now = new Date().toISOString();
  const branch: BranchRecord = {
    name: childName,
    machineId: childMachine.id,
    networkId: childNetworkId,
    isolatedNetwork: isolateNetwork,
    egressAllowed: allowEgress,
    ...(secretStoreId ? { secretStoreId, secretName } : {}),
    workerNode: childMachine.on,
    parentBranch: parentName,
    sourcePointId: point.id,
    cowDepth: record.cowDepth ?? (parent.cowDepth ?? 1) + 1,
    cpus: parent.cpus,
    memoryMiB: parent.memoryMiB,
    autoHibernateSec: options.autoHibernateSec ?? parent.autoHibernateSec,
    createdAt: now,
    lastPhase: "running",
    lastActivityAt: now,
    lastLsn: lsn,
    captureMs: record.captureMs,
    forkMs,
    password: activePassword,
    guestServiceEnabled: parent.guestServiceEnabled,
    ...(forkSnapshotXmax ? { forkSnapshotXmax } : {}),
    ...(record.lsn ? { forkLsn: record.lsn } : {}),
    ...(forkedAt ? { forkedAt } : {}),
    ...(createdDeltaSlot ? { deltaSlotName: createdDeltaSlot } : {}),
  };
  store.upsertBranch(branch);
  store.completeOp(opId);
  return { branch, point: record, ...(autoCompactedParent ? { autoCompactedParent: true } : {}) };
}

export async function rollbackBranch(
  client: Client,
  store: StateStore,
  branchName: string,
  targetPointId?: string,
  options: { captureSafetyPoint?: boolean } = {},
): Promise<{
  branch: BranchRecord;
  pointId: string;
  oldMachineId: string;
  safetyPointId?: string;
  rollbackMs: number;
}> {
  const branch = store.requireBranch(branchName);
  const resolvedPointId =
    targetPointId ??
    branch.sourcePointId ??
    store.listPointsForBranch(branchName)[0]?.id;

  if (!resolvedPointId) {
    throw new Error(`No point found to roll back branch "${branchName}"`);
  }

  const point = (await client.point.get(resolvedPointId as PointId)) as OciPoint;
  const bootSrc = point.disks["boot"] ?? Object.values(point.disks)[0];
  if (!bootSrc) {
    throw new Error(`Point ${resolvedPointId} has no boot disk`);
  }

  const opId = `rollback-${branchName}-${Date.now().toString(36)}`;
  store.beginOp({
    id: opId,
    kind: "rollback",
    startedAt: new Date().toISOString(),
    branch: branchName,
    source: resolvedPointId,
    target: branchName,
    step: "capturing-safety-point",
    createdMachineIds: [],
    createdDiskIds: [],
    createdPointIds: [],
  });

  // Capture a pre-rollback safety Point by default so post-Point writes remain recoverable.
  let safetyPointId: string | undefined;
  if (options.captureSafetyPoint !== false) {
    try {
      const m = await client.machine.get(branch.machineId as MachineId);
      if (m.phase === "running" || m.phase === "hibernated" || m.phase === "paused") {
        const { record } = await captureBranchPoint(
          client,
          store,
          branchName,
          `pre-rollback safety point (before restoring ${resolvedPointId})`,
        );
        safetyPointId = record.id;
        store.updateOp(opId, { step: "safety-point-captured", createdPointIds: [record.id] });
      }
    } catch {
      // Best-effort: if old machine is unreachable/gone, proceed with rollback.
    }
  }

  const oldMachineId = branch.machineId;
  const t0 = Date.now();
  const bootDisk = await withTransientRetry(() =>
    client.disk.copy(bootSrc, { name: `vxpg-${branchName}-rb-${Date.now().toString(36)}` }, { wait: true }),
  );
  store.updateOp(opId, { step: "creating-machine", createdDiskIds: [bootDisk.id] });
  const fromImg = await withTransientRetry(() => client.image.point(point, { disk: bootDisk.id }));
  const arrival = await client.machine.create(
    {
      name: `vxpg-${branchName}-rb-${Date.now().toString(36)}`,
      from: fromImg,
      devices: [
        client.machine.device.net({
          name: "eth0",
          network: branch.networkId as NetworkId,
          egress: branch.egressAllowed === true,
        }),
      ],
      labels: { "vxpg.branch": branchName, "vxpg.rollbackFrom": oldMachineId },
      tags: ["vxpg", "branch"],
    },
    { wait: true },
  );
  const replacement = extractArrived(arrival) as OciMachine;
  store.updateOp(opId, { step: "configuring-replacement", createdMachineIds: [replacement.id] });
  const rollbackMs = Date.now() - t0;

  if (branch.guestServiceEnabled) {
    try {
      await client.machine.configureService(replacement.id, GUEST_SERVICE_NAME, {
        password: branch.password,
        hostServiceUrl: HOST_SERVICE_URL,
        branchName,
      });
    } catch {
      // non-fatal
    }
  }

  // Atomically update route and advance pending_ops in ONE SQLite WAL transaction.
  branch.machineId = replacement.id;
  branch.lastPhase = "running";
  branch.lastActivityAt = new Date().toISOString();
  branch.sourcePointId = resolvedPointId;
  store.atomicRollbackSwap({ branch, opId, nextStep: "route-swapped" });

  // Stop & remove old machine best-effort.
  try {
    await client.machine.stop(oldMachineId as MachineId, { force: true, wait: true });
  } catch {
    // ignore if already stopped
  }
  try {
    await client.machine.remove(oldMachineId as MachineId, { disks: "all" });
  } catch {
    // ignore
  }
  store.completeOp(opId);

  return { branch, pointId: resolvedPointId, oldMachineId, safetyPointId, rollbackMs };
}

export async function promoteBranch(
  client: Client,
  store: StateStore,
  sourceName: string,
  targetName = "main",
  options: { captureSafetyPoint?: boolean; archiveName?: string; destroyOld?: boolean } = {},
): Promise<{
  branch: BranchRecord;
  targetName: string;
  sourceName: string;
  safetyPointId?: string;
  archivedOldAs?: string;
  promoteMs: number;
}> {
  if (sourceName === targetName) {
    throw new Error(`Source and target branch cannot both be "${targetName}"`);
  }
  const source = store.requireBranch(sourceName);
  const t0 = Date.now();

  const phase = await syncBranchPhase(client, store, sourceName);
  if (phase !== "running") {
    await wakeBranch(client, store, sourceName);
  }

  // Preflight: ensure source is a writable primary (not in recovery).
  const check = await runBranchSQL(
    client,
    store,
    sourceName,
    "SELECT pg_is_in_recovery()::text, pg_current_wal_lsn()::text",
  );
  if (check.error) {
    throw new Error(`Promote preflight failed on "${sourceName}": ${check.error}`);
  }
  const firstRow = check.rows[0] ?? [];
  const inRec = String(firstRow[0] ?? "").trim().toLowerCase();
  if (inRec === "t" || inRec === "true") {
    throw new Error(`Cannot promote "${sourceName}": PostgreSQL is still in recovery`);
  }
  const promoteLsn = String(firstRow[1] ?? "").trim() || source.lastLsn;

  let safetyPointId: string | undefined;
  let archivedOldAs: string | undefined;
  const oldTarget = store.getBranch(targetName);
  const opId = `promote-${sourceName}-to-${targetName}-${Date.now().toString(36)}`;
  store.beginOp({
    id: opId,
    kind: "promote",
    startedAt: new Date().toISOString(),
    branch: targetName,
    source: sourceName,
    target: targetName,
    step: "preflight-passed",
    createdMachineIds: [],
    createdDiskIds: [],
    createdPointIds: [],
  });

  if (oldTarget) {
    if (options.captureSafetyPoint !== false) {
      let oldPhase: string | undefined;
      try {
        const m = await client.machine.get(oldTarget.machineId as MachineId);
        oldPhase = m.phase;
      } catch (err) {
        store.completeOp(opId);
        throw new Error(
          `Promote aborted: could not inspect existing "${targetName}" (${oldTarget.machineId}) before safety Point capture (pass --no-safety-point to override): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (oldPhase === "running" || oldPhase === "hibernated" || oldPhase === "paused") {
        try {
          const { record } = await captureBranchPoint(
            client,
            store,
            targetName,
            `pre-promote safety point before promoting ${sourceName}`,
          );
          safetyPointId = record.id;
          store.updateOp(opId, { step: "safety-point-captured", createdPointIds: [record.id] });
        } catch (err) {
          store.completeOp(opId);
          throw new Error(
            `Promote aborted: pre-promote safety Point capture failed on "${targetName}" (pass --no-safety-point to override): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    if (options.destroyOld) {
      try {
        await client.machine.stop(oldTarget.machineId as MachineId, { force: true, wait: true });
      } catch {
        // ignore
      }
      try {
        await client.machine.remove(oldTarget.machineId as MachineId, { disks: "all" });
      } catch {
        // ignore
      }
      store.deleteBranch(targetName);
      store.updateOp(opId, { step: "old-target-destroyed" });
    } else {
      archivedOldAs = options.archiveName ?? `${targetName}-prev-${Date.now().toString(36).slice(-4)}`;
    }
  }

  // Atomically swap route, archive old target, re-parent children, and reassign points in ONE SQLite WAL tx.
  const now = new Date().toISOString();
  const promoted: BranchRecord = {
    ...source,
    name: targetName,
    parentBranch: source.parentBranch === targetName ? (archivedOldAs ?? null) : source.parentBranch,
    promotedFrom: sourceName,
    previousMachineId: oldTarget?.machineId,
    lastPhase: "running",
    lastActivityAt: now,
    lastLsn: promoteLsn,
  };
  const archivedOldRecord: BranchRecord | undefined =
    oldTarget && archivedOldAs
      ? {
          ...oldTarget,
          name: archivedOldAs,
          lastActivityAt: now,
        }
      : undefined;

  store.atomicPromoteSwap({
    sourceName,
    targetName,
    promoted,
    archivedOld: archivedOldRecord,
    opId,
    nextStep: "route-swapped",
  });

  if (archivedOldAs) {
    try {
      await hibernateBranch(client, store, archivedOldAs);
    } catch {
      // Best-effort: leave archived record even if hibernate fails (e.g. fake client or already stopped).
    }
  }

  if (promoted.guestServiceEnabled) {
    try {
      await client.machine.configureService(promoted.machineId as MachineId, GUEST_SERVICE_NAME, {
        password: promoted.password,
        hostServiceUrl: HOST_SERVICE_URL,
        branchName: targetName,
      });
    } catch {
      // non-fatal
    }
  }

  try {
    const safeTarget = targetName.replace(/'/g, "''");
    await runBranchSQL(
      client,
      store,
      targetName,
      `INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ('${promoted.machineId}', 'promoted-to-${safeTarget}', pg_current_wal_lsn()::text)`,
    );
  } catch {
    // non-fatal lineage stamp
  }

  store.completeOp(opId);
  const promoteMs = Date.now() - t0;
  return { branch: promoted, targetName, sourceName, safetyPointId, archivedOldAs, promoteMs };
}

export async function hibernateBranch(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<{ branch: BranchRecord; durationMs: number }> {
  const branch = store.requireBranch(branchName);
  const t0 = Date.now();
  // Resolve the branch VM's guest IP before hibernation so we can arm the kernel eBPF
  // TCX keepalive offload + BPF_MAP_TYPE_RINGBUF wake gate on the host worker.
  let guestIp = branch.lastGuestIp;
  let peerMachineIds: string[] = [];
  try {
    const m = await client.machine.get(branch.machineId as MachineId);
    const devIp = m.devices?.find((d): d is Extract<typeof d, { kind: "net" }> => d.kind === "net")?.ip;
    if (devIp) guestIp = devIp;
  } catch {
    // optional
  }
  if (typeof client.network?.members === "function") {
    try {
      const members = await client.network.members(branch.networkId as NetworkId);
      const found = members.find((mem) => mem.machine === branch.machineId)?.ip;
      if (!guestIp && found) guestIp = found;
      peerMachineIds = members.filter((mem) => mem.machine !== branch.machineId).map((mem) => mem.machine);
    } catch {
      // optional
    }
  }
  if (guestIp) {
    branch.lastGuestIp = guestIp;
    if (peerMachineIds.length > 0) {
      await armHostHibernateGate(
        {
          branch: branchName,
          machineId: branch.machineId,
          peerMachineIds,
          serverIp: guestIp,
          serverPort: 5432,
        },
        branch.workerNode,
      ).catch(() => undefined);
    }
  }
  try {
    const arrival = await client.machine.hibernate(branch.machineId as MachineId, { wait: true });
    extractArrived(arrival);
  } catch (err) {
    if (guestIp) {
      await disarmHostHibernateGate(
        { branch: branchName, serverIp: guestIp, serverPort: 5432 },
        branch.workerNode,
      ).catch(() => undefined);
    }
    throw err;
  }
  // Coordinate hot-standby / sync-WAL receiver hibernation so zero standby RAM lingers at idle.
  if (branch.syncWal?.walMachineId) {
    try {
      const stby = await client.machine.get(branch.syncWal.walMachineId as MachineId);
      if (stby.phase === "running") {
        await client.machine.hibernate(branch.syncWal.walMachineId as MachineId, { wait: true });
      }
    } catch {
      // non-fatal if standby is already stopped/hibernated
    }
  }
  const durationMs = Date.now() - t0;
  branch.lastPhase = "hibernated";
  branch.lastHibernateMs = durationMs;
  store.upsertBranch(branch);
  return { branch, durationMs };
}

export async function wakeBranch(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<{ branch: BranchRecord; durationMs: number }> {
  const branch = store.requireBranch(branchName);
  const t0 = Date.now();
  const wakeOne = async (machineId: string): Promise<void> => {
    const m = await client.machine.get(machineId as MachineId);
    if (m.phase === "running") return;
    if (m.phase === "hibernated") {
      const arrival = await client.machine.wake(machineId as MachineId, { wait: true });
      extractArrived(arrival);
    } else if (m.phase === "paused") {
      const arrival = await client.machine.resume(machineId as MachineId, { wait: true });
      extractArrived(arrival);
    } else if (m.phase === "stopped") {
      const arrival = await client.machine.start(machineId as MachineId, { wait: true });
      extractArrived(arrival);
    }
  };

  const m = await client.machine.get(branch.machineId as MachineId);
  const liveIp = m.devices?.find((d): d is Extract<typeof d, { kind: "net" }> => d.kind === "net")?.ip ?? branch.lastGuestIp;
  if (m.phase === "running") {
    // Still ensure standby is awake and any kernel hibernate gate is disarmed.
    if (branch.syncWal?.walMachineId) {
      await wakeOne(branch.syncWal.walMachineId).catch(() => undefined);
    }
    if (liveIp) {
      await disarmHostHibernateGate(
        { branch: branchName, machineId: branch.machineId, serverIp: liveIp, serverPort: 5432 },
        branch.workerNode,
      ).catch(() => undefined);
    }
    branch.lastPhase = "running";
    branch.lastActivityAt = new Date().toISOString();
    store.upsertBranch(branch);
    return { branch, durationMs: 0 };
  }

  const tasks: Array<Promise<void>> = [wakeOne(branch.machineId)];
  if (branch.syncWal?.walMachineId) {
    tasks.push(wakeOne(branch.syncWal.walMachineId).catch(() => undefined));
  }
  await Promise.all(tasks);

  // Disarm the kernel eBPF hibernate gate right after wake completes so client TCP
  // retransmits land directly on the woken microVM's restored ESTABLISHED socket.
  if (liveIp) {
    branch.lastGuestIp = liveIp;
    await disarmHostHibernateGate(
      { branch: branchName, machineId: branch.machineId, serverIp: liveIp, serverPort: 5432 },
      branch.workerNode,
    ).catch(() => undefined);
  }

  const durationMs = Date.now() - t0;
  branch.lastPhase = "running";
  branch.lastWakeMs = durationMs;
  branch.lastActivityAt = new Date().toISOString();
  store.upsertBranch(branch);
  return { branch, durationMs };
}

export async function syncBranchPhase(client: Client, store: StateStore, branchName: string): Promise<BranchPhase> {
  const branch = store.requireBranch(branchName);
  try {
    const m = await client.machine.get(branch.machineId as MachineId);
    branch.lastPhase = m.phase;
    store.upsertBranch(branch);
    return m.phase;
  } catch (err) {
    if (failed(err, "missing")) {
      branch.lastPhase = "unknown";
      store.upsertBranch(branch);
      return "unknown";
    }
    return branch.lastPhase;
  }
}

export async function getBranchStatus(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<{ branch: BranchRecord; phase: BranchPhase; guest?: GuestStatusResponse }> {
  const branch = store.requireBranch(branchName);
  const phase = await syncBranchPhase(client, store, branchName);
  if (phase !== "running") {
    return { branch, phase };
  }
  if (branch.guestServiceEnabled) {
    try {
      const guest = await guestStatus(client, branch.machineId);
      if (guest.lsn) {
        branch.lastLsn = guest.lsn;
        store.upsertBranch(branch);
      }
      return { branch, phase, guest };
    } catch {
      // fall through to exec fallback
    }
  }
  const lsn = await waitForPostgresReady(client, branch.machineId as MachineId, branch.password, false, 5_000);
  return {
    branch,
    phase,
    guest: {
      machineId: branch.machineId,
      branchName: branch.name,
      configured: false,
      pgReady: true,
      lsn,
      activeBackends: 0,
      dbSizeBytes: 0,
      hookHistory: [],
      lineageRows: [],
      via: "exec-fallback",
    },
  };
}

export async function runBranchSQL(
  client: Client,
  store: StateStore,
  branchName: string,
  sql: string,
  database = "postgres",
): Promise<GuestQueryResponse> {
  const branch = store.requireBranch(branchName);
  const phase = await syncBranchPhase(client, store, branchName);
  if (phase !== "running") {
    await wakeBranch(client, store, branchName);
  }
  branch.lastActivityAt = new Date().toISOString();
  store.upsertBranch(branch);

  if (branch.guestServiceEnabled) {
    try {
      return await guestQuery(client, branch.machineId, sql, database);
    } catch {
      // fall through to exec fallback
    }
  }
  const t0 = Date.now();
  const res = await client.machine.exec(
    branch.machineId as MachineId,
    ["psql", "-U", "postgres", "-h", "127.0.0.1", "-d", database, "-c", sql],
    { env: { PGPASSWORD: branch.password }, timeout: 10 },
  );
  const out = new TextDecoder().decode(res.output);
  const err = new TextDecoder().decode(res.errors);
  return {
    columns: ["output"],
    rows: out.trim() ? out.trim().split("\n").map((l) => [l]) : [],
    rowCount: out.trim() ? out.trim().split("\n").length : 0,
    durationMs: Date.now() - t0,
    error: res.code !== 0 ? err || `exit code ${res.code}` : undefined,
  };
}

export async function getBranchMetrics(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<GuestMetricsResponse> {
  const branch = store.requireBranch(branchName);
  const phase = await syncBranchPhase(client, store, branchName);
  if (phase !== "running") {
    await wakeBranch(client, store, branchName);
  }
  return guestMetrics(client, branch.machineId);
}

// ─── Authenticated Host-Only Admin Client (never called from guest 169.254.169.254:80) ───

export const DEFAULT_HOST_ADMIN_URL = "http://127.0.0.1:9465";

export function resolveHostAdminUrl(workerNode?: string): string {
  const mapEnv = process.env.VXPG_WORKER_ADMIN_URLS?.trim();
  if (workerNode && mapEnv) {
    for (const pair of mapEnv.split(",")) {
      const idx = pair.indexOf("=");
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (k === workerNode && v) return v.replace(/\/+$/, "");
    }
  }
  const base = process.env.VXPG_HOST_ADMIN_URL?.trim() || DEFAULT_HOST_ADMIN_URL;
  return base.replace(/\/+$/, "");
}

export function resolveHostAdminToken(): string {
  const envTok = process.env.VXPG_HOST_ADMIN_TOKEN?.trim();
  if (envTok) return envTok;
  const tokFile = process.env.VXPG_HOST_ADMIN_TOKEN_FILE?.trim() || "/run/vxpg-host-admin.token";
  try {
    if (existsSync(tokFile)) {
      const content = readFileSync(tokFile, "utf8").trim();
      if (content) return content;
    }
  } catch {
    // ignore unreadable token file
  }
  return "";
}

async function hostAdminFetchJson<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown; workerNode?: string; timeoutMs?: number } = {},
): Promise<T> {
  const base = resolveHostAdminUrl(options.workerNode);
  const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  const token = resolveHostAdminToken();
  const headers: Record<string, string> = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);
  try {
    const res = await fetch(url, {
      method: options.method ?? "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`host-admin ${options.method ?? "GET"} ${url} failed (${res.status}): ${text.trim()}`);
    }
    return text ? (JSON.parse(text) as T) : ({} as T);
  } finally {
    clearTimeout(timer);
  }
}

export async function queryHostEvents(workerNode?: string): Promise<unknown> {
  return hostAdminFetchJson("/events", { workerNode, timeoutMs: 5000 });
}

export async function queryHostEventsFromBranch(
  _client: Client,
  store: StateStore,
  branchName: string,
): Promise<unknown> {
  const branch = store.requireBranch(branchName);
  return queryHostEvents(branch.workerNode);
}

export async function probeBranchViaHost(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<unknown> {
  const target = store.requireBranch(branchName);
  const phase = await syncBranchPhase(client, store, branchName);
  if (phase !== "running") {
    await wakeBranch(client, store, branchName);
  }
  return hostAdminFetchJson(`/probe?machine=${encodeURIComponent(target.machineId)}`, {
    workerNode: target.workerNode,
    timeoutMs: 8000,
  });
}

export async function queryHostCowTelemetry(workerNode?: string): Promise<unknown> {
  return hostAdminFetchJson("/cow-telemetry", { workerNode, timeoutMs: 5000 });
}

export async function queryHostCowTelemetryFromBranch(
  _client: Client,
  store: StateStore,
  branchName: string,
): Promise<unknown> {
  const branch = store.requireBranch(branchName);
  return queryHostCowTelemetry(branch.workerNode);
}

export async function setHostTapPolicy(
  policy: {
    ifindex?: number;
    ifname?: string;
    machineId?: string;
    guestIp?: string;
    guestIpv6?: string;
    all?: boolean;
    mode: "pg-only" | "observe";
    allowedPort?: number;
    allowOutboundPg?: boolean;
    allowArchiveEgress?: boolean;
    archiveIp?: string;
    archivePort?: number;
  },
  workerNode?: string,
): Promise<unknown> {
  return hostAdminFetchJson("/tap-policy", {
    method: "POST",
    body: policy,
    workerNode,
    timeoutMs: 5000,
  });
}

async function tapProbeFetchJson<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown; workerNode?: string; timeoutMs?: number } = {},
): Promise<T> {
  const directProbe = process.env.VXPG_TAP_PROBE_URL?.trim();
  if (directProbe) {
    const base = directProbe.replace(/\/+$/, "");
    const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
    const headers: Record<string, string> = {};
    const tok = process.env.VXPG_TAP_ADMIN_TOKEN?.trim() || resolveHostAdminToken();
    if (tok) headers["Authorization"] = `Bearer ${tok}`;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 2500);
    try {
      const res = await fetch(url, {
        method: options.method ?? "GET",
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`tap-probe ${options.method ?? "GET"} ${url} failed (${res.status}): ${text.trim()}`);
      }
      return text ? (JSON.parse(text) as T) : ({} as T);
    } finally {
      clearTimeout(timer);
    }
  }
  return hostAdminFetchJson<T>(path, options);
}

export async function armHostHibernateGate(
  params: { branch: string; machineId?: string; peerMachineIds?: string[]; serverIp: string; serverMac?: string; serverPort?: number },
  workerNode?: string,
): Promise<unknown> {
  return tapProbeFetchJson("/hibernate-gate", {
    method: "POST",
    body: {
      action: "arm-server",
      branch: params.branch,
      ...(params.machineId ? { machineId: params.machineId } : {}),
      ...(params.peerMachineIds && params.peerMachineIds.length > 0 ? { peerMachineIds: params.peerMachineIds } : {}),
      serverIp: params.serverIp,
      ...(params.serverMac ? { serverMac: params.serverMac } : {}),
      serverPort: params.serverPort ?? 5432,
    },
    workerNode,
    timeoutMs: 2500,
  });
}

export async function disarmHostHibernateGate(
  params: { branch?: string; machineId?: string; serverIp?: string; serverMac?: string; serverPort?: number },
  workerNode?: string,
): Promise<unknown> {
  return tapProbeFetchJson("/hibernate-gate", {
    method: "POST",
    body: {
      action: "disarm-server",
      ...(params.branch ? { branch: params.branch } : {}),
      ...(params.machineId ? { machineId: params.machineId } : {}),
      ...(params.serverIp ? { serverIp: params.serverIp } : {}),
      ...(params.serverMac ? { serverMac: params.serverMac } : {}),
      serverPort: params.serverPort ?? 5432,
    },
    workerNode,
    timeoutMs: 2500,
  });
}

export interface GpaHoldsAttributionResult {
  ok: boolean;
  error?: string;
  machineId: string;
  region?: string;
  ownLayer?: string;
  ownLayerHoldsRuns?: number;
  ownLayerDirtyPagesTotal?: number;
  ownLayerDirtyMiBTotal?: number;
  bufferBlocksTotalPages?: number;
  bufferBlocksDirtyPages?: number;
  bufferBlocksDirtyMiB?: number;
  bufferDescTotalPages?: number;
  bufferDescDirtyPages?: number;
  bufferDescDirtyMiB?: number;
  relations?: Array<{
    reloid?: number;
    relname: string;
    residentBuffers?: number;
    totalGpaPages: number;
    dirtyPages: number;
    dirtyMiB: number;
  }>;
}

export async function attributeMachineGpaDirtyPages(
  req: {
    machineId: string;
    bufferBlocksRuns: Array<{ fromPage: number; pages: number }>;
    bufferDescRuns: Array<{ fromPage: number; pages: number }>;
    relations?: Array<{
      reloid?: number;
      relname: string;
      residentBuffers?: number;
      gpaPages?: number;
      gpaRuns: Array<{ fromPage: number; pages: number }>;
    }>;
  },
  workerNode?: string,
): Promise<GpaHoldsAttributionResult> {
  return tapProbeFetchJson<GpaHoldsAttributionResult>("/virtax-control/attribute-gpa", {
    method: "POST",
    body: req,
    workerNode,
    timeoutMs: 30_000,
  });
}

export async function getHostHibernateGateStatus(workerNode?: string): Promise<{
  ok?: boolean;
  attachedIfaces?: number;
  armedServers?: Array<{ branch: string; serverIp: string; clientIfindex: number; serverPort: number }>;
  activeConns?: number;
  kernelKeepalivesAnswered?: number;
  rfc7323KeepalivesAnswered?: number;
  wakePacketsSeen?: number;
  wakeEventsTotal?: number;
  wakePacketsCaptured?: number;
  wakeCapturedBytes?: number;
  wakePacketsReplayed?: number;
  wakeEvents?: Array<{
    at: string;
    ktimeNs: number;
    branch?: string;
    clientIp: string;
    serverIp: string;
    clientPort: number;
    serverPort: number;
    payloadLen: number;
    branchHash: number;
    ifindex: number;
    capturedBytes?: number;
  }>;
}> {
  return tapProbeFetchJson("/hibernate-gate", { method: "GET", workerNode, timeoutMs: 2500 });
}

export async function pushHostWhoIsAttribute(
  binding: { ip: string; machineId: string; machineName?: string },
  workerNode?: string,
): Promise<void> {
  try {
    await hostAdminFetchJson("/attribute", {
      method: "POST",
      body: binding,
      workerNode,
      timeoutMs: 3000,
    });
  } catch {
    // non-fatal when host admin listener is unavailable (e.g. fake control plane tests)
  }
}

export async function getMachinePrimaryIp(client: Client, machineId: MachineId): Promise<string | undefined> {
  try {
    const m = await client.machine.get(machineId);
    const netDev = m.devices?.find((d): d is Extract<typeof d, { kind: "net" }> => d.kind === "net");
    return netDev?.ip;
  } catch {
    return undefined;
  }
}

/**
 * Applies a stateful eBPF TCX egress policy to a branch's microVM TAP via the authenticated
 * host-only admin endpoint and persists it on the BranchRecord in SQLite WAL so live
 * machine.move() and failoverBranch() automatically re-apply the policy on target workers.
 */
export async function applyBranchTapPolicy(
  client: Client,
  store: StateStore,
  branchName: string,
  policy: BranchTapPolicy,
): Promise<unknown> {
  const branch = store.requireBranch(branchName);
  const guestIp = await getMachinePrimaryIp(client, branch.machineId as MachineId);
  if (guestIp) {
    await pushHostWhoIsAttribute(
      { ip: guestIp, machineId: branch.machineId, machineName: `vxpg-${branchName}` },
      branch.workerNode,
    );
  }
  const result = await setHostTapPolicy(
    {
      machineId: branch.machineId,
      ...(guestIp ? { guestIp } : {}),
      mode: policy.mode,
      allowedPort: policy.allowedPort ?? 5432,
      allowOutboundPg: policy.allowOutboundPg === true,
    },
    branch.workerNode,
  );
  branch.tapPolicy = {
    mode: policy.mode,
    allowedPort: policy.allowedPort ?? 5432,
    ...(policy.allowOutboundPg ? { allowOutboundPg: true } : {}),
  };
  store.upsertBranch(branch);
  return result;
}

export interface CompactBranchResult {
  branch: BranchRecord;
  previousMachineId: string;
  previousCowDepth: number;
  newCowDepth: number;
  compactedMs: number;
  compactionMethod: "pg_basebackup-vm2vm";
  transferredBytes?: number;
  safetyPointId?: string;
  freshPointId?: string;
  databasesCopied: string[];
}

/**
 * Rebases a deep CoW branch onto a fresh depth-1 base disk & microVM so its memory/disk
 * CoW chain resets from near virtax_host.ko's MOST_LAYERS=64 ceiling back to depth 1.
 * Streams binary PostgreSQL data directly VM-to-VM via `pg_basebackup -Fp -Xs --checkpoint=fast`
 * over an ephemeral isolated virtax Network (`addNet` -> stream -> `removeDevice` -> cleanup),
 * pushing zero database bytes through Node.js while preserving 100% of roles, grants,
 * extensions, sequences, and user databases.
 */
export async function compactBranch(
  client: Client,
  store: StateStore,
  branchName: string,
  options: {
    captureSafetyPoint?: boolean;
    scrubMode?: "auto" | "extension" | "vacuum" | "none";
    on?: NodeName;
  } = {},
): Promise<CompactBranchResult> {
  const t0 = Date.now();
  const branch = store.requireBranch(branchName);
  const tpl = store.getTemplate();
  const previousMachineId = branch.machineId;
  const previousNetworkId = branch.networkId;
  const previousCowDepth = branch.cowDepth ?? 1;

  const phase = await syncBranchPhase(client, store, branchName);
  if (phase !== "running") {
    await wakeBranch(client, store, branchName);
  }

  const opId = `compact-${branchName}-${Date.now().toString(36)}`;
  store.beginOp({
    id: opId,
    kind: "compact",
    startedAt: new Date().toISOString(),
    branch: branchName,
    source: branchName,
    target: branchName,
    step: "capturing-safety-point",
    createdMachineIds: [],
    createdDiskIds: [],
    createdPointIds: [],
    createdNetworkIds: [],
  });

  let safetyPointId: string | undefined;
  const createdPointIds: string[] = [];
  if (options.captureSafetyPoint !== false) {
    try {
      const { record } = await captureBranchPoint(client, store, branchName, `pre-compact safety (depth ${previousCowDepth})`, {
        twoPhase: false,
      });
      safetyPointId = record.id;
      createdPointIds.push(record.id);
      store.updateOp(opId, { step: "safety-point-captured", createdPointIds });
    } catch {
      // Best-effort safety point (if branch is already at layer 64, capture itself may be refused)
    }
  }

  // Create a fresh depth-1 root disk from the clean template base disk (or OCI image) so the
  // compacted VM has zero ancestry in virtax_host.ko's CoW chain.
  const freshDiskName = `vxpg-${branchName}-cmp-${Date.now().toString(36)}`;
  const imageRef = tpl?.image ?? DEFAULT_PG_IMAGE;
  let baseDiskRef: DiskId;
  if (tpl?.baseDiskId) {
    baseDiskRef = tpl.baseDiskId as DiskId;
  } else {
    const baseImg = await withTransientRetry(() => client.image.oci(imageRef, { name: "vxpg-pg17-base" }));
    baseDiskRef = baseImg.disk;
  }
  const copied = await withTransientRetry(() =>
    client.disk.copy(baseDiskRef, { name: freshDiskName }, { wait: true }),
  );
  const freshDiskId = copied.id;
  store.updateOp(opId, { step: "creating-fresh-vm", createdDiskIds: [freshDiskId] });

  // Stream binary VM-to-VM pg_basebackup directly across the branch's own isolated single-NIC
  // virtax eBPF network (avoiding dual-NIC per-network IP/routing collisions). Once the fresh
  // depth-1 VM is promoted and healthy, the old deep VM is removed so only the fresh VM remains.
  const freshNetworkId = branch.networkId as NetworkId;
  let sourceCompactIp = await getMachinePrimaryIp(client, previousMachineId as MachineId);
  if (!sourceCompactIp && typeof client.network?.members === "function") {
    try {
      const members = await client.network.members(freshNetworkId);
      sourceCompactIp = members.find((m) => m.machine === previousMachineId)?.ip;
    } catch {
      // ignore
    }
  }
  if (!sourceCompactIp || typeof client.machine.exec !== "function") {
    throw new Error(
      `compactBranch("${branchName}") requires live VM-to-VM pg_basebackup (could not resolve primary IP on network ${freshNetworkId})`,
    );
  }

  // Permit PostgreSQL replication from the isolated branch network using bounded markers in hba_file.
  await client.machine.exec(
    previousMachineId as MachineId,
    [
      "sh",
      "-c",
      `set -e
HBA="$(psql -U postgres -h 127.0.0.1 -d postgres -tAc "SHOW hba_file;")"
grep -q "BEGIN vxpg-compact-repl" "$HBA" 2>/dev/null || printf '\\n# BEGIN vxpg-compact-repl\\nhost replication postgres 0.0.0.0/0 scram-sha-256\\nhost replication postgres ::/0 scram-sha-256\\n# END vxpg-compact-repl\\n' >> "$HBA"
psql -U postgres -h 127.0.0.1 -d postgres -c "SELECT pg_reload_conf();" >/dev/null`,
    ],
    { env: { PGPASSWORD: branch.password }, timeout: 15 },
  );

  const fromImg = await withTransientRetry(() => client.image.oci(freshDiskId));

  const devices = [
    client.machine.device.net({
      name: "eth0",
      network: freshNetworkId,
      ...(branch.egressAllowed ? {} : { egress: false }),
    }),
  ];

  // Stream VM-to-VM binary pg_basebackup directly over the branch's isolated virtax network
  // before execing postgres — zero bytes touch Node.js, and real postgresql.conf +
  // postgresql.auto.conf GUCs (shared_buffers, work_mem, max_connections, etc.) are preserved
  // verbatim instead of overwritten via CLI flags.
  const basebackupBootstrapScript = `set -eu
export PATH="/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
export PGPASSWORD="$VXPG_SRC_PASSWORD"
export PGCONNECT_TIMEOUT=10
PGDATA="\${PGDATA:-/var/lib/postgresql/data/pgdata}"
mkdir -p /var/run/postgresql "$PGDATA"
rm -rf "$PGDATA"/* "$PGDATA"/.[!.]* "$PGDATA"/..?* 2>/dev/null || true
chown -R postgres:postgres /var/run/postgresql "$PGDATA"
chmod 2775 /var/run/postgresql
chmod 700 "$PGDATA"
echo "[vxpg-compact] waiting for source PG at $VXPG_SRC_IP:5432"
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if pg_isready -h "$VXPG_SRC_IP" -p 5432 -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.25
done
echo "[vxpg-compact] streaming pg_basebackup from $VXPG_SRC_IP:5432 into $PGDATA"
if command -v su-exec >/dev/null 2>&1; then
  su-exec postgres /usr/local/bin/pg_basebackup -w -h "$VXPG_SRC_IP" -p 5432 -U postgres -D "$PGDATA" -Fp -Xs --checkpoint=fast --no-slot
elif command -v gosu >/dev/null 2>&1; then
  gosu postgres /usr/local/bin/pg_basebackup -w -h "$VXPG_SRC_IP" -p 5432 -U postgres -D "$PGDATA" -Fp -Xs --checkpoint=fast --no-slot
else
  su -m -s /bin/sh postgres -c '/usr/local/bin/pg_basebackup -w -h "$VXPG_SRC_IP" -p 5432 -U postgres -D "$PGDATA" -Fp -Xs --checkpoint=fast --no-slot'
fi
echo "[vxpg-compact] pg_basebackup completed cleanly"
rm -f "$PGDATA/standby.signal" "$PGDATA/recovery.signal" "$PGDATA/postmaster.pid"
sed -i '/# BEGIN vxpg-compact-repl/,/# END vxpg-compact-repl/d' "$PGDATA/pg_hba.conf" 2>/dev/null || true
# Preserve user postgresql.conf / postgresql.auto.conf GUCs (shared_buffers, max_connections, work_mem, etc.).
# Only ensure shared_preload_libraries includes vxpg_cow if present and not already configured.
PRELOAD_OPT=""
if [ -f /usr/local/lib/postgresql/vxpg_cow.so ] && ! grep -Eq "^[[:space:]]*shared_preload_libraries[[:space:]]*=.*vxpg_cow" "$PGDATA/postgresql.conf" "$PGDATA/postgresql.auto.conf" 2>/dev/null; then
  PRELOAD_OPT="-c shared_preload_libraries=vxpg_cow"
fi
chown -R postgres:postgres "$PGDATA"
chmod 700 "$PGDATA"
echo "[vxpg-compact] starting PostgreSQL 17 on compacted PGDATA (preserving user GUCs)"
if command -v su-exec >/dev/null 2>&1; then
  exec su-exec postgres /usr/local/bin/postgres -D "$PGDATA" -c listen_addresses=* $PRELOAD_OPT
elif command -v gosu >/dev/null 2>&1; then
  exec gosu postgres /usr/local/bin/postgres -D "$PGDATA" -c listen_addresses=* $PRELOAD_OPT
else
  exec docker-entrypoint.sh postgres -c listen_addresses=* $PRELOAD_OPT
fi`;

  let databasesCopied: string[] = ["postgres"];
  let transferredBytes: number | undefined;
  const compactionMethod: "pg_basebackup-vm2vm" = "pg_basebackup-vm2vm";

  try {
    const dbListRes = await client.machine.exec(
      previousMachineId as MachineId,
      [
        "psql",
        "-U",
        "postgres",
        "-h",
        "127.0.0.1",
        "-tAc",
        "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY CASE WHEN datname='postgres' THEN 0 ELSE 1 END, datname;",
      ],
      { env: { PGPASSWORD: branch.password }, timeout: 15 },
    );
    const rawDbs = new TextDecoder().decode(dbListRes.output).trim();
    if (rawDbs) {
      databasesCopied = rawDbs
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  } catch {
    // keep default ["postgres"]
  }

  let freshMachine: OciMachine;
  try {
    const arrival = await client.machine.create(
      {
        name: `vxpg-${branchName}-cmp-${Date.now().toString(36).slice(-4)}`,
        from: fromImg,
        cpus: branch.cpus,
        memory: MiB(branch.memoryMiB),
        ...(options.on ? { on: options.on } : branch.workerNode ? { on: branch.workerNode as NodeName } : {}),
        devices,
        command: ["/bin/sh", "-c", basebackupBootstrapScript],
        args: [],
        env: {
          POSTGRES_PASSWORD: branch.password,
          POSTGRES_USER: "postgres",
          POSTGRES_DB: "postgres",
          PGDATA: "/var/lib/postgresql/data/pgdata",
          VXPG_SRC_IP: sourceCompactIp,
          VXPG_SRC_PASSWORD: branch.password,
        },
        services: branch.guestServiceEnabled
          ? [
              {
                service: GUEST_SERVICE_NAME,
                config: {
                  password: branch.password,
                  hostServiceUrl: HOST_SERVICE_URL,
                  branchName,
                },
              },
            ]
          : [],
        labels: { "vxpg.branch": branchName, "vxpg.compacted": "true" },
        tags: ["vxpg", "branch", "compacted"],
      },
      { wait: true },
    );
    freshMachine = extractArrived(arrival) as OciMachine;
    store.updateOp(opId, {
      step: "streaming-pg-basebackup",
      createdMachineIds: [freshMachine.id],
    });

    const compactReadyTimeoutMs = Math.max(90_000, Number(process.env.VXPG_READY_TIMEOUT_SEC || 90) * 1000);
    await waitForPostgresReady(client, freshMachine.id, branch.password, branch.guestServiceEnabled, compactReadyTimeoutMs);

    try {
      const sizeRes = await client.machine.exec(
        freshMachine.id as MachineId,
        ["sh", "-c", "du -sb /var/lib/postgresql/data/pgdata | awk '{print $1}'"],
        { timeout: 10 },
      );
      const parsedBytes = Number(new TextDecoder().decode(sizeRes.output).trim());
      if (Number.isFinite(parsedBytes) && parsedBytes > 0) transferredBytes = parsedBytes;
    } catch {
      // optional
    }
  } catch (err) {
    throw err;
  }

  // Run PrepareCapture (vxpg_cow.so scrub + CHECKPOINT) on the fresh depth-1 VM and capture
  // a fresh depth-1 warm Point.
  if (branch.guestServiceEnabled) {
    try {
      await guestPrepareCapture(client, freshMachine.id, {
        freeze: true,
        scrubMode: options.scrubMode ?? "auto",
        timeoutSec: 60,
      });
    } catch {
      // non-fatal
    }
  }

  let freshPointId: string | undefined;
  let freshLsn: string | undefined;
  try {
    const ptName = `vxpg-${branchName}-compact-${Date.now().toString(36)}`;
    const freshPt = (await withTransientRetry(() =>
      client.machine.capture(freshMachine.id as MachineId, { name: ptName, labels: { "vxpg.branch": branchName } }, { wait: true }),
    )) as OciPoint;
    const ptBootDisk = freshPt.disks["boot"] ?? Object.values(freshPt.disks)[0];
    if (ptBootDisk) {
      freshPointId = freshPt.id;
      createdPointIds.push(freshPt.id);
      store.addPoint({
        id: freshPt.id,
        name: ptName,
        branchName,
        parentMachineId: freshMachine.id,
        bootDiskId: ptBootDisk,
        createdAt: new Date().toISOString(),
        cowDepth: 1,
        note: `compacted (${compactionMethod}) from depth ${previousCowDepth} -> 1`,
      });
      store.updateOp(opId, { createdPointIds });
    }
  } catch {
    // optional
  }

  // Re-apply branch eBPF tap policy on the fresh compacted VM before route cutover.
  if (branch.tapPolicy?.mode === "pg-only") {
    const freshIp = await getMachinePrimaryIp(client, freshMachine.id);
    if (freshIp) {
      await pushHostWhoIsAttribute(
        { ip: freshIp, machineId: freshMachine.id, machineName: `vxpg-${branchName}` },
        freshMachine.on ?? branch.workerNode,
      );
    }
    await setHostTapPolicy(
      {
        machineId: freshMachine.id,
        ...(freshIp ? { guestIp: freshIp } : {}),
        mode: branch.tapPolicy.mode,
        allowedPort: branch.tapPolicy.allowedPort ?? 5432,
        allowOutboundPg: branch.tapPolicy.allowOutboundPg === true,
      },
      freshMachine.on ?? branch.workerNode,
    ).catch(() => undefined);
  }

  const now = new Date().toISOString();
  branch.machineId = freshMachine.id;
  branch.networkId = freshNetworkId;
  branch.workerNode = freshMachine.on ?? branch.workerNode;
  branch.sourcePointId = freshPointId ?? branch.sourcePointId;
  branch.cowDepth = 1;
  branch.lastCompactedAt = now;
  branch.lastPhase = "running";
  branch.lastActivityAt = now;
  branch.previousMachineId = previousMachineId;
  if (freshLsn) branch.lastLsn = freshLsn;

  store.atomicRollbackSwap({
    branch,
    opId,
    nextStep: "route-swapped",
  });

  // Tear down the old deep VM so virtax_host.ko releases its deep memory/disk backing chain.
  try {
    await client.machine.stop(previousMachineId as MachineId, { force: true, wait: true }).catch(() => undefined);
    await client.machine.remove(previousMachineId as MachineId, { disks: "all" });
  } catch {
    // non-fatal
  }
  if (branch.isolatedNetwork && previousNetworkId && previousNetworkId !== freshNetworkId && client.network?.remove) {
    try {
      await client.network.remove(previousNetworkId as NetworkId);
    } catch {
      // non-fatal if still referenced by safety point
    }
  }

  store.completeOp(opId);
  return {
    branch,
    previousMachineId,
    previousCowDepth,
    newCowDepth: 1,
    compactedMs: Date.now() - t0,
    compactionMethod,
    ...(transferredBytes !== undefined ? { transferredBytes } : {}),
    ...(safetyPointId ? { safetyPointId } : {}),
    ...(freshPointId ? { freshPointId } : {}),
    databasesCopied,
  };
}

export interface MoveBranchResult {
  branch: BranchRecord;
  fromWorker: string;
  toWorker: string;
  durationMs: number;
  rounds: number;
  heldStillMs?: number;
  policyPersisted?: boolean;
}

/**
 * Live-migrates a running PostgreSQL branch VM to another virtax worker via `machine.move()`
 * while streaming live dirty-memory round telemetry from `machine.moving()`.
 * Persists any active eBPF `tap_policy` onto the target worker BEFORE cutover so migrated
 * branches never enter an unprotected egress window.
 */
export async function moveBranch(
  client: Client,
  store: StateStore,
  branchName: string,
  options: { to?: NodeName; heldStillAtMostMs?: number } = {},
): Promise<MoveBranchResult> {
  const branch = store.requireBranch(branchName);
  const current = await client.machine.get(branch.machineId as MachineId);
  if (current.phase !== "running" && current.phase !== "paused") {
    throw new Error(`Cannot live-migrate "${branchName}": machine is ${current.phase} (must be running or paused)`);
  }
  const fromWorker = current.on;

  let targetWorker = options.to;
  if (!targetWorker) {
    const workers = await client.node.list({ kind: "worker" });
    const candidate = workers.find(
      (n) => n.name !== fromWorker && n.health !== "dead" && n.membership !== "draining" && n.membership !== "drained",
    );
    if (!candidate) {
      throw new Error(
        `No alternate healthy worker available to live-migrate "${branchName}" away from "${fromWorker}" (found ${workers.length} worker(s))`,
      );
    }
    targetWorker = candidate.name;
  }
  if (targetWorker === fromWorker) {
    throw new Error(`Branch "${branchName}" is already running on worker "${fromWorker}"`);
  }

  // Pre-register eBPF tap_policy on the target worker BEFORE migration cutover!
  const guestIp = current.devices?.find((d): d is Extract<typeof d, { kind: "net" }> => d.kind === "net")?.ip;
  let policyPersisted = false;
  if (branch.tapPolicy?.mode === "pg-only") {
    if (guestIp) {
      await pushHostWhoIsAttribute(
        { ip: guestIp, machineId: branch.machineId, machineName: `vxpg-${branchName}` },
        targetWorker,
      );
    }
    try {
      await setHostTapPolicy(
        {
          machineId: branch.machineId,
          ...(guestIp ? { guestIp } : {}),
          mode: branch.tapPolicy.mode,
          allowedPort: branch.tapPolicy.allowedPort ?? 5432,
          allowOutboundPg: branch.tapPolicy.allowOutboundPg === true,
        },
        targetWorker,
      );
      policyPersisted = true;
    } catch {
      // non-fatal when target worker admin listener isn't reachable
    }
  }

  const opId = `move-${branchName}-${Date.now().toString(36)}`;
  store.beginOp({
    id: opId,
    kind: "move",
    startedAt: new Date().toISOString(),
    branch: branchName,
    source: fromWorker,
    target: targetWorker,
    step: "moving",
    createdMachineIds: [],
    createdDiskIds: [],
    createdPointIds: [],
  });

  let rounds = 0;
  let heldStillMs: number | undefined;
  const progressAbort = new AbortController();
  const t0 = Date.now();

  try {
    const movePromise = client.machine.move(
      branch.machineId as MachineId,
      {
        to: targetWorker,
        ...(options.heldStillAtMostMs ? { heldStillAtMost: options.heldStillAtMostMs } : {}),
        wait: true,
      },
    );

    // Best-effort live progress stream from the leaving worker while migration runs.
    const progressPromise = (async () => {
      if (typeof client.machine.moving !== "function") return;
      await new Promise((r) => setTimeout(r, 80));
      try {
        for await (const p of client.machine.moving(branch.machineId as MachineId, { signal: progressAbort.signal })) {
          if (typeof p.round === "number") rounds = Math.max(rounds, p.round + 1);
          if (typeof p.heldStill === "number") heldStillMs = p.heldStill;
          if (p.step === "done" || p.step === "failed") break;
        }
      } catch {
        // non-fatal if move finished before stream attached or fake client lacks moving()
      }
    })();

    const arrival = await movePromise;
    progressAbort.abort();
    await progressPromise.catch(() => undefined);

    const moved = extractArrived(arrival);
    const durationMs = Date.now() - t0;

    // Immediately re-sync policy onto the newly attached TAP on the destination worker.
    if (branch.tapPolicy?.mode === "pg-only") {
      const movedIp = moved.devices?.find((d): d is Extract<typeof d, { kind: "net" }> => d.kind === "net")?.ip ?? guestIp;
      if (movedIp) {
        await pushHostWhoIsAttribute(
          { ip: movedIp, machineId: moved.id, machineName: `vxpg-${branchName}` },
          moved.on,
        );
      }
      try {
        await setHostTapPolicy(
          {
            machineId: moved.id,
            ...(movedIp ? { guestIp: movedIp } : {}),
            mode: branch.tapPolicy.mode,
            allowedPort: branch.tapPolicy.allowedPort ?? 5432,
            allowOutboundPg: branch.tapPolicy.allowOutboundPg === true,
          },
          moved.on,
        );
        policyPersisted = true;
      } catch {
        // non-fatal
      }
      // Clear stale pending policy on the source worker so future VMs reusing the IP
      // on another isolated network never inherit the migrated branch's firewall rule.
      await setHostTapPolicy({ machineId: moved.id, mode: "observe" }, fromWorker).catch(() => undefined);
    }

    branch.workerNode = moved.on;
    branch.lastPhase = moved.phase;
    branch.lastActivityAt = new Date().toISOString();
    store.upsertBranch(branch);
    store.completeOp(opId);

    return {
      branch,
      fromWorker,
      toWorker: moved.on,
      durationMs,
      rounds,
      heldStillMs,
      ...(branch.tapPolicy?.mode === "pg-only" ? { policyPersisted } : {}),
    };
  } catch (err) {
    progressAbort.abort();
    store.completeOp(opId);
    throw err;
  }
}

export interface EnableSyncWalResult {
  branch: BranchRecord;
  syncWal: BranchSyncWal;
  baselinePointId: string;
  setupMs: number;
}

export interface AutoRearmResult {
  rearmed: boolean;
  rearmStandbyWorker?: string;
  rearmMachineId?: string;
  rearmBaselinePointId?: string;
  rearmMs?: number;
  rearmDeferredReason?: string;
}

/**
 * Arms true **RPO = 0** synchronous replication for a branch onto a surviving standby worker:
 *   - `mode: "hot-standby"` (default): boots a warm PG17 `hot_standby = on` microVM from a fresh
 *     `vxpg_cow`-scrubbed Point on `standbyWorker`, streaming synchronous WAL directly over the
 *     branch's isolated virtax eBPF network (`synchronous_commit = on`,
 *     `synchronous_standby_names = 'vxpg_wal_sync'`). On hard primary death, `failoverBranch()`
 *     runs `SELECT pg_promote(true, 30)` in-place with zero disk copy / VM boot (`< 2 s` cutover,
 *     0 lost commits).
 *   - `mode: "wal-disk"`: lightweight `pg_receivewal --synchronous` microVM writing WAL onto a
 *     standalone shared-pool virtax Disk, replayed via cold PITR on failover.
 */
export async function enableSyncWal(
  client: Client,
  store: StateStore,
  branchName: string,
  options: {
    mode?: "hot-standby" | "wal-disk";
    standbyWorker?: NodeName;
    walDiskGiB?: number;
    slotName?: string;
  } = {},
): Promise<EnableSyncWalResult> {
  const t0 = Date.now();
  const branch = store.requireBranch(branchName);
  const tpl = store.getTemplate();
  const mode = options.mode ?? "hot-standby";
  const slotName = options.slotName ?? "vxpg_wal_sync";

  const current = await client.machine.get(branch.machineId as MachineId);
  const primaryWorker = current.on;

  let standbyWorker = options.standbyWorker;
  if (!standbyWorker) {
    const workers = await client.node.list({ kind: "worker" });
    const other = workers.find(
      (n) => n.name !== primaryWorker && n.health !== "dead" && n.membership !== "draining" && n.membership !== "drained",
    );
    if (!other) {
      throw new Error(
        `enableSyncWal requires >= 2 healthy workers (primary is on "${primaryWorker}", found ${workers.length} worker(s))`,
      );
    }
    standbyWorker = other.name;
  }

  // Clean up any previous syncWal receiver/standby on this branch before re-arming.
  if (branch.syncWal) {
    await disableSyncWal(client, store, branchName).catch(() => undefined);
  }

  // 1. Attach the standby directly to the branch's own isolated virtax eBPF network
  //    (single NIC on both VMs -> zero multi-NIC routing collisions across workers).
  const replNetId = branch.networkId as NetworkId;
  let primaryReplIp = current.devices?.find((d): d is Extract<typeof d, { kind: "net" }> => d.kind === "net")?.ip;
  if (!primaryReplIp && typeof client.network?.members === "function") {
    const members = await client.network.members(replNetId);
    primaryReplIp = members.find((m) => m.machine === branch.machineId)?.ip;
  }
  if (!primaryReplIp) {
    throw new Error(`Could not resolve primary IP on branch network ${replNetId}`);
  }

  // 2. Configure bounded pg_hba replication rule + create physical replication slot BEFORE capturing
  //    the baseline Point so every WAL segment from the checkpoint onward is retained.
  const safeSlot = slotName.replace(/[^a-zA-Z0-9_]/g, "_");
  await client.machine.exec(
    branch.machineId as MachineId,
    [
      "sh",
      "-c",
      `set -e
HBA="$(psql -U postgres -h 127.0.0.1 -d postgres -tAc "SHOW hba_file;")"
grep -q "BEGIN vxpg-sync-wal-repl" "$HBA" 2>/dev/null || printf '\\n# BEGIN vxpg-sync-wal-repl\\nhost replication postgres 0.0.0.0/0 scram-sha-256\\nhost replication postgres ::/0 scram-sha-256\\n# END vxpg-sync-wal-repl\\n' >> "$HBA"
psql -U postgres -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET synchronous_standby_names = '';" -c "ALTER SYSTEM SET synchronous_commit = 'on';" -c "SELECT pg_reload_conf();"
psql -U postgres -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 -tAc "SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name='${safeSlot}') THEN pg_drop_replication_slot('${safeSlot}')::text ELSE 'none' END;"
psql -U postgres -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 -tAc "SELECT slot_name FROM pg_create_physical_replication_slot('${safeSlot}', true);"
sync`,
    ],
    { env: { PGPASSWORD: branch.password }, timeout: 20 },
  );

  // 3. Capture a fresh warm recovery Point right after slot creation.
  const { record: baselinePt } = await captureBranchPoint(
    client,
    store,
    branchName,
    `sync-wal baseline (${mode}:${safeSlot})`,
    { twoPhase: true },
  );

  let walDiskId: string | undefined;
  let walMachine: OciMachine;

  if (mode === "hot-standby") {
    // 4a. Boot a warm PG17 hot_standby microVM from the baseline Point's boot disk on standbyWorker.
    const standbyBootDisk = await withTransientRetry(() =>
      client.disk.copy(
        baselinePt.bootDiskId as DiskId,
        { name: `vxpg-stby-${branchName.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 16)}-${Date.now().toString(36).slice(-4)}` },
        { wait: true },
      ),
    );
    const standbyFromImg = await withTransientRetry(() => client.image.oci(standbyBootDisk.id));

    const hotStandbyBootstrapScript = `set -eu
export PATH="/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
PGDATA="\${PGDATA:-/var/lib/postgresql/data/pgdata}"
for cf in "$PGDATA/postgresql.conf" "$PGDATA/pg_hba.conf" "$PGDATA/postgresql.auto.conf"; do
  if [ -f "$cf" ]; then
    tr -d '\\000' < "$cf" > "\${cf}.clean" && mv "\${cf}.clean" "$cf"
  fi
done
rm -f "$PGDATA/postmaster.pid" "$PGDATA/recovery.signal"
sed -i '/synchronous_standby_names/d;/primary_conninfo/d;/primary_slot_name/d;/hot_standby/d;/restore_command/d;/recovery_target/d;/wal_retrieve_retry_interval/d;/wal_receiver_status_interval/d;/wal_receiver_timeout/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
printf "synchronous_standby_names = ''\\nhot_standby = on\\nrecovery_target_timeline = 'latest'\\nwal_retrieve_retry_interval = '50ms'\\nwal_receiver_status_interval = '100ms'\\nwal_receiver_timeout = '30s'\\nprimary_conninfo = 'host=%s port=5432 user=postgres password=%s application_name=%s connect_timeout=2 tcp_user_timeout=2000 keepalives=1 keepalives_idle=1 keepalives_interval=1 keepalives_count=3'\\nprimary_slot_name = '%s'\\n" "$VXPG_PRIMARY_IP" "$VXPG_PG_PASSWORD" "$VXPG_SLOT" "$VXPG_SLOT" >> "$PGDATA/postgresql.auto.conf"
touch "$PGDATA/standby.signal"
mkdir -p /var/run/postgresql
chown -R postgres:postgres /var/run/postgresql "$PGDATA"
chmod 2775 /var/run/postgresql
chmod 700 "$PGDATA"
for i in $(seq 1 20); do
  if pg_isready -h "$VXPG_PRIMARY_IP" -p 5432 -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.1
done
PRELOAD_OPT=""
if [ -f /usr/local/lib/postgresql/vxpg_cow.so ] && ! grep -Eq "^[[:space:]]*shared_preload_libraries[[:space:]]*=.*vxpg_cow" "$PGDATA/postgresql.conf" "$PGDATA/postgresql.auto.conf" 2>/dev/null; then
  PRELOAD_OPT="-c shared_preload_libraries=vxpg_cow"
fi
if command -v gosu >/dev/null 2>&1; then
  exec gosu postgres /usr/local/bin/postgres -D "$PGDATA" -c listen_addresses=* -c hot_standby=on $PRELOAD_OPT
elif command -v su-exec >/dev/null 2>&1; then
  exec su-exec postgres /usr/local/bin/postgres -D "$PGDATA" -c listen_addresses=* -c hot_standby=on $PRELOAD_OPT
else
  exec docker-entrypoint.sh postgres -c listen_addresses=* -c hot_standby=on $PRELOAD_OPT
fi`;

    const standbyArrival = await client.machine.create(
      {
        name: `vxpg-stby-${branchName.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 14)}-${Date.now().toString(36).slice(-4)}`,
        from: standbyFromImg,
        on: standbyWorker,
        cpus: branch.cpus,
        memory: MiB(branch.memoryMiB),
        command: ["/bin/sh", "-c", hotStandbyBootstrapScript],
        args: [],
        devices: [
          client.machine.device.net({
            name: "eth0",
            network: replNetId,
            egress: branch.egressAllowed === true,
          }),
        ],
        env: {
          POSTGRES_PASSWORD: branch.password,
          POSTGRES_USER: "postgres",
          POSTGRES_DB: "postgres",
          PGDATA: "/var/lib/postgresql/data/pgdata",
          VXPG_PRIMARY_IP: primaryReplIp,
          VXPG_PG_PASSWORD: branch.password,
          VXPG_SLOT: safeSlot,
        },
        services: branch.guestServiceEnabled
          ? [
              {
                service: GUEST_SERVICE_NAME,
                config: {
                  password: branch.password,
                  hostServiceUrl: HOST_SERVICE_URL,
                  branchName,
                },
              },
            ]
          : [],
        labels: { "vxpg.branch": branchName, "vxpg.role": "sync-standby" },
        tags: ["vxpg", "hot-standby"],
      },
      { wait: true },
    );
    walMachine = extractArrived(standbyArrival) as OciMachine;
  } else {
    // 4b. Standalone virtax Disk + lightweight pg_receivewal --synchronous receiver microVM.
    const walDisk = await withTransientRetry(() =>
      client.disk.create(
        {
          size: GiB(options.walDiskGiB ?? 1),
          name: `vxpg-wal-${branchName.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 20)}-${Date.now().toString(36).slice(-4)}`,
          labels: { "vxpg.branch": branchName, "vxpg.role": "sync-wal" },
          tags: ["vxpg", "wal-disk"],
        },
        { wait: true },
      ),
    );
    walDiskId = walDisk.id;

    const walImageRef =
      process.env.VXPG_PG_IMAGE ||
      (tpl?.image?.includes("/pg17") ? tpl.image : VXPG_PG17_COW_IMAGE);
    let walBaseDiskId: DiskId | undefined =
      tpl?.baseDiskId && tpl.image === walImageRef ? (tpl.baseDiskId as DiskId) : undefined;
    if (!walBaseDiskId && typeof client.disk?.list === "function") {
      try {
        const disks = await client.disk.list();
        const existing = disks.find((d) => {
          const meta = d as { name?: string; state?: string; phase?: string; image?: string };
          const st = meta.state ?? meta.phase;
          const ready = st === undefined || st === "ready";
          return ready && (meta.name === "vxpg-pg17-wal" || (meta.name === "vxpg-pg17-base" && meta.image === walImageRef));
        });
        if (existing) walBaseDiskId = existing.id;
      } catch {
        // fallback to client.image.oci
      }
    }
    if (!walBaseDiskId) {
      const walImg = await withTransientRetry(() => client.image.oci(walImageRef, { name: "vxpg-pg17-wal" }));
      walBaseDiskId = walImg.disk;
    }
    const walBootDisk = await withTransientRetry(() =>
      client.disk.copy(walBaseDiskId!, { name: `vxpg-walboot-${Date.now().toString(36).slice(-5)}` }, { wait: true }),
    );
    const walFromImg = await withTransientRetry(() => client.image.oci(walBootDisk.id));

    const walReceiverScript = `set -eu
export PATH="/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
WAL_DEV=""
for dev in /dev/vdb /dev/vdc /dev/sdb; do
  if [ -b "$dev" ]; then WAL_DEV="$dev"; break; fi
done
if [ -z "$WAL_DEV" ]; then echo "no WAL block device found" >&2; exit 1; fi
mkdir -p /wal-archive
if ! blkid "$WAL_DEV" >/dev/null 2>&1; then
  mkfs.ext4 -F -q "$WAL_DEV"
fi
mount "$WAL_DEV" /wal-archive
rm -rf /wal-archive/pgwal
mkdir -p /wal-archive/pgwal
chown -R postgres:postgres /wal-archive/pgwal
chmod 700 /wal-archive/pgwal
for i in $(seq 1 40); do
  if pg_isready -h "$VXPG_PRIMARY_IP" -p 5432 -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.25
done
export PGPASSWORD="$VXPG_PG_PASSWORD"
export PGAPPNAME="$VXPG_SLOT"
export PGCONNECT_TIMEOUT=10
if command -v gosu >/dev/null 2>&1; then
  exec gosu postgres /usr/local/bin/pg_receivewal -w -h "$VXPG_PRIMARY_IP" -p 5432 -U postgres -S "$VXPG_SLOT" --synchronous -D /wal-archive/pgwal -Z 0 --verbose
elif command -v su-exec >/dev/null 2>&1; then
  exec su-exec postgres /usr/local/bin/pg_receivewal -w -h "$VXPG_PRIMARY_IP" -p 5432 -U postgres -S "$VXPG_SLOT" --synchronous -D /wal-archive/pgwal -Z 0 --verbose
else
  exec su -m -s /bin/sh postgres -c '/usr/local/bin/pg_receivewal -w -h "$VXPG_PRIMARY_IP" -p 5432 -U postgres -S "$VXPG_SLOT" --synchronous -D /wal-archive/pgwal -Z 0 --verbose'
fi`;

    const walArrival = await client.machine.create(
      {
        name: `vxpg-wal-${branchName.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 16)}-${Date.now().toString(36).slice(-4)}`,
        from: walFromImg,
        on: standbyWorker,
        cpus: 1,
        memory: MiB(256),
        command: ["/bin/sh", "-c", walReceiverScript],
        args: [],
        devices: [
          client.machine.device.net({
            name: "eth0",
            network: replNetId,
            egress: false,
          }),
          client.machine.device.block({
            name: "wal",
            disk: walDisk.id,
          }),
        ],
        env: {
          VXPG_PRIMARY_IP: primaryReplIp,
          VXPG_PG_PASSWORD: branch.password,
          VXPG_SLOT: safeSlot,
        },
        labels: { "vxpg.branch": branchName, "vxpg.role": "sync-wal" },
        tags: ["vxpg", "wal-receiver"],
      },
      { wait: true },
    );
    walMachine = extractArrived(walArrival) as OciMachine;
  }

  // Bind standby VM's actual IP on standbyWorker and grant explicit allowOutboundPg:true
  // (clearing any stale IP->primary policy on standbyWorker after previous moves/failovers).
  let walIp = walMachine.devices?.find((d): d is Extract<typeof d, { kind: "net" }> => d.kind === "net")?.ip;
  if (!walIp && typeof client.network?.members === "function") {
    try {
      const members = await client.network.members(replNetId);
      walIp = members.find((m) => m.machine === walMachine.id)?.ip;
    } catch {
      // optional
    }
  }
  if (walIp) {
    await pushHostWhoIsAttribute(
      { ip: walIp, machineId: walMachine.id, machineName: walMachine.name },
      standbyWorker,
    );
  }
  await setHostTapPolicy(
    {
      machineId: walMachine.id,
      ...(walIp ? { guestIp: walIp } : {}),
      mode: branch.tapPolicy?.mode === "pg-only" ? "pg-only" : "observe",
      allowedPort: branch.tapPolicy?.allowedPort ?? 5432,
      allowOutboundPg: true,
    },
    standbyWorker,
  ).catch(() => undefined);

  // 5. Wait for standby to appear in pg_stat_replication (streaming), then enable synchronous_standby_names.
  const standbyTimeoutMs = 90_000;
  const deadline = Date.now() + standbyTimeoutMs;
  let streaming = false;
  let walLiveLogs = "";
  const walLogAc = new AbortController();
  const walLogCollector = (async () => {
    if (typeof client.machine.logs !== "function") return;
    try {
      for await (const entry of client.machine.logs(walMachine.id as MachineId, { follow: true, tail: 80, signal: walLogAc.signal })) {
        walLiveLogs += `[${entry.stream}] ${entry.line}\n`;
        if (walLiveLogs.length > 8192) walLiveLogs = walLiveLogs.slice(-8192);
      }
    } catch {
      // ignore abort/eof
    }
  })();
  while (Date.now() < deadline) {
    const chk = await client.machine.exec(
      branch.machineId as MachineId,
      [
        "psql",
        "-U",
        "postgres",
        "-h",
        "127.0.0.1",
        "-d",
        "postgres",
        "-tAc",
        `SELECT state FROM pg_stat_replication WHERE application_name = '${safeSlot}' LIMIT 1;`,
      ],
      { env: { PGPASSWORD: branch.password }, timeout: 5 },
    );
    const state = new TextDecoder().decode(chk.output).trim();
    if (state === "streaming") {
      streaming = true;
      break;
    }
    const wm = await client.machine.get(walMachine.id).catch(() => null);
    if (wm && wm.phase === "stopped") {
      walLogAc.abort();
      await walLogCollector.catch(() => undefined);
      const logs = walLiveLogs.trim() || (await readMachineLogsTail(client, walMachine.id, 40));
      throw new Error(`Sync standby VM ${walMachine.id} (${mode}) on ${standbyWorker} stopped prematurely${logs ? `\n[standby-logs]\n${logs}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  walLogAc.abort();
  await walLogCollector.catch(() => undefined);
  if (!streaming) {
    const replDiag = await client.machine
      .exec(
        branch.machineId as MachineId,
        [
          "psql",
          "-U",
          "postgres",
          "-h",
          "127.0.0.1",
          "-d",
          "postgres",
          "-tAc",
          "SELECT application_name || ':' || state || ':' || sync_state FROM pg_stat_replication;",
        ],
        { env: { PGPASSWORD: branch.password }, timeout: 5 },
      )
      .then((r) => new TextDecoder().decode(r.output).trim())
      .catch(() => "");
    const logs = walLiveLogs.trim() || (await readMachineLogsTail(client, walMachine.id, 40));
    throw new Error(
      `Sync standby (${mode}) on ${standbyWorker} (${walMachine.id}) did not reach streaming state within ${Math.round(standbyTimeoutMs / 1000)}s${replDiag ? ` [pg_stat_replication=${replDiag}]` : ""}${logs ? `\n[standby-logs]\n${logs}` : ""}`,
    );
  }

  // Activate strict synchronous commit ACK from the surviving standby worker!
  await client.machine.exec(
    branch.machineId as MachineId,
    [
      "psql",
      "-U",
      "postgres",
      "-h",
      "127.0.0.1",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      `ALTER SYSTEM SET synchronous_standby_names = '${safeSlot}';`,
      "-c",
      "ALTER SYSTEM SET synchronous_commit = 'on';",
      "-c",
      "SELECT pg_reload_conf();",
    ],
    { env: { PGPASSWORD: branch.password }, timeout: 10 },
  );

  // Confirm sync_state = 'sync'
  const syncCheckDeadline = Date.now() + 25_000;
  let syncConfirmed = false;
  while (Date.now() < syncCheckDeadline) {
    const res = await client.machine.exec(
      branch.machineId as MachineId,
      [
        "psql",
        "-U",
        "postgres",
        "-h",
        "127.0.0.1",
        "-d",
        "postgres",
        "-tAc",
        `SELECT sync_state FROM pg_stat_replication WHERE application_name = '${safeSlot}' LIMIT 1;`,
      ],
      { env: { PGPASSWORD: branch.password }, timeout: 5 },
    );
    if (new TextDecoder().decode(res.output).trim() === "sync") {
      syncConfirmed = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!syncConfirmed) {
    throw new Error(`pg_stat_replication did not transition to sync_state='sync' for slot ${safeSlot}`);
  }

  const syncWal: BranchSyncWal = {
    mode,
    ...(walDiskId ? { walDiskId } : {}),
    walMachineId: walMachine.id,
    walWorkerNode: walMachine.on,
    ...(walIp ? { walIp } : {}),
    replNetworkId: replNetId,
    slotName: safeSlot,
    baselinePointId: baselinePt.id,
    enabledAt: new Date().toISOString(),
  };
  branch.syncWal = syncWal;
  store.upsertBranch(branch);

  return {
    branch,
    syncWal,
    baselinePointId: baselinePt.id,
    setupMs: Date.now() - t0,
  };
}

/**
 * Best-effort automatic re-arming of synchronous RPO=0 protection onto an alternate healthy
 * worker after failover cutover. Returns `rearmed: false` without throwing when the failed
 * worker is still offline so failover cutover stays resilient during single-worker outages.
 */
export async function tryAutoRearmSyncWal(
  client: Client,
  store: StateStore,
  branchName: string,
  options: {
    mode?: "hot-standby" | "wal-disk";
    slotName?: string;
  } = {},
): Promise<AutoRearmResult> {
  try {
    const branch = store.requireBranch(branchName);
    const workers = await client.node.list({ kind: "worker" });
    const alternate = workers.find(
      (n) =>
        n.name !== branch.workerNode &&
        n.health !== "dead" &&
        n.membership !== "draining" &&
        n.membership !== "drained",
    );
    if (!alternate) {
      return {
        rearmed: false,
        rearmDeferredReason: `no alternate healthy worker available (primary on "${branch.workerNode ?? "unknown"}")`,
      };
    }
    const armed = await enableSyncWal(client, store, branchName, {
      mode: options.mode ?? "hot-standby",
      standbyWorker: alternate.name,
      slotName: options.slotName,
    });
    return {
      rearmed: true,
      rearmStandbyWorker: armed.syncWal.walWorkerNode,
      rearmMachineId: armed.syncWal.walMachineId,
      rearmBaselinePointId: armed.baselinePointId,
      rearmMs: armed.setupMs,
    };
  } catch (err) {
    return {
      rearmed: false,
      rearmDeferredReason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function disableSyncWal(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<void> {
  const branch = store.requireBranch(branchName);
  const sw = branch.syncWal;
  if (!sw) return;

  try {
    await client.machine.exec(
      branch.machineId as MachineId,
      [
        "sh",
        "-c",
        `psql -U postgres -h 127.0.0.1 -d postgres -c "ALTER SYSTEM SET synchronous_standby_names = '';" -c "SELECT pg_reload_conf();" >/dev/null 2>&1 || true
HBA="$(psql -U postgres -h 127.0.0.1 -d postgres -tAc "SHOW hba_file;" 2>/dev/null || true)"
if [ -n "$HBA" ] && [ -f "$HBA" ]; then
  sed -i '/# BEGIN vxpg-sync-wal-repl/,/# END vxpg-sync-wal-repl/d' "$HBA" 2>/dev/null || true
  psql -U postgres -h 127.0.0.1 -d postgres -c "SELECT pg_reload_conf();" >/dev/null 2>&1 || true
fi`,
      ],
      { env: { PGPASSWORD: branch.password }, timeout: 10 },
    );
  } catch {
    // primary may already be dead
  }
  try {
    await client.machine.stop(sw.walMachineId as MachineId, { force: true, wait: true }).catch(() => undefined);
    await client.machine.remove(sw.walMachineId as MachineId, { disks: "all" }).catch(() => undefined);
    await setHostTapPolicy({ machineId: sw.walMachineId, mode: "observe" }, sw.walWorkerNode).catch(() => undefined);
  } catch {
    // ignore
  }
  if (sw.walDiskId) {
    await client.disk.remove(sw.walDiskId as DiskId).catch(() => undefined);
  }
  if (sw.primaryReplNetName && typeof client.machine.removeDevice === "function") {
    await client.machine.removeDevice(branch.machineId as MachineId, sw.primaryReplNetName).catch(() => undefined);
  }
  if (sw.replNetworkId && sw.replNetworkId !== branch.networkId) {
    await client.network.remove(sw.replNetworkId as NetworkId).catch(() => undefined);
  }

  delete branch.syncWal;
  store.upsertBranch(branch);
}

export interface FailoverBranchResult {
  branch: BranchRecord;
  fromWorker: string;
  toWorker: string;
  oldMachineId: string;
  newMachineId: string;
  pointId: string;
  failoverMs: number;
  rpoSeconds: number;
  walReplayMode: "hot-standby-sync-rpo0" | "sync-wal-disk-rpo0" | "point-only";
  walReplayMs?: number;
  promoteFlipMs?: number;
  walSegmentsReplayed?: number;
  policyPersisted?: boolean;
  rearmed?: boolean;
  rearmStandbyWorker?: string;
  rearmMachineId?: string;
  rearmBaselinePointId?: string;
  rearmMs?: number;
  rearmDeferredReason?: string;
}

/**
 * Hard worker-loss failover: fences the unreachable branch VM, picks a healthy surviving worker,
 * and restores the branch onto the surviving worker inside its isolated eBPF network:
 *   - When synchronous hot standby (`syncWal.mode === "hot-standby"`) is active: promotes the
 *     already-running streaming standby VM in-place via `SELECT pg_promote(true, 30)` with zero
 *     disk copy / VM boot (`< 2 s` cutover, **RPO = 0**, 0 lost commits).
 *   - When synchronous WAL disk (`syncWal.mode === "wal-disk"`) is active: detaches the WAL disk
 *     from `pg_receivewal --synchronous`, boots a replacement PG17 VM from the baseline Point's
 *     boot disk, replays every byte of WAL through the `.partial` tail segment, and promotes with
 *     **RPO = 0**.
 *   - Otherwise: restores directly from the latest warm Point (`point-only`).
 * Always re-applies any persisted eBPF `tap_policy` on the target worker before route swap, and
 * optionally re-arms synchronous replication on another healthy worker when `autoRearm: true`.
 */
export async function failoverBranch(
  client: Client,
  store: StateStore,
  branchName: string,
  options: {
    to?: NodeName;
    fromPointId?: string;
    autoRearm?: boolean;
    prewarmedStandbyConn?: import("./pg-backend.js").PgBackendConnection;
  } = {},
): Promise<FailoverBranchResult> {
  const branch = store.requireBranch(branchName);
  const oldMachineId = branch.machineId;
  const syncWal = branch.syncWal;
  const syncWalMode = syncWal ? (syncWal.mode ?? "wal-disk") : undefined;
  let fromWorker = branch.workerNode ?? "unknown";
  if (fromWorker === "unknown" || syncWalMode !== "hot-standby") {
    try {
      const m = await client.machine.get(oldMachineId as MachineId);
      if (m.on) fromWorker = m.on;
    } catch {
      // old machine or worker may already be unreachable
    }
  }

  let targetWorker = options.to;
  if (!targetWorker) {
    if (syncWal?.walWorkerNode && syncWal.walWorkerNode !== fromWorker) {
      targetWorker = syncWal.walWorkerNode as NodeName;
    } else {
      const workers = await client.node.list({ kind: "worker" });
      const alive = workers.find(
        (n) => n.name !== fromWorker && n.health !== "dead" && n.membership !== "draining" && n.membership !== "drained",
      );
      if (!alive) {
        throw new Error(
          `No surviving healthy worker found for failover of "${branchName}" (failed worker="${fromWorker}", total workers=${workers.length})`,
        );
      }
      targetWorker = alive.name;
    }
  }

  const branchPoints = store.listPointsForBranch(branchName);
  const pointId =
    (syncWalMode === "hot-standby" ? syncWal?.baselinePointId : undefined) ??
    options.fromPointId ??
    branchPoints[0]?.id ??
    branch.sourcePointId;
  if (!pointId && syncWalMode !== "hot-standby") {
    throw new Error(`No recovery Point found for branch "${branchName}"; capture a Point first`);
  }
  const effectivePointId = pointId ?? "hot-standby";
  const pointRec = pointId ? store.getPoint(pointId) : undefined;

  const opId = `failover-${branchName}-${Date.now().toString(36)}`;
  store.beginOp({
    id: opId,
    kind: "failover",
    startedAt: new Date().toISOString(),
    branch: branchName,
    source: fromWorker,
    target: targetWorker,
    step: syncWalMode === "hot-standby" ? "promoting-hot-standby" : "copying-disk",
    createdMachineIds: [],
    createdDiskIds: [],
    createdPointIds: [],
  });

  const t0 = Date.now();
  let replacement: OciMachine;
  let walReplayMode: "hot-standby-sync-rpo0" | "sync-wal-disk-rpo0" | "point-only" = "point-only";
  let walReplayMs: number | undefined;
  let promoteFlipMs: number | undefined;
  let walSegmentsReplayed: number | undefined;
  let lsn: string | undefined = pointRec?.lsn;
  let parallelPolicyPromise: Promise<boolean> | null = null;

  if (syncWal && syncWalMode === "hot-standby") {
    // Fast path: promote the already-running synchronous streaming hot standby in-place
    // using a pre-warmed wire socket (0 ms dial/SCRAM) and parallel eBPF policy tightening
    // (old dead VM fencing happens right after cutover so zero Raft/storage locks stall promote).
    const walReplayT0 = Date.now();
    const prewarmed = options.prewarmedStandbyConn?.isAlive() ? options.prewarmedStandbyConn : undefined;

    if (branch.tapPolicy?.mode === "pg-only") {
      parallelPolicyPromise = (async (): Promise<boolean> => {
        try {
          if (syncWal.walIp) {
            await pushHostWhoIsAttribute(
              { ip: syncWal.walIp, machineId: syncWal.walMachineId, machineName: `vxpg-${branchName}` },
              syncWal.walWorkerNode,
            );
          }
          await setHostTapPolicy(
            {
              machineId: syncWal.walMachineId,
              ...(syncWal.walIp ? { guestIp: syncWal.walIp } : {}),
              mode: branch.tapPolicy!.mode,
              allowedPort: branch.tapPolicy!.allowedPort ?? 5432,
              allowOutboundPg: branch.tapPolicy!.allowOutboundPg === true,
            },
            syncWal.walWorkerNode,
          );
          if (fromWorker && fromWorker !== syncWal.walWorkerNode) {
            void setHostTapPolicy({ machineId: oldMachineId, mode: "observe" }, fromWorker).catch(() => undefined);
          }
          return true;
        } catch {
          return false;
        }
      })();
    }

    if (prewarmed) {
      replacement = {
        id: syncWal.walMachineId as MachineId,
        on: syncWal.walWorkerNode as NodeName,
        phase: "running",
      } as unknown as OciMachine;
    } else {
      replacement = (await client.machine.get(syncWal.walMachineId as MachineId)) as OciMachine;
      if (replacement.phase !== "running") {
        throw new Error(
          `Hot standby VM ${syncWal.walMachineId} on ${syncWal.walWorkerNode} is in phase "${replacement.phase}", cannot promote`,
        );
      }
    }

    let promotedViaWire = false;
    if (prewarmed || typeof client.machine.tunnel === "function") {
      try {
        const tDial0 = Date.now();
        const wireConn =
          prewarmed ??
          (await openBackendConnection(client, replacement.id, "postgres", "postgres", branch.password, {
            application_name: "vxpg-promote",
          }));
        const dialMs = prewarmed ? 0 : Date.now() - tDial0;
        const ownsConn = !prewarmed;
        try {
          // Run native in-process pg_promote(true, 30) directly over the pre-warmed wire socket
          // (0 ms dial/SCRAM latency, single round-trip: pg_promote(true, 30) returning 't'
          // already guarantees RecoveryInProgress() == false with zero extra query round-trip).
          const tProm0 = Date.now();
          const pRes = await wireConn.querySimple("SELECT pg_promote(true, 30)::text;");
          const pVal = pRes.rows[0]?.[0]?.trim();
          if (pRes.error || (pVal !== "t" && pVal !== "true")) {
            throw new Error(`pg_promote(true, 30) wire error: ${pRes.error ?? `out="${pVal ?? ""}"`}`);
          }
          promoteFlipMs = Date.now() - tProm0;
          promotedViaWire = true;
          if (process.env.VXPG_VERBOSE === "1") {
            console.log(
              `[vxpg:failover] hot-standby fast wire promote ${replacement.id}: prewarmed=${Boolean(prewarmed)} dial=${dialMs}ms promoteFlip=${promoteFlipMs}ms`,
            );
          }
        } finally {
          if (ownsConn) {
            await wireConn.close().catch(() => undefined);
          }
        }
      } catch (wireErr) {
        if (process.env.VXPG_VERBOSE === "1") {
          console.log(
            `[vxpg:failover] hot-standby wire promote fell back to exec: ${wireErr instanceof Error ? wireErr.message : String(wireErr)}`,
          );
        }
        if (typeof client.machine.exec !== "function") throw wireErr;
      }
    }

    if (!promotedViaWire) {
      const promRes = await client.machine.exec(
        replacement.id as MachineId,
        [
          "psql",
          "-U",
          "postgres",
          "-h",
          "127.0.0.1",
          "-d",
          "postgres",
          "-v",
          "ON_ERROR_STOP=1",
          "-tAc",
          "SELECT pg_promote(true, 30);",
        ],
        { env: { PGPASSWORD: branch.password }, timeout: 35 },
      );
      const promOut = new TextDecoder().decode(promRes.output).trim();
      if (promRes.code !== 0 || (promOut !== "t" && promOut !== "true")) {
        const promErr = new TextDecoder().decode(promRes.errors).trim();
        throw new Error(
          `Hot standby promotion failed on ${replacement.id}: code=${promRes.code} out="${promOut}" err="${promErr}"`,
        );
      }

      const postProm = await client.machine.exec(
        replacement.id as MachineId,
        [
          "psql",
          "-U",
          "postgres",
          "-h",
          "127.0.0.1",
          "-d",
          "postgres",
          "-tAc",
          "SELECT pg_is_in_recovery()::text || '|' || pg_current_wal_lsn()::text || '|' || CASE WHEN EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'vxpg_bump_fork_epoch') THEN vxpg_bump_fork_epoch()::text ELSE '0' END;",
        ],
        { env: { PGPASSWORD: branch.password }, timeout: 15 },
      );
      const postOut = new TextDecoder().decode(postProm.output).trim();
      const [inRec, promotedLsn] = postOut.split("|");
      if (postProm.code !== 0 || (inRec !== "f" && inRec !== "false")) {
        const postErr = new TextDecoder().decode(postProm.errors).trim();
        throw new Error(
          `Promoted standby ${replacement.id} did not become writable primary: out="${postOut}" err="${postErr}"`,
        );
      }
      if (promotedLsn) lsn = promotedLsn;
    }

    walReplayMs = Date.now() - walReplayT0;
    walReplayMode = "hot-standby-sync-rpo0";
  } else {
    const point = (await client.point.get(effectivePointId as PointId)) as OciPoint;
    const bootSrc = point.disks["boot"] ?? Object.values(point.disks)[0];
    if (!bootSrc) {
      throw new Error(`Recovery Point ${effectivePointId} has no boot disk`);
    }
    const bootDisk = await withTransientRetry(() =>
      client.disk.copy(bootSrc, { name: `vxpg-${branchName}-fo-${Date.now().toString(36)}` }, { wait: true }),
    );
    store.updateOp(opId, { step: "creating-machine", createdDiskIds: [bootDisk.id] });

    if (syncWal && syncWal.walDiskId) {
      // 1. Gracefully stop the surviving standby WAL receiver so pg_receivewal flushes/exits and
      //    virtax detaches walDiskId cleanly on the surviving worker.
      store.updateOp(opId, { step: "detaching-sync-wal-disk" });
      await client.machine.stop(syncWal.walMachineId as MachineId, { grace: 5, wait: true }).catch(() =>
        client.machine.stop(syncWal.walMachineId as MachineId, { force: true, wait: true }).catch(() => undefined),
      );
      await client.machine.remove(syncWal.walMachineId as MachineId, { disks: "boot" }).catch(() => undefined);
      await setHostTapPolicy({ machineId: syncWal.walMachineId, mode: "observe" }, syncWal.walWorkerNode).catch(() => undefined);

      // 2. Boot the replacement PG17 VM directly from the recovery Point's boot disk with the
      //    surviving standalone WAL virtax Disk attached, replaying every WAL byte through the
      //    final .partial segment before promoting to writable primary (RPO = 0!).
      const walReplayT0 = Date.now();
      const fromBootImg = await withTransientRetry(() => client.image.oci(bootDisk.id));
      const pitrBootstrapScript = `set -eu
export PATH="/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
PGDATA="\${PGDATA:-/var/lib/postgresql/data/pgdata}"
WAL_DEV=""
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  for dev in /dev/vdb /dev/vdc /dev/sdb; do
    if [ -b "$dev" ]; then WAL_DEV="$dev"; break; fi
  done
  [ -n "$WAL_DEV" ] && break
  sleep 0.1
done
mkdir -p /wal-archive /tmp/vxpg-wal-replay
if [ -n "$WAL_DEV" ]; then
  mount -o ro "$WAL_DEV" /wal-archive || mount "$WAL_DEV" /wal-archive
fi
COUNT=0
if [ -d /wal-archive/pgwal ]; then
  for f in /wal-archive/pgwal/*; do
    [ -f "$f" ] || continue
    base="$(basename "$f")"
    case "$base" in
      *.partial) cp "$f" "/tmp/vxpg-wal-replay/\${base%.partial}"; COUNT=$((COUNT + 1)) ;;
      *)         cp "$f" "/tmp/vxpg-wal-replay/$base"; COUNT=$((COUNT + 1)) ;;
    esac
  done
fi
echo "$COUNT" > /tmp/vxpg-wal-count
umount /wal-archive 2>/dev/null || true
# Strip any trailing NUL bytes caused by ext4 delayed allocation on pre-sync Points.
for cf in "$PGDATA/postgresql.conf" "$PGDATA/pg_hba.conf" "$PGDATA/postgresql.auto.conf"; do
  if [ -f "$cf" ]; then
    tr -d '\\000' < "$cf" > "\${cf}.clean" && mv "\${cf}.clean" "$cf"
  fi
done
chown -R postgres:postgres /tmp/vxpg-wal-replay "$PGDATA"
chmod 700 "$PGDATA"
rm -f "$PGDATA/postmaster.pid" "$PGDATA/standby.signal"
sed -i '/synchronous_standby_names/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
sed -i '/restore_command/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
sed -i '/recovery_target_timeline/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
sed -i '/recovery_target_action/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
printf "synchronous_standby_names = ''\\nrestore_command = 'cp /tmp/vxpg-wal-replay/%%f %%p'\\nrecovery_target_timeline = 'latest'\\nrecovery_target_action = 'promote'\\n" >> "$PGDATA/postgresql.auto.conf"
touch "$PGDATA/recovery.signal"
mkdir -p /var/run/postgresql
chown -R postgres:postgres /var/run/postgresql "$PGDATA/recovery.signal" "$PGDATA/postgresql.auto.conf"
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

      const arrival = await client.machine.create(
        {
          name: `vxpg-${branchName}-fo-${Date.now().toString(36)}`,
          from: fromBootImg,
          on: targetWorker,
          cpus: branch.cpus,
          memory: MiB(branch.memoryMiB),
          command: ["/bin/sh", "-c", pitrBootstrapScript],
          args: [],
          devices: [
            client.machine.device.net({
              name: "eth0",
              network: branch.networkId as NetworkId,
              egress: branch.egressAllowed === true,
            }),
            client.machine.device.block({
              name: "wal",
              disk: syncWal.walDiskId as DiskId,
            }),
          ],
          env: {
            POSTGRES_PASSWORD: branch.password,
            POSTGRES_USER: "postgres",
            POSTGRES_DB: "postgres",
            PGDATA: "/var/lib/postgresql/data/pgdata",
          },
          services: branch.guestServiceEnabled
            ? [
                {
                  service: GUEST_SERVICE_NAME,
                  config: {
                    password: branch.password,
                    hostServiceUrl: HOST_SERVICE_URL,
                    branchName,
                  },
                },
              ]
            : [],
          labels: {
            "vxpg.branch": branchName,
            "vxpg.failoverFrom": fromWorker,
            "vxpg.rpo": "0",
          },
          tags: ["vxpg", "branch", "failover", "rpo0"],
        },
        { wait: true },
      );
      replacement = extractArrived(arrival) as OciMachine;
      store.updateOp(opId, { step: "replaying-sync-wal", createdMachineIds: [replacement.id] });

      // Wait for PostgreSQL to finish WAL archive recovery AND promote to writable primary!
      const recoveryDeadline = Date.now() + Math.max(45_000, Number(process.env.VXPG_WARM_TIMEOUT_SEC || 45) * 1000);
      let promoted = false;
      let liveLogs = "";
      const logAc = new AbortController();
      const logCollector = (async () => {
        if (typeof client.machine.logs !== "function") return;
        try {
          for await (const entry of client.machine.logs(replacement.id as MachineId, { follow: true, tail: 80, signal: logAc.signal })) {
            liveLogs += `[${entry.stream}] ${entry.line}\n`;
            if (liveLogs.length > 8192) liveLogs = liveLogs.slice(-8192);
          }
        } catch {
          // ignore abort/eof
        }
      })();
      while (Date.now() < recoveryDeadline) {
        try {
          const res = await client.machine.exec(
            replacement.id as MachineId,
            [
              "psql",
              "-U",
              "postgres",
              "-h",
              "127.0.0.1",
              "-d",
              "postgres",
              "-tAc",
              "SELECT pg_is_in_recovery();",
            ],
            { env: { PGPASSWORD: branch.password }, timeout: 5 },
          );
          if (res.code === 0 && new TextDecoder().decode(res.output).trim() === "f") {
            promoted = true;
            break;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/phase it is in|stopped/i.test(msg)) {
            const rm = await client.machine.get(replacement.id as MachineId).catch(() => null);
            if (rm && rm.phase === "stopped") {
              logAc.abort();
              await logCollector.catch(() => undefined);
              throw new Error(`RPO=0 WAL replay replacement ${replacement.id} stopped prematurely${liveLogs ? `\n[pitr-logs]\n${liveLogs.trim()}` : ""}`);
            }
          }
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      logAc.abort();
      await logCollector.catch(() => undefined);
      if (!promoted) {
        throw new Error(`RPO=0 WAL replay replacement ${replacement.id} did not promote to writable primary in time${liveLogs ? `\n[pitr-logs]\n${liveLogs.trim()}` : ""}`);
      }
      walReplayMs = Date.now() - walReplayT0;
      walReplayMode = "sync-wal-disk-rpo0";

      try {
        const cntRes = await client.machine.exec(replacement.id as MachineId, ["cat", "/tmp/vxpg-wal-count"], { timeout: 5 });
        const parsed = Number(new TextDecoder().decode(cntRes.output).trim());
        if (Number.isFinite(parsed) && parsed >= 0) walSegmentsReplayed = parsed;
      } catch {
        // optional
      }

      // Detach the WAL disk cleanly so it can be removed or reused.
      if (typeof client.machine.removeDevice === "function") {
        await client.machine.removeDevice(replacement.id as MachineId, "wal").catch(() => undefined);
      }
      await client.disk.remove(syncWal.walDiskId as DiskId).catch(() => undefined);
      if (syncWal.replNetworkId && syncWal.replNetworkId !== branch.networkId) {
        await client.network.remove(syncWal.replNetworkId as NetworkId).catch(() => undefined);
      }
    } else {
      const fromImg = await withTransientRetry(() => client.image.point(point, { disk: bootDisk.id }));
      const arrival = await client.machine.create(
        {
          name: `vxpg-${branchName}-fo-${Date.now().toString(36)}`,
          from: fromImg,
          on: targetWorker,
          devices: [
            client.machine.device.net({
              name: "eth0",
              network: branch.networkId as NetworkId,
              egress: branch.egressAllowed === true,
            }),
          ],
          labels: {
            "vxpg.branch": branchName,
            "vxpg.failoverFrom": fromWorker,
          },
          tags: ["vxpg", "branch", "failover"],
        },
        { wait: true },
      );
      replacement = extractArrived(arrival) as OciMachine;
      store.updateOp(opId, { step: "configuring-replacement", createdMachineIds: [replacement.id] });

      if (branch.guestServiceEnabled) {
        try {
          await client.machine.configureService(replacement.id, GUEST_SERVICE_NAME, {
            password: branch.password,
            hostServiceUrl: HOST_SERVICE_URL,
            branchName,
          });
        } catch {
          // non-fatal
        }
      }
    }

    const warmTimeoutMs = Math.max(30_000, Number(process.env.VXPG_WARM_TIMEOUT_SEC || 30) * 1000);
    try {
      lsn = await waitForPostgresReady(client, replacement.id, branch.password, branch.guestServiceEnabled, warmTimeoutMs);
    } catch {
      // non-fatal
    }
  }

  // Re-apply persisted eBPF tap_policy on the replacement VM BEFORE route cutover
  // (already started in parallel during hot-standby fast promote when syncWal.walIp was cached!).
  let policyPersisted = false;
  if (parallelPolicyPromise) {
    policyPersisted = await Promise.race([
      parallelPolicyPromise,
      new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
    ]);
  }
  if (!policyPersisted && branch.tapPolicy?.mode === "pg-only") {
    let replIp = replacement.devices?.find((d): d is Extract<typeof d, { kind: "net" }> => d.kind === "net")?.ip;
    if (!replIp && typeof client.network?.members === "function") {
      try {
        const members = await client.network.members(branch.networkId as NetworkId);
        replIp = members.find((m) => m.machine === replacement.id)?.ip;
      } catch {
        // optional
      }
    }
    if (replIp) {
      await pushHostWhoIsAttribute(
        { ip: replIp, machineId: replacement.id, machineName: `vxpg-${branchName}` },
        replacement.on,
      );
    }
    try {
      await setHostTapPolicy(
        {
          machineId: replacement.id,
          ...(replIp ? { guestIp: replIp } : {}),
          mode: branch.tapPolicy.mode,
          allowedPort: branch.tapPolicy.allowedPort ?? 5432,
          allowOutboundPg: branch.tapPolicy.allowOutboundPg === true,
        },
        replacement.on,
      );
      policyPersisted = true;
    } catch {
      // non-fatal
    }
    if (fromWorker && fromWorker !== replacement.on) {
      await setHostTapPolicy({ machineId: oldMachineId, mode: "observe" }, fromWorker).catch(() => undefined);
    }
  }

  const now = new Date();
  branch.machineId = replacement.id;
  branch.workerNode = replacement.on;
  branch.lastPhase = "running";
  branch.lastActivityAt = now.toISOString();
  if (pointId) branch.sourcePointId = pointId;
  if (lsn) branch.lastLsn = lsn;
  if (syncWal) delete branch.syncWal;

  store.atomicRollbackSwap({ branch, opId, nextStep: "route-swapped" });
  // Cutover is now live and serving writable SQL; measure failoverMs here before dead-VM fencing.
  const failoverMs = Date.now() - t0;

  // Fence / clean up dead machine best-effort (never fail failover if old worker is offline).
  try {
    await client.machine.stop(oldMachineId as MachineId, { force: true, wait: true });
  } catch {
    // expected when old worker is dead
  }
  try {
    await client.machine.remove(oldMachineId as MachineId, { disks: "all" });
  } catch {
    // expected when old worker is dead
  }
  store.completeOp(opId);

  const pointCreatedMs = pointRec?.createdAt ? Date.parse(pointRec.createdAt) : now.getTime();
  const rpoSeconds =
    walReplayMode === "hot-standby-sync-rpo0" || walReplayMode === "sync-wal-disk-rpo0"
      ? 0
      : Math.max(0, Math.round((now.getTime() - pointCreatedMs) / 100) / 10);

  let rearmRes: AutoRearmResult | undefined;
  if (options.autoRearm && syncWal && syncWalMode) {
    rearmRes = await tryAutoRearmSyncWal(client, store, branchName, {
      mode: syncWalMode,
      slotName: syncWal.slotName,
    });
  }

  return {
    branch,
    fromWorker,
    toWorker: replacement.on,
    oldMachineId,
    newMachineId: replacement.id,
    pointId: effectivePointId,
    failoverMs,
    rpoSeconds,
    walReplayMode,
    ...(walReplayMs !== undefined ? { walReplayMs } : {}),
    ...(promoteFlipMs !== undefined ? { promoteFlipMs } : {}),
    ...(walSegmentsReplayed !== undefined ? { walSegmentsReplayed } : {}),
    ...(branch.tapPolicy?.mode === "pg-only" ? { policyPersisted } : {}),
    ...(rearmRes ?? {}),
  };
}

export async function destroyBranch(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<void> {
  const branch = store.requireBranch(branchName);
  if (branch.lastGuestIp) {
    await disarmHostHibernateGate(
      { branch: branchName, serverIp: branch.lastGuestIp, serverPort: 5432 },
      branch.workerNode,
    ).catch(() => undefined);
  }
  if (branch.syncWal) {
    await disableSyncWal(client, store, branchName).catch(() => undefined);
  }
  try {
    const m = await client.machine.get(branch.machineId as MachineId);
    if (m.phase === "running" || m.phase === "paused") {
      await client.machine.stop(branch.machineId as MachineId, { force: true, wait: true });
    }
  } catch {
    // ignore if missing
  }
  try {
    await client.machine.remove(branch.machineId as MachineId, { disks: "all" });
  } catch {
    // ignore if missing
  }
  // Remove points associated with this branch cleanly.
  for (const pt of store.listPointsForBranch(branchName)) {
    try {
      await client.point.remove(pt.id as PointId);
    } catch {
      // ignore if referenced by child
    }
    store.deletePoint(pt.id);
  }
  store.deleteBranch(branchName);

  // Clean up isolated per-branch eBPF network if no other branch or template still references it.
  const tpl = store.getTemplate();
  const stillUsed =
    tpl?.networkId === branch.networkId ||
    store.listBranches().some((other) => other.networkId === branch.networkId);
  if (branch.isolatedNetwork && branch.networkId && !stillUsed) {
    try {
      await client.network.remove(branch.networkId as NetworkId);
    } catch {
      // ignore if already removed or still attached to a Point/VM
    }
  }

  // Clean up per-branch secret from virtax Secret Store if one was allocated.
  if (branch.secretStoreId && branch.secretName && client.secret?.remove) {
    try {
      await client.secret.remove({ store: branch.secretStoreId as StoreId, name: branch.secretName });
    } catch {
      // ignore if missing
    }
  }
}

export { GiB, MiB };

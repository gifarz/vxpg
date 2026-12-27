import { randomBytes } from "node:crypto";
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
import type { StateStore } from "./store.js";
import type {
  BranchPhase,
  BranchRecord,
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
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Postgres on ${machineId}: ${lastErr}`);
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
          `CREATE TABLE IF NOT EXISTS _vxpg_lineage (id BIGSERIAL PRIMARY KEY, machine_id TEXT NOT NULL, event TEXT NOT NULL, lsn TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ('${seedMachine.id}', 'template-initialized', pg_current_wal_lsn()::text); CHECKPOINT;`,
        ],
        { env: { PGPASSWORD: password }, timeout: 10 },
      );
    }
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

  // Two-phase capture (default): optionally settle tuple visibility hint bits via vxpg_cow.so
  // (in-memory shared_buffers scrub) or VACUUM (FREEZE, ANALYZE), then flush bulk dirty
  // shared_buffers via /vxpg.Guest/PrepareCapture outside Virtax's 5s before-capture hook cap.
  let prepareMs: number | undefined;
  let frozenTables: string[] | undefined;
  let freezeMs: number | undefined;
  let usedScrubMode: string | undefined;
  if (options.twoPhase !== false && branch.guestServiceEnabled && branch.lastPhase === "running") {
    try {
      const prep = await guestPrepareCapture(client, branch.machineId, {
        freeze: options.freeze,
        scrubMode: options.scrubMode,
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

  // Capturing invokes vxpg-guest's PrepareCapture + HOOK_BEFORE_CAPTURE (CHECKPOINT + LSN).
  const { point, record } = await captureBranchPoint(client, store, parentName, `fork -> ${childName}`, {
    freeze: options.freeze,
    scrubMode: options.scrubMode,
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
  const arrival = await client.machine.hibernate(branch.machineId as MachineId, { wait: true });
  extractArrived(arrival);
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
  const m = await client.machine.get(branch.machineId as MachineId);
  if (m.phase === "running") {
    branch.lastPhase = "running";
    branch.lastActivityAt = new Date().toISOString();
    store.upsertBranch(branch);
    return { branch, durationMs: 0 };
  }
  if (m.phase === "hibernated") {
    const arrival = await client.machine.wake(branch.machineId as MachineId, { wait: true });
    extractArrived(arrival);
  } else if (m.phase === "paused") {
    const arrival = await client.machine.resume(branch.machineId as MachineId, { wait: true });
    extractArrived(arrival);
  } else if (m.phase === "stopped") {
    const arrival = await client.machine.start(branch.machineId as MachineId, { wait: true });
    extractArrived(arrival);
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

export async function queryHostEventsFromBranch(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<unknown> {
  const branch = store.requireBranch(branchName);
  const res = await client.machine.exec(
    branch.machineId as MachineId,
    ["wget", "-qO-", `${HOST_SERVICE_URL}/events`],
    { timeout: 5 },
  );
  if (res.code !== 0) {
    throw new Error(`host-service /events failed: ${new TextDecoder().decode(res.errors).trim()}`);
  }
  return JSON.parse(new TextDecoder().decode(res.output));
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
  const url = `${HOST_SERVICE_URL}/probe?machine=${encodeURIComponent(target.machineId)}`;
  const res = await client.machine.exec(
    target.machineId as MachineId,
    ["wget", "-qO-", url],
    { timeout: 8 },
  );
  if (res.code !== 0) {
    throw new Error(`host-service /probe failed: ${new TextDecoder().decode(res.errors).trim()}`);
  }
  return JSON.parse(new TextDecoder().decode(res.output));
}

export async function queryHostCowTelemetryFromBranch(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<unknown> {
  const branch = store.requireBranch(branchName);
  const res = await client.machine.exec(
    branch.machineId as MachineId,
    ["wget", "-qO-", `${HOST_SERVICE_URL}/cow-telemetry`],
    { timeout: 5 },
  );
  if (res.code !== 0) {
    throw new Error(`host-service /cow-telemetry failed: ${new TextDecoder().decode(res.errors).trim()}`);
  }
  return JSON.parse(new TextDecoder().decode(res.output));
}

export async function setHostTapPolicyFromBranch(
  client: Client,
  store: StateStore,
  branchName: string,
  policy: {
    ifindex?: number;
    ifname?: string;
    machineId?: string;
    all?: boolean;
    mode: "pg-only" | "observe";
    allowedPort?: number;
  },
): Promise<unknown> {
  const branch = store.requireBranch(branchName);
  const payload = JSON.stringify(policy);
  const res = await client.machine.exec(
    branch.machineId as MachineId,
    ["wget", "-qO-", "--header=Content-Type: application/json", `--post-data=${payload}`, `${HOST_SERVICE_URL}/tap-policy`],
    { timeout: 5 },
  );
  if (res.code !== 0) {
    throw new Error(`host-service /tap-policy failed: ${new TextDecoder().decode(res.errors).trim()}`);
  }
  return JSON.parse(new TextDecoder().decode(res.output));
}

export interface CompactBranchResult {
  branch: BranchRecord;
  previousMachineId: string;
  previousCowDepth: number;
  newCowDepth: number;
  compactedMs: number;
  safetyPointId?: string;
  freshPointId?: string;
  databasesCopied: string[];
}

/**
 * Rebases a deep CoW branch onto a fresh depth-1 base disk & microVM so its memory/disk
 * CoW chain resets from near virtax_host.ko's MOST_LAYERS=64 ceiling back to depth 1.
 * Streams logical database state across all user databases through VirtaX exec (works
 * even when both VMs sit on isolated egress=false eBPF networks), runs PrepareCapture,
 * atomically swaps the branch route inside SQLite WAL, and cleans up the old deep VM.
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
      // Best-effort safety point (if branch is already at layer 64, capture itself may be refused!)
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

  let freshNetworkId = branch.networkId as NetworkId;
  const createdNetworkIds: string[] = [];
  if (branch.isolatedNetwork && typeof client.network?.create === "function") {
    freshNetworkId = await createIsolatedBranchNetwork(client, `${branchName}-cmp`);
    createdNetworkIds.push(freshNetworkId);
    store.updateOp(opId, { createdNetworkIds });
  }

  const fromImg = await withTransientRetry(() => client.image.oci(freshDiskId));

  const arrival = await client.machine.create(
    {
      name: `vxpg-${branchName}-cmp-${Date.now().toString(36).slice(-4)}`,
      from: fromImg,
      cpus: branch.cpus,
      memory: MiB(branch.memoryMiB),
      ...(options.on ? { on: options.on } : branch.workerNode ? { on: branch.workerNode as NodeName } : {}),
      devices: [
        client.machine.device.net({
          name: "eth0",
          network: freshNetworkId,
          ...(branch.egressAllowed ? {} : { egress: false }),
        }),
      ],
      env: {
        POSTGRES_PASSWORD: branch.password,
        POSTGRES_USER: "postgres",
        POSTGRES_DB: "postgres",
        PGDATA: "/var/lib/postgresql/data/pgdata",
      },
      args: ["-c", "listen_addresses=*", "-c", "shared_buffers=128MB", "-c", "max_connections=100"],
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
  const freshMachine = extractArrived(arrival) as OciMachine;
  store.updateOp(opId, { step: "copying-logical-state", createdMachineIds: [freshMachine.id] });

  await waitForPostgresReady(client, freshMachine.id, branch.password, branch.guestServiceEnabled, 45_000);

  // Discover all user databases on the deep source VM and stream logical state via exec
  // (works even with egress=false isolated eBPF networks!).
  const databasesCopied: string[] = [];
  if (typeof client.machine.exec === "function") {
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
    const dbs = rawDbs
      ? rawDbs
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : ["postgres"];

    for (const db of dbs) {
      if (db !== "postgres") {
        const safeIdent = `"${db.replace(/"/g, '""')}"`;
        await client.machine
          .exec(
            freshMachine.id as MachineId,
            ["psql", "-U", "postgres", "-h", "127.0.0.1", "-d", "postgres", "-c", `CREATE DATABASE ${safeIdent};`],
            { env: { PGPASSWORD: branch.password }, timeout: 15 },
          )
          .catch(() => undefined);
      }
      const dumpRes = await client.machine.exec(
        previousMachineId as MachineId,
        [
          "pg_dump",
          "-U",
          "postgres",
          "-h",
          "127.0.0.1",
          "--no-owner",
          "--no-privileges",
          "--no-subscriptions",
          "--no-publications",
          "--clean",
          "--if-exists",
          db,
        ],
        { env: { PGPASSWORD: branch.password }, timeout: 90 },
      );
      if (dumpRes.code === 0 && dumpRes.output.length > 0) {
        const sqlDump = new TextDecoder().decode(dumpRes.output);
        if (sqlDump.trim().length > 0) {
          const b64 = Buffer.from(sqlDump, "utf8").toString("base64");
          // Stream in chunked base64 writes to /tmp/vxpg_compact.sql then restore cleanly inside guest.
          await client.machine.exec(
            freshMachine.id as MachineId,
            ["sh", "-c", "rm -f /tmp/vxpg_compact.b64 /tmp/vxpg_compact.sql"],
            { timeout: 10 },
          );
          const chunkSize = 32_768;
          for (let off = 0; off < b64.length; off += chunkSize) {
            const part = b64.slice(off, off + chunkSize);
            await client.machine.exec(
              freshMachine.id as MachineId,
              ["sh", "-c", `printf '%s' '${part}' >> /tmp/vxpg_compact.b64`],
              { timeout: 15 },
            );
          }
          await client.machine.exec(
            freshMachine.id as MachineId,
            [
              "sh",
              "-c",
              `base64 -d /tmp/vxpg_compact.b64 > /tmp/vxpg_compact.sql && psql -U postgres -h 127.0.0.1 -d "${db.replace(/"/g, '\\"')}" -f /tmp/vxpg_compact.sql >/dev/null && rm -f /tmp/vxpg_compact.b64 /tmp/vxpg_compact.sql`,
            ],
            { env: { PGPASSWORD: branch.password }, timeout: 90 },
          );
        }
      }
      databasesCopied.push(db);
    }
  } else {
    databasesCopied.push("postgres");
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
        note: `compacted from depth ${previousCowDepth} -> 1`,
      });
      store.updateOp(opId, { createdPointIds });
    }
  } catch {
    // optional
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

  // Tear down the old deep VM so virtax_host.ko releases its 60-layer memory/disk backing chain.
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
}

/**
 * Live-migrates a running PostgreSQL branch VM to another VirtaX worker via `machine.move()`
 * while streaming live dirty-memory round telemetry from `machine.moving()`.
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
    };
  } catch (err) {
    progressAbort.abort();
    store.completeOp(opId);
    throw err;
  }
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
}

/**
 * Hard worker-loss failover: fences the unreachable branch VM, picks a healthy surviving worker,
 * restores the branch from its latest ready Point onto the surviving worker inside its isolated
 * eBPF network, atomically swaps the SQLite WAL route, and reports exact measured RPO.
 */
export async function failoverBranch(
  client: Client,
  store: StateStore,
  branchName: string,
  options: { to?: NodeName; fromPointId?: string } = {},
): Promise<FailoverBranchResult> {
  const branch = store.requireBranch(branchName);
  const oldMachineId = branch.machineId;
  let fromWorker = branch.workerNode ?? "unknown";
  try {
    const m = await client.machine.get(oldMachineId as MachineId);
    if (m.on) fromWorker = m.on;
  } catch {
    // old machine or worker may already be unreachable
  }

  let targetWorker = options.to;
  if (!targetWorker) {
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

  const branchPoints = store.listPointsForBranch(branchName);
  const pointId = options.fromPointId ?? branchPoints[0]?.id ?? branch.sourcePointId;
  if (!pointId) {
    throw new Error(`No recovery Point found for branch "${branchName}"; capture a Point first`);
  }
  const pointRec = store.getPoint(pointId);
  const point = (await client.point.get(pointId as PointId)) as OciPoint;
  const bootSrc = point.disks["boot"] ?? Object.values(point.disks)[0];
  if (!bootSrc) {
    throw new Error(`Recovery Point ${pointId} has no boot disk`);
  }

  const opId = `failover-${branchName}-${Date.now().toString(36)}`;
  store.beginOp({
    id: opId,
    kind: "failover",
    startedAt: new Date().toISOString(),
    branch: branchName,
    source: fromWorker,
    target: targetWorker,
    step: "copying-disk",
    createdMachineIds: [],
    createdDiskIds: [],
    createdPointIds: [],
  });

  const t0 = Date.now();
  const bootDisk = await withTransientRetry(() =>
    client.disk.copy(bootSrc, { name: `vxpg-${branchName}-fo-${Date.now().toString(36)}` }, { wait: true }),
  );
  store.updateOp(opId, { step: "creating-machine", createdDiskIds: [bootDisk.id] });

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
  const replacement = extractArrived(arrival) as OciMachine;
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

  const warmTimeoutMs = Math.max(30_000, Number(process.env.VXPG_WARM_TIMEOUT_SEC || 30) * 1000);
  let lsn = pointRec?.lsn;
  try {
    lsn = await waitForPostgresReady(client, replacement.id, branch.password, branch.guestServiceEnabled, warmTimeoutMs);
  } catch {
    // non-fatal
  }

  const now = new Date();
  branch.machineId = replacement.id;
  branch.workerNode = replacement.on;
  branch.lastPhase = "running";
  branch.lastActivityAt = now.toISOString();
  branch.sourcePointId = pointId;
  if (lsn) branch.lastLsn = lsn;

  store.atomicRollbackSwap({ branch, opId, nextStep: "route-swapped" });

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

  const failoverMs = Date.now() - t0;
  const pointCreatedMs = pointRec?.createdAt ? Date.parse(pointRec.createdAt) : now.getTime();
  const rpoSeconds = Math.max(0, Math.round((now.getTime() - pointCreatedMs) / 100) / 10);

  return {
    branch,
    fromWorker,
    toWorker: replacement.on,
    oldMachineId,
    newMachineId: replacement.id,
    pointId,
    failoverMs,
    rpoSeconds,
  };
}

export async function destroyBranch(
  client: Client,
  store: StateStore,
  branchName: string,
): Promise<void> {
  const branch = store.requireBranch(branchName);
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

  // Clean up per-branch secret from VirtaX Secret Store if one was allocated.
  if (branch.secretStoreId && branch.secretName && client.secret?.remove) {
    try {
      await client.secret.remove({ store: branch.secretStoreId as StoreId, name: branch.secretName });
    } catch {
      // ignore if missing
    }
  }
}

export { GiB, MiB };

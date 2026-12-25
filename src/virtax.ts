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
  type OciMachine,
  type OciPoint,
  type PointId,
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

export const DEFAULT_PG_IMAGE = "docker.io/library/postgres:17-alpine";
export const DEFAULT_PG_PASSWORD = "vxpg";
export const DEFAULT_NETWORK_NAME = "vxpg-net";
export const DEFAULT_TEMPLATE_POINT_NAME = "vxpg-pg17-template";
export const HOST_SERVICE_URL = "http://169.254.169.254";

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
  timeoutMs = 90_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      if (useGuestService) {
        const st = await guestStatus(client, machineId);
        if (st.pgReady) return st.lsn;
        lastErr = "guest reports pgReady=false";
      } else {
        const res = await client.machine.exec(
          machineId,
          ["psql", "-U", "postgres", "-h", "127.0.0.1", "-tAc", "SELECT pg_current_wal_lsn()::text"],
          { env: { PGPASSWORD: password }, timeout: 5 },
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

  const t0 = Date.now();
  const baseImg = await client.image.oci(imageRef, { name: "vxpg-pg17-base" });
  const seedName = `vxpg-seed-${Date.now().toString(36)}`;
  const seedDisk = await client.disk.copy(baseImg.disk, { name: `${seedName}-boot` }, { wait: true });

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

  try {
    await waitForPostgresReady(client, seedMachine.id, password, guestEnabled, 120_000);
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
    const point = await client.machine.capture(
      seedMachine,
      { name: DEFAULT_TEMPLATE_POINT_NAME, tags: ["vxpg", "template"] },
      { wait: true },
    );
    const captureMs = Date.now() - c0;

    let pinned = false;
    try {
      await client.point.pin(point.id);
      pinned = true;
    } catch {
      pinned = false;
    }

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
  options: { autoHibernateSec?: number } = {},
): Promise<BranchRecord> {
  if (store.getBranch(name)) {
    throw new Error(`Branch "${name}" already exists`);
  }
  const tpl = store.getTemplate();
  if (!tpl) {
    throw new Error('No warm template found. Run "vxpg init" first.');
  }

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
      devices: [client.machine.device.net({ name: "eth0", network: tpl.networkId as NetworkId })],
      labels: { "vxpg.branch": name, "vxpg.parent": "__template__" },
      tags: ["vxpg", "branch"],
    },
    { wait: true },
  );
  const machine = extractArrived(arrival) as OciMachine;
  const bootMs = Date.now() - t0;

  if (tpl.guestServiceEnabled) {
    try {
      await client.machine.configureService(machine.id, GUEST_SERVICE_NAME, {
        password: tpl.password,
        hostServiceUrl: HOST_SERVICE_URL,
        branchName: name,
      });
    } catch {
      // non-fatal
    }
  }

  let lsn: string | undefined;
  try {
    lsn = await waitForPostgresReady(client, machine.id, tpl.password, tpl.guestServiceEnabled, 30_000);
  } catch {
    // will surface via status
  }

  const now = new Date().toISOString();
  const branch: BranchRecord = {
    name,
    machineId: machine.id,
    networkId: tpl.networkId,
    parentBranch: null,
    sourcePointId: tpl.pointId,
    cpus: tpl.cpus,
    memoryMiB: tpl.memoryMiB,
    autoHibernateSec: options.autoHibernateSec ?? 120,
    createdAt: now,
    lastPhase: "running",
    lastActivityAt: now,
    lastLsn: lsn,
    bootMs,
    password: tpl.password,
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
  options: { twoPhase?: boolean } = {},
): Promise<{ point: OciPoint; record: PointRecord; prepareMs?: number }> {
  const branch = store.requireBranch(branchName);

  // Two-phase capture (default): flush bulk dirty shared_buffers via /vxpg.Guest/PrepareCapture
  // outside Virtax's 5s before-capture hook cap so HOOK_BEFORE_CAPTURE only flushes tiny delta WAL.
  let prepareMs: number | undefined;
  if (options.twoPhase !== false && branch.guestServiceEnabled && branch.lastPhase === "running") {
    try {
      const prep = await guestPrepareCapture(client, branch.machineId);
      if (prep.ok) {
        prepareMs = Math.round(prep.durationMs);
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

  const record: PointRecord = {
    id: point.id,
    name: pointName,
    branchName,
    parentMachineId: branch.machineId,
    bootDiskId,
    createdAt: new Date().toISOString(),
    ...(prepareMs !== undefined ? { prepareMs } : {}),
    captureMs,
    lsn,
    note,
  };
  store.addPoint(record);
  if (lsn) {
    branch.lastLsn = lsn;
    store.upsertBranch(branch);
  }
  return { point, record, prepareMs };
}

export async function forkBranch(
  client: Client,
  store: StateStore,
  parentName: string,
  childName: string,
  options: { autoHibernateSec?: number } = {},
): Promise<{ branch: BranchRecord; point: PointRecord }> {
  if (store.getBranch(childName)) {
    throw new Error(`Branch "${childName}" already exists`);
  }
  const parent = store.requireBranch(parentName);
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
  });

  // Capturing invokes vxpg-guest's HOOK_BEFORE_CAPTURE (CHECKPOINT + LSN).
  const { point, record } = await captureBranchPoint(client, store, parentName, `fork -> ${childName}`);
  store.updateOp(opId, { step: "copying-disk", createdPointIds: [point.id] });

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
      devices: [client.machine.device.net({ name: "eth0", network: parent.networkId as NetworkId })],
      labels: { "vxpg.branch": childName, "vxpg.parent": parentName },
      tags: ["vxpg", "branch"],
    },
    { wait: true },
  );
  const childMachine = extractArrived(arrival) as OciMachine;
  store.updateOp(opId, { step: "waiting-ready", createdMachineIds: [childMachine.id] });
  const forkMs = Date.now() - t0;

  if (parent.guestServiceEnabled) {
    try {
      await client.machine.configureService(childMachine.id, GUEST_SERVICE_NAME, {
        password: parent.password,
        hostServiceUrl: HOST_SERVICE_URL,
        branchName: childName,
      });
    } catch {
      // non-fatal
    }
  }

  let lsn: string | undefined;
  try {
    lsn = await waitForPostgresReady(client, childMachine.id, parent.password, parent.guestServiceEnabled, 20_000);
  } catch {
    lsn = record.lsn;
  }

  const now = new Date().toISOString();
  const branch: BranchRecord = {
    name: childName,
    machineId: childMachine.id,
    networkId: parent.networkId,
    parentBranch: parentName,
    sourcePointId: point.id,
    cpus: parent.cpus,
    memoryMiB: parent.memoryMiB,
    autoHibernateSec: options.autoHibernateSec ?? parent.autoHibernateSec,
    createdAt: now,
    lastPhase: "running",
    lastActivityAt: now,
    lastLsn: lsn,
    captureMs: record.captureMs,
    forkMs,
    password: parent.password,
    guestServiceEnabled: parent.guestServiceEnabled,
  };
  store.upsertBranch(branch);
  store.completeOp(opId);
  return { branch, point: record };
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
      devices: [client.machine.device.net({ name: "eth0", network: branch.networkId as NetworkId })],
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

  // Update state first so the proxy routes new connections to the rolled-back machine.
  branch.machineId = replacement.id;
  branch.lastPhase = "running";
  branch.lastActivityAt = new Date().toISOString();
  branch.sourcePointId = resolvedPointId;
  store.upsertBranch(branch);
  store.updateOp(opId, { step: "route-swapped" });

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
}

export { GiB, MiB };

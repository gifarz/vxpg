import { randomBytes } from "node:crypto";
import { GiB, MiB, type Client, type DiskId, type NetworkId, type NodeName, type OciMachine, type StoreId } from "virtax";
import { ensureNetwork, ensureSecretStore, extractArrived } from "./virtax.js";

export const DEFAULT_CONTROLPLANE_IMAGE = "ghcr.io/gifarz/vxpg/controlplane:latest";

export interface DeployControlPlaneOptions {
  name?: string;
  image?: string;
  cpus?: number;
  memoryMiB?: number;
  ledgerDiskGiB?: number;
  virtaxApi: string;
  virtaxApiKey: string;
  apiToken?: string;
  enableSqlConsole?: boolean;
  hostname?: string;
  wakes?: boolean;
  publicPortRange?: string;
  on?: NodeName;
}

export interface DeployControlPlaneResult {
  machineId: string;
  machineName: string;
  workerNode: string;
  networkId: string;
  ledgerDiskId: string;
  secretStoreId: string;
  apiToken: string;
  pgPort: number;
  uiPort: number;
  ingressHost?: { id: string; hostname: string; wakes: boolean };
  publicPgPort?: { id: string; address: string; port: number };
}

/**
 * Deploys vxpg itself as a cluster-native VirtaX App:
 * - Detached CoW VirtaX Disk mounted at /var/lib/vxpg for crash-atomic SQLite WAL state
 * - VIRTAX_API_KEY and VXPG_API_TOKEN stored in VirtaX Secret Stores (never plaintext in env)
 * - Optional VirtaX Ingress Host (with --wakes) and Public TCP Port for external Postgres clients
 */
export async function deployControlPlane(
  client: Client,
  options: DeployControlPlaneOptions,
): Promise<DeployControlPlaneResult> {
  const name = options.name ?? "vxpg-controlplane";
  const imageRef = options.image ?? DEFAULT_CONTROLPLANE_IMAGE;
  const cpus = options.cpus ?? 1;
  const memoryMiB = options.memoryMiB ?? 512;
  const ledgerDiskGiB = options.ledgerDiskGiB ?? 1;
  const apiToken = options.apiToken ?? `vxpg_tok_${randomBytes(18).toString("base64url")}`;

  const networkId = await ensureNetwork(client, "vxpg-controlplane-net");
  const secretStoreId = await ensureSecretStore(client);
  if (!secretStoreId) {
    throw new Error("VirtaX Secret Store API is unavailable on this cluster");
  }

  const apiKeySecretName = `${name.replace(/[^a-zA-Z0-9_-]/g, "_")}_virtax_api_key`;
  const uiTokenSecretName = `${name.replace(/[^a-zA-Z0-9_-]/g, "_")}_api_token`;
  await client.secret.set(secretStoreId as StoreId, apiKeySecretName, options.virtaxApiKey);
  await client.secret.set(secretStoreId as StoreId, uiTokenSecretName, apiToken);

  // Reuse or create detached VirtaX Disk for persistent SQLite WAL ledger
  const ledgerDiskName = `${name}-ledger`;
  let ledgerDiskId: DiskId;
  const existingDisks = await client.disk.list({ name: ledgerDiskName });
  if (existingDisks.length > 0) {
    ledgerDiskId = existingDisks[0]!.id;
  } else {
    const createdDisk = await client.disk.create({
      name: ledgerDiskName,
      size: GiB(ledgerDiskGiB),
      tags: ["vxpg", "controlplane-ledger"],
    });
    ledgerDiskId = createdDisk.id;
  }

  const baseImg = await client.image.oci(imageRef, { name: `${name}-img` });
  const bootDisk = await client.disk.copy(baseImg.disk, { name: `${name}-boot-${Date.now().toString(36)}` }, { wait: true });

  const args = ["proxy", "--host", "0.0.0.0", "--ui-host", "0.0.0.0", "--port", "5432", "--ui-port", "7543"];
  if (options.enableSqlConsole) args.push("--enable-sql-console");

  const arrival = await client.machine.create(
    {
      name,
      from: await client.image.oci(bootDisk.id),
      ...(options.on ? { on: options.on } : {}),
      cpus,
      memory: MiB(memoryMiB),
      whenItEnds: "restart-on-failure",
      args,
      devices: [
        client.machine.device.net({ name: "eth0", network: networkId as NetworkId, egress: true }),
        client.machine.device.block({ name: "ledger", disk: ledgerDiskId, mountAt: "/var/lib/vxpg" }),
      ],
      env: {
        VXPG_STATE_DIR: "/var/lib/vxpg",
        VIRTAX_API: options.virtaxApi,
        VIRTAX_API_KEY: client.secret.ref(secretStoreId as StoreId, apiKeySecretName),
        VXPG_API_TOKEN: client.secret.ref(secretStoreId as StoreId, uiTokenSecretName),
      },
      labels: { "vxpg.role": "controlplane" },
      tags: ["vxpg", "controlplane"],
    },
    { wait: true },
  );
  const machine = extractArrived(arrival) as OciMachine;

  let ingressHost: { id: string; hostname: string; wakes: boolean } | undefined;
  if (options.hostname && client.host?.create) {
    const h = await client.host.create({
      name: `${name}-ui`,
      hostname: options.hostname,
      mode: "http",
      to: { machine: machine.id, port: 7543 },
      wakes: options.wakes !== false,
      tags: ["vxpg", "controlplane"],
    });
    ingressHost = { id: h.id, hostname: h.hostname, wakes: h.wakes };
  }

  let publicPgPort: { id: string; address: string; port: number } | undefined;
  if (options.publicPortRange && client.port?.allocate) {
    const p = await client.port.allocate({
      name: `${name}-pg`,
      range: options.publicPortRange,
      protocol: "tcp",
      to: { machine: machine.id, net: "eth0", port: 5432 },
      tags: ["vxpg", "controlplane"],
    });
    publicPgPort = { id: p.id, address: p.address, port: p.port };
  }

  return {
    machineId: machine.id,
    machineName: machine.name ?? name,
    workerNode: machine.on,
    networkId,
    ledgerDiskId,
    secretStoreId,
    apiToken,
    pgPort: 5432,
    uiPort: 7543,
    ingressHost,
    publicPgPort,
  };
}

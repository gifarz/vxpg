import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import type { Client } from "virtax";
import { GUEST_SERVICE_NAME } from "./guest-rpc.js";

const execFileAsync = promisify(execFile);

export interface EvidenceProvenance {
  commit: string;
  serviceImagesTag: string;
  serviceImages: {
    guest?: string;
    host?: string;
  };
  environment: string;
}

function extractImageRef(entry: unknown): string | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const obj = entry as Record<string, unknown>;
  for (const key of ["image", "ref", "imageRef", "oci"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function extractImageTag(ref?: string): string | undefined {
  if (!ref) return undefined;
  const noDigest = ref.split("@")[0] ?? ref;
  const lastSlash = noDigest.lastIndexOf("/");
  const lastColon = noDigest.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return noDigest.slice(lastColon + 1);
  }
  return undefined;
}

export async function collectProvenance(client: Client): Promise<EvidenceProvenance> {
  let commit = process.env.VXPG_COMMIT?.trim() || "";
  if (!commit) {
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { timeout: 5_000 });
      commit = stdout.trim();
    } catch {
      commit = "unknown";
    }
  }

  let guestImg: string | undefined;
  let hostImg: string | undefined;
  try {
    const guests = await client.guestService.list();
    const match = guests.find((g) => g.name === GUEST_SERVICE_NAME);
    guestImg = extractImageRef(match);
  } catch {
    // non-fatal
  }
  try {
    const hosts = await client.hostService.list();
    const match = hosts.find((h) => h.name === "vxpg-host");
    hostImg = extractImageRef(match);
  } catch {
    // non-fatal
  }

  const serviceImagesTag =
    process.env.VXPG_SERVICE_TAG?.trim() ||
    extractImageTag(guestImg) ||
    extractImageTag(hostImg) ||
    "unknown";

  const memGiB = Math.round((os.totalmem() / (1024 * 1024 * 1024)) * 10) / 10;
  const environment =
    process.env.VXPG_ENVIRONMENT?.trim() ||
    `${os.hostname()} (${os.cpus().length} vCPU / ${memGiB} GiB, ${os.platform()} ${os.release()} ${os.arch()})`;

  return {
    commit,
    serviceImagesTag,
    serviceImages: {
      ...(guestImg ? { guest: guestImg } : {}),
      ...(hostImg ? { host: hostImg } : {}),
    },
    environment,
  };
}

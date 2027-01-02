import { gunzipSync } from "node:zlib";
import type { Client, MachineId } from "virtax";
import type { GuestMetricsResponse, GuestQueryResponse, GuestStatusResponse } from "./types.js";

export const GUEST_SERVICE_NAME = "vxpg-guest";

// Encode protobuf field 1 (string/bytes, wire type 2) with varint length.
export function encodeField1String(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const len: number[] = [];
  for (let left = bytes.length; ; left >>>= 7) {
    if (left < 0x80) {
      len.push(left);
      break;
    }
    len.push((left & 0x7f) | 0x80);
  }
  const out = new Uint8Array(1 + len.length + bytes.length);
  out[0] = 0x0a;
  out.set(len, 1);
  out.set(bytes, 1 + len.length);
  return out;
}

export function decodeField1String(msg: Uint8Array): string {
  if (msg.length === 0) return "";
  let at = 0;
  while (at < msg.length) {
    let tag = 0;
    for (let shift = 0; ; shift += 7) {
      const b = msg[at++];
      if (b === undefined) return "";
      tag |= (b & 0x7f) << shift;
      if (b < 0x80) break;
    }
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 2) {
      let length = 0;
      for (let shift = 0; ; shift += 7) {
        const b = msg[at++];
        if (b === undefined) return "";
        length |= (b & 0x7f) << shift;
        if (b < 0x80) break;
      }
      const slice = msg.subarray(at, at + length);
      at += length;
      if (fieldNum === 1) {
        return new TextDecoder().decode(slice);
      }
    } else if (wireType === 0) {
      while (at < msg.length && (msg[at++]! & 0x80) !== 0) {
        // skip varint
      }
    } else {
      break;
    }
  }
  return "";
}

export async function guestStatus(
  client: Client,
  machineId: string,
): Promise<GuestStatusResponse> {
  const answer = await client.machine
    .service(machineId as MachineId, GUEST_SERVICE_NAME)
    .unary("/vxpg.Guest/Status", new Uint8Array(0));
  const json = decodeField1String(answer);
  const parsed = JSON.parse(json) as GuestStatusResponse;
  parsed.via = "guest-service";
  return parsed;
}

export async function guestQuery(
  client: Client,
  machineId: string,
  sql: string,
  database = "postgres",
): Promise<GuestQueryResponse> {
  const req = encodeField1String(JSON.stringify({ sql, database }));
  const answer = await client.machine
    .service(machineId as MachineId, GUEST_SERVICE_NAME)
    .unary("/vxpg.Guest/Query", req);
  const json = decodeField1String(answer);
  return JSON.parse(json) as GuestQueryResponse;
}

export async function guestMetrics(
  client: Client,
  machineId: string,
  options: { includeGpa?: boolean; database?: string } = {},
): Promise<GuestMetricsResponse> {
  const payload =
    options.includeGpa || options.database
      ? encodeField1String(JSON.stringify(options))
      : new Uint8Array(0);
  const answer = await client.machine
    .service(machineId as MachineId, GUEST_SERVICE_NAME)
    .unary("/vxpg.Guest/Metrics", payload);
  const json = decodeField1String(answer);
  const parsed = JSON.parse(json) as GuestMetricsResponse & { sharedBufferGpaGz?: string };
  if (!parsed.sharedBufferGpa && typeof parsed.sharedBufferGpaGz === "string" && parsed.sharedBufferGpaGz.length > 0) {
    const raw = gunzipSync(Buffer.from(parsed.sharedBufferGpaGz, "base64")).toString("utf8");
    parsed.sharedBufferGpa = JSON.parse(raw) as GuestMetricsResponse["sharedBufferGpa"];
    delete parsed.sharedBufferGpaGz;
  }
  if (!parsed.tables) parsed.tables = [];
  return parsed;
}

export interface CowScrubResult {
  mode: string;
  databasesScrubbed?: string[];
  buffersScanned?: number;
  heapBuffersScanned?: number;
  alreadyAllVisiblePages?: number;
  sharedCatalogBuffersScanned?: number;
  sharedCatalogBuffersDirtied?: number;
  buffersDirtied?: number;
  buffersSkippedEvicted?: number;
  buffersSkippedRewrite?: number;
  sharedBlksRead?: number;
  heapSharedBlksRead?: number;
  vmSharedBlksRead?: number;
  tuplesHinted?: number;
  visibilityMapPagesSet?: number;
  heapPagesPruned?: number;
  relallvisibleUpdates?: number;
  indexPagesScanned?: number;
  indexTuplesHinted?: number;
  postingListsHinted?: number;
  relationsVisited?: number;
  elapsedMs?: number;
  shmemActive?: boolean;
}

export interface GuestPrepareCaptureOptions {
  freeze?: boolean;
  scrubMode?: "auto" | "extension" | "vacuum" | "none";
  tables?: string[];
  timeoutSec?: number;
}

export interface GuestPrepareCaptureResponse {
  ok: boolean;
  machineId: string;
  lsn: string;
  durationMs: number;
  freeze?: boolean;
  scrubMode?: string;
  cowScrub?: CowScrubResult;
  frozenTables?: string[];
  freezeDurationMs?: number;
  checkpointDurationMs?: number;
  error?: string;
}

export async function guestPrepareCapture(
  client: Client,
  machineId: string,
  options: GuestPrepareCaptureOptions = {},
): Promise<GuestPrepareCaptureResponse> {
  const payload =
    options.freeze || options.scrubMode || options.tables?.length || options.timeoutSec
      ? encodeField1String(JSON.stringify(options))
      : new Uint8Array(0);
  const answer = await client.machine
    .service(machineId as MachineId, GUEST_SERVICE_NAME)
    .unary("/vxpg.Guest/PrepareCapture", payload);
  const json = decodeField1String(answer);
  return JSON.parse(json) as GuestPrepareCaptureResponse;
}

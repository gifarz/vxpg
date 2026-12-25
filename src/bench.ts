import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MiB, type Client, type DiskId, type NetworkId, type OciMachine, type OciPoint, type PointId } from "virtax";
import type { StateStore } from "./store.js";
import {
  DEFAULT_PG_IMAGE,
  DEFAULT_PG_PASSWORD,
  ensureBaseTemplate,
  ensureNetwork,
  extractArrived,
  hasGuestService,
  HOST_SERVICE_URL,
  waitForPostgresReady,
} from "./virtax.js";
import { GUEST_SERVICE_NAME } from "./guest-rpc.js";
import { collectProvenance } from "./provenance.js";
import { startProxy } from "./proxy.js";
import type { BenchmarkMetric, BenchmarkReport } from "./types.js";

const execFileAsync = promisify(execFile);

function stats(label: string, runsMs: number[], notes?: string): BenchmarkMetric {
  const sorted = [...runsMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
  return {
    label,
    runsMs: runsMs.map((v) => Math.round(v)),
    medianMs: Math.round(medianMs),
    minMs: Math.round(sorted[0]!),
    maxMs: Math.round(sorted[sorted.length - 1]!),
    notes,
  };
}

export async function runBenchmarks(
  client: Client,
  store: StateStore,
  runs = 3,
): Promise<BenchmarkReport> {
  const ver = await client.cluster.version();
  const provenance = await collectProvenance(client);
  const { template } = await ensureBaseTemplate(client, store);
  const netId = (template.networkId || (await ensureNetwork(client))) as NetworkId;
  const guestEnabled = await hasGuestService(client);
  const baseImg = await client.image.oci(DEFAULT_PG_IMAGE);

  const coldRuns: number[] = [];
  const tplRuns: number[] = [];
  const captureRuns: number[] = [];
  const forkRuns: number[] = [];
  const hibernateRuns: number[] = [];
  const wakeRuns: number[] = [];
  const wakeOnConnectRuns: number[] = [];

  // 1. Cold OCI boot -> PG ready (from prefetched/cached OCI image, excludes registry pull)
  const coldCount = runs;
  for (let i = 0; i < coldCount; i++) {
    const t0 = Date.now();
    const dsk = await client.disk.copy(baseImg.disk, { name: `bench-cold-${i}-${Date.now().toString(36)}` }, { wait: true });
    const arr = await client.machine.create(
      {
        name: `bench-cold-${i}-${Date.now().toString(36)}`,
        from: await client.image.oci(dsk.id),
        cpus: 1,
        memory: MiB(512),
        devices: [client.machine.device.net({ name: "eth0", network: netId })],
        env: { POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD, PGDATA: "/var/lib/postgresql/data/pgdata" },
        args: ["-c", "listen_addresses=*", "-c", "shared_buffers=64MB"],
        services: guestEnabled
          ? [{ service: GUEST_SERVICE_NAME, config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: `bench-cold-${i}` } }]
          : [],
      },
      { wait: true },
    );
    const m = extractArrived(arr) as OciMachine;
    await waitForPostgresReady(client, m.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
    coldRuns.push(Date.now() - t0);
    await client.machine.stop(m.id, { force: true, wait: true });
    await client.machine.remove(m.id, { disks: "all" });
  }

  // 2. Warm pinned template start -> PG ready
  const tplPoint = (await client.point.get(template.pointId as PointId)) as OciPoint;
  for (let i = 0; i < runs; i++) {
    const t0 = Date.now();
    const dsk = await client.disk.copy(template.pointDiskId as DiskId, { name: `bench-tpl-${i}-${Date.now().toString(36)}` }, { wait: true });
    const arr = await client.machine.create(
      {
        name: `bench-tpl-${i}-${Date.now().toString(36)}`,
        from: await client.image.point(tplPoint, { disk: dsk.id }),
        devices: [client.machine.device.net({ name: "eth0", network: netId })],
      },
      { wait: true },
    );
    const m = extractArrived(arr) as OciMachine;
    await waitForPostgresReady(client, m.id, DEFAULT_PG_PASSWORD, guestEnabled, 30_000);
    tplRuns.push(Date.now() - t0);

    // 3. On last run, keep machine alive to benchmark capture, fork, hibernate, wake, wake-on-connect.
    if (i < runs - 1) {
      await client.machine.stop(m.id, { force: true, wait: true });
      await client.machine.remove(m.id, { disks: "all" });
    } else {
      const benchName = `__bench_${Date.now().toString(36)}`;
      store.upsertBranch({
        name: benchName,
        machineId: m.id,
        networkId: netId,
        parentBranch: null,
        sourcePointId: template.pointId,
        cpus: 1,
        memoryMiB: 512,
        autoHibernateSec: 0,
        createdAt: new Date().toISOString(),
        lastPhase: "running",
        lastActivityAt: new Date().toISOString(),
        password: DEFAULT_PG_PASSWORD,
        guestServiceEnabled: guestEnabled,
      });

      try {
        for (let j = 0; j < runs; j++) {
          const tc0 = Date.now();
          const pt = (await client.machine.capture(m.id, { name: `bench-pt-${j}-${Date.now().toString(36)}` }, { wait: true })) as OciPoint;
          captureRuns.push(Date.now() - tc0);

          const bootId = pt.disks["boot"] ?? Object.values(pt.disks)[0]!;
          const tf0 = Date.now();
          const fdsk = await client.disk.copy(bootId, { name: `bench-fk-${j}-${Date.now().toString(36)}` }, { wait: true });
          const farr = await client.machine.create(
            {
              name: `bench-fk-${j}-${Date.now().toString(36)}`,
              from: await client.image.point(pt, { disk: fdsk.id }),
              devices: [client.machine.device.net({ name: "eth0", network: netId })],
            },
            { wait: true },
          );
          const fm = extractArrived(farr) as OciMachine;
          await waitForPostgresReady(client, fm.id, DEFAULT_PG_PASSWORD, guestEnabled, 20_000);
          forkRuns.push(Date.now() - tf0);

          await client.machine.stop(fm.id, { force: true, wait: true });
          await client.machine.remove(fm.id, { disks: "all" });
          await client.point.remove(pt.id);

          const th0 = Date.now();
          await client.machine.hibernate(m.id, { wait: true });
          hibernateRuns.push(Date.now() - th0);

          const tw0 = Date.now();
          await client.machine.wake(m.id, { wait: true });
          wakeRuns.push(Date.now() - tw0);
        }

        // Measure end-to-end TCP Wake-on-Connect using psql if installed
        let hasPsql = false;
        try {
          await execFileAsync("psql", ["--version"]);
          hasPsql = true;
        } catch {
          hasPsql = false;
        }

        if (hasPsql) {
          const proxy = await startProxy({
            client,
            store,
            pgPort: 0,
            uiPort: 0,
            defaultBranch: benchName,
            reaperIntervalMs: 60_000,
          });
          try {
            for (let j = 0; j < runs; j++) {
              await client.machine.hibernate(m.id, { wait: true });
              const twc0 = Date.now();
              await execFileAsync(
                "psql",
                [`postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${benchName}`, "-tAc", "SELECT 1"],
                { timeout: 20_000 },
              );
              wakeOnConnectRuns.push(Date.now() - twc0);
            }
          } finally {
            await proxy.close();
          }
        }
      } finally {
        try {
          await client.machine.stop(m.id, { force: true, wait: true });
        } catch {
          // ignore
        }
        try {
          await client.machine.remove(m.id, { disks: "all" });
        } catch {
          // ignore
        }
        store.deleteBranch(benchName);
      }
    }
  }

  const metrics: BenchmarkMetric[] = [
    stats("Cold OCI Postgres boot -> ready", coldRuns, "cached OCI image + initdb + WAL startup (excludes registry pull)"),
    stats("Warm pinned template -> ready", tplRuns, "CoW disk copy + memory resume"),
    stats("Live Point capture (CHECKPOINT hook)", captureRuns, "includes HOOK_BEFORE_CAPTURE"),
    stats("Idle template branch fork -> ready", forkRuns, "idle CoW fork + HOOK_AFTER_START_FROM_POINT"),
    stats("Hibernate (CHECKPOINT hook)", hibernateRuns, "includes HOOK_BEFORE_CAPTURE"),
    stats("Wake (API -> running)", wakeRuns, "includes HOOK_AFTER_WAKE"),
  ];
  if (wakeOnConnectRuns.length > 0) {
    metrics.push(stats("Wake-on-Connect (psql SELECT 1)", wakeOnConnectRuns, "hibernated -> TCP proxy -> query result"));
  }

  return {
    timestamp: new Date().toISOString(),
    commit: provenance.commit,
    serviceImagesTag: provenance.serviceImagesTag,
    serviceImages: provenance.serviceImages,
    environment: provenance.environment,
    clusterBuild: ver.build,
    clusterRules: ver.rules,
    image: DEFAULT_PG_IMAGE,
    metrics,
  };
}

export function formatBenchmarkMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push(`| Operation | Median | Min | Max | Notes |`);
  lines.push(`|---|---:|---:|---:|---|`);
  for (const m of report.metrics) {
    lines.push(`| ${m.label} | **${m.medianMs} ms** | ${m.minMs} ms | ${m.maxMs} ms | ${m.notes ?? ""} |`);
  }
  return lines.join("\n");
}

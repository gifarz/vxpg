import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function sha256(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function assert(cond, msg) {
  if (!cond) {
    console.error(`[FAIL] ${msg}`);
    process.exitCode = 1;
  }
}

function verifyBench(path) {
  assert(existsSync(path), `${path}: required benchmark artifact is missing`);
  if (!existsSync(path)) return;
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(Array.isArray(data.metrics) && data.metrics.length >= 6, `${path}: expected >= 6 metrics`);
  for (const m of data.metrics) {
    assert(Array.isArray(m.runsMs) && m.runsMs.length >= 3, `${path} [${m.label}]: expected n>=3, got ${m.runsMs?.length}`);
    const expectedMed = Math.round(median(m.runsMs));
    const expectedMin = Math.min(...m.runsMs);
    const expectedMax = Math.max(...m.runsMs);
    assert(m.medianMs === expectedMed, `${path} [${m.label}]: median ${m.medianMs} != ${expectedMed}`);
    assert(m.minMs === expectedMin, `${path} [${m.label}]: min ${m.minMs} != ${expectedMin}`);
    assert(m.maxMs === expectedMax, `${path} [${m.label}]: max ${m.maxMs} != ${expectedMax}`);
  }
  console.log(`[OK]   ${path} (${data.metrics.length} metrics, n>=3 verified, sha256=${sha256(raw)})`);
}

function verifyProof(path) {
  assert(existsSync(path), `${path}: required proof artifact is missing`);
  if (!existsSync(path)) return;
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);

  // 1. Concurrent writer fork invariants
  const cwf = data.concurrentWriterFork;
  assert(cwf && Array.isArray(cwf.trials) && cwf.trials.length >= 1, `${path}: missing concurrentWriterFork.trials`);
  let totalPassed = 0;
  let totalChecks = 0;
  for (const t of cwf.trials) {
    assert(t.failedTxns === 0, `${path} trial ${t.trial}: failedTxns=${t.failedTxns}`);
    assert(t.committedTxns > 0, `${path} trial ${t.trial}: committedTxns must be > 0`);
    assert(t.parentPostmasterStart === t.forkPostmasterStart, `${path} trial ${t.trial}: postmaster start mismatch`);
    assert(t.parentMachineId !== t.forkMachineId, `${path} trial ${t.trial}: fork machineId matches parent`);
    const p = t.invariants.filter((i) => i.ok).length;
    assert(p === t.invariants.length, `${path} trial ${t.trial}: ${p}/${t.invariants.length} invariants passed`);
    totalPassed += p;
    totalChecks += t.invariants.length;
  }
  assert(cwf.passedChecks === totalPassed && cwf.totalChecks === totalChecks, `${path}: aggregate invariant count mismatch`);
  const expectedForkMed = Math.round(median(cwf.trials.map((t) => t.totalForkReadyMs)));
  assert(cwf.medianForkReadyMs === expectedForkMed, `${path}: medianForkReadyMs mismatch`);

  // 2. Warm shared_buffers continuity
  const wsb = data.warmSharedBuffers;
  assert(wsb && Array.isArray(wsb.pairs) && wsb.pairs.length >= 2, `${path}: missing warmSharedBuffers.pairs`);
  assert(wsb.medianWarmSharedReadBlocks < wsb.medianColdSharedReadBlocks, `${path}: expected fewer warm shared reads`);
  assert(wsb.medianFirstQuerySpeedup > 1, `${path}: expected warm first-query speedup > 1`);

  // 3. CoW memory density
  if (data.cowMemoryDensity) {
    const d = data.cowMemoryDensity;
    assert(d.cowAddedMiB < d.independentAddedMiB, `${path}: CoW memory must be lower than independent`);
    assert(d.memorySavingsPct > 50, `${path}: expected >50% memory savings, got ${d.memorySavingsPct}%`);
  }

  console.log(
    `[OK]   ${path} (${totalPassed}/${totalChecks} invariants, ${cwf.medianSpeedupVsDumpRestore}x vs pg_dump/restore, ${wsb.medianFirstQuerySpeedup}x warm query, ${data.cowMemoryDensity ? `${data.cowMemoryDensity.memorySavingsPct}% RAM saved, ` : ""}sha256=${sha256(raw)})`,
  );
}

verifyBench(resolve("docs/bench-results-virtax-0.1.20-l3.json"));
verifyProof(resolve("docs/proof-virtax-0.1.20.json"));
if (process.exitCode && process.exitCode !== 0) {
  process.exit(process.exitCode);
}
console.log("Evidence verification PASSED.");

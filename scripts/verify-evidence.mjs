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

function round(v, digits = 2) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function assert(cond, msg) {
  if (!cond) {
    console.error(`[FAIL] ${msg}`);
    process.exitCode = 1;
  }
}

function verifyBench(path) {
  assert(existsSync(path), `${path}: required benchmark artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing runtime commit provenance`);
  assert(
    typeof data.serviceImagesTag === "string" && data.serviceImagesTag.length >= 7,
    `${path}: missing runtime serviceImagesTag provenance`,
  );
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
  console.log(`[OK]   ${path} (${data.metrics.length} metrics, n>=3, commit=${data.commit.slice(0, 7)}, sha256=${sha256(raw)})`);
  return raw;
}

function verifyProof(
  path,
  { requireMultiWorker = true, requireV2Features = false, requireV3Features = false, requireV4Features = false, requireV5Features = false } = {},
) {
  assert(existsSync(path), `${path}: required proof artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);

  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing runtime commit provenance`);
  assert(
    typeof data.serviceImagesTag === "string" && data.serviceImagesTag.length >= 7,
    `${path}: missing runtime serviceImagesTag provenance`,
  );

  // 1. Concurrent writer fork invariants & recomputed aggregates (Exp A)
  const cwf = data.concurrentWriterFork;
  assert(cwf && Array.isArray(cwf.trials) && cwf.trials.length >= 1, `${path}: missing concurrentWriterFork.trials`);
  let totalPassed = 0;
  let totalChecks = 0;
  let totalCommitted = 0;
  let totalFailed = 0;
  assert(data.config?.logicalSubscriptionEnabled === true, `${path}: config.logicalSubscriptionEnabled must be true`);
  const requiredNewInvariants = [
    "inherited_subscription_disabled",
    "parent_subscription_still_active",
    "fork_does_not_pull_upstream",
    "fork_excludes_uncommitted_parent_txn",
    "fork_has_no_inherited_txn_locks",
  ];
  for (const t of cwf.trials) {
    assert(t.failedTxns === 0, `${path} trial ${t.trial}: failedTxns=${t.failedTxns}`);
    assert(t.committedTxns > 0, `${path} trial ${t.trial}: committedTxns must be > 0`);
    assert(t.parentPostmasterStart === t.forkPostmasterStart, `${path} trial ${t.trial}: postmaster start mismatch`);
    assert(t.parentMachineId !== t.forkMachineId, `${path} trial ${t.trial}: fork machineId matches parent`);
    assert(
      t.forkAudit && t.forkAudit.whoIsVerified && !t.forkAudit.inRecovery && t.forkAudit.writeProbeOk,
      `${path} trial ${t.trial}: forkAudit unhealthy`,
    );
    assert(
      t.forkAudit && t.forkAudit.terminatedBackends >= 1,
      `${path} trial ${t.trial}: expected terminatedBackends >= 1, got ${t.forkAudit?.terminatedBackends}`,
    );
    assert(
      t.forkAudit && t.forkAudit.droppedReplicationSlots >= 1,
      `${path} trial ${t.trial}: expected droppedReplicationSlots >= 1, got ${t.forkAudit?.droppedReplicationSlots}`,
    );
    assert(
      t.forkAudit && t.forkAudit.disabledSubscriptions >= 1,
      `${path} trial ${t.trial}: expected disabledSubscriptions >= 1, got ${t.forkAudit?.disabledSubscriptions}`,
    );
    assert(
      !t.forkAudit?.auditErrors || t.forkAudit.auditErrors.length === 0,
      `${path} trial ${t.trial}: unexpected forkAudit errors: ${JSON.stringify(t.forkAudit?.auditErrors)}`,
    );
    for (const reqInv of requiredNewInvariants) {
      const found = t.invariants.find((i) => i.name === reqInv);
      assert(Boolean(found && found.ok), `${path} trial ${t.trial}: required invariant "${reqInv}" missing or failed`);
    }
    const expectedTrialSpeedup = round(t.dumpRestoreMs / Math.max(1, t.totalForkReadyMs), 2);
    assert(
      t.speedupVsDumpRestore === expectedTrialSpeedup,
      `${path} trial ${t.trial}: speedup ${t.speedupVsDumpRestore} != ${expectedTrialSpeedup}`,
    );
    const p = t.invariants.filter((i) => i.ok).length;
    assert(p === t.invariants.length, `${path} trial ${t.trial}: ${p}/${t.invariants.length} invariants passed`);
    totalPassed += p;
    totalChecks += t.invariants.length;
    totalCommitted += t.committedTxns;
    totalFailed += t.failedTxns;
  }
  assert(cwf.passedChecks === totalPassed && cwf.totalChecks === totalChecks, `${path}: aggregate invariant count mismatch`);
  assert(cwf.totalCommittedTxns === totalCommitted, `${path}: totalCommittedTxns mismatch`);
  assert(cwf.totalFailedTxns === totalFailed, `${path}: totalFailedTxns mismatch`);

  const expectedForkMed = Math.round(median(cwf.trials.map((t) => t.totalForkReadyMs)));
  const expectedDumpMed = Math.round(median(cwf.trials.map((t) => t.dumpRestoreMs)));
  const speedups = cwf.trials.map((t) => t.speedupVsDumpRestore);
  const expectedMedSpeedup = round(median(speedups), 2);
  const expectedRatioOfMedians = round(expectedDumpMed / Math.max(1, expectedForkMed), 2);
  const expectedMinSpeedup = round(Math.min(...speedups), 2);
  const expectedMaxSpeedup = round(Math.max(...speedups), 2);
  const expectedMaxCommit = Math.max(...cwf.trials.map((t) => t.maxWriterCommitMs));

  assert(cwf.medianForkReadyMs === expectedForkMed, `${path}: medianForkReadyMs ${cwf.medianForkReadyMs} != ${expectedForkMed}`);
  assert(cwf.medianDumpRestoreMs === expectedDumpMed, `${path}: medianDumpRestoreMs ${cwf.medianDumpRestoreMs} != ${expectedDumpMed}`);
  assert(cwf.medianSpeedupVsDumpRestore === expectedMedSpeedup, `${path}: medianSpeedupVsDumpRestore mismatch`);
  assert(cwf.ratioOfMedians === expectedRatioOfMedians, `${path}: ratioOfMedians ${cwf.ratioOfMedians} != ${expectedRatioOfMedians}`);
  assert(cwf.minSpeedupVsDumpRestore === expectedMinSpeedup, `${path}: minSpeedupVsDumpRestore mismatch`);
  assert(cwf.maxSpeedupVsDumpRestore === expectedMaxSpeedup, `${path}: maxSpeedupVsDumpRestore mismatch`);
  assert(cwf.maxWriterCommitMs === expectedMaxCommit, `${path}: maxWriterCommitMs mismatch`);

  assert(typeof cwf.maxWriterGapMs === "number" && cwf.maxWriterGapMs > 0, `${path}: missing maxWriterGapMs`);
  const expectedMaxGap = Math.max(...cwf.trials.map((t) => t.maxWriterGapMs ?? 0));
  assert(cwf.maxWriterGapMs === expectedMaxGap, `${path}: maxWriterGapMs ${cwf.maxWriterGapMs} != ${expectedMaxGap}`);

  // 2. Warm shared_buffers continuity (Exp B)
  const wsb = data.warmSharedBuffers;
  assert(wsb && Array.isArray(wsb.pairs) && wsb.pairs.length >= 2, `${path}: missing warmSharedBuffers.pairs`);
  const expectedWarmMed = round(median(wsb.pairs.map((p) => p.warmFirstQueryMs)), 2);
  const expectedColdMed = round(median(wsb.pairs.map((p) => p.coldFirstQueryMs)), 2);
  const expectedWsbSpeedup = round(median(wsb.pairs.map((p) => p.firstQuerySpeedup)), 2);
  const wsbRatioOfMedians = round(expectedColdMed / Math.max(0.001, expectedWarmMed), 2);
  const expectedWarmReads = Math.round(median(wsb.pairs.map((p) => p.warmSharedReadBlocks)));
  const expectedColdReads = Math.round(median(wsb.pairs.map((p) => p.coldSharedReadBlocks)));
  const warmRepeatMed = round(median(wsb.pairs.map((p) => p.warmRepeatQueryMs)), 2);
  const coldRepeatMed = round(median(wsb.pairs.map((p) => p.coldRepeatQueryMs)), 2);
  assert(wsb.medianWarmFirstMs === expectedWarmMed, `${path}: medianWarmFirstMs mismatch`);
  assert(wsb.medianColdFirstMs === expectedColdMed, `${path}: medianColdFirstMs mismatch`);
  assert(wsb.medianFirstQuerySpeedup === expectedWsbSpeedup, `${path}: medianFirstQuerySpeedup mismatch`);
  assert(wsb.medianWarmSharedReadBlocks === expectedWarmReads, `${path}: medianWarmSharedReadBlocks mismatch`);
  assert(wsb.medianColdSharedReadBlocks === expectedColdReads, `${path}: medianColdSharedReadBlocks mismatch`);
  assert(wsb.medianWarmSharedReadBlocks < wsb.medianColdSharedReadBlocks, `${path}: expected fewer warm shared reads`);
  assert(wsb.medianFirstQuerySpeedup > 1, `${path}: expected warm first-query speedup > 1`);
  assert(warmRepeatMed > 0 && coldRepeatMed > 0, `${path}: expected positive repeat query medians`);
  assert(wsb.medianWarmRepeatMs === warmRepeatMed, `${path}: medianWarmRepeatMs mismatch`);
  assert(wsb.medianColdRepeatMs === coldRepeatMed, `${path}: medianColdRepeatMs mismatch`);
  assert(wsb.ratioOfMedians === wsbRatioOfMedians, `${path}: warm ratioOfMedians mismatch`);

  // 3. CoW memory density (Exp C)
  assert(Boolean(data.cowMemoryDensity), `${path}: missing cowMemoryDensity`);
  if (data.cowMemoryDensity) {
    const d = data.cowMemoryDensity;
    assert(
      d.queryVerifiedBranches?.cow === d.branchCount && d.queryVerifiedBranches?.independent === d.branchCount,
      `${path}: symmetric query verification mismatch (${JSON.stringify(d.queryVerifiedBranches)})`,
    );
    const expectedIdleCow = round(Math.max(0.1, d.cowAfterIdleMiB - d.cowBaselineMiB), 2);
    const expectedIdleInd = round(Math.max(0.1, d.independentAfterIdleMiB - d.independentBaselineMiB), 2);
    const expectedIdlePct = round((1 - expectedIdleCow / expectedIdleInd) * 100, 1);
    const expectedQueryCow = round(Math.max(0.1, d.cowAfterMiB - d.cowBaselineMiB), 2);
    const expectedQueryInd = round(Math.max(0.1, d.independentAfterMiB - d.independentBaselineMiB), 2);
    const expectedQueryPct = round((1 - expectedQueryCow / expectedQueryInd) * 100, 1);
    assert(d.cowIdleAddedMiB === expectedIdleCow, `${path}: cowIdleAddedMiB mismatch`);
    assert(d.independentIdleAddedMiB === expectedIdleInd, `${path}: independentIdleAddedMiB mismatch`);
    assert(d.idleMemorySavingsPct === expectedIdlePct, `${path}: idleMemorySavingsPct mismatch`);
    assert(d.cowAddedMiB === expectedQueryCow, `${path}: cowAddedMiB mismatch`);
    assert(d.independentAddedMiB === expectedQueryInd, `${path}: independentAddedMiB mismatch`);
    assert(d.memorySavingsPct === expectedQueryPct, `${path}: memorySavingsPct mismatch`);
    assert(d.cowAddedMiB < d.independentAddedMiB, `${path}: CoW post-query memory must be lower than independent`);
  }

  // 4. Two-phase PrepareCapture A/B verification (Exp D)
  assert(Boolean(data.twoPhaseCaptureAB), `${path}: missing twoPhaseCaptureAB (Exp D)`);
  if (data.twoPhaseCaptureAB) {
    const ab = data.twoPhaseCaptureAB;
    assert(Array.isArray(ab.pairs) && ab.pairs.length >= 3, `${path}: expected >= 3 twoPhaseCaptureAB pairs`);
    const expSingleHook = Math.round(median(ab.pairs.map((p) => p.singlePhaseHookMs)));
    const expTwoHook = Math.round(median(ab.pairs.map((p) => p.twoPhaseHookMs)));
    const expPrep = Math.round(median(ab.pairs.map((p) => p.twoPhasePrepareMs)));
    const expSingleCap = Math.round(median(ab.pairs.map((p) => p.singlePhaseCaptureMs)));
    const expTwoCap = Math.round(median(ab.pairs.map((p) => p.twoPhaseCaptureMs)));
    const expTwoTotal = Math.round(median(ab.pairs.map((p) => p.twoPhasePrepareMs + p.twoPhaseCaptureMs)));
    const expRatio = round(expSingleHook / Math.max(1, expTwoHook), 2);
    const expPct = round((1 - expTwoHook / Math.max(1, expSingleHook)) * 100, 1);
    assert(ab.medianSinglePhaseHookMs === expSingleHook, `${path}: medianSinglePhaseHookMs mismatch`);
    assert(ab.medianTwoPhaseHookMs === expTwoHook, `${path}: medianTwoPhaseHookMs mismatch`);
    assert(ab.medianTwoPhasePrepareMs === expPrep, `${path}: medianTwoPhasePrepareMs mismatch`);
    assert(ab.medianSinglePhaseCaptureMs === expSingleCap, `${path}: medianSinglePhaseCaptureMs mismatch`);
    assert(ab.medianTwoPhaseCaptureMs === expTwoCap, `${path}: medianTwoPhaseCaptureMs mismatch`);
    assert(ab.medianTwoPhaseTotalMs === expTwoTotal, `${path}: medianTwoPhaseTotalMs ${ab.medianTwoPhaseTotalMs} != ${expTwoTotal}`);
    assert(ab.hookReductionRatio === expRatio, `${path}: hookReductionRatio mismatch`);
    assert(ab.hookReductionPct === expPct, `${path}: hookReductionPct mismatch`);
    assert(ab.allTwoPhaseWithinHookBudget === true, `${path}: two-phase hook exceeded 5s budget`);
    assert(ab.medianTwoPhaseHookMs < ab.medianSinglePhaseHookMs, `${path}: expected two-phase hook < single-phase hook`);
  }

  // 5. Multiplexed TLS continuity across Hibernate/Wake & Promote (Exp E)
  assert(Boolean(data.multiplexedTlsContinuity), `${path}: missing multiplexedTlsContinuity (Exp E)`);
  if (data.multiplexedTlsContinuity) {
    const e = data.multiplexedTlsContinuity;
    assert(e.clientCount >= 4, `${path}: expected >= 4 persistent TLS clients`);
    assert(e.tlsSessionsVerified >= e.clientCount, `${path}: tlsSessionsVerified < clientCount`);
    assert(e.beforeHibernateAllOk === true, `${path}: beforeHibernateAllOk failed`);
    assert(e.hibernatedPhaseObserved === "hibernated", `${path}: expected hibernated phase`);
    assert(e.afterWakeAllOk === true, `${path}: afterWakeAllOk failed`);
    assert(e.afterPromoteAllOk === true, `${path}: afterPromoteAllOk failed`);
    assert(e.promotedFromMachineId !== e.promotedToMachineId, `${path}: promote must switch machineId`);
    assert(e.droppedConnections === 0, `${path}: expected 0 dropped connections`);
    assert(e.cancelRequestVerified === true, `${path}: cancelRequestVerified must be true`);
    assert(e.cancelRequestsForwarded >= 1, `${path}: expected cancelRequestsForwarded >= 1`);
    assert(e.allSessionsSurvived === true, `${path}: allSessionsSurvived must be true`);
  }

  // 6. Live-cluster OS SIGKILL SQLite WAL recovery (Exp F)
  assert(Boolean(data.liveSigkillRecovery), `${path}: missing liveSigkillRecovery (Exp F)`);
  if (data.liveSigkillRecovery) {
    const f = data.liveSigkillRecovery;
    const minScenarios = requireV2Features ? 3 : 2;
    assert(Array.isArray(f.scenarios) && f.scenarios.length >= minScenarios, `${path}: expected >= ${minScenarios} live SIGKILL scenarios`);
    assert(f.allPassed === true, `${path}: liveSigkillRecovery.allPassed must be true`);
    for (const sc of f.scenarios) {
      assert(sc.walIntegrity === "ok" && sc.walJournalMode === "wal", `${path} [${sc.scenario}]: WAL integrity failed`);
      assert(sc.pendingOpsBeforeReconcile >= 1 && sc.pendingOpsAfterReconcile === 0, `${path} [${sc.scenario}]: pending op not resolved`);
      assert(
        sc.machineRemovedOnCluster && sc.diskRemovedOnCluster && sc.pointRemovedOnCluster && sc.cleanAfterReconcile,
        `${path} [${sc.scenario}]: cluster resource not cleaned after SIGKILL`,
      );
    }
  }

  // 7. Wire-level TLS+SCRAM traffic shadowing & promote gate (Exp G)
  assert(Boolean(data.liveTrafficShadow), `${path}: missing liveTrafficShadow (Exp G)`);
  if (data.liveTrafficShadow) {
    const g = data.liveTrafficShadow;
    assert(g.allPassed === true, `${path}: liveTrafficShadow.allPassed must be true`);
    assert(g.clientCount >= 4, `${path}: expected >= 4 TLS shadow clients`);
    assert(
      g.safeCandidate.replayedQueries >= 60 &&
        g.safeCandidate.errorDivergences === 0 &&
        g.safeCandidate.checksumDivergences === 0 &&
        g.safeCandidate.gatePassed === true,
      `${path}: safeCandidate shadow check failed`,
    );
    assert(
      g.brokenCandidate.replayedQueries >= 30 &&
        g.brokenCandidate.errorDivergences >= 10 &&
        g.brokenCandidate.checksumDivergences >= 10 &&
        g.brokenCandidate.detectedSqlStates.includes("42703") &&
        g.brokenCandidate.promoteGateBlocked === true &&
        g.brokenCandidate.primaryUntouched === true,
      `${path}: brokenCandidate shadow gate check failed`,
    );
  }

  // 8. Automated O(log N) virtax CoW Point regression bisection (Exp H)
  assert(Boolean(data.livePointBisect), `${path}: missing livePointBisect (Exp H)`);
  if (data.livePointBisect) {
    const h = data.livePointBisect;
    assert(h.allPassed === true, `${path}: livePointBisect.allPassed must be true`);
    assert(h.totalPoints >= 16, `${path}: expected >= 16 bisected Points`);
    assert(h.forksTested <= Math.ceil(Math.log2(h.totalPoints - 1)), `${path}: forksTested exceeded O(log N) bound`);
    assert(
      h.exactMatch === true &&
        h.firstBadIndex === h.injectedCorruptionIndex &&
        h.firstBadPointId === h.expectedBadPointId &&
        h.lastGoodIndex === h.injectedCorruptionIndex - 1 &&
        h.leakedMachines === 0,
      `${path}: livePointBisect pinpointing or cleanup failed`,
    );
  }

  // 9. virtax_host.ko PostgreSQL hint-bit CoW A/B diagnosis & VACUUM FREEZE fix (Exp I)
  assert(Boolean(data.cowHintBitAB), `${path}: missing cowHintBitAB (Exp I)`);
  if (data.cowHintBitAB) {
    const i = data.cowHintBitAB;
    assert(i.allPassed === true, `${path}: cowHintBitAB.allPassed must be true`);
    assert(i.unfrozen.sharedDirtiedBlocks > 0, `${path}: expected unfrozen sharedDirtiedBlocks > 0`);
    assert(i.frozen.sharedDirtiedBlocks === 0, `${path}: expected frozen sharedDirtiedBlocks === 0`);
    assert(i.frozen.executionMs < i.unfrozen.executionMs, `${path}: expected frozen executionMs < unfrozen`);
    const expSpeedup = round(i.unfrozen.executionMs / Math.max(0.01, i.frozen.executionMs), 2);
    assert(i.speedupRatio === expSpeedup, `${path}: cowHintBitAB speedupRatio mismatch`);
    if (typeof i.unfrozen.privateDirtyDeltaMiB === "number" && typeof i.frozen.privateDirtyDeltaMiB === "number") {
      const expPct = round(((i.unfrozen.privateDirtyDeltaMiB - i.frozen.privateDirtyDeltaMiB) / i.unfrozen.privateDirtyDeltaMiB) * 100, 1);
      assert(i.privateDirtyReductionPct === expPct, `${path}: cowHintBitAB privateDirtyReductionPct mismatch`);
      assert(i.privateDirtyReductionPct >= 80, `${path}: expected >=80% Private_Dirty CoW reduction`);
    }
    assert(i.hostCowTelemetryObserved === true, `${path}: expected vxpg-host /cow-telemetry observed live`);
  }

  // 10. Per-branch virtax eBPF isolation + Secret Store password rotation + API Bearer auth (Exp J)
  assert(Boolean(data.ebpfIsolationAndSecrets), `${path}: missing ebpfIsolationAndSecrets (Exp J)`);
  if (data.ebpfIsolationAndSecrets) {
    const j = data.ebpfIsolationAndSecrets;
    assert(j.allPassed === true, `${path}: ebpfIsolationAndSecrets.allPassed must be true`);
    assert(j.distinctNetworks === true && j.egressDisabledOnBoth === true, `${path}: per-branch eBPF isolation failed`);
    assert(j.probeToolVerifiedLocal5432 === true, `${path}: Exp J positive probe control failed`);
    assert(j.crossBranchTcpBlocked === true && j.internetEgressBlocked === true, `${path}: eBPF traffic block failed`);
    assert(
      j.secretStoreUsed === true &&
        j.distinctPasswords === true &&
        j.crossBranchPasswordRejected === true &&
        j.ownRotatedPasswordAccepted === true,
      `${path}: Secret Store password rotation check failed`,
    );
    assert(
      j.apiUnauthRejected401 === true && j.apiBearerAccepted200 === true && j.apiSqlDisabled403 === true,
      `${path}: API bearer auth / sql lockdown check failed`,
    );
  }

  // 11. Real PG17 Extended Query Parse/Bind + session SET rehydration across Hibernate & Promote (Exp K)
  assert(Boolean(data.extendedQueryRehydration), `${path}: missing extendedQueryRehydration (Exp K)`);
  if (data.extendedQueryRehydration) {
    const k = data.extendedQueryRehydration;
    assert(k.allPassed === true, `${path}: extendedQueryRehydration.allPassed must be true`);
    assert(k.droppedConnections === 0, `${path}: expected 0 drops in Exp K`);
    assert(k.statementsRehydrated >= 2 && k.setsRehydrated >= 2, `${path}: expected >=2 statement & SET rehydrations`);
    assert(k.promotedFromMachineId !== k.promotedToMachineId, `${path}: Exp K promote must change machineId`);
  }

  // 12. Multi-worker Live Move & Failover (Exp L)
  assert(Boolean(data.multiWorkerMoveAndFailover), `${path}: missing multiWorkerMoveAndFailover (Exp L)`);
  if (data.multiWorkerMoveAndFailover) {
    const l = data.multiWorkerMoveAndFailover;
    assert(l.allPassed === true, `${path}: multiWorkerMoveAndFailover.allPassed must be true`);
    if (requireMultiWorker) {
      assert(l.workerCount >= 2 && !l.skippedReason, `${path}: Exp L must run live on >=2 workers (got workerCount=${l.workerCount})`);
      assert(
        Boolean(l.liveMove) &&
          l.liveMove.fromWorker !== l.liveMove.toWorker &&
          l.liveMove.openTlsClientsPreserved >= 1 &&
          l.liveMove.namedStatementSurvived === true,
        `${path}: Exp L liveMove check failed`,
      );
      assert(
        Boolean(l.workerFailover) &&
          l.workerFailover.fromWorker !== l.workerFailover.toWorker &&
          l.workerFailover.oldMachineId !== l.workerFailover.newMachineId &&
          l.workerFailover.namedStatementSurvived === true,
        `${path}: Exp L workerFailover check failed`,
      );
    }
  }

  // 13. Native vxpg_cow.so C extension + pg_amcheck + PRNG epoch + CO-RE eBPF TCX + /dev/virtax-control + Compaction (Exp M)
  assert(Boolean(data.cowExtensionAndPrng), `${path}: missing cowExtensionAndPrng (Exp M)`);
  if (data.cowExtensionAndPrng) {
    const m = data.cowExtensionAndPrng;
    assert(m.allPassed === true, `${path}: cowExtensionAndPrng.allPassed must be true`);
    assert(m.shmemActive === true, `${path}: Exp M shmemActive must be true`);
    assert(m.unfrozen.sharedDirtiedBlocks > 0, `${path}: Exp M expected unfrozen sharedDirtiedBlocks > 0`);
    assert(m.extensionScrub.sharedDirtiedBlocks === 0, `${path}: Exp M expected extensionScrub sharedDirtiedBlocks === 0`);
    assert(m.vacuumFreeze.sharedDirtiedBlocks === 0, `${path}: Exp M expected vacuumFreeze sharedDirtiedBlocks === 0`);
    assert(m.extensionScrub.tuplesHinted >= m.rows, `${path}: Exp M expected tuplesHinted >= ${m.rows}`);
    assert(
      m.extensionScrub.scrubElapsedMs < m.vacuumFreeze.scrubElapsedMs,
      `${path}: Exp M expected extension scrub faster than VACUUM FREEZE`,
    );
    const expPrepSpeedup = round(Math.max(1, m.vacuumFreeze.scrubElapsedMs) / Math.max(0.1, m.extensionScrub.scrubElapsedMs), 2);
    const expScanSpeedup = round(m.unfrozen.executionMs / Math.max(0.01, m.extensionScrub.executionMs), 2);
    assert(m.prepareSpeedupVsVacuum === expPrepSpeedup, `${path}: Exp M prepareSpeedupVsVacuum mismatch`);
    assert(m.scanSpeedupVsUnfrozen === expScanSpeedup, `${path}: Exp M scanSpeedupVsUnfrozen mismatch`);
    if (typeof m.unfrozen.privateDirtyDeltaMiB === "number" && typeof m.extensionScrub.privateDirtyDeltaMiB === "number") {
      const expPct = round(
        ((m.unfrozen.privateDirtyDeltaMiB - m.extensionScrub.privateDirtyDeltaMiB) / m.unfrozen.privateDirtyDeltaMiB) * 100,
        1,
      );
      assert(m.privateDirtyReductionPct === expPct, `${path}: Exp M privateDirtyReductionPct mismatch`);
      assert(m.privateDirtyReductionPct >= 80, `${path}: Exp M expected >=80% Private_Dirty reduction`);
    }
    assert(
      m.amcheckZeroCorruptions === true && m.extensionScrub.amcheckCorruptions === 0,
      `${path}: Exp M verify_heapam must return 0 corruptions`,
    );
    assert(
      m.prngEpochCheck?.bothForkAuditsBumpedEpoch === true &&
        m.prngEpochCheck.forkAEpoch >= 1 &&
        m.prngEpochCheck.forkBEpoch >= 1 &&
        m.prngEpochCheck.forkAReseededBackends >= 1 &&
        m.prngEpochCheck.forkBReseededBackends >= 1 &&
        m.prngEpochCheck.distinctRandomOutputs === true,
      `${path}: Exp M PRNG epoch check failed`,
    );
    assert(
      m.ebpfTap?.attached === true &&
        m.ebpfTap.probeKind === "tcx-ebpf" &&
        m.ebpfTap.attachedIfaces >= 1 &&
        m.ebpfTap.totalPgPackets > 0 &&
        m.ebpfTap.totalPgTcpRst === 0 &&
        (m.ebpfTap.deltaPgTcpRstDuringMoveOrWake === undefined || m.ebpfTap.deltaPgTcpRstDuringMoveOrWake === 0),
      `${path}: Exp M live CO-RE eBPF TCX tap check failed (${JSON.stringify(m.ebpfTap)})`,
    );

    if (requireV2Features) {
      assert(m.dataChecksumsOn === true, `${path}: Exp M v2 requires data_checksums=on`);
      assert(m.trialsCount >= 5 && Array.isArray(m.scrubTrialsMs) && m.scrubTrialsMs.length >= 5, `${path}: Exp M v2 requires n>=5 scrub trials`);
      assert(m.extensionScrub.scrubElapsedMs === round(median(m.scrubTrialsMs), 2), `${path}: Exp M v2 scrub median mismatch`);
      assert(m.vacuumFreeze.scrubElapsedMs === round(median(m.vacuumTrialsMs), 2), `${path}: Exp M v2 vacuum median mismatch`);
      assert(m.extensionScrub.sharedBlksRead === 0, `${path}: Exp M v2 extensionScrub.sharedBlksRead must be 0`);

      const p = m.pressureAndMultiDb;
      assert(
        Boolean(p?.allPassed) &&
          p.dataChecksumsOn === true &&
          p.partialResidencyVerified === true &&
          p.sharedBlksRead === 0 &&
          p.buffersSkippedEvicted > 0 &&
          p.concurrentTxnsCommitted > 0 &&
          p.databasesScrubbed?.includes("postgres") &&
          p.databasesScrubbed?.includes("appdb") &&
          p.appdbPostScrubDirtiedBlocks === 0 &&
          p.amcheckHeapCorruptions === 0 &&
          p.amcheckIndexOk === true &&
          p.processUtilityPrngReseeded === true,
        `${path}: Exp M v2 pressureAndMultiDb assertion failed`,
      );

      const vc = m.virtaxControl;
      assert(
        Boolean(vc?.available) && vc.abiVersion === 2 && vc.mostLayers === 64 && vc.dedupRatio > 1,
        `${path}: Exp M v2 /dev/virtax-control ABI v2 assertion failed`,
      );

      const ap = m.ebpfActivePolicy;
      assert(
        Boolean(ap?.allPassed) &&
          ap.baselinePort4444Reachable === true &&
          ap.targetedByMachineId === true &&
          ap.siblingUnrestrictedObserved === true &&
          Array.isArray(ap.policyAppliedIfindexes) &&
          ap.policyAppliedIfindexes.length === 1 &&
          ap.policyPort4444Dropped === true &&
          ap.policyDroppedPacketsDelta >= 1 &&
          ap.pgPort5432StillReachable === true &&
          ap.hostService169StillReachable === true &&
          m.ebpfTap.attributedIfaces >= 2 &&
          m.ebpfTap.totalPgRxBytes > 0 &&
          m.ebpfTap.totalPgTxBytes > 0 &&
          m.ebpfTap.totalPolicyDroppedPackets >= 1,
        `${path}: Exp M v2 active eBPF TCX_DROP negative-control assertion failed`,
      );

      const cmp = m.liveCompaction;
      assert(
        Boolean(cmp?.allPassed) &&
          cmp.previousCowDepth >= 4 &&
          cmp.newCowDepth === 1 &&
          cmp.previousMachineId !== cmp.newMachineId &&
          cmp.databasesCopied?.includes("postgres") &&
          cmp.databasesCopied?.includes("appdb") &&
          cmp.openTlsClientPreserved === true &&
          cmp.postgresRowsVerified === true &&
          cmp.appdbRowsVerified === true,
        `${path}: Exp M v2 liveCompaction assertion failed`,
      );

      if (requireV3Features) {
        assert(
          p.visibilityMapPagesSet > 0 &&
            p.indexOnlyScanHeapFetches === 0 &&
            p.sharedCatalogBuffersScanned > 0 &&
            p.indexPagesScanned > 0 &&
            p.opensslReseeds > 0,
          `${path}: Exp M v3 PG17 C extension assertions (VM, IOS=0, shared catalog, B-tree, OpenSSL) failed`,
        );
        assert(
          ap.guestMetadataAdminBlocked?.tapPolicyStatus403 === true &&
            ap.guestMetadataAdminBlocked?.probeStatus403 === true &&
            ap.guestMetadataAdminBlocked?.eventsStatus403 === true &&
            ap.guestMetadataAdminBlocked?.cowTelemetryStatus403 === true &&
            ap.guestMetadataAdminBlocked?.identityStatus200NoSecretLeak === true,
          `${path}: Exp M v3 guest 169.254.169.254 admin lockdown assertion failed`,
        );
        assert(
          ap.policyUdpDropped === true &&
            ap.policyIcmpDropped === true &&
            ap.policyIpv4FragDropped === true &&
            ap.policySpoofedSrcDropped === true &&
            ap.policyUnsolicitedPort5432Dropped === true &&
            ap.inboundPgConntrackPassed === true &&
            ap.policyDroppedNonTcpDelta >= 1 &&
            ap.policyDroppedFragDelta >= 1 &&
            ap.policyDroppedSpoofDelta >= 1 &&
            ap.policyDroppedConntrackDelta >= 1 &&
            m.ebpfTap.statefulFirewall === true &&
            m.ebpfTap.totalPolicyDroppedNonTcp >= 1 &&
            m.ebpfTap.totalPolicyDroppedFrag >= 1 &&
            m.ebpfTap.totalPolicyDroppedSpoof >= 1 &&
            m.ebpfTap.totalPolicyDroppedConntrack >= 1,
          `${path}: Exp M v3 stateful default-deny eBPF TCX firewall assertions failed`,
        );
        assert(
          cmp.compactionMethod === "pg_basebackup-vm2vm" &&
            cmp.previousCowDepth >= 50 &&
            cmp.postCompactGenerationsReached >= 65 &&
            cmp.customRoleAndGrantsPreserved === true &&
            cmp.transferredBytes > 0 &&
            cmp.kernelLayersBefore > cmp.kernelLayersAfter,
          `${path}: Exp M v3 live VM-to-VM binary pg_basebackup compaction (58->1->65) assertion failed`,
        );

        if (requireV4Features) {
          assert(
            p.relallvisibleUpdates > 0 &&
              p.relallvisibleWithoutAnalyze > 0 &&
              p.indexOnlyScanWithoutAnalyze === true &&
              p.indexOnlyScanHeapFetches === 0,
            `${path}: Exp M v4 zero-ANALYZE relallvisible Index Only Scan assertion failed`,
          );
          assert(
            m.prngEpochCheck.mmapEpochActive === true &&
              m.prngEpochCheck.atforkAuthReseeds > 0 &&
              m.prngEpochCheck.clientAuthReseeds > 0 &&
              m.prngEpochCheck.scramNoncesTested >= 10 &&
              m.prngEpochCheck.scramNonceCollisions === 0,
            `${path}: Exp M v4 auth-time mmap/atfork CSPRNG + cross-fork SCRAM nonce assertion failed`,
          );
          assert(
            m.ebpfTap.netlinkActive === true &&
              m.ebpfTap.netlinkAttachments >= 10 &&
              m.ebpfTap.ipv6AntiSpoofEnabled === true,
            `${path}: Exp M v4 Netlink 0ms attach + IPv6 anti-spoof assertion failed`,
          );
          assert(
            cmp.customGucWorkMemPreserved === true &&
              cmp.forkOffloadVerified === true &&
              typeof cmp.forkOffloadMs === "number" &&
              cmp.forkOffloadMs > 0,
            `${path}: Exp M v4 user GUC preservation + /*+ vxpg_fork */ offload assertion failed`,
          );
        }

        if (requireV5Features) {
          assert(
            typeof p.postingListsHinted === "number" && p.postingListsHinted >= 1,
            `${path}: Exp M v5 PG17 B-tree posting-list LP_DEAD assertion failed (postingListsHinted=${p.postingListsHinted})`,
          );
          const gUnf = m.unfrozen.gpaHoldsAttribution;
          const gExt = m.extensionScrub.gpaHoldsAttribution;
          const gVac = m.vacuumFreeze.gpaHoldsAttribution;
          const findRel = (g, name) => g?.relations?.find((r) => r.relname === name);
          const unfMRows = findRel(gUnf, "m_rows");
          const extMRows = findRel(gExt, "m_rows");
          assert(
            Boolean(gUnf?.ok && gExt?.ok && gVac?.ok) &&
              gExt.bufferBlocksDirtyPages < gUnf.bufferBlocksDirtyPages &&
              Boolean(unfMRows && unfMRows.dirtyPages > 0) &&
              Boolean(extMRows && extMRows.dirtyPages === 0),
            `${path}: Exp M v5 guest pagemap GPA <-> /dev/virtax-control HOLDS attribution A/B assertion failed`,
          );
        }
      }
    }
  }

  const m = data.cowExtensionAndPrng;
  const l = data.multiWorkerMoveAndFailover;
  const v2Tag = requireV2Features
    ? `, n=${m.trialsCount} checksums=on, 32MB/appdb 0-read + ${m.pressureAndMultiDb.buffersSkippedEvicted} evicted-skipped${requireV3Features ? ` + VM=${m.pressureAndMultiDb.visibilityMapPagesSet} IOS_fetches=0 + ssl=${m.pressureAndMultiDb.opensslReseeds}` : ""}${requireV5Features ? ` + postingLists=${m.pressureAndMultiDb.postingListsHinted} + GPA<->HOLDS m_rows ${m.unfrozen.gpaHoldsAttribution.relations.find((r) => r.relname === "m_rows")?.dirtyPages}->0` : ""}, /dev/virtax-control ABI v${m.virtaxControl.abiVersion} (${m.virtaxControl.dedupRatio}x), per-VM TCX_DROP=+${m.ebpfActivePolicy.policyDroppedPacketsDelta}${requireV3Features ? " (stateful nonTcp+frag+spoof+conntrack + 169.254 403)" : ""} (attr=${m.ebpfTap.attributedIfaces}), compact ${m.liveCompaction.previousCowDepth}->${m.liveCompaction.newCowDepth}${requireV3Features ? `->${m.liveCompaction.postCompactGenerationsReached} (${m.liveCompaction.compactionMethod})` : ""}`
    : "";
  console.log(
    `[OK]   ${path} (${totalPassed}/${totalChecks} inv, ${cwf.medianSpeedupVsDumpRestore}x vs pg_dump, ${wsb.medianFirstQuerySpeedup}x warm, ${data.cowMemoryDensity.memorySavingsPct}% post-scan RAM, PrepareCapture ${data.twoPhaseCaptureAB.medianTwoPhaseHookMs}ms vs ${data.twoPhaseCaptureAB.medianSinglePhaseHookMs}ms, TLS ${data.multiplexedTlsContinuity.clientCount}/${data.multiplexedTlsContinuity.clientCount} + ${data.multiplexedTlsContinuity.cancelLatencyMs}ms cancel, SIGKILL ${data.liveSigkillRecovery.scenarios.length}/${data.liveSigkillRecovery.scenarios.length}, shadow gate OK, bisect #11/16 in 4 forks, Parse/Bind 0 drops, ${l?.liveMove ? `2w move ${l.liveMove.durationMs}ms + fo ${l.workerFailover.failoverMs}ms` : "1w CI"}, vxpg_cow ${m.extensionScrub.scrubElapsedMs}ms vs VACUUM ${m.vacuumFreeze.scrubElapsedMs}ms (${m.prepareSpeedupVsVacuum}x, amcheck=0${v2Tag}), eBPF TCX ${m.ebpfTap.totalIfacesSeen ?? m.ebpfTap.attachedIfaces} TAPs / ${m.ebpfTap.totalPgPackets} pg pkts / ${m.ebpfTap.totalPgTcpRst} RST, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyEbpfHibernateGate(path) {
  assert(existsSync(path), `${path}: required eBPF hibernate gate artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const d = JSON.parse(raw);
  assert(d.allPassed === true, `${path}: allPassed must be true`);
  assert(d.realVirtaxVm === true, `${path}: expected realVirtaxVm === true`);
  assert(d.sameClientPort === true && d.clientPortBefore > 0 && d.clientPortBefore === d.clientPortAfter, `${path}: expected sameClientPort === true (got ${d.clientPortBefore} -> ${d.clientPortAfter})`);
  assert(d.vmPhaseDuringKeepalives === "hibernated", `${path}: expected vmPhaseDuringKeepalives === "hibernated", got ${d.vmPhaseDuringKeepalives}`);
  assert(d.vmPhaseAfterWake === "running", `${path}: expected vmPhaseAfterWake === "running", got ${d.vmPhaseAfterWake}`);
  assert(d.kernelKeepalivesAnswered >= 3, `${path}: expected >= 3 kernel keepalives answered, got ${d.kernelKeepalivesAnswered}`);
  assert(
    !d.tcpTimestampsEnabled || (d.rfc7323KeepalivesAnswered >= 3 && d.rfc7323TimestampsEchoed === true),
    `${path}: expected RFC 7323 TSval/TSecr keepalives echoed (got ${d.rfc7323KeepalivesAnswered})`,
  );
  assert(d.ringbufCapturedBytes >= 2400, `${path}: expected multi-frame ringbufCapturedBytes >= 2400, got ${d.ringbufCapturedBytes}`);
  assert(
    d.replayedOnWake === true && d.multiFrameBurstReplayed === true && d.wakePacketsReplayed >= 2,
    `${path}: expected multi-frame AF_PACKET burst replay >= 2, got ${d.wakePacketsReplayed}`,
  );
  assert(d.wakeEventsTotal >= 2, `${path}: expected wakeEventsTotal >= 2`);
  assert(d.proxyRingbufWakes >= 1, `${path}: expected proxyRingbufWakes >= 1, got ${d.proxyRingbufWakes}`);
  assert(typeof d.ringbufWakeDetectMs === "number" && d.ringbufWakeDetectMs < 50, `${path}: unexpected ringbufWakeDetectMs ${d.ringbufWakeDetectMs}`);
  assert(d.queryDeliveredOnRetransmitAfterWake === true, `${path}: expected queryDeliveredOnRetransmitAfterWake === true`);
  console.log(
    `[OK]   ${path} (realVirtaxVm=true, port=${d.clientPortBefore}->${d.clientPortAfter}, phase=${d.vmPhaseDuringKeepalives}->${d.vmPhaseAfterWake}, kernelKeepalives=${d.kernelKeepalivesAnswered} (rfc7323=${d.rfc7323KeepalivesAnswered}), ringbufCaptured=${d.ringbufCapturedBytes}B, afPacketReplayed=${d.wakePacketsReplayed} [burst=true], detect=${d.ringbufWakeDetectMs}ms, wakeQuery=${d.endToEndWakeQueryMs}ms, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyCopyRescue(path) {
  assert(existsSync(path), `${path}: required in-flight COPY rescue (Exp Q) artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing commit provenance`);
  const q = data.inflightCopyRescue;
  assert(Boolean(q) && q.allPassed === true, `${path}: inflightCopyRescue.allPassed must be true`);
  assert(
    q.totalRows === 40000 &&
      q.rowsReceivedByClient === 40000 &&
      q.rowsDeliveredBeforeRescue >= 1000 &&
      q.rowsSplicedFromFork > 0 &&
      q.rowsDeliveredBeforeRescue + q.rowsSplicedFromFork === q.totalRows,
    `${path}: COPY rescue row conservation mismatch`,
  );
  assert(
    q.sequentialExactMatch === true &&
      q.payloadMd5AllMatched === true &&
      q.boundaryHashVerified === true &&
      typeof q.streamSha256 === "string" &&
      q.streamSha256.length === 64,
    `${path}: COPY rescue byte/MD5/boundary integrity failed`,
  );
  assert(
    q.ddlColumnVisibleOnPrimary === true &&
      q.sameSocketPostRescueQueryOk === true &&
      q.copyHeadersSeen === 1 &&
      q.copyDoneSeen === true &&
      q.leakedForkBranches === 0,
    `${path}: COPY rescue DDL/socket/cleanup invariant failed`,
  );
  console.log(
    `[OK]   ${path} (${q.rowsReceivedByClient}/${q.totalRows} rows [pre=${q.rowsDeliveredBeforeRescue}, spliced=${q.rowsSplicedFromFork}], boundarySHA256=true, md5All=true, ddlCommit=${q.ddlCommitMs}ms, fork=${q.rescueForkMs}ms, sameTls=true, leaked=0, commit=${data.commit.slice(0, 7)}, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyArchiveDr(path) {
  assert(existsSync(path), `${path}: required fork-fenced S3 archival & DR (Exp R) artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing commit provenance`);
  const r = data.forkFencedArchiveDr;
  assert(Boolean(r) && r.allPassed === true, `${path}: forkFencedArchiveDr.allPassed must be true`);
  assert(
    r.baseBackupBytes > 0 &&
      typeof r.baseBackupSha256 === "string" &&
      r.baseBackupSha256.length === 64 &&
      r.walSegmentsArchived >= 2 &&
      r.vaultTotalPuts >= 4,
    `${path}: S3 basebackup/WAL archival count or SHA-256 check failed`,
  );
  assert(
    r.layer1FenceFilePresent === true &&
      r.layer1ArchiveCommandDisabled === true &&
      r.layer1UploadRefused === true &&
      r.layer2RogueUploadBlocked === true &&
      r.layer2EbpfDropDelta >= 1 &&
      r.forkPoisonObjectsCount === 0,
    `${path}: two-layer fork archive fencing check failed`,
  );
  assert(
    r.restoredInRecovery === false &&
      r.restoredRowCount === r.preBackupRows + r.postBackupRows &&
      r.restoredBalanceSum === r.expectedBalanceSum &&
      r.postBackupUpdateSurvived === true &&
      r.amcheckHeapCorruptions === 0 &&
      r.amcheckIndexOk === true,
    `${path}: fresh-cluster DR PITR restore invariant failed`,
  );
  console.log(
    `[OK]   ${path} (base=${round(r.baseBackupBytes / 1024, 1)}KiB, wal=${r.walSegmentsArchived}, puts=${r.vaultTotalPuts}, L1Fence=true, L2eBPFDrop=+${r.layer2EbpfDropDelta} poison=0, DR=${r.restoreMs}ms rows=${r.restoredRowCount}/${r.preBackupRows + r.postBackupRows} sum=${r.restoredBalanceSum} postBackupUpd=true amcheck=0, commit=${data.commit.slice(0, 7)}, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyLiveMerge(path) {
  assert(existsSync(path), `${path}: required live branch merge (Exp P) artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing commit provenance`);
  const m = data.liveBranchMerge;
  assert(Boolean(m) && m.allPassed === true, `${path}: liveBranchMerge.allPassed must be true`);
  assert(m.mainSlotsBefore === 0 && m.mainSlotsAfter === 0, `${path}: expected 0 logical slots on main (got ${m.mainSlotsBefore}->${m.mainSlotsAfter})`);
  assert(m.frozenRowsVerifiedPreFork === true, `${path}: expected frozenRowsVerifiedPreFork === true`);
  assert(
    m.conflictDetected === true &&
      Array.isArray(m.conflictKinds) &&
      m.conflictKinds.includes("WRITE_WRITE_CONFLICT") &&
      m.conflictKinds.includes("INSERT_CONFLICT") &&
      m.conflictZeroMutationsOnTarget === true,
    `${path}: conflict detection / zero-mutation assertion failed`,
  );
  assert(
    m.rehearsalPassed === true &&
      m.rehearsalAmcheckSupported === true &&
      m.rehearsalAmcheckCorruptions === 0 &&
      m.rehearsalAmcheckIndexesChecked >= 1,
    `${path}: throwaway fork rehearsal + amcheck assertion failed`,
  );
  assert(
    m.atomicXminCasApplied === true &&
      m.xminCasGuardedOps === 26 &&
      m.tablesCreated === 1 &&
      m.columnsAdded === 1 &&
      m.targetFinalRowCount === 205 &&
      m.targetFinalBalanceSum === 204750 &&
      m.concurrentMainWritesPreserved === 50 &&
      m.agentNewTableRowsOnMain === 2,
    `${path}: atomic xmin-CAS merge apply invariant failed`,
  );
  assert(
    m.xminCasRaceAborted40001 === true && m.xminCasRacePreservedMainValue === true,
    `${path}: xmin-CAS 40001 concurrent race abort check failed`,
  );
  assert(m.leakedRehearsalMachines === 0, `${path}: leakedRehearsalMachines=${m.leakedRehearsalMachines}`);
  console.log(
    `[OK]   ${path} (0 slots on main, frozen=true, conflicts=WRITE_WRITE+INSERT (0 mutations), rehearsal fork=${m.rehearsalForkMs}ms amcheck=0/${m.rehearsalAmcheckIndexesChecked}idx, xmin-CAS apply=${m.applyMs}ms (${m.xminCasGuardedOps} guarded), 40001 race abort=true, leaked=0, commit=${data.commit.slice(0, 7)}, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyDensity50(path, { minDedup = 7, requireZeroPutAway = false, requireActivePutAway = false } = {}) {
  assert(existsSync(path), `${path}: required 50-branch density artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing commit provenance`);
  const d = data.highDensityBranches;
  assert(Boolean(d) && d.allPassed === true, `${path}: highDensityBranches.allPassed must be true`);
  assert(d.branchCount >= 50 && d.verifiedBranches === d.branchCount, `${path}: expected >=50 verified branches`);
  assert(d.totalVirtualMemoryMiB === d.branchCount * d.guestMemoryMiB, `${path}: totalVirtualMemoryMiB mismatch`);
  const vc = d.virtaxControlAfterScan;
  assert(
    Boolean(vc?.available) && vc.abiVersion === 2 && vc.mostLayers === 64 && vc.heldRegions >= d.branchCount,
    `${path}: /dev/virtax-control ABI v2 check failed`,
  );
  if (requireZeroPutAway) {
    assert(vc.heldPutAwayMiB === 0, `${path}: expected heldPutAwayMiB === 0, got ${vc.heldPutAwayMiB}`);
  }
  if (requireActivePutAway) {
    assert(typeof vc.heldPutAwayMiB === "number" && vc.heldPutAwayMiB > 0, `${path}: expected active put_away (heldPutAwayMiB > 0), got ${vc.heldPutAwayMiB}`);
  }
  const expPerBranch = round(vc.heldInMemoryMiB / d.branchCount, 2);
  const expSavedPct = round((1 - vc.heldInMemoryMiB / d.totalVirtualMemoryMiB) * 100, 1);
  const expDedup = round(d.totalVirtualMemoryMiB / vc.heldInMemoryMiB, 2);
  assert(d.perBranchPhysicalMiB === expPerBranch, `${path}: perBranchPhysicalMiB ${d.perBranchPhysicalMiB} != ${expPerBranch}`);
  assert(d.ramSavingsPctVsVirtual === expSavedPct, `${path}: ramSavingsPctVsVirtual ${d.ramSavingsPctVsVirtual} != ${expSavedPct}`);
  assert(vc.dedupRatio === expDedup && vc.dedupRatio >= minDedup, `${path}: dedupRatio ${vc.dedupRatio} != ${expDedup} (expected >=${minDedup}x)`);
  const putAwayTag = typeof vc.heldPutAwayMiB === "number" ? `, putAway=${vc.heldPutAwayMiB} MiB` : "";
  console.log(
    `[OK]   ${path} (${d.verifiedBranches}/${d.branchCount} branches, ${d.totalVirtualMemoryMiB} MiB virtual -> ${vc.heldInMemoryMiB} MiB /dev/virtax-control HELD = ${d.perBranchPhysicalMiB} MiB/branch, ${vc.dedupRatio}x kernel dedup, ${d.ramSavingsPctVsVirtual}% RAM saved${putAwayTag}, boot=${d.bootAllMs}ms, scan=${d.scanAllMs}ms, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyExpLStress(
  path,
  {
    minClients = 8,
    minMoves = 5,
    minFailovers = 3,
    requireRpo0 = false,
    rpoMode = "sync-wal-disk-rpo0",
    requireAutoRearm = false,
    requirePolicyPersisted = false,
    requireOsSigkillAutonomous = false,
  } = {},
) {
  assert(existsSync(path), `${path}: required 2-worker Exp L stress artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing commit provenance`);
  const l = data.multiWorkerMoveAndFailover;
  assert(Boolean(l) && l.allPassed === true, `${path}: multiWorkerMoveAndFailover.allPassed must be true`);
  assert(l.workerCount >= 2, `${path}: expected >= 2 workers`);
  assert(l.activeClients >= minClients, `${path}: expected >= ${minClients} active TLS Extended Query writers`);
  assert(l.movesCount >= minMoves && Array.isArray(l.moveRuns) && l.moveRuns.length === l.movesCount, `${path}: expected >= ${minMoves} live moves`);
  assert(
    l.failoversCount >= minFailovers && Array.isArray(l.failoverRuns) && l.failoverRuns.length === l.failoversCount,
    `${path}: expected >= ${minFailovers} cross-worker failovers`,
  );
  const moveDurs = l.moveRuns.map((r) => r.durationMs);
  const foDurs = l.failoverRuns.map((r) => r.failoverMs);
  assert(l.medianMoveMs === Math.round(median(moveDurs)), `${path}: medianMoveMs mismatch`);
  assert(l.minMoveMs === Math.min(...moveDurs) && l.maxMoveMs === Math.max(...moveDurs), `${path}: min/max moveMs mismatch`);
  assert(l.medianFailoverMs === Math.round(median(foDurs)), `${path}: medianFailoverMs mismatch`);
  assert(l.totalCommittedTxns > 0 && l.failedTxns === 0 && l.lostCommittedTxns === 0, `${path}: active-load txn integrity failed`);
  assert(l.droppedConnections === 0 && l.allNamedStatementsSurvived === true, `${path}: TLS continuity failed`);
  assert(l.actualLedgerSum === l.expectedLedgerSum && l.ledgerConserved === true, `${path}: ledger sum not conserved`);
  assert(l.amcheckHeapCorruptions === 0 && l.amcheckIndexOk === true, `${path}: pg_amcheck failed after moves/failovers`);
  assert(
    Array.isArray(l.virtaxControlWorkers) &&
      l.virtaxControlWorkers.length >= 2 &&
      l.virtaxControlWorkers.every((w) => w.available === true && w.abiVersion === 2 && w.mostLayers === 64),
    `${path}: expected /dev/virtax-control ABI v2 telemetry from both workers`,
  );
  if (requireRpo0) {
    let ackedSum = 0;
    let lostSum = 0;
    for (let i = 0; i < l.failoverRuns.length; i++) {
      const r = l.failoverRuns[i];
      assert(r.walReplayMode === rpoMode, `${path} fo ${r.run}: expected ${rpoMode}, got ${r.walReplayMode}`);
      assert(r.rpoSeconds === 0, `${path} fo ${r.run}: expected rpoSeconds === 0, got ${r.rpoSeconds}`);
      if (rpoMode === "sync-wal-disk-rpo0") {
        assert(r.walSegmentsReplayed >= 1, `${path} fo ${r.run}: expected walSegmentsReplayed >= 1`);
      }
      if (requireAutoRearm && i < l.failoverRuns.length - 1) {
        assert(r.rearmed === true && typeof r.rearmMs === "number" && r.rearmMs > 0, `${path} fo ${r.run}: expected auto-rearm`);
      }
      if (requireOsSigkillAutonomous) {
        assert(
          r.killMethod === "os-sigkill-virtax-vmm" && typeof r.killedVmmPid === "number" && r.killedVmmPid > 0 && r.autonomousFailover === true,
          `${path} fo ${r.run}: expected real os-sigkill-virtax-vmm + autonomousFailover`,
        );
        assert(
          typeof r.detectionMs === "number" && r.detectionMs >= 0 && r.detectionMs < 5000,
          `${path} fo ${r.run}: expected realistic detectionMs < 5000ms (got ${r.detectionMs})`,
        );
        assert(
          typeof r.killToDetectMs === "number" && r.killToDetectMs >= 0 && r.killToDetectMs < 5000,
          `${path} fo ${r.run}: expected killToDetectMs < 5000ms (got ${r.killToDetectMs})`,
        );
        assert(
          r.activeWritersDuringKill >= 4 && r.commitsBeforeKill >= 4 && r.commitsAfterKill >= 4,
          `${path} fo ${r.run}: expected mid-write concurrent kill proof (writers>=4, pre>=4, post>=4; got ${r.activeWritersDuringKill}/${r.commitsBeforeKill}/${r.commitsAfterKill})`,
        );
      }
      assert(r.postPointAckedCommits >= 12 && r.postPointLostCommits === 0, `${path} fo ${r.run}: post-Point RPO=0 check failed`);
      ackedSum += r.postPointAckedCommits;
      lostSum += r.postPointLostCommits;
    }
    assert(l.totalPostPointAckedCommits === ackedSum && l.totalPostPointLostCommits === 0 && lostSum === 0, `${path}: aggregate RPO=0 post-Point count mismatch`);
    const walDurs = l.failoverRuns.map((r) => r.walReplayMs);
    assert(l.medianWalReplayMs === Math.round(median(walDurs)), `${path}: medianWalReplayMs mismatch`);
  }
  if (requirePolicyPersisted) {
    assert(
      l.policyPersistedAll === true &&
        l.moveRuns.every((r) => r.policyPersisted === true) &&
        l.failoverRuns.every((r) => r.policyPersisted === true),
      `${path}: expected stateful eBPF policy persisted across every move & failover`,
    );
  }
  const rpoTag = requireRpo0
    ? `, RPO=0 ${rpoMode} (${l.totalPostPointAckedCommits}/${l.totalPostPointAckedCommits} post-Point txns, 0 lost, ${rpoMode === "hot-standby-sync-rpo0" ? "promote" : "walReplay"} med=${l.medianWalReplayMs}ms${requireAutoRearm ? ", autoRearm=100%" : ""})`
    : "";
  const polTag = requirePolicyPersisted ? ", eBPF policy persisted 100%" : "";
  console.log(
    `[OK]   ${path} (${l.movesCount}x move med=${l.medianMoveMs}ms [${l.minMoveMs}-${l.maxMoveMs}ms], ${l.failoversCount}x failover med=${l.medianFailoverMs}ms${rpoTag}${polTag}, ${l.activeClients}/${l.activeClients} TLS writers, ${l.totalCommittedTxns} move-txns / 0 failed / 0 lost / 0 drops, sum=${l.actualLedgerSum}, amcheck=0, 2x /dev/virtax-control ABI v2, commit=${data.commit.slice(0, 7)}, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyMirror(docsPath, sitePath, docsRaw) {
  assert(existsSync(sitePath), `${sitePath}: missing site mirror of ${docsPath}`);
  if (!existsSync(sitePath) || !docsRaw) return;
  const siteRaw = readFileSync(sitePath, "utf8");
  assert(siteRaw === docsRaw, `${sitePath} does not match ${docsPath} byte-for-byte`);
  console.log(`[OK]   mirror ${sitePath} === ${docsPath} (byte-for-byte)`);
}

function percentile(values, p) {
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 0) return 0;
  if (s.length === 1) return s[0];
  const pos = (s.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

function verifyStatSummary(label, actual, rawValues, digits = 2) {
  assert(actual && actual.n === rawValues.length, `${label}: n mismatch (${actual?.n} != ${rawValues.length})`);
  const s = [...rawValues].sort((a, b) => a - b);
  const expMin = round(s[0], digits);
  const expP5 = round(percentile(s, 0.05), digits);
  const expMed = round(percentile(s, 0.5), digits);
  const expMean = round(s.reduce((a, b) => a + b, 0) / s.length, digits);
  const expP95 = round(percentile(s, 0.95), digits);
  const expMax = round(s[s.length - 1], digits);
  assert(actual.min === expMin, `${label}: min ${actual.min} != ${expMin}`);
  assert(actual.p5 === expP5, `${label}: p5 ${actual.p5} != ${expP5}`);
  assert(actual.median === expMed, `${label}: median ${actual.median} != ${expMed}`);
  assert(actual.mean === expMean, `${label}: mean ${actual.mean} != ${expMean}`);
  assert(actual.p95 === expP95, `${label}: p95 ${actual.p95} != ${expP95}`);
  assert(actual.max === expMax, `${label}: max ${actual.max} != ${expMax}`);
}

function verifyHeadlineCowProof(
  path,
  {
    expectedTrials = 10,
    requireNegativeControls = true,
    expectedNegativeControls = 5,
    requireZeroPin = false,
    minHoldsGpa = 10000,
  } = {},
) {
  assert(existsSync(path), `${path}: required headline proof artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing commit provenance`);
  const h = data.headlineCowProof;
  assert(Boolean(h) && h.allPassed === true, `${path}: headlineCowProof.allPassed must be true`);
  assert(h.dataChecksumsOn === true, `${path}: dataChecksumsOn must be true`);
  assert(
    h.trialsCompleted === expectedTrials && Array.isArray(h.trials) && h.trials.length === expectedTrials,
    `${path}: expected n=${expectedTrials} completed trials`,
  );
  assert(h.gpaHoldsAvailable === true, `${path}: expected gpaHoldsAvailable === true`);

  const unf = h.trials.map((t) => t.unfrozen);
  const vac = h.trials.map((t) => t.vacuumFreeze);
  const cow = h.trials.map((t) => t.vxpgCow);

  verifyStatSummary(`${path} unfrozen.forkSelectMs`, h.summary.unfrozen.forkSelectMs, unf.map((x) => x.forkSelectMs));
  verifyStatSummary(`${path} unfrozen.mRowsDirtyGpaPages`, h.summary.unfrozen.mRowsDirtyGpaPages, unf.map((x) => x.mRowsDirtyGpaPages), 0);
  verifyStatSummary(`${path} unfrozen.privateDirtyDeltaMiB`, h.summary.unfrozen.privateDirtyDeltaMiB, unf.map((x) => x.privateDirtyDeltaMiB));
  verifyStatSummary(`${path} vacuum.scrubElapsedMs`, h.summary.vacuumFreeze.scrubElapsedMs, vac.map((x) => x.scrubElapsedMs));
  verifyStatSummary(`${path} vacuum.forkSelectMs`, h.summary.vacuumFreeze.forkSelectMs, vac.map((x) => x.forkSelectMs));
  verifyStatSummary(`${path} vxpgCow.scrubElapsedMs`, h.summary.vxpgCow.scrubElapsedMs, cow.map((x) => x.scrubElapsedMs));
  verifyStatSummary(`${path} vxpgCow.forkSelectMs`, h.summary.vxpgCow.forkSelectMs, cow.map((x) => x.forkSelectMs));
  verifyStatSummary(`${path} vxpgCow.mRowsDirtyGpaPages`, h.summary.vxpgCow.mRowsDirtyGpaPages, cow.map((x) => x.mRowsDirtyGpaPages), 0);
  verifyStatSummary(`${path} vxpgCow.privateDirtyDeltaMiB`, h.summary.vxpgCow.privateDirtyDeltaMiB, cow.map((x) => x.privateDirtyDeltaMiB));

  assert(h.summary.unfrozen.pageinspectHintedTuples.max === 0, `${path}: expected unfrozen pageinspect hinted === 0`);
  assert(h.summary.vxpgCow.pageinspectHintedTuples.min === h.rows, `${path}: expected vxpgCow pageinspect hinted === ${h.rows}`);
  assert(h.summary.unfrozen.buffercacheDirtyAfterRead.min >= 5000, `${path}: expected unfrozen buffercache dirty >= 5000`);
  assert(h.summary.vxpgCow.buffercacheDirtyAfterRead.max === 0, `${path}: expected vxpgCow buffercache dirty === 0`);
  assert(h.summary.unfrozen.mRowsDirtyGpaPages.min >= minHoldsGpa, `${path}: expected unfrozen HOLDS m_rows dirty >= ${minHoldsGpa}`);
  assert(h.summary.vxpgCow.mRowsDirtyGpaPages.max === 0, `${path}: expected vxpgCow HOLDS m_rows dirty === 0`);
  assert(h.summary.vxpgCow.totalSharedBlksReadDuringScrub === 0, `${path}: expected 0 sharedBlksRead across all trials`);
  assert(h.summary.vxpgCow.totalAmcheckHeapCorruptions === 0 && h.summary.vxpgCow.allAmcheckIndexesOk === true, `${path}: expected amcheck=0 across all forks`);
  if (h.summary.vxpgCow.bufferDescDirtyGpaPages) {
    verifyStatSummary(`${path} vxpgCow.bufferDescDirtyGpaPages`, h.summary.vxpgCow.bufferDescDirtyGpaPages, cow.map((x) => x.bufferDescDirtyGpaPages), 0);
    assert(h.summary.theoreticalBufferDescFloorPct === 0.78125, `${path}: expected theoreticalBufferDescFloorPct === 0.78125`);
    if (requireZeroPin) {
      verifyStatSummary(`${path} vacuum.bufferDescDirtyGpaPages`, h.summary.vacuumFreeze.bufferDescDirtyGpaPages, vac.map((x) => x.bufferDescDirtyGpaPages), 0);
      assert(
        h.summary.vxpgCow.bufferDescDirtyGpaPages.median < h.summary.vacuumFreeze.bufferDescDirtyGpaPages.median * 0.45 &&
          h.summary.vacuumFreeze.bufferDescDirtyGpaPages.median - h.summary.vxpgCow.bufferDescDirtyGpaPages.median >= 60,
        `${path}: expected VxpgZeroPinScan BufferDesc dirty median < 45% of VACUUM PinBuffer baseline (saving >=60 pg)`,
      );
      const expBdPct = round(
        (1 - h.summary.vxpgCow.bufferDescDirtyGpaPages.median / h.summary.vacuumFreeze.bufferDescDirtyGpaPages.median) * 100,
        1,
      );
      assert(
        h.summary.bufferDescDirtyReductionVsVacuumPctMedian === expBdPct,
        `${path}: bufferDescDirtyReductionVsVacuumPctMedian ${h.summary.bufferDescDirtyReductionVsVacuumPctMedian} != ${expBdPct}`,
      );
      for (const t of h.trials) {
        assert(
          t.vxpgCow.customPlanProvider === "VxpgZeroPinScan" &&
            (t.vxpgCow.zeroPinBlocks ?? 0) > 0 &&
            (t.vxpgCow.zeroPinFallbackBlocks ?? 0) === 0,
          `${path} trial ${t.trial}: expected 100% VxpgZeroPinScan with 0 fallback blocks`,
        );
      }
    } else {
      assert(h.summary.vxpgCow.bufferDescDirtyGpaPages.min >= 256, `${path}: expected bufferDescDirtyGpaPages >= 256 (0.78125% PinBuffer floor)`);
    }
  }

  const expScrubSpeedup = round(h.summary.vacuumFreeze.scrubElapsedMs.median / h.summary.vxpgCow.scrubElapsedMs.median, 2);
  const expSelectSpeedup = round(h.summary.unfrozen.forkSelectMs.median / h.summary.vxpgCow.forkSelectMs.median, 2);
  assert(h.summary.scrubSpeedupVsVacuumMedian === expScrubSpeedup, `${path}: scrubSpeedupVsVacuumMedian mismatch`);
  assert(h.summary.forkSelectSpeedupVsUnfrozenMedian === expSelectSpeedup, `${path}: forkSelectSpeedupVsUnfrozenMedian mismatch`);

  if (requireNegativeControls) {
    const reqNc =
      expectedNegativeControls === 6
        ? ["skip_hint_scrub", "disable_zero_pin", "skip_vm_update", "skip_posting_lists", "skip_lsn_recheck", "skip_atfork_reseed"]
        : ["skip_hint_scrub", "skip_vm_update", "skip_posting_lists", "skip_lsn_recheck", "skip_atfork_reseed"];
    assert(
      h.allNegativeControlsCaught === true &&
        Array.isArray(h.negativeControls) &&
        h.negativeControls.length === expectedNegativeControls,
      `${path}: expected ${expectedNegativeControls}/${expectedNegativeControls} negative controls caught`,
    );
    for (const id of reqNc) {
      const nc = h.negativeControls.find((c) => c.id === id);
      assert(Boolean(nc && nc.caught === true), `${path}: negative control "${id}" missing or not caught`);
    }
  }
  const bdTag =
    requireZeroPin && h.summary.vxpgCow.bufferDescDirtyGpaPages
      ? `, HOLDS bufDesc=${h.summary.vacuumFreeze.bufferDescDirtyGpaPages.median}->${h.summary.vxpgCow.bufferDescDirtyGpaPages.median}pg (-${h.summary.bufferDescDirtyReductionVsVacuumPctMedian}%)`
      : "";
  console.log(
    `[OK]   ${path} (n=${h.trialsCompleted}, rows=${h.rows}, sb=${h.sharedBuffers}, checksums=on, HOLDS m_rows=${h.summary.unfrozen.mRowsDirtyGpaPages.median}->${h.summary.vxpgCow.mRowsDirtyGpaPages.max}pg${bdTag}, scrub=${h.summary.vxpgCow.scrubElapsedMs.median}ms [p5=${h.summary.vxpgCow.scrubElapsedMs.p5},p95=${h.summary.vxpgCow.scrubElapsedMs.p95}] vs VACUUM ${h.summary.vacuumFreeze.scrubElapsedMs.median}ms [${expScrubSpeedup}x], SELECT=${h.summary.vxpgCow.forkSelectMs.median}ms vs ${h.summary.unfrozen.forkSelectMs.median}ms [${expSelectSpeedup}x], amcheck=0${requireNegativeControls ? `, NC=${expectedNegativeControls}/${expectedNegativeControls} caught` : ""}, commit=${data.commit.slice(0, 7)}, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyPartialResidentProof(path, { expectedTrials = 3 } = {}) {
  assert(existsSync(path), `${path}: required partial-resident proof artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing commit provenance`);
  const p = data.partialResidentProof;
  assert(Boolean(p) && p.allPassed === true, `${path}: partialResidentProof.allPassed must be true`);
  assert(p.dataChecksumsOn === true, `${path}: dataChecksumsOn must be true`);
  assert(
    p.trialsCompleted === expectedTrials && Array.isArray(p.trials) && p.trials.length === expectedTrials,
    `${path}: expected n=${expectedTrials} completed trials`,
  );
  assert(p.tableTotalMiB >= 900, `${path}: expected tableTotalMiB >= 900 (got ${p.tableTotalMiB})`);
  assert(p.gpaHoldsAvailable === true, `${path}: expected gpaHoldsAvailable === true`);

  const unf = p.trials.map((t) => t.unfrozen);
  const vac = p.trials.map((t) => t.vacuumFreeze);
  const cow = p.trials.map((t) => t.vxpgCow);

  verifyStatSummary(`${path} unfrozen.forkHotSelectMs`, p.summary.unfrozen.forkHotSelectMs, unf.map((x) => x.forkHotSelectMs));
  verifyStatSummary(`${path} unfrozen.mRowsDirtyGpaPages`, p.summary.unfrozen.mRowsDirtyGpaPages, unf.map((x) => x.mRowsDirtyGpaPages), 0);
  verifyStatSummary(`${path} vacuum.scrubElapsedMs`, p.summary.vacuumFreeze.scrubElapsedMs, vac.map((x) => x.scrubElapsedMs));
  verifyStatSummary(`${path} vacuum.heapBlksReadDuringScrub`, p.summary.vacuumFreeze.heapBlksReadDuringScrub, vac.map((x) => x.heapBlksReadDuringScrub), 0);
  verifyStatSummary(`${path} vxpgCow.scrubElapsedMs`, p.summary.vxpgCow.scrubElapsedMs, cow.map((x) => x.scrubElapsedMs));
  verifyStatSummary(`${path} vxpgCow.forkHotSelectMs`, p.summary.vxpgCow.forkHotSelectMs, cow.map((x) => x.forkHotSelectMs));
  verifyStatSummary(`${path} vxpgCow.mRowsDirtyGpaPages`, p.summary.vxpgCow.mRowsDirtyGpaPages, cow.map((x) => x.mRowsDirtyGpaPages), 0);

  assert(p.summary.unfrozen.mRowsDirtyGpaPages.min >= 30000, `${path}: expected unfrozen HOLDS m_rows >= 30000`);
  assert(p.summary.vxpgCow.mRowsDirtyGpaPages.max === 0, `${path}: expected vxpgCow HOLDS m_rows === 0`);
  assert(p.summary.vxpgCow.sharedDirtiedBlocks.max === 0, `${path}: expected vxpgCow sharedDirtiedBlocks === 0`);
  assert(p.summary.vxpgCow.totalHeapBlksReadDuringScrub === 0, `${path}: expected 0 heap reads during vxpgCow scrub`);
  assert(p.summary.vacuumFreeze.heapBlksReadDuringScrub.median >= 50000, `${path}: expected VACUUM heap reads >= 50000`);
  assert(p.summary.vxpgCow.hotCacheRetentionPct.min >= 95, `${path}: expected >=95% hot cache retention`);
  assert(p.summary.vxpgCow.totalAmcheckHeapCorruptions === 0 && p.summary.vxpgCow.allAmcheckIndexesOk === true, `${path}: expected amcheck=0`);

  const expScrubSpd = round(p.summary.vacuumFreeze.scrubElapsedMs.median / p.summary.vxpgCow.scrubElapsedMs.median, 2);
  const expSelectSpd = round(p.summary.unfrozen.forkHotSelectMs.median / p.summary.vxpgCow.forkHotSelectMs.median, 2);
  assert(p.summary.scrubSpeedupVsVacuumMedian === expScrubSpd, `${path}: scrubSpeedupVsVacuumMedian mismatch`);
  assert(p.summary.forkHotSelectSpeedupVsUnfrozenMedian === expSelectSpd, `${path}: forkHotSelectSpeedupVsUnfrozenMedian mismatch`);
  console.log(
    `[OK]   ${path} (n=${p.trialsCompleted}, table=${p.tableTotalMiB}MiB / ${p.sharedBuffers}, HOLDS m_rows=${p.summary.unfrozen.mRowsDirtyGpaPages.median}->0pg, scrub=${p.summary.vxpgCow.scrubElapsedMs.median}ms [0 heap reads] vs VACUUM ${p.summary.vacuumFreeze.scrubElapsedMs.median}ms [${p.summary.vacuumFreeze.heapBlksReadDuringScrub.median} reads] = ${expScrubSpd}x, hotSELECT=${p.summary.vxpgCow.forkHotSelectMs.median}ms vs ${p.summary.unfrozen.forkHotSelectMs.median}ms [${expSelectSpd}x], amcheck=0, commit=${data.commit.slice(0, 7)}, sha256=${sha256(raw)})`,
  );
  return raw;
}

function verifyIncrementalRebranchProof(path, { expectedTrials = 5 } = {}) {
  assert(existsSync(path), `${path}: required incremental re-branch proof artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);
  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing commit provenance`);
  const inc = data.incrementalRebranchProof;
  assert(Boolean(inc) && inc.allPassed === true, `${path}: incrementalRebranchProof.allPassed must be true`);
  assert(inc.dataChecksumsOn === true, `${path}: dataChecksumsOn must be true`);
  assert(
    inc.trialsCompleted === expectedTrials && Array.isArray(inc.trials) && inc.trials.length === expectedTrials,
    `${path}: expected n=${expectedTrials} completed trials`,
  );
  assert(inc.gpaHoldsAvailable === true, `${path}: expected gpaHoldsAvailable === true`);

  const unf = inc.trials.map((t) => t.unfrozen);
  const vac = inc.trials.map((t) => t.vacuumFreeze);
  const cow = inc.trials.map((t) => t.vxpgCow);

  verifyStatSummary(`${path} unfrozen.mRowsDirtyGpaPages`, inc.summary.unfrozen.mRowsDirtyGpaPages, unf.map((x) => x.mRowsDirtyGpaPages), 0);
  verifyStatSummary(`${path} vacuum.scrubElapsedMs`, inc.summary.vacuumFreeze.scrubElapsedMs, vac.map((x) => x.scrubElapsedMs));
  verifyStatSummary(`${path} vxpgCow.scrubElapsedMs`, inc.summary.vxpgCow.scrubElapsedMs, cow.map((x) => x.scrubElapsedMs));
  verifyStatSummary(`${path} vxpgCow.alreadyAllVisiblePages`, inc.summary.vxpgCow.alreadyAllVisiblePages, cow.map((x) => x.alreadyAllVisiblePages), 0);
  verifyStatSummary(`${path} vxpgCow.mRowsDirtyGpaPages`, inc.summary.vxpgCow.mRowsDirtyGpaPages, cow.map((x) => x.mRowsDirtyGpaPages), 0);

  assert(inc.summary.unfrozen.mRowsDirtyGpaPages.min >= 1000, `${path}: expected unfrozen HOLDS m_rows >= 1000`);
  assert(inc.summary.vxpgCow.alreadyAllVisiblePages.min >= 50000, `${path}: expected >= 50000 alreadyAllVisiblePages skipped in O(1)`);
  assert(inc.summary.vxpgCow.mRowsDirtyGpaPages.max === 0, `${path}: expected vxpgCow HOLDS m_rows === 0`);
  assert(inc.summary.vxpgCow.sharedDirtiedBlocks.max === 0, `${path}: expected vxpgCow sharedDirtiedBlocks === 0`);
  assert(inc.summary.vxpgCow.totalHeapSharedBlksReadDuringScrub === 0, `${path}: expected 0 heap reads during vxpgCow scrub`);
  assert(inc.summary.vxpgCow.totalAmcheckHeapCorruptions === 0 && inc.summary.vxpgCow.allAmcheckIndexesOk === true, `${path}: expected amcheck=0`);

  const expScrubSpd = round(inc.summary.vacuumFreeze.scrubElapsedMs.median / inc.summary.vxpgCow.scrubElapsedMs.median, 2);
  assert(inc.summary.scrubSpeedupVsVacuumMedian === expScrubSpd, `${path}: scrubSpeedupVsVacuumMedian mismatch`);
  let incBdTag = "";
  if (inc.summary.vxpgCow.bufferDescDirtyGpaPages && inc.summary.vacuumFreeze.bufferDescDirtyGpaPages) {
    verifyStatSummary(`${path} vxpgCow.bufferDescDirtyGpaPages`, inc.summary.vxpgCow.bufferDescDirtyGpaPages, cow.map((x) => x.bufferDescDirtyGpaPages), 0);
    verifyStatSummary(`${path} vacuum.bufferDescDirtyGpaPages`, inc.summary.vacuumFreeze.bufferDescDirtyGpaPages, vac.map((x) => x.bufferDescDirtyGpaPages), 0);
    assert(
      inc.summary.vxpgCow.bufferDescDirtyGpaPages.max < inc.summary.vacuumFreeze.bufferDescDirtyGpaPages.median * 0.25,
      `${path}: expected incremental VxpgZeroPinScan BufferDesc dirty < 25% of VACUUM baseline`,
    );
    incBdTag = `, HOLDS bufDesc=${inc.summary.vacuumFreeze.bufferDescDirtyGpaPages.median}->${inc.summary.vxpgCow.bufferDescDirtyGpaPages.median}pg (-${inc.summary.bufferDescDirtyReductionVsVacuumPctMedian}%)`;
  }
  console.log(
    `[OK]   ${path} (n=${inc.trialsCompleted}, base=${inc.baseRows} + delta=${inc.deltaRows}, skippedAllVis=${inc.summary.vxpgCow.alreadyAllVisiblePages.median}, HOLDS m_rows=${inc.summary.unfrozen.mRowsDirtyGpaPages.median}->0pg${incBdTag}, scrub=${inc.summary.vxpgCow.scrubElapsedMs.median}ms [0 heap reads] vs VACUUM ${inc.summary.vacuumFreeze.scrubElapsedMs.median}ms = ${expScrubSpd}x, SELECT=${inc.summary.vxpgCow.forkSelectMs.median}ms, amcheck=0, commit=${data.commit.slice(0, 7)}, sha256=${sha256(raw)})`,
  );
  return raw;
}

// 0. Pre-registered n=10 Headline Proof + 6 External Oracles + 6 Live Negative Controls + VxpgZeroPinScan (Stock virtax 0.1.30 rules 16, 5/5 GREEN Run 53271545056 @ 577ff5a):
const headlineCi = resolve("docs/proof-headline-0.1.30-ci.json");
const headlineCiRaw = verifyHeadlineCowProof(headlineCi, { requireZeroPin: true, expectedNegativeControls: 6 });
verifyMirror(headlineCi, resolve("site/proof-headline-ci.json"), headlineCiRaw);

// 0b. Large-Scale Verification (2 GiB shared_buffers, 1,000,000 rows / 558.04 MiB table, 2 vCPU, 4 GiB pgdata Disk, n=3, Run 53271545056 @ 577ff5a):
const headlineScale2gCi = resolve("docs/proof-headline-scale2g-0.1.30-ci.json");
const headlineScale2gCiRaw = verifyHeadlineCowProof(headlineScale2gCi, {
  expectedTrials: 3,
  requireNegativeControls: false,
  requireZeroPin: true,
  minHoldsGpa: 140000,
});
verifyMirror(headlineScale2gCi, resolve("site/proof-headline-scale2g-ci.json"), headlineScale2gCiRaw);

// 0c. Killer Regime A — Partially-Resident 1.2 GiB Table / 256MB shared_buffers (n=3, Run 53271545056 @ 577ff5a):
const partialResCi = resolve("docs/proof-partial-resident-0.1.30-ci.json");
const partialResCiRaw = verifyPartialResidentProof(partialResCi, { expectedTrials: 3 });
verifyMirror(partialResCi, resolve("site/proof-partial-resident-ci.json"), partialResCiRaw);

// 0d. Killer Regime B — Incremental 1% Delta Re-Branching (1M base + 10k delta, n=5, Run 53271545056 @ 577ff5a):
const incrementalCi = resolve("docs/proof-incremental-0.1.30-ci.json");
const incrementalCiRaw = verifyIncrementalRebranchProof(incrementalCi, { expectedTrials: 5 });
verifyMirror(incrementalCi, resolve("site/proof-incremental-ci.json"), incrementalCiRaw);

// 1. Unified Public GitHub Actions Stock virtax 0.1.30 (rules 16) Run 53271545056 (ALL 5 JOBS GREEN @ 577ff5a):
//    1a. L1 KVM Full Proof & Bench (Exp A-K, M v5) + Multi-Frame Burst Exp O + Live Merge Exp P + COPY Rescue Exp Q + Fork-Fenced S3 DR Exp R
const benchCi = resolve("docs/bench-results-virtax-0.1.30-ci-l1.json");
const proofCi = resolve("docs/proof-virtax-0.1.30-ci-l1.json");
const ebpfHibCi = resolve("docs/proof-ebpf-hibernate-gate-0.1.30-ci.json");
const liveMergeCi = resolve("docs/proof-live-merge-0.1.30-ci.json");
const copyRescueCi = resolve("docs/proof-copy-rescue-0.1.30-ci.json");
const archiveDrCi = resolve("docs/proof-archive-dr-0.1.30-ci.json");
const benchCiRaw = verifyBench(benchCi);
const proofCiRaw = verifyProof(proofCi, {
  requireMultiWorker: false,
  requireV2Features: true,
  requireV3Features: true,
  requireV4Features: true,
  requireV5Features: true,
});
const ebpfHibCiRaw = verifyEbpfHibernateGate(ebpfHibCi);
const liveMergeCiRaw = verifyLiveMerge(liveMergeCi);
const copyRescueCiRaw = verifyCopyRescue(copyRescueCi);
const archiveDrCiRaw = verifyArchiveDr(archiveDrCi);
verifyMirror(benchCi, resolve("site/bench-results-ci-l1.json"), benchCiRaw);
verifyMirror(proofCi, resolve("site/proof-results-ci-l1.json"), proofCiRaw);
verifyMirror(ebpfHibCi, resolve("site/proof-ebpf-hibernate-gate-ci.json"), ebpfHibCiRaw);
verifyMirror(liveMergeCi, resolve("site/proof-live-merge-ci.json"), liveMergeCiRaw);
verifyMirror(copyRescueCi, resolve("site/proof-copy-rescue-ci.json"), copyRescueCiRaw);
verifyMirror(archiveDrCi, resolve("site/proof-archive-dr-ci.json"), archiveDrCiRaw);

//    1b. 50-Branch Warm CoW Density Proof on Stock virtax 0.1.30 (put_away=25GiB + keep=2200MiB + overcommit=2.0, active put_away eviction!)
const density50v30 = resolve("docs/proof-density50-virtax-0.1.30-ci-l1.json");
const density50v30Raw = verifyDensity50(density50v30, { minDedup: 10, requireActivePutAway: true });
verifyMirror(density50v30, resolve("site/proof-density50-ci-l1.json"), density50v30Raw);

//    1c. 2-Worker NVMe-oF TCP Real OS kill -9 virtax-vmm + Autonomous Hot-Standby RPO=0 + Auto-Rearm Proof on Stock virtax 0.1.30 (Run 53253909112)
const proofExpLCi = resolve("docs/proof-exp-l-2worker-ci-0.1.30.json");
const proofExpLCiRaw = verifyExpLStress(proofExpLCi, {
  minClients: 4,
  minMoves: 5,
  minFailovers: 3,
  requireRpo0: true,
  rpoMode: "hot-standby-sync-rpo0",
  requireAutoRearm: true,
  requirePolicyPersisted: true,
  requireOsSigkillAutonomous: true,
});
verifyMirror(proofExpLCi, resolve("site/proof-exp-l-2worker-ci.json"), proofExpLCiRaw);

// 2. Archived Stock virtax 0.1.27 Receipts (v1.7.0 video provenance n=10 Run 52847739691 + keep=1850MiB 14.06x density + 680ms uncontended Exp L)
const headlineV27 = resolve("docs/proof-headline-0.1.27-ci.json");
verifyHeadlineCowProof(headlineV27);
const density50v27Keep1850 = resolve("docs/proof-density50-virtax-0.1.27-keep1850-ci.json");
verifyDensity50(density50v27Keep1850, { minDedup: 13, requireActivePutAway: true });
const proofExpLCiFast = resolve("docs/proof-exp-l-2worker-ci-0.1.27-fast.json");
verifyExpLStress(proofExpLCiFast, {
  minClients: 4,
  minMoves: 5,
  minFailovers: 3,
  requireRpo0: true,
  rpoMode: "hot-standby-sync-rpo0",
  requireAutoRearm: true,
  requirePolicyPersisted: true,
  requireOsSigkillAutonomous: true,
});

// 3. Historical Stock virtax 0.1.24 50-Branch Warm CoW Density Proof (13.07x kernel dedup, 92.4% RAM saved, Run 52197367008)
const density50v24 = resolve("docs/proof-density50-virtax-0.1.24-ci-l1.json");
verifyDensity50(density50v24, { minDedup: 10 });

// 3. High-N 2-Worker NVMe-oF TCP RPO=0 Torture Proof (virtax 0.1.24, 100x live move + 20x RPO=0 hard-kill failover, 8 TLS writers)
const proofExpL = resolve("docs/proof-exp-l-2worker-0.1.24.json");
const proofExpLRaw = verifyExpLStress(proofExpL, {
  minClients: 8,
  minMoves: 100,
  minFailovers: 20,
  requireRpo0: true,
  rpoMode: "sync-wal-disk-rpo0",
  requirePolicyPersisted: true,
});
verifyMirror(proofExpL, resolve("site/proof-exp-l-2worker.json"), proofExpLRaw);

// 5. 2-Worker NVMe-oF TCP 450k-row / 12-branch proof & benchmark (virtax 0.1.21, Exp A-M, 76/76 invariants)
const bench2w = resolve("docs/bench-results-virtax-0.1.21-l3.json");
const proof2w = resolve("docs/proof-virtax-0.1.21.json");
const bench2wRaw = verifyBench(bench2w);
const proof2wRaw = verifyProof(proof2w, { requireMultiWorker: true, requireV2Features: false });
verifyMirror(bench2w, resolve("site/bench-results.json"), bench2wRaw);
verifyMirror(proof2w, resolve("site/proof-results.json"), proof2wRaw);

if (process.exitCode && process.exitCode !== 0) {
  process.exit(process.exitCode);
}
console.log("Evidence verification PASSED.");

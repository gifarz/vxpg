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

function verifyProof(path) {
  assert(existsSync(path), `${path}: required proof artifact is missing`);
  if (!existsSync(path)) return "";
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw);

  assert(typeof data.commit === "string" && data.commit.length >= 7, `${path}: missing runtime commit provenance`);
  assert(
    typeof data.serviceImagesTag === "string" && data.serviceImagesTag.length >= 7,
    `${path}: missing runtime serviceImagesTag provenance`,
  );

  // 1. Concurrent writer fork invariants & recomputed aggregates
  const cwf = data.concurrentWriterFork;
  assert(cwf && Array.isArray(cwf.trials) && cwf.trials.length >= 1, `${path}: missing concurrentWriterFork.trials`);
  let totalPassed = 0;
  let totalChecks = 0;
  let totalCommitted = 0;
  let totalFailed = 0;
  assert(
    data.config?.logicalSubscriptionEnabled === true,
    `${path}: config.logicalSubscriptionEnabled must be true for full Proof v2`,
  );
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

  // 2. Warm shared_buffers continuity (recomputed medians including repeat queries)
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

  // 3. CoW memory density (symmetric idle + post-query verification)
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

  // 4. Two-phase PrepareCapture A/B verification (Experiment D)
  assert(Boolean(data.twoPhaseCaptureAB), `${path}: missing twoPhaseCaptureAB (Experiment D)`);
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

  // 5. Multiplexed TLS continuity across Hibernate/Wake & Promote (Experiment E)
  assert(Boolean(data.multiplexedTlsContinuity), `${path}: missing multiplexedTlsContinuity (Experiment E)`);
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

  // 6. Live-cluster OS SIGKILL SQLite WAL recovery (Experiment F)
  assert(Boolean(data.liveSigkillRecovery), `${path}: missing liveSigkillRecovery (Experiment F)`);
  if (data.liveSigkillRecovery) {
    const f = data.liveSigkillRecovery;
    assert(Array.isArray(f.scenarios) && f.scenarios.length >= 2, `${path}: expected >= 2 live SIGKILL scenarios`);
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

  // 7. Wire-level TLS+SCRAM traffic shadowing & promote gate (Experiment G)
  assert(Boolean(data.liveTrafficShadow), `${path}: missing liveTrafficShadow (Experiment G)`);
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

  // 8. Automated O(log N) VirtaX CoW Point regression bisection (Experiment H)
  assert(Boolean(data.livePointBisect), `${path}: missing livePointBisect (Experiment H)`);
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

  // 9. virtax_host.ko PostgreSQL hint-bit CoW A/B diagnosis & VACUUM FREEZE fix (Experiment I)
  assert(Boolean(data.cowHintBitAB), `${path}: missing cowHintBitAB (Experiment I)`);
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

  // 10. Per-branch VirtaX eBPF isolation + Secret Store password rotation + API Bearer auth (Experiment J)
  assert(Boolean(data.ebpfIsolationAndSecrets), `${path}: missing ebpfIsolationAndSecrets (Experiment J)`);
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

  // 11. Real PG17 Extended Query Parse/Bind + session SET rehydration across Hibernate & Promote (Experiment K)
  assert(Boolean(data.extendedQueryRehydration), `${path}: missing extendedQueryRehydration (Experiment K)`);
  if (data.extendedQueryRehydration) {
    const k = data.extendedQueryRehydration;
    assert(k.allPassed === true, `${path}: extendedQueryRehydration.allPassed must be true`);
    assert(k.droppedConnections === 0, `${path}: expected 0 drops in Exp K`);
    assert(k.statementsRehydrated >= 2 && k.setsRehydrated >= 2, `${path}: expected >=2 statement & SET rehydrations`);
    assert(k.promotedFromMachineId !== k.promotedToMachineId, `${path}: Exp K promote must change machineId`);
  }

  // 12. Strict Multi-worker Live Move & Failover (Experiment L)
  assert(Boolean(data.multiWorkerMoveAndFailover), `${path}: missing multiWorkerMoveAndFailover (Experiment L)`);
  if (data.multiWorkerMoveAndFailover) {
    const l = data.multiWorkerMoveAndFailover;
    assert(l.allPassed === true, `${path}: multiWorkerMoveAndFailover.allPassed must be true`);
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

  const extraSummary = [
    data.liveTrafficShadow
      ? `TLS shadow ${data.liveTrafficShadow.safeCandidate.replayedQueries}q safe / ${data.liveTrafficShadow.brokenCandidate.errorDivergences} err + ${data.liveTrafficShadow.brokenCandidate.checksumDivergences} hash blocked`
      : null,
    data.livePointBisect
      ? `Point bisect #${data.livePointBisect.firstBadIndex}/${data.livePointBisect.totalPoints} in ${data.livePointBisect.forksTested} forks`
      : null,
    data.cowHintBitAB
      ? `CoW freeze ${data.cowHintBitAB.privateDirtyReductionPct ?? "?"}% less Private_Dirty (${data.cowHintBitAB.speedupRatio}x)`
      : null,
    data.ebpfIsolationAndSecrets ? `eBPF+Secrets+Auth OK` : null,
    data.extendedQueryRehydration
      ? `Parse/Bind+SET (${data.extendedQueryRehydration.statementsRehydrated} rehydrated, 0 drops)`
      : null,
    data.multiWorkerMoveAndFailover?.liveMove && data.multiWorkerMoveAndFailover?.workerFailover
      ? `2-worker move ${data.multiWorkerMoveAndFailover.liveMove.durationMs}ms + failover ${data.multiWorkerMoveAndFailover.workerFailover.failoverMs}ms (0 drops)`
      : null,
  ]
    .filter(Boolean)
    .join(", ");

  console.log(
    `[OK]   ${path} (${totalPassed}/${totalChecks} invariants, ${cwf.medianSpeedupVsDumpRestore}x median / ${cwf.ratioOfMedians}x ratio vs pg_dump/restore, ${wsb.medianFirstQuerySpeedup}x warm first query, repeat ${warmRepeatMed}ms warm vs ${coldRepeatMed}ms cold, ${data.cowMemoryDensity.idleMemorySavingsPct}% idle / ${data.cowMemoryDensity.memorySavingsPct}% post-query RAM saved, PrepareCapture hook ${data.twoPhaseCaptureAB.medianTwoPhaseHookMs}ms vs ${data.twoPhaseCaptureAB.medianSinglePhaseHookMs}ms (${data.twoPhaseCaptureAB.hookReductionRatio}x in-hook, e2e ${data.twoPhaseCaptureAB.medianTwoPhaseTotalMs}ms vs ${data.twoPhaseCaptureAB.medianSinglePhaseCaptureMs}ms), TLS ${data.multiplexedTlsContinuity.clientCount}/${data.multiplexedTlsContinuity.clientCount} survived + CancelRequest ${data.multiplexedTlsContinuity.cancelLatencyMs}ms, live SIGKILL ${data.liveSigkillRecovery.scenarios.length}/${data.liveSigkillRecovery.scenarios.length} clean${extraSummary ? `, ${extraSummary}` : ""}, sha256=${sha256(raw)})`,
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

const benchDocs = resolve("docs/bench-results-virtax-0.1.21-l3.json");
const proofDocs = resolve("docs/proof-virtax-0.1.21.json");
const benchRaw = verifyBench(benchDocs);
const proofRaw = verifyProof(proofDocs);
verifyMirror(benchDocs, resolve("site/bench-results.json"), benchRaw);
verifyMirror(proofDocs, resolve("site/proof-results.json"), proofRaw);

if (process.exitCode && process.exitCode !== 0) {
  process.exit(process.exitCode);
}
console.log("Evidence verification PASSED.");

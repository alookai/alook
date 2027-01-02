import {
  calendarDayKeyDaysAgo,
  providerQuotaFingerprint,
  shouldSkipQuotaRefresh,
  type DailyTurnEndSummary,
  type DailyUsageSnapshot,
  type HostAgentActivity,
  type ProviderQuotaSnapshot,
} from "@alook/shared";

const WORKING_USAGE_SYNC_COALESCE_MS = 45_000;

export function applyUnavailableUsageToWindow(
  agentId: string,
  unavailableBackendId: string,
  usageWindow: { usageDay: string; snapshots: DailyUsageSnapshot[] },
): void {
  const existingToday = usageWindow.snapshots.find((snapshot) => snapshot.day === usageWindow.usageDay);
  const hasRecordedTokens = (m: { input: number | null; output: number | null; cache: number | null }): boolean =>
    typeof m.input === "number" || typeof m.output === "number" || typeof m.cache === "number";
  const hasSameBackendRecordedTokens = existingToday?.breakdowns?.length
    ? existingToday.breakdowns.some(
      (entry) => entry.backendId === unavailableBackendId && hasRecordedTokens(entry.metrics),
    )
    : Boolean(existingToday && hasRecordedTokens(existingToday.metrics));
  if (!existingToday) {
    usageWindow.snapshots.push({
      botId: agentId,
      day: usageWindow.usageDay,
      metrics: { input: null, output: null, cache: null },
    });
    return;
  }
  if (hasSameBackendRecordedTokens) return;
  const existingActiveMs = existingToday.metrics.activeMs;
  const nextBreakdowns: NonNullable<NonNullable<typeof existingToday>["breakdowns"]> = [];
  const addSat = (acc: number, n: number) => Math.min(Number.MAX_SAFE_INTEGER, acc + n);
  let input = 0, output = 0, cache = 0, hasTokens = false;
  for (const entry of existingToday.breakdowns ?? []) {
    if (entry.backendId === unavailableBackendId) {
      if (entry.metrics.activeMs !== undefined && entry.metrics.activeMs !== null) {
        nextBreakdowns.push({
          backendId: entry.backendId,
          model: entry.model,
          metrics: { input: null, output: null, cache: null, activeMs: entry.metrics.activeMs },
        });
      }
      continue;
    }
    nextBreakdowns.push(entry);
    const m = entry.metrics;
    if (hasRecordedTokens(m)) {
      hasTokens = true;
      if (typeof m.input === "number") input = addSat(input, m.input);
      if (typeof m.output === "number") output = addSat(output, m.output);
      if (typeof m.cache === "number") cache = addSat(cache, m.cache);
    }
  }
  usageWindow.snapshots = usageWindow.snapshots.filter((snapshot) => snapshot.day !== usageWindow.usageDay);
  usageWindow.snapshots.push({
    botId: agentId,
    day: usageWindow.usageDay,
    metrics: {
      input: hasTokens ? input : null,
      output: hasTokens ? output : null,
      cache: hasTokens ? cache : null,
      ...(existingActiveMs !== undefined ? { activeMs: existingActiveMs } : {}),
    },
    ...(nextBreakdowns.length > 0 ? { breakdowns: nextBreakdowns } : {}),
  });
}

export function createDaemonTelemetryDedupeTracker() {
  const lastQuotaSent = new Map<
    ProviderQuotaSnapshot["agentBackendId"],
    { fingerprint: string; persistedAtMs: number; expiresAtMs: number | null }
  >();
  const fullUsageSyncedAgents = new Set<string>();
  const lastSyncedDayByAgent = new Map<string, string>();
  const dirtyDaysByAgent = new Map<string, Map<string, number>>();
  const dirtySeqByPayload = new WeakMap<HostAgentActivity, number>();
  const workingUsageTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let dirtySeq = 0;

  const cancelWorkingUsageTimer = (agentId: string): void => {
    const timer = workingUsageTimers.get(agentId);
    if (!timer) return;
    clearTimeout(timer);
    workingUsageTimers.delete(agentId);
  };
  const markQuotaSent = (snapshot: ProviderQuotaSnapshot, nowMs = Date.now()): void => {
    const obs = snapshot.observation;
    lastQuotaSent.set(snapshot.agentBackendId, {
      fingerprint: providerQuotaFingerprint(obs),
      persistedAtMs: nowMs,
      expiresAtMs: obs.status === "available" ? nowMs + obs.freshForSeconds * 1_000 : null,
    });
  };

  return {
    markQuotaSent,
    clearQuotaSent: (backend: ProviderQuotaSnapshot["agentBackendId"]) => { lastQuotaSent.delete(backend); },
    shouldResendReadyQuota: (
      backend: ProviderQuotaSnapshot["agentBackendId"],
      snapshot: ProviderQuotaSnapshot,
      nowMs = Date.now(),
    ) => !shouldSkipQuotaRefresh(
      lastQuotaSent.get(backend),
      providerQuotaFingerprint(snapshot.observation),
      snapshot.observation,
      nowMs,
    ),
    currentDirtySeq: () => dirtySeq,
    tagPayloadDirtySeq: (payload: HostAgentActivity, seq: number) => { dirtySeqByPayload.set(payload, seq); },
    markDirtyDays: (agentId: string, days: Iterable<string>) => {
      let bucket = dirtyDaysByAgent.get(agentId);
      for (const day of days) {
        if (!day) continue;
        if (!bucket) {
          bucket = new Map();
          dirtyDaysByAgent.set(agentId, bucket);
        }
        bucket.set(day, ++dirtySeq);
      }
    },
    recordReportedActivity: (payload: HostAgentActivity, maxDirtySeq?: number) => {
      if (payload.quota) markQuotaSent(payload.quota);
      if (!payload.usageDay) return;
      fullUsageSyncedAgents.add(payload.agentId);
      lastSyncedDayByAgent.set(payload.agentId, payload.usageDay);
      const dirty = dirtyDaysByAgent.get(payload.agentId);
      if (!dirty) return;
      const cutoff = maxDirtySeq ?? dirtySeqByPayload.get(payload) ?? Number.POSITIVE_INFINITY;
      for (const s of payload.dailyUsage ?? []) {
        if ((dirty.get(s.day) ?? 0) <= cutoff) dirty.delete(s.day);
      }
      for (const t of payload.dailyTurnEnds ?? []) {
        if ((dirty.get(t.day) ?? 0) <= cutoff) dirty.delete(t.day);
      }
      const oldest = calendarDayKeyDaysAgo(payload.usageDay, 29);
      for (const day of dirty.keys()) if (day < oldest) dirty.delete(day);
      if (dirty.size === 0) dirtyDaysByAgent.delete(payload.agentId);
    },
    filterUsageWindow: (
      agentId: string,
      usageWindow: { usageDay: string; snapshots: DailyUsageSnapshot[]; turnEnds?: DailyTurnEndSummary[] } | null,
      fullWindow: boolean,
    ) => {
      const snapshots = usageWindow?.snapshots ?? [];
      const turnEnds = usageWindow?.turnEnds ?? [];
      if (!usageWindow || fullWindow || !fullUsageSyncedAgents.has(agentId)) return { snapshots, turnEnds };
      const today = usageWindow.usageDay;
      const yesterday = calendarDayKeyDaysAgo(today, 1);
      const lastDay = lastSyncedDayByAgent.get(agentId);
      if (!lastDay || lastDay < yesterday) return { snapshots, turnEnds };
      const dirty = new Set<string>([today]);
      if (lastDay !== today) dirty.add(yesterday);
      for (const day of dirtyDaysByAgent.get(agentId)?.keys() ?? []) dirty.add(day);
      return {
        snapshots: snapshots.filter((s) => dirty.has(s.day)),
        turnEnds: turnEnds.filter((s) => dirty.has(s.day)),
      };
    },
    scheduleWorkingUsageTimer: (agentId: string, onFire: () => void) => {
      if (workingUsageTimers.has(agentId)) return;
      const timer = setTimeout(() => {
        workingUsageTimers.delete(agentId);
        onFire();
      }, WORKING_USAGE_SYNC_COALESCE_MS);
      timer.unref?.();
      workingUsageTimers.set(agentId, timer);
    },
    cancelWorkingUsageTimer,
    clearAllWorkingUsageTimers: () => { for (const id of [...workingUsageTimers.keys()]) cancelWorkingUsageTimer(id); },
    clearAgent: (agentId: string) => {
      cancelWorkingUsageTimer(agentId);
      fullUsageSyncedAgents.delete(agentId);
      lastSyncedDayByAgent.delete(agentId);
      dirtyDaysByAgent.delete(agentId);
    },
  };
}

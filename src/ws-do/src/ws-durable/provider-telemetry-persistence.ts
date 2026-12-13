import {
  calendarDayKeyDaysAgo,
  DAILY_QUOTA_HISTORY_WINDOW_DAYS,
  type DailyUsageSnapshot,
  type ProviderQuotaSnapshot,
  type WorkThreadDailyUsageSnapshot,
} from "@alook/shared";

const USAGE_UPSERT_SQL = `
  INSERT INTO community_bot_daily_token_usage (
    bot_id, day,
    input_tokens, output_tokens, cache_tokens,
    active_ms,
    breakdowns,
    updated_at
  )
  SELECT ?, ?, ?, ?, ?, ?, ?, ?
  WHERE EXISTS (
    SELECT 1 FROM community_bot_binding
    WHERE user_id = ? AND machine_id = ?
  )
  ON CONFLICT(bot_id, day) DO UPDATE SET
    input_tokens = excluded.input_tokens,
    output_tokens = excluded.output_tokens,
    cache_tokens = excluded.cache_tokens,
    active_ms = CASE
      WHEN excluded.active_ms IS NULL THEN community_bot_daily_token_usage.active_ms
      WHEN community_bot_daily_token_usage.active_ms IS NULL THEN excluded.active_ms
      ELSE MAX(community_bot_daily_token_usage.active_ms, excluded.active_ms)
    END,
    breakdowns = excluded.breakdowns,
    updated_at = excluded.updated_at
  WHERE community_bot_daily_token_usage.input_tokens IS NOT excluded.input_tokens
     OR community_bot_daily_token_usage.output_tokens IS NOT excluded.output_tokens
     OR community_bot_daily_token_usage.cache_tokens IS NOT excluded.cache_tokens
     OR (CASE
       WHEN excluded.active_ms IS NULL THEN community_bot_daily_token_usage.active_ms
       WHEN community_bot_daily_token_usage.active_ms IS NULL THEN excluded.active_ms
       ELSE MAX(community_bot_daily_token_usage.active_ms, excluded.active_ms)
     END) IS NOT community_bot_daily_token_usage.active_ms
     OR community_bot_daily_token_usage.breakdowns IS NOT excluded.breakdowns`;

const WORK_THREAD_USAGE_UPSERT_SQL = `
  INSERT INTO work_thread_daily_token_usage (
    machine_id, owner_user_id, day,
    input_tokens, output_tokens, cache_tokens,
    active_ms,
    breakdowns,
    updated_at
  )
  SELECT id, user_id, ?, ?, ?, ?, ?, ?, ?
  FROM community_machine
  WHERE id = ? AND user_id = ?
  ON CONFLICT(machine_id, day) DO UPDATE SET
    owner_user_id = excluded.owner_user_id,
    input_tokens = excluded.input_tokens,
    output_tokens = excluded.output_tokens,
    cache_tokens = excluded.cache_tokens,
    active_ms = COALESCE(excluded.active_ms, work_thread_daily_token_usage.active_ms),
    breakdowns = excluded.breakdowns,
    updated_at = excluded.updated_at
  WHERE work_thread_daily_token_usage.owner_user_id IS NOT excluded.owner_user_id
     OR work_thread_daily_token_usage.input_tokens IS NOT excluded.input_tokens
     OR work_thread_daily_token_usage.output_tokens IS NOT excluded.output_tokens
     OR work_thread_daily_token_usage.cache_tokens IS NOT excluded.cache_tokens
     OR COALESCE(excluded.active_ms, work_thread_daily_token_usage.active_ms) IS NOT work_thread_daily_token_usage.active_ms
     OR work_thread_daily_token_usage.breakdowns IS NOT excluded.breakdowns`;

const QUOTA_REPLACE_SQL = `
  INSERT INTO community_machine_backend_quota (
    machine_id, agent_backend_id, source_epoch, status, plan_name,
    fresh_for_seconds, limits, daily_history, error_code, retryable, observed_at, updated_at
  )
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
  FROM community_machine
  WHERE id = ? AND user_id = ?
  ON CONFLICT(machine_id, agent_backend_id) DO UPDATE SET
    source_epoch = excluded.source_epoch,
    status = excluded.status,
    plan_name = excluded.plan_name,
    fresh_for_seconds = excluded.fresh_for_seconds,
    limits = excluded.limits,
    daily_history = CASE
      WHEN excluded.status != 'available' THEN community_machine_backend_quota.daily_history
      WHEN community_machine_backend_quota.daily_history IS NOT NULL
        AND json_extract(community_machine_backend_quota.daily_history, '$[#-1].day') = ?
        AND json_extract(community_machine_backend_quota.daily_history, '$[0].day') >= ?
      THEN json_replace(
        community_machine_backend_quota.daily_history,
        '$[#-1]',
        json(json_extract(excluded.daily_history, '$[0]'))
      )
      ELSE (
        SELECT json_group_array(json(entry_json))
        FROM (
          SELECT entry_json, entry_day
          FROM (
            SELECT entry_json, entry_day
            FROM (
              SELECT value AS entry_json, json_extract(value, '$.day') AS entry_day
              FROM json_each(COALESCE(community_machine_backend_quota.daily_history, '[]'))
              WHERE json_extract(value, '$.day') >= ?
                AND json_extract(value, '$.day') != ?
              ORDER BY entry_day DESC
              LIMIT ${DAILY_QUOTA_HISTORY_WINDOW_DAYS - 1}
            )
            UNION ALL
            SELECT json_extract(excluded.daily_history, '$[0]') AS entry_json, ? AS entry_day
          )
          ORDER BY entry_day ASC
        )
      )
    END,
    error_code = excluded.error_code,
    retryable = excluded.retryable,
    observed_at = excluded.observed_at,
    updated_at = excluded.updated_at
  WHERE NOT (
    community_machine_backend_quota.source_epoch = excluded.source_epoch
    AND community_machine_backend_quota.status = 'available'
    AND excluded.status = 'error'
  )`;

export function prepareUsageUpsert(
  db: D1Database,
  machineId: string,
  snapshot: DailyUsageSnapshot,
  nowIso: string,
): D1PreparedStatement {
  const breakdowns = snapshot.breakdowns && snapshot.breakdowns.length > 0
    ? JSON.stringify(snapshot.breakdowns)
    : null;
  return db.prepare(USAGE_UPSERT_SQL).bind(
    snapshot.botId,
    snapshot.day,
    snapshot.metrics.input,
    snapshot.metrics.output,
    snapshot.metrics.cache,
    snapshot.metrics.activeMs ?? null,
    breakdowns,
    nowIso,
    snapshot.botId,
    machineId,
  );
}

export function prepareUsagePrune(
  db: D1Database,
  machineId: string,
  botId: string,
  oldestDay: string,
): D1PreparedStatement {
  return db.prepare(`
    DELETE FROM community_bot_daily_token_usage
    WHERE bot_id = ? AND day < ?
      AND EXISTS (
        SELECT 1 FROM community_bot_binding
        WHERE user_id = ? AND machine_id = ?
      )
  `).bind(botId, oldestDay, botId, machineId);
}

export function prepareWorkThreadUsageUpsert(
  db: D1Database,
  identity: { machineId: string; userId: string },
  snapshot: WorkThreadDailyUsageSnapshot,
  nowIso: string,
): D1PreparedStatement {
  const breakdowns = snapshot.breakdowns && snapshot.breakdowns.length > 0
    ? JSON.stringify(snapshot.breakdowns)
    : null;
  return db.prepare(WORK_THREAD_USAGE_UPSERT_SQL).bind(
    snapshot.day,
    snapshot.metrics.input,
    snapshot.metrics.output,
    snapshot.metrics.cache,
    snapshot.metrics.activeMs ?? null,
    breakdowns,
    nowIso,
    identity.machineId,
    identity.userId,
  );
}

export function prepareWorkThreadUsagePrune(
  db: D1Database,
  identity: { machineId: string; userId: string },
  oldestDay: string,
): D1PreparedStatement {
  return db.prepare(`
    DELETE FROM work_thread_daily_token_usage
    WHERE owner_user_id = ? AND day < ?
      AND EXISTS (
        SELECT 1 FROM community_machine
        WHERE id = ? AND user_id = ?
      )
  `).bind(identity.userId, oldestDay, identity.machineId, identity.userId);
}

export function prepareMachineTimeZoneUpdate(
  db: D1Database,
  identity: { machineId: string; userId: string },
  timeZone: string,
): D1PreparedStatement {
  return db.prepare(`
    UPDATE community_machine
    SET time_zone = ?
    WHERE id = ? AND user_id = ?
      AND (time_zone IS NULL OR time_zone != ?)
  `).bind(timeZone, identity.machineId, identity.userId, timeZone);
}

export function prepareQuotaReplace(
  db: D1Database,
  identity: { machineId: string; userId: string },
  snapshot: ProviderQuotaSnapshot,
  nowIso: string,
  day?: string,
): D1PreparedStatement {
  const observation = snapshot.observation;
  const resolvedDay = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : nowIso.slice(0, 10);
  const cutoffDay = calendarDayKeyDaysAgo(resolvedDay, DAILY_QUOTA_HISTORY_WINDOW_DAYS - 1);
  const dailyHistory = observation.status === "available"
    ? JSON.stringify([{
      day: resolvedDay,
      ...(observation.planName ? { planName: observation.planName } : {}),
      limits: observation.limits,
      observedAt: nowIso,
    }])
    : null;
  return db.prepare(QUOTA_REPLACE_SQL).bind(
    identity.machineId,
    snapshot.agentBackendId,
    observation.sourceEpoch,
    observation.status,
    observation.status === "available" ? observation.planName ?? null : null,
    observation.status === "available" ? observation.freshForSeconds : null,
    observation.status === "available" ? JSON.stringify(observation.limits) : null,
    dailyHistory,
    observation.status === "error" ? observation.code : null,
    observation.status === "error" ? (observation.retryable ? 1 : 0) : null,
    nowIso,
    nowIso,
    identity.machineId,
    identity.userId,
    resolvedDay,
    cutoffDay,
    cutoffDay,
    resolvedDay,
    resolvedDay,
  );
}

export function prepareActivityProfileUpsert(
  db: D1Database,
  machineId: string,
  botId: string,
  statusEmoji: string | null,
  statusText: string | null,
): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text)
    SELECT ?, '', NULL, ?, ?
    WHERE EXISTS (
      SELECT 1 FROM community_bot_binding
      WHERE user_id = ? AND machine_id = ?
    )
    ON CONFLICT(user_id) DO UPDATE SET
      status_emoji = excluded.status_emoji,
      status_text = excluded.status_text
  `).bind(botId, statusEmoji, statusText ?? "", botId, machineId);
}

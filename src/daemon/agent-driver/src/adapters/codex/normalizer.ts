import { readFileSync } from "node:fs";
import { join } from "node:path";
import { modelObservation } from "../../internal/model-observation.js";
import type { ProviderQuotaObservation } from "../../contract.js";
import type { AdapterEvent } from "../../internal/adapter.js";
import { quotaSource } from "../../internal/quota-reader.js";
import { CodexThreadUsageFallback, mapCodexQuotaSnapshots, mapCodexSettledUsage } from "./telemetry.js";
import { contextUsageTelemetry, SettledUsageProjector } from "../../internal/token-usage.js";
import { asRecord, tryParseJsonLine } from "../../internal/utils.js";

const LIVE_QUOTA_CACHE_MAX_AGE_MS = 60_000;

type AvailableQuotaObservation = Extract<ProviderQuotaObservation, { status: "available" }>;

type CodexQuotaScopeState = {
  generation: number;
  accountFingerprint: string | null;
  accountEmail: string | null;
  liveQuota: {
    observation: AvailableQuotaObservation;
    observedAtMs: number;
    authIdentity: string;
  } | null;
};

export function parseCodexAuthRecord(
  raw: string,
): { kind: "oauth"; identity: string } | { kind: "api_key" | "missing" } {
  try {
    const rec = asRecord(JSON.parse(raw));
    const tokens = asRecord(rec?.tokens);
    const token = (typeof tokens?.access_token === "string" && tokens.access_token.trim())
      || (typeof rec?.access_token === "string" && rec.access_token.trim())
      || "";
    if (token) {
      const accountId = typeof tokens?.account_id === "string" ? tokens.account_id : "";
      return { kind: "oauth", identity: `${accountId}\0${token}` };
    }
    return typeof rec?.OPENAI_API_KEY === "string" && rec.OPENAI_API_KEY.trim()
      ? { kind: "api_key" }
      : { kind: "missing" };
  } catch {
    return { kind: "missing" };
  }
}

function readCodexOAuthIdentitySync(codexHome: string): string | null {
  try {
    const auth = parseCodexAuthRecord(readFileSync(join(codexHome, "auth.json"), "utf8"));
    return auth.kind === "oauth" ? auth.identity : null;
  } catch {
    return null;
  }
}

const codexQuotaScopes = new Map<string, CodexQuotaScopeState>();

const ACCOUNT_EMAIL_RE = /^[^\s\u0000-\u001f\u007f]+@[^\s\u0000-\u001f\u007f]+$/;

function normalizeCodexAccountEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length <= 320 && ACCOUNT_EMAIL_RE.test(trimmed) ? trimmed : null;
}

export function getObservedCodexAccountEmail(scopeKey: string): string | undefined {
  return codexQuotaScopes.get(scopeKey)?.accountEmail ?? undefined;
}

export function setObservedCodexAccountEmail(scopeKey: string, email: unknown): void {
  const scope = getCodexQuotaScope(scopeKey);
  scope.accountEmail = normalizeCodexAccountEmail(email);
  if (scope.accountEmail === null) scope.liveQuota = null;
}

export function invalidateLiveCodexQuota(scopeKey: string): void {
  const scope = codexQuotaScopes.get(scopeKey);
  if (scope) scope.liveQuota = null;
}

export function getLiveCodexQuotaSnapshot(
  scopeKey: string,
  authIdentity: string,
  nowMs = Date.now(),
  maxAgeMs = LIVE_QUOTA_CACHE_MAX_AGE_MS,
): ProviderQuotaObservation | null {
  const scope = codexQuotaScopes.get(scopeKey);
  const live = scope?.liveQuota;
  if (!scope || !live) return null;
  if (scope.accountFingerprint === null || live.authIdentity !== authIdentity) {
    scope.liveQuota = null;
    return null;
  }
  const ageMs = nowMs - live.observedAtMs;
  const ttlMs = Math.min(maxAgeMs, live.observation.freshForSeconds * 1_000);
  if (ageMs < 0 || ageMs >= ttlMs) {
    scope.liveQuota = null;
    return null;
  }
  return {
    ...structuredClone(live.observation),
    freshForSeconds: Math.max(1, live.observation.freshForSeconds - Math.floor(ageMs / 1_000)),
  };
}

export function codexAccountFingerprint(account: unknown): string {
  if (!account || typeof account !== "object") return "none";
  const row = account as Record<string, unknown>;
  return JSON.stringify([row.type ?? "unknown", row.email ?? null, row.planType ?? row.plan_type ?? null]);
}

export function getCodexQuotaScopeGeneration(scopeKey: string): number {
  return codexQuotaScopes.get(scopeKey)?.generation ?? 0;
}

function getCodexQuotaScope(scopeKey: string): CodexQuotaScopeState {
  let state = codexQuotaScopes.get(scopeKey);
  if (!state) {
    state = { generation: 0, accountFingerprint: null, accountEmail: null, liveQuota: null };
    codexQuotaScopes.set(scopeKey, state);
  }
  return state;
}

function codexScopeEpoch(scopeKey: string): string {
  const state = getCodexQuotaScope(scopeKey);
  return quotaSource(`codex:${scopeKey}`, `${state.accountFingerprint ?? "none"}\0${state.generation}`).epoch;
}

const CODEX_ERROR_INFO_CODES = new Set([
  "contextWindowExceeded",
  "sessionBudgetExceeded",
  "usageLimitExceeded",
  "serverOverloaded",
  "cyberPolicy",
  "misalignmentPolicyViolation",
  "internalServerError",
  "unauthorized",
  "badRequest",
  "threadRollbackFailed",
  "sandboxError",
  "other",
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
  "activeTurnNotSteerable",
]);

function snakeCase(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function codexErrorInfoCode(value: unknown, fallback: string): string {
  const label = typeof value === "string"
    ? value
    : value && typeof value === "object" && !Array.isArray(value)
      ? Object.keys(value)[0]
      : undefined;
  return label && CODEX_ERROR_INFO_CODES.has(label)
    ? `codex.${snakeCase(label)}`
    : fallback;
}

const CODEX_CHATGPT_UNSUPPORTED_MODEL_PHRASE =
  "not supported when using codex with a chatgpt account";
const CODEX_UNSUPPORTED_MODEL_GUIDANCE = "Choose a supported model in Bot Settings.";

function codexUnsupportedModelEvent(
  rawMessage: unknown,
): Extract<AdapterEvent, { kind: "error" }> | null {
  if (typeof rawMessage !== "string") return null;
  const lower = rawMessage.toLowerCase();
  if (!lower.includes(CODEX_CHATGPT_UNSUPPORTED_MODEL_PHRASE)) return null;
  const trimmed = rawMessage.trim();
  const message = lower.includes("bot settings")
    ? trimmed
    : `${trimmed.endsWith(".") ? trimmed : `${trimmed}.`} ${CODEX_UNSUPPORTED_MODEL_GUIDANCE}`;
  return {
    kind: "error",
    code: "codex.unsupported_model",
    category: "configuration",
    retryable: false,
    message,
  };
}

function codexRpcErrorCode(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? `codex.rpc.${value}`
    : "codex.rpc_error";
}

function rotateCodexQuotaSource(scopeKey: string): void {
  const state = getCodexQuotaScope(scopeKey);
  state.generation += 1;
  state.accountFingerprint = null;
  state.accountEmail = null;
  state.liveQuota = null;
}

function observeCodexAccount(scopeKey: string, result: any): void {
  const state = getCodexQuotaScope(scopeKey);
  const fingerprint = codexAccountFingerprint(result?.account);
  if (state.accountFingerprint !== null && state.accountFingerprint !== fingerprint) {
    state.generation += 1;
    state.liveQuota = null;
  }
  state.accountFingerprint = fingerprint;
  state.accountEmail = normalizeCodexAccountEmail(result?.account?.email);
}

function normalizeFileChangeInput(item: any): { path?: string } {
  const paths: string[] = [];
  const seen = new Set<string>();
  const changePaths = Array.isArray(item?.changes)
    ? item.changes.map((change: any) => change?.path)
    : [];
  for (const candidate of changePaths) {
    if (typeof candidate !== "string") continue;
    const path = candidate.trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  if (paths.length === 0 && typeof item?.path === "string") {
    const path = item.path.trim();
    if (path) paths.push(path);
  }
  return paths.length > 0 ? { path: paths.join(", ") } : {};
}

export class CodexEventNormalizer {
  private readonly quotaReadRequestIds = new Set<number>();
  private readonly accountReadRequestIds = new Set<number>();
  private readonly rateLimitSnapshots = new Map<string, Record<string, unknown>>();
  private quotaSnapshotInitialized = false;
  private quotaScopeKey: string;
  private quotaSourceGeneration: number;
  private readonly usageProjector = new SettledUsageProjector();
  private readonly threadUsageFallback = new CodexThreadUsageFallback();
  private readonly usageRecordsBySessionAndTurn = new Map<string, Map<string, Set<string>>>();
  private threadId: string | null = null;
  private turnId: string | null = null;

  constructor(quotaScopeKey = "default") {
    this.quotaScopeKey = quotaScopeKey;
    this.quotaSourceGeneration = getCodexQuotaScope(quotaScopeKey).generation;
  }

  setQuotaScopeKey(scopeKey: string): void {
    const next = scopeKey.trim() || "default";
    if (next === this.quotaScopeKey) return;
    this.quotaScopeKey = next;
    this.quotaSourceGeneration = getCodexQuotaScope(next).generation;
    this.rateLimitSnapshots.clear();
    this.quotaSnapshotInitialized = false;
  }
  /**
   * A completed root vendor turn remains an ownership fence until Codex starts
   * another root turn. Codex can rarely report proven work after its first
   * terminal notification. In that consistency-recovery case the matching
   * work reopens this tombstone and one matching terminal may close it again.
   * Keeping this separate from `turnId` is intentional: there is no live turn
   * to steer after the first completion.
   */
  private terminalTurn: {
    threadId: string;
    turnId: string;
    state: "closed" | "reopened_after_terminal";
  } | null = null;
  private sessionInitEmittedFor: string | null = null;

  get currentSessionId(): string | null {
    return this.threadId;
  }

  get currentTurnId(): string | null {
    return this.turnId;
  }

  registerQuotaReadRequest(requestId: number): void {
    this.quotaReadRequestIds.add(requestId);
  }

  registerAccountReadRequest(requestId: number): void {
    this.accountReadRequestIds.add(requestId);
  }

  private syncQuotaSourceGeneration(): void {
    const currentGen = getCodexQuotaScope(this.quotaScopeKey).generation;
    if (this.quotaSourceGeneration === currentGen) return;
    this.quotaSourceGeneration = currentGen;
    this.rateLimitSnapshots.clear();
    this.quotaSnapshotInitialized = false;
  }

  private quotaSnapshots(value: any): Array<[string, Record<string, unknown>]> {
    const byLimitId = value?.rateLimitsByLimitId ?? value?.rate_limits_by_limit_id;
    if (byLimitId && typeof byLimitId === "object" && !Array.isArray(byLimitId)) {
      return Object.entries(byLimitId).flatMap(([key, snapshot]) => {
        if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return [];
        return [[key, {
          ...(snapshot as Record<string, unknown>),
          limitId: (snapshot as Record<string, unknown>).limitId
            ?? (snapshot as Record<string, unknown>).limit_id
            ?? key,
        }]];
      });
    }
    const snapshot = value?.rateLimits ?? value?.rate_limits ?? value;
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return [];
    const record = snapshot as Record<string, unknown>;
    const key = typeof record.limitId === "string"
      ? record.limitId
      : typeof record.limit_id === "string"
        ? record.limit_id
        : "codex";
    return [[key, { ...record, limitId: key }]];
  }

  private recordLiveQuota(event: AdapterEvent): AdapterEvent {
    if (event.kind === "telemetry" && event.name === "rate_limits" && event.quota.status === "available") {
      const scope = getCodexQuotaScope(this.quotaScopeKey);
      if (scope.accountFingerprint !== null) {
        const authIdentity = readCodexOAuthIdentitySync(this.quotaScopeKey);
        if (authIdentity !== null) {
          scope.liveQuota = {
            observation: structuredClone(event.quota),
            observedAtMs: Date.now(),
            authIdentity,
          };
        }
      }
    }
    return event;
  }

  private replaceQuotaSnapshots(value: any): AdapterEvent[] {
    this.syncQuotaSourceGeneration();
    this.rateLimitSnapshots.clear();
    for (const [key, snapshot] of this.quotaSnapshots(value)) {
      this.rateLimitSnapshots.set(key, snapshot);
    }
    this.quotaSnapshotInitialized = true;
    const mapped = mapCodexQuotaSnapshots(
      [...this.rateLimitSnapshots.values()],
      codexScopeEpoch(this.quotaScopeKey),
    );
    return [this.recordLiveQuota(mapped)];
  }

  private mergeQuotaSnapshots(value: any): AdapterEvent[] {
    this.syncQuotaSourceGeneration();
    for (const [key, update] of this.quotaSnapshots(value)) {
      const merged: Record<string, unknown> = {
        ...(this.rateLimitSnapshots.get(key) ?? {}),
        limitId: key,
      };
      for (const [field, fieldValue] of Object.entries(update)) {
        if (fieldValue !== undefined && fieldValue !== null) merged[field] = fieldValue;
      }
      this.rateLimitSnapshots.set(key, merged);
    }
    if (!this.quotaSnapshotInitialized) return [];
    const mapped = mapCodexQuotaSnapshots(
      [...this.rateLimitSnapshots.values()],
      codexScopeEpoch(this.quotaScopeKey),
    );
    return [this.recordLiveQuota(mapped)];
  }

  adoptThreadId(threadId: string | null): void {
    if (threadId !== this.threadId) {
      this.turnId = null;
      this.terminalTurn = null;
      this.usageProjector.reset();
      this.threadUsageFallback.reset();
      this.usageRecordsBySessionAndTurn.clear();
    }
    this.threadId = threadId;
  }

  private adoptAndInit(threadId: string): AdapterEvent[] {
    if (this.threadId !== null && threadId !== this.threadId) return this.offRootActivity("thread/started", { threadId });
    const firstSight = threadId !== this.sessionInitEmittedFor;
    this.threadId = threadId;
    if (!firstSight) return [];
    this.sessionInitEmittedFor = threadId;
    return [{ kind: "session_init", sessionId: threadId }];
  }

  normalizeLine(line: string): AdapterEvent[] {
    const msg = tryParseJsonLine(line) as any;
    if (!msg) return [];

    if (msg?.id !== undefined && this.accountReadRequestIds.delete(msg.id)) {
      if (!msg.error) {
        observeCodexAccount(this.quotaScopeKey, msg.result);
        this.syncQuotaSourceGeneration();
      }
      return [];
    }

    if (msg?.id !== undefined && this.quotaReadRequestIds.delete(msg.id)) {
      this.syncQuotaSourceGeneration();
      if (msg.error) {
        return [{
          kind: "telemetry",
          name: "rate_limits",
          source: "codex_account_rate_limits_read",
          quota: { status: "error", sourceEpoch: codexScopeEpoch(this.quotaScopeKey), code: "provider_error", retryable: true },
        }];
      }
      return this.replaceQuotaSnapshots(msg.result ?? {});
    }

    if (msg?.error && msg.id !== undefined) {
      const unsupported = codexUnsupportedModelEvent(msg.error?.message);
      if (unsupported) return [unsupported];
      return [{
        kind: "error",
        code: codexRpcErrorCode(msg.error?.code),
        message: msg.error?.message ?? "Codex RPC error",
      }];
    }

    if (msg?.result?.thread?.id) {
      const events = this.adoptAndInit(msg.result.thread.id);
      if (typeof msg.result.model === "string") events.push({ kind: "configuration_observed", ...(msg.result.thread.id !== this.threadId ? { attribution: { scope: "unknown" as const, agentId: msg.result.thread.id } } : {}), observation: { evidence: "observed", effective: "current", model: msg.result.model, ...(typeof msg.result.reasoningEffort === "string" || msg.result.reasoningEffort === null ? { reasoningEffort: msg.result.reasoningEffort } : {}) } });
      return events;
    }

    if (msg?.method) return this.handleNotification(msg.method, msg.params ?? {});
    return [];
  }

  private handleNotification(method: string, params: any): AdapterEvent[] {
    const notificationThreadId = typeof params?.threadId === "string" ? params.threadId : null;
    if (method === "rawResponse/completed") return this.handleSettledUsage(params);
    if (method === "thread/tokenUsage/updated") return this.handleThreadTokenUsageUpdated(params);
    if (method === "thread/settings/updated") {
      const report = modelObservation(params.threadSettings?.model, "session");
      if (!report) return [];
      return notificationThreadId === this.threadId ? [report] : [{ ...report, attribution: { scope: "unknown", agentId: notificationThreadId ?? undefined } }];
    }
    if (
      method === "turn/completed"
      && notificationThreadId !== null
      && notificationThreadId !== this.threadId
    ) {
      const turnId = this.notificationTurnId(params);
      const fallback = turnId
        ? this.threadUsageFallback.flushTurn(notificationThreadId, turnId, this.usageProjector)
        : null;
      if (turnId) this.releaseUsageForTurn(notificationThreadId, turnId);
      const offRoot = this.offRootActivity(method, params);
      return fallback ? [fallback, ...offRoot] : offRoot;
    }
    if (
      method === "item/completed"
      && notificationThreadId !== null
      && notificationThreadId !== this.threadId
    ) {
      const turnId = this.notificationTurnId(params);
      const itemType = params?.item?.type ?? params?.type;
      if (turnId && itemType === "contextCompaction") {
        this.releaseUsageForTurn(notificationThreadId, turnId);
      }
      return this.offRootActivity(method, params);
    }
    if (
      this.threadId !== null &&
      notificationThreadId !== null &&
      notificationThreadId !== this.threadId
    ) return this.offRootActivity(method, params);
    if (this.isRootWorkNotification(method) && !this.acceptRootWork(params)) return [];

    switch (method) {
      case "thread/started":
        return params?.thread?.id ? this.adoptAndInit(params.thread.id) : [];

      case "turn/started":
        if (
          typeof params?.threadId !== "string" ||
          params.threadId !== this.threadId ||
          typeof params?.turn?.id !== "string"
        ) return [];
        this.turnId = params.turn.id;
        this.terminalTurn = null;
        return [
          {
            kind: "turn_owner",
            receipt: this.turnReceipt(params.threadId, params.turn.id),
            nativeTurnId: params.turn.id,
          },
        ];

      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        return [{ kind: "assistant_reasoning_delta", text: params?.delta ?? "" }];

      case "item/agentMessage/delta":
        return [{ kind: "assistant_message_delta", text: params?.delta ?? "" }];

      case "item/started":
        return this.handleItemStarted(params);

      case "item/completed":
        return this.handleItemCompletedAndReleaseUsage(params);

      case "rawResponseItem/completed":
        return [{ kind: "internal_progress", source: "codex_raw_item", itemType: "rawResponseItem" }];

      case "configWarning":
      case "warning":
      case "guardianWarning":
      case "deprecationNotice":
        return [
          { kind: "runtime_diagnostic", severity: "warning", source: method, message: params?.message ?? method },
        ];

      case "turn/completed": {
        if (!this.acceptRootTerminal(params)) return [];
        const fallback = this.threadUsageFallback.flushTurn(params.threadId, params.turn.id, this.usageProjector);
        this.releaseUsageForTurn(params.threadId, params.turn.id);
        const prefix = fallback ? [fallback] : [];
        if (params.turn.status === "failed") {
          const error = params.turn.error;
          const errorEvent = codexUnsupportedModelEvent(error?.message) ?? {
            kind: "error" as const,
            code: codexErrorInfoCode(error?.codexErrorInfo, "codex.turn_failed"),
            message: error?.message ?? "Codex turn failed",
          };
          return [
            ...prefix,
            errorEvent,
            { kind: "turn_end", sessionId: this.threadId ?? undefined, turnOwner: this.turnReceipt(params.threadId, params.turn.id), outcome: "failed" },
          ];
        }
        return [
          ...prefix,
          {
            kind: "turn_end",
            sessionId: this.threadId ?? undefined,
            turnOwner: this.turnReceipt(params.threadId, params.turn.id),
            outcome: params.turn.status === "interrupted"
              ? "interrupted"
              : params.turn.status === "completed"
                ? "success"
                : "unknown",
          },
        ];
      }

      case "error": {
        if (params?.willRetry === true) {
          return [{ kind: "runtime_recovery", stage: "retrying", source: "codex_stream" }];
        }
        const rawMessage = params?.error?.message ?? params?.message;
        const unsupported = codexUnsupportedModelEvent(rawMessage);
        if (unsupported) return [unsupported];
        return [{
          kind: "error",
          code: codexErrorInfoCode(params?.error?.codexErrorInfo, "codex.error"),
          message: rawMessage ?? "Codex error",
        }];
      }

      case "account/rateLimits/updated":
        return this.mergeQuotaSnapshots(params);
      case "account/updated":
        rotateCodexQuotaSource(this.quotaScopeKey);
        this.syncQuotaSourceGeneration();
        return [];

      default:
        return [];
    }
  }

  private handleThreadTokenUsageUpdated(params: any): AdapterEvent[] {
    const threadId = typeof params?.threadId === "string"
      ? params.threadId
      : typeof params?.thread_id === "string"
        ? params.thread_id
        : null;
    const tokenUsage = params?.tokenUsage ?? params?.token_usage;
    if (threadId !== null && tokenUsage) {
      const explicitTurnId = this.notificationTurnId(params);
      const rootTurnId = explicitTurnId !== null
        ? (
          explicitTurnId === this.turnId
          || (
            this.turnId === null
            && this.terminalTurn?.state === "reopened_after_terminal"
            && explicitTurnId === this.terminalTurn.turnId
          )
            ? explicitTurnId
            : null
        )
        : this.turnId;
      const targetTurnId = threadId === this.threadId ? rootTurnId : explicitTurnId;
      this.threadUsageFallback.observeTokenUsage(threadId, targetTurnId, tokenUsage);
    }
    if (this.threadId === null || threadId !== this.threadId) {
      return threadId !== null && this.threadId !== null && threadId !== this.threadId
        ? this.offRootActivity("thread/tokenUsage/updated", params)
        : [];
    }
    const last = tokenUsage?.last;
    const used = last?.inputTokens ?? last?.input_tokens;
    const limit = tokenUsage?.modelContextWindow ?? tokenUsage?.model_context_window;
    const context = contextUsageTelemetry("codex.thread_token_usage", used, limit);
    return context ? [context] : [];
  }

  private handleSettledUsage(params: any): AdapterEvent[] {
    const notificationTurnId = this.notificationTurnId(params);
    if (
      this.turnId === null
      && this.terminalTurn?.state === "closed"
      && notificationTurnId === this.terminalTurn.turnId
      && params?.threadId === this.terminalTurn.threadId
    ) return [];
    const backendSessionId = params?.threadId ?? params?.thread_id;
    const providerRecordId = params?.responseId ?? params?.response_id;
    if (
      !notificationTurnId
      || typeof backendSessionId !== "string"
      || typeof providerRecordId !== "string"
    ) return [];
    const model = modelObservation(params.model ?? params.response?.model, "response", undefined, providerRecordId);
    const observed: AdapterEvent[] = model ? [{ ...model, ...(backendSessionId !== this.threadId ? { attribution: { scope: "unknown" as const, agentId: backendSessionId, nativeTurnId: notificationTurnId } } : {}) }] : [];
    const usage = mapCodexSettledUsage(params, this.usageProjector);
    if (!usage) return observed;
    this.threadUsageFallback.recordRawSettled(backendSessionId, notificationTurnId);
    const recordsByTurn = this.usageRecordsBySessionAndTurn.get(backendSessionId) ?? new Map<string, Set<string>>();
    const recordIds = recordsByTurn.get(notificationTurnId) ?? new Set<string>();
    recordIds.add(providerRecordId);
    recordsByTurn.set(notificationTurnId, recordIds);
    this.usageRecordsBySessionAndTurn.set(backendSessionId, recordsByTurn);
    return [...observed, usage];
  }

  private releaseUsageForTurn(backendSessionId: string, turnId: string): void {
    const recordsByTurn = this.usageRecordsBySessionAndTurn.get(backendSessionId);
    for (const providerRecordId of recordsByTurn?.get(turnId) ?? []) {
      this.usageProjector.release({ runtime: "codex", backendSessionId, providerRecordId });
    }
    recordsByTurn?.delete(turnId);
    if (recordsByTurn?.size === 0) this.usageRecordsBySessionAndTurn.delete(backendSessionId);
  }

  private handleItemCompletedAndReleaseUsage(params: any): AdapterEvent[] {
    const events = this.handleItemCompleted(params);
    const turnId = this.notificationTurnId(params);
    const itemType = params?.item?.type ?? params?.type;
    if (
      turnId
      && itemType === "contextCompaction"
      && turnId !== this.turnId
      && typeof params?.threadId === "string"
    ) {
      this.releaseUsageForTurn(params.threadId, turnId);
    }
    return events;
  }

  private isRootWorkNotification(method: string): boolean {
    return method === "item/reasoning/textDelta"
      || method === "item/reasoning/summaryTextDelta"
      || method === "item/agentMessage/delta"
      || method === "item/started"
      || method === "item/completed"
      || method === "rawResponseItem/completed";
  }

  private notificationTurnId(params: any): string | null {
    if (typeof params?.turnId === "string") return params.turnId;
    if (typeof params?.turn_id === "string") return params.turn_id;
    return typeof params?.turn?.id === "string" ? params.turn.id : null;
  }

  private turnReceipt(threadId: string, turnId: string): string {
    return `codex:${threadId}:${turnId}`;
  }

  private acceptRootWork(params: any): boolean {
    const notificationThreadId = typeof params?.threadId === "string" ? params.threadId : null;
    const notificationTurnId = this.notificationTurnId(params);
    if (this.turnId !== null) {
      return (notificationThreadId === null || notificationThreadId === this.threadId)
        && (notificationTurnId === null || notificationTurnId === this.turnId);
    }
    if (this.terminalTurn) {
      if (
        notificationThreadId !== this.terminalTurn.threadId
        || notificationTurnId !== this.terminalTurn.turnId
      ) return false;
      this.terminalTurn.state = "reopened_after_terminal";
      return true;
    }
    // Parser-only callers may normalize isolated fixture lines before a root
    // thread is adopted. Once ownership exists, work without a live or closed
    // root turn is not attributable and must not cross the adapter boundary.
    return this.threadId === null;
  }

  private acceptRootTerminal(params: any): boolean {
    const notificationThreadId = typeof params?.threadId === "string" ? params.threadId : null;
    const notificationTurnId = this.notificationTurnId(params);
    if (
      notificationThreadId === null
      || notificationThreadId !== this.threadId
      || notificationTurnId === null
    ) return false;
    if (notificationTurnId === this.turnId) {
      this.turnId = null;
      this.terminalTurn = {
        threadId: notificationThreadId,
        turnId: notificationTurnId,
        state: "closed",
      };
      return true;
    }
    const terminalTurn = this.terminalTurn;
    if (
      this.turnId === null
      && terminalTurn !== null
      && terminalTurn.threadId === notificationThreadId
      && terminalTurn.turnId === notificationTurnId
      && terminalTurn.state === "reopened_after_terminal"
    ) {
      terminalTurn.state = "closed";
      return true;
    }
    return false;
  }

  private offRootActivity(method: string, params: any): AdapterEvent[] {
    const attribution = { scope: "unknown" as const, agentId: params?.threadId, nativeTurnId: this.notificationTurnId(params) ?? undefined };
    const events: AdapterEvent[] = method === "item/started" ? this.handleItemStarted(params)
      : method === "item/completed" ? this.handleItemCompleted(params)
      : method === "item/agentMessage/delta" ? [{ kind: "assistant_message_delta", text: params.delta ?? "" }]
      : [{ kind: "internal_progress", source: "codex", itemType: method }];
    return events.map(event => ({ ...event, attribution }));
  }

  private handleItemStarted(params: any): AdapterEvent[] {
    const t = params?.item?.type ?? params?.type;
    const callId = this.itemCallId(params);
    const identity = callId ? { callId } : {};
    switch (t) {
      case "commandExecution":
        return [{ kind: "tool_call", ...identity, name: "shell", input: params?.item }];
      case "contextCompaction":
        return [{ kind: "compaction_started" }];
      case "enteredReviewMode":
        return [{ kind: "review_started" }];
      case "fileChange":
        return [{ kind: "tool_call", ...identity, name: "file_change", input: normalizeFileChangeInput(params?.item) }];
      case "mcpToolCall":
        return [{ kind: "tool_call", ...identity, name: `mcp_${params?.item?.tool ?? params?.item?.name ?? "tool"}`, input: params?.item }];
      case "webSearch":
        return [{ kind: "tool_call", ...identity, name: "web_search", input: params?.item }];
      case "collabAgentToolCall":
        return [{ kind: "tool_call", ...identity, name: "collab_tool_call", input: params?.item }];
      default:
        return [];
    }
  }

  private handleItemCompleted(params: any): AdapterEvent[] {
    const t = params?.item?.type ?? params?.type;
    const callId = this.itemCallId(params);
    const identity = callId ? { callId } : {};
    const item = params?.item;
    const outcome = item?.status === "failed" || item?.exitCode != null && item.exitCode !== 0 ? "failed"
      : item?.status === "completed" || item?.exitCode === 0 ? "success" : "unknown";
    const result = { outcome, output: item?.aggregatedOutput ?? item?.result ?? item?.output } as const;
    switch (t) {
      case "commandExecution":
        return [{ kind: "tool_output", ...identity, ...result, name: "shell" }];
      case "contextCompaction":
        return [{ kind: "compaction_finished" }];
      case "exitedReviewMode":
        return [{ kind: "review_finished" }];
      case "fileChange":
        return [{ kind: "tool_output", ...identity, ...result, name: "file_change" }];
      case "mcpToolCall":
        return [{ kind: "tool_output", ...identity, ...result, name: `mcp_${params?.item?.tool ?? params?.item?.name ?? "tool"}` }];
      case "webSearch":
        return [{ kind: "tool_output", ...identity, ...result, name: "web_search" }];
      case "collabAgentToolCall":
        return [{ kind: "tool_output", ...identity, ...result, name: "collab_tool_call" }];
      case "agentMessage":
        return [{ kind: "assistant_message_completed", text: params?.item?.text ?? "" }];
      case "reasoning": {
        const blocks = [params?.item?.summary, params?.item?.content]
          .find((value) => Array.isArray(value) && value.some((text: unknown) => typeof text === "string" && text.length > 0));
        const text = blocks?.filter((value: unknown) => typeof value === "string").join("\n\n") ?? "";
        return text.length > 0 ? [{ kind: "assistant_reasoning_completed", text }] : [];
      }
      default:
        return [];
    }
  }

  private itemCallId(params: any): string | undefined {
    const value = params?.item?.id ?? params?.itemId;
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
  }
}

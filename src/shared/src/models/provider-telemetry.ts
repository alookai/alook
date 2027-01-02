import { z } from "zod";
import type { AnalyticsEventInput } from "../analytics/events";

export const DAILY_TOKEN_USAGE_WINDOW_DAYS = 30;
export const DAILY_QUOTA_HISTORY_WINDOW_DAYS = DAILY_TOKEN_USAGE_WINDOW_DAYS;
export const DAILY_TOKEN_USAGE_MAX_BREAKDOWNS = 32;
export const PROVIDER_QUOTA_BACKENDS = ["claude", "codex-app", "codex-cli", "grok", "cursor", "cursor-sdk", "copilot", "qoder", "agy"] as const;
export const ProviderQuotaBackendSchema = z.enum(PROVIDER_QUOTA_BACKENDS);
export type ProviderQuotaBackend = z.infer<typeof ProviderQuotaBackendSchema>;
export type TelemetryCapability = "supported" | "unsupported" | "unknown";

const tokenUsageBackends: ReadonlySet<string> = new Set([
  "claude", "codex-app", "codex-cli", "grok", "opencode", "pi", "agy", "qoder", "copilot", "cursor-sdk", "pi-durable",
]);
const tokenUsageUnsupportedBackends: ReadonlySet<string> = new Set(["cursor", "devin"]);
const quotaUnsupportedBackends: ReadonlySet<string> = new Set([
  "devin", "opencode", "pi", "pi-durable", "antigravity", "codex",
]);

export function isProviderQuotaBackend(backendId: string | null | undefined): backendId is ProviderQuotaBackend {
  return typeof backendId === "string" && (PROVIDER_QUOTA_BACKENDS as readonly string[]).includes(backendId);
}
export function providerQuotaCapability(backendId: string): TelemetryCapability {
  return isProviderQuotaBackend(backendId) ? "supported" : quotaUnsupportedBackends.has(backendId) ? "unsupported" : "unknown";
}
export function tokenUsageCapability(backendId: string): TelemetryCapability {
  return tokenUsageBackends.has(backendId) ? "supported" : tokenUsageUnsupportedBackends.has(backendId) ? "unsupported" : "unknown";
}

const safeToken = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const safeActiveMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const boundedText = z.string().min(1).refine(
  (value) => new TextEncoder().encode(value).length <= 64,
  { error: "must be at most 64 UTF-8 bytes" },
);

export const DailyUsageMetricSchema = safeToken.nullable();
export type DailyUsageMetric = z.infer<typeof DailyUsageMetricSchema>;

export const DailyActiveMsSchema = safeActiveMs.nullable();

const DailyUsageMetricsSchema = z.object({
  input: DailyUsageMetricSchema,
  output: DailyUsageMetricSchema,
  cache: DailyUsageMetricSchema,
  activeMs: DailyActiveMsSchema.optional(),
}).strict();

const DailyUsageBreakdownMetricsSchema = z.object({
  input: DailyUsageMetricSchema,
  output: DailyUsageMetricSchema,
  cache: DailyUsageMetricSchema,
  cacheRead: DailyUsageMetricSchema.optional(),
  cacheWrite: DailyUsageMetricSchema.optional(),
  activeMs: DailyActiveMsSchema.optional(),
}).strict();

const usageModelIdentity = z.string().min(1).max(256).regex(/^[^\s\u0000-\u001f\u007f]+$/);

export const DailyUsageBreakdownEntrySchema = z.object({
  backendId: z.string().min(1).max(100),
  model: usageModelIdentity.nullable(),
  metrics: DailyUsageBreakdownMetricsSchema,
}).strict();
export type DailyUsageBreakdownEntry = z.infer<typeof DailyUsageBreakdownEntrySchema>;

export const DailyUsageBreakdownListSchema = z.array(DailyUsageBreakdownEntrySchema)
  .max(DAILY_TOKEN_USAGE_MAX_BREAKDOWNS)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      const key = `${entry.backendId}\u0000${entry.model ?? ""}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: "duplicate token usage breakdown identity",
          path: [index],
        });
      }
      seen.add(key);
    }
  });

export const DailyUsageSnapshotSchema = z.object({
  botId: z.string().min(1),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  metrics: DailyUsageMetricsSchema,
  breakdowns: DailyUsageBreakdownListSchema.optional(),
}).strict();
export type DailyUsageSnapshot = z.infer<typeof DailyUsageSnapshotSchema>;

export interface HostMachineTelemetry {
  usageTimeZone?: string;
  usageDay?: string;
  analyticsEvents?: readonly AnalyticsEventInput[];
}

export const QuotaProductIdentitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reported"), id: boundedText, displayName: boundedText }).strict(),
  z.object({ kind: z.literal("unknown"), displayName: boundedText }).strict(),
]);
export type QuotaProductIdentity = z.infer<typeof QuotaProductIdentitySchema>;

export const QuotaModelIdentitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reported"), id: boundedText }).strict(),
  z.object({ kind: z.literal("not_applicable") }).strict(),
  z.object({ kind: z.literal("unknown") }).strict(),
]);
export type QuotaModelIdentity = z.infer<typeof QuotaModelIdentitySchema>;

export const QuotaWindowIdentitySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("rolling"),
    durationSeconds: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    displayName: boundedText,
  }).strict(),
  z.object({
    kind: z.literal("calendar"),
    period: z.enum(["day", "week", "month"]),
    displayName: boundedText,
  }).strict(),
  z.object({
    kind: z.literal("provider_defined"),
    id: boundedText,
    durationSeconds: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    displayName: boundedText,
  }).strict(),
]);
export type QuotaWindowIdentity = z.infer<typeof QuotaWindowIdentitySchema>;

export const QuotaLimitSchema = z.object({
  bucket: z.object({
    limitId: boundedText,
    product: QuotaProductIdentitySchema,
    model: QuotaModelIdentitySchema,
    window: QuotaWindowIdentitySchema,
  }).strict(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.iso.datetime({ offset: true }).optional(),
}).strict();
export type QuotaLimit = z.infer<typeof QuotaLimitSchema>;

function quotaIdentity(limit: QuotaLimit): string {
  const { product, model, window, limitId } = limit.bucket;
  const productKey = product.kind === "reported" ? `reported:${product.id}` : "unknown";
  const modelKey = model.kind === "reported" ? `reported:${model.id}` : model.kind;
  const windowKey = window.kind === "rolling"
    ? `rolling:${window.durationSeconds}`
    : window.kind === "calendar"
      ? `calendar:${window.period}`
      : `provider_defined:${window.id}:${window.durationSeconds === undefined ? "absent" : window.durationSeconds}`;
  return `${productKey}\u0000${modelKey}\u0000${windowKey}\u0000${limitId}`;
}

const AvailableQuotaObservationSchema = z.object({
  status: z.literal("available"),
  sourceEpoch: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  planName: boundedText.optional(),
  freshForSeconds: z.number().int().positive().max(86_400),
  limits: z.array(QuotaLimitSchema).max(8),
}).strict().superRefine((value, ctx) => {
  if (!value.planName && value.limits.length === 0) ctx.addIssue({ code: "custom", message: "plan or quota limits required", path: ["limits"] });
  const identities = new Set<string>();
  for (const [index, limit] of value.limits.entries()) {
    const identity = quotaIdentity(limit);
    if (identities.has(identity)) {
      ctx.addIssue({ code: "custom", message: "duplicate quota bucket identity", path: ["limits", index] });
    }
    identities.add(identity);
  }
});

export const ProviderQuotaObservationSchema = z.union([
  AvailableQuotaObservationSchema,
  z.object({
    status: z.literal("error"),
    sourceEpoch: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    code: z.enum(["unavailable", "unauthorized", "network", "provider_error", "invalid_response"]),
    retryable: z.boolean(),
  }).strict(),
]);
export type ProviderQuotaObservation = z.infer<typeof ProviderQuotaObservationSchema>;

export const ProviderQuotaSnapshotSchema = z.object({
  agentBackendId: ProviderQuotaBackendSchema,
  observation: ProviderQuotaObservationSchema,
}).strict();
export type ProviderQuotaSnapshot = z.infer<typeof ProviderQuotaSnapshotSchema>;

export const ProviderQuotaSnapshotListSchema = z.array(ProviderQuotaSnapshotSchema).refine(
  (snapshots) => new Set(snapshots.map((snapshot) => snapshot.agentBackendId)).size === snapshots.length,
  { error: "duplicate provider quota backend" },
);

const DailyQuotaHistoryEntrySchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  planName: boundedText.optional(),
  limits: z.array(QuotaLimitSchema).max(8),
  observedAt: z.iso.datetime(),
}).strict();
export type DailyQuotaHistoryEntry = z.infer<typeof DailyQuotaHistoryEntrySchema>;

export const DailyQuotaHistorySchema = z.array(DailyQuotaHistoryEntrySchema).max(DAILY_QUOTA_HISTORY_WINDOW_DAYS).refine(
  (entries) => new Set(entries.map((entry) => entry.day)).size === entries.length,
  { error: "duplicate daily quota history day" },
);

const MAX_QUOTA_COALESCE_TTL_MS = 240_000;
const QUOTA_EXPIRY_EXTENSION_THRESHOLD_MS = 60_000;

export function providerQuotaFingerprint(obs: ProviderQuotaObservation): string {
  return JSON.stringify(
    obs.status === "available"
      ? [obs.sourceEpoch, obs.status, obs.planName ?? null, obs.limits]
      : [obs.sourceEpoch, obs.status, obs.code, obs.retryable],
  );
}

export function shouldSkipQuotaRefresh(
  cached:
    | { readonly fingerprint: string; readonly persistedAtMs: number; readonly expiresAtMs: number | null }
    | undefined,
  incomingFingerprint: string,
  obs: ProviderQuotaObservation,
  nowMs: number,
): boolean {
  if (!cached || cached.fingerprint !== incomingFingerprint || nowMs < cached.persistedAtMs) return false;
  if (obs.status !== "available") return nowMs - cached.persistedAtMs < MAX_QUOTA_COALESCE_TTL_MS;
  if (cached.expiresAtMs === null) return false;
  if (nowMs + obs.freshForSeconds * 1_000 > cached.expiresAtMs + QUOTA_EXPIRY_EXTENSION_THRESHOLD_MS) return false;
  const persistedFreshMs = Math.max(0, cached.expiresAtMs - cached.persistedAtMs);
  const ttlMs = Math.min(MAX_QUOTA_COALESCE_TTL_MS, Math.floor(persistedFreshMs * 0.6));
  return ttlMs > 0 && nowMs - cached.persistedAtMs < ttlMs;
}

import { z } from "zod";
import { OwnerMachineSecurityMetadataSchema } from "../contracts/owner-auth-envelope";
import {
  RuntimeInstallMethodSchema,
  RuntimeUpdateCapabilitySchema,
} from "../contracts/runtime-update-contract";
import { RuntimeModelDiscoveryErrorSchema } from "./runtime-models-contract";

export const COMMUNITY_RUNTIME_ID_MAX = 64;
export const COMMUNITY_RUNTIME_VERSION_MAX = 64;
export const COMMUNITY_RUNTIME_LIST_MAX = 64;

const RUNTIME_ID_RE = /^[A-Za-z0-9._@/-]+$/;
const REASONING_EFFORT_RE = /^[A-Za-z0-9._-]+$/;
export const COMMUNITY_REASONING_EFFORT_MAX = 32;
export const COMMUNITY_REASONING_DESCRIPTION_MAX = 256;
export const COMMUNITY_REASONING_OPTIONS_MAX = 16;
export const COMMUNITY_REASONING_MODELS_MAX = 1024;

export const ReasoningEffortSchema = z
  .string()
  .min(1)
  .max(COMMUNITY_REASONING_EFFORT_MAX)
  .regex(REASONING_EFFORT_RE, "invalid reasoning effort charset");

const RuntimeReasoningOptionSchema = z.object({
  value: ReasoningEffortSchema,
  description: z.string().max(COMMUNITY_REASONING_DESCRIPTION_MAX).optional(),
});

const RuntimeReasoningModelSchema = z.object({
  id: z.string().min(1).max(100),
  displayName: z.string().min(1).max(COMMUNITY_REASONING_DESCRIPTION_MAX).optional().catch(undefined),
  supportedReasoningEfforts: z
    .array(z.unknown())
    .max(COMMUNITY_REASONING_OPTIONS_MAX)
    .transform((options) => {
      const seen = new Set<string>();
      return options.flatMap((candidate) => {
        const parsed = RuntimeReasoningOptionSchema.safeParse(candidate);
        if (!parsed.success) return [];
        const option = parsed.data;
        if (seen.has(option.value)) return [];
        seen.add(option.value);
        return [option];
      });
    }),
  defaultReasoningEffort: ReasoningEffortSchema.optional().catch(undefined),
}).transform((model) => {
  const { defaultReasoningEffort, ...rest } = model;
  return defaultReasoningEffort !== undefined
    && model.supportedReasoningEfforts.some((option) => option.value === defaultReasoningEffort)
    ? { ...rest, defaultReasoningEffort }
    : rest;
});

export const RuntimeReasoningCatalogSchema = z.object({
  catalogOrigin: z.enum(["native_report", "adapter_suggestions"]).optional().catch(undefined),
  updateMode: z.enum(["live_next_turn", "context_preserving_restart", "unsupported"]),
  defaultModelId: z.string().min(1).max(100).optional().catch(undefined),
  models: z
    .array(z.unknown())
    .transform((models) => {
      const seen = new Set<string>();
      const retained: z.infer<typeof RuntimeReasoningModelSchema>[] = [];
      for (const candidate of models) {
        const parsed = RuntimeReasoningModelSchema.safeParse(candidate);
        if (!parsed.success) continue;
        const model = parsed.data;
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        retained.push(model);
        if (retained.length >= COMMUNITY_REASONING_MODELS_MAX) break;
      }
      return retained;
    }),
});

export const CommunityMachineRuntimeSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(COMMUNITY_RUNTIME_ID_MAX)
    .regex(RUNTIME_ID_RE, "invalid runtime id charset"),
  version: z.string().max(COMMUNITY_RUNTIME_VERSION_MAX).optional(),
  status: z.enum(["healthy", "unhealthy"]).catch("healthy").default("healthy"),
  lastError: z.string().max(128).optional(),
  lastErrorAt: z.string().optional(),
  reasoning: RuntimeReasoningCatalogSchema.optional().catch(undefined),
  installMethod: RuntimeInstallMethodSchema.optional().catch(undefined),
  updateCapability: RuntimeUpdateCapabilitySchema.optional().catch(undefined),
});
export type CommunityMachineRuntime = z.infer<typeof CommunityMachineRuntimeSchema>;

export const CommunityMachineRuntimeListSchema = z
  .array(CommunityMachineRuntimeSchema)
  .max(COMMUNITY_RUNTIME_LIST_MAX)
  .transform((list) => {
    const seen = new Set<string>();
    const out: z.infer<typeof CommunityMachineRuntimeSchema>[] = [];
    for (const r of list) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
    return out;
  });

export const RuntimeModelDiscoveryResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("complete"), catalog: RuntimeReasoningCatalogSchema.nullable() }),
  RuntimeModelDiscoveryErrorSchema,
]);

export const CommunityMachineSummarySchema = z.strictObject({
  id: z.string(),
  hostname: z.string(),
  displayName: z.string(),
  platform: z.string(),
  arch: z.string(),
  osRelease: z.string(),
  daemonVersion: z.string(),
  lastSeenAt: z.string().nullable(),
  status: z.enum(["online", "offline"]),
  availableRuntimes: z.array(CommunityMachineRuntimeSchema),
  lastRuntimeError: z
    .strictObject({
      requested: z.string(),
      available: z.array(z.string()),
      at: z.string(),
    })
    .optional(),
  ownerSecurity: OwnerMachineSecurityMetadataSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CommunityMachineSummary = z.infer<typeof CommunityMachineSummarySchema>;

export const BotContextUsageSchema = z.strictObject({
  used: z.number().int().nonnegative(),
  limit: z.number().int().positive().nullable().optional(),
});
export type BotContextUsage = z.infer<typeof BotContextUsageSchema>;

import { z } from "zod";
import { OWNER_AUTH_ERROR_CODES, OwnerAuthEnvelopeSchema } from "./owner-auth-contract";

export const LOCAL_TRIGGERS_CAPABILITY = "local-triggers-v1";
export const LOCAL_TRIGGERS_MAX_PER_BOT = 32;
export const LOCAL_TRIGGERS_REQUEST_MAX_BYTES = 4 * 1024;
export const LOCAL_TRIGGER_ID_RE = /^lt_[a-zA-Z0-9_-]{6,64}$/;

const triggerIdSchema = z.string().regex(LOCAL_TRIGGER_ID_RE);

export const LocalTriggerLastStatusSchema = z.enum([
  "never",
  "silent",
  "fired",
  "deduped",
  "error",
  "timeout",
  "paused_failures",
]);

export const LocalTriggerSummarySchema = z.strictObject({
  id: triggerIdSchema,
  name: z.string().min(1).max(80),
  description: z.string().max(400).optional(),
  intervalSec: z.number().int().positive(),
  timeoutSec: z.number().int().positive(),
  enabled: z.boolean(),
  nextDueAt: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  lastRunAt: z.string().nullable(),
  lastFiredAt: z.string().nullable(),
  lastStatus: LocalTriggerLastStatusSchema,
  lastDurationMs: z.number().nonnegative().nullable(),
  lastError: z.string().max(1_024).nullable(),
  lastSummary: z.string().max(1_024).nullable(),
  runCount: z.number().int().nonnegative(),
  fireCount: z.number().int().nonnegative(),
  consecutiveFailures: z.number().int().nonnegative(),
  skippedOverlaps: z.number().int().nonnegative(),
  running: z.boolean(),
  inFlight: z.boolean(),
  nextRunAt: z.string().nullable(),
});

export const LocalTriggerOperationSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("setEnabled"), triggerId: triggerIdSchema, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("runNow"), triggerId: triggerIdSchema }),
  z.strictObject({ action: z.literal("delete"), triggerId: triggerIdSchema }),
]);

export const LocalTriggerRequestSchema = z.strictObject({
  operation: LocalTriggerOperationSchema,
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});

export const LocalTriggerCommandSchema = z.strictObject({
  type: z.literal("local_triggers:manage"),
  requestId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  operation: LocalTriggerOperationSchema,
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});

export const LocalTriggerRpcErrorCodeSchema = z.enum([
  "TRIGGER_NOT_FOUND",
  "BOT_NOT_FOUND",
  "BOT_INACTIVE",
  "TRIGGER_UNAVAILABLE",
  "INVALID_REQUEST",
  ...OWNER_AUTH_ERROR_CODES,
]);

export const LocalTriggerRpcResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("complete"),
    triggers: z.array(LocalTriggerSummarySchema).max(LOCAL_TRIGGERS_MAX_PER_BOT),
  }),
  z.strictObject({
    status: z.literal("error"),
    code: LocalTriggerRpcErrorCodeSchema,
    triggers: z.array(LocalTriggerSummarySchema).max(LOCAL_TRIGGERS_MAX_PER_BOT).optional(),
  }),
]);

export const LocalTriggerResultFrameSchema = z.strictObject({
  type: z.literal("local_triggers_result"),
  botId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  result: LocalTriggerRpcResultSchema,
});

export const LocalTriggersResponseSchema = z.strictObject({
  triggers: z.array(LocalTriggerSummarySchema).max(LOCAL_TRIGGERS_MAX_PER_BOT),
});

export type LocalTriggerLastStatus = z.infer<typeof LocalTriggerLastStatusSchema>;
export type LocalTriggerSummary = z.infer<typeof LocalTriggerSummarySchema>;
export type LocalTriggerOperation = z.infer<typeof LocalTriggerOperationSchema>;
export type LocalTriggerRequest = z.infer<typeof LocalTriggerRequestSchema>;
export type LocalTriggerCommand = z.infer<typeof LocalTriggerCommandSchema>;
export type LocalTriggerRpcErrorCode = z.infer<typeof LocalTriggerRpcErrorCodeSchema>;
export type LocalTriggerRpcResult = z.infer<typeof LocalTriggerRpcResultSchema>;
export type LocalTriggerResultFrame = z.infer<typeof LocalTriggerResultFrameSchema>;
export type LocalTriggersResponse = z.infer<typeof LocalTriggersResponseSchema>;

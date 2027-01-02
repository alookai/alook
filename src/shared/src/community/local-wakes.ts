import { z } from "zod";
import { UntrustedRuntimeConfigSchema } from "./runtime-config-schema";

export const MAX_LOCAL_WAKE_FRAMES = 16;

export const UnreadNoticeSchema = z.object({
  kind: z.literal("unread_notice"),
  channel: z.string().min(1),
  latestSeq: z.number().int().positive(),
  channelId: z.string().min(1).optional(),
  channelName: z.string().min(1).max(200).optional(),
  direct: z.boolean().optional(),
  taskAutoUnblocked: z.object({
    taskSeq: z.number().int().positive(),
    remainingBlocked: z.boolean(),
    inParentChannel: z.boolean().optional(),
  }).optional(),
});

export const AgentWakeCommandSchema = z.object({
  type: z.literal("agent:wake"),
  agentId: z.string().min(1),
  config: UntrustedRuntimeConfigSchema,
  sessionId: z.string().optional(),
  launchId: z.string().min(1),
  unreadNotice: UnreadNoticeSchema,
});

export const LocalWakesArraySchema = z.array(AgentWakeCommandSchema).max(MAX_LOCAL_WAKE_FRAMES);

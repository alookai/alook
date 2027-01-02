import { z } from "zod";

export const BOT_DAEMON_TRIGGER_PROVIDERS = ["wechat", "gmail"] as const;
export const BotDaemonTriggerProviderSchema = z.enum(BOT_DAEMON_TRIGGER_PROVIDERS);
export type BotDaemonTriggerProvider = z.infer<typeof BotDaemonTriggerProviderSchema>;

export const BOT_IM_ACCESS_POLICIES = ["allowlist", "anyone"] as const;
export const BotImAccessPolicySchema = z.enum(BOT_IM_ACCESS_POLICIES);
export type BotImAccessPolicy = z.infer<typeof BotImAccessPolicySchema>;

export const BOT_IM_STATUS_FRAME_STATUSES = [
  "pending",
  "scanned",
  "confirmed",
  "expired",
  "error",
  "session_expired",
  "connected",
  "scan_required",
] as const;
export const BotImStatusFrameStatusSchema = z.enum(BOT_IM_STATUS_FRAME_STATUSES);

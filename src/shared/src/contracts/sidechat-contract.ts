import { z } from "zod";

export const SidechatAttachCommandSchema = z.strictObject({
  type: z.literal("sidechat.attach"),
  botId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  channelRef: z.string().min(1).max(256),
  title: z.string().min(1).max(200),
  cloneId: z.string().min(1).max(128).optional(),
  origin: z.enum(["owner", "bot"]),
});
export type SidechatAttachCommand = z.infer<typeof SidechatAttachCommandSchema>;

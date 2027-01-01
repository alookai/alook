import { z } from "zod";

export const BOT_FEEDBACK_MAX_BYTES = 10 * 1024;
export const BOT_FEEDBACK_BODY_MAX_BYTES = BOT_FEEDBACK_MAX_BYTES * 6 + 1024;

export const BotFeedbackSchema = z.object({
  text: z.string()
    .refine((text) => text.trim().length > 0, "Feedback must contain text")
    .refine(
      (text) => new TextEncoder().encode(text).byteLength <= BOT_FEEDBACK_MAX_BYTES,
      "Feedback must be at most 10 KiB of UTF-8 text",
    ),
}).strict();

export type BotFeedbackInput = z.infer<typeof BotFeedbackSchema>;

export const USER_FEEDBACK_MAX_BYTES = BOT_FEEDBACK_MAX_BYTES;
export const USER_FEEDBACK_BODY_MAX_BYTES = BOT_FEEDBACK_BODY_MAX_BYTES;
export const UserFeedbackSchema = BotFeedbackSchema;
export type UserFeedbackInput = BotFeedbackInput;

export const UserFeedbackReplySchema = UserFeedbackSchema;
export type UserFeedbackReplyInput = UserFeedbackInput;

export const UserFeedbackReplyStateSchema = z.object({
  id: z.string().trim().min(1).max(64),
  action: z.enum(["read", "dismiss"]),
}).strict();

export type UserFeedbackReplyStateAction = z.infer<typeof UserFeedbackReplyStateSchema>["action"];

export type UserFeedbackReply = {
  id: string
  feedbackText: string
  replyText: string
  repliedAt: string
  unread: boolean
};

export type OpsUserFeedbackItem = {
  id: string
  userId: string
  handle: string | null
  text: string
  createdAt: string
  replyText: string | null
  repliedAt: string | null
};

export const communityUserFeedbackReplySchema = z.strictObject({
  type: z.literal("community:user.feedback_reply"),
  id: z.string().min(1),
  repliedAt: z.string().min(1),
});

export type CommunityUserFeedbackReply = z.infer<typeof communityUserFeedbackReplySchema>;

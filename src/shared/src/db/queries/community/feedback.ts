import { nanoid } from "nanoid";
import type { Database } from "../..";
import { communityBotFeedback, communityUserFeedback } from "../../feedback-schema";
import {
  BotFeedbackSchema,
  UserFeedbackSchema,
  type BotFeedbackInput,
  type UserFeedbackInput,
} from "../../../community/feedback";

export async function submitFeedback(db: Database, ownerId: string, botId: string, input: BotFeedbackInput) {
  const { text } = BotFeedbackSchema.parse(input);
  const row = { id: nanoid(), ownerId, botId, text, createdAt: new Date().toISOString() };
  await db.insert(communityBotFeedback).values(row);
  return { createdAt: row.createdAt };
}

export async function submitUserFeedback(db: Database, userId: string, input: UserFeedbackInput) {
  const { text } = UserFeedbackSchema.parse(input);
  const row = { id: nanoid(), userId, text, createdAt: new Date().toISOString() };
  await db.insert(communityUserFeedback).values(row);
  return { createdAt: row.createdAt };
}

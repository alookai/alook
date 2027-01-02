import { z } from "zod";
import { BOT_MODEL_NAME_MAX_LENGTH } from "./bot-model";
import {
  COMMUNITY_BOT_DESCRIPTION_MAX,
  COMMUNITY_BOT_NAME_MAX,
  COMMUNITY_BOT_NAME_MIN,
} from "../constants";
import { validateCommunityName } from "../lib/community-name";
import { ReasoningEffortSchema } from "../models/machine-summary-schemas";

const isMentionSafeName = (name: string): boolean => validateCommunityName(name).ok;
const MENTION_SAFE_NAME_MSG = "name cannot contain #, @, or line breaks";

export const BotNameFieldSchema = z
  .string()
  .trim()
  .min(COMMUNITY_BOT_NAME_MIN)
  .max(COMMUNITY_BOT_NAME_MAX)
  .refine(isMentionSafeName, { error: MENTION_SAFE_NAME_MSG });

export const BotCreateBaseShape = {
  name: BotNameFieldSchema,
  description: z.string().max(COMMUNITY_BOT_DESCRIPTION_MAX).optional(),
  machineId: z.string().min(1),
  model: z.string().trim().min(1).max(BOT_MODEL_NAME_MAX_LENGTH).nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
};

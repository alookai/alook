import { Hono } from "hono"
import type { AppEnv } from "../types"
import { channelAccessAndPinsRoutes } from "./channels/access-and-pins"
import { channelAttachmentsUploadRoutes } from "./channels/attachments-upload"
import { channelCreateRoutes } from "./channels/create"
import { channelItemRoutes } from "./channels/item"
import { channelMembersRoutes } from "./channels/members"
import { channelMessagesRoutes } from "./channels/messages"
import { channelParticipantsBatchRoutes } from "./channels/participants-batch"

export const channelsRoutes = new Hono<AppEnv>()
  .route("/", channelCreateRoutes)
  .route("/", channelParticipantsBatchRoutes)
  .route("/", channelAttachmentsUploadRoutes)
  .route("/", channelMessagesRoutes)
  .route("/", channelMembersRoutes)
  .route("/", channelAccessAndPinsRoutes)
  .route("/", channelItemRoutes)

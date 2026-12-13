import { Hono } from "hono"
import type { AppEnv } from "../types"
import { messageBatchRoutes } from "./messages/batch"
import { messageExternalSendRoutes } from "./messages/external-send"
import { messageForwardRoutes } from "./messages/forward"
import { messageItemRoutes } from "./messages/item"
import { messageMarksAndReactionsRoutes } from "./messages/marks-and-reactions"
import { messagePropertiesRoutes } from "./messages/properties"

export const messagesRoutes = new Hono<AppEnv>()
  .route("/", messageBatchRoutes)
  .route("/", messageExternalSendRoutes)
  .route("/", messageForwardRoutes)
  .route("/", messageMarksAndReactionsRoutes)
  .route("/", messagePropertiesRoutes)
  .route("/", messageItemRoutes)

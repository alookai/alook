import { NOTIFICATION_LEVEL_VALUES } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { apiErrorResponse } from "./api-error"
import { requireMessageSurfaceAccess, type ApiMessageSurfaceAccess, type ApiPermissionResult } from "./permissions"

export type ApiBotMessageSurfaceAccess =
  | Extract<ApiMessageSurfaceAccess, { surface: "dm" | "group_dm" }>
  | { surface: "channel"; channel: ApiMessageSurfaceAccess["channel"] }

export async function requireBotMessageSurfaceAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<ApiPermissionResult<ApiBotMessageSurfaceAccess>> {
  const access = await requireMessageSurfaceAccess(db, channelId, userId)
  if (!access.ok) return access
  if (access.value.surface === "dm") return { ok: true, value: access.value }
  if (access.value.surface === "group_dm") {
    return { ok: true, value: { surface: "group_dm", channel: access.value.channel, canSend: true } }
  }
  return { ok: true, value: { surface: "channel", channel: access.value.channel } }
}

export async function parseBotNotificationLevelBody(
  req: Request,
): Promise<[string, null] | [null, Response]> {
  let body: { level?: string }
  try {
    body = (await req.json()) as { level?: string }
  } catch {
    return [null, apiErrorResponse(400, "invalid_request_body", "invalid request body")]
  }
  if (!body.level || !(NOTIFICATION_LEVEL_VALUES as readonly string[]).includes(body.level)) {
    return [
      null,
      apiErrorResponse(
        400,
        "invalid_notification_level",
        `level must be one of: ${NOTIFICATION_LEVEL_VALUES.join(", ")}`,
      ),
    ]
  }
  return [body.level, null]
}

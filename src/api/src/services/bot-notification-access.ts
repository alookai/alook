import { NOTIFICATION_LEVEL_VALUES } from "@alook/shared"
import type { Database } from "@alook/shared/db"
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
  if (access.value.surface === "group_dm" || access.value.surface === "work_thread") {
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
    return [null, Response.json({ error: "invalid request body" }, { status: 400 })]
  }
  if (!body.level || !(NOTIFICATION_LEVEL_VALUES as readonly string[]).includes(body.level)) {
    return [
      null,
      Response.json(
        { error: `level must be one of: ${NOTIFICATION_LEVEL_VALUES.join(", ")}` },
        { status: 400 },
      ),
    ]
  }
  return [body.level, null]
}

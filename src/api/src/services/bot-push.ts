import {
  createLogger,
  type BotAddedFrame,
  type BotRemovedFrame,
  type BotUpdatedFrame,
  type HostCommand,
} from "@alook/shared"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-community-bot-push" })

export type ApiBotEventFrame =
  | BotAddedFrame
  | BotUpdatedFrame
  | BotRemovedFrame
  | Extract<HostCommand, { type: "agent:event" }>

export async function pushBotEventToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  event: ApiBotEventFrame,
): Promise<{ sent: number }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/push`
  try {
    const res = await wsDoFetch(
      env,
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
      },
      { label: machineId, type: event.type },
    )
    if (!res.ok) {
      log.warn("bot event push non-ok", {
        machineId,
        type: event.type,
        status: res.status,
      })
      return { sent: 0 }
    }
    const data = (await res.json()) as { sent?: unknown }
    return typeof data.sent === "number" && Number.isSafeInteger(data.sent) && data.sent >= 0
      ? { sent: data.sent }
      : { sent: 0 }
  } catch (err) {
    log.warn("bot event push threw", {
      machineId,
      type: event.type,
      err: String(err),
    })
    return { sent: 0 }
  }
}

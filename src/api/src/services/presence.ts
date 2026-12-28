import {
  CommunityPresenceResultSchema,
  type AgentActivityState,
  type CommunityPresenceResult,
  type FriendCard,
} from "@alook/shared"
import { z } from "zod"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const PRESENCE_FETCH_CHUNK_SIZE = 400
const ROOM_PRESENCE_CHUNK_SIZE = 200
const OWNED_BOT_RUNTIME_TIMEOUT_MS = 1_500
const ServerOnlineUsersSchema = z.strictObject({
  onlineUserIds: z.array(z.string().min(1)),
})
const OwnedBotRuntimeEntrySchema = z.strictObject({
  online: z.boolean().optional(),
  activityState: z.enum(["idle", "starting", "running", "stopping"]).optional(),
  workingClones: z.number().int().nonnegative(),
  totalClones: z.number().int().nonnegative(),
})
const OwnedBotRuntimeResponseSchema = z.strictObject({
  bots: z.record(z.string(), OwnedBotRuntimeEntrySchema),
})

export type OwnedBotRuntimeSnapshot = Record<
  string,
  { online?: boolean; activityState?: AgentActivityState; workingClones: number; totalClones: number }
>

export interface ApiFriendPeerRow {
  peerUserId: string
  name: string
  discriminator: string | null
  aboutMe?: string | null
  statusText?: string | null
  statusEmoji?: string | null
}

export async function fetchServerOnlineUserIds(
  env: ApiWsDoEnv,
  serverId: string,
): Promise<Set<string> | undefined> {
  try {
    const resp = await wsDoFetch(
      env,
      "/presence/server",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverId }),
      },
      { label: serverId },
    )
    if (!resp.ok) {
      void resp.body?.cancel()
      return undefined
    }
    const data = ServerOnlineUsersSchema.parse(await resp.json())
    return new Set(data.onlineUserIds)
  } catch {
    return undefined
  }
}

export async function fetchUserPresence(
  env: ApiWsDoEnv,
  userIds: string[],
  label: string,
): Promise<CommunityPresenceResult | undefined> {
  if (userIds.length === 0) return { online: [], offline: [] }
  const uniqueIds = [...new Set(userIds)]
  const online: string[] = []
  const offline: string[] = []
  try {
    for (let start = 0; start < uniqueIds.length; start += PRESENCE_FETCH_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(start, start + PRESENCE_FETCH_CHUNK_SIZE)
      const resp = await wsDoFetch(
        env,
        "/presence/users",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: chunk }),
        },
        { label },
      )
      if (!resp.ok) {
      void resp.body?.cancel()
      return undefined
    }
      const data = CommunityPresenceResultSchema.parse(await resp.json())
      const requested = new Set(chunk)
      if (![...data.online, ...data.offline].every((id) => requested.has(id))) return undefined
      online.push(...data.online)
      offline.push(...data.offline)
    }
    return { online, offline }
  } catch {
    return undefined
  }
}

export async function fetchOnlineUserIds(
  env: ApiWsDoEnv,
  userIds: string[],
  label: string,
): Promise<Set<string>> {
  return new Set((await fetchUserPresence(env, userIds, label))?.online ?? [])
}

export async function resolveFriendPresence(
  env: ApiWsDoEnv,
  peerIds: string[],
  label: string,
): Promise<Set<string>> {
  const unique = [...new Set(peerIds)]
  if (unique.length === 0) return new Set()
  try {
    const resp = await wsDoFetch(
      env,
      "/presence/users",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: unique }),
      },
      { label },
    )
    if (resp.ok) {
      const data = (await resp.json()) as { online?: unknown }
      if (Array.isArray(data.online)) {
        return new Set(data.online.filter((id): id is string => typeof id === "string"))
      }
    } else {
      void resp.body?.cancel()
    }
  } catch {
    // Presence is best-effort
  }
  return new Set()
}

export function toFriendCard(row: ApiFriendPeerRow, onlineSet: Set<string>): FriendCard {
  return {
    userId: row.peerUserId,
    handle: `${row.name}#${row.discriminator ?? "0000"}`,
    name: row.name,
    bio: row.aboutMe ?? null,
    statusText: row.statusText ?? null,
    statusEmoji: row.statusEmoji ?? null,
    presence: onlineSet.has(row.peerUserId) ? "online" : "offline",
  }
}

export async function fetchOwnedBotRuntime(
  env: ApiWsDoEnv,
  ownerUserId: string,
  timeoutMs = OWNED_BOT_RUNTIME_TIMEOUT_MS,
): Promise<OwnedBotRuntimeSnapshot | null> {
  if (!env.WS_DO_WORKER && !env.DEV_WS_DO_URL) return null
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(null)
      }, timeoutMs)
    })
    const fetchPromise = (async (): Promise<OwnedBotRuntimeSnapshot | null> => {
      const resp = await wsDoFetch(
        env,
        "/presence/owned-bot-runtime",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ownerUserId }),
          signal: controller.signal,
        },
        { label: ownerUserId },
      )
      if (!resp.ok) {
        void resp.body?.cancel()
        return null
      }
      const parsed = OwnedBotRuntimeResponseSchema.safeParse(await resp.json())
      return parsed.success ? parsed.data.bots : null
    })().catch(() => null)
    return await Promise.race([fetchPromise, timeoutPromise])
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function offlineMachineOwnedBotRuntime(
  env: ApiWsDoEnv,
  ownerUserId: string,
  machineId: string,
): Promise<void> {
  try {
    const res = await wsDoFetch(
      env,
      "/presence/owned-bot-runtime",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ownerUserId, mutation: { op: "offline_machine", machineId } }),
        signal: AbortSignal.timeout(OWNED_BOT_RUNTIME_TIMEOUT_MS),
      },
      { label: ownerUserId },
    )
    void res.body?.cancel?.().catch?.(() => {})
  } catch {
    // Best-effort runtime clear; rolling-upgrade or transient failures never block caller.
  }
}

export async function syncServerRoomPresence(
  env: ApiWsDoEnv,
  serverIds: readonly string[],
  userIds: readonly string[],
  online: boolean,
): Promise<void> {
  const uniqueServerIds = [...new Set(serverIds.filter(Boolean))]
  const uniqueUserIds = [...new Set(userIds.filter(Boolean))]
  if (uniqueServerIds.length === 0 || uniqueUserIds.length === 0) return
  for (let s = 0; s < uniqueServerIds.length; s += ROOM_PRESENCE_CHUNK_SIZE) {
    const serverChunk = uniqueServerIds.slice(s, s + ROOM_PRESENCE_CHUNK_SIZE)
    for (let u = 0; u < uniqueUserIds.length; u += ROOM_PRESENCE_CHUNK_SIZE) {
      const userChunk = uniqueUserIds.slice(u, u + ROOM_PRESENCE_CHUNK_SIZE)
      const body = userChunk.length === 1
        ? { serverIds: serverChunk, userId: userChunk[0], online }
        : { serverIds: serverChunk, userIds: userChunk, online }
      try {
        const res = await wsDoFetch(
          env,
          "/presence/room-change",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(OWNED_BOT_RUNTIME_TIMEOUT_MS),
          },
          { label: serverChunk[0] ?? "room-change" },
        )
        void res.body?.cancel?.().catch?.(() => {})
      } catch {
        // Best-effort room presence sync; rolling-upgrade 404/transient errors never block caller.
      }
    }
  }
}

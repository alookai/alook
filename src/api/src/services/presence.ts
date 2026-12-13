import {
  CommunityPresenceResultSchema,
  type CommunityCliMemberStatus,
  type CommunityPresenceResult,
  type FriendCard,
} from "@alook/shared"
import { z } from "zod"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const PRESENCE_FETCH_CHUNK_SIZE = 400
const ServerOnlineUsersSchema = z.strictObject({
  onlineUserIds: z.array(z.string().min(1)),
})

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

export function toMemberStatus(row: {
  statusEmoji: string | null
  statusText: string | null
}): CommunityCliMemberStatus {
  return { emoji: row.statusEmoji ?? null, text: row.statusText ?? "" }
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

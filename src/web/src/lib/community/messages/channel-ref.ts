import {
  DM_SERVER,
  GROUP_SERVER,
  LOCAL_SERVER,
  WORK_SERVER,
  formatRef,
  parseRef,
} from "@alook/shared/community-cli-contract"
import { GROUP_DM_ID_RE } from "@alook/shared/constants/community"
import { parseNameAndTag } from "@alook/shared/lib/discriminator"
import type { CommunityChannelResource, CommunityServerResource } from "@alook/shared/community-resources"
import type { CommunityUiHandlers } from "@/stores/community/ui-store"
import type { CommunityWsStoreState } from "@/stores/community/ws-store"

export type ChannelRefResources = {
  servers: CommunityServerResource[]
  channels: CommunityChannelResource[]
}

export type ChannelRefTarget = {
  server: { id: string; name: string } | null
  channel: { id: string; name: string; parentChannelId: string | null }
}

const referenceScopes = new WeakMap<CommunityWsStoreState["channelAccessScopes"], string>()
const referenceServers = new WeakMap<CommunityWsStoreState["revokedServerIds"], string>()
export type ChannelRefAccessState = Pick<CommunityWsStoreState, "profileAccountEpoch" | "accessEpoch" | "serverAccessGenerations" | "revokedServerIds" | "channelAccessScopes">

export function channelRefAccessQualification(state: ChannelRefAccessState, target?: ChannelRefTarget) {
  if (target) {
    const scope = (id: string, parentId: string | null) => {
      const value = state.channelAccessScopes.get(id)
      return [id, value?.generation ?? 0, value?.revoked ?? false, value?.serverId ?? target.server?.id ?? null, value?.parentChannelId ?? parentId]
    }
    return JSON.stringify([
      state.profileAccountEpoch,
      target.server ? state.serverAccessGenerations.get(target.server.id) ?? 0 : 0,
      target.server ? state.revokedServerIds.has(target.server.id) : false,
      scope(target.channel.id, target.channel.parentChannelId),
      target.channel.parentChannelId ? scope(target.channel.parentChannelId, null) : null,
    ])
  }
  let scopes = referenceScopes.get(state.channelAccessScopes)
  if (scopes === undefined) {
    scopes = JSON.stringify([...state.channelAccessScopes].filter(([, scope]) => scope.generation > 0 || scope.revoked)
      .sort(([left], [right]) => left.localeCompare(right)).map(([id, scope]) => [id, scope.generation, scope.revoked]))
    referenceScopes.set(state.channelAccessScopes, scopes)
  }
  let servers = referenceServers.get(state.revokedServerIds)
  if (servers === undefined) {
    servers = JSON.stringify([...state.revokedServerIds].sort())
    referenceServers.set(state.revokedServerIds, servers)
  }
  return JSON.stringify([state.profileAccountEpoch, state.accessEpoch, scopes, servers])
}

export function channelRefTargetAffected(target: ChannelRefTarget | undefined, scope?: { serverId?: string | null; channelId?: string }) {
  return !scope || !target || (scope.channelId
    ? target.channel.id === scope.channelId || target.channel.parentChannelId === scope.channelId
    : target.server !== null && target.server.id === scope.serverId)
}

export function extractRefServerHandle(ref: string): string | null {
  try {
    return parseRef(ref).server
  } catch {
    return null
  }
}

export function parseDisplayRefParts(ref: string | null | undefined): {
  serverPrefix?: string
  label: string
  seqSuffix?: number
  showIcon: boolean
  icon?: "channel" | "group"
} {
  if (!ref) {
    return { label: "Linked chat", showIcon: true }
  }
  try {
    const parsed = parseRef(ref)
    if (parsed.server === DM_SERVER) {
      const peer = parseNameAndTag(parsed.channel)
      return {
        serverPrefix: "DM",
        label: peer ? `@${peer.name}` : parsed.channel,
        seqSuffix: parsed.seq,
        showIcon: false,
      }
    }
    const containerMeta = parsed.server === GROUP_SERVER
      ? { label: "Group chat", showIcon: true, icon: "group" as const }
      : parsed.server === WORK_SERVER
        ? { label: "Workbench", showIcon: false }
        : parsed.server === LOCAL_SERVER
          ? { label: "Background tasks", showIcon: false }
          : null
    if (containerMeta) {
      const iconProp = containerMeta.icon ? { icon: containerMeta.icon } : {}
      if (parsed.threadRootSeq !== undefined) {
        if (parsed.seq !== undefined) {
          return {
            serverPrefix: containerMeta.label,
            label: `#${parsed.threadRootSeq}`,
            seqSuffix: parsed.seq,
            showIcon: containerMeta.showIcon,
            ...iconProp,
          }
        }
        return {
          label: containerMeta.label,
          seqSuffix: parsed.threadRootSeq,
          showIcon: containerMeta.showIcon,
          ...iconProp,
        }
      }
      return {
        label: containerMeta.label,
        seqSuffix: parsed.seq,
        showIcon: containerMeta.showIcon,
        ...iconProp,
      }
    }
    const serverHandle = parseNameAndTag(parsed.server)
    const serverPrefix = serverHandle?.name ?? parsed.server
    if (parsed.threadRootSeq !== undefined) {
      if (parsed.seq !== undefined) {
        return {
          serverPrefix,
          label: `${parsed.channel} / #${parsed.threadRootSeq}`,
          seqSuffix: parsed.seq,
          showIcon: true,
        }
      }
      return {
        serverPrefix,
        label: parsed.channel,
        seqSuffix: parsed.threadRootSeq,
        showIcon: true,
      }
    }
    return {
      serverPrefix,
      label: parsed.channel,
      seqSuffix: parsed.seq,
      showIcon: true,
    }
  } catch {
    return { label: ref, showIcon: true }
  }
}

export function navigateToChannelRefTarget(
  target: ChannelRefTarget,
  messageSeq: number | undefined,
  ui: Pick<CommunityUiHandlers, "navigate" | "navigatePath" | "jumpToSeq">,
  currentChannelId?: string | null,
  openFocused?: (serverId: string | null, channelId: string, seq?: number) => boolean,
): boolean {
  if (messageSeq !== undefined && currentChannelId && target.channel.id === currentChannelId && ui.jumpToSeq) {
    ui.jumpToSeq(messageSeq)
    return true
  }
  if (openFocused) return openFocused(target.server?.id ?? null, target.channel.id, messageSeq)
  if (target.server) {
    if (messageSeq !== undefined) {
      ui.navigate?.(target.server.id, target.channel.id, { seq: messageSeq })
    } else {
      ui.navigate?.(target.server.id, target.channel.id)
    }
    return true
  }
  const query = messageSeq !== undefined ? `?seq=${messageSeq}` : ""
  ui.navigatePath?.(`/c/me/${target.channel.id}${query}`)
  return true
}

export function parseChannelRefDestination(ref: string) {
  try {
    const parsed = parseRef(ref)
    if (parsed.server === DM_SERVER) return null
    if (parsed.server === GROUP_SERVER) {
      if (!GROUP_DM_ID_RE.test(parsed.channel)) return null
      return {
        ref: formatRef({ ...parsed, seq: undefined }),
        server: GROUP_SERVER,
        serverName: "",
        channel: parsed.channel,
        threadRootSeq: parsed.threadRootSeq,
        messageSeq: parsed.seq,
        isGroup: true as const,
      }
    }
    const handle = parseNameAndTag(parsed.server)
    if (!handle) return null
    const server = `${asciiNoCase(handle.name)}#${handle.discriminator}`
    return {
      ref: formatRef({ ...parsed, server, seq: undefined }),
      server,
      serverName: handle.name,
      channel: parsed.channel,
      threadRootSeq: parsed.threadRootSeq,
      messageSeq: parsed.seq,
      isGroup: false as const,
    }
  } catch {
    return null
  }
}

/**
 * Client-side "directory" of every channel-ref-resolvable server + channel —
 * built from already-fetched data (see `use-channel-ref-directory.ts`), not
 * a fresh fetch per ref. Scoped to whatever servers/channels the client
 * already has loaded.
 *
 * This file is used by `/c` UI only. Real-server segments still obey the
 * public ref contract and require a name#discriminator handle.
 */
type ChannelRefDirectoryChannel = {
  id: string
  name: string
  type?: "text" | "forum"
}
export type ChannelRefDirectoryServer = {
  id: string
  name: string
  discriminator: string
  channels: ChannelRefDirectoryChannel[]
}
export type ChannelRefDirectory = ChannelRefDirectoryServer[]

export type ResolvedChannelRef = {
  server: ChannelRefDirectoryServer
  channel: ChannelRefDirectoryChannel
  threadRootSeq?: number
  seq?: number
}

/**
 * Resolve a raw `/server/channel` (or `/server/channel/#N`) ref string
 * against an already-fetched client-side directory. Server identity is an
 * exact name#discriminator handle, case-insensitive on name, matching the
 * database unique index. Channel ids remain accepted inside that resolved
 * server for UI-internal navigation.
 *
 * Returns `null` on any miss (unknown server, unknown channel, or malformed
 * ref), preventing the caller from inventing a clickable target. Syntactically
 * matched refs still render as muted pills while unresolved.
 */
export function resolveChannelRefBase(
  directory: ChannelRefDirectory,
  ref: string,
): ResolvedChannelRef | null {
  let parsed: ReturnType<typeof parseRef>
  try {
    parsed = parseRef(ref)
  } catch {
    return null
  }

  const server = resolveDirectoryServer(directory, parsed.server)
  if (!server) return null

  const channel =
    server.channels.find((c) => c.id === parsed.channel) ??
    server.channels.find((c) => c.name === parsed.channel)
  if (!channel) return null

  return {
    server,
    channel,
    ...(parsed.threadRootSeq !== undefined ? { threadRootSeq: parsed.threadRootSeq } : {}),
    ...(parsed.seq !== undefined ? { seq: parsed.seq } : {}),
  }
}

/**
 * Resolve a bare `/server` ref (one segment, no channel — `parseRef` throws
 * on this shape since it requires `/<server>/<channel>`) against the
 * already-fetched directory. Only a name#discriminator handle resolves.
 */
export function resolveServerRefBase<T extends Pick<ChannelRefDirectoryServer, "id" | "name" | "discriminator">>(
  directory: readonly T[],
  ref: string,
): T | null {
  if (!ref.startsWith("/")) return null
  const body = ref.slice(1)
  if (!body || body.includes("/")) return null

  return resolveDirectoryServer(directory, body)
}

function resolveDirectoryServer<T extends Pick<ChannelRefDirectoryServer, "id" | "name" | "discriminator">>(
  directory: readonly T[],
  segment: string,
): T | null {
  const handle = parseNameAndTag(segment)
  if (!handle) return null
  return directory.find((server) =>
    asciiNoCase(server.name) === asciiNoCase(handle.name)
    && server.discriminator === handle.discriminator
  ) ?? null
}

function asciiNoCase(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

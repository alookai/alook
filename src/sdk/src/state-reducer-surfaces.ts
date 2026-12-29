import type { CommunityResourceProfile, CommunityWsEvent } from "@alook/shared"
import { isBotActivityActive } from "@alook/shared/bot-activity-presets"
import type { AlookStateServerMember, AlookStateSnapshot } from "./state"

type Dict<T> = Readonly<Record<string, T>>
type ProfileUpdateEv = Extract<CommunityWsEvent, { type: "community:profile.update" }>

export const setKey = <T>(m: Dict<T>, k: string, v: T): Record<string, T> => ({ ...m, [k]: v })

export const mapDictEntries = <T>(m: Dict<T>, fn: (v: T, k: string) => T | null): Record<string, T> | null => {
  let next: Record<string, T> | null = null
  for (const [k, v] of Object.entries(m)) {
    const updated = fn(v, k)
    if (updated !== null) (next ??= { ...m })[k] = updated
  }
  return next
}

export const isMemberBotLike = (m: AlookStateServerMember): boolean =>
  m.kind === "bot" || m.isBot === true || Boolean(m.ownerUserId) || Boolean(m.addRestrictedReason)

export const isProfileBotLike = (p: CommunityResourceProfile): boolean =>
  p.kind === "bot" || Boolean(p.ownerUserId) || p.ownedByViewer === true || Boolean(p.botRuntime)

export const isOwnBotMember = (s: AlookStateSnapshot, m: AlookStateServerMember): boolean =>
  m.userId in s.bots || Boolean(s.me && m.ownerUserId === s.me.id)

export const isOwnBotProfile = (s: AlookStateSnapshot, p: CommunityResourceProfile): boolean =>
  p.id in s.bots || p.ownedByViewer === true || Boolean(s.me && p.ownerUserId === s.me.id)

export const isKnownBotInState = (s: AlookStateSnapshot, userId: string): boolean => {
  if (userId in s.bots) return true
  const fp = s.friends.profiles[userId]
  if (fp && isProfileBotLike(fp)) return true
  for (const list of Object.values(s.membersByServer)) {
    if (list.some((m) => m.userId === userId && isMemberBotLike(m))) return true
  }
  for (const ch of Object.values(s.messagesByChannel)) {
    const p = ch.profiles[userId]
    if (p && isProfileBotLike(p)) return true
  }
  for (const dm of s.dms) {
    if ("kind" in dm) {
      if (dm.memberPreviews.some((p) => p.id === userId && isProfileBotLike(p))) return true
    } else if (dm.profile.id === userId && isProfileBotLike(dm.profile)) {
      return true
    }
  }
  return false
}

export const maskMemberToHuman = (m: AlookStateServerMember): AlookStateServerMember => {
  const { isBot: _isBot, ownerUserId: _owner, addRestrictedReason: _restricted, ...rest } = m
  return { ...rest, kind: "human", statusEmoji: null, statusText: null }
}

export const maskResourceProfileToHuman = (p: CommunityResourceProfile): CommunityResourceProfile => ({
  ...p,
  aboutMe: "",
  kind: "human",
  ownerUserId: null,
  ownerHandle: null,
  ownedByViewer: false,
  botRuntime: null,
  statusEmoji: null,
  statusText: null,
})

export const patchResourceProfile = (
  p: CommunityResourceProfile,
  ev: ProfileUpdateEv,
  options: { preserveOwnBot: boolean; allowBotPromotion: boolean },
): CommunityResourceProfile => {
  const publicFields = { name: ev.name, discriminator: ev.discriminator, bannerColor: ev.bannerColor }
  if (ev.kind === "human") {
    if (options.preserveOwnBot) return { ...p, ...publicFields, aboutMe: ev.aboutMe }
    return isProfileBotLike(p)
      ? { ...maskResourceProfileToHuman(p), ...publicFields, aboutMe: ev.aboutMe }
      : { ...p, ...publicFields, aboutMe: ev.aboutMe, kind: "human" }
  }
  if (!options.allowBotPromotion && !isProfileBotLike(p)) {
    return { ...p, ...publicFields }
  }
  return { ...p, ...publicFields, aboutMe: ev.aboutMe, kind: "bot", ownerUserId: ev.ownerUserId }
}

export const resolveChannelServerId = (s: AlookStateSnapshot, chId: string): string | null | undefined => {
  if (chId in s.channels) return s.channels[chId]!.serverId
  if (s.dms.some((d) => d.id === chId)) return null
  for (const [parentId, loaded] of Object.entries(s.messagesByChannel)) {
    if (parentId === chId || !loaded.messages.some((m) => m.thread?.id === chId)) continue
    if (parentId in s.channels) return s.channels[parentId]!.serverId
    if (s.dms.some((d) => d.id === parentId)) return null
  }
  return undefined
}

export type SurfacePatchOptions = {
  member?: (m: AlookStateServerMember, serverId: string) => AlookStateServerMember | null
  profile?: (
    p: CommunityResourceProfile,
    ctx: { surface: "channel" | "dm" | "friend"; channelId?: string },
  ) => CommunityResourceProfile | null
}

export const patchUserSurfaces = (
  s: AlookStateSnapshot,
  userId: string,
  opts: SurfacePatchOptions,
): AlookStateSnapshot => {
  const nextMembersByServer = opts.member
    ? mapDictEntries(s.membersByServer, (list, sid) => {
        let changed = false
        const next = list.map((m) => {
          if (m.userId !== userId) return m
          const updated = opts.member!(m, sid)
          if (!updated || updated === m) return m
          changed = true
          return updated
        })
        return changed ? next : null
      })
    : null
  const nextMessagesByChannel = opts.profile
    ? mapDictEntries(s.messagesByChannel, (ch, chId) => {
        const existing = ch.profiles[userId]
        if (!existing) return null
        const updated = opts.profile!(existing, { surface: "channel", channelId: chId })
        if (!updated || updated === existing) return null
        return { ...ch, profiles: setKey(ch.profiles, userId, updated) }
      })
    : null
  let dmsChanged = false
  const nextDms = opts.profile
    ? s.dms.map((dm) => {
        if ("kind" in dm) {
          let previewChanged = false
          const previews = dm.memberPreviews.map((p) => {
            if (p.id !== userId) return p
            const updated = opts.profile!(p, { surface: "dm", channelId: dm.id })
            if (!updated || updated === p) return p
            previewChanged = true
            return updated
          })
          if (!previewChanged) return dm
          dmsChanged = true
          return { ...dm, memberPreviews: previews }
        }
        if (dm.profile.id !== userId) return dm
        const updated = opts.profile!(dm.profile, { surface: "dm", channelId: dm.id })
        if (!updated || updated === dm.profile) return dm
        dmsChanged = true
        return { ...dm, profile: updated }
      })
    : s.dms
  const existingFriend = opts.profile ? s.friends.profiles[userId] : undefined
  const updatedFriend = existingFriend && opts.profile
    ? opts.profile(existingFriend, { surface: "friend" })
    : null
  const nextFriends = updatedFriend && updatedFriend !== existingFriend
    ? { ...s.friends, profiles: setKey(s.friends.profiles, userId, updatedFriend) }
    : null
  if (!nextMembersByServer && !nextMessagesByChannel && !dmsChanged && !nextFriends) return s
  return {
    ...s,
    ...(nextMembersByServer ? { membersByServer: nextMembersByServer } : {}),
    ...(nextMessagesByChannel ? { messagesByChannel: nextMessagesByChannel } : {}),
    ...(dmsChanged ? { dms: nextDms } : {}),
    ...(nextFriends ? { friends: nextFriends } : {}),
  }
}

export const isDirectProfileSurface = (
  s: AlookStateSnapshot,
  ctx: { surface: "channel" | "dm" | "friend"; channelId?: string },
): boolean =>
  ctx.surface === "dm"
  || ctx.surface === "friend"
  || (ctx.surface === "channel" && resolveChannelServerId(s, ctx.channelId!) === null)

export const maskNonServerBotsForUsers = (
  s: AlookStateSnapshot,
  userIds: Iterable<string>,
): AlookStateSnapshot => {
  let next = s
  for (const userId of userIds) {
    if (!userId || userId in next.bots || next.me?.id === userId) continue
    next = patchUserSurfaces(next, userId, {
      profile: (p, ctx) => {
        if (!isDirectProfileSurface(next, ctx) || isOwnBotProfile(next, p) || !isProfileBotLike(p)) return null
        return maskResourceProfileToHuman(p)
      },
    })
  }
  return next
}

export const maskNonServerBotsOutsideAccepted = (
  s: AlookStateSnapshot,
  acceptedIds: ReadonlySet<string>,
): AlookStateSnapshot => {
  const candidates = new Set<string>()
  const add = (p: CommunityResourceProfile) => {
    if (!acceptedIds.has(p.id) && isProfileBotLike(p)) candidates.add(p.id)
  }
  for (const p of Object.values(s.friends.profiles)) add(p)
  for (const dm of s.dms) {
    if ("kind" in dm) dm.memberPreviews.forEach(add)
    else add(dm.profile)
  }
  for (const [chId, ch] of Object.entries(s.messagesByChannel)) {
    if (resolveChannelServerId(s, chId) === null) Object.values(ch.profiles).forEach(add)
  }
  return candidates.size > 0 ? maskNonServerBotsForUsers(s, candidates) : s
}

export const maskPreservedServerBotSurfaces = (s: AlookStateSnapshot): AlookStateSnapshot => {
  const nextMembersByServer = mapDictEntries(s.membersByServer, (list) => {
    let changed = false
    const next = list.map((m) => {
      if (isOwnBotMember(s, m) || !isMemberBotLike(m)) return m
      changed = true
      return maskMemberToHuman(m)
    })
    return changed ? next : null
  })
  const nextMessagesByChannel = mapDictEntries(s.messagesByChannel, (ch, chId) => {
    if (resolveChannelServerId(s, chId) === null) return null
    const profiles = mapDictEntries(ch.profiles, (p) => (
      isOwnBotProfile(s, p) || !isProfileBotLike(p) ? null : maskResourceProfileToHuman(p)
    ))
    return profiles ? { ...ch, profiles } : null
  })
  if (!nextMembersByServer && !nextMessagesByChannel) return s
  return {
    ...s,
    ...(nextMembersByServer ? { membersByServer: nextMembersByServer } : {}),
    ...(nextMessagesByChannel ? { messagesByChannel: nextMessagesByChannel } : {}),
  }
}

export const collectDirectBotProfilesFromDms = (
  dms: AlookStateSnapshot["dms"],
): Map<string, CommunityResourceProfile> => {
  const bots = new Map<string, CommunityResourceProfile>()
  const add = (p: CommunityResourceProfile) => {
    if (isProfileBotLike(p)) bots.set(p.id, p)
  }
  for (const dm of dms) {
    if ("kind" in dm) dm.memberPreviews.forEach(add)
    else add(dm.profile)
  }
  return bots
}

export const unmaskDirectBotsFromProfiles = (
  s: AlookStateSnapshot,
  botProfiles: ReadonlyMap<string, CommunityResourceProfile>,
): AlookStateSnapshot => {
  if (botProfiles.size === 0) return s
  let dmsChanged = false
  const nextDms = s.dms.map((dm) => {
    if ("kind" in dm) {
      let previewChanged = false
      const previews = dm.memberPreviews.map((p) => {
        const bot = !isProfileBotLike(p) ? botProfiles.get(p.id) : undefined
        if (!bot) return p
        previewChanged = true
        return bot
      })
      if (!previewChanged) return dm
      dmsChanged = true
      return { ...dm, memberPreviews: previews }
    }
    const bot = !isProfileBotLike(dm.profile) ? botProfiles.get(dm.profile.id) : undefined
    if (!bot) return dm
    dmsChanged = true
    return { ...dm, profile: bot }
  })
  const nextMessagesByChannel = mapDictEntries(s.messagesByChannel, (ch, chId) => {
    if (resolveChannelServerId(s, chId) !== null) return null
    const profiles = mapDictEntries(ch.profiles, (p, uid) => (
      !isProfileBotLike(p) ? (botProfiles.get(uid) ?? null) : null
    ))
    return profiles ? { ...ch, profiles } : null
  })
  if (!dmsChanged && !nextMessagesByChannel) return s
  return {
    ...s,
    ...(dmsChanged ? { dms: nextDms } : {}),
    ...(nextMessagesByChannel ? { messagesByChannel: nextMessagesByChannel } : {}),
  }
}

export const syncUserOnlineAndActivity = (
  s: AlookStateSnapshot,
  userId: string,
  online: boolean,
  clearActiveStatus: boolean,
): AlookStateSnapshot => {
  const nextStatus = online ? "online" : "offline"
  return patchUserSurfaces(s, userId, {
    member: (m) => {
      const clearActivity = clearActiveStatus && isBotActivityActive(m.statusEmoji, m.statusText)
      if (m.status === nextStatus && !clearActivity) return null
      return {
        ...m,
        status: nextStatus,
        ...(clearActivity ? { statusEmoji: null, statusText: null } : {}),
      }
    },
    profile: clearActiveStatus
      ? (p) => (isBotActivityActive(p.statusEmoji, p.statusText)
          ? { ...p, statusEmoji: null, statusText: null }
          : null)
      : undefined,
  })
}

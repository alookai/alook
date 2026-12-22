/* oxlint-disable typescript/no-explicit-any */
import { vi } from "vitest"

export async function mockMessagingKernelFromLegacyQueries(
  q: Record<string, Record<string, (...args: any[]) => any>>,
) {
  const actual = await vi.importActual<typeof import("@alook/shared/messaging-kernel")>(
    "@alook/shared/messaging-kernel",
  )

  const toHead = (ch: Record<string, any>, isPrivate = false) => ({
    id: ch.id,
    serverId: ch.serverId ?? null,
    categoryId: ch.categoryId ?? null,
    parentChannelId: ch.parentChannelId ?? null,
    parentMessageId: ch.parentMessageId ?? null,
    creatorId: ch.creatorId ?? null,
    name: ch.name ?? null,
    type: (ch.type ?? "text") as any,
    topic: ch.topic ?? "",
    position: ch.position ?? 0,
    createdAt: ch.createdAt ?? "2026-01-01T00:00:00.000Z",
    isPrivate,
    archived: Boolean(ch.archived),
    lastSeq: ch.lastSeq ?? 0,
    lastVisibleSeq: ch.lastVisibleSeq ?? 0,
    lastMessageAt: ch.lastMessageAt ?? null,
    messageCount: ch.messageCount ?? 0,
    postingPolicy: ch.postingPolicy ?? "everyone",
    botDefaultPermission: ch.botDefaultPermission ?? "write",
    defaultNotificationLevel: ch.defaultNotificationLevel ?? null,
    parentDefaultNotificationLevel: null,
    serverDefaultLevel: null,
  })

  return {
    ...actual,
    discoverVisibleTopLevelChannelsForUser: (db: unknown, userId: string) =>
      q.communityChannel?.listVisibleTopLevelChannelsForUser
        ? q.communityChannel.listVisibleTopLevelChannelsForUser(db, userId)
        : [],
    discoverVisibleChannelIdsForUser: (db: unknown, userId: string) =>
      q.communityChannel?.listVisibleChannelIdsForUser
        ? q.communityChannel.listVisibleChannelIdsForUser(db, userId)
        : [],
    advanceCursor: async (
      db: unknown,
      accountId: string,
      channelId: string,
      targetSeq: number,
      opts: { actorKind: "human" | "bot"; expectedMessageId?: string },
    ) => {
      if (opts.actorKind === "human" && q.communityReadState?.markReadToMessageWithRevision) {
        const res = await q.communityReadState.markReadToMessageWithRevision(db, {
          userId: accountId,
          channelId,
          message: { id: opts.expectedMessageId ?? "", channelId, createdAt: "", seq: targetSeq },
        })
        return {
          found: true,
          advanced: Boolean(res?.changed || (res?.count ?? 0) > 0),
          changed: Boolean(res?.changed),
          revision: res?.revision ?? 0,
          readSeq: targetSeq,
          readMessageId: opts.expectedMessageId ?? null,
          readAt: null,
          hasUnread: false,
        }
      }
      if (q.communityReadState?.bumpReadCursor) {
        const res = await q.communityReadState.bumpReadCursor(db, accountId, { channelId }, targetSeq)
        return {
          found: Boolean(res),
          advanced: Boolean(res),
          changed: Boolean(res),
          revision: 0,
          readSeq: res?.seq ?? 0,
          readMessageId: res?.id ?? null,
          readAt: res?.createdAt ?? null,
          hasUnread: false,
        }
      }
      return {
        found: true,
        advanced: true,
        changed: true,
        revision: 1,
        readSeq: targetSeq,
        readMessageId: opts.expectedMessageId ?? null,
        readAt: null,
        hasUnread: false,
      }
    },
    resolveAndAuthorize: async (
      db: unknown,
      input:
        | { kind: "channel_id"; channelId: string; accountId: string; includeCommunicationChecks?: boolean }
        | { kind: "ref"; ref: string; accountId: string; includeCommunicationChecks?: boolean },
    ) => {
      if (input.kind === "channel_id") {
        const ctxFn = q.communityChannel?.getMessageSurfaceAccessContext
        const accessFn = q.communityChannel?.resolveChannelAccessContext
        const ctx = ctxFn
          ? await ctxFn(db, input.channelId, input.accountId, {
              includeCommunicationChecks: input.includeCommunicationChecks,
            })
          : undefined
        const accessCtx =
          ctx === null || (ctx && ctx.channel?.id === input.channelId)
            ? undefined
            : accessFn
              ? await accessFn(db, input.channelId, input.accountId)
              : undefined
        const useAccess =
          accessCtx !== undefined
          && (ctx === undefined
            || (accessCtx && accessCtx.channel?.id === input.channelId)
            || accessCtx === null)
        if (useAccess) {
          if (!accessCtx) return { ok: false, status: 403, code: "forbidden", error: "forbidden" }
          if (accessCtx.permission === "none") {
            return { ok: false, status: 404, code: "not_found", error: "not found" }
          }
          if (accessCtx.isPrivate && !accessCtx.isCreator && accessCtx.isChannelMember === false) {
            return { ok: false, status: 403, code: "forbidden", error: "forbidden" }
          }
          const head = toHead(accessCtx.channel, Boolean(accessCtx.isPrivate))
          let dmOtherUserId: string | null = null
          if (head.type === "dm") {
            const peer = q.communityDm?.getDMPeer
              ? await q.communityDm.getDMPeer(db, head.id, input.accountId)
              : null
            dmOtherUserId = peer?.otherUserId ?? "dm_peer"
            const blocked =
              !accessCtx.isCreator
              && peer
              && q.communityFriendship?.isBlocked
                ? Boolean(await q.communityFriendship.isBlocked(db, input.accountId, peer.otherUserId))
                : false
            if (blocked) return { ok: false, status: 403, code: "blocked", error: "blocked" }
          }
          const role = accessCtx.role ?? accessCtx.member?.role ?? null
          const isAdmin = role === "owner" || role === "admin"
          const canManage =
            accessCtx.canManage !== undefined
              ? Boolean(accessCtx.canManage)
              : head.type === "work_thread" || head.type === "group_dm"
                ? Boolean(accessCtx.isCreator || head.creatorId === input.accountId)
                : isAdmin || Boolean(accessCtx.isPrivate && accessCtx.isCreator)
          const canWrite =
            accessCtx.permission !== undefined
              ? accessCtx.permission === "write"
              : q.communityChannel?.canUserWriteChannel
                ? Boolean(await q.communityChannel.canUserWriteChannel(db, accessCtx.channel, input.accountId))
                : Boolean(accessCtx.canWrite ?? true)
          return {
            ok: true,
            resolved: {
              channel: head,
              caps: actual.getChannelCaps(head.type, Boolean(accessCtx.isPrivate)),
              ...(accessCtx.anchor && accessCtx.anchor.id !== accessCtx.channel.id
                ? { parentChannel: toHead(accessCtx.anchor, Boolean(accessCtx.isPrivate)) }
                : {}),
              canRead: true,
              canWrite,
              canManage,
              isBot: false,
              isHiddenBot: false,
              isUnattendedPrivateBot: false,
              dmOtherUserId,
              dmBlocked: false,
              dmAreFriends: true,
              serverRole: role,
            },
          }
        }
        if (ctx !== undefined) {
          if (!ctx) return { ok: false, status: 404, code: "not_found", error: "not found" }
          const ch = ctx.channel
          const type = ch.type ?? "text"
          const isBot = Boolean(ctx.isBot)
          const role = ctx.serverMemberRole ?? "member"
          const isAdmin = role === "owner" || role === "admin"
          if (type === "dm") {
            if (!ctx.hasAnchorAccess || !ctx.dmOtherUserId) {
              return { ok: false, status: 404, code: "not_found", error: "dm not found" }
            }
            if (ctx.dmBlocked) return { ok: false, status: 403, code: "blocked", error: "blocked" }
            const head = toHead(ch, true)
            return {
              ok: true,
              resolved: {
                channel: head,
                caps: actual.getChannelCaps("dm", true),
                canRead: true,
                canWrite: input.includeCommunicationChecks ? Boolean(ctx.dmAreFriends) : true,
                canManage: false,
                isBot,
                isHiddenBot: false,
                isUnattendedPrivateBot: false,
                dmOtherUserId: ctx.dmOtherUserId,
                dmBlocked: false,
                dmAreFriends: Boolean(ctx.dmAreFriends),
                serverRole: null,
              },
            }
          }
          if (type === "work_thread") {
            const isOwner = ch.creatorId === input.accountId
            if (!isOwner && !(ctx.hasAnchorAccess && isBot)) {
              return { ok: false, status: 404, code: "not_found", error: "not found" }
            }
            return {
              ok: true,
              resolved: {
                channel: toHead(ch, true),
                caps: actual.getChannelCaps("work_thread", true),
                canRead: true,
                canWrite: true,
                canManage: isOwner,
                isBot,
                isHiddenBot: false,
                isUnattendedPrivateBot: false,
                dmOtherUserId: null,
                dmBlocked: false,
                dmAreFriends: false,
                serverRole: null,
              },
            }
          }
          const isGdmThread = !ch.serverId && type === "thread" && Boolean(ch.parentChannelId)
          if (type === "group_dm" || isGdmThread) {
            if ((ch.parentChannelId && !ctx.parentExists) || !ctx.hasAnchorAccess) {
              return { ok: false, status: 404, code: "not_found", error: "not found" }
            }
            return {
              ok: true,
              resolved: {
                channel: toHead(ch, true),
                caps: actual.getChannelCaps(type, true),
                ...(ctx.parentChannel ? { parentChannel: toHead(ctx.parentChannel, true) } : {}),
                canRead: true,
                canWrite: true,
                canManage: ch.creatorId === input.accountId,
                isBot,
                isHiddenBot: false,
                isUnattendedPrivateBot: false,
                dmOtherUserId: null,
                dmBlocked: false,
                dmAreFriends: false,
                serverRole: null,
              },
            }
          }
          const isPrivate = Boolean(ctx.anchorCategoryPrivate)
          const anchorCreatorId = ch.parentChannelId ? ctx.parentCreatorId : ch.creatorId
          const isCreator = anchorCreatorId === input.accountId
          if ((ch.parentChannelId && !ctx.parentExists) || ctx.serverMemberId === null) {
            return { ok: false, status: 403, code: "forbidden", error: "forbidden" }
          }
          if (isPrivate && !isCreator && !ctx.hasAnchorAccess) {
            return { ok: false, status: 403, code: "forbidden", error: "forbidden" }
          }
          const postingPolicy = (ch.parentChannelId && ctx.parentExists ? ctx.parentPostingPolicy : ch.postingPolicy) ?? "everyone"
          const botDef = (ch.parentChannelId && ctx.parentExists ? ctx.parentBotDefaultPermission : ch.botDefaultPermission) ?? "write"
          const ovr = ctx.permissionOverride
          if (ovr === "perm_none" || (isBot && !isAdmin && botDef === "none" && ovr !== "perm_read" && ovr !== "poster")) {
            return { ok: false, status: 404, code: "not_found", error: "not found" }
          }
          const canWrite =
            ovr === "poster" || isAdmin
              ? true
              : ovr === "perm_read"
                ? false
                : postingPolicy === "admins_only"
                  ? Boolean(ctx.isAllowedPoster)
                  : isBot
                    ? botDef === "write"
                    : true
          return {
            ok: true,
            resolved: {
              channel: toHead(ch, isPrivate),
              caps: actual.getChannelCaps(type, isPrivate),
              ...(ctx.parentChannel ? { parentChannel: toHead(ctx.parentChannel, isPrivate) } : {}),
              canRead: true,
              canWrite,
              canManage: !isBot && (isAdmin || (isPrivate && isCreator)),
              isBot,
              isHiddenBot: false,
              isUnattendedPrivateBot: false,
              dmOtherUserId: null,
              dmBlocked: false,
              dmAreFriends: false,
              serverRole: role,
            },
          }
        }
        const memberFn = q.communityChannel?.getChannelForMember
        const ch = memberFn ? await memberFn(db, input.channelId, input.accountId) : undefined
        if (ch) {
          const head = toHead(ch, Boolean(ch.isPrivate))
          if (head.type === "dm") {
            const peer = q.communityDm?.getDMPeer ? await q.communityDm.getDMPeer(db, ch.id, input.accountId) : null
            const blocked = peer && q.communityFriendship?.isBlocked
              ? Boolean(await q.communityFriendship.isBlocked(db, input.accountId, peer.otherUserId))
              : false
            if (blocked) return { ok: false, status: 403, code: "blocked", error: "blocked" }
          }
          const canWrite = q.communityChannel?.canUserWriteChannel
            ? Boolean(await q.communityChannel.canUserWriteChannel(db, ch, input.accountId))
            : true
          return {
            ok: true,
            resolved: {
              channel: head,
              caps: actual.getChannelCaps(head.type, Boolean(ch.isPrivate)),
              canRead: true,
              canWrite,
              canManage: false,
              isBot: false,
              isHiddenBot: false,
              isUnattendedPrivateBot: false,
              dmOtherUserId: null,
              dmBlocked: false,
              dmAreFriends: false,
              serverRole: "member",
            },
          }
        }
      } else {
        const ref = input.ref
        if (ref.startsWith("/.work/")) {
          const wtId = ref.slice("/.work/".length)
          const wt = q.communityWorkThread?.getWorkThreadByChannelId
            ? await q.communityWorkThread.getWorkThreadByChannelId(db, wtId)
            : null
          if (wt && (wt.ownerUserId === input.accountId || (await q.communityChannel?.isChannelMember?.(db, wtId, input.accountId, "access")))) {
            const head = toHead({ id: wtId, type: "work_thread", creatorId: wt.ownerUserId }, true)
            return {
              ok: true,
              resolved: {
                channel: head,
                caps: actual.getChannelCaps("work_thread", true),
                canRead: true,
                canWrite: true,
                canManage: wt.ownerUserId === input.accountId,
                isBot: false,
                isHiddenBot: false,
                isUnattendedPrivateBot: false,
                dmOtherUserId: null,
                dmBlocked: false,
                dmAreFriends: false,
                canonicalRef: ref as any,
              },
            }
          }
          return { ok: false, status: 404, code: "not_found", error: "work thread not found" }
        }
        const m = /^\/([^/#]+)#(\d{4})\/([^/#]+)$/.exec(ref)
        if (m && q.communityServer?.resolveServerByNameForMember && q.communityChannel?.resolveChannelByNameForMember) {
          const srv = await q.communityServer.resolveServerByNameForMember(db, input.accountId, m[1], m[2])
          if (!srv) return { ok: false, status: 404, code: "not_found", error: "server not found" }
          const chs = await q.communityChannel.resolveChannelByNameForMember(db, srv.id, input.accountId, m[3])
          const ch = Array.isArray(chs) ? chs[0] : chs
          if (!ch) return { ok: false, status: 404, code: "not_found", error: "channel not found" }
          const head = toHead({ ...ch, serverId: ch.serverId ?? srv.id }, Boolean(ch.isPrivate))
          return {
            ok: true,
            resolved: {
              channel: head,
              caps: actual.getChannelCaps(head.type, Boolean(ch.isPrivate)),
              canRead: true,
              canWrite: true,
              canManage: false,
              isBot: false,
              isHiddenBot: false,
              isUnattendedPrivateBot: false,
              dmOtherUserId: null,
              dmBlocked: false,
              dmAreFriends: false,
              serverRole: "member",
              canonicalRef: `/${srv.name}#${srv.discriminator}/${ch.name}` as any,
            },
          }
        }
      }
      return { ok: false, status: 404, code: "not_found", error: "not found" }
    },
  }
}

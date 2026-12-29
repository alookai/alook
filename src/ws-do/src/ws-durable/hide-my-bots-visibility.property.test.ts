import * as fc from "fast-check"
import { describe, expect, it, vi } from "vitest"
import {
  communityBotAvatarUrl,
  communityUserAvatarUrl,
  HUMAN_STATUS_PRESETS,
  isHiddenServerBotRow,
  pickMaskedBotStatus,
  projectActorFields,
  projectCliMember,
  projectCommunityResourceProfile,
  projectPendingFriendCard,
  projectServerActorBadge,
  projectSplitBotProfileEvents,
  scopeForChannel,
} from "@alook/shared"
import { broadcastBotStatusUpdates, filterPresenceSnapshotBots } from "./ws-actor-egress"
import type { WsDurableContext } from "./internal"

const SEED = 20261224
const PRESET_SET = new Set(HUMAN_STATUS_PRESETS.map((p) => `${p.emoji}\0${p.text}`))

const idArb = fc.stringMatching(/^[a-z][a-z0-9_]{2,12}$/)
const nonEmptyTextArb = fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0)

describe("Hide My Bots cross-surface visibility property invariants", () => {
  it("never leaks any bot-only identity, owner, bio, or real status to non-owners across every projection surface when hidden", async () => {
    await fc.assert(
      fc.property(
        fc.record({
          botId: idArb.map((s) => `bot_${s}`),
          ownerId: idArb.map((s) => `owner_${s}`),
          viewerId: idArb.map((s) => `viewer_${s}`),
          serverId: idArb.map((s) => `srv_${s}`),
          channelId: idArb.map((s) => `ch_${s}`),
          hideMyBots: fc.constantFrom(true, false, null, undefined),
          channelType: fc.constantFrom("text", "forum", "dm", "group_dm"),
          botName: fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{1,14}$/),
          disc: fc.integer({ min: 0, max: 9999 }).map((n) => String(n).padStart(4, "0")),
          secretBio: nonEmptyTextArb.map((s) => `SECRET_BOT_BIO_${s}`),
          secretEmoji: fc.constant("🤖"),
          secretStatus: nonEmptyTextArb.map((s) => `SECRET_BOT_STATUS_${s}`),
          avatarVersion: fc.integer({ min: 0, max: 50 }),
          useBotAvatarUrl: fc.boolean(),
        }),
        (tc) => {
          const isHidden = isHiddenServerBotRow({ isBot: true, ownerHideMyBots: tc.hideMyBots })
          // Fail-closed: only explicit `false` reveals the bot in a server
          expect(isHidden).toBe(tc.hideMyBots !== false)

          const image = tc.useBotAvatarUrl
            ? communityBotAvatarUrl(tc.botId, tc.avatarVersion)
            : communityUserAvatarUrl(tc.botId, tc.avatarVersion)

          // Verify channel scope classification never misroutes DMs/groups/servers
          const scope = scopeForChannel(tc.viewerId, {
            serverId: tc.channelType === "text" || tc.channelType === "forum" ? tc.serverId : null,
            type: tc.channelType,
          })
          if (tc.channelType === "text" || tc.channelType === "forum") {
            expect(scope).toEqual({ kind: "server", serverId: tc.serverId, viewerId: tc.viewerId })
          } else {
            expect(scope.kind).toBe(tc.channelType)
          }

          const expectedMasked = pickMaskedBotStatus(tc.botId)
          expect(PRESET_SET.has(`${expectedMasked.statusEmoji}\0${expectedMasked.statusText}`)).toBe(true)

          // Non-owner projection when hidden must leak ZERO bot-only fields
          if (isHidden) {
            const actor = projectActorFields({
              id: tc.botId,
              isBot: true,
              revealBot: false,
              image,
              avatarVersion: tc.avatarVersion,
              aboutMe: tc.secretBio,
              statusEmoji: tc.secretEmoji,
              statusText: tc.secretStatus,
              ownerUserId: tc.ownerId,
              viewerId: tc.viewerId,
              includeOwnerForAll: true,
            })
            expect(actor.kind).toBe("human")
            expect(actor.isBot).toBe(false)
            expect(actor.isMaskedBot).toBe(true)
            expect(actor.aboutMe).toBe("")
            expect(actor.ownerUserId).toBeUndefined()
            expect(actor.ownedByViewer).toBeUndefined()
            expect(actor.statusText).not.toContain("SECRET_BOT_STATUS_")
            expect(actor.statusEmoji).toBe(expectedMasked.statusEmoji)
            expect(actor.statusText).toBe(expectedMasked.statusText)
            expect(actor.avatar).not.toContain("/bots/")
            expect(actor.avatar).toBe(communityUserAvatarUrl(tc.botId, tc.avatarVersion))

            const profile = projectCommunityResourceProfile({
              id: tc.botId,
              name: tc.botName,
              discriminator: tc.disc,
              isBot: true,
              revealBot: false,
              image,
              avatarVersion: tc.avatarVersion,
              aboutMe: tc.secretBio,
              statusEmoji: tc.secretEmoji,
              statusText: tc.secretStatus,
              ownerUserId: tc.ownerId,
              viewerId: tc.viewerId,
              includeProfileFields: true,
            })
            expect(profile.kind).toBe("human")
            expect(profile.aboutMe).toBe("")
            expect(profile.ownerUserId).toBeUndefined()
            expect(profile.ownedByViewer).toBeUndefined()
            expect(profile.statusEmoji).toBe(expectedMasked.statusEmoji)
            expect(profile.statusText).toBe(expectedMasked.statusText)

            const humanFull = projectCommunityResourceProfile({
              id: tc.viewerId,
              name: tc.botName,
              discriminator: tc.disc,
              isBot: false,
              image: null,
              avatarVersion: 0,
              includeProfileFields: true,
            })
            expect(Object.keys(profile).sort()).toEqual(Object.keys(humanFull).sort())

            const compactHidden = projectCommunityResourceProfile({
              id: tc.botId,
              name: tc.botName,
              discriminator: tc.disc,
              isBot: true,
              revealBot: false,
              image,
              avatarVersion: tc.avatarVersion,
              aboutMe: tc.secretBio,
              statusEmoji: tc.secretEmoji,
              statusText: tc.secretStatus,
              includeStatus: true,
            })
            const compactHuman = projectCommunityResourceProfile({
              id: tc.viewerId,
              name: tc.botName,
              discriminator: tc.disc,
              isBot: false,
              image: null,
              avatarVersion: 0,
              includeStatus: true,
            })
            expect(Object.keys(compactHidden).sort()).toEqual(Object.keys(compactHuman).sort())
            expect("aboutMe" in compactHidden).toBe(false)
            expect("bannerColor" in compactHidden).toBe(false)

            const cliMember = projectCliMember(
              {
                id: tc.botId,
                name: tc.botName,
                discriminator: tc.disc,
                isBot: true,
                statusEmoji: tc.secretEmoji,
                statusText: tc.secretStatus,
              },
              true,
              false,
            )
            expect("isBot" in cliMember).toBe(false)
            expect(cliMember.status.text).not.toContain("SECRET_BOT_STATUS_")
            expect(cliMember.status).toEqual({
              emoji: expectedMasked.statusEmoji,
              text: expectedMasked.statusText,
            })

            const friendCard = projectPendingFriendCard(
              {
                peerUserId: tc.botId,
                name: tc.botName,
                discriminator: tc.disc,
                aboutMe: tc.secretBio,
                statusEmoji: tc.secretEmoji,
                statusText: tc.secretStatus,
              },
              true,
              true,
            )
            expect("isBot" in friendCard).toBe(false)
            expect(friendCard.bio).toBeNull()
            expect(friendCard.statusText).not.toContain("SECRET_BOT_STATUS_")
            expect(friendCard.statusEmoji).toBe(expectedMasked.statusEmoji)
            expect(friendCard.statusText).toBe(expectedMasked.statusText)

            const nonOwnerBadge = projectServerActorBadge(
              {
                id: tc.botId,
                image,
                avatarVersion: tc.avatarVersion,
                isBot: true,
                ownerUserId: tc.ownerId,
                ownerHideMyBots: tc.hideMyBots,
              },
              { revealToOwnerViewerId: tc.viewerId },
            )
            expect(nonOwnerBadge.kind).toBe("human")
            expect(nonOwnerBadge.isBot).toBe(false)
            expect(nonOwnerBadge.avatar).not.toContain("/bots/")
            expect(nonOwnerBadge.avatar).toBe(communityUserAvatarUrl(tc.botId, tc.avatarVersion))

            const ownerBadge = projectServerActorBadge(
              {
                id: tc.botId,
                image,
                avatarVersion: tc.avatarVersion,
                isBot: true,
                ownerUserId: tc.ownerId,
                ownerHideMyBots: tc.hideMyBots,
              },
              { revealToOwnerViewerId: tc.ownerId },
            )
            expect(ownerBadge.kind).toBe("bot")
            expect(ownerBadge.isBot).toBe(true)
            expect(ownerBadge.avatar).not.toContain("/bots/")
            expect(ownerBadge.avatar).toBe(communityUserAvatarUrl(tc.botId, tc.avatarVersion))
          }

          // Split WS profile/status events must keep hidden stream completely scrubbed
          const split = projectSplitBotProfileEvents({
            id: tc.botId,
            name: tc.botName,
            discriminator: tc.disc,
            aboutMe: tc.secretBio,
            bannerColor: "#112233",
            ownerUserId: tc.ownerId,
            status: { statusEmoji: tc.secretEmoji, statusText: tc.secretStatus },
          })
          expect(split.hiddenProfile.kind).toBe("human")
          expect(split.hiddenProfile.aboutMe).toBe("")
          expect(split.hiddenProfile.ownerUserId).toBeNull()
          expect(split.hiddenStatus?.statusText).not.toContain("SECRET_BOT_STATUS_")
          expect(split.hiddenStatus?.statusEmoji).toBe(expectedMasked.statusEmoji)
          expect(split.hiddenStatus?.statusText).toBe(expectedMasked.statusText)
          expect(split.visibleProfile.kind).toBe("bot")
          expect(split.visibleProfile.ownerUserId).toBe(tc.ownerId)
        },
      ),
      { seed: SEED, numRuns: 100 },
    )
  })

  it("enforces filterPresenceSnapshotBots allowlist and viewer self-exclusion for arbitrary bot populations", async () => {
    await fc.assert(
      fc.property(
        idArb.map((s) => `v_${s}`),
        fc.uniqueArray(idArb.map((s) => `b_${s}`), { minLength: 1, maxLength: 20 }),
        fc.func(fc.boolean()),
        fc.boolean(),
        (viewerId, botIds, isRevealedFn, includeViewerInCandidates) => {
          const revealed = new Set(botIds.filter((id) => isRevealedFn(id)))
          const candidates = includeViewerInCandidates ? [...botIds, viewerId] : botIds
          const botStatuses = candidates.map((userId) => ({
            userId,
            statusEmoji: "🤖",
            statusText: `status_${userId}`,
          }))

          const directFiltered = filterPresenceSnapshotBots({
            viewerId,
            candidateBotIds: candidates,
            botStatuses,
            mode: { kind: "direct_allowlist", revealedBotIds: revealed },
          })

          // Zero hidden bot leaks and zero viewer self-echo
          expect(directFiltered.scopeUserIds).not.toContain(viewerId)
          for (const id of directFiltered.scopeUserIds) {
            expect(revealed.has(id)).toBe(true)
          }
          expect(directFiltered.scopeUserIds).toEqual(botIds.filter((id) => revealed.has(id)))
          expect(directFiltered.botStatuses.map((s) => s.userId)).toEqual(directFiltered.scopeUserIds)

          // Pre-filtered server mode still excludes viewerId
          const serverFiltered = filterPresenceSnapshotBots({
            viewerId,
            candidateBotIds: candidates,
            botStatuses,
            mode: { kind: "pre_filtered_server" },
          })
          expect(serverFiltered.scopeUserIds).not.toContain(viewerId)
          expect(serverFiltered.botStatuses.some((s) => s.userId === viewerId)).toBe(false)
        },
      ),
      { seed: SEED, numRuns: 100 },
    )
  })

  it("broadcastBotStatusUpdates only posts to visible servers and never self-sends to a bot", async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(idArb.map((s) => `bot_${s}`), { minLength: 1, maxLength: 6 }),
        fc.uniqueArray(idArb.map((s) => `srv_${s}`), { minLength: 1, maxLength: 6 }),
        fc.uniqueArray(idArb.map((s) => `usr_${s}`), { minLength: 1, maxLength: 6 }),
        fc.func(fc.boolean()),
        fc.func(fc.boolean()),
        async (botIds, serverIds, userIds, serverVisibleFn, isFriendFn) => {
          const visibleServersByBot = new Map<string, string[]>()
          const friendsByBot = new Map<string, string[]>()
          for (const botId of botIds) {
            visibleServersByBot.set(
              botId,
              serverIds.filter((s) => serverVisibleFn(`${botId}:${s}`)),
            )
            friendsByBot.set(
              botId,
              userIds.filter((u) => isFriendFn(`${botId}:${u}`)),
            )
          }

          const postedServerEvents = new Map<string, string[]>()
          const postedUserEvents = new Map<string, string[]>()

          // Mock D1 rows for listVisibleServerIdsForBots & getFriendUserIdsForUsers
          const visibleRows: Array<{ bot_id: string; server_id: string }> = []
          for (const [botId, servers] of visibleServersByBot) {
            for (const serverId of servers) visibleRows.push({ bot_id: botId, server_id: serverId })
          }
          const friendRows: Array<{ requester_id: string; addressee_id: string }> = []
          for (const [botId, friends] of friendsByBot) {
            for (const friendId of friends) {
              friendRows.push({ requester_id: botId, addressee_id: friendId })
            }
          }

          const mockD1 = {
            prepare(sqlText: string) {
              return {
                bind() {
                  return this
                },
                async raw() {
                  if (sqlText.includes("community_server_member")) {
                    return visibleRows.map((r) => [r.bot_id, r.server_id])
                  }
                  if (sqlText.includes("community_friendship")) {
                    return friendRows.map((r) => [r.requester_id, r.addressee_id])
                  }
                  return []
                },
                async all() {
                  if (sqlText.includes("community_server_member")) {
                    return { results: visibleRows, success: true, meta: {} }
                  }
                  if (sqlText.includes("community_friendship")) {
                    return { results: friendRows, success: true, meta: {} }
                  }
                  return { results: [], success: true, meta: {} }
                },
              }
            },
          }

          const wsDo = {
            idFromName: (name: string) => name as unknown as DurableObjectId,
            get: (id: DurableObjectId) => ({
              fetch: vi.fn(async (req: Request) => {
                const name = String(id)
                const body = (await req.json()) as {
                  event?: { userId: string }
                  events?: Array<{ userId: string }>
                  userId?: string
                }
                const deliveredBotIds = body.events
                  ? body.events.map((e) => e.userId)
                  : body.event
                    ? [body.event.userId]
                    : body.userId
                      ? [body.userId]
                      : []
                if (name.startsWith("room:server:")) {
                  const sid = name.slice("room:server:".length)
                  postedServerEvents.set(sid, [...(postedServerEvents.get(sid) ?? []), ...deliveredBotIds])
                } else if (name.startsWith("user:")) {
                  const uid = name.slice("user:".length)
                  postedUserEvents.set(uid, [...(postedUserEvents.get(uid) ?? []), ...deliveredBotIds])
                }
                return new Response(JSON.stringify({ ok: true }), { status: 200 })
              }),
            }),
          }

          const context = {
            env: { DB: mockD1, WS_DO: wsDo },
            log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
            subrequestBatchSize: 6,
          } as unknown as WsDurableContext

          const ownerByBot = new Map(botIds.map((b, i) => [b, userIds[i % userIds.length]!]))
          const ok = await broadcastBotStatusUpdates(
            context,
            botIds.map((botUserId) => ({
              botUserId,
              status: { statusEmoji: "⚡", statusText: `running_${botUserId}` },
              ownerUserId: ownerByBot.get(botUserId),
            })),
          )
          expect(ok).toBe(true)

          // Every server room broadcast must strictly match visibleServersByBot
          for (const [sid, receivedBots] of postedServerEvents) {
            for (const botId of receivedBots) {
              expect(visibleServersByBot.get(botId)).toContain(sid)
            }
          }
          // Every direct user delivery must strictly be a friend or owner, never the bot itself
          for (const [uid, receivedBots] of postedUserEvents) {
            for (const botId of receivedBots) {
              expect(uid).not.toBe(botId)
              const allowed = new Set([...(friendsByBot.get(botId) ?? []), ownerByBot.get(botId)!])
              expect(allowed.has(uid)).toBe(true)
            }
          }
          // Every visible (bot, server) pair received its status update
          for (const [botId, servers] of visibleServersByBot) {
            for (const sid of servers) {
              expect(postedServerEvents.get(sid) ?? []).toContain(botId)
            }
          }
          // Every owner received their bot's status update
          for (const [botId, ownerId] of ownerByBot) {
            expect(postedUserEvents.get(ownerId) ?? []).toContain(botId)
          }
        },
      ),
      { seed: SEED, numRuns: 30 },
    )
  })
})

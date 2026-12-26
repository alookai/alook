import { describe, expect, it, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import { createAlookClient } from "./client"

const okHeaders = { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) }
const ORIGIN = "https://alook.test"

function createRecordedClient() {
  const calls: Array<{ sig: string; headers: Headers }> = []
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const m = (init?.method ?? "GET").toUpperCase()
    calls.push({
      sig: `${m} ${String(input).replace(`${ORIGIN}/api/community`, "")}`,
      headers: new Headers(init?.headers),
    })
    return Response.json({ ok: true }, { headers: okHeaders })
  })
  return {
    client: createAlookClient({
      baseUrl: ORIGIN,
      token: "aac_test",
      fetch: fetchMock as never,
      hooks: { getCommunityReadDecoder: () => (_p, _m, _r, v) => v },
    }),
    calls,
  }
}

async function expectRoutes(pairs: Array<[Promise<unknown>, string]>, calls: Array<{ sig: string }>) {
  await Promise.all(pairs.map(([p]) => p))
  expect(calls.map((c) => c.sig)).toEqual(pairs.map(([, sig]) => sig))
}

describe("@alook/sdk community domains", () => {
  it("routes client.servers CRUD, categories, channels, and discovery endpoints", async () => {
    const { client: { servers }, calls } = createRecordedClient()
    const fd = new FormData()
    await expectRoutes([
      [servers.list(), "GET /servers"],
      [servers.create({ name: "S" }), "POST /servers"],
      [servers.update("s1", { name: "S2" }), "PATCH /servers/s1"],
      [servers.delete("s1"), "DELETE /servers/s1"],
      [servers.leave("s1"), "POST /servers/s1/leave"],
      [servers.transferOwnership("s1", "u2"), "POST /servers/s1/transfer-ownership"],
      [servers.uploadIcon("s1", fd), "POST /servers/s1/icon"],
      [servers.listCategories("s1"), "GET /servers/s1/categories"],
      [servers.createCategory("s1", { name: "C" }), "POST /servers/s1/categories"],
      [servers.updateCategory("s1", "cat1", { name: "C2" }), "PATCH /servers/s1/categories/cat1"],
      [servers.deleteCategory("s1", "cat1"), "DELETE /servers/s1/categories/cat1"],
      [servers.reorderCategories("s1", ["cat1"]), "PATCH /servers/s1/categories/reorder"],
      [servers.listChannels("s1"), "GET /servers/s1/channels"],
      [servers.listChannels("s1", { type: "thread" }), "GET /servers/s1/channels?type=thread"],
      [servers.listAdminChannels("s1"), "GET /servers/s1/channels/admin"],
      [servers.listAllChannels(), "GET /servers/channels"],
      [servers.reorderChannels("s1", { channelIds: ["c1"] }), "PATCH /servers/s1/channels/reorder"],
      [servers.resolveLeave("s#1"), "POST /servers/resolve/leave?server=s%231"],
      [servers.listFollowingBots("s1"), "GET /servers/s1/following-bots"],
      [servers.getForumCounts("s1"), "GET /servers/s1/forum-counts"],
    ], calls)
  })

  it("routes client.servers members, bans, invites, presence, preferences, and setup", async () => {
    const { client: { servers }, calls } = createRecordedClient()
    await expectRoutes([
      [servers.listMembers("s1"), "GET /servers/s1/members"],
      [servers.listMembers("s1", { limit: 20 }), "GET /servers/s1/members?limit=20"],
      [servers.listMembers("s1", { q: "al" }), "GET /servers/s1/members/search?q=al"],
      [servers.addMember("s1", "u1"), "POST /servers/s1/members"],
      [servers.updateMemberRole("s1", "m1", "admin"), "PATCH /servers/s1/members/m1"],
      [servers.removeMember("s1", "m1"), "DELETE /servers/s1/members/m1"],
      [servers.listBans("s1"), "GET /servers/s1/bans"],
      [servers.banMember("s1", { userId: "u1" }), "POST /servers/s1/bans"],
      [servers.unbanMember("s1", "u1"), "DELETE /servers/s1/bans/u1"],
      [servers.listInvites("s1"), "GET /servers/s1/invites"],
      [servers.createInvite("s1"), "POST /servers/s1/invites"],
      [servers.createInvite("s1", { maxUses: 5 }), "POST /servers/s1/invites"],
      [servers.getPresence("s1"), "GET /servers/s1/presence"],
      [servers.getMyPreferences("s1"), "GET /servers/s1/my-preferences"],
      [servers.updateMyPreferences("s1", { hideMyBots: true }), "PATCH /servers/s1/my-preferences"],
      [servers.decideSetupRequest("r1", "approve"), "PATCH /servers/setup-requests/r1"],
    ], calls)
  })

  it("routes all client.channels endpoints", async () => {
    const { client: { channels }, calls } = createRecordedClient()
    const fd = new FormData()
    await expectRoutes([
      [channels.get("c1"), "GET /channels/c1"],
      [channels.create({ type: "text" }), "POST /channels"],
      [channels.update("c1", { name: "N" }), "PATCH /channels/c1"],
      [channels.delete("c1"), "DELETE /channels/c1"],
      [channels.listMembers("c1"), "GET /channels/c1/members"],
      [channels.listMembers("c1", { relation: "access" }), "GET /channels/c1/members?relation=access"],
      [channels.addMembers("c1", ["u1"]), "POST /channels/c1/members"],
      [channels.setMembership("c1", "members", "add", "u1"), "POST /channels/c1/members"],
      [channels.setMembership("c1", "participants", "remove", "u1"), "DELETE /channels/c1/participants/u1"],
      [channels.leaveResolved("/s#1/c"), "DELETE /channels/resolve/members/self?ref=%2Fs%231%2Fc"],
      [channels.getPermissions("c1"), "GET /channels/c1/permissions"],
      [channels.setPermission("c1", "u1", "post"), "PUT /channels/c1/permissions/u1"],
      [channels.setPermission("c1", "u1", null), "DELETE /channels/c1/permissions/u1"],
      [channels.getPresence("c1"), "GET /channels/c1/presence"],
      [channels.listThreads("c1"), "GET /channels/c1/threads"],
      [channels.listThreads("c1", { archived: false }), "GET /channels/c1/threads?archived=false"],
      [channels.listMessageTags("c1"), "GET /channels/c1/messages/tags"],
      [channels.listPins("c1"), "GET /channels/c1/pins"],
      [channels.setPin("c1", "m1", true), "POST /channels/c1/pins"],
      [channels.setPin("c1", "m1", false), "DELETE /channels/c1/pins/m1"],
      [channels.advanceRead("c1", "m1"), "PUT /channels/c1/read"],
      [channels.uploadAttachment("c1", fd), "POST /channels/c1/attachments"],
      [channels.getAttachmentPreviewToken("c1", "a1"), "POST /channels/c1/attachments/a1/preview-token"],
      [channels.getAttachmentPreviewToken("c1", "a1", "2"), "POST /channels/c1/attachments/a1/preview-token?v=2"],
      [channels.resolveRef("/s#1/c"), "GET /channel-ref?ref=%2Fs%231%2Fc"],
    ], calls)
  })

  it("routes all client.messages and client.friends endpoints", async () => {
    const { client: { messages, friends }, calls } = createRecordedClient()
    await expectRoutes([
      [messages.list("c1"), "GET /channels/c1/messages"],
      [messages.list("c1", { limit: 1 }), "GET /channels/c1/messages?limit=1"],
      [messages.get("m1"), "GET /messages/m1"],
      [messages.getBySeq("c1", 7), "GET /channels/c1/messages/seq/7"],
      [messages.send("c1", { content: "hi" }), "POST /channels/c1/messages"],
      [messages.delete("m1"), "DELETE /messages/m1"],
      [messages.setTags("m1", ["t"]), "PUT /messages/m1/tags"],
      [messages.forward({ targetChannelId: "c2" }), "POST /messages/forward"],
      [messages.getReactions("m1"), "GET /messages/m1/reactions"],
      [messages.setReaction("m1", "👍", true), "PUT /messages/m1/reactions/%F0%9F%91%8D"],
      [messages.setReaction("m1", "👍", false), "DELETE /messages/m1/reactions/%F0%9F%91%8D"],
      [messages.getMarks("m1"), "GET /messages/m1/marks"],
      [messages.setMark("m1", true, "c1"), "PUT /messages/m1/marks"],
      [messages.setMark("m1", false), "DELETE /messages/m1/marks"],
      [friends.list("accepted"), "GET /friends/accepted"],
      [friends.list("accepted", { excludeServerId: "s1" }), "GET /friends/accepted?excludeServerId=s1"],
      [friends.getPresence(), "GET /friends/presence"],
      [friends.sendRequest({ username: "a" }), "POST /friends/request"],
      [friends.accept("f1"), "POST /friends/f1/accept"],
      [friends.reject("f1"), "POST /friends/f1/reject"],
      [friends.remove("f1"), "DELETE /friends/f1"],
      [friends.ownerDecision("f1", "approve"), "POST /friends/f1/owner-decision"],
      [friends.blockUser("u1"), "POST /users/u1/block"],
      [friends.unblockUser("u1"), "POST /users/u1/unblock"],
      [friends.searchUsers("al"), "GET /users/search?q=al"],
      [friends.getUserProfile("u1"), "GET /users/u1/profile"],
      [friends.getUserProfile("u1", "s1"), "GET /users/u1/profile?serverId=s1"],
    ], calls)
  })

  it("routes all client.pages and client.invites endpoints", async () => {
    const { client: { pages, invites }, calls } = createRecordedClient()
    const blob = new Blob(["x"], { type: "image/png" })
    await expectRoutes([
      [pages.getViewerToken("p1"), "POST /pages/p1/viewer-token"],
      [pages.getViewerToken("p1", " m1 "), "POST /pages/p1/viewer-token"],
      [pages.getShare("p1"), "GET /pages/p1/share"],
      [pages.updateShare("p1", true), "PATCH /pages/p1/share"],
      [pages.getDoc("p1"), "GET /pages/p1/doc"],
      [pages.getDoc("p1", "m1"), "GET /pages/p1/doc?sourceMessageId=m1"],
      [pages.saveDocRaw("p1", { markdown: "x" }), "PUT /pages/p1/doc"],
      [pages.saveDocRaw("p1", { markdown: "x" }, "m1"), "PUT /pages/p1/doc?sourceMessageId=m1"],
      [pages.uploadAssetRaw("p1", blob), "POST /pages/p1/assets"],
      [pages.uploadAssetRaw("p1", new Blob(["y"]), "m1"), "POST /pages/p1/assets?sourceMessageId=m1"],
      [pages.getState("p1"), "GET /pages/p1/state"],
      [pages.getState("p1", "m1"), "GET /pages/p1/state?sourceMessageId=m1"],
      [pages.updateState("p1", { baseVersion: 1 }), "PUT /pages/p1/state"],
      [pages.updateState("p1", { baseVersion: 1 }, "m1"), "PUT /pages/p1/state?sourceMessageId=m1"],
      [pages.send("p1", "hi"), "POST /pages/p1/send"],
      [pages.send("p1", "hi", "m1"), "POST /pages/p1/send?sourceMessageId=m1"],
      [invites.getInfo("c1"), "GET /invites/c1/info"],
      [invites.join("c1"), "POST /invites/c1/join"],
      [invites.joinRaw("c1"), "POST /invites/c1/join"],
      [invites.revoke("c1"), "DELETE /invites/c1"],
    ], calls)
    expect(calls.find((c) => c.sig === "POST /pages/p1/assets")?.headers.get("Content-Type")).toBe("image/png")
    expect(calls.find((c) => c.sig === "POST /pages/p1/assets?sourceMessageId=m1")?.headers.get("Content-Type"))
      .toBe("application/octet-stream")
  })

  it("routes all client.workspace endpoints", async () => {
    const { client: { workspace }, calls } = createRecordedClient()
    await expectRoutes([
      [workspace.getBilling(), "GET /billing"],
      [workspace.postBillingAction("checkout", { priceId: "p" }), "POST /billing/checkout"],
      [workspace.cancelBillingChange(), "POST /billing/cancel-change"],
      [workspace.listMemes(), "GET /memes"],
      [workspace.createMeme({ sourceAttachmentId: "a1" }), "POST /memes"],
      [workspace.deleteMeme("m1"), "DELETE /memes/m1"],
      [workspace.listAccessCodes(), "GET /automation/access-codes"],
      [workspace.createAccessCode({ name: "c" }), "POST /automation/access-codes"],
      [workspace.updateAccessCode("id1", { name: "c2" }), "PATCH /automation/access-codes/id1"],
      [workspace.deleteAccessCode("id1"), "DELETE /automation/access-codes/id1"],
      [workspace.registerPushDeviceRaw({ installationId: "i1" }), "POST /notifications/devices"],
      [workspace.unregisterPushDeviceRaw("i1"), "DELETE /notifications/devices/i1"],
      [
        workspace.unregisterPushDeviceRaw("i1", { providerToken: "t" }),
        "DELETE /notifications/devices/i1",
      ],
      [workspace.postFunnelEventsRaw(), "POST /analytics/funnel-events"],
      [
        workspace.postFunnelEventsRaw("invited_human_joined"),
        "POST /analytics/funnel-events?event=invited_human_joined",
      ],
      [workspace.postAttributionRaw({ entrySource: "web" }), "POST /analytics/attribution"],
      [workspace.postFirstHumanMessageRaw("dm"), "POST /analytics/first-human-message"],
    ], calls)
  })
})

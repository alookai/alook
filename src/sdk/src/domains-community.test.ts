import { afterEach, describe, expect, it, vi } from "vitest"
import { createAlookClient } from "./client"
import { createRecordedClient, expectRoutes } from "./domain-test-helpers"
import { AlookApiError } from "./errors"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("@alook/sdk community domains", () => {
  it("routes all client.servers endpoints and verifies conditional bodies", async () => {
    const { client: { servers }, calls } = createRecordedClient("aac_test", true)
    await expectRoutes([
      [servers.list(), "GET /servers"],
      [servers.create({ name: "S" }), "POST /servers"],
      [servers.update("s/1", { name: "S2" }), "PATCH /servers/s%2F1"],
      [servers.delete("s1"), "DELETE /servers/s1"],
      [servers.leave("s1"), "POST /servers/s1/leave"],
      [servers.transferOwnership("s1", "u2"), "POST /servers/s1/transfer-ownership"],
      [servers.uploadIcon("s1", new FormData()), "POST /servers/s1/icon"],
      [servers.listCategories("s1"), "GET /servers/s1/categories"],
      [servers.createCategory("s1", { name: "Cat" }), "POST /servers/s1/categories"],
      [servers.updateCategory("s1", "cat1", { name: "Cat2" }), "PATCH /servers/s1/categories/cat1"],
      [servers.deleteCategory("s1", "cat1"), "DELETE /servers/s1/categories/cat1"],
      [servers.reorderCategories("s1", ["cat1"]), "PATCH /servers/s1/categories/reorder"],
      [servers.listChannels("s1"), "GET /servers/s1/channels"],
      [servers.listChannels("s1", { include: "all" }), "GET /servers/s1/channels?include=all"],
      [servers.listAdminChannels("s1"), "GET /servers/s1/channels/admin"],
      [servers.listAllChannels(), "GET /servers/channels"],
      [servers.reorderChannels("s1", { channelIds: ["c1"] }), "PATCH /servers/s1/channels/reorder"],
      [servers.leaveByRef("/Alook#1"), "POST /servers/resolve/leave?server=%2FAlook%231"],
      [servers.listFollowingBots("s1"), "GET /servers/s1/following-bots"],
      [servers.getForumCounts("s1"), "GET /servers/s1/forum-counts"],
    ], calls)
  })

  it("routes client.servers membership, bans, invites, and preferences", async () => {
    const { client: { servers }, calls } = createRecordedClient("aac_test", true)
    await expectRoutes([
      [servers.listMembers("s1"), "GET /servers/s1/members"],
      [servers.listMembers("s1", { q: "" }), "GET /servers/s1/members"],
      [servers.listMembers("s1", { q: "   ", limit: 20 }), "GET /servers/s1/members?limit=20"],
      [servers.listMembers("s1", { q: " al ", limit: 20 }), "GET /servers/s1/members/search?q=al&limit=20"],
      [servers.addMember("s1", "u1"), "POST /servers/s1/members"],
      [servers.updateMemberRole("s1", "m1", "admin"), "PATCH /servers/s1/members/m1"],
      [servers.removeMember("s1", "m1"), "DELETE /servers/s1/members/m1"],
      [servers.listBans("s1"), "GET /servers/s1/bans"],
      [servers.banMember("s1", { userId: "u1", reason: "spam" }), "POST /servers/s1/bans"],
      [servers.unbanMember("s1", "u1"), "DELETE /servers/s1/bans/u1"],
      [servers.listInvites("s1"), "GET /servers/s1/invites"],
      [servers.createInvite("s1"), "POST /servers/s1/invites"],
      [servers.createInvite("s1", {}), "POST /servers/s1/invites"],
      [servers.createInvite("s1", { maxUses: 5 }), "POST /servers/s1/invites"],
      [servers.getPresence("s1"), "GET /servers/s1/presence"],
      [servers.listMyPreferences(), "GET /servers/my-preferences"],
      [servers.getMyPreferences("s1"), "GET /servers/s1/my-preferences"],
      [servers.updateMyPreferences("s1", { hideMyBots: true }), "PATCH /servers/s1/my-preferences"],
      [servers.updateMyPreferences("s1", { botId: "b1", hideMyBots: false }), "PATCH /servers/s1/my-preferences"],
      [servers.decideSetupRequest("r1", "approve"), "PATCH /servers/setup-requests/r1"],
    ], calls)
    const inviteCalls = calls.filter((c) => c.sig === "POST /servers/s1/invites")
    expect(inviteCalls.map((c) => c.init?.body)).toEqual([undefined, undefined, JSON.stringify({ maxUses: 5 })])
  })

  it("routes all client.channels endpoints", async () => {
    const { client: { channels }, calls } = createRecordedClient("aac_test", true)
    await expectRoutes([
      [channels.get("c1"), "GET /channels/c1"],
      [channels.create({ type: "text", name: "gen" }), "POST /channels"],
      [channels.update("c1", { name: "gen2" }), "PATCH /channels/c1"],
      [channels.delete("c1"), "DELETE /channels/c1"],
      [channels.listMembers("c1"), "GET /channels/c1/members"],
      [channels.listMembers("c1", { relation: "access" }), "GET /channels/c1/members?relation=access"],
      [channels.addMember("c1", "u1"), "POST /channels/c1/members"],
      [channels.addMembers("c1", ["u1"]), "POST /channels/c1/members"],
      [channels.removeMember("c1", "u1"), "DELETE /channels/c1/members/u1"],
      [channels.addParticipant("c1", "u1"), "POST /channels/c1/participants"],
      [channels.removeParticipant("c1", "u1"), "DELETE /channels/c1/participants/u1"],
      [channels.leaveByRef("/Alook#1/gen"), "DELETE /channels/resolve/members/self?ref=%2FAlook%231%2Fgen"],
      [channels.getPermissions("c1"), "GET /channels/c1/permissions"],
      [channels.setPermission("c1", "u1", "write"), "PUT /channels/c1/permissions/u1"],
      [channels.setPermission("c1", "u1", null), "DELETE /channels/c1/permissions/u1"],
      [channels.getPresence("c1"), "GET /channels/c1/presence"],
      [channels.listThreads("c1"), "GET /channels/c1/threads"],
      [channels.listThreads("c1", { archived: false }), "GET /channels/c1/threads?archived=false"],
      [channels.listMessageTags("c1"), "GET /channels/c1/messages/tags"],
      [channels.listPins("c1"), "GET /channels/c1/pins"],
      [channels.setPin("c1", "m1", true), "POST /channels/c1/pins"],
      [channels.setPin("c1", "m1", false), "DELETE /channels/c1/pins/m1"],
      [channels.advanceRead("c1", "m1"), "PUT /channels/c1/read"],
      [channels.uploadAttachment("c1", { builtinMemeSlug: "hi" }), "POST /channels/c1/attachments"],
      [channels.getAttachmentPreviewToken("c1", "a1"), "POST /channels/c1/attachments/a1/preview-token"],
      [channels.getAttachmentPreviewToken("c1", "a1", "2"), "POST /channels/c1/attachments/a1/preview-token?v=2"],
      [channels.resolveRef("/Alook#1/gen"), "GET /channel-ref?ref=%2FAlook%231%2Fgen"],
    ], calls)
  })

  it("routes all client.messages, client.friends, and client.users endpoints", async () => {
    const { client: { messages, friends, users }, calls } = createRecordedClient("aac_test", true)
    await expectRoutes([
      [messages.list("c1"), "GET /channels/c1/messages"],
      [messages.list("c1", { entry: 1 }), "GET /channels/c1/messages?entry=1"],
      [messages.get("m1"), "GET /messages/m1"],
      [messages.getBySeq("c1", 42), "GET /channels/c1/messages/seq/42"],
      [messages.send("c1", { content: "hi" }), "POST /channels/c1/messages"],
      [messages.delete("m1"), "DELETE /messages/m1"],
      [messages.setTags("m1", ["bug"]), "PUT /messages/m1/tags"],
      [messages.removeTag("m1", "archived"), "DELETE /messages/m1/tags/archived"],
      [
        messages.forward({ sourceChannelId: "c1", messageIds: ["m1"], targetChannelId: "c2" }),
        "POST /messages/forward",
      ],
      [messages.getReactions("m1"), "GET /messages/m1/reactions"],
      [messages.setReaction("m1", "👍", true), "PUT /messages/m1/reactions/%F0%9F%91%8D"],
      [messages.setReaction("m1", "👍", false), "DELETE /messages/m1/reactions/%F0%9F%91%8D"],
      [messages.getMarks("m1"), "GET /messages/m1/marks"],
      [messages.setMark("m1", true, "c1"), "PUT /messages/m1/marks"],
      [messages.setMark("m1", false), "DELETE /messages/m1/marks"],
      [friends.list("accepted"), "GET /friends/accepted"],
      [friends.list("accepted", { excludeServerId: "s1" }), "GET /friends/accepted?excludeServerId=s1"],
      [friends.getPresence(), "GET /friends/presence"],
      [friends.sendRequest({ username: "a#1" }), "POST /friends/request"],
      [friends.accept("f1"), "POST /friends/f1/accept"],
      [friends.reject("f1"), "POST /friends/f1/reject"],
      [friends.remove("f1"), "DELETE /friends/f1"],
      [friends.ownerDecision("f1", "approve"), "POST /friends/f1/owner-decision"],
      [users.block("u1"), "POST /users/u1/block"],
      [users.unblock("u1"), "POST /users/u1/unblock"],
      [users.search("alice"), "GET /users/search?q=alice"],
      [users.getProfile("u1"), "GET /users/u1/profile"],
      [users.getProfile("u1", "s1"), "GET /users/u1/profile?serverId=s1"],
    ], calls)
    expect(calls.find((c) => c.sig === "PUT /messages/m1/marks")?.init?.body).toBe(JSON.stringify({ channelId: "c1" }))
    expect(calls.find((c) => c.sig === "DELETE /messages/m1/marks")?.init?.body).toBeUndefined()
  })

  it("routes all client.pages and client.invites endpoints and verifies bodies", async () => {
    const { client: { pages, invites }, calls } = createRecordedClient("aac_test", true)
    await expectRoutes([
      [pages.list({ type: "skill", limit: 20, cursor: "c1", includeExcerpt: true }),
        "GET /pages?type=skill&limit=20&cursor=c1&includeExcerpt=1"],
      [pages.getViewerToken("p1"), "POST /pages/p1/viewer-token"],
      [pages.getViewerToken("p1", " m1 "), "POST /pages/p1/viewer-token"],
      [pages.getShare("p1"), "GET /pages/p1/share"],
      [pages.updateShare("p1", true), "PATCH /pages/p1/share"],
      [pages.listWriters("p1"), "GET /pages/p1/writers"],
      [pages.grantWriter("p1", "bob#0042"), "POST /pages/p1/writers"],
      [pages.revokeWriter("p1", "user_bob"), "DELETE /pages/p1/writers/user_bob"],
      [pages.getDoc("p1"), "GET /pages/p1/doc"],
      [pages.getDoc("p1", "m1"), "GET /pages/p1/doc?sourceMessageId=m1"],
      [pages.saveDoc("p1", { markdown: "# hi", ifMatch: "e1" }), "PUT /pages/p1/doc"],
      [pages.saveDoc("p1", { markdown: "# hi", ifMatch: "e1" }, "m1"), "PUT /pages/p1/doc?sourceMessageId=m1"],
      [pages.listAssets("p1"), "GET /pages/p1/assets"],
      [pages.listAssets("p1", "m1"), "GET /pages/p1/assets?sourceMessageId=m1"],
      [pages.uploadAsset("p1", new Blob(["x"], { type: "image/png" })), "POST /pages/p1/assets"],
      [pages.uploadAsset("p1", new Blob(["x"]), "m1"), "POST /pages/p1/assets?sourceMessageId=m1"],
      [
        pages.uploadAsset("p1", new Blob(["print(1)"]), {
          path: "scripts/run.py", sourceMessageId: "m2", ifMatch: "e1",
        }),
        "POST /pages/p1/assets?sourceMessageId=m2",
      ],
      [pages.deleteAsset("p1", "scripts/run.py"), "DELETE /pages/p1/assets/scripts/run.py"],
      [pages.deleteAsset("p1", "scripts/run.py", "m1"), "DELETE /pages/p1/assets/scripts/run.py?sourceMessageId=m1"],
      [pages.send("p1", "hi"), "POST /pages/p1/send"],
      [pages.send("p1", "hi", "m1"), "POST /pages/p1/send?sourceMessageId=m1"],
      [invites.getInfo("c1"), "GET /invites/c1/info"],
      [invites.join("c1"), "POST /invites/c1/join"],
      [invites.revoke("c1"), "DELETE /invites/c1"],
    ], calls)
    const tokenCalls = calls.filter((c) => c.sig === "POST /pages/p1/viewer-token")
    expect(tokenCalls.map((c) => c.init?.body)).toEqual([undefined, JSON.stringify({ sourceMessageId: "m1" })])
    expect(calls.find((c) => c.sig === "POST /pages/p1/assets")?.headers.get("Content-Type")).toBe("image/png")
    expect(calls.find((c) => c.sig === "POST /pages/p1/assets?sourceMessageId=m1")?.headers.get("Content-Type"))
      .toBe("application/octet-stream")
    const skillUpload = calls.find((c) => c.sig === "POST /pages/p1/assets?sourceMessageId=m2")
    expect(skillUpload?.init?.body).toBeInstanceOf(FormData)
    expect((skillUpload?.init?.body as FormData).get("path")).toBe("scripts/run.py")
    expect((skillUpload?.init?.body as FormData).get("ifMatch")).toBe("e1")
    expect(skillUpload?.headers.has("Content-Type")).toBe(false)

    // Explicit empty string ifMatch MUST be forwarded in FormData (never dropped to unconditional overwrite)
    await pages.uploadAsset("p1", new Blob(["x"]), { path: "scripts/run.py", ifMatch: "" })
    const emptyCasCall = calls.at(-1)
    expect(emptyCasCall?.init?.body).toBeInstanceOf(FormData)
    expect((emptyCasCall?.init?.body as FormData).has("ifMatch")).toBe(true)
    expect((emptyCasCall?.init?.body as FormData).get("ifMatch")).toBe("")

    const countBeforeTraversal = calls.length
    for (const badPath of ["../../pg_other", ".", "..", ".hidden", "a\\b", "a/b/c/d/e.txt"]) {
      expect(() => pages.deleteAsset("skl_1", badPath)).toThrow("Invalid page asset path")
    }
    expect(calls.length).toBe(countBeforeTraversal)
  })

  it("maps pages.saveDoc 409 conflicts and pages.saveDoc/uploadAsset API errors", async () => {
    const queue = [
      Response.json({ code: "DOC_ETAG_CONFLICT", error: "Modified", current: { etag: "v2" } }, { status: 409 }),
      Response.json({ error: { code: "idempotency_conflict", message: "Wrapped conflict" } }, { status: 409 }),
      Response.json({ error: "Locked" }, { status: 409 }),
      new Response("not-json", { status: 500 }),
      Response.json({ error: "Too large" }, { status: 413 }),
      new Response("bad-gateway", { status: 502 }),
      new Response("bad-gateway", { status: 502 }),
    ]
    const client = createAlookClient({ token: "aac_test", fetch: async () => queue.shift()! })

    const c1 = await client.pages.saveDoc("p1", { markdown: "# a", ifMatch: "v1" })
    expect(c1).toEqual({ ok: false, conflict: true, message: "Modified", current: { etag: "v2" } })
    const c2 = await client.pages.saveDoc("p1", { markdown: "# b", ifMatch: "v1" })
    expect(c2).toEqual({ ok: false, conflict: true, message: "Wrapped conflict", current: undefined })
    await expect(client.pages.saveDoc("p1", { markdown: "# c", ifMatch: "v1" })).rejects.toThrow(AlookApiError)
    await expect(client.pages.saveDoc("p1", { markdown: "# d", ifMatch: "v1" }))
      .rejects.toThrow("Failed to save doc (500)")
    await expect(client.pages.uploadAsset("p1", new Blob(["x"]))).rejects.toThrow("Too large")
    await expect(client.pages.uploadAsset("p1", new Blob(["x"]))).rejects.toThrow("Failed to upload image (502)")
    await expect(client.pages.uploadAsset("p1", new Blob(["x"]), { path: "scripts/run.py" }))
      .rejects.toThrow("Failed to upload asset (502)")
  })

  it("routes billing, memes, and automation domains", async () => {
    const { client: { billing, memes, automation }, calls } = createRecordedClient("aac_test", true)
    await expectRoutes([
      [billing.getSummary(), "GET /billing"],
      [billing.createSession("checkout", { priceId: "p" }), "POST /billing/checkout"],
      [billing.createSession("portal"), "POST /billing/portal"],
      [billing.cancelChange(), "POST /billing/cancel-change"],
      [memes.list(), "GET /memes"],
      [memes.create({ sourceAttachmentId: "a1" }), "POST /memes"],
      [memes.delete("m1"), "DELETE /memes/m1"],
      [automation.listAccessCodes(), "GET /automation/access-codes"],
      [automation.createAccessCode({ name: "c", expiresIn: "24h", permissions: [] }), "POST /automation/access-codes"],
      [automation.updateAccessCode("id1", { name: "c2" }), "PATCH /automation/access-codes/id1"],
      [automation.deleteAccessCode("id1"), "DELETE /automation/access-codes/id1"],
    ], calls)
    expect(calls.find((c) => c.sig === "POST /billing/checkout")?.init?.body).toBe(JSON.stringify({ priceId: "p" }))
    expect(calls.find((c) => c.sig === "POST /billing/portal")?.init?.body).toBeUndefined()
  })
})

import { describe, expect, it } from "vitest"
import { COMMUNITY_INBOX_CONTEXT_HEADER } from "@alook/shared/community-contract"
import { createAlookClient } from "./client"
import { createRecordedClient, expectRoutes } from "./domain-test-helpers"

describe("@alook/sdk client & domains", () => {
  it("fails closed when token is empty instead of falling back to cookieAuth", async () => {
    const { client, calls } = createRecordedClient("")
    await client.me.getProfile()
    expect(calls[0]?.init?.credentials).toBe("omit")
    expect(calls[0]?.headers.get("Authorization")).toBeNull()
    expect(createAlookClient().transport).toBeDefined()
  })

  it("routes all client.me endpoints and sets inbox context headers", async () => {
    const { client: { me }, calls } = createRecordedClient()
    const fd = new FormData()
    await expectRoutes([
      [me.getProfile(), "GET /users/me/profile"],
      [me.updateProfile({ name: "G" }), "PATCH /users/me/profile"],
      [me.uploadAvatar(fd), "POST /users/me/avatar"],
      [me.getDms(), "GET /users/me/dms"],
      [me.createGroupDm({ memberIds: ["u1"] }), "POST /users/me/group-dms"],
      [me.setDmPin("dm/1", true), "PUT /users/me/dms/dm%2F1/pin"],
      [me.setDmPin("dm/1", false), "DELETE /users/me/dms/dm%2F1/pin"],
      [me.setThreadPin("t1", true), "PUT /users/me/threads/t1/pin"],
      [me.setThreadPin("t1", false), "DELETE /users/me/threads/t1/pin"],
      [me.getDmFollowingBots(), "GET /users/me/dms/following-bots"],
      [me.getServerFolders(), "GET /users/me/server-folders"],
      [me.commitServerRail([]), "PATCH /users/me/server-rail"],
      [me.getChannelDirectory(), "GET /users/me/channel-directory"],
      [me.getNotifications(), "GET /users/me/notifications"],
      [me.getNotificationPreferences(), "GET /users/me/notifications/preferences"],
      [
        me.updateNotificationPreferences({ notifyBotMemoryUpdates: false }),
        "PATCH /users/me/notifications/preferences",
      ],
      [me.setNotificationSetting("server", "s1", "mentions"), "PUT /users/me/notifications/server/s1"],
      [me.setNotificationSetting("channel", "c1", null), "DELETE /users/me/notifications/channel/c1"],
      [
        me.getAttention({ includeReadState: true, sinceReadRevision: 4 }),
        "GET /users/me/attention?includeReadState=1&sinceReadRevision=4",
      ],
      [me.getAttention({ includeReadState: true }), "GET /users/me/attention?includeReadState=1"],
      [me.getAttention(), "GET /users/me/attention"],
      [me.getReadState({ sinceRevision: 7 }), "GET /users/me/read-state?sinceRevision=7"],
      [me.getReadState(), "GET /users/me/read-state"],
      [me.getMarks(), "GET /users/me/marks"],
      [me.dismissInboxTodo("m1"), "DELETE /users/me/inbox/todos/m1"],
      [me.deleteInboxMention("n1"), "DELETE /users/me/inbox/mentions/n1"],
      [me.markAllInboxRead("mentions"), "POST /users/me/inbox/mentions/read-all"],
      [me.markAllInboxRead("channels"), "POST /users/me/inbox/unreads/read-all"],
      [me.markAllInboxRead("dms"), "POST /users/me/inbox/dms/read-all"],
      [me.requestAccountDeletionCodeRaw(), "POST /users/me/account-deletion/code"],
      [me.deleteAccountRaw("123456"), "POST /users/me/account-deletion"],
    ], calls)
    const att = calls.find((c) => c.sig.startsWith("GET /users/me/attention?"))
    expect(att?.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER)).toBe("1")
    expect(calls.find((c) => c.sig === "GET /users/me/marks")?.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER)).toBe("1")
    const prefPatch = calls.find((c) => c.sig === "PATCH /users/me/notifications/preferences")
    expect(JSON.parse(String(prefPatch?.init?.body))).toEqual({ notifyBotMemoryUpdates: false })
  })

  it("routes client.bots core, tasks, audit, marks, and notification endpoints", async () => {
    const { client: { bots }, calls } = createRecordedClient()
    const fd = new FormData()
    await expectRoutes([
      [bots.list(), "GET /bots"],
      [bots.getUsage(), "GET /bots/usage"],
      [bots.create({ name: "B", machineId: "m1", runtime: "claude" }), "POST /bots"],
      [
        bots.create({
          name: "B",
          machineId: "m1",
          runtime: "claude",
          memoryMd: "## Red Lines\n\n1. Ship cleanly.\n",
        }),
        "POST /bots",
      ],
      [bots.update("b1", { name: "B2" }), "PATCH /bots/b1"],
      [bots.setActive("b1", false), "PATCH /bots/b1/active"],
      [bots.delete("b1"), "DELETE /bots/b1"],
      [bots.resetSession("b1"), "POST /bots/b1/reset-session"],
      [bots.uploadAvatar("b1", fd), "POST /bots/b1/avatar"],
      [bots.listTasks(), "GET /bots/tasks"],
      [bots.getTaskDetail("m1", { before: "c1" }), "GET /bots/tasks/m1?before=c1"],
      [bots.getTaskDetail("m1"), "GET /bots/tasks/m1"],
      [bots.getAuditLog("b1", { limit: 10 }), "GET /bots/b1/audit-log?limit=10"],
      [bots.getAuditLog("b1"), "GET /bots/b1/audit-log"],
      [bots.getMarks("b1"), "GET /bots/b1/marks"],
      [bots.getNotificationSetting("b1", { kind: "server", id: "s1" }), "GET /bots/b1/notifications/server/s1"],
      [
        bots.setNotificationSetting("b1", { kind: "channel", id: "c1" }, "all"),
        "PUT /bots/b1/notifications/channel/c1",
      ],
      [
        bots.setNotificationSetting("b1", { kind: "channel", id: "c1" }, null),
        "DELETE /bots/b1/notifications/channel/c1",
      ],
    ], calls)
    const createCalls = calls.filter((c) => c.sig === "POST /bots")
    expect(JSON.parse(String(createCalls[0]?.init?.body))).toEqual({
      name: "B",
      machineId: "m1",
      runtime: "claude",
    })
    expect(JSON.parse(String(createCalls[1]?.init?.body))).toEqual({
      name: "B",
      machineId: "m1",
      runtime: "claude",
      memoryMd: "## Red Lines\n\n1. Ship cleanly.\n",
    })
  })

  it("routes client.bots webhook, trigger, approval, diagnostics, and pii endpoints", async () => {
    const { client: { bots }, calls } = createRecordedClient()
    await expectRoutes([
      [bots.listWebhooks("b1"), "GET /bots/b1/webhooks"],
      [bots.createWebhook("b1", { provider: "github" } as never), "POST /bots/b1/webhooks"],
      [bots.updateWebhook("b1", "w1", { enabled: true }), "PATCH /bots/b1/webhooks/w1"],
      [bots.deleteWebhook("b1", "w1"), "DELETE /bots/b1/webhooks/w1"],
      [bots.testWebhook("b1", "w1"), "POST /bots/b1/webhooks/w1/test"],
      [bots.listWebhookDeliveries("b1", "w1"), "GET /bots/b1/webhooks/w1/deliveries"],
      [bots.allowWebhookSender("b1", "w1", "s1"), "POST /bots/b1/webhooks/w1/allow-sender"],
      [bots.startImQr("b1", "t1"), "POST /bots/b1/webhooks/t1/im-qr"],
      [bots.getImQrStatus("b1", "t1"), "GET /bots/b1/webhooks/t1/im-qr"],
      [
        bots.connectEmailTrigger("b1", "t1", { accountEmail: "a@b.com", appPassword: "p" }),
        "POST /bots/b1/triggers/t1/email/connect",
      ],
      [bots.decideTriggerRequest("r1", { decision: "approve" }), "PATCH /bots/trigger-requests/r1"],
      [
        bots.decideEmailApproval("b1", "a1", { decision: "approve", digest: "d" }),
        "POST /bots/b1/email-approvals/a1/decide",
      ],
      [bots.decideCreationRequest("c1", "approve"), "PATCH /bots/creation-requests/c1"],
      [bots.createDiagnosticsReport("b1", "n1"), "POST /bots/b1/diagnostics"],
      [bots.getDiagnosticsReport("dbr_1"), "GET /diagnostics/dbr_1"],
      [bots.runPiiOperation("b1", "r1", { action: "list" }), "POST /bots/b1/pii"],
      [bots.runLocalTriggersOperation("b1", { action: "list" }), "POST /bots/b1/local-triggers"],
    ], calls)
  })

  it("routes all client.machines and client.schedule endpoints", async () => {
    const { client: { machines, schedule }, calls } = createRecordedClient()
    await expectRoutes([
      [machines.list(), "GET /machines?view=list"],
      [machines.list("observations"), "GET /machines?view=observations"],
      [machines.get("m1"), "GET /machines/m1"],
      [machines.pair(), "POST /machines/pair"],
      [machines.reconnect("m1"), "POST /machines/m1/reconnect"],
      [machines.delete("m1"), "DELETE /machines/m1"],
      [machines.stop("m1"), "POST /machines/m1/stop"],
      [machines.refresh("m1"), "POST /machines/m1/refresh"],
      [machines.resetAgents("m1"), "POST /machines/m1/reset-agents"],
      [machines.updateDaemon("m1"), "POST /machines/m1/update"],
      [machines.updateRuntime("m1", "claude"), "POST /machines/m1/runtimes/claude/update"],
      [machines.getLatestRuntimeVersions(), "GET /runtimes/latest-versions"],
      [
        machines.discoverModels("m1", { requestId: "r1", runtimeId: "claude", refresh: true, wait: true }),
        "POST /machines/m1/discover-models?wait=1",
      ],
      [machines.discoverModels("m1", { requestId: "r2", runtimeId: "claude" }), "POST /machines/m1/discover-models"],
      [machines.runAccountsOperation("m1", "r3", { type: "list" }), "POST /machines/m1/accounts"],
      [
        schedule.listEvents({ from: "2026-01-01", to: "2026-01-08" }),
        "GET /schedule/events?from=2026-01-01&to=2026-01-08",
      ],
    ], calls)
  })
})

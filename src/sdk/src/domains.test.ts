import { describe, expect, it, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION, COMMUNITY_INBOX_CONTEXT_HEADER } from "@alook/shared"
import { createAlookClient } from "./client"

const okHeaders = { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) }

function createRecordedClient() {
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = []
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? "GET").toUpperCase()
    const headers = new Headers(init?.headers)
    calls.push({ url, method, headers, body: init?.body })
    return Response.json({ ok: true }, { headers: okHeaders })
  })
  const client = createAlookClient({
    baseUrl: "https://alook.test",
    token: "aac_test",
    fetch: fetchMock as unknown as typeof fetch,
  })
  return { client, calls }
}

describe("@alook/sdk client & 4 domain namespaces", () => {
  it("routes all client.me endpoints with exact paths, methods, headers, and query params", async () => {
    const { client, calls } = createRecordedClient()
    const fd = new FormData()

    await client.me.getProfile()
    await client.me.updateProfile({ name: "Gus" })
    await client.me.uploadAvatar(fd)
    await client.me.getDms()
    await client.me.createGroupDm({ memberIds: ["u1"] })
    await client.me.setDmPin("dm/1", true)
    await client.me.setDmPin("dm/1", false)
    await client.me.setThreadPin("th1", true)
    await client.me.setThreadPin("th1", false)
    await client.me.getDmFollowingBots()
    await client.me.getServerFolders()
    await client.me.commitServerRail([])
    await client.me.getChannelDirectory()
    await client.me.getNotifications()
    await client.me.setNotificationSetting("server", "s1", "mentions")
    await client.me.setNotificationSetting("channel", "c1", null)
    await client.me.getAttention({ includeReadState: true, sinceReadRevision: 4 })
    await client.me.getAttention({ includeReadState: true })
    await client.me.getAttention()
    await client.me.getReadState({ sinceRevision: 7 })
    await client.me.getReadState()
    await client.me.getMarks()
    await client.me.dismissInboxTodo("m1")
    await client.me.deleteInboxMention("mn1")
    await client.me.markAllInboxRead("mentions")
    await client.me.markAllInboxRead("channels")
    await client.me.markAllInboxRead("dms")
    await client.me.requestAccountDeletionCodeRaw()
    await client.me.deleteAccountRaw("123456")

    expect(calls.map((c) => `${c.method} ${c.url.replace("https://alook.test", "")}`)).toEqual([
      "GET /api/community/users/me/profile",
      "PATCH /api/community/users/me/profile",
      "POST /api/community/users/me/avatar",
      "GET /api/community/users/me/dms",
      "POST /api/community/users/me/group-dms",
      "PUT /api/community/users/me/dms/dm%2F1/pin",
      "DELETE /api/community/users/me/dms/dm%2F1/pin",
      "PUT /api/community/users/me/threads/th1/pin",
      "DELETE /api/community/users/me/threads/th1/pin",
      "GET /api/community/users/me/dms/following-bots",
      "GET /api/community/users/me/server-folders",
      "PATCH /api/community/users/me/server-rail",
      "GET /api/community/users/me/channel-directory",
      "GET /api/community/users/me/notifications",
      "PUT /api/community/users/me/notifications/server/s1",
      "DELETE /api/community/users/me/notifications/channel/c1",
      "GET /api/community/users/me/attention?includeReadState=1&sinceReadRevision=4",
      "GET /api/community/users/me/attention?includeReadState=1",
      "GET /api/community/users/me/attention",
      "GET /api/community/users/me/read-state?sinceRevision=7",
      "GET /api/community/users/me/read-state",
      "GET /api/community/users/me/marks",
      "DELETE /api/community/users/me/inbox/todos/m1",
      "DELETE /api/community/users/me/inbox/mentions/mn1",
      "POST /api/community/users/me/inbox/mentions/read-all",
      "POST /api/community/users/me/inbox/unreads/read-all",
      "POST /api/community/users/me/inbox/dms/read-all",
      "POST /api/community/users/me/account-deletion/code",
      "POST /api/community/users/me/account-deletion",
    ])
    expect(calls[16]?.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER)).toBe("1")
    expect(calls[21]?.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER)).toBe("1")
  })

  it("routes all client.bots endpoints with exact paths and methods", async () => {
    const { client, calls } = createRecordedClient()
    const fd = new FormData()

    await client.bots.list()
    await client.bots.getUsage()
    await client.bots.create({ name: "Bot", machineId: "m1", runtime: "claude" })
    await client.bots.update("b1", { name: "Bot2" })
    await client.bots.setActive("b1", false)
    await client.bots.delete("b1")
    await client.bots.resetSession("b1")
    await client.bots.uploadAvatar("b1", fd)
    await client.bots.listTasks()
    await client.bots.getTaskDetail("msg1", { before: "cur1" })
    await client.bots.getTaskDetail("msg1")
    await client.bots.getAuditLog("b1", { limit: 10, kind: "text" })
    await client.bots.getAuditLog("b1")
    await client.bots.getMarks("b1")
    await client.bots.getNotificationSetting("b1", { kind: "server", id: "s1" })
    await client.bots.setNotificationSetting("b1", { kind: "channel", id: "c1" }, "all")
    await client.bots.setNotificationSetting("b1", { kind: "channel", id: "c1" }, null)
    await client.bots.listWebhooks("b1")
    await client.bots.createWebhook("b1", { provider: "github", name: "gh", targetChannelId: "c1" } as never)
    await client.bots.updateWebhook("b1", "wh1", { enabled: true })
    await client.bots.deleteWebhook("b1", "wh1")
    await client.bots.testWebhook("b1", "wh1")
    await client.bots.listWebhookDeliveries("b1", "wh1")
    await client.bots.allowWebhookSender("b1", "wh1", "sender1")
    await client.bots.startImQr("b1", "tr1")
    await client.bots.getImQrStatus("b1", "tr1")
    await client.bots.connectEmailTrigger("b1", "tr1", { accountEmail: "a@b.com", appPassword: "pw" })
    await client.bots.decideTriggerRequest("req1", { decision: "approve" })
    await client.bots.decideEmailApproval("b1", "ap1", { decision: "approve", digest: "d", messageId: "m1" })
    await client.bots.decideCreationRequest("cr1", "approve")
    await client.bots.createDiagnosticsReport("b1", "nonce1")
    await client.bots.getDiagnosticsReport("dbr_1")
    await client.bots.runPiiOperation("b1", "r1", { action: "list" })

    expect(calls.map((c) => `${c.method} ${c.url.replace("https://alook.test", "")}`)).toEqual([
      "GET /api/community/bots",
      "GET /api/community/bots/usage",
      "POST /api/community/bots",
      "PATCH /api/community/bots/b1",
      "PATCH /api/community/bots/b1/active",
      "DELETE /api/community/bots/b1",
      "POST /api/community/bots/b1/reset-session",
      "POST /api/community/bots/b1/avatar",
      "GET /api/community/bots/tasks",
      "GET /api/community/bots/tasks/msg1?before=cur1",
      "GET /api/community/bots/tasks/msg1",
      "GET /api/community/bots/b1/audit-log?limit=10&kind=text",
      "GET /api/community/bots/b1/audit-log",
      "GET /api/community/bots/b1/marks",
      "GET /api/community/bots/b1/notifications/server/s1",
      "PUT /api/community/bots/b1/notifications/channel/c1",
      "DELETE /api/community/bots/b1/notifications/channel/c1",
      "GET /api/community/bots/b1/webhooks",
      "POST /api/community/bots/b1/webhooks",
      "PATCH /api/community/bots/b1/webhooks/wh1",
      "DELETE /api/community/bots/b1/webhooks/wh1",
      "POST /api/community/bots/b1/webhooks/wh1/test",
      "GET /api/community/bots/b1/webhooks/wh1/deliveries",
      "POST /api/community/bots/b1/webhooks/wh1/allow-sender",
      "POST /api/community/bots/b1/webhooks/tr1/im-qr",
      "GET /api/community/bots/b1/webhooks/tr1/im-qr",
      "POST /api/community/bots/b1/triggers/tr1/email/connect",
      "PATCH /api/community/bots/trigger-requests/req1",
      "POST /api/community/bots/b1/email-approvals/ap1/decide",
      "PATCH /api/community/bots/creation-requests/cr1",
      "POST /api/community/bots/b1/diagnostics",
      "GET /api/community/diagnostics/dbr_1",
      "POST /api/community/bots/b1/pii",
    ])
  })

  it("routes all client.machines and client.schedule endpoints and creates streams", async () => {
    const { client, calls } = createRecordedClient()

    await client.machines.list()
    await client.machines.list("observations")
    await client.machines.get("m1")
    await client.machines.pair()
    await client.machines.reconnect("m1")
    await client.machines.delete("m1")
    await client.machines.stop("m1")
    await client.machines.refresh("m1")
    await client.machines.resetAgents("m1")
    await client.machines.updateDaemon("m1")
    await client.machines.updateRuntime("m1", "claude")
    await client.machines.getLatestRuntimeVersions()
    await client.machines.discoverModels("m1", { requestId: "r1", runtimeId: "claude", refresh: true, wait: true })
    await client.machines.discoverModels("m1", { requestId: "r2", runtimeId: "claude" })
    await client.machines.runAccountsOperation("m1", "r3", { type: "list" })
    await client.schedule.listEvents({ from: "2026-01-01", to: "2026-01-08" })

    expect(calls.map((c) => `${c.method} ${c.url.replace("https://alook.test", "")}`)).toEqual([
      "GET /api/community/machines?view=list",
      "GET /api/community/machines?view=observations",
      "GET /api/community/machines/m1",
      "POST /api/community/machines/pair",
      "POST /api/community/machines/m1/reconnect",
      "DELETE /api/community/machines/m1",
      "POST /api/community/machines/m1/stop",
      "POST /api/community/machines/m1/refresh",
      "POST /api/community/machines/m1/reset-agents",
      "POST /api/community/machines/m1/update",
      "POST /api/community/machines/m1/runtimes/claude/update",
      "GET /api/community/runtimes/latest-versions",
      "POST /api/community/machines/m1/discover-models?wait=1",
      "POST /api/community/machines/m1/discover-models",
      "POST /api/community/machines/m1/accounts",
      "GET /api/community/schedule/events?from=2026-01-01&to=2026-01-08",
    ])

    const stream = client.createStream({
      WebSocket: class MockWs {
        readyState = 0
        close() {}
      } as unknown as typeof WebSocket,
    })
    expect(stream.getState()).toBe("idle")
    stream.connect()
    await Promise.resolve()
    expect(calls.some((c) => c.url.endsWith("/api/ws/token"))).toBe(true)
    stream.disconnect()

    const bareClient = createAlookClient()
    expect(() => bareClient.createStream()).toThrow("Alook stream requires a baseUrl")
  })
})

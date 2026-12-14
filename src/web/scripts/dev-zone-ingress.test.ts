import http from "node:http"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import {
  API_EXACT_ROUTES,
  BLOG_ROUTE_PREFIXES,
  createZoneIngress,
  DEV_ZONE_HEADER,
  parsePortOffset,
  resolveZoneBackends,
  selectZone,
} from "./dev-zone-ingress.mjs"

const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()))
})

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  )
  return (server.address() as AddressInfo).port
}

describe("development zone selection", () => {
  it("matches the approved Cloudflare route prefixes exactly", () => {
    expect(BLOG_ROUTE_PREFIXES).toEqual(["/blog", "/og/blog", "/guides", "/tutorials", "/usecases"])
    expect(API_EXACT_ROUTES).toEqual([
      "/api/health",
      "/api/community/users/me/read-state",
      "/api/community/servers/channels",
      "/api/daemon/latest-version",
      "/api/pricing",
      "/api/ws/token",
    ])
    expect(selectZone("/api/health")).toBe("api")
    expect(selectZone("/api/community/users/me/read-state", "GET")).toBe("api")
    expect(selectZone("/api/community/users/me/read-state", "POST")).toBe("main")
    expect(selectZone("/api/community/servers/channels", "GET")).toBe("api")
    expect(selectZone("/api/community/servers/channels", "POST")).toBe("main")
    expect(selectZone("/api/community/channels/ch-1/attachments/att-1", "GET")).toBe("api")
    expect(selectZone("/api/community/channels/ch-1/attachments/att-1/thumbnail", "GET")).toBe("api")
    expect(selectZone("/api/community/channels/ch-1/attachments", "POST")).toBe("api")
    expect(selectZone("/api/community/channels/ch-1/attachments", "GET")).toBe("main")
    expect(selectZone("/api/community/channels/ch-1/attachments/att-1", "POST")).toBe("main")
    expect(selectZone("/api/daemon/heartbeat", "POST")).toBe("api")
    expect(selectZone("/api/daemon/tasks/poll", "POST")).toBe("api")
    expect(selectZone("/api/daemon/latest-version", "GET")).toBe("api")
    expect(selectZone("/api/daemon/latest-version", "POST")).toBe("main")
    expect(selectZone("/api/community/daemon/heartbeat", "POST")).toBe("main")
    expect(selectZone("/api/ws/user", { method: "GET", upgrade: true })).toBe("api")
    expect(selectZone("/api/ws/community-machine", { method: "GET", upgrade: true })).toBe("api")
    expect(selectZone("/api/ws/token", { method: "GET", upgrade: false })).toBe("api")
    expect(selectZone("/api/ws/token", { method: "POST", upgrade: false })).toBe("main")
    expect([
      "/blog",
      "/blog/post?draft=1",
      "/blog-static/_next/app.js",
      "/blogger",
      "/og/blog/post",
    ].map(selectZone)).toEqual(["blog", "blog", "blog", "blog", "blog"])
    expect(["/guides", "/guides/", "/guides?topic=coding"].map(selectZone)).toEqual(["blog", "blog", "blog"])
    expect(selectZone("/guides-other")).toBe("blog")
    expect(["/tutorials", "/tutorials/", "/tutorials/codex-and-claude-code"].map(selectZone)).toEqual(["blog", "blog", "blog"])
    expect(["/", "/Blog", "/og/Blog", "/api/blog", "/_next/app.js"].map(selectZone)).toEqual([
      "main",
      "main",
      "main",
      "main",
      "main",
    ])
  })

  it("routes all migrated API endpoints to api while preserving invalid methods and unmigrated paths on main", () => {
    const apiCases: Array<[string, string]> = [
      ["/api/community/servers", "GET"],
      ["/api/community/servers", "POST"],
      ["/api/community/servers/s1", "PATCH"],
      ["/api/community/servers/s1", "DELETE"],
      ["/api/community/servers/s1/bans", "GET"],
      ["/api/community/servers/s1/bans", "POST"],
      ["/api/community/servers/s1/bans/u1", "DELETE"],
      ["/api/community/servers/s1/categories", "GET"],
      ["/api/community/servers/s1/categories", "POST"],
      ["/api/community/servers/s1/categories/reorder", "PATCH"],
      ["/api/community/servers/s1/categories/cat1", "PATCH"],
      ["/api/community/servers/s1/categories/cat1", "DELETE"],
      ["/api/community/servers/s1/channels", "GET"],
      ["/api/community/servers/s1/channels/admin", "GET"],
      ["/api/community/servers/s1/channels/reorder", "PATCH"],
      ["/api/community/servers/s1/following-bots", "GET"],
      ["/api/community/servers/s1/forum-counts", "GET"],
      ["/api/community/servers/s1/icon", "GET"],
      ["/api/community/servers/s1/icon", "HEAD"],
      ["/api/community/servers/s1/icon", "POST"],
      ["/api/community/servers/s1/invites", "GET"],
      ["/api/community/servers/s1/invites", "POST"],
      ["/api/community/servers/s1/leave", "POST"],
      ["/api/community/servers/s1/members", "GET"],
      ["/api/community/servers/s1/members", "POST"],
      ["/api/community/servers/s1/members/search", "GET"],
      ["/api/community/servers/s1/members/m1", "PATCH"],
      ["/api/community/servers/s1/members/m1", "DELETE"],
      ["/api/community/servers/s1/my-preferences", "GET"],
      ["/api/community/servers/s1/my-preferences", "PATCH"],
      ["/api/community/servers/s1/onboard", "POST"],
      ["/api/community/servers/s1/presence", "GET"],
      ["/api/community/servers/s1/presence", "HEAD"],
      ["/api/community/servers/s1/transfer-ownership", "POST"],
      ["/api/community/servers/setup-requests", "POST"],
      ["/api/community/servers/setup-requests/req1", "PATCH"],
      ["/api/community/friends/accepted", "GET"],
      ["/api/community/friends/blocked", "GET"],
      ["/api/community/friends/pending", "GET"],
      ["/api/community/friends/presence", "GET"],
      ["/api/community/friends/request", "POST"],
      ["/api/community/friends/f1", "DELETE"],
      ["/api/community/friends/f1/accept", "POST"],
      ["/api/community/friends/f1/reject", "POST"],
      ["/api/community/friends/f1/owner-decision", "POST"],
      ["/api/auth/get-session", "GET"],
      ["/api/auth/sign-in/email", "POST"],
      ["/api/auth/native/attempt", "POST"],
      ["/api/auth/native/cancel", "POST"],
      ["/api/auth/native/exchange", "POST"],
      ["/api/auth/native/status", "POST"],
      ["/api/community/pages", "GET"],
      ["/api/community/pages", "POST"],
      ["/api/community/pages/p1", "DELETE"],
      ["/api/community/pages/p1/doc", "GET"],
      ["/api/community/pages/p1/doc", "PUT"],
      ["/api/community/pages/p1/cover", "GET"],
      ["/api/community/pages/p1/cover", "PUT"],
      ["/api/community/pages/p1/share", "GET"],
      ["/api/community/pages/p1/share", "PATCH"],
      ["/api/community/pages/p1/viewer-token", "POST"],
      ["/api/community/pages/public-resolve", "POST"],
      ["/api/public/pages/tok1/viewer-token", "POST"],
      ["/api/community/billing", "GET"],
      ["/api/community/billing/checkout", "POST"],
      ["/api/community/billing/portal", "POST"],
      ["/api/community/billing/cancel-change", "POST"],
      ["/api/stripe/webhook", "POST"],
      ["/api/webhooks/bot/bwh_test1234567890", "POST"],
      ["/api/daemon/latest-version", "GET"],
      ["/api/desktop/update/darwin/aarch64/1.0.0", "GET"],
      ["/api/releases/sync", "POST"],
      ["/api/newsletter/subscribe", "POST"],
      ["/api/pricing", "GET"],
      ["/api/privacy/analytics-consent", "POST"],
      ["/api/ws/token", "GET"],
      ["/api/internal/account-maintenance", "POST"],
      ["/api/community/channels", "POST"],
      ["/api/community/channels/participants/batch", "POST"],
      ["/api/community/channels/ch1", "GET"],
      ["/api/community/channels/ch1", "HEAD"],
      ["/api/community/channels/ch1", "PATCH"],
      ["/api/community/channels/ch1", "DELETE"],
      ["/api/community/channels/ch1/attachments", "POST"],
      ["/api/community/channels/ch1/attachments/att1", "GET"],
      ["/api/community/channels/ch1/attachments/att1/thumbnail", "GET"],
      ["/api/community/channels/ch1/following-bots", "GET"],
      ["/api/community/channels/ch1/members", "GET"],
      ["/api/community/channels/ch1/members", "POST"],
      ["/api/community/channels/ch1/members/u1", "DELETE"],
      ["/api/community/channels/ch1/participants", "POST"],
      ["/api/community/channels/ch1/participants/u1", "DELETE"],
      ["/api/community/channels/ch1/permissions", "GET"],
      ["/api/community/channels/ch1/permissions/u1", "PUT"],
      ["/api/community/channels/ch1/permissions/u1", "DELETE"],
      ["/api/community/channels/ch1/pins", "GET"],
      ["/api/community/channels/ch1/pins", "POST"],
      ["/api/community/channels/ch1/pins/m1", "DELETE"],
      ["/api/community/channels/ch1/posters", "GET"],
      ["/api/community/channels/ch1/posters", "POST"],
      ["/api/community/channels/ch1/posters/u1", "DELETE"],
      ["/api/community/channels/ch1/presence", "GET"],
      ["/api/community/channels/ch1/read", "PUT"],
      ["/api/community/channels/ch1/threads", "GET"],
      ["/api/community/channels/ch1/messages", "GET"],
      ["/api/community/channels/ch1/messages", "POST"],
      ["/api/community/channels/ch1/messages/seq/42", "GET"],
      ["/api/community/channels/ch1/messages/tags", "GET"],
      ["/api/community/messages/batch", "POST"],
      ["/api/community/messages/external-send", "POST"],
      ["/api/community/messages/forward", "POST"],
      ["/api/community/messages/tags/batch", "POST"],
      ["/api/community/messages/m1", "GET"],
      ["/api/community/messages/m1", "HEAD"],
      ["/api/community/messages/m1", "DELETE"],
      ["/api/community/messages/m1/marks", "GET"],
      ["/api/community/messages/m1/marks", "PUT"],
      ["/api/community/messages/m1/marks", "DELETE"],
      ["/api/community/messages/resolve/properties", "GET"],
      ["/api/community/messages/resolve/properties", "PUT"],
      ["/api/community/messages/resolve/properties", "DELETE"],
      ["/api/community/messages/m1/reactions", "GET"],
      ["/api/community/messages/m1/reactions/%F0%9F%91%8D", "PUT"],
      ["/api/community/messages/m1/reactions/%F0%9F%91%8D", "DELETE"],
      ["/api/community/messages/m1/tags", "PUT"],
      ["/api/community/bots", "GET"],
      ["/api/community/bots", "HEAD"],
      ["/api/community/bots", "POST"],
      ["/api/community/bots/me/nap", "POST"],
      ["/api/community/bots/usage", "GET"],
      ["/api/community/bots/usage", "HEAD"],
      ["/api/community/bots/creation-requests", "POST"],
      ["/api/community/bots/creation-requests/req1", "PATCH"],
      ["/api/community/bots/trigger-requests", "POST"],
      ["/api/community/bots/trigger-requests/req1", "PATCH"],
      ["/api/community/bots/b1", "PATCH"],
      ["/api/community/bots/b1", "DELETE"],
      ["/api/community/bots/b1/active", "PATCH"],
      ["/api/community/bots/b1/audit-log", "GET"],
      ["/api/community/bots/b1/avatar", "GET"],
      ["/api/community/bots/b1/avatar", "HEAD"],
      ["/api/community/bots/b1/avatar", "POST"],
      ["/api/community/bots/b1/diagnostics", "POST"],
      ["/api/community/bots/b1/marks", "GET"],
      ["/api/community/bots/b1/notifications/channel/ch1", "GET"],
      ["/api/community/bots/b1/notifications/channel/ch1", "PUT"],
      ["/api/community/bots/b1/notifications/channel/ch1", "DELETE"],
      ["/api/community/bots/b1/notifications/server/s1", "GET"],
      ["/api/community/bots/b1/notifications/server/s1", "PUT"],
      ["/api/community/bots/b1/notifications/server/s1", "DELETE"],
      ["/api/community/bots/b1/pii", "POST"],
      ["/api/community/bots/b1/reset-session", "POST"],
      ["/api/community/bots/b1/webhooks", "GET"],
      ["/api/community/bots/me/webhooks", "GET"],
      ["/api/community/bots/b1/webhooks", "POST"],
      ["/api/community/bots/b1/webhooks/wh1", "PATCH"],
      ["/api/community/bots/b1/webhooks/wh1", "DELETE"],
      ["/api/community/bots/b1/webhooks/wh1/allow-sender", "POST"],
      ["/api/community/bots/me/webhooks/wh1/deliveries", "GET"],
      ["/api/community/bots/me/webhooks/wh1/im-qr", "GET"],
      ["/api/community/bots/b1/webhooks/wh1/im-qr", "POST"],
      ["/api/community/bots/me/webhooks/wh1/test", "POST"],
      ["/api/community/users/search", "GET"],
      ["/api/community/users/u1/avatar", "GET"],
      ["/api/community/users/u1/avatar", "HEAD"],
      ["/api/community/users/u1/profile", "GET"],
      ["/api/community/users/u1/block", "POST"],
      ["/api/community/users/u1/unblock", "POST"],
      ["/api/community/users/me/account-deletion/code", "POST"],
      ["/api/community/users/me/account-deletion", "POST"],
      ["/api/community/users/me/attention", "GET"],
      ["/api/community/users/me/avatar", "POST"],
      ["/api/community/users/me/channel-directory", "GET"],
      ["/api/community/users/me/dms", "GET"],
      ["/api/community/users/me/dms/following-bots", "GET"],
      ["/api/community/users/me/dms/d1/pin", "PUT"],
      ["/api/community/users/me/dms/d1/pin", "DELETE"],
      ["/api/community/users/me/group-dms", "POST"],
      ["/api/community/users/me/inbox/ack", "POST"],
      ["/api/community/users/me/inbox/dms/read-all", "POST"],
      ["/api/community/users/me/inbox/mentions/m1", "DELETE"],
      ["/api/community/users/me/inbox/mentions/read-all", "POST"],
      ["/api/community/users/me/inbox/pull", "POST"],
      ["/api/community/users/me/inbox/snapshot", "GET"],
      ["/api/community/users/me/inbox/todos/t1", "DELETE"],
      ["/api/community/users/me/inbox/unreads/read-all", "POST"],
      ["/api/community/users/me/marks", "GET"],
      ["/api/community/users/me/notifications", "GET"],
      ["/api/community/users/me/notifications/channel/ch1", "PUT"],
      ["/api/community/users/me/notifications/channel/ch1", "DELETE"],
      ["/api/community/users/me/notifications/server/s1", "PUT"],
      ["/api/community/users/me/notifications/server/s1", "DELETE"],
      ["/api/community/users/me/profile", "GET"],
      ["/api/community/users/me/profile", "PATCH"],
      ["/api/community/users/me/server-folders", "GET"],
      ["/api/community/users/me/server-rail", "PATCH"],
      ["/api/community/users/me/threads/th1/pin", "PUT"],
      ["/api/community/users/me/threads/th1/pin", "DELETE"],
      ["/api/community/invites/tok1/info", "GET"],
      ["/api/community/invites/tok1/join", "POST"],
      ["/api/community/invites/tok1", "DELETE"],
      ["/api/community/notifications/devices", "POST"],
      ["/api/community/notifications/devices/inst-1", "DELETE"],
      ["/api/community/schedule/events", "GET"],
      ["/api/community/schedule/events", "POST"],
      ["/api/community/schedule/events/ev1", "GET"],
      ["/api/community/schedule/events/ev1", "PATCH"],
      ["/api/community/schedule/events/ev1", "DELETE"],
      ["/api/community/channel-ref", "GET"],
      ["/api/community/share-image/avatar/u1", "GET"],
      ["/api/community/analytics/funnel-events", "POST"],
      ["/api/community/diagnostics/rep1", "GET"],
      ["/api/community/platform/feedback", "POST"],
    ]
    for (const [pathname, method] of apiCases) {
      expect(selectZone(pathname, method), `${method} ${pathname}`).toBe("api")
    }

    const mainCases: Array<[string, string]> = [
      ["/api/community/servers/channels", "POST"],
      ["/api/community/servers/channels", "PATCH"],
      ["/api/community/servers/channels", "DELETE"],
      ["/api/community/servers/setup-requests", "DELETE"],
      ["/api/community/channels/ch1/attachments", "GET"],
      ["/api/community/channels/ch1/read", "GET"],
      ["/api/community/messages/batch", "GET"],
      ["/api/community/messages/external-send", "GET"],
      ["/api/community/messages/forward", "GET"],
      ["/api/community/messages/m1", "PATCH"],
      ["/api/community/users/me/avatar", "GET"],
      ["/api/community/users/me/block", "POST"],
      ["/api/community/users/me/unblock", "POST"],
      ["/api/community/users/me/inbox", "GET"],
      ["/api/community/invites/inv1", "GET"],
      ["/api/community/notifications/devices", "GET"],
      ["/api/community/schedule", "GET"],
      ["/api/community/bots/b1", "GET"],
      ["/api/community/bots/me", "PATCH"],
      ["/api/community/bots/usage", "DELETE"],
      ["/api/community/bots/creation-requests", "DELETE"],
      ["/api/community/bots/trigger-requests", "PATCH"],
      ["/api/webhooks/bot/bwh_tok", "GET"],
      ["/api/community/billing", "POST"],
      ["/api/community/pages", "DELETE"],
      ["/api/ws/token", "POST"],
    ]
    for (const [pathname, method] of mainCases) {
      expect(selectZone(pathname, method), `${method} ${pathname}`).toBe("main")
    }
  })

  it("routes all migrated community daemon, machines, and automation endpoints to api without hijacking unmigrated routes", () => {
    const apiCases: Array<[string, string]> = [
      ["/api/community/daemon/activate", "POST"],
      ["/api/community/daemon/bots", "GET"],
      ["/api/community/daemon/diagnostics/rep1", "PATCH"],
      ["/api/community/daemon/diagnostics/rep1/bundle", "PUT"],
      ["/api/community/daemon/enroll-agent", "POST"],
      ["/api/community/daemon/follow", "GET"],
      ["/api/community/daemon/follow", "DELETE"],
      ["/api/community/daemon/identity", "GET"],
      ["/api/community/daemon/im-deliveries", "POST"],
      ["/api/community/daemon/im-triggers", "GET"],
      ["/api/community/daemon/resync-diagnostics", "POST"],
      ["/api/community/daemon/resync-wakes", "POST"],
      ["/api/community/machines", "GET"],
      ["/api/community/machines/pair", "POST"],
      ["/api/community/machines/m1", "GET"],
      ["/api/community/machines/m1", "DELETE"],
      ["/api/community/machines/m1/discover-models", "POST"],
      ["/api/community/machines/m1/models", "GET"],
      ["/api/community/machines/m1/reconnect", "POST"],
      ["/api/community/machines/m1/refresh", "POST"],
      ["/api/community/machines/m1/reset-agents", "POST"],
      ["/api/community/machines/m1/stop", "POST"],
      ["/api/community/machines/m1/update", "POST"],
      ["/api/community/automation/access-codes", "GET"],
      ["/api/community/automation/access-codes", "POST"],
      ["/api/community/automation/access-codes/code1", "PATCH"],
      ["/api/community/automation/access-codes/code1", "DELETE"],
      ["/api/community/automation/bots", "POST"],
      ["/api/community/automation/expire", "POST"],
      ["/api/community/automation/friends", "GET"],
      ["/api/community/automation/machines", "GET"],
      ["/api/community/automation/machines/m1/discover-models", "POST"],
      ["/api/community/automation/messages", "POST"],
      ["/api/community/automation/onboard-setup", "POST"],
      ["/api/community/automation/servers", "GET"],
      ["/api/community/automation/servers", "POST"],
      ["/api/community/automation/servers/demo%230001/invites", "POST"],
      ["/api/community/automation/servers/demo%230001/members", "GET"],
    ]
    for (const [pathname, method] of apiCases) {
      expect(selectZone(pathname, method), `${method} ${pathname}`).toBe("api")
    }

    const mainCases: Array<[string, string]> = [
      ["/api/community/daemon/heartbeat", "POST"],
      ["/api/community/machines/pair", "GET"],
      ["/api/community/machines/m1", "POST"],
      ["/api/community/automation/access-codes", "DELETE"],
      ["/api/community/automation/bots", "GET"],
      ["/api/community/bots/b1", "GET"],
      ["/api/community/invites/tok1", "GET"],
      ["/api/daemon/latest-version", "POST"],
    ]
    for (const [pathname, method] of mainCases) {
      expect(selectZone(pathname, method), `${method} ${pathname}`).toBe("main")
    }
  })

  it("routes all migrated /api/work/* endpoints to api without hijacking unsupported methods or paths", () => {
    const apiCases: Array<[string, string]> = [
      ["/api/work/projects", "GET"],
      ["/api/work/projects", "HEAD"],
      ["/api/work/projects", "POST"],
      ["/api/work/projects/p1", "PATCH"],
      ["/api/work/projects/p1", "DELETE"],
      ["/api/work/projects/check-cwd", "POST"],
      ["/api/work/projects/list-dirs", "POST"],
      ["/api/work/threads", "GET"],
      ["/api/work/threads", "HEAD"],
      ["/api/work/threads", "POST"],
      ["/api/work/threads/wt1", "PATCH"],
      ["/api/work/threads/wt1", "DELETE"],
      ["/api/work/threads/wt1/live", "GET"],
      ["/api/work/threads/wt1/live", "HEAD"],
      ["/api/work/threads/wt1/queue/q1", "DELETE"],
      ["/api/work/threads/wt1/respond", "POST"],
      ["/api/work/threads/wt1/send", "POST"],
      ["/api/work/threads/wt1/stop", "POST"],
      ["/api/work/usage", "GET"],
      ["/api/work/usage", "HEAD"],
    ]
    for (const [pathname, method] of apiCases) {
      expect(selectZone(pathname, method), `${method} ${pathname}`).toBe("api")
    }

    const mainCases: Array<[string, string]> = [
      ["/api/work", "GET"],
      ["/api/work/projects/p1", "GET"],
      ["/api/work/projects/check-cwd", "GET"],
      ["/api/work/projects/check-cwd", "PATCH"],
      ["/api/work/projects/list-dirs", "GET"],
      ["/api/work/projects/list-dirs", "DELETE"],
      ["/api/work/threads/wt1", "GET"],
      ["/api/work/threads/wt1/live", "POST"],
      ["/api/work/threads/wt1/queue/q1", "POST"],
      ["/api/work/threads/wt1/respond", "GET"],
      ["/api/work/threads/wt1/send", "GET"],
      ["/api/work/threads/wt1/stop", "GET"],
      ["/api/work/usage", "POST"],
    ]
    for (const [pathname, method] of mainCases) {
      expect(selectZone(pathname, method), `${method} ${pathname}`).toBe("main")
    }
  })

  it("preserves HTTP behavior while dispatching to the selected backend", async () => {
    const makeBackend = (zone: string) =>
      http.createServer((request, response) => {
        const chunks: Buffer[] = []
        request.on("data", (chunk) => chunks.push(chunk))
        request.on("end", () => {
          response.writeHead(zone === "blog" ? 206 : 201, {
            location: `/${zone}-location`,
            "set-cookie": [`zone=${zone}; Path=/`, "shared=yes; Path=/"],
            "x-backend": zone,
          })
          response.end(
            JSON.stringify({
              body: Buffer.concat(chunks).toString(),
              host: request.headers.host,
              method: request.method,
              range: request.headers.range,
              url: request.url,
              forwardedHost: request.headers["x-forwarded-host"],
              forwardedProto: request.headers["x-forwarded-proto"],
            }),
          )
        })
      })

    const mainPort = await listen(makeBackend("main"))
    const blogPort = await listen(makeBackend("blog"))
    const ingress = createZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const response = await fetch(`http://127.0.0.1:${ingressPort}/blog/post?q=1`, {
      method: "POST",
      headers: { range: "bytes=2-4" },
      body: "payload",
      redirect: "manual",
    })

    expect(response.status).toBe(206)
    expect(response.headers.get("location")).toBe("/blog-location")
    expect(response.headers.getSetCookie()).toEqual([
      "zone=blog; Path=/",
      "shared=yes; Path=/",
    ])
    expect(await response.json()).toEqual({
      body: "payload",
      host: `127.0.0.1:${ingressPort}`,
      method: "POST",
      range: "bytes=2-4",
      url: "/blog/post?q=1",
      forwardedHost: `127.0.0.1:${ingressPort}`,
      forwardedProto: "https",
    })
  })

  it("forwards upgrade frames to the selected backend", async () => {
    const main = http.createServer()
    main.on("upgrade", (_request, socket, head) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n")
      if (head.length > 0) socket.write(head)
      socket.pipe(socket)
    })
    const mainPort = await listen(main)
    const blogPort = await listen(http.createServer())
    const ingress = createZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const result = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ingressPort })
      let received = ""
      socket.setTimeout(2_000, () => reject(new Error("upgrade timed out")))
      socket.on("connect", () => {
        socket.write(
          `GET /api/ws HTTP/1.1\r\nHost: 127.0.0.1:${ingressPort}\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\nping`,
        )
      })
      socket.on("data", (chunk) => {
        received += chunk.toString()
        if (received.includes("ping")) {
          socket.end()
          resolve(received)
        }
      })
      socket.on("error", reject)
    })

    expect(result).toContain("101 Switching Protocols")
    expect(result).toContain("ping")
  })

  it("dispatches /api/health to the api backend when configured and falls back to main when omitted", async () => {
    const makeHealthBackend = (owner: string) =>
      http.createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json", "x-owner": owner })
        response.end(JSON.stringify({ status: "ok" }))
      })

    const mainPort = await listen(makeHealthBackend("main"))
    const blogPort = await listen(makeHealthBackend("blog"))
    const apiPort = await listen(makeHealthBackend("api"))

    const withApi = createZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
        api: { hostname: "127.0.0.1", port: apiPort },
      },
    })
    await withApi.listen()
    closers.push(() => withApi.close())
    const withApiPort = (withApi.server.address() as AddressInfo).port
    const apiRes = await fetch(`http://127.0.0.1:${withApiPort}/api/health`)
    expect(apiRes.status).toBe(200)
    expect(apiRes.headers.get("x-owner")).toBe("api")
    await expect(apiRes.json()).resolves.toEqual({ status: "ok" })

    const withoutApi = createZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
    })
    await withoutApi.listen()
    closers.push(() => withoutApi.close())
    const withoutApiPort = (withoutApi.server.address() as AddressInfo).port
    const fallbackRes = await fetch(`http://127.0.0.1:${withoutApiPort}/api/health`)
    expect(fallbackRes.status).toBe(200)
    expect(fallbackRes.headers.get("x-owner")).toBe("main")
  })

  it("dispatches method-aware attachment reads and uploads, /api/ws/token, and WebSocket upgrades to api", async () => {
    const makeOwnerBackend = (owner: string) => {
      const server = http.createServer((request, response) => {
        response.writeHead(200, { "content-type": "application/json", "x-owner": owner })
        response.end(JSON.stringify({ owner, method: request.method, url: request.url }))
      })
      server.on("upgrade", (request, socket, head) => {
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Owner: ${owner}\r\nX-Path: ${request.url}\r\n\r\n`,
        )
        if (head.length > 0) socket.write(head)
        socket.pipe(socket)
      })
      return server
    }

    const mainPort = await listen(makeOwnerBackend("main"))
    const blogPort = await listen(makeOwnerBackend("blog"))
    const apiPort = await listen(makeOwnerBackend("api"))
    const ingress = createZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
        api: { hostname: "127.0.0.1", port: apiPort },
      },
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const getAttachment = await fetch(`http://127.0.0.1:${ingressPort}/api/community/channels/c1/attachments/a1`)
    expect(getAttachment.headers.get("x-owner")).toBe("api")

    const getThumbnail = await fetch(`http://127.0.0.1:${ingressPort}/api/community/channels/c1/attachments/a1/thumbnail`)
    expect(getThumbnail.headers.get("x-owner")).toBe("api")

    const postAttachment = await fetch(`http://127.0.0.1:${ingressPort}/api/community/channels/c1/attachments`, {
      method: "POST",
    })
    expect(postAttachment.headers.get("x-owner")).toBe("api")

    const legacyDaemon = await fetch(`http://127.0.0.1:${ingressPort}/api/daemon/heartbeat`, {
      method: "POST",
    })
    expect(legacyDaemon.headers.get("x-owner")).toBe("api")

    const latestDaemon = await fetch(`http://127.0.0.1:${ingressPort}/api/daemon/latest-version`)
    expect(latestDaemon.headers.get("x-owner")).toBe("api")

    const wsToken = await fetch(`http://127.0.0.1:${ingressPort}/api/ws/token`)
    expect(wsToken.headers.get("x-owner")).toBe("api")

    const wsUpgrade = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ingressPort })
      let received = ""
      socket.setTimeout(2_000, () => reject(new Error("ws upgrade timed out")))
      socket.on("connect", () => {
        socket.write(
          `GET /api/ws/user?userId=u1 HTTP/1.1\r\nHost: 127.0.0.1:${ingressPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello`,
        )
      })
      socket.on("data", (chunk) => {
        received += chunk.toString()
        if (received.includes("hello")) {
          socket.end()
          resolve(received)
        }
      })
      socket.on("error", reject)
    })
    expect(wsUpgrade).toContain("101 Switching Protocols")
    expect(wsUpgrade).toContain("X-Owner: api")
    expect(wsUpgrade).toContain("X-Path: /api/ws/user?userId=u1")
  })

  it("supports shared-port single-runtime api dispatch via header while stripping client-supplied zone headers", async () => {
    const shared = http.createServer((request, response) => {
      const zone = request.headers[DEV_ZONE_HEADER] ?? "main"
      response.writeHead(200, { "content-type": "application/json", "x-resolved-zone": String(zone) })
      response.end(JSON.stringify({ zone, url: request.url }))
    })
    shared.on("upgrade", (request, socket, head) => {
      const zone = request.headers[DEV_ZONE_HEADER] ?? "main"
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Resolved-Zone: ${zone}\r\n\r\n`,
      )
      if (head.length > 0) socket.write(head)
      socket.pipe(socket)
    })

    const sharedPort = await listen(shared)
    const blogPort = await listen(http.createServer())
    const ingress = createZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: sharedPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
        api: { hostname: "127.0.0.1", port: sharedPort, headers: { [DEV_ZONE_HEADER]: "api" } },
      },
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const apiRes = await fetch(`http://127.0.0.1:${ingressPort}/api/health`)
    expect(apiRes.headers.get("x-resolved-zone")).toBe("api")

    // A client attempting to spoof the internal dev-zone header on a main route must be stripped.
    const spoofedMain = await fetch(`http://127.0.0.1:${ingressPort}/api/community/bots/b1`, {
      method: "GET",
      headers: { [DEV_ZONE_HEADER]: "api" },
    })
    expect(spoofedMain.headers.get("x-resolved-zone")).toBe("main")

    const wsUpgrade = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ingressPort })
      let received = ""
      socket.setTimeout(2_000, () => reject(new Error("shared-port ws upgrade timed out")))
      socket.on("connect", () => {
        socket.write(
          `GET /api/ws/user?userId=u2 HTTP/1.1\r\nHost: 127.0.0.1:${ingressPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nping`,
        )
      })
      socket.on("data", (chunk) => {
        received += chunk.toString()
        if (received.includes("ping")) {
          socket.end()
          resolve(received)
        }
      })
      socket.on("error", reject)
    })
    expect(wsUpgrade).toContain("101 Switching Protocols")
    expect(wsUpgrade).toContain("X-Resolved-Zone: api")
  })

  it("shifts backend ports deterministically by port offset", () => {
    expect(parsePortOffset()).toBe(0)
    expect(parsePortOffset("200")).toBe(200)
    expect(() => parsePortOffset("-5")).toThrow("Invalid E2E port offset")
    expect(resolveZoneBackends(200)).toEqual({
      main: { hostname: "127.0.0.1", port: 3201 },
      blog: { hostname: "127.0.0.1", port: 3202 },
      api: { hostname: "127.0.0.1", port: 8991 },
    })
  })
})

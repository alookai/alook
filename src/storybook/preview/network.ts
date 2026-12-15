import { http, HttpResponse, passthrough } from "msw"
import { setupWorker } from "msw/browser"
import { readHandlers } from "./read-handlers"
import { communityJson, communityError } from "./community-response"

export const previewNetworkHandlers = [
  http.get("*/api/auth/get-session", () => HttpResponse.json(null)),
  http.get("*/api/auth/config", () => HttpResponse.json({ isProd: false, appleEnabled: true })),
  http.get("*/api/releases/catalog", () => HttpResponse.json({ installers: [], unavailable: true })),
  http.get("*/api/community/invites/storybook-preview/info", () => communityJson({ serverId: "demo-studio", serverName: "Studio", serverIcon: null, serverDescription: "A local preview with people and agents.", memberCount: 3, memberPreview: [{ id: "demo-alli", avatar: "avatar:beam:demo-alli" }], inviter: { id: "demo-gus", name: "Gus", avatar: "/landing/people/lin.webp" } })),
  http.get("*/api/community/invites/storybook-ai-builders/info", () => communityJson({ serverId: "demo-ai-builders", serverName: "AI Builders", serverIcon: null, serverDescription: "Hands-on AI community across Singapore, Tokyo, Seoul, and San Francisco.", serverTheme: "ai-builders", memberCount: 1280, memberPreview: [{ id: "demo-gus", avatar: "/landing/people/lin.webp" }, { id: "demo-alli", avatar: "avatar:beam:demo-alli" }, { id: "demo-evan", avatar: "avatar:beam:demo-evan" }], inviter: { id: "demo-gus", name: "Gus", avatar: "/landing/people/lin.webp" } })),
  http.get("*/api/community/invites/storybook-expired/info", () => communityError("not_found", "This invitation has expired.", 410)),
  http.get("*/api/community/invites/storybook-unavailable/info", () => communityError("temporarily_unavailable", "This invitation preview is temporarily unavailable.", 503)),
  http.get("*/api/community/messages/storybook-unavailable", () => communityError("temporarily_unavailable", "This message preview is temporarily unavailable.", 503)),
  http.get("*/api/community/pages/:id/cover", async ({ params, request }) => {
    const id = String(params.id ?? "")
    if (id === "storybook-page-revoked" || id === "storybook-page-nocover") {
      return new HttpResponse(null, { status: 404 })
    }
    const origin = new URL(request.url).origin
    const asset = id.includes("slides") ? "/preview/page-cover-slides.png" : "/preview/page-cover-doc.png"
    const res = await fetch(`${origin}${asset}`)
    if (!res.ok) return new HttpResponse(null, { status: 404 })
    const buffer = await res.arrayBuffer()
    return new HttpResponse(buffer, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "private, no-cache",
      },
    })
  }),
  http.post("*/api/community/pages/storybook-page-revoked/viewer-token", () =>
    communityError("not_found", "This page was deleted or you no longer have access.", 404),
  ),
  http.post("*/api/community/pages/:id/viewer-token", ({ request }) => {
    const origin = new URL(request.url).origin
    return communityJson({
      embedUrl: `${origin}/preview/attachment.html`,
      allowedOrigins: [origin],
      expiresAt: "2026-11-27T14:00:00Z",
      canManageShare: true,
    })
  }),
  http.get("*/api/community/pages/:id/share", () =>
    communityJson({
      canManage: true,
      publicAccess: false,
      shareUrl: null,
    }),
  ),
  http.patch("*/api/community/pages/:id/share", async ({ request }) => {
    const body = await request.json().catch(() => null) as { publicAccess?: boolean } | null
    const publicAccess = Boolean(body?.publicAccess)
    return communityJson({
      canManage: true,
      publicAccess,
      shareUrl: publicAccess ? "https://alook.page/Xk9mP2qR7vW4nL8zA3cF6hJ0bN5tY1uE2dG8sK4wM7p" : null,
    })
  }),
  http.post("*/api/public/pages/:token/viewer-token", ({ request }) => {
    const origin = new URL(request.url).origin
    return HttpResponse.json({
      title: "Q4 Architecture Brief",
      type: "doc",
      embedUrl: `${origin}/preview/attachment.html`,
      allowedOrigins: [origin],
      expiresAt: "2026-11-27T14:00:00Z",
    })
  }),
  ...readHandlers,
  http.all("*", ({ request }) => {
    const path = new URL(request.url).pathname
    if (!path.startsWith("/api/")) return passthrough()
    console.error(`[Storybook fixture missing] ${request.method} ${path}`)
    const message = `No local fixture for ${request.method} ${path}`
    return path.startsWith("/api/community/") ? communityError("temporarily_unavailable", message, 501) : HttpResponse.json({ error: message }, { status: 501 })
  }),
]

export async function startPreviewNetwork() {
  const worker = setupWorker()
  await worker.start({ quiet: true, onUnhandledFrame: "bypass" })
  return worker
}

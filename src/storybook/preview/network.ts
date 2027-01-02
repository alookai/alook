import { http, HttpResponse, passthrough } from "msw"
import { setupWorker } from "msw/browser"
import { readHandlers } from "./read-handlers"
import { communityJson, communityError } from "./community-response"

export const previewNetworkHandlers = [
  http.get("*/api/auth/get-session", () => HttpResponse.json(null)),
  http.get("*/api/auth/config", () => HttpResponse.json({ isProd: false, appleEnabled: true })),
  http.get("*/api/releases/catalog", () => HttpResponse.json({ installers: [], unavailable: true })),
  http.get("*/api/community/invites/storybook-preview/info", () => communityJson({ serverId: "demo-studio", serverName: "Studio", serverIcon: null, serverDescription: "A local preview with people and agents.", memberCount: 3, memberPreview: [{ id: "demo-alli", avatar: "avatar:beam:demo-alli" }], inviter: { id: "demo-gus", name: "Gus", avatar: "/landing/people/lin.webp" } })),
  http.get("*/api/community/invites/storybook-expired/info", () => communityError("not_found", "This invitation has expired.", 410)),
  http.get("*/api/community/invites/storybook-unavailable/info", () => communityError("temporarily_unavailable", "This invitation preview is temporarily unavailable.", 503)),
  http.get("*/api/community/messages/storybook-unavailable", () => communityError("temporarily_unavailable", "This message preview is temporarily unavailable.", 503)),
  http.get("*/api/community/pages/:id/cover", async ({ params, request }) => {
    const id = String(params.id ?? "")
    if (
      id === "storybook-page-revoked"
      || id === "storybook-page-nocover"
      || id === "storybook-page-slides-nocover"
      || id === "storybook-game-nocover"
    ) {
      return new HttpResponse(null, { status: 404 })
    }
    if (id === "storybook-game-cover") {
      const svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" fill="none">',
        '<defs><linearGradient id="bg" x1="0" y1="0" x2="640" y2="400" gradientUnits="userSpaceOnUse">',
        '<stop offset="0%" stop-color="#13192e"/><stop offset="100%" stop-color="#0a0e1b"/></linearGradient>',
        '<radialGradient id="glow" cx="0.58" cy="0.44" r="0.5">',
        '<stop offset="0%" stop-color="#5b7cff" stop-opacity="0.34"/>',
        '<stop offset="100%" stop-color="#5b7cff" stop-opacity="0"/></radialGradient></defs>',
        '<rect width="640" height="400" fill="url(#bg)"/><rect width="640" height="400" fill="url(#glow)"/>',
        '<g stroke="#ffffff" stroke-opacity="0.06" stroke-width="1">',
        '<line x1="320" y1="36" x2="320" y2="364" stroke-dasharray="8 10" stroke-width="2" stroke-opacity="0.18"/>',
        '<circle cx="320" cy="200" r="64" stroke-opacity="0.14"/></g>',
        '<rect x="44" y="40" width="96" height="24" rx="12" fill="#ffffff" fill-opacity="0.1"/>',
        '<circle cx="60" cy="52" r="4" fill="#6fe0a6"/>',
        '<text x="72" y="56" fill="#eef2ff" font-family="ui-monospace,monospace" ',
        'font-size="11" font-weight="700">2P LIVE</text>',
        '<text x="320" y="60" text-anchor="middle" fill="#eef2ff" font-family="ui-monospace,monospace" ',
        'font-size="22" font-weight="700">04 : 03</text>',
        '<rect x="54" y="138" width="14" height="92" rx="7" fill="#6f8fff"/>',
        '<rect x="572" y="182" width="14" height="92" rx="7" fill="#6fe0a6"/>',
        '<rect x="192" y="96" width="54" height="16" rx="8" fill="#5b7cff" fill-opacity="0.45"/>',
        '<rect x="258" y="96" width="54" height="16" rx="8" fill="#6fe0a6" fill-opacity="0.45"/>',
        '<rect x="328" y="96" width="54" height="16" rx="8" fill="#ff9a6b" fill-opacity="0.5"/>',
        '<rect x="394" y="96" width="54" height="16" rx="8" fill="#5b7cff" fill-opacity="0.45"/>',
        '<path d="M84 184 L298 128 L556 226" stroke="#ff9a6b" stroke-opacity="0.4" ',
        'stroke-width="3" stroke-dasharray="6 8" stroke-linecap="round"/>',
        '<circle cx="372" cy="156" r="18" fill="#ff9a6b" fill-opacity="0.22"/>',
        '<circle cx="372" cy="156" r="10" fill="#ff9a6b"/>',
        '<text x="320" y="346" text-anchor="middle" fill="#9fb0d9" font-family="system-ui,sans-serif" ',
        'font-size="15" font-weight="700" letter-spacing="3">STARLIGHT RALLY</text>',
        '</svg>',
      ].join("")
      return new HttpResponse(svg, {
        status: 200,
        headers: {
          "content-type": "image/svg+xml",
          "cache-control": "private, no-cache",
        },
      })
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
  http.post("*/api/community/pages/:id/viewer-token", ({ params, request }) => {
    const origin = new URL(request.url).origin
    const id = String(params.id ?? "")
    return communityJson({
      embedUrl: `${origin}/preview/attachment.html`,
      allowedOrigins: [origin],
      expiresAt: "2026-11-27T14:00:00Z",
      canManageShare: id !== "storybook-page-readonly",
    })
  }),
  http.get("*/api/community/pages/:id/assets/:name", async ({ params, request }) => {
    const name = String(params.name ?? "")
    if (name !== "custom-bg.png") return new HttpResponse(null, { status: 404 })
    const origin = new URL(request.url).origin
    const res = await fetch(`${origin}/preview/custom-slide-bg.png`)
    if (!res.ok) return new HttpResponse(null, { status: 404 })
    const buffer = await res.arrayBuffer()
    return new HttpResponse(buffer, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=31536000, immutable",
      },
    })
  }),
  http.get("*/api/community/pages/:id/doc", ({ params }) => {
    const id = String(params.id ?? "")
    const isReadonly = id.includes("readonly")
    if (id === "storybook-page-slides-custom-theme") {
      const markdown = [
        "<!-- theme: paper -->",
        "<!-- font: serif -->",
        "<!-- accent: #E0A94F -->",
        "<!-- kicker: Botanical Atelier · Custom theme.css -->",
        "<!-- class: spotlight-hero -->",
        "",
        "# Living Botanical Archive",
        "",
        "Bot-authored `theme.css` overrides palette tokens, loads `./assets/custom-bg.png`, and styles `.spotlight-hero` with zero chrome leak.",
        "",
        "---",
        "",
        "<!-- layout: two-col -->",
        "<!-- kicker: Token Architecture -->",
        "",
        "## Scoped Custom Styling",
        "",
        "### CSS Custom Properties",
        "- `--slide-stage-bg` & `--slide-bg`",
        "- `--slide-ink`, `--slide-muted`, `--slide-accent`",
        "- `--slide-border` & font hooks",
        "",
        "|||",
        "",
        "### Security Boundaries",
        "- Scoped under `[data-slide-scope]`",
        "- `./assets/*` rewritten automatically",
        "- Blocks `@import` & external `url()`",
      ].join("\n")
      const themeCss = [
        ":root {",
        "  --slide-stage-bg: #111c17;",
        "  --slide-bg: #172720;",
        "  --slide-card-bg: #1f342b;",
        "  --slide-ink: #f6efe2;",
        "  --slide-muted: #c8bda9;",
        "  --slide-accent: #e0a94f;",
        "  --slide-border: rgb(224 169 79 / 28%);",
        "}",
        ".alook-slide-card {",
        "  border-color: rgb(224 169 79 / 34%);",
        "  box-shadow: 0 24px 64px rgb(5 12 9 / 48%);",
        "}",
        ".alook-slide-canvas.spotlight-hero {",
        "  background-image:",
        "    linear-gradient(112deg, rgb(14 31 24 / 78%) 0%, rgb(25 46 36 / 52%) 50%, rgb(138 72 44 / 24%) 100%),",
        '    url("./assets/custom-bg.png");',
        "  background-size: cover;",
        "  background-position: center;",
        "  border-left: 6px solid #c9643b;",
        "}",
        ".alook-slide-canvas.spotlight-hero .alook-slide-kicker {",
        "  display: inline-block;",
        "  width: fit-content;",
        "  padding: 5px 12px;",
        "  border-radius: 9999px;",
        "  border: 1px solid rgb(224 169 79 / 44%);",
        "  background: rgb(224 169 79 / 14%);",
        "  color: #f0c26b;",
        "  letter-spacing: 0.14em;",
        "}",
        ".alook-slide-canvas.spotlight-hero .alook-slide-title {",
        "  color: #fbf5e8;",
        "  text-shadow: 0 4px 24px rgb(8 18 14 / 45%);",
        "}",
      ].join("\n")
      return communityJson({
        id,
        type: "slides",
        title: "Living Botanical Archive",
        markdown,
        themeCss,
        etag: "etag_slides_custom_1",
        updatedAt: "2026-12-16T06:00:00.000Z",
        canEdit: true,
        canManageShare: true,
      })
    }
    if (id.includes("slides")) {
      const isAlookDark = id.includes("alook-dark")
      const markdown = [
        ...(isAlookDark ? ["<!-- theme: alook-dark -->"] : []),
        `<!-- kicker: ${isAlookDark ? "Night shift · Dark" : "Alook Studio · Light"} -->`,
        "",
        isAlookDark ? "# Built for *Late-Night* Shipping" : "# Multi-Agent Slides for *Team and Friends*",
        "",
        isAlookDark
          ? "Pure black night canvas, neon-tube blue scatter, and tactile hardware cards crafted for late-night reviews."
          : "Warm grid notebook paper, cut-paper stickers, and physical Technostalgia cards — zero config required.",
        "",
        "---",
        "",
        "<!-- layout: two-col -->",
        "<!-- kicker: Architecture -->",
        "",
        "## One Source, *Two Surfaces*",
        "",
        "### Agent CLI",
        "- `page upload --slides`",
        "- `page asset upload`",
        "- ETag-locked `page write`",
        "",
        "```bash",
        "alook page upload --slides ./deck",
        "```",
        "",
        "|||",
        "",
        "### Human Studio",
        "- Live 16:9 stage editing",
        "- Built-in Alook Light & Dark",
        "- Custom `theme.css` support",
        "- Zero-header public view",
        "",
        "---",
        "",
        "<!-- layout: quote -->",
        "<!-- tone: inverted -->",
        "",
        "> Every pixel earns its place — editable surfaces keep their tools, *readonly views stay pure.*",
        "> — Alook Design System",
      ].join("\n")
      return communityJson({
        id,
        type: "slides",
        title: isAlookDark ? "Built for Late-Night Shipping" : "Multi-Agent Slides",
        markdown,
        etag: isAlookDark ? "etag_slides_dark_1" : "etag_slides_1",
        updatedAt: "2026-12-16T05:00:00.000Z",
        canEdit: !isReadonly,
        canManageShare: !isReadonly,
      })
    }
    if (id === "storybook-page-skill-release-notes") {
      const skillMarkdown = [
        "## Workflow",
        "",
        "Run `scripts/collect_prs.py` against the previous release tag, group user-visible changes, "
          + "and draft plain-language notes.",
        "",
        "- Group items into **Highlights**, **Fixes**, and **Upgrade Notes**.",
        "- Keep each bullet under 18 words with clear user impact.",
        "- Skip internal refactors unless they change config or CLI flags.",
        "",
        "## Output Format",
        "",
        "Return a ready-to-post summary and attach the generated Markdown using `assets/release-template.json`.",
      ].join("\n")
      const skillAst = {
        type: "doc",
        content: [
          { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Workflow" }] },
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Run " },
              { type: "text", text: "scripts/collect_prs.py", marks: [{ type: "code" }] },
              {
                type: "text",
                text: " against the previous release tag, group user-visible changes, and draft plain-language notes.",
              },
            ],
          },
          {
            type: "bulletList",
            content: [
              {
                type: "listItem",
                content: [{
                  type: "paragraph",
                  content: [
                    { type: "text", text: "Group items into " },
                    { type: "text", text: "Highlights", marks: [{ type: "bold" }] },
                    { type: "text", text: ", " },
                    { type: "text", text: "Fixes", marks: [{ type: "bold" }] },
                    { type: "text", text: ", and " },
                    { type: "text", text: "Upgrade Notes", marks: [{ type: "bold" }] },
                    { type: "text", text: "." },
                  ],
                }],
              },
              {
                type: "listItem",
                content: [{
                  type: "paragraph",
                  content: [{ type: "text", text: "Keep each bullet under 18 words with clear user impact." }],
                }],
              },
              {
                type: "listItem",
                content: [{
                  type: "paragraph",
                  content: [{ type: "text", text: "Skip internal refactors unless they change config or CLI flags." }],
                }],
              },
            ],
          },
          { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Output Format" }] },
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Return a ready-to-post summary and attach the generated Markdown using " },
              { type: "text", text: "assets/release-template.json", marks: [{ type: "code" }] },
              { type: "text", text: "." },
            ],
          },
        ],
      }
      return communityJson({
        id,
        type: "skill",
        title: "Release Notes Helper",
        markdown: skillMarkdown,
        doc: skillAst,
        headings: [
          { id: "workflow", level: 2, text: "Workflow" },
          { id: "output-format", level: 2, text: "Output Format" },
        ],
        skillMeta: {
          name: "release-notes-helper",
          description:
            "Drafts crisp weekly release notes from merged PRs, grouping highlights, fixes, and upgrade steps.",
        },
        etag: "etag_skill_release_notes_1",
        updatedAt: "2027-01-01T14:20:00.000Z",
        canEdit: !isReadonly,
        canManageShare: !isReadonly,
      })
    }
    if (id === "storybook-page-dashboard") {
      const dashboardJson = JSON.stringify({
        description: "Weekly revenue, team retention, and regional pipeline health across core markets.",
        filters: [
          { id: "region", label: "Region", field: "region", type: "select" },
          { id: "search", label: "Search regions…", type: "search" },
        ],
        datasets: {
          quarterly: {
            asOf: "Dec 26 · 13:15 UTC",
            columns: [
              { key: "quarter", label: "Quarter", type: "text" },
              { key: "region", label: "Region", type: "text" },
              { key: "mrr", label: "Total MRR", type: "currency", currency: "USD" },
              { key: "target", label: "Target", type: "currency", currency: "USD" },
              { key: "teams", label: "Active Teams", type: "number" },
              { key: "churn", label: "Churn Rate", type: "percent" },
            ],
            rows: [
              ["Q3 26", "North America", 107200, 110000, 715, 2.1],
              ["Q3 26", "Europe", 53400, 56000, 390, 2.0],
              ["Q4 26", "North America", 124200, 120000, 830, 1.7],
              ["Q4 26", "Europe", 62700, 65000, 455, 1.8],
            ],
          },
        },
        widgets: [
          {
            id: "kpi-mrr",
            type: "metric",
            title: "Total MRR",
            dataset: "quarterly",
            value: "mrr",
            compareBy: "quarter",
          },
          {
            id: "kpi-teams",
            type: "metric",
            title: "Active Teams",
            dataset: "quarterly",
            value: "teams",
            compareBy: "quarter",
          },
          {
            id: "kpi-churn",
            type: "metric",
            title: "Monthly Churn",
            dataset: "quarterly",
            value: "churn",
            compareBy: "quarter",
            aggregate: "avg",
            higherIsBetter: false,
          },
          {
            id: "chart-goals",
            type: "progress",
            title: "Q4 Goal Attainment",
            dataset: "quarterly",
            x: "region",
            value: "mrr",
            target: "target",
          },
        ],
      })
      return communityJson({
        id,
        type: "dashboard",
        title: "Q4 Product Pulse",
        markdown: dashboardJson,
        etag: "etag_dashboard_1",
        updatedAt: "2026-12-26T13:15:00.000Z",
        canEdit: false,
        canManageShare: true,
      })
    }
    const docMarkdown = [
      "# Alook In-House Docs Spec",
      "",
      "Plain Markdown stored in R2 with zero-hydration editorial reading and ETag optimistic locking.",
      "",
      "> [!NOTE]",
      "> Readonly Docs hide the top header bar completely for distraction-free reading.",
      "",
      "## Architecture",
      "",
      "Direct R2 storage keeps read latency under 500ms without Durable Objects.",
      "",
      "## Permissions",
      "",
      "Editable surfaces keep their top bar; readonly surfaces show only a discreet corner close control.",
      "",
      "## Verification",
      "",
      "Covered by unit, API, DOM, and real-browser visual checks.",
    ].join("\n")
    const docAst = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Plain Markdown stored in R2 with zero-hydration editorial reading and ETag optimistic locking." }] },
        { type: "callout", attrs: { variant: "note" }, content: [{ type: "paragraph", content: [{ type: "text", text: "Readonly Docs hide the top header bar completely for distraction-free reading." }] }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Architecture" }] },
        { type: "paragraph", content: [{ type: "text", text: "Direct R2 storage keeps read latency under 500ms without Durable Objects." }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Permissions" }] },
        { type: "paragraph", content: [{ type: "text", text: "Editable surfaces keep their top bar; readonly surfaces show only a discreet corner close control." }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Verification" }] },
        { type: "paragraph", content: [{ type: "text", text: "Covered by unit, API, DOM, and real-browser visual checks." }] },
      ],
    }
    const docHeadings = [
      { id: "architecture", level: 2, text: "Architecture" },
      { id: "permissions", level: 2, text: "Permissions" },
      { id: "verification", level: 2, text: "Verification" },
    ]
    const docTitle = id === "storybook-page-doc-long-title"
      ? "Alook Employee Avatar — Production Prompt Spec"
      : "Alook In-House Docs Spec"
    return communityJson({
      id,
      type: "docs",
      title: docTitle,
      markdown: docMarkdown,
      doc: docAst,
      headings: docHeadings,
      etag: "etag_doc_1",
      updatedAt: "2026-12-16T05:00:00.000Z",
      canEdit: !isReadonly,
      canManageShare: !isReadonly,
    })
  }),
  http.put("*/api/community/pages/:id/doc", async ({ params, request }) => {
    const id = String(params.id ?? "")
    const body = await request.json().catch(() => ({})) as { markdown?: string; title?: string }
    return communityJson({
      id,
      type: id.includes("slides") ? "slides" : "docs",
      title: body.title ?? (id.includes("slides") ? "Design System Review" : "Alook In-House Docs Spec"),
      markdown: body.markdown ?? "",
      etag: "etag_saved_2",
      updatedAt: "2026-12-16T05:10:00.000Z",
      canEdit: true,
      canManageShare: true,
    })
  }),
  http.post("*/api/community/pages/:id/assets", ({ params }) => {
    const id = String(params.id ?? "")
    return communityJson({
      path: "./assets/demo001.png",
      name: "demo001.png",
      contentType: "image/png",
      size: 1024,
      url: `/api/community/pages/${id}/assets/demo001.png`,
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
  http.post("*/api/analytics/events", () => new HttpResponse(null, { status: 204 })),
  http.post("*/api/client-errors", () => new HttpResponse(null, { status: 204 })),
  http.get("*/api/community/memes", () => communityJson({ memes: [] })),
  http.get("*/api/community/memes/builtin/:slug", () =>
    new HttpResponse('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320"/>', {
      headers: {
        "content-type": "image/svg+xml",
        "cache-control": "public, max-age=31536000, immutable",
      },
    }),
  ),
  http.get("*/api/public/theme-packs", () => HttpResponse.json({ packs: [] })),
  http.get("*/api/public/theme-packs/assets/:packId/:file", () => passthrough()),
  http.get("*/api/public/spotlights", () =>
    HttpResponse.json({ schemaVersion: 1, activeSpotlights: [], latestSpotlight: null }),
  ),
  http.get("*/api/public/spotlights/assets/:spotlightId/:file", () => passthrough()),
  http.get("*/api/community/users/me/spotlights", () =>
    communityJson({ dismissedIds: [], accountCreatedAt: null, hasSentMessage: false }),
  ),
  http.post("*/api/community/users/me/spotlights/:spotlightId/dismiss", () =>
    communityJson({ ok: true }),
  ),
  http.get("*/api/community/platform/user-feedback/latest-reply", () =>
    communityJson({ reply: null }),
  ),
  http.post("*/api/community/platform/user-feedback/reply-state", () =>
    communityJson({ ok: true, updated: true }),
  ),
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

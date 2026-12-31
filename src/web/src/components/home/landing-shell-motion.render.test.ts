import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import {
  LandingMobileChatMotion,
  LandingShellMotion,
  landingChannelTreeScopeKey,
} from "./landing-shell-motion"
import { MOTION_DMS } from "./landing-shell-motion-data"
import { sceneSnapshot, SCENE_MAX_BEAT, type LandingScene } from "./landing-shell-motion-timeline"
import LandingTier1Scene from "./landing-tier1-scenes"
import { tid } from "@/lib/community/testids"

vi.mock("./landing-shell-motion.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))

const ALL_SCENES: LandingScene[] = [
  "server",
  "machine",
  "provider",
  "spaces",
  "identity",
  "continuity",
]

const CHANNEL_SCENES: LandingScene[] = ["server", "spaces", "identity", "continuity"]

function channelHeader(markup: string) {
  const headers = markup.match(/<header role="banner"[\s\S]*?<\/header>/g) ?? []
  return headers.find((header) => header.includes('viewBox="7 0 14 24"'))
}

describe("landing community preview rendering", () => {
  it("keeps the connected Machines list free of an invented bot row", () => {
    const markup = renderToStaticMarkup(
      createElement(LandingShellMotion, { scene: "machine", beat: SCENE_MAX_BEAT.machine }),
    )
    expect(markup).toContain("Gus’s MacBook Pro")
    expect(markup).toContain('data-motion-target="machine"')
    expect(markup).not.toContain("Born on")
    expect(markup).not.toContain('data-motion-target="born-bot"')
    expect(markup).not.toContain('data-testid="community-bot-card')
  })

  it.each(ALL_SCENES)("keeps one actual %s UserBar and RailStatusDock in the full-shell scene", (scene) => {
    const full = renderToStaticMarkup(createElement(LandingShellMotion, { scene, beat: SCENE_MAX_BEAT[scene] }))
    expect(full.match(new RegExp(`data-testid="${tid.userBar}"`, "g"))).toHaveLength(1)
    expect(full).toContain(`data-testid="${tid.userSettingsOpen}"`)
    expect(full).toContain(`data-testid="${tid.inboxTrigger}"`)
    expect(full).toContain('data-slot="community-rail-status-dock"')
    expect(full).toContain('data-slot="rail-tasks-glyph"')
    expect(full).not.toContain(`data-testid="${tid.daemonUpdateBadge}"`)
  })

  it("uses explicit identities for every Channel Tree fixture dataset", () => {
    expect(landingChannelTreeScopeKey({ scene: "server", room: null, overviewDetails: false }))
      .toBe("landing:root:default")
    expect(landingChannelTreeScopeKey({ scene: "server", room: null, overviewDetails: true }))
      .toBe("landing:root:overview-work")
    expect(landingChannelTreeScopeKey({ scene: "spaces", room: "life", overviewDetails: false }))
      .toBe("landing:space:life")
    expect(landingChannelTreeScopeKey({ scene: "continuity", room: "life", overviewDetails: false }))
      .toBe("landing:continuity:life")
  })

  it.each([
    ["server", 0, false, "landing:root:default", "general"],
    ["server", 0, true, "landing:root:overview-work", "work-general"],
    ["spaces", SCENE_MAX_BEAT.spaces, false, "landing:space:play", "play-lobby"],
    ["continuity", SCENE_MAX_BEAT.continuity, false, "landing:continuity:life", "continuity-family"],
  ] as const)(
    "renders the first %s dataset frame from %s without rows from another scope",
    (scene, beat, overviewDetails, scopeKey, rowId) => {
      const markup = renderToStaticMarkup(createElement(LandingShellMotion, {
        scene,
        beat,
        overviewDetails,
      }))

      expect(markup).toContain(`data-community-channel-tree-scope="${scopeKey}"`)
      expect(markup).toContain(`data-testid="community-channel-row-${rowId}"`)
    },
  )

  it.each([
    ["server", "The headline is hard to read on my phone"],
    ["machine", "Machines"],
    ["identity", "Maya"],
    ["continuity", "Saturday at six works"],
  ] as const)("renders the complete %s scene with its original camera", (scene, content) => {
    const markup = renderToStaticMarkup(createElement(LandingShellMotion, { scene, beat: SCENE_MAX_BEAT[scene] }))
    expect(markup).toContain(content)
    expect(markup).toContain("data-camera-scale")
    expect(markup).not.toContain("Unknown")
  })

  it.each(ALL_SCENES)("renders the final %s scene without unresolved fixture identities", (scene) => {
    const markup = renderToStaticMarkup(createElement(LandingShellMotion, {
      scene,
      beat: SCENE_MAX_BEAT[scene],
    }))

    expect(markup).not.toContain("Unknown")
  })

  it.each(CHANNEL_SCENES)("matches the real Text header in the %s scene", (scene) => {
    const markup = renderToStaticMarkup(createElement(LandingShellMotion, {
      scene,
      beat: SCENE_MAX_BEAT[scene],
    }))
    const header = channelHeader(markup)

    expect(header).toBeDefined()
    expect(header).not.toMatch(/aria-label="(?:Gus|Studio|Home|Game Night)"/)
  })

  it("uses the shared mobile Back control and isolated fixture identities", () => {
    const markup = renderToStaticMarkup(createElement(LandingMobileChatMotion, {
      beat: SCENE_MAX_BEAT.server,
    }))
    const header = channelHeader(markup)

    expect(markup).not.toContain("Unknown")
    expect(header).toBeDefined()
    expect(header).toContain('aria-label="Back"')
    expect(header).toMatch(/class="[^"]*size-11[^"]*"/)
    expect(header).not.toContain('aria-label="Gus"')
  })

  it("keeps true mobile header geometry when embedded in a desktop preview", () => {
    const markup = renderToStaticMarkup(createElement(LandingMobileChatMotion, {
      beat: SCENE_MAX_BEAT.server,
    }))
    const header = channelHeader(markup)
    const back = header?.match(/<button[^>]*aria-label="Back"[^>]*>/)?.[0]

    expect(back).toBeDefined()
    expect(back).toContain("size-11")
    expect(back).not.toContain("sm:size-7")
    expect(back).not.toContain("sm:ml-0")
    expect(back).not.toContain("sm:hidden")
    expect(header).not.toContain("sm:ml-1")
  })
})

describe("landing human portraits", () => {
  it.each(["server", "continuity", "spaces"] as const)("uses a photo for the owner in %s", (scene) => {
    const markup = renderToStaticMarkup(createElement(LandingShellMotion, { scene, beat: SCENE_MAX_BEAT[scene] }))
    expect(markup).toContain('data-avatar-kind="photo"')
    expect(markup).toContain('data-avatar-kind="beam"')
  })
})

describe("human teammates replying to Alli", () => {
  it.each([["server", 6, 4], ["continuity", 9, 2], ["continuity", 14, 2]] as const)(
    "renders human reply portraits in %s at beat %s",
    (scene, beat, expectedPhotos) => {
      const markup = renderToStaticMarkup(createElement(LandingShellMotion, { scene, beat }))
      expect(markup.match(/data-avatar-kind="photo"/g)?.length).toBeGreaterThanOrEqual(expectedPhotos)
      expect(markup).toContain('data-avatar-kind="beam"')
    },
  )
})

describe("composer-to-message continuity", () => {
  it.each([["server", 1, 2], ["provider", 6, 7], ["continuity", 1, 2]] as const)(
    "posts the same text typed in %s",
    (scene, typingBeat, postedBeat) => {
      const draft = sceneSnapshot(scene, typingBeat).composerText
      expect(draft.length).toBeGreaterThan(0)
      const typing = renderToStaticMarkup(createElement(LandingShellMotion, { scene, beat: typingBeat }))
      const posted = renderToStaticMarkup(createElement(LandingShellMotion, { scene, beat: postedBeat }))
      expect(typing).toContain(draft)
      expect(posted).toContain(draft)
      expect(sceneSnapshot(scene, postedBeat).composerText).toBe("")
    },
  )
  it("uses the same request on the embedded phone", () => {
    const draft = sceneSnapshot("server", 1).composerText
    expect(renderToStaticMarkup(createElement(LandingMobileChatMotion, { beat: 1 }))).toContain(draft)
    expect(renderToStaticMarkup(createElement(LandingMobileChatMotion, { beat: 2 }))).toContain(draft)
  })

  it("renders unread message previews and inline reply in the continuity mock inbox", () => {
    const workInbox = renderToStaticMarkup(createElement(LandingShellMotion, { scene: "continuity", beat: 6 }))
    expect(workInbox).toContain('data-slot="inbox-deck-card"')
    expect(workInbox).toContain('data-slot="inbox-card-messages"')
    expect(workInbox).toContain("Yes. The headline is clearer.")
    expect(workInbox).toContain('data-slot="inbox-reply-composer"')
    expect(workInbox).toContain('data-placeholder="Reply in /frontend-design…"')
    expect(workInbox).not.toContain("No unread messages")

    const lifeInbox = renderToStaticMarkup(createElement(LandingShellMotion, { scene: "continuity", beat: 11 }))
    expect(lifeInbox).toContain("Saturday at six works.")
    expect(lifeInbox).toContain('data-slot="inbox-reply-composer"')
    expect(lifeInbox).toContain('data-placeholder="Reply in /family…"')
    expect(lifeInbox).not.toContain("No unread messages")
  })

  it("renders the pending Invite action before beat 6 in the spaces scene", () => {
    const inviteOpen = renderToStaticMarkup(createElement(LandingShellMotion, { scene: "spaces", beat: 5 }))
    expect(inviteOpen).toContain('data-motion-target="invite-maya"')
    expect(inviteOpen).toContain(">Invite<")
    expect(inviteOpen).not.toContain(">Invited<")
  })

  it("marks tier-1 landing demo scenes translate=no and renders schedule fixtures", () => {
    const schedulesHtml = renderToStaticMarkup(
      createElement(LandingTier1Scene, {
        scene: "schedules",
        snapshot: sceneSnapshot("schedules", 4),
        dm: MOTION_DMS[0],
        composer: createElement("div"),
        renderSheet: (_label, _open, children) => createElement("div", null, children),
      }),
    )
    expect(schedulesHtml).toContain('translate="no"')
    expect(schedulesHtml).toContain("Overnight PR &amp; mobile QA summary")

    const automationShell = renderToStaticMarkup(
      createElement(LandingShellMotion, { scene: "automation", beat: 1 }),
    )
    expect(automationShell).toContain('translate="no"')

    const automationHtml = renderToStaticMarkup(
      createElement(LandingTier1Scene, {
        scene: "automation",
        snapshot: sceneSnapshot("automation", 4),
        dm: MOTION_DMS[0],
        composer: createElement("div"),
        renderSheet: (_label, _open, children) => createElement("div", null, children),
      }),
    )
    expect(automationHtml).toContain('translate="no"')
  })
})

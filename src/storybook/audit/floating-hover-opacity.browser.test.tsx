import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import type { CSSProperties } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cdp, userEvent } from "vitest/browser"
import festiveLights from "@/components/brand/festive-lights.module.css"
import technostalgia from "@/components/brand/technostalgia-community"
import { ChannelPinnedBar } from "@/components/community/channels/channel-pinned-bar"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { Msg } from "@/lib/community/models/message"
import { parseCssColorToOklch } from "./theme-parity-audit"

const DYNAMIC_PARTNER_LIGHT_TOKENS: CSSProperties = {
  "--background": "#faf8f5",
  "--foreground": "#17161a",
  "--card": "#ffffff",
  "--card-foreground": "#17161a",
  "--popover": "#ffffff",
  "--popover-foreground": "#17161a",
  "--secondary": "#ede8df",
  "--muted": "#ede8df",
  "--muted-foreground": "#595560",
  "--accent": "#f3e6e2",
  "--border": "#ddd6cb",
  "--sidebar": "#f3efe7",
} as CSSProperties

const DYNAMIC_PARTNER_DARK_TOKENS: CSSProperties = {
  "--background": "#111115",
  "--foreground": "#f4f1ec",
  "--card": "#18181e",
  "--card-foreground": "#f4f1ec",
  "--popover": "#18181e",
  "--popover-foreground": "#f4f1ec",
  "--secondary": "#22222a",
  "--muted": "#22222a",
  "--muted-foreground": "#a6a2ad",
  "--accent": "#292124",
  "--border": "#2c2c35",
  "--sidebar": "#0d0d11",
} as CSSProperties

vi.mock("@/lib/community-db/projections", () => ({
  useCanonicalIdentitiesByUserId: () => new Map([
    ["demo-gus", { id: "demo-gus", name: "Gus", avatar: "G" }],
  ]),
}))

vi.mock("@/components/community/messages/markdown/message-body", () => ({
  MessageBody: () => null,
}))

vi.mock("@/components/community/messages/message-embed-list", () => ({
  MessageEmbedList: () => null,
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: vi.fn(),
}))

const SAMPLE_PIN: Msg = {
  id: "pin-hover-1",
  type: "chat",
  seq: 1,
  authorId: "demo-gus",
  authorName: "Gus",
  content: "Verify opaque hover background over scrolled channel messages.",
  createdAt: "2026-12-30T00:00:00.000Z",
}

const THEME_SCOPES: ReadonlyArray<{
  id: string
  className?: string
  mode: "light" | "dark"
  tnMode?: "light" | "dark"
  style?: CSSProperties
}> = [
  { id: "clean-light", mode: "light" },
  {
    id: "clean-dark-palette-accent",
    mode: "dark",
    style: { "--accent": "rgb(91 124 255 / 18%)" } as CSSProperties,
  },
  { id: "technostalgia-light", className: technostalgia.theme, mode: "light", tnMode: "light" },
  { id: "technostalgia-dark", className: technostalgia.theme, mode: "dark", tnMode: "dark" },
  { id: "festive-lights-light", className: festiveLights.theme, mode: "light" },
  { id: "festive-lights-dark", className: festiveLights.theme, mode: "dark" },
  {
    id: "dynamic-partner-light",
    mode: "light",
    style: DYNAMIC_PARTNER_LIGHT_TOKENS,
  },
  {
    id: "dynamic-partner-dark",
    mode: "dark",
    style: DYNAMIC_PARTNER_DARK_TOKENS,
  },
]

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null
let activeFreezeStyle: HTMLStyleElement | null = null

function settleFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve())
    })
  })
}

beforeEach(async () => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false })
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [
      { name: "hover", value: "hover" },
      { name: "pointer", value: "fine" },
    ],
  })
  activeFreezeStyle = document.createElement("style")
  activeFreezeStyle.textContent = "*, *::before, *::after { transition-duration: 0s !important; }"
  document.head.appendChild(activeFreezeStyle)
})

afterEach(async () => {
  activeRoot?.unmount()
  activeRoot = null
  activeHost?.remove()
  activeHost = null
  activeFreezeStyle?.remove()
  activeFreezeStyle = null
  await cdp().send("Emulation.setEmulatedMedia", { features: [] })
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true })
})

describe("Floating ChannelPinnedBar computed hover opacity", () => {
  it("keeps hover backgroundColor 100% opaque (alpha === 1) across Light, Dark, Technostalgia, Seasonal, and Partner themes", async () => {
    const host = document.createElement("div")
    host.style.width = "360px"
    host.style.padding = "8px"
    document.body.appendChild(host)
    activeHost = host

    const root = createRoot(host)
    activeRoot = root

    for (const scope of THEME_SCOPES) {
      document.documentElement.classList.toggle("dark", scope.mode === "dark")
      document.documentElement.classList.toggle("light", scope.mode === "light")
      document.documentElement.setAttribute("data-theme-mode", scope.mode)
      document.documentElement.setAttribute("data-tn-mode", scope.tnMode ?? scope.mode)

      flushSync(() => {
        root.render(
          <TooltipProvider>
            <div
              data-hover-scope={scope.id}
              data-theme-mode={scope.mode}
              data-tn-mode={scope.tnMode}
              style={scope.style}
              className={`${scope.className ?? ""} relative h-24 w-full overflow-hidden rounded-xl border border-border bg-background text-foreground`}
            >
              <ChannelPinnedBar pinned={[SAMPLE_PIN]} open={false} onOpenChange={vi.fn()} />
            </div>
          </TooltipProvider>,
        )
      })
      await settleFrames()

      const bar = host.querySelector<HTMLElement>('[data-slot="channel-pinned-bar"]')!
      expect(bar, `${scope.id}: bar should mount`).not.toBeNull()

      const restBg = getComputedStyle(bar).backgroundColor
      const restColor = parseCssColorToOklch(restBg)
      expect(restColor, `${scope.id}: restBg=${restBg}`).not.toBeNull()
      expect(restColor!.alpha, `${scope.id}: rest alpha (${restBg})`).toBe(1)

      await userEvent.hover(bar)
      await settleFrames()

      const hoverBg = getComputedStyle(bar).backgroundColor
      const hoverColor = parseCssColorToOklch(hoverBg)
      expect(hoverBg, `${scope.id}: hover must visually change from rest`).not.toBe(restBg)
      expect(hoverColor, `${scope.id}: hoverBg=${hoverBg}`).not.toBeNull()
      expect(hoverColor!.alpha, `${scope.id}: hover alpha must be 1 (${hoverBg})`).toBe(1)

      await userEvent.unhover(bar)
      await settleFrames()
    }
  })
})

import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { SRC_ROOT } from "./ts-scan-utils"

const WEB_ROOT = path.resolve(SRC_ROOT, "..")

function readWebFile(relFromSrc: string): string {
  return readFileSync(path.join(SRC_ROOT, relFromSrc), "utf8")
}

function readFromWebRoot(relFromWebRoot: string): string {
  return readFileSync(path.join(WEB_ROOT, relFromWebRoot), "utf8")
}

describe("readability, typography, and proximity contracts", () => {
  it("keeps SheetTitle and DialogTitle leading >= 1.35 to prevent descender clipping at 125%", () => {
    const tnCommunity = readWebFile("components/brand/technostalgia-community.css")
    const titleBlock = tnCommunity.match(
      /\[data-slot="dialog-title"\][\s\S]*?\[data-slot="sheet-title"\][\s\S]*?\{([\s\S]*?)\}/,
    )
    expect(titleBlock).not.toBeNull()
    const lhMatch = titleBlock![1]!.match(/line-height:\s*([\d.]+)/)
    expect(lhMatch).not.toBeNull()
    expect(Number(lhMatch![1])).toBeGreaterThanOrEqual(1.35)

    const onboarding = readWebFile("components/community/shell/desktop-onboarding-dialog.tsx")
    expect(onboarding).toContain("leading-snug font-semibold tracking-tight")
    expect(onboarding).not.toMatch(/<DialogTitle[^>]*leading-tight/)
  })

  it("keeps Schedule filterPill scalable and mobile nav controls touch-expanded to 44px", () => {
    const scheduleCss = readWebFile("components/community/schedule/schedule.module.css")
    const filterBlock = scheduleCss.match(/\.filterPill\s*\{([\s\S]*?)\}/)
    expect(filterBlock).not.toBeNull()
    expect(filterBlock![1]).not.toMatch(/(?<![a-z-])height:\s*34px\b/)
    expect(filterBlock![1]).toContain("min-height: 2.125rem !important;")
    expect(filterBlock![1]).toContain("height: auto !important;")

    expect(scheduleCss).toContain(".navStep::after")
    expect(scheduleCss).toContain(".todayKey::after")
    expect(scheduleCss).toContain(".monthTrigger::after")
    expect(scheduleCss).toContain("calc((100% - 44px) / 2)")

    const emptyCatalog = readWebFile("components/community/schedule/schedule-empty-catalog.tsx")
    expect(emptyCatalog).toContain("min-h-11")
    expect(emptyCatalog).not.toContain("font-mono")
    expect(emptyCatalog).toContain("tabular-nums")
  })

  it("enforces uniform sans typography on BotCardView and PresenceStatus (no mono/sans mixing)", () => {
    const tnCommunity = readWebFile("components/brand/technostalgia-community.css")
    const presenceBlock = tnCommunity.match(
      /\.alook-tn\s+\[data-slot="presence-status"\]\s*\{([\s\S]*?)\}/,
    )
    expect(presenceBlock).not.toBeNull()
    expect(presenceBlock![1]).not.toContain("font-family")
    expect(presenceBlock![1]).not.toContain("dm-mono")

    const botCard = readWebFile("components/community/bots/bot-card-view.tsx")
    expect(botCard).not.toContain("font-mono")
  })

  it("keeps DM sidebar bot task .meta line-height >= 1.4 for descender clearance", () => {
    const dmTasksCss = readWebFile("components/community/channels/dm/dm-sidebar-bot-tasks.module.css")
    const metaBlock = dmTasksCss.match(/^\.meta\s*\{([\s\S]*?)\}/m)
    expect(metaBlock).not.toBeNull()
    const lhMatch = metaBlock![1]!.match(/line-height:\s*([\d.]+)/)
    expect(lhMatch).not.toBeNull()
    expect(Number(lhMatch![1])).toBeGreaterThanOrEqual(1.4)
  })

  it("forbids hardcoded px font sizes on audited scalable UI and public chrome files", () => {
    const targets = [
      "components/community/schedule/schedule-bot-notice.tsx",
      "components/agents/agents-hub-view.tsx",
      "components/community/settings/create-channel-dialog.tsx",
      "components/community/settings/create-category-dialog.tsx",
      "components/community/settings/category-settings-dialog.tsx",
      "components/layout/public-layout.tsx",
    ]
    for (const rel of targets) {
      const src = readWebFile(rel)
      expect(src, `${rel} should use rem tokens instead of hardcoded px font sizes`).not.toMatch(
        /\btext-\[\d+px\]/,
      )
    }
  })

  it("keeps Blog TOC indicator animation GPU-only (no height transition)", () => {
    const blogCss = readFromWebRoot("blog/src/app/globals.css")
    const tocBlock = blogCss.match(/\.tn-blog-toc-indicator\s*\{([\s\S]*?)\}/)
    expect(tocBlock).not.toBeNull()
    const transitionMatch = tocBlock![1]!.match(/transition:\s*([^;]+);/)
    expect(transitionMatch).not.toBeNull()
    expect(transitionMatch![1]).not.toMatch(/\bheight\b/)
    expect(transitionMatch![1]).toContain("transform")
  })

  it("uses borderless tonal wells, omits non-editorial text-pretty, and avoids redundant separators", () => {
    const onboarding = readWebFile("components/community/shell/desktop-onboarding-dialog.tsx")
    expect(onboarding).not.toContain("border-border/60 bg-muted/20")
    expect(onboarding).toContain("bg-muted/35")

    const machineField = readWebFile("components/community/bots/bot-machine-field.tsx")
    expect(machineField).not.toContain("border-border/50")

    const runtimeFields = readWebFile("components/community/bots/bot-runtime-fields.tsx")
    expect(runtimeFields).not.toContain("border-border/50")

    const tokenChart = readWebFile("components/community/bots/bot-token-usage-chart.tsx")
    const tokenDialogs = readWebFile("components/community/bots/bot-token-usage-dialogs.tsx")
    expect(tokenChart).not.toContain("text-pretty")
    expect(tokenDialogs).not.toContain("text-pretty")

    const statusEditor = readWebFile("components/community/social/status-editor.tsx")
    expect(statusEditor).not.toContain("Separator")
  })
})

import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { RUNNING_PRESETS } from "../../../src/shared/src/community/bot-activity-presets"
import { resolveLiveStatusPhase } from "../../../src/shared/src/community/mobile-live-status"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const EXT_DIR = resolve(REPO_ROOT, "src/desktop/src-tauri/gen/apple/AlookLiveActivityExtension")
const PROJECT_YML = resolve(REPO_ROOT, "src/desktop/src-tauri/gen/apple/project.yml")
const VIEWS_SWIFT = resolve(EXT_DIR, "AlookLiveActivityViews.swift")
const HOME_WIDGET_SWIFT = resolve(EXT_DIR, "AlookHomeWidgetViews.swift")
const FONT_TTF = resolve(EXT_DIR, "Caveat-Bold.ttf")
const ATTRS_SWIFT = resolve(
  REPO_ROOT,
  "src/desktop/src-tauri/plugins/mobile-push/ios/Sources/AlookLiveStatusAttributes.swift",
)
const BRIDGE_SWIFT = resolve(
  REPO_ROOT,
  "src/desktop/src-tauri/plugins/mobile-push/ios/Sources/MobileLiveActivityBridge.swift",
)

function extractSwiftStructBody(source: string, structName: string): string {
  const start = source.indexOf(`struct ${structName}: View`)
  expect(start, `Missing struct ${structName}`).toBeGreaterThan(-1)
  const openBrace = source.indexOf("{", start)
  let depth = 0
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1
    else if (source[i] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(openBrace, i + 1)
    }
  }
  throw new Error(`Unterminated struct ${structName}`)
}

describe("iOS Live Activity redesign contract", () => {
  it("bundles valid Caveat-Bold.ttf and wires UIAppFonts in project.yml", () => {
    expect(existsSync(FONT_TTF), "Caveat-Bold.ttf must be bundled in AlookLiveActivityExtension").toBe(true)
    const fontBytes = readFileSync(FONT_TTF)
    // Standard TrueType sfnt signature: 0x00 0x01 0x00 0x00 and UTF-16BE PostScript name record
    expect([...fontBytes.subarray(0, 4)]).toEqual([0x00, 0x01, 0x00, 0x00])
    const postScriptUtf16Be = Buffer.from("Caveat-Bold", "utf16le").swap16()
    expect(fontBytes.includes(postScriptUtf16Be)).toBe(true)

    const projectYml = readFileSync(PROJECT_YML, "utf8")
    const extStart = projectYml.indexOf("  AlookLiveActivityExtension:")
    expect(extStart).toBeGreaterThan(-1)
    const extBlock = projectYml.slice(extStart)
    expect(extBlock).toContain("- path: AlookLiveActivityExtension/Caveat-Bold.ttf\n        buildPhase: resources")
    expect(extBlock).toContain("UIAppFonts:\n          - Caveat-Bold.ttf")
  })

  it("keeps iOS running status words in exact parity with canonical non-Working RUNNING_PRESETS", () => {
    const expectedWords = RUNNING_PRESETS.map((p) => p.text).filter((text) => text !== "Working")
    expect(expectedWords).toEqual(["Cooking", "Thinking", "Tinkering", "Building", "Crafting"])

    const attrs = readFileSync(ATTRS_SWIFT, "utf8")
    expect(attrs).toContain('public let alookLiveActivityBrandFontName = "Caveat-Bold"')
    for (const word of expectedWords) {
      expect(attrs).toContain(`"${word}"`)
    }
    const wordsArrayMatch = attrs.match(/alookLiveActivityRunningWords:\s*\[String\]\s*=\s*\[([\s\S]*?)\]/)
    expect(wordsArrayMatch).not.toBeNull()
    expect(wordsArrayMatch![1]).not.toContain('"Working"')
  })

  it("enforces decluttered Caveat views, pure combo monolith, zero dividers, zero status dots, and unchanged compact island", () => {
    const views = readFileSync(VIEWS_SWIFT, "utf8")
    const liveActivitySection = views.slice(views.indexOf("private struct AlookLiveTheme"))
    expect(liveActivitySection.length).toBeGreaterThan(200)

    // Zero divider lines, zero corporate/jargon/filler copy in Live Activity views
    expect(liveActivitySection).not.toMatch(/\bDivider\s*\(/)
    expect(liveActivitySection).not.toMatch(/["']Working["']|0 working|Alook combo|All clear|Nothing waiting/i)
    expect(liveActivitySection).toContain(".font(.custom(alookLiveActivityBrandFontName,")
    expect(liveActivitySection).toContain("alookLiveActivityBlockedByYouItems(")

    // Option B left monolith is strictly pure centered LED numeral (no text, no mascot)
    const monolithBody = extractSwiftStructBody(views, "AlookComboMonolithView")
    expect(monolithBody).toContain("AlookComboLedView(")
    expect(monolithBody).not.toContain("Text(")
    expect(monolithBody).not.toContain("AlookMascotView(")

    // Minimal B3 empty-blocked ticker bar has zero status dots
    const tickerBody = extractSwiftStructBody(views, "AlookRunningTickerBarView")
    expect(tickerBody).toContain("AlookMascotView(")
    expect(tickerBody).toContain("alookLiveActivityRunningWord(revision: revision)")
    expect(tickerBody).not.toContain("Circle()")

    // Dynamic Island Compact & Minimal preserve existing style strictly on state.liveCount
    expect(liveActivitySection).toContain(
      "DotMatrixLedView(count: state.liveCount, isAttention: isAttention, dotSize: 1.5, isIdle: isWorkingIdle)",
    )
    expect(liveActivitySection).toContain(
      "DotMatrixLedView(count: state.liveCount, isAttention: isAttention, dotSize: 1.35, isIdle: isWorkingIdle)",
    )

    // Shared Home Widget helper views remain intact
    const homeWidget = readFileSync(HOME_WIDGET_SWIFT, "utf8")
    expect(homeWidget).toContain("LiveAvatarStackView(")
    expect(homeWidget).toContain("TasksCountPillView(")
    expect(homeWidget).toContain("LiveStatusRowsView(")
  })

  it("dismisses iOS Live Activity on zero working + zero blocked without altering shared resolveLiveStatusPhase", () => {
    const attrs = readFileSync(ATTRS_SWIFT, "utf8")
    const bridge = readFileSync(BRIDGE_SWIFT, "utf8")
    expect(attrs).toContain("public func alookLiveActivityShouldEnd(")
    expect(attrs).toContain("state.liveCount == 0 && state.needsYouCount == 0")
    expect(bridge).toContain("alookLiveActivityShouldEnd(viewerUserId: viewerUserId, state: state)")

    // Shared phase resolver still keeps Home Widget / Android active for ordinary tasks
    expect(resolveLiveStatusPhase({ liveCount: 0, tasksCount: 1, needsYouCount: 0 })).toBe("active")
    expect(resolveLiveStatusPhase({ liveCount: 0, tasksCount: 0, needsYouCount: 0 })).toBe("ended")
  })
})

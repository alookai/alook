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
const FONT_LICENSE = resolve(EXT_DIR, "caveat-OFL.txt")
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

/** Parse OpenType `name` table records for `nameID === 6` (PostScript name). */
function readOpenTypePostScriptNames(fontBytes: Buffer): string[] {
  const numTables = fontBytes.readUInt16BE(4)
  let nameTableOffset = -1
  let nameTableLength = 0
  for (let i = 0; i < numTables; i += 1) {
    const recOffset = 12 + i * 16
    const tag = fontBytes.subarray(recOffset, recOffset + 4).toString("ascii")
    if (tag === "name") {
      nameTableOffset = fontBytes.readUInt32BE(recOffset + 8)
      nameTableLength = fontBytes.readUInt32BE(recOffset + 12)
      break
    }
  }
  if (nameTableOffset < 0 || nameTableOffset + nameTableLength > fontBytes.length) {
    return []
  }
  const count = fontBytes.readUInt16BE(nameTableOffset + 2)
  const stringOffset = fontBytes.readUInt16BE(nameTableOffset + 4)
  const storageStart = nameTableOffset + stringOffset
  const names: string[] = []
  for (let i = 0; i < count; i += 1) {
    const rec = nameTableOffset + 6 + i * 12
    const platformId = fontBytes.readUInt16BE(rec)
    const nameId = fontBytes.readUInt16BE(rec + 6)
    const length = fontBytes.readUInt16BE(rec + 8)
    const offset = fontBytes.readUInt16BE(rec + 10)
    if (nameId !== 6) continue
    const slice = fontBytes.subarray(storageStart + offset, storageStart + offset + length)
    if (platformId === 0 || platformId === 3) {
      names.push(Buffer.from(slice).swap16().toString("utf16le"))
    } else if (platformId === 1) {
      names.push(slice.toString("latin1"))
    }
  }
  return names
}

describe("iOS Live Activity redesign contract", () => {
  it("bundles valid Caveat-Bold.ttf + OFL license and wires UIAppFonts in project.yml", () => {
    expect(existsSync(FONT_TTF), "Caveat-Bold.ttf must be bundled in extension").toBe(true)
    const fontBytes = readFileSync(FONT_TTF)
    expect([...fontBytes.subarray(0, 4)]).toEqual([0x00, 0x01, 0x00, 0x00])
    expect(readOpenTypePostScriptNames(fontBytes)).toContain("Caveat-Bold")

    expect(existsSync(FONT_LICENSE), "caveat-OFL.txt must accompany Caveat-Bold.ttf").toBe(true)
    expect(readFileSync(FONT_LICENSE, "utf8")).toContain("SIL OPEN FONT LICENSE")

    const projectYml = readFileSync(PROJECT_YML, "utf8")
    const extStart = projectYml.indexOf("  AlookLiveActivityExtension:")
    expect(extStart).toBeGreaterThan(-1)
    const extBlock = projectYml.slice(extStart)
    expect(extBlock).toContain(
      "- path: AlookLiveActivityExtension/Caveat-Bold.ttf\n        buildPhase: resources",
    )
    expect(extBlock).toContain(
      "- path: AlookLiveActivityExtension/caveat-OFL.txt\n        buildPhase: resources",
    )
    expect(extBlock).toContain("UIAppFonts:\n          - Caveat-Bold.ttf")
  })

  it("keeps iOS running status words aligned with canonical non-Working RUNNING_PRESETS", () => {
    const expectedWords = RUNNING_PRESETS.map((p) => p.text).filter((text) => text !== "Working")
    expect(expectedWords).toEqual(["Cooking", "Thinking", "Tinkering", "Building", "Crafting"])

    const attrs = readFileSync(ATTRS_SWIFT, "utf8")
    expect(attrs).toContain('public let alookLiveActivityBrandFontName = "Caveat-Bold"')
    for (const word of expectedWords) {
      expect(attrs).toContain(`"${word}"`)
    }
    const wordsMatch = attrs.match(/alookLiveActivityRunningWords:\s*\[String\]\s*=\s*\[([\s\S]*?)\]/)
    expect(wordsMatch).not.toBeNull()
    expect(wordsMatch![1]).not.toContain('"Working"')
  })

  it("enforces decluttered Caveat views, intrinsic sizing, zero dividers, and compact island", () => {
    const views = readFileSync(VIEWS_SWIFT, "utf8")
    const liveActivitySection = views.slice(views.indexOf("private struct AlookLiveTheme"))
    expect(liveActivitySection.length).toBeGreaterThan(200)

    // Zero divider lines and zero corporate/jargon/filler copy in Live Activity views
    expect(liveActivitySection).not.toMatch(/\bDivider\s*\(/)
    expect(liveActivitySection).not.toMatch(
      /["']Working["']|0 working|Alook combo|All clear|Nothing waiting/i,
    )
    expect(liveActivitySection).toContain(".font(.custom(alookLiveActivityBrandFontName,")
    expect(liveActivitySection).toContain("alookLiveActivityBlockedByYouItems(")

    // Combo LED avoids per-dot drawLayer offscreen allocations and any bright glow/box well
    const comboLedBody = extractSwiftStructBody(views, "AlookComboLedView")
    expect(comboLedBody).not.toContain("drawLayer")
    expect(views).not.toMatch(/\b(glowColor|glowHex|glowAlpha|wellBg)\b/)

    // Left combo monolith renders direct LED directly on the card (no well box, no RadialGradient)
    const monolithBody = extractSwiftStructBody(views, "AlookComboMonolithView")
    expect(monolithBody).toContain("AlookComboLedView(")
    expect(monolithBody).not.toContain("RadialGradient(")
    expect(monolithBody).not.toContain("RoundedRectangle(")
    expect(monolithBody).not.toContain(".background")
    expect(monolithBody).not.toContain("Text(")
    expect(monolithBody).not.toContain("AlookMascotView(")

    // Lock Screen uses unified steady skeleton: left LED + top-right mascot overlay + intrinsic height
    const lockScreenBody = extractSwiftStructBody(views, "AlookLockScreenLiveView")
    expect(lockScreenBody).toContain("AlookComboMonolithView(")
    expect(lockScreenBody).toContain("alookLiveActivityRunningWord(revision: state.revision)")
    expect(lockScreenBody).toContain(".overlay(alignment: .topTrailing)")
    expect(lockScreenBody).toContain("AlookMascotView(")
    expect(lockScreenBody).toContain("state.liveCount <= 0")
    expect(lockScreenBody).toContain(".background {")
    expect(lockScreenBody).toContain(".fixedSize(horizontal: false, vertical: true)")
    expect(lockScreenBody).not.toContain("ZStack")
    expect(lockScreenBody).not.toContain("Circle()")

    // Dynamic Island Expanded: single top-right mascot (zero duplicates), left LED in bottom, <= 0 idle
    const expandedMatch = liveActivitySection.match(
      /return DynamicIsland\s*\{([\s\S]*?)\}\s*compactLeading:/,
    )
    expect(expandedMatch).not.toBeNull()
    const expandedBody = expandedMatch![1]
    expect(expandedBody.match(/AlookMascotView\(/g)?.length).toBe(1)
    expect(expandedBody).toMatch(
      /DynamicIslandExpandedRegion\(\.trailing\)\s*\{[\s\S]*?AlookMascotView\(/,
    )
    expect(expandedBody).toContain("AlookComboMonolithView(")
    expect(expandedBody).toContain("alookLiveActivityRunningWord(revision: state.revision)")
    expect(expandedBody).not.toContain("RadialGradient(")
    expect(liveActivitySection).toContain("let isWorkingIdle = state.liveCount <= 0")

    // Dynamic Island Compact, Minimal, and Expanded header count parity
    expect(liveActivitySection).toMatch(
      /compactTrailing:\s*\{[\s\S]*?DotMatrixLedView\([\s\S]*?count:\s*state\.liveCount[\s\S]*?isIdle:\s*isWorkingIdle/,
    )
    expect(liveActivitySection).toMatch(
      /minimal:\s*\{[\s\S]*?DotMatrixLedView\([\s\S]*?count:\s*state\.liveCount[\s\S]*?isIdle:\s*isWorkingIdle/,
    )
    expect(liveActivitySection).toMatch(/let needsTitle = needsCount > 1 \? "Needs you · \\\(needsCount\)"/)

    // Shared Home Widget helper views remain intact
    const homeWidget = readFileSync(HOME_WIDGET_SWIFT, "utf8")
    expect(homeWidget).toContain("LiveAvatarStackView(")
    expect(homeWidget).toContain("TasksCountPillView(")
    expect(homeWidget).toContain("LiveStatusRowsView(")
  })

  it("dismisses iOS Live Activity on <=0 working + <=0 blocked without altering shared phase", () => {
    const attrs = readFileSync(ATTRS_SWIFT, "utf8")
    const bridge = readFileSync(BRIDGE_SWIFT, "utf8")
    expect(attrs).toContain("public func alookLiveActivityShouldEnd(")
    expect(attrs).toContain("state.liveCount <= 0")
    expect(attrs).toContain("state.needsYouCount <= 0")
    expect(bridge).toContain("alookLiveActivityShouldEnd(viewerUserId: viewerUserId, state: state)")

    // Shared phase resolver still keeps Home Widget / Android active for ordinary tasks
    expect(resolveLiveStatusPhase({ liveCount: 0, tasksCount: 1, needsYouCount: 0 })).toBe("active")
    expect(resolveLiveStatusPhase({ liveCount: 0, tasksCount: 0, needsYouCount: 0 })).toBe("ended")
  })
})

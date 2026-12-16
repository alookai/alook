import React from "react"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { compile, optimize } from "@tailwindcss/node"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { MessageBody } from "../messages/markdown/message-body"
import { MutedSystemEventFoldRow, MutedSystemEventRow } from "../messages/muted-system-event"
import { StandaloneMessageMenuShell, useStandaloneMessageOverlay } from "../messages/standalone-message-menu-shell"
import { UserSettings } from "../settings/user-settings"
import { BotMarkStickerView } from "../social/bot-mark-sticker"
import botMarkStickerStyles from "../social/bot-mark-sticker.module.css"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"
import { tid } from "@/lib/community/testids"

vi.mock("@/components/icons/lucide", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/icons/lucide")>(),
  CalendarDays: () => React.createElement("span"),
  Camera: () => React.createElement("span"),
  Check: () => React.createElement("span"),
  ChevronRight: () => React.createElement("span"),
  CircleStop: () => React.createElement("span"),
  Copy: () => React.createElement("span"),
  CreditCard: () => React.createElement("span"),
  Database: () => React.createElement("span"),
  FileText: () => React.createElement("span"),
  InfoIcon: () => React.createElement("span"),
  KeyRound: () => React.createElement("span"),
  Link2: () => React.createElement("span"),
  LoaderCircle: () => React.createElement("span"),
  Lock: () => React.createElement("span"),
  LogOut: () => React.createElement("span"),
  MessageSquare: () => React.createElement("span"),
  Palette: () => React.createElement("span"),
  Reply: () => React.createElement("span"),
  Shield: () => React.createElement("span"),
  Square: () => React.createElement("span"),
  User: () => React.createElement("span"),
}))

type ParsedStyleRule = {
  layer: string | null
  selector: string
  declarations: Record<string, string>
  order: number
}

const LAYER_ORDER: Record<string, number> = {
  theme: 1,
  base: 2,
  components: 3,
  utilities: 4,
}

function stripCssComments(css: string): string {
  let out = ""
  let i = 0
  let quote: string | null = null
  while (i < css.length) {
    const ch = css[i]
    const next = css[i + 1]
    if (quote) {
      out += ch
      if (ch === "\\" && i + 1 < css.length) {
        out += next
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === "/" && next === "*") {
      const end = css.indexOf("*/", i + 2)
      i = end === -1 ? css.length : end + 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function findMatchingBrace(css: string, openIndex: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = openIndex; i < css.length; i += 1) {
    const ch = css[i]
    if (quote) {
      if (ch === "\\") {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return css.length - 1
}

function parseDeclarations(block: string): Record<string, string> {
  const declarations: Record<string, string> = {}
  let start = 0
  let parenDepth = 0
  let quote: string | null = null
  const commit = (segment: string) => {
    const colon = segment.indexOf(":")
    if (colon === -1) return
    const prop = segment.slice(0, colon).trim().toLowerCase()
    const rawValue = segment.slice(colon + 1).trim()
    if (!prop || !rawValue) return
    declarations[prop] = rawValue.replace(/\s*!important\s*$/i, "").trim()
  }
  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i]
    if (quote) {
      if (ch === "\\") {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === "(") parenDepth += 1
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === ";" && parenDepth === 0) {
      commit(block.slice(start, i))
      start = i + 1
    }
  }
  commit(block.slice(start))
  return declarations
}

function parseCssRules(css: string, layer: string | null = null, counter = { value: 0 }): ParsedStyleRule[] {
  const clean = stripCssComments(css)
  const rules: ParsedStyleRule[] = []
  let i = 0
  while (i < clean.length) {
    while (i < clean.length && /\s/.test(clean[i])) i += 1
    if (i >= clean.length) break

    let cursor = i
    let quote: string | null = null
    while (cursor < clean.length) {
      const ch = clean[cursor]
      if (quote) {
        if (ch === "\\") {
          cursor += 2
          continue
        }
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === "{" || ch === ";") {
        break
      }
      cursor += 1
    }
    if (cursor >= clean.length) break
    const header = clean.slice(i, cursor).trim()
    if (clean[cursor] === ";") {
      i = cursor + 1
      continue
    }
    const closeIndex = findMatchingBrace(clean, cursor)
    const body = clean.slice(cursor + 1, closeIndex)
    i = closeIndex + 1

    if (!header) continue
    if (header.startsWith("@layer")) {
      const layerName = header.slice("@layer".length).trim() || layer
      rules.push(...parseCssRules(body, layerName, counter))
    } else if (header.startsWith("@")) {
      continue
    } else {
      const declarations = parseDeclarations(body)
      if (Object.keys(declarations).length > 0) {
        rules.push({
          layer,
          selector: header,
          declarations,
          order: counter.value++,
        })
      }
    }
  }
  return rules
}

function isZeroSpecificityWhere(selector: string): boolean {
  const parts = selector
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length > 0 && parts.every((part) => (
    part
      .split(/\s+/)
      .every((segment) => segment.startsWith(":where(") && segment.endsWith(")"))
  ))
}

function resolveInheritedProperty(
  element: Element | null,
  property: "user-select" | "-webkit-touch-callout",
  rules: readonly ParsedStyleRule[],
): string {
  expect(element).not.toBeNull()
  let current: Element | null = element
  while (current) {
    let winner: { layerRank: number; nonZeroSpec: number; order: number; value: string } | null = null
    for (const rule of rules) {
      const value = rule.declarations[property]
      if (!value) continue
      let matched = false
      try {
        matched = current.matches(rule.selector)
      } catch {
        continue
      }
      if (!matched) continue
      const layerRank = rule.layer ? (LAYER_ORDER[rule.layer] ?? 3) : 100
      const nonZeroSpec = isZeroSpecificityWhere(rule.selector) ? 0 : 1
      if (
        !winner
        || layerRank > winner.layerRank
        || (layerRank === winner.layerRank && nonZeroSpec > winner.nonZeroSpec)
        || (layerRank === winner.layerRank && nonZeroSpec === winner.nonZeroSpec && rule.order > winner.order)
      ) {
        winner = { layerRank, nonZeroSpec, order: rule.order, value }
      }
    }
    if (winner) return winner.value
    current = current.parentElement
  }
  return "auto"
}

function scopeModuleRules(
  rules: readonly ParsedStyleRule[],
  classMap: Record<string, string>,
): ParsedStyleRule[] {
  return rules.map((rule) => {
    const selector = rule.selector
      .replace(/:global\(([^)]+)\)/g, "$1")
      .replace(/\.([A-Za-z0-9_-]+)/g, (match, name: string) => {
        const mapped = classMap[name]
        return typeof mapped === "string" && mapped.length > 0 ? `.${mapped}` : match
      })
    return { ...rule, selector }
  })
}

const testDir = dirname(fileURLToPath(import.meta.url))
const appDir = resolve(testDir, "../../../app")
const globalsCssPath = resolve(appDir, "globals.css")
const botMarkStickerCssPath = resolve(testDir, "../social/bot-mark-sticker.module.css")

let compiledRules: ParsedStyleRule[] = []
let combinedRules: ParsedStyleRule[] = []

function StandaloneShellProbe() {
  const { shellState } = useStandaloneMessageOverlay()
  return (
    <StandaloneMessageMenuShell
      messageId="m_1"
      row={<div data-testid="standalone-row">Row</div>}
      interactive
      swipeReplyEnabled={false}
      swipeVisual={{ active: false, offset: 0, crossed: false }}
      touchMenuActive={false}
      contextMenuEnabled
      contextRowRef={{ current: null }}
      menuHandlers={{
        onReply: vi.fn(),
        onMark: vi.fn(),
      }}
      shellState={shellState}
    />
  )
}

beforeAll(async () => {
  const communityUtilitiesPath = resolve(appDir, "community-utilities.css")
  const [globalsCompiled, communityCompiled] = await Promise.all([
    compile(readFileSync(globalsCssPath, "utf8"), {
      base: appDir,
      onDependency: () => {},
    }),
    compile(readFileSync(communityUtilitiesPath, "utf8"), {
      base: appDir,
      onDependency: () => {},
    }),
  ])
  const candidates = ["select-text", "select-none", "select-auto", "[-webkit-touch-callout:default]"]
  const cssText = [
    optimize(globalsCompiled.build(candidates), { minify: false }).code,
    optimize(communityCompiled.build(candidates), { minify: false }).code,
  ].join("\n")
  const counter = { value: 0 }
  compiledRules = parseCssRules(cssText, null, counter)
  const stickerRules = scopeModuleRules(
    parseCssRules(readFileSync(botMarkStickerCssPath, "utf8"), null, counter),
    botMarkStickerStyles,
  )
  combinedRules = [...compiledRules, ...stickerRules]
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("Community /c/* text-selection policy", () => {
  it("defaults /c/* app-shell and community portals to user-select: none in @layer base without affecting non-/c routes", () => {
    const appShellBaseRule = compiledRules.find((rule) => (
      rule.layer === "base"
      && rule.declarations["user-select"] === "none"
      && rule.selector.includes('[data-alook="app-shell"]')
    ))
    expect(appShellBaseRule).toBeDefined()

    const publicView = render(
      <>
        <main data-testid="marketing-page">
          <p data-testid="marketing-copy">Public landing, blog, or download prose</p>
        </main>
        <div data-slot="dialog-content" data-testid="public-dialog">
          <p data-testid="public-dialog-copy">Public dialog text</p>
        </div>
      </>,
    )

    expect(resolveInheritedProperty(publicView.getByTestId("marketing-copy"), "user-select", compiledRules)).toBe("auto")
    expect(resolveInheritedProperty(publicView.getByTestId("public-dialog"), "user-select", compiledRules)).toBe("auto")
    expect(resolveInheritedProperty(publicView.getByTestId("public-dialog-copy"), "user-select", compiledRules)).toBe("auto")
    publicView.unmount()

    const portalSlots = [
      "dialog-content",
      "alert-dialog-content",
      "sheet-content",
      "popover-content",
      "dropdown-menu-content",
      "dropdown-menu-sub-content",
      "context-menu-content",
      "context-menu-sub-content",
      "select-content",
      "tooltip-content",
      "message-notification-content",
    ] as const

    document.documentElement.setAttribute("data-community-shell-active", "true")
    try {
      const communityView = render(
        <>
          <div data-community-shell="public" data-testid="community-shell">
            <span data-testid="pending-label">Loading workspace</span>
            <div data-alook="app-shell" data-testid="app-shell">
              <span data-testid="shell-chrome">Channel sidebar label</span>
              <input data-testid="shell-input" />
              <textarea data-testid="shell-textarea" />
              <div contentEditable suppressContentEditableWarning data-testid="shell-editable" />
              <div contentEditable={false} data-testid="shell-non-editable">Read-only chrome</div>
              <div data-testid="shell-opt-in" className="select-text">Explicit opt-in</div>
            </div>
          </div>
          {portalSlots.map((slot) => (
            <div key={slot} data-slot={slot} data-testid={`portal-${slot}`}>
              <span data-testid={`portal-label-${slot}`}>Portal chrome</span>
              <input data-testid={`portal-input-${slot}`} />
              <textarea data-testid={`portal-textarea-${slot}`} />
              <div contentEditable suppressContentEditableWarning data-testid={`portal-editable-${slot}`} />
              <div data-testid={`portal-opt-in-${slot}`} className="select-text">Portal copyable text</div>
            </div>
          ))}
          <div data-alook="onboarding-surface" data-testid="onboarding-surface">
            <span data-testid="onboarding-label">Set up Alook</span>
            <input data-testid="onboarding-input" />
            <div data-testid="onboarding-opt-in" className="select-text">Copyable prompt</div>
          </div>
          <div data-slot="dialog-content" className="select-text" data-testid="portal-direct-opt-in">
            Direct portal opt-in
          </div>
        </>,
      )

      expect(resolveInheritedProperty(communityView.getByTestId("pending-label"), "user-select", compiledRules)).toBe("none")
      expect(resolveInheritedProperty(communityView.getByTestId("shell-chrome"), "user-select", compiledRules)).toBe("none")
      expect(resolveInheritedProperty(communityView.getByTestId("shell-non-editable"), "user-select", compiledRules)).toBe("none")
      expect(resolveInheritedProperty(communityView.getByTestId("shell-input"), "user-select", compiledRules)).toBe("text")
      expect(resolveInheritedProperty(communityView.getByTestId("shell-input"), "-webkit-touch-callout", compiledRules)).toBe("default")
      expect(resolveInheritedProperty(communityView.getByTestId("shell-textarea"), "user-select", compiledRules)).toBe("text")
      expect(resolveInheritedProperty(communityView.getByTestId("shell-editable"), "user-select", compiledRules)).toBe("text")
      expect(resolveInheritedProperty(communityView.getByTestId("shell-opt-in"), "user-select", compiledRules)).toBe("text")
      expect(resolveInheritedProperty(communityView.getByTestId("portal-direct-opt-in"), "user-select", compiledRules)).toBe("text")

      for (const slot of portalSlots) {
        expect(resolveInheritedProperty(communityView.getByTestId(`portal-label-${slot}`), "user-select", compiledRules)).toBe("none")
        expect(resolveInheritedProperty(communityView.getByTestId(`portal-input-${slot}`), "user-select", compiledRules)).toBe("text")
        expect(resolveInheritedProperty(communityView.getByTestId(`portal-textarea-${slot}`), "user-select", compiledRules)).toBe("text")
        expect(resolveInheritedProperty(communityView.getByTestId(`portal-editable-${slot}`), "user-select", compiledRules)).toBe("text")
        expect(resolveInheritedProperty(communityView.getByTestId(`portal-opt-in-${slot}`), "user-select", compiledRules)).toBe("text")
      }

      expect(resolveInheritedProperty(communityView.getByTestId("onboarding-label"), "user-select", compiledRules)).toBe("none")
      expect(resolveInheritedProperty(communityView.getByTestId("onboarding-input"), "user-select", compiledRules)).toBe("text")
      expect(resolveInheritedProperty(communityView.getByTestId("onboarding-opt-in"), "user-select", compiledRules)).toBe("text")

      const lightboxView = render(
        <div data-slot="dialog-content" data-alook="lightbox-dialog">
          <div data-testid="lightbox-frame" className="select-none">
            <img
              data-testid="lightbox-img"
              alt="preview"
              className="select-auto [-webkit-touch-callout:default]"
            />
          </div>
        </div>,
      )
      expect(resolveInheritedProperty(lightboxView.getByTestId("lightbox-frame"), "user-select", compiledRules)).toBe("none")
      expect(resolveInheritedProperty(lightboxView.getByTestId("lightbox-img"), "user-select", compiledRules)).toBe("auto")
      expect(resolveInheritedProperty(lightboxView.getByTestId("lightbox-img"), "-webkit-touch-callout", compiledRules)).toBe("default")
      lightboxView.unmount()
    } finally {
      document.documentElement.removeAttribute("data-community-shell-active")
    }
  })

  it("keeps explicit select-text opt-ins effective inside the /c/* app-shell on copyable content surfaces", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "0.1.80")

    const view = renderCommunity(
      <div data-community-shell="public">
        <div data-alook="app-shell">
          <div data-testid="plain-body-host">
            <MessageBody text="Copyable chat text" />
          </div>
          <div data-testid="rich-body-host">
            <MessageBody text="**Copyable** `markdown` text" />
          </div>
          <MutedSystemEventRow
            event={{
              id: "evt_1",
              eventKind: "schedule",
              source: "Daily digest",
              summary: "Ran scheduled summary",
              createdAt: "2026-12-01T10:00:00.000Z",
            }}
          />
          <MutedSystemEventFoldRow count={2} expanded={false} onToggle={vi.fn()} />
          <StandaloneShellProbe />
          <PromptCopyPreview
            value="Run alook status"
            label="Setup command"
            testId="prompt-preview"
            onCopy={vi.fn()}
          />
          <UserSettings
            initialTab="advanced"
            onClose={vi.fn()}
            userId="viewer"
            userName="Viewer"
            userEmail="viewer@example.test"
            aboutMe=""
            avatar="V"
            statusEmoji={null}
            statusText={null}
            onSave={vi.fn(async () => {})}
            onAccountDeleted={vi.fn(async () => {})}
          />
          <BotMarkStickerView
            active={false}
            showStop={false}
            stopPending={false}
            onStop={vi.fn()}
            marks={[{
              id: "mark_1",
              server: "Alook",
              serverId: "s_1",
              channel: "general",
              channelId: "c_1",
              note: "Working note body",
              noteUpdatedAt: "2026-12-01T10:05:00.000Z",
              m: {
                id: "m_1",
                type: "chat",
                authorId: "u_1",
                authorName: "Alice",
                authorAvatar: "A",
                content: "Marked task body",
                createdAt: "2026-12-01T10:00:00.000Z",
              },
            }]}
            isLoading={false}
            isError={false}
            marksKnown
          />
        </div>
      </div>,
    )

    const plainBody = view.getByTestId("plain-body-host").querySelector("[data-community-message-body]")
    expect(plainBody).toHaveClass("select-text")
    expect(resolveInheritedProperty(plainBody, "user-select", combinedRules)).toBe("text")

    const richBody = view.getByTestId("rich-body-host").querySelector("[data-community-message-body]")
    expect(richBody).toHaveClass("select-text")
    expect(resolveInheritedProperty(richBody, "user-select", combinedRules)).toBe("text")

    const mutedEvent = view.container.querySelector("[data-private-system-event]")
    expect(mutedEvent).toHaveClass("select-text")
    expect(resolveInheritedProperty(mutedEvent, "user-select", combinedRules)).toBe("text")

    const mutedFold = view.container.querySelector("[data-private-system-event-fold]")
    expect(resolveInheritedProperty(mutedFold, "user-select", combinedRules)).toBe("none")

    const standaloneRow = view.getByTestId("standalone-row")
    expect(standaloneRow).toHaveClass("select-text")
    expect(resolveInheritedProperty(standaloneRow, "user-select", combinedRules)).toBe("text")

    const promptPreview = view.getByTestId("prompt-preview")
    expect(promptPreview).toHaveClass("select-text")
    expect(resolveInheritedProperty(promptPreview, "user-select", combinedRules)).toBe("text")
    expect(resolveInheritedProperty(view.getByRole("button", { name: "Copy prompt" }), "user-select", combinedRules)).toBe("none")

    const versionFooter = view.getByTestId(tid.settingsWebVersion)
    const buildId = versionFooter.querySelector("[data-web-build-id]")
    expect(buildId).toHaveClass("select-text")
    expect(resolveInheritedProperty(versionFooter, "user-select", combinedRules)).toBe("none")
    expect(resolveInheritedProperty(buildId, "user-select", combinedRules)).toBe("text")

    const markRow = view.getByTestId(tid.botMarkStickerRow("mark_1"))
    const markBodies = markRow.querySelectorAll("[data-community-message-body]")
    expect(markBodies).toHaveLength(2)
    for (const body of markBodies) {
      expect(resolveInheritedProperty(body, "user-select", combinedRules)).toBe("text")
      expect(resolveInheritedProperty(body.parentElement, "user-select", combinedRules)).toBe("text")
    }
  })
})

import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { useState } from "react"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"
import festiveLights from "@/components/brand/festive-lights.module.css"
import { Message } from "@/components/community/messages/message"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import { OpenArtifactSheet } from "@/components/community/messages/media/open-artifact-sheet"
import { AlookDocEditor } from "@/components/community/pages/alook-doc-editor"
import { AlookDocReader } from "@/components/community/pages/alook-doc-reader"
import {
  ARTIFACT_TOOLBAR_BTN_CLASS,
  ARTIFACT_TOOLBAR_ICON_BTN_CLASS,
  ARTIFACT_TOOLBAR_PRIMARY_BTN_CLASS,
  ArtifactActionBar,
  PageLoadingOverlay,
} from "@/components/community/pages/page-loading-overlay"
import { Button } from "@/components/ui/button"
import {
  extractDocHeadings,
  markdownToDocJson,
  stripLeadingMatchingTitleHeading,
} from "@alook/shared/doc-markdown"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import { tid } from "@/lib/community/testids"

const markdownDocPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-markdown-doc",
  type: "docs",
  title: "Alook In-House Docs Spec",
  excerpt: "Plain Markdown stored in R2 with zero-hydration editorial reading and lazy Tiptap editing.",
}

const sampleDocMarkdown = [
  "# Alook In-House Docs Spec",
  "",
  "Alook Docs keeps long-form notes fast, readable, and native to the editorial surface.",
  "",
  "> [!NOTE]",
  "> Read mode renders pure React without loading Tiptap or iframes.",
  "",
  "## Storage & Locking",
  "",
  "Every document is stored as UTF-8 Markdown with atomic ETag optimistic locking.",
  "",
  "```bash",
  "alook page upload --file ./spec.md",
  "```",
  "",
  "## Checklist",
  "",
  "- [x] Instant editorial reading",
  "- [ ] Lazy Tiptap editing on demand",
  "",
  "### Latency Budget",
  "",
  "| Surface | Target |",
  "| --- | --- |",
  "| Read sheet | < 0.5s |",
  "| Public SSR | Edge cached |",
].join("\n")

const sampleDocAst = stripLeadingMatchingTitleHeading(
  markdownToDocJson(sampleDocMarkdown),
  "Alook In-House Docs Spec",
)
const sampleDocHeadings = extractDocHeadings(sampleDocAst)

const sampleMermaidDocMarkdown = [
  "# Release Architecture & Rollout",
  "",
  "Alook Docs renders fenced Mermaid blocks lazily while keeping standard code fences lightweight.",
  "",
  "## Request Pipeline",
  "",
  "```mermaid",
  "flowchart LR",
  "  Reader[Doc Reader] --> Loader[Lazy Mermaid Block]",
  "  Loader --> Engine[Mermaid Engine]",
  "  Engine --> Sanitizer[SVG Sanitizer]",
  "  Sanitizer --> Canvas[Interactive Canvas]",
  "```",
  "",
  "## Sync Handshake",
  "",
  "```mermaid",
  "sequenceDiagram",
  "  participant Client as Web App",
  "  participant Edge as Worker Edge",
  "  participant R2 as Page Storage",
  "  Client->>Edge: GET /api/pages/:id",
  "  Edge->>R2: Fetch Markdown + ETag",
  "  R2-->>Client: 200 OK (Doc AST)",
  "```",
  "",
  "## CLI Publish",
  "",
  "```bash",
  "alook page write --id pg_release_arch --file ./architecture.md",
  "```",
  "",
  "## Syntax Fallback Example",
  "",
  "```mermaid",
  "flowchart LR",
  "  Broken --> [unclosed",
  "```",
].join("\n")

const sampleMermaidDocAst = stripLeadingMatchingTitleHeading(
  markdownToDocJson(sampleMermaidDocMarkdown),
  "Release Architecture & Rollout",
)
const sampleMermaidDocHeadings = extractDocHeadings(sampleMermaidDocAst)

const docPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-doc",
  type: "doc",
  title: "Q4 Architecture Brief",
}

const slidesPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-slides",
  type: "slides",
  title: "Multi-Agent Slides",
}

const slidesNoCoverPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-slides-nocover",
  type: "slides",
  title: "Legacy Deck (No Cover Yet)",
}

const noCoverPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-nocover",
  type: "doc",
  title: "Meeting Notes (No Cover Yet)",
}

const gameWithCoverPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-game-cover",
  type: "game",
  title: "Starlight Rally",
}

const gameNoCoverPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-game-nocover",
  type: "game",
  title: "Pixel Pong League",
}

const standardComparePage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-compare",
  type: "page",
  title: "Tournament Rules & Bracket",
}

const revokedPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-revoked",
  type: "doc",
  title: "Archived Release Notes",
}

function InteractivePageExample() {
  const [activePage, setActivePage] = useState<AlookPageEmbed | null>(null)
  return (
    <div className="flex flex-col gap-4">
      <Message
        m={{
          id: "storybook-oa-msg",
          type: "chat",
          authorName: "Alli",
          content: "Drafted both the brief and the slide deck — click either card to open and edit side by side.",
          grouped: false,
          pages: [markdownDocPage, docPage, slidesPage, slidesNoCoverPage, noCoverPage],
        }}
        onCopy={fn()}
        onOpenPage={(page) => setActivePage(page)}
      />
      <OpenArtifactSheet
        page={activePage}
        open={activePage !== null}
        onOpenChange={(open) => { if (!open) setActivePage(null) }}
      />
    </div>
  )
}

function OpenSheetExample({ page }: { page: AlookPageEmbed }) {
  const [open, setOpen] = useState(true)
  return (
    <div className="flex flex-col gap-3">
      <OpenArtifactCard page={page} onOpen={() => setOpen(true)} />
      <OpenArtifactSheet page={open ? page : null} open={open} onOpenChange={setOpen} />
    </div>
  )
}

async function assertUnifiedToolbarGeometry(opts: {
  expectedTheme: "light" | "dark"
  minButtons: number
  waitForTestId: string
  expectBorderlessHeader?: boolean
  openShare?: boolean
  editAndCheckSave?: { editTestId: string; saveTestId: string }
  checkScale125?: boolean
  narrowWidthPx?: number
}) {
  await expect(document.documentElement.getAttribute("data-tn-mode")).toBe(opts.expectedTheme)
  const sheet = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-testid="${tid.openArtifactSheet}"]`)
    const ready = document.querySelector<HTMLElement>(`[data-testid="${opts.waitForTestId}"]`)
    if (!el || !ready) throw new Error("Artifact sheet toolbar not ready")
    return el
  }, { timeout: 8000 })

  const assertBar = async (scale = 1) => {
    const bar = sheet.querySelector<HTMLElement>('[data-slot="artifact-action-bar"]')
    await expect(bar).not.toBeNull()
    const sheetRect = sheet.getBoundingClientRect()
    const barRect = bar!.getBoundingClientRect()
    const barStyle = getComputedStyle(bar!)
    await expect(barRect.height).toBeGreaterThanOrEqual(38 * scale)
    await expect(barRect.height).toBeLessThanOrEqual(42 * scale)
    await expect(barRect.left).toBeGreaterThanOrEqual(sheetRect.left - 1)
    await expect(barRect.right).toBeLessThanOrEqual(sheetRect.right + 1)
    await expect(parseFloat(barStyle.borderTopLeftRadius)).toBeGreaterThanOrEqual(18 * scale)
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
    await expect(sheet.scrollWidth).toBeLessThanOrEqual(sheet.clientWidth + 1)

    const visibleButtons = Array.from(bar!.querySelectorAll<HTMLButtonElement>("button")).filter(
      (btn) => {
        const r = btn.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      },
    )
    await expect(visibleButtons.length).toBeGreaterThanOrEqual(opts.minButtons)
    const isNarrow = window.innerWidth < 640
    for (const btn of visibleButtons) {
      const r = btn.getBoundingClientRect()
      const cs = getComputedStyle(btn)
      await expect(r.height).toBeGreaterThanOrEqual(30 * scale)
      await expect(r.height).toBeLessThanOrEqual(34 * scale)
      await expect(parseFloat(cs.borderTopLeftRadius)).toBeGreaterThanOrEqual(14 * scale)
      await expect(r.right).toBeLessThanOrEqual(sheetRect.right + 1)
      const midY = r.top + r.height / 2
      if (!btn.disabled) {
        for (const probeX of [r.left + 2, r.left + r.width / 2, r.right - 2]) {
          const hit = document.elementFromPoint(probeX, midY)
          await expect(hit).not.toBeNull()
          await expect(btn.contains(hit)).toBe(true)
        }
      } else {
        for (const probeX of [r.left + 2, r.right - 2]) {
          const hit = document.elementFromPoint(probeX, midY)
          for (const sibling of visibleButtons) {
            if (sibling !== btn) await expect(sibling.contains(hit)).toBe(false)
          }
        }
      }
      if (isNarrow) {
        const after = getComputedStyle(btn, "::after")
        const parsePx = (v: string) => (v.endsWith("px") ? parseFloat(v) : 0)
        const active = after.content !== "none" && after.content !== "normal"
        const top = active ? parsePx(after.top) : 0
        const bottom = active ? parsePx(after.bottom) : 0
        await expect(r.height - top - bottom).toBeGreaterThanOrEqual(43.9)
      }
    }
    return bar!
  }

  await waitFor(async () => {
    await assertBar(1)
  })

  if (opts.expectBorderlessHeader) {
    const header = sheet.querySelector<HTMLElement>("header")
    await expect(header).not.toBeNull()
    await expect(getComputedStyle(header!).borderBottomWidth).toBe("0px")
  }

  const prevFontSize = document.documentElement.style.fontSize
  const prevWidth = sheet.style.width
  const prevMaxWidth = sheet.style.maxWidth
  const activeScale = opts.checkScale125 ? 1.25 : 1
  if (opts.checkScale125) {
    document.documentElement.style.fontSize = "20px"
  }
  if (opts.narrowWidthPx) {
    sheet.style.width = `${opts.narrowWidthPx}px`
    sheet.style.maxWidth = `${opts.narrowWidthPx}px`
  }
  try {
    if (opts.checkScale125 || opts.narrowWidthPx) {
      await waitFor(async () => {
        await assertBar(activeScale)
      })
    }

    if (opts.openShare) {
      const shareBtn = sheet.querySelector<HTMLButtonElement>(
        `[data-testid="${tid.openArtifactShareTrigger}"]`,
      )
      await expect(shareBtn).not.toBeNull()
      await userEvent.click(shareBtn!)
      await waitFor(async () => {
        await expect(shareBtn!.getAttribute("aria-expanded")).toBe("true")
        const sr = shareBtn!.getBoundingClientRect()
        await expect(sr.height).toBeLessThanOrEqual(34 * activeScale)
        await expect(
          parseFloat(getComputedStyle(shareBtn!).borderTopLeftRadius),
        ).toBeGreaterThanOrEqual(14 * activeScale)
        await assertBar(activeScale)
      })
      await userEvent.keyboard("{Escape}")
    }

    if (opts.editAndCheckSave) {
      const editBtn = sheet.querySelector<HTMLButtonElement>(
        `[data-testid="${opts.editAndCheckSave.editTestId}"]`,
      )
      await expect(editBtn).not.toBeNull()
      await userEvent.click(editBtn!)
      const saveBtn = await waitFor(() => {
        const el = sheet.querySelector<HTMLButtonElement>(
          `[data-testid="${opts.editAndCheckSave!.saveTestId}"]`,
        )
        if (!el) throw new Error("Save button not rendered yet")
        return el
      }, { timeout: 8000 })
      await expect(saveBtn.disabled).toBe(true)
      const beforeStyle = getComputedStyle(saveBtn, "::before")
      await expect(
        beforeStyle.display === "none" || beforeStyle.content === "none",
      ).toBe(true)
      await assertBar(activeScale)
    }
  } finally {
    if (opts.checkScale125) {
      document.documentElement.style.fontSize = prevFontSize
    }
    if (opts.narrowWidthPx) {
      sheet.style.width = prevWidth
      sheet.style.maxWidth = prevMaxWidth
    }
  }
}

const meta = {
  title: "Web/Business/Open Artifact",
  tags: ["ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
  parameters: {
    docs: {
      description: {
        component: "Minimal convex plastic-glass Open Artifact card rendering static real Page homepage covers (with graceful compact fallback when absent) and resizable side/full-screen container.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const Cards: Story = {
  render: () => <InteractivePageExample />,
}

function GameCardsExample() {
  const [activePage, setActivePage] = useState<AlookPageEmbed | null>(null)
  return (
    <div className="flex flex-col gap-4">
      <Message
        m={{
          id: "storybook-game-msg",
          type: "chat",
          authorName: "Alli",
          content: "Drop in for a quick match — click any card to jump straight into the room.",
          grouped: false,
          pages: [gameWithCoverPage, gameNoCoverPage, standardComparePage],
        }}
        onCopy={fn()}
        onOpenPage={(page) => setActivePage(page)}
      />
      <OpenArtifactSheet
        page={activePage}
        open={activePage !== null}
        onOpenChange={(open) => { if (!open) setActivePage(null) }}
      />
    </div>
  )
}

export const GameCards: Story = {
  render: () => <GameCardsExample />,
  play: async ({ canvasElement }) => {
    const coverCard = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLButtonElement>(
        `[data-testid="${tid.openArtifactCard(gameWithCoverPage.id)}"]`,
      )
      if (!el) throw new Error("Game cover card not rendered")
      return el
    })
    const fallbackCard = canvasElement.querySelector<HTMLButtonElement>(
      `[data-testid="${tid.openArtifactCard(gameNoCoverPage.id)}"]`,
    )!
    const pageCard = canvasElement.querySelector<HTMLButtonElement>(
      `[data-testid="${tid.openArtifactCard(standardComparePage.id)}"]`,
    )!

    await expect(coverCard.getAttribute("data-page-type")).toBe("game")
    await expect(coverCard.getAttribute("data-has-cover")).toBe("true")
    await expect(coverCard.querySelector("svg.lucide-gamepad-2")).not.toBeNull()
    await expect(coverCard.textContent).toContain("Game")
    await expect(coverCard.textContent).toContain("Play")

    await waitFor(async () => {
      await expect(fallbackCard.getAttribute("data-has-cover")).toBe("false")
      await expect(fallbackCard.querySelector('svg[data-fallback-kind="game"]')).not.toBeNull()
    }, { timeout: 5000 })
    await expect(fallbackCard.textContent).toContain("Play")

    await expect(pageCard.getAttribute("data-page-type")).toBe("page")
    await expect(pageCard.textContent).toContain("Open")
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)

    await userEvent.click(coverCard)
    await waitFor(async () => {
      const sheet = document.querySelector<HTMLElement>(`[data-testid="${tid.openArtifactSheet}"]`)
      const share = document.querySelector<HTMLElement>(`[data-testid="${tid.openArtifactShareTrigger}"]`)
      const header = sheet?.querySelector<HTMLElement>("header") ?? null
      await expect(sheet).not.toBeNull()
      await expect(share).not.toBeNull()
      await expect(header).not.toBeNull()
      await expect(getComputedStyle(header!).borderBottomWidth).toBe("0px")
      await expect(sheet!.querySelector('[data-slot="sheet-description"]')?.textContent).toBe("Game")
    }, { timeout: 8000 })

    await userEvent.keyboard("{Escape}")
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.openArtifactSheet}"]`)).toBeNull()
    }, { timeout: 5000 })
  },
}

export const GameSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={gameWithCoverPage} />,
  play: async () => {
    await assertUnifiedToolbarGeometry({
      expectedTheme: "light",
      minButtons: 3,
      waitForTestId: tid.openArtifactShareTrigger,
      expectBorderlessHeader: true,
      openShare: true,
    })
    const sheet = document.querySelector<HTMLElement>(`[data-testid="${tid.openArtifactSheet}"]`)!
    const header = sheet.querySelector<HTMLElement>("header")!
    const surfaceBody = header.nextElementSibling as HTMLElement | null
    await expect(header).not.toBeNull()
    await expect(header.querySelector("svg.lucide-gamepad-2")).not.toBeNull()
    await expect(header.querySelector("span.truncate")?.textContent).toBe("Starlight Rally")
    await expect(getComputedStyle(header).borderBottomWidth).toBe("0px")
    await expect(sheet.querySelector('[data-slot="sheet-description"]')?.textContent).toBe("Game")
    await expect(sheet.querySelector(`[data-testid="${tid.sheetCornerActions}"]`)).toBeNull()
    await expect(surfaceBody).not.toBeNull()
    await expect(header.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      surfaceBody!.getBoundingClientRect().top + 0.5,
    )
    const frame = sheet.querySelector<HTMLElement>(`[data-testid="${tid.openArtifactFrame}"]`)
    if (frame) {
      await expect(header.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        frame.getBoundingClientRect().top + 0.5,
      )
    }
  },
}

export const GameSheetMobileDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile1" } },
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={gameWithCoverPage} />,
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await assertUnifiedToolbarGeometry({
      expectedTheme: "dark",
      minButtons: 2,
      waitForTestId: tid.openArtifactShareTrigger,
      expectBorderlessHeader: true,
    })
    const sheet = document.querySelector<HTMLElement>(`[data-testid="${tid.openArtifactSheet}"]`)!
    const header = sheet.querySelector<HTMLElement>("header")!
    const surfaceBody = header.nextElementSibling as HTMLElement | null
    await expect(header).not.toBeNull()
    await expect(getComputedStyle(header).borderBottomWidth).toBe("0px")
    await expect(sheet.querySelector(`[data-testid="${tid.sheetCornerActions}"]`)).toBeNull()
    await expect(surfaceBody).not.toBeNull()
    await expect(header.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      surfaceBody!.getBoundingClientRect().top + 0.5,
    )
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
  },
}

export const SideContainer: Story = {
  render: () => <OpenSheetExample page={docPage} />,
  play: async () => {
    await assertUnifiedToolbarGeometry({
      expectedTheme: "light",
      minButtons: 3,
      waitForTestId: tid.openArtifactShareTrigger,
      openShare: true,
    })
  },
}

export const RevokedState: Story = {
  render: () => <OpenSheetExample page={revokedPage} />,
}

export const PublicShareLoading: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <main className="fixed inset-0 flex flex-col bg-background">
      <PageLoadingOverlay title="Q4 Architecture Brief" label="Opening page…" />
    </main>
  ),
}

export const DocReader: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <div className="h-170 bg-background">
      <AlookDocReader
        title="Alook In-House Docs Spec"
        markdown={sampleDocMarkdown}
        parsedDoc={sampleDocAst}
        headings={sampleDocHeadings}
        updatedAt="2026-12-10T12:00:00.000Z"
        fullscreen
      />
    </div>
  ),
}

export const DocReaderMermaid: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <div className="min-h-screen bg-background">
      <AlookDocReader
        title="Release Architecture & Rollout"
        markdown={sampleMermaidDocMarkdown}
        parsedDoc={sampleMermaidDocAst}
        headings={sampleMermaidDocHeadings}
        updatedAt="2026-12-26T12:00:00.000Z"
        fullscreen
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    await waitFor(
      () => {
        const svgs = canvasElement.querySelectorAll('[data-streamdown="mermaid"] [role="img"] svg')
        const alerts = canvasElement.querySelectorAll('[data-streamdown="mermaid"] [role="alert"]')
        if (svgs.length < 2 || alerts.length < 1) {
          throw new Error(`Waiting for mermaid diagrams (${svgs.length} svgs, ${alerts.length} alerts)`)
        }
      },
      { timeout: 10000 },
    )
  },
}

function InteractiveDocEditorExample() {
  const [title, setTitle] = useState("Alook In-House Docs Spec")
  return (
    <div className="h-170 bg-background">
      <AlookDocEditor
        title={title}
        initialDoc={sampleDocAst}
        initialMarkdown={sampleDocMarkdown}
        fullscreen={false}
        saving={false}
        onTitleChange={setTitle}
        onDirtyChange={fn()}
        onSave={fn()}
      />
    </div>
  )
}

export const DocEditor: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <InteractiveDocEditorExample />,
}

const readonlyStaticPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-readonly",
  type: "page",
  title: "Q4 Architecture Brief",
}

const readonlyMarkdownDocPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-doc-readonly",
  type: "docs",
  title: "Alook In-House Docs Spec",
}

const readonlySlidesPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-slides-readonly",
  type: "slides",
  title: "Design System Review",
}

export const ReadonlyPageSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={readonlyStaticPage} />,
}

const editableLongTitleDocPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-doc-long-title",
  type: "docs",
  title: "Alook Employee Avatar — Production Prompt Spec",
}

export const EditableDocSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={editableLongTitleDocPage} />,
  play: async () => {
    const header = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(`[data-testid="${tid.openArtifactSheet}"] header`)
      if (!el) throw new Error("Doc sheet header not rendered yet")
      return el
    }, { timeout: 5000 })
    const srTitle = header.querySelector<HTMLElement>('[data-slot="sheet-title"]')
    await expect(srTitle).not.toBeNull()
    await expect(srTitle?.classList.contains("sr-only")).toBe(true)

    const visibleTitle = header.querySelector<HTMLElement>("span.truncate")
    await expect(visibleTitle).not.toBeNull()
    const style = getComputedStyle(visibleTitle!)
    await expect(style.fontSize).toBe("14px")
    await expect(style.whiteSpace).toBe("nowrap")
    await expect(style.textOverflow).toBe("ellipsis")
    await expect(style.overflowX).toBe("hidden")

    const headerRect = header.getBoundingClientRect()
    const titleRect = visibleTitle!.getBoundingClientRect()
    await expect(Math.round(headerRect.height)).toBe(56)
    await expect(titleRect.height).toBeLessThanOrEqual(24)
    await expect(titleRect.top).toBeGreaterThanOrEqual(headerRect.top)
    await expect(titleRect.bottom).toBeLessThanOrEqual(headerRect.bottom)

    await assertUnifiedToolbarGeometry({
      expectedTheme: "light",
      minButtons: 4,
      waitForTestId: tid.docEditButton,
      expectBorderlessHeader: true,
    })
  },
}

export const EditableDocSheetMobileDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={editableLongTitleDocPage} />,
  play: async () => {
    await assertUnifiedToolbarGeometry({
      expectedTheme: "dark",
      minButtons: 3,
      waitForTestId: tid.docEditButton,
      expectBorderlessHeader: true,
      editAndCheckSave: { editTestId: tid.docEditButton, saveTestId: tid.docSaveButton },
      checkScale125: true,
    })
  },
}

export const ReadonlyDocSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={readonlyMarkdownDocPage} />,
}

export const EditableSlidesSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={slidesPage} />,
  play: async () => {
    await assertUnifiedToolbarGeometry({
      expectedTheme: "light",
      minButtons: 6,
      waitForTestId: tid.slidesEditButton,
      expectBorderlessHeader: true,
    })
  },
}

export const EditableSlidesSheetMobileDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={slidesPage} />,
  play: async () => {
    await assertUnifiedToolbarGeometry({
      expectedTheme: "dark",
      minButtons: 4,
      waitForTestId: tid.slidesEditButton,
      expectBorderlessHeader: true,
      editAndCheckSave: { editTestId: tid.slidesEditButton, saveTestId: tid.slidesSaveButton },
      checkScale125: true,
      narrowWidthPx: 375,
    })
  },
}

const customThemeSlidesPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-slides-custom-theme",
  type: "slides",
  title: "Living Botanical Archive",
}

const alookDarkSlidesPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-slides-alook-dark",
  type: "slides",
  title: "Built for Late-Night Shipping",
}

export const ReadonlySlidesSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={readonlySlidesPage} />,
}

export const AlookDarkSlides: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={alookDarkSlidesPage} />,
}

export const CustomThemeSlides: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={customThemeSlidesPage} />,
}

const dashboardSheetPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-dashboard",
  type: "dashboard",
  title: "Q4 Product Pulse",
}

export const DashboardSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={dashboardSheetPage} />,
  play: async () => {
    await assertUnifiedToolbarGeometry({
      expectedTheme: "light",
      minButtons: 3,
      waitForTestId: tid.openArtifactShareTrigger,
      openShare: true,
    })
    const viewport = document.querySelector<HTMLElement>(
      `[data-testid="${tid.openArtifactSheet}"] [data-slot="scroll-area-viewport"]`,
    )
    await expect(viewport).not.toBeNull()
    await expect(parseFloat(getComputedStyle(viewport!).borderTopLeftRadius)).toBeGreaterThanOrEqual(12)
  },
}

export const DashboardSheetMobileDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={dashboardSheetPage} />,
  play: async () => {
    await assertUnifiedToolbarGeometry({
      expectedTheme: "dark",
      minButtons: 2,
      waitForTestId: tid.openArtifactShareTrigger,
      openShare: true,
      checkScale125: true,
    })
  },
}

export const ShipmasToolbarConcentricity: Story = {
  parameters: { layout: "fullscreen", isolatedThemeSurface: true },
  render: () => (
    <div className="grid grid-cols-1 gap-4 p-6 sm:grid-cols-2">
      {(["light", "dark"] as const).map((mode) => (
        <div
          key={mode}
          data-shipmas-toolbar-panel={mode}
          data-tn-mode={mode}
          data-theme-mode={mode}
          className={`alook-tn ${festiveLights.theme} flex items-center justify-between rounded-xl p-6`}
        >
          <span className="text-sm font-medium text-foreground">Shipmas {mode}</span>
          <ArtifactActionBar>
            <Button type="button" variant="ghost" size="sm" className={ARTIFACT_TOOLBAR_BTN_CLASS}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              className={ARTIFACT_TOOLBAR_PRIMARY_BTN_CLASS}
            >
              Save
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled
              className={ARTIFACT_TOOLBAR_PRIMARY_BTN_CLASS}
            >
              Saved
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Close ${mode}`}
              className={ARTIFACT_TOOLBAR_ICON_BTN_CLASS}
            >
              ×
            </Button>
          </ArtifactActionBar>
        </div>
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    for (const mode of ["light", "dark"] as const) {
      const panel = canvasElement.querySelector<HTMLElement>(
        `[data-shipmas-toolbar-panel="${mode}"]`,
      )
      await expect(panel).not.toBeNull()
      const buttons = Array.from(panel!.querySelectorAll<HTMLButtonElement>("button"))
      await expect(buttons.length).toBe(4)
      for (const btn of buttons) {
        const cs = getComputedStyle(btn)
        await expect(parseFloat(cs.borderTopLeftRadius)).toBeGreaterThanOrEqual(14)
        await expect(cs.boxShadow).not.toContain("3px 3px 0px")
        await expect(parseFloat(cs.borderTopWidth)).toBeLessThanOrEqual(1)
      }
    }
  },
}

const longTocDocPage: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-doc-long-toc",
  type: "docs",
  title: "Multi-Client Sync & Scroll Spec",
}

const longTocMarkdown = [
  "# Multi-Client Sync & Scroll Spec",
  ...Array.from({ length: 18 }, (_, i) => [
    "",
    i % 2 === 1
      ? `### ${i + 1}. Subsection Contract & Mobile Safe Area (${i + 1})`
      : `## ${i + 1}. Section Overview & Scroll Bounds (${i + 1})`,
    "",
    `Notes covering section ${i + 1}.`,
  ]).flat(),
].join("\n")

const longTocAst = stripLeadingMatchingTitleHeading(
  markdownToDocJson(longTocMarkdown),
  longTocDocPage.title,
)
const longTocHeadings = extractDocHeadings(longTocAst)

const longTocHandler = http.get("*/api/community/pages/storybook-page-doc-long-toc/doc", () =>
  communityJson({
    id: longTocDocPage.id,
    type: "docs",
    title: longTocDocPage.title,
    markdown: longTocMarkdown,
    doc: longTocAst,
    headings: longTocHeadings,
    etag: "etag_long_toc",
    updatedAt: "2027-01-02T09:00:00.000Z",
    canEdit: true,
    canManageShare: true,
  }),
)

async function assertTocPopoverBoundedAndScrollable() {
  const trigger = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>(`[data-testid="${tid.docTocTrigger}"]`)
    if (!el) throw new Error("TOC trigger not ready")
    return el
  }, { timeout: 8000 })
  await userEvent.click(trigger)

  const popover = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="popover-content"]')
    if (!el) throw new Error("TOC popover not open")
    return el
  })
  const vp = popover.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
  await expect(vp).not.toBeNull()
  await expect(vp!.scrollHeight).toBeGreaterThan(vp!.clientHeight + 80)

  await waitFor(async () => {
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
    const popRect = popover.getBoundingClientRect()
    await expect(vp!.getBoundingClientRect().bottom).toBeLessThanOrEqual(popRect.bottom + 1)
  })

  vp!.scrollTop = vp!.scrollHeight
  vp!.dispatchEvent(new Event("scroll"))
  await expect(vp!.scrollTop).toBeGreaterThan(0)
  const items = popover.querySelectorAll<HTMLButtonElement>("li button")
  await expect(items).toHaveLength(18)
  const settledPopRect = popover.getBoundingClientRect()
  const lastRect = items[17]!.getBoundingClientRect()
  await expect(lastRect.bottom).toBeLessThanOrEqual(settledPopRect.bottom + 2)
  await expect(lastRect.top).toBeGreaterThanOrEqual(settledPopRect.top)
}

export const DocTocPopoverMobileDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile1" } },
  parameters: { layout: "fullscreen", msw: { handlers: [longTocHandler] } },
  render: () => <OpenSheetExample page={longTocDocPage} />,
  play: async () => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await assertTocPopoverBoundedAndScrollable()
  },
}

export const DocTocPopoverDesktopLight125: Story = {
  parameters: { layout: "fullscreen", msw: { handlers: [longTocHandler] } },
  render: () => <OpenSheetExample page={longTocDocPage} />,
  play: async () => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("light")
    const prevFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = "20px"
    try {
      await assertTocPopoverBoundedAndScrollable()
    } finally {
      document.documentElement.style.fontSize = prevFontSize
    }
  },
}

const rail36Markdown = [
  "# Platform Engineering Handbook",
  ...Array.from({ length: 36 }, (_, i) => [
    "",
    i % 3 === 1
      ? `### ${i + 1}. Detailed Sub-Section Contract & Mobile Boundary (${i + 1})`
      : `## ${i + 1}. System Module Overview & Scroll Invariants (${i + 1})`,
    "",
    `Invariant details for section ${i + 1}.`,
  ]).flat(),
].join("\n")

const rail36Ast = stripLeadingMatchingTitleHeading(
  markdownToDocJson(rail36Markdown),
  "Platform Engineering Handbook",
)
const rail36Headings = extractDocHeadings(rail36Ast)

export const DocReaderFullscreenTocRailScroll: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <div className="flex h-screen flex-col overflow-hidden bg-background">
      <AlookDocReader
        title="Platform Engineering Handbook"
        markdown={rail36Markdown}
        parsedDoc={rail36Ast}
        headings={rail36Headings}
        updatedAt="2027-01-02T09:00:00.000Z"
        fullscreen
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const nav = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLElement>("nav[aria-label]")
      if (!el) throw new Error("Fullscreen TOC rail not mounted")
      return el
    })
    const vp = nav.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    await expect(vp).not.toBeNull()
    await expect(nav.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight + 1)
    await expect(vp!.scrollHeight).toBeGreaterThan(vp!.clientHeight + 150)

    vp!.scrollTop = vp!.scrollHeight
    vp!.dispatchEvent(new Event("scroll"))
    await expect(vp!.scrollTop).toBeGreaterThan(0)
    const items = nav.querySelectorAll<HTMLButtonElement>("li button")
    await expect(items).toHaveLength(36)
    await expect(items[35]!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      nav.getBoundingClientRect().bottom + 2,
    )
  },
}

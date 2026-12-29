import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState } from "react"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { Message } from "@/components/community/messages/message"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import { OpenArtifactSheet } from "@/components/community/messages/media/open-artifact-sheet"
import { AlookDocEditor } from "@/components/community/pages/alook-doc-editor"
import { AlookDocReader } from "@/components/community/pages/alook-doc-reader"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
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

export const SideContainer: Story = {
  render: () => <OpenSheetExample page={docPage} />,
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
    await expect(Math.round(headerRect.height)).toBe(48)
    await expect(titleRect.height).toBeLessThanOrEqual(24)
    await expect(titleRect.top).toBeGreaterThanOrEqual(headerRect.top)
    await expect(titleRect.bottom).toBeLessThanOrEqual(headerRect.bottom)
  },
}

export const ReadonlyDocSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={readonlyMarkdownDocPage} />,
}

export const EditableSlidesSheet: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <OpenSheetExample page={slidesPage} />,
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

import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useEffect, useRef, useState } from "react"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures, BusinessFixtures } from "../../preview/business-fixtures"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import { PageSharePopover, type PageShareWriterSummary } from "@/components/community/messages/media/page-share-popover"
import { ComposerView } from "@/components/community/messages/composer/composer-view"
import type { SkillPickerCandidate } from "@/hooks/community/use-composer-skill-picker"
import { AlookDocSheetSurface } from "@/components/community/pages/alook-doc-sheet-body"
import { SKILL_ENTRY_PATH } from "@/lib/community/media/page-bundle-api"
import { ARTIFACT_TOOLBAR_ICON_BTN_CLASS } from "@/components/community/pages/page-loading-overlay"
import { Button } from "@/components/ui/button"
import { ListFilter, Share } from "@/components/icons/lucide"
import type { ChannelRefCandidate } from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_CHANNEL_REF_STATE } from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import type { AlookPageEmbed, AlookSkillAssetItem } from "@/lib/community/media/open-artifact"

const skillPageCard: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-skill-release-notes",
  type: "skill",
  title: "Release Notes Helper",
  excerpt: "Drafts crisp weekly release notes from merged PRs, grouping highlights, fixes, and upgrade steps.",
}

const docPageCard: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-markdown-doc",
  type: "docs",
  title: "Q4 Architecture Brief",
  excerpt: "Plain Markdown stored in R2 with zero-hydration editorial reading and lazy Tiptap editing.",
}

const sampleSlashSkills: SkillPickerCandidate[] = [
  {
    id: "storybook-page-skill-release-notes",
    title: "Release Notes Helper",
    excerpt: "Drafts crisp weekly release notes from merged PRs, grouping highlights and fixes.",
  },
  {
    id: "storybook-page-skill-deploy-check",
    title: "Deploy Sanity Check",
    excerpt: "Verifies staging migrations, health checks, and rollback steps before shipping.",
  },
  {
    id: "storybook-page-skill-bug-triage",
    title: "Bug Triage Playbook",
    excerpt: "Reproduces bug reports, tags severity, and prepares minimal reproduction notes.",
  },
]

const sampleSlashChannels: ChannelRefCandidate[] = [
  {
    id: "demo-general",
    name: "general",
    serverId: "demo-studio",
    serverName: "Studio",
    serverDiscriminator: "4012",
  },
  {
    id: "demo-releases",
    name: "releases",
    serverId: "demo-studio",
    serverName: "Studio",
    serverDiscriminator: "4012",
  },
  {
    id: "demo-engineering",
    name: "engineering",
    serverId: "demo-studio",
    serverName: "Studio",
    serverDiscriminator: "4012",
  },
]

const sampleSkillAssets: AlookSkillAssetItem[] = [
  {
    path: "notes.txt",
    size: 420,
    contentType: "text/plain",
  },
  {
    path: "scripts/collect_prs.py",
    size: 2458,
    contentType: "text/x-python",
  },
  {
    path: "references/style-guide.md",
    size: 1843,
    contentType: "text/markdown",
  },
  {
    path: "assets/release-template.json",
    size: 840,
    contentType: "application/json",
  },
]

const sampleSkillPreviewByPath: Record<string, string> = {
  "notes.txt": [
    "Weekly Release Notes Checklist",
    "",
    "1. Pull merged PRs since the previous tag and group highlights by user impact.",
    "2. Keep each line concise and avoid exposing internal build paths.",
  ].join("\n"),
  "scripts/collect_prs.py": [
    '"""Collect merged PRs since last tag."""',
    "import json, subprocess, sys",
    "",
    "def list_prs(since_tag: str) -> list:",
    '    cmd = ["gh", "pr", "list",',
    '           "--state", "merged",',
    '           "--json", "number,title"]',
    "    raw = subprocess.check_output(",
    "        cmd, text=True",
    "    )",
    "    return json.loads(raw)",
    "",
    'if __name__ == "__main__":',
    '    tag = (sys.argv[1:] or ["v26.12"])[0]',
    "    print(json.dumps(list_prs(tag)))",
  ].join("\n"),
  "references/style-guide.md": [
    "# Release Notes Style Guide",
    "",
    "Lead with **user impact** and keep inline tokens like `alook page upload` clear.",
    "",
    "## Writing Rules",
    "",
    "- Start with user benefit.",
    "- Keep each bullet under 18 words.",
    "",
    "| Section | Tone |",
    "| --- | --- |",
    "| Highlights | Concrete outcome |",
    "| Fixes | Exact symptom resolved |",
    "",
    "```bash",
    "alook page upload --file ./release-notes.md",
    "```",
  ].join("\n"),
  "assets/release-template.json": '{\n  "sections": ["Highlights", "Fixes", "Upgrade Notes"]\n}',
}

function CardAndComposerShowcase({ mobile = false }: { mobile?: boolean }) {
  const pickerFileInputRef = useRef<HTMLInputElement>(null)
  const chipFileInputRef = useRef<HTMLInputElement>(null)
  const slashAnchorRef = useRef<HTMLSpanElement>(null)
  const [ready, setReady] = useState(false)
  const [pendingSkill, setPendingSkill] = useState<AlookPageEmbed | null>(skillPageCard)

  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true))
    return () => cancelAnimationFrame(id)
  }, [])

  return (
    <BusinessFixtures>
      <div
        className={
          mobile
            ? "flex w-full flex-col bg-background px-3 py-4"
            : "flex w-full flex-col bg-background p-6"
        }
      >
        <section className="flex flex-col gap-3">
          <span className="text-xs font-semibold leading-snug text-muted-foreground">
            {mobile ? "Chat Skill Card" : "Chat Cards · Skill (Monochrome Blocks) vs Doc"}
          </span>
          <div className={mobile ? "flex flex-col gap-3" : "grid grid-cols-2 gap-4"}>
            <OpenArtifactCard page={skillPageCard} onOpen={fn()} />
            {!mobile && <OpenArtifactCard page={docPageCard} onOpen={fn()} />}
          </div>
        </section>

        <section className="mt-8 flex flex-col">
          <span className="text-xs font-semibold leading-snug text-muted-foreground">
            Unified / Picker · Alook Skills + Channels
          </span>
          <div className="mt-84 pt-2">
            <ComposerView
              isForumThreadBody={false}
              outerClassName="relative"
              dragging={false}
              onDragEnter={fn()}
              onDragLeave={fn()}
              onDragOver={fn()}
              onDrop={fn()}
              mentionPopup={EMPTY_MENTION_STATE}
              mentionPresentation={{ status: "ready" }}
              channelRefPopup={{
                items: sampleSlashChannels,
                selectedIndex: 0,
                command: ready ? fn() : null,
                getRect: () => slashAnchorRef.current?.getBoundingClientRect() ?? null,
              }}
              channelRefPresentation={{ status: "ready" }}
              slashSkills={sampleSlashSkills}
              onSelectSlashSkill={(skill) => {
                setPendingSkill({
                  kind: "alook_page",
                  id: skill.id,
                  type: "skill",
                  title: skill.title,
                  excerpt: skill.excerpt,
                })
              }}
              pendingFiles={[]}
              removePendingFile={fn()}
              fileInputRef={pickerFileInputRef}
              onFileSelect={fn()}
              editor={null}
              editorContent={(
                <div className="min-h-6 text-base leading-normal text-foreground">
                  <span>Run </span>
                  <span ref={slashAnchorRef} className="font-medium text-foreground">
                    /
                  </span>
                </div>
              )}
              hideAttach={false}
              showSend={true}
              sendDisabled={true}
              onSend={fn()}
              onUploadFile={fn()}
            />
          </div>
        </section>

        <section className="mt-7 flex flex-col gap-3">
          <span className="text-xs font-semibold leading-snug text-muted-foreground">
            Composer · Pending Skill Chip
          </span>
          <ComposerView
            isForumThreadBody={false}
            outerClassName="relative"
            dragging={false}
            onDragEnter={fn()}
            onDragLeave={fn()}
            onDragOver={fn()}
            onDrop={fn()}
            mentionPopup={EMPTY_MENTION_STATE}
            mentionPresentation={{ status: "ready" }}
            channelRefPopup={EMPTY_CHANNEL_REF_STATE}
            pendingPage={pendingSkill}
            onRemovePendingPage={() => setPendingSkill(null)}
            pendingFiles={[]}
            removePendingFile={fn()}
            fileInputRef={chipFileInputRef}
            onFileSelect={fn()}
            editor={null}
            editorContent={(
              <div className="min-h-6 text-base leading-normal text-foreground">
                Draft Friday&apos;s changelog from this week&apos;s merged PRs.
              </div>
            )}
            hideAttach={false}
            showSend={true}
            sendDisabled={false}
            onSend={fn()}
            onUploadFile={fn()}
          />
        </section>
      </div>
    </BusinessFixtures>
  )
}

function SkillSheetShowcase({
  mobile = false,
  selectedPath = SKILL_ENTRY_PATH,
  sidebarOpen = true,
  mobileTreeOpen = false,
  heightClass = "h-165",
}: {
  mobile?: boolean
  selectedPath?: string
  sidebarOpen?: boolean
  mobileTreeOpen?: boolean
  heightClass?: string
}) {
  return (
    <AccountFixtures>
      <div
        className={
          mobile
            ? "flex h-245 w-full flex-col overflow-hidden bg-background"
            : `flex ${heightClass} w-full flex-col overflow-hidden border border-border bg-background shadow-(--e2)`
        }
      >
        <AlookDocSheetSurface
          openNonce={1}
          page={skillPageCard}
          open={true}
          fullscreen={false}
          onToggleFullscreen={fn()}
          onClose={fn()}
          titleSlot={(title, srOnly) =>
            srOnly ? (
              <span className="sr-only">{title}</span>
            ) : (
              <span className="truncate text-sm font-medium leading-snug text-foreground">
                {title}
              </span>
            )
          }
          tocTrigger={() => (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Contents"
              className={ARTIFACT_TOOLBAR_ICON_BTN_CLASS}
            >
              <ListFilter className="size-4" aria-hidden="true" />
            </Button>
          )}
          shareTrigger={() => (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Share"
              className={ARTIFACT_TOOLBAR_ICON_BTN_CLASS}
            >
              <Share className="size-4" aria-hidden="true" />
            </Button>
          )}
          skillAssets={sampleSkillAssets}
          initialSelectedSkillPath={selectedPath}
          initialSidebarOpen={sidebarOpen}
          initialMobileTreeOpen={mobileTreeOpen}
          skillPreviewTextByPath={sampleSkillPreviewByPath}
        />
      </div>
    </AccountFixtures>
  )
}

const meta = {
  title: "Web/Business/Alook Skill Page",
  component: CardAndComposerShowcase,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof CardAndComposerShowcase>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopCardAndComposer: Story = {
  render: () => <CardAndComposerShowcase mobile={false} />,
}

export const DesktopSkillTreeMarkdown: Story = {
  render: () => (
    <div className="bg-muted/35 p-4">
      <SkillSheetShowcase
        mobile={false}
        selectedPath={SKILL_ENTRY_PATH}
        sidebarOpen={true}
        heightClass="h-165"
      />
    </div>
  ),
}

export const DesktopSkillTreeCodeFile: Story = {
  render: () => (
    <div className="bg-muted/35 p-4">
      <SkillSheetShowcase
        mobile={false}
        selectedPath="scripts/collect_prs.py"
        sidebarOpen={true}
        heightClass="h-165"
      />
    </div>
  ),
}

export const DesktopSkillTreeCollapsed: Story = {
  render: () => (
    <div className="bg-muted/35 p-4">
      <SkillSheetShowcase
        mobile={false}
        selectedPath={SKILL_ENTRY_PATH}
        sidebarOpen={false}
        heightClass="h-155"
      />
    </div>
  ),
}

export const MobileCardAndComposer: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => <CardAndComposerShowcase mobile={true} />,
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
  },
}

export const MobileSkillSheetDefault: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => (
    <SkillSheetShowcase
      mobile={true}
      selectedPath={SKILL_ENTRY_PATH}
      mobileTreeOpen={false}
    />
  ),
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
  },
}

export const MobileSkillSheetDrawerOpen: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => (
    <SkillSheetShowcase
      mobile={true}
      selectedPath="scripts/collect_prs.py"
      mobileTreeOpen={true}
    />
  ),
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
  },
}

export const MobileSkillSheetCodeFile: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => (
    <SkillSheetShowcase
      mobile={true}
      selectedPath="scripts/collect_prs.py"
      mobileTreeOpen={false}
    />
  ),
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    const preview = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLElement>('[data-slot="skill-file-preview"]')
      if (!el) throw new Error("Code preview not mounted")
      return el
    })
    await expect(preview.getAttribute("data-preview-kind")).toBe("code")
    await expect(preview.querySelector("pre")).not.toBeNull()
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
  },
}

export const DesktopSkillSupportingMarkdown: Story = {
  render: () => (
    <div className="bg-muted/35 p-4">
      <SkillSheetShowcase
        mobile={false}
        selectedPath="references/style-guide.md"
        sidebarOpen={true}
        heightClass="h-165"
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const preview = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLElement>('[data-slot="skill-file-preview"]')
      if (!el) throw new Error("Markdown preview not mounted")
      return el
    })
    await expect(preview.getAttribute("data-preview-kind")).toBe("markdown")
    const header = canvasElement.querySelector<HTMLElement>('[data-slot="skill-asset-header"]')
    await expect(header).not.toBeNull()
    await expect(header!.querySelector("h1")?.textContent).toBe("Release Notes Style Guide")
    await expect(canvasElement.querySelectorAll("article h1")).toHaveLength(1)
    await expect(preview.querySelector("table")).not.toBeNull()
    await expect(preview.querySelector("pre")).not.toBeNull()
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
  },
}

export const MobileSkillSupportingMarkdownDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile1" } },
  render: () => (
    <SkillSheetShowcase
      mobile={true}
      selectedPath="references/style-guide.md"
      mobileTreeOpen={false}
    />
  ),
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    const preview = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLElement>('[data-slot="skill-file-preview"]')
      if (!el) throw new Error("Mobile markdown preview not mounted")
      return el
    })
    await expect(preview.getAttribute("data-preview-kind")).toBe("markdown")
    await expect(canvasElement.querySelectorAll("article h1")).toHaveLength(1)
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
  },
}

export const DesktopSkillSupportingText: Story = {
  render: () => (
    <div className="bg-muted/35 p-4">
      <SkillSheetShowcase
        mobile={false}
        selectedPath="notes.txt"
        sidebarOpen={true}
        heightClass="h-165"
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const preview = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLElement>('[data-slot="skill-file-preview"]')
      if (!el) throw new Error("Text preview not mounted")
      return el
    })
    await expect(preview.getAttribute("data-preview-kind")).toBe("text")
    await expect(preview.querySelector("pre")).toBeNull()
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
  },
}

const sampleShareWriters: PageShareWriterSummary[] = [
  {
    userId: "user-maya-chen",
    handle: "maya#2208",
    displayName: "Maya Chen",
    avatarUrl: "/landing/people/nina.webp",
    isBot: false,
  },
  {
    userId: "bot-toni-6453",
    handle: "Toni#6453",
    displayName: "Toni",
    avatarUrl: null,
    isBot: true,
  },
]

export const SharePopoverDefaultZeroWriters: Story = {
  render: () => (
    <BusinessFixtures>
      <div className="flex h-115 w-full items-start justify-end bg-background p-6">
        <PageSharePopover
          pageId={skillPageCard.id}
          page={skillPageCard}
          canManageShare={true}
          preview={{
            defaultOpen: true,
            canManageShare: true,
            publicAccess: true,
            shareUrl: "https://page.alook.ai/p/release-notes-helper",
            writers: [],
          }}
        />
      </div>
    </BusinessFixtures>
  ),
}

export const SharePopoverOwnerWithWriters: Story = {
  render: () => (
    <BusinessFixtures>
      <div className="flex h-115 w-full items-start justify-end bg-background p-6">
        <PageSharePopover
          pageId={skillPageCard.id}
          page={skillPageCard}
          canManageShare={true}
          preview={{
            defaultOpen: true,
            canManageShare: true,
            publicAccess: true,
            shareUrl: "https://page.alook.ai/p/release-notes-helper",
            writers: sampleShareWriters,
          }}
        />
      </div>
    </BusinessFixtures>
  ),
}

const manyShareWriters: PageShareWriterSummary[] = [
  ...sampleShareWriters,
  { userId: "user-liam-park", handle: "liam#3104", displayName: "Liam Park", avatarUrl: null },
  { userId: "user-nora-patel", handle: "nora#4412", displayName: "Nora Patel", avatarUrl: null },
  { userId: "user-sam-rivera", handle: "sam#5521", displayName: "Sam Rivera", avatarUrl: null },
  { userId: "user-owen-brooks", handle: "owen#6630", displayName: "Owen Brooks", avatarUrl: null },
  { userId: "user-hannah-kim", handle: "hannah#7749", displayName: "Hannah Kim", avatarUrl: null },
  { userId: "user-aria-vance", handle: "aria#8858", displayName: "Aria Vance", avatarUrl: null },
  { userId: "user-noah-lin", handle: "noah#9967", displayName: "Noah Lin", avatarUrl: null },
]

export const SharePopoverManyWritersScroll: Story = {
  render: () => (
    <BusinessFixtures>
      <div className="flex h-135 w-full items-start justify-end bg-background p-6">
        <PageSharePopover
          pageId={skillPageCard.id}
          page={skillPageCard}
          canManageShare={true}
          preview={{
            defaultOpen: true,
            canManageShare: true,
            publicAccess: true,
            shareUrl: "https://page.alook.ai/p/release-notes-helper",
            writers: manyShareWriters,
          }}
        />
      </div>
    </BusinessFixtures>
  ),
  play: async () => {
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="page-share-writers"]')
      if (!el) throw new Error("Writers card not rendered")
      return el
    })
    const vp = card.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    await expect(vp).not.toBeNull()
    await expect(vp!.scrollHeight).toBeGreaterThan(vp!.clientHeight + 60)
    await expect(vp!.getBoundingClientRect().bottom).toBeLessThanOrEqual(card.getBoundingClientRect().bottom + 1)

    vp!.scrollTop = vp!.scrollHeight
    vp!.dispatchEvent(new Event("scroll"))
    await expect(vp!.scrollTop).toBeGreaterThan(0)
    const rows = card.querySelectorAll<HTMLElement>('[data-slot="page-share-writer-row"]')
    await expect(rows).toHaveLength(9)
    const lastRect = rows[8]!.getBoundingClientRect()
    await expect(lastRect.bottom).toBeLessThanOrEqual(card.getBoundingClientRect().bottom + 2)
  },
}

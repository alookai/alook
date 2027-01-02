import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act, fireEvent, screen, waitFor, within } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { DesktopPaneItemContext } from "@/contexts/community/desktop-pane-context"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { clearMermaidSvgCache } from "@/hooks/community/use-message-block-actions"
import * as streamdownPlugins from "@/lib/streamdown-plugins"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import { PageSharePopover } from "@/components/community/messages/media/page-share-popover"
import * as openArtifact from "@/lib/community/media/open-artifact"
import * as bundleApi from "@/lib/community/media/page-bundle-api"
import { tid } from "@/lib/community/testids"
import { AlookDocSheetSurface } from "./alook-doc-sheet-body"
import { PageBundleAssetViewer } from "./page-bundle-file-tree"

vi.mock("./alook-doc-editor", () => ({
  AlookDocEditor: ({
    title,
    onDirtyChange,
    getMarkdownRef,
    onSave,
  }: {
    title: string
    onDirtyChange: (dirty: boolean) => void
    getMarkdownRef: { current: (() => string) | null }
    onSave: () => void
  }) => {
    getMarkdownRef.current = () => "# Edited Markdown\n\nUpdated body."
    return (
      <div data-testid="mock-doc-editor" data-title={title}>
        <button type="button" onClick={() => onDirtyChange(true)}>mark-dirty</button>
        <button type="button" onClick={onSave}>trigger-save</button>
      </div>
    )
  },
}))

const SKILL_PAGE: openArtifact.AlookPageEmbed = {
  kind: "alook_page",
  id: "pg_skill_1",
  type: "skill",
  title: "Release Notes Helper",
  excerpt: "Drafts weekly release notes from merged PRs.",
}

const SAMPLE_ASSETS: bundleApi.PageBundleAssetItem[] = [
  { path: "notes.txt", size: 512, contentType: "text/plain", etag: "etag-txt-1" },
  { path: "scripts/collect_prs.py", size: 2458, contentType: "text/x-python", etag: "etag-py-1" },
  { path: "references/style-guide.md", size: 1843, contentType: "text/markdown", etag: "etag-md-1" },
  { path: "assets/logo.png", size: 4096, contentType: "image/png" },
  { path: "assets/huge.txt", size: 300 * 1024, contentType: "text/plain" },
]

function makeSkillDoc(overrides: Partial<openArtifact.AlookDocPayload> = {}): openArtifact.AlookDocPayload {
  return {
    id: SKILL_PAGE.id,
    type: "skill",
    title: SKILL_PAGE.title,
    markdown: "# Release Notes Helper\n\nRun the script and summarize highlights.",
    etag: "doc-etag-1",
    canEdit: true,
    canManageShare: true,
    updatedAt: "2027-01-01T12:00:00Z",
    skillMeta: { name: "release-notes-helper", description: "Drafts crisp weekly release notes." },
    assets: SAMPLE_ASSETS,
    ...overrides,
  }
}

function stubSendBeacon() {
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })
  return sendBeacon
}

async function readBeaconEvents(sendBeacon: ReturnType<typeof stubSendBeacon>) {
  const batches = await Promise.all(
    sendBeacon.mock.calls.map((c) =>
      (c[1] as Blob).text().then((t) => JSON.parse(t) as { events: Array<Record<string, unknown>> }),
    ),
  )
  return batches.flatMap((b) => b.events)
}

function renderSkillSheet(
  docPayload: openArtifact.AlookDocPayload,
  extra: Partial<Parameters<typeof AlookDocSheetSurface>[0]> = {},
) {
  const fetchDocSpy = vi.spyOn(openArtifact, "fetchDocContent").mockResolvedValue(docPayload)
  const rendered = renderCommunity(
    <AlookDocSheetSurface
      openNonce={1}
      page={SKILL_PAGE}
      open={true}
      fullscreen={false}
      onToggleFullscreen={vi.fn()}
      onClose={vi.fn()}
      titleSlot={(title, srOnly) => (
        <span className={srOnly ? "sr-only" : undefined}>{title}</span>
      )}
      tocTrigger={() => <span data-testid="toc-trigger" />}
      shareTrigger={() => <span data-testid="share-trigger" />}
      {...extra}
    />,
  )
  return { ...rendered, fetchDocSpy }
}

beforeEach(() => {
  if (typeof globalThis.IntersectionObserver === "undefined") {
    globalThis.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
      root = null
      rootMargin = ""
      thresholds = []
    } as unknown as typeof IntersectionObserver
  }
})

afterEach(() => {
  resetAnalyticsFoundationForTests()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("Surface 1: OpenArtifactCard for skill pages", () => {
  it("renders monochrome centered Blocks card with zero cover/assets fetch and zero divider rule", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const onOpen = vi.fn()
    const { container } = renderCommunity(
      <OpenArtifactCard page={SKILL_PAGE} sourceMessageId="msg_9" onOpen={onOpen} />,
    )

    const card = screen.getByTestId(tid.openArtifactCard(SKILL_PAGE.id))
    expect(card.getAttribute("data-page-type")).toBe("skill")
    expect(card.getAttribute("data-has-cover")).toBe("false")
    expect(card.textContent).toContain("Release Notes Helper")
    expect(card.textContent).toContain("Skill")
    expect(card.querySelector("img")).toBeNull()
    expect(card.querySelector("iframe")).toBeNull()
    expect(container.querySelector("[class*='docPreviewRule']")).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()

    fireEvent.click(card)
    expect(onOpen).toHaveBeenCalledWith({ ...SKILL_PAGE, sourceMessageId: "msg_9" })
  })
})

describe("Surface 2: Skill Detail Sheet + PageBundleFileTree", () => {
  it("preserves SKILL.md YAML frontmatter across edit saves and 409 conflict reloads", async () => {
    const fmV1 = "---\nname: release-notes-helper\ndescription: v1\ncustom: keep-me\n---"
    const fmV2 = "---\nname: release-notes-helper\ndescription: v2-server\ncustom: updated\n---"
    const saveDocSpy = vi.spyOn(openArtifact, "saveDocContent")
      .mockRejectedValueOnce(new openArtifact.AlookDocConflictError("conflict", {
        title: "Release Notes Helper",
        markdown: `${fmV2}\n\n# Server Body`,
        etag: "doc-etag-2",
        updatedAt: "2027-01-01T13:00:00Z",
      }))
      .mockResolvedValueOnce(makeSkillDoc({
        id: "pg_skill_fm",
        markdown: `${fmV2}\n\n# Edited Markdown\n\nUpdated body.`,
        etag: "doc-etag-3",
      }))

    renderSkillSheet(
      makeSkillDoc({
        id: "pg_skill_fm",
        markdown: `${fmV1}\n\n# Original Body`,
        assets: [],
      }),
      { page: { ...SKILL_PAGE, id: "pg_skill_fm" } },
    )

    const editBtn = await screen.findByTestId(tid.docEditButton)
    fireEvent.click(editBtn)
    const editor = await screen.findByTestId("mock-doc-editor")
    fireEvent.click(within(editor).getByRole("button", { name: "mark-dirty" }))
    fireEvent.click(screen.getByTestId(tid.docSaveButton))

    await waitFor(() => {
      expect(saveDocSpy).toHaveBeenNthCalledWith(
        1,
        "pg_skill_fm",
        expect.objectContaining({
          markdown: `${fmV1}\n\n# Edited Markdown\n\nUpdated body.`,
          ifMatch: "doc-etag-1",
        }),
      )
      expect(screen.getByRole("button", { name: /reload/i })).toBeTruthy()
    })

    // Reloading conflict updates doc.markdown to fmV2; next save preserves fmV2 verbatim
    fireEvent.click(screen.getByRole("button", { name: /reload/i }))
    const reloadedEditor = await screen.findByTestId("mock-doc-editor")
    fireEvent.click(within(reloadedEditor).getByRole("button", { name: "mark-dirty" }))
    fireEvent.click(screen.getByTestId(tid.docSaveButton))

    await waitFor(() => {
      expect(saveDocSpy).toHaveBeenNthCalledWith(
        2,
        "pg_skill_fm",
        expect.objectContaining({
          markdown: `${fmV2}\n\n# Edited Markdown\n\nUpdated body.`,
          ifMatch: "doc-etag-2",
        }),
      )
    })
  })

  it("renders collapsible tree, marks closed drawer inert, deduplicates SKILL.md, and has no Add file", async () => {
    const withEntryDup: bundleApi.PageBundleAssetItem[] = [
      { path: bundleApi.SKILL_ENTRY_PATH, size: 120, contentType: "text/markdown" },
      ...SAMPLE_ASSETS,
    ]
    const { container } = renderSkillSheet(makeSkillDoc({ assets: withEntryDup }))

    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-file-tree-rail"]')).not.toBeNull()
    })
    expect(container.querySelector('input[type="file"]')).toBeNull()
    expect(screen.queryByRole("button", { name: /add file/i })).toBeNull()

    const rail = container.querySelector('[data-slot="skill-file-tree-rail"]') as HTMLElement
    expect(rail.className).toContain("rounded-tr-2xl")
    // SKILL.md is deduplicated when backend assets include SKILL.md
    expect(within(rail).getAllByRole("button", { name: "SKILL.md" })).toHaveLength(1)

    // Collapsible folder expands by default and collapses on click
    const scriptsFolder = within(rail).getByRole("button", { name: "scripts" })
    expect(scriptsFolder.hasAttribute("data-panel-open")).toBe(true)
    expect(within(rail).getByRole("button", { name: "collect_prs.py" })).toBeTruthy()
    fireEvent.click(scriptsFolder)
    await waitFor(() => {
      expect(scriptsFolder.hasAttribute("data-panel-open")).toBe(false)
    })
    fireEvent.click(scriptsFolder)
    await waitFor(() => {
      expect(scriptsFolder.hasAttribute("data-panel-open")).toBe(true)
    })

    // Desktop PanelLeft toggle hides and restores rail
    const desktopToggle = container.querySelector(
      '[data-skill-nav-toggle="skill-sidebar-toggle"]',
    ) as HTMLButtonElement
    expect(desktopToggle.getAttribute("aria-expanded")).toBe("true")
    fireEvent.click(desktopToggle)
    expect(container.querySelector('[data-slot="skill-file-tree-rail"]')).toBeNull()
    expect(desktopToggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(desktopToggle)
    expect(container.querySelector('[data-slot="skill-file-tree-rail"]')).not.toBeNull()

    // Closed mobile drawer is inert; open drawer drops inert and closes on Escape / file select
    const mobileToggle = container.querySelector(
      '[data-skill-nav-toggle="skill-mobile-drawer-toggle"]',
    ) as HTMLButtonElement
    const drawer = container.querySelector('[data-slot="skill-mobile-file-drawer"]') as HTMLElement
    expect(drawer.getAttribute("data-open")).toBe("false")
    expect(drawer.hasAttribute("inert")).toBe(true)
    fireEvent.click(mobileToggle)
    expect(drawer.getAttribute("data-open")).toBe("true")
    expect(drawer.hasAttribute("inert")).toBe(false)
    fireEvent.keyDown(window, { key: "Escape" })
    expect(drawer.getAttribute("data-open")).toBe("false")
    expect(drawer.hasAttribute("inert")).toBe(true)
    fireEvent.click(mobileToggle)
    fireEvent.click(within(drawer).getByRole("button", { name: "SKILL.md" }))
    expect(drawer.getAttribute("data-open")).toBe("false")
  })

  it("renders embedded Side Panel drawer toggle and keeps rail collapsed by default", async () => {
    vi.spyOn(openArtifact, "fetchDocContent").mockResolvedValue(makeSkillDoc({ id: "pg_skill_embedded" }))
    const { container } = renderCommunity(
      <DesktopPaneItemContext.Provider value={{ active: true, close: vi.fn(), guard: () => () => {} }}>
        <AlookDocSheetSurface
          openNonce={1}
          page={{ ...SKILL_PAGE, id: "pg_skill_embedded" }}
          open={true}
          fullscreen={false}
          onToggleFullscreen={vi.fn()}
          onClose={vi.fn()}
          titleSlot={(title, srOnly) => (
            <span className={srOnly ? "sr-only" : undefined}>{title}</span>
          )}
          tocTrigger={() => <span />}
          shareTrigger={() => <span />}
        />
      </DesktopPaneItemContext.Provider>,
    )

    const embeddedToggle = await waitFor(() => {
      const btn = container.querySelector('[data-skill-nav-toggle="skill-embedded-drawer-toggle"]')
      expect(btn).not.toBeNull()
      return btn as HTMLButtonElement
    })
    expect(container.querySelector('[data-slot="skill-file-tree-rail"]')).toBeNull()
    const drawer = container.querySelector('[data-slot="skill-mobile-file-drawer"]') as HTMLElement
    expect(drawer.className).not.toContain("md:hidden")
    expect(drawer.getAttribute("data-open")).toBe("false")

    fireEvent.click(embeddedToggle)
    expect(drawer.getAttribute("data-open")).toBe("true")
    fireEvent.click(within(drawer).getByRole("button", { name: "collect_prs.py" }))
    expect(drawer.getAttribute("data-open")).toBe("false")
  })

  it("auto-hides file tree and PanelLeft toggles for single-file skills", async () => {
    const { container } = renderSkillSheet(makeSkillDoc({ assets: [] }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-metadata-header"]')).not.toBeNull()
    })
    expect(container.querySelector('[data-slot="skill-file-tree-rail"]')).toBeNull()
    expect(container.querySelector('[data-slot="skill-mobile-file-drawer"]')).toBeNull()
    expect(container.querySelector('[data-skill-nav-toggle="skill-sidebar-toggle"]')).toBeNull()
    expect(container.querySelector('[data-skill-nav-toggle="skill-mobile-drawer-toggle"]')).toBeNull()
  })

  it("previews code, saves with If-Match + invalidation + WAE, handles 409, and confirms delete", async () => {
    const sendBeacon = stubSendBeacon()
    const fetchTextSpy = vi.spyOn(bundleApi, "fetchPageBundleAssetText")
      .mockResolvedValueOnce({ text: "print('v1')", etag: "etag-py-1" })
      .mockRejectedValueOnce(new Error("reload failed"))
      .mockResolvedValueOnce({ text: "print('server-v2')", etag: "etag-py-2" })
    const saveTextSpy = vi.spyOn(bundleApi, "savePageBundleAssetText")
      .mockRejectedValueOnce(new bundleApi.PageAssetConflictError("Updated elsewhere", "etag-py-2"))
      .mockRejectedValueOnce(new Error("temporary save failure"))
      .mockRejectedValueOnce(new bundleApi.PageAssetConflictError("Updated elsewhere", "etag-py-2"))
      .mockResolvedValueOnce({ path: "scripts/collect_prs.py", size: 3072, etag: "etag-py-3" })
    const deleteSpy = vi.spyOn(bundleApi, "deletePageBundleAsset")
      .mockRejectedValueOnce(new Error("delete failed"))
      .mockResolvedValueOnce(undefined)

    const { container, fetchDocSpy } = renderSkillSheet(makeSkillDoc())
    const rail = await waitFor(() => {
      const el = container.querySelector('[data-slot="skill-file-tree-rail"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    const initialDocFetches = fetchDocSpy.mock.calls.length

    fireEvent.click(within(rail).getByRole("button", { name: "collect_prs.py" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("print('v1')")
    })
    expect(container.querySelector("iframe")).toBeNull()
    expect(container.querySelector('[data-slot="skill-asset-header"]')?.textContent).toContain(
      "release-notes-helper/scripts/",
    )
    expect(container.querySelector('[data-slot="skill-asset-actions"]')?.textContent).toContain("2.4\u00A0KB")

    // Edit -> 409 conflict -> Overwrite error (Save stays enabled!) -> Reload error -> Reload ok -> Save ok
    fireEvent.click(screen.getByTestId(tid.docEditButton))
    const textarea = screen.getByLabelText("collect_prs.py") as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "print('local-v2')" } })
    fireEvent.click(screen.getByTestId(tid.docSaveButton))
    await waitFor(() => {
      expect(saveTextSpy).toHaveBeenCalledWith(
        SKILL_PAGE.id,
        expect.objectContaining({ path: "scripts/collect_prs.py", ifMatch: "etag-py-1" }),
      )
      expect(screen.getByRole("button", { name: /reload/i })).toBeTruthy()
    })

    fireEvent.click(screen.getByRole("button", { name: /overwrite/i }))
    await waitFor(() => {
      expect(saveTextSpy).toHaveBeenLastCalledWith(
        SKILL_PAGE.id,
        expect.objectContaining({ path: "scripts/collect_prs.py", ifMatch: "etag-py-2" }),
      )
    })
    expect((screen.getByTestId(tid.docSaveButton) as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(screen.getByTestId(tid.docSaveButton))
    await waitFor(() => expect(screen.getByRole("button", { name: /reload/i })).toBeTruthy())

    fireEvent.click(screen.getByRole("button", { name: /reload/i }))
    await waitFor(() => expect(fetchTextSpy).toHaveBeenCalledTimes(2))

    fireEvent.click(screen.getByRole("button", { name: /reload/i }))
    await waitFor(() => {
      expect(fetchTextSpy).toHaveBeenCalledTimes(3)
      expect((screen.getByLabelText("collect_prs.py") as HTMLTextAreaElement).value).toBe("print('server-v2')")
    })

    fireEvent.change(screen.getByLabelText("collect_prs.py"), { target: { value: "print('v3')" } })
    fireEvent.click(screen.getByTestId(tid.docSaveButton))
    await waitFor(() => {
      expect(saveTextSpy).toHaveBeenLastCalledWith(
        SKILL_PAGE.id,
        expect.objectContaining({ path: "scripts/collect_prs.py", text: "print('v3')", ifMatch: "etag-py-2" }),
      )
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("print('v3')")
    })
    expect(container.querySelector('[data-slot="skill-asset-actions"]')?.textContent).toContain("3\u00A0KB")
    await waitFor(() => expect(fetchDocSpy.mock.calls.length).toBeGreaterThan(initialDocFetches))

    // Delete via ConfirmDialog: cancel first, then fail once, then succeed + invalidate doc query
    const actions = container.querySelector('[data-slot="skill-asset-actions"]') as HTMLElement
    fireEvent.click(within(actions).getByRole("button", { name: /delete/i }))
    const cancelDialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(cancelDialog).getByRole("button", { name: /cancel/i }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())

    fireEvent.click(within(actions).getByRole("button", { name: /delete/i }))
    const failDialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(failDialog).getByRole("button", { name: /delete/i }))
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1))

    fireEvent.click(within(failDialog).getByRole("button", { name: /delete/i }))
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenLastCalledWith(SKILL_PAGE.id, "scripts/collect_prs.py", undefined)
      expect(container.querySelector('[data-slot="skill-metadata-header"]')).not.toBeNull()
    })

    await act(async () => { flushAnalyticsEvents() })
    const events = await readBeaconEvents(sendBeacon)
    const names = events.map((e) => e.name)
    expect(names).toContain("page.asset_save")
    expect(names).toContain("page.asset_delete")
    for (const ev of events) expect(parseAnalyticsEvent(ev)).not.toBeNull()
  })

  it("edits .md assets in Textarea without deadlock, falls back eyebrow to title, and blocks read-only", async () => {
    const fetchTextSpy = vi.spyOn(bundleApi, "fetchPageBundleAssetText")
      .mockResolvedValue({ text: "# Style Guide\n\nKeep it concise.", etag: "etag-md-1" })

    // skillMeta absent -> eyebrow falls back to doc.title
    const { container, unmount } = renderSkillSheet(
      makeSkillDoc({ id: "pg_skill_md_unified", skillMeta: undefined }),
      { page: { ...SKILL_PAGE, id: "pg_skill_md_unified" } },
    )
    const rail = await waitFor(() => {
      const el = container.querySelector('[data-slot="skill-file-tree-rail"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })

    const mdSaveSpy = vi.spyOn(bundleApi, "savePageBundleAssetText")
      .mockRejectedValueOnce(new Error("transient save fail"))
      .mockResolvedValueOnce({ path: "references/style-guide.md", size: 64, etag: "etag-md-2" })
    fireEvent.click(within(rail).getByRole("button", { name: "style-guide.md" }))
    await waitFor(() => {
      const preview = container.querySelector('[data-slot="skill-file-preview"]')
      expect(preview?.getAttribute("data-preview-kind")).toBe("markdown")
      expect(preview?.textContent).toContain("Keep it concise.")
    })
    const mdHeader = container.querySelector('[data-slot="skill-asset-header"]') as HTMLElement
    expect(mdHeader.querySelector("h1")?.textContent).toBe("Style Guide")
    expect(mdHeader.textContent).toContain("Release Notes Helper/references/style-guide.md")
    expect(container.querySelectorAll("article h1")).toHaveLength(1)
    expect(container.querySelector('[data-slot="skill-file-preview"] pre')).toBeNull()

    fireEvent.click(screen.getByTestId(tid.docEditButton))
    expect(screen.queryByTestId("mock-doc-editor")).toBeNull()
    const mdTextarea = screen.getByLabelText("style-guide.md") as HTMLTextAreaElement
    fireEvent.change(mdTextarea, { target: { value: "# Style Guide\n\nUpdated line." } })
    fireEvent.click(screen.getByTestId(tid.docSaveButton))
    await waitFor(() => expect(mdSaveSpy).toHaveBeenCalledTimes(1))
    // Save button stays enabled after failed save (no deadlock)
    expect((screen.getByTestId(tid.docSaveButton) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId(tid.docSaveButton))
    await waitFor(() => {
      expect(mdSaveSpy).toHaveBeenNthCalledWith(
        2,
        "pg_skill_md_unified",
        expect.objectContaining({
          path: "references/style-guide.md",
          text: "# Style Guide\n\nUpdated line.",
        }),
      )
    })

    // Binary & >256 KiB hide Edit and skip fetch
    fetchTextSpy.mockClear()
    const railAfter = container.querySelector('[data-slot="skill-file-tree-rail"]') as HTMLElement
    fireEvent.click(within(railAfter).getByRole("button", { name: "logo.png" }))
    expect(screen.queryByTestId(tid.docEditButton)).toBeNull()
    expect(fetchTextSpy).not.toHaveBeenCalled()

    fireEvent.click(within(railAfter).getByRole("button", { name: "huge.txt" }))
    expect(screen.queryByTestId(tid.docEditButton)).toBeNull()
    expect(fetchTextSpy).not.toHaveBeenCalled()
    unmount()

    // Read-only (non-family) leaks ZERO Edit or Delete controls
    const roPage = { ...SKILL_PAGE, id: "pg_skill_readonly" }
    const ro = renderSkillSheet(
      makeSkillDoc({ id: roPage.id, canEdit: false, canManageShare: false }),
      { page: roPage },
    )
    const roRail = await waitFor(() => {
      const el = ro.container.querySelector('[data-slot="skill-file-tree-rail"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    expect(screen.queryByTestId(tid.docEditButton)).toBeNull()
    fireEvent.click(within(roRail).getByRole("button", { name: "style-guide.md" }))
    await waitFor(() => {
      expect(ro.container.querySelector('[data-slot="skill-asset-actions"]')).not.toBeNull()
    })
    expect(screen.queryByTestId(tid.docEditButton)).toBeNull()
    expect(within(ro.container.querySelector('[data-slot="skill-asset-actions"]') as HTMLElement)
      .queryByRole("button", { name: /delete/i })).toBeNull()
  })

  it("resets selected bundle file on pageId switch and handles fetch retry, download, and Cmd+S", async () => {
    const fetchTextSpy = vi.spyOn(bundleApi, "fetchPageBundleAssetText")
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ text: "hello root", etag: "etag-txt-1" })
    const saveTextSpy = vi.spyOn(bundleApi, "savePageBundleAssetText")
      .mockResolvedValueOnce({ path: "notes.txt", size: 12, etag: "etag-txt-2" })
    const pageA = { ...SKILL_PAGE, id: "pg_skill_retry" }
    const pageB = { ...SKILL_PAGE, id: "pg_skill_other", title: "Other Skill" }
    vi.spyOn(openArtifact, "fetchDocContent").mockImplementation(async (id) =>
      id === pageB.id
        ? makeSkillDoc({ id: pageB.id, title: pageB.title })
        : makeSkillDoc({ id: pageA.id }),
    )

    const { container, rerender } = renderCommunity(
      <AlookDocSheetSurface
        openNonce={1}
        page={pageA}
        open={true}
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(title, srOnly) => <span className={srOnly ? "sr-only" : undefined}>{title}</span>}
        tocTrigger={() => <span />}
        shareTrigger={() => <span />}
      />,
    )
    const rail = await waitFor(() => {
      const el = container.querySelector('[data-slot="skill-file-tree-rail"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })

    fireEvent.click(within(rail).getByRole("button", { name: "notes.txt" }))
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy())
    fireEvent.click(screen.getByRole("button", { name: /retry/i }))
    await waitFor(() => {
      expect(fetchTextSpy).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("hello root")
    })

    const actions = container.querySelector('[data-slot="skill-asset-actions"]') as HTMLElement
    fireEvent.click(within(actions).getByRole("button", { name: /download/i }))

    fireEvent.click(screen.getByTestId(tid.docEditButton))
    const textarea = screen.getByLabelText("notes.txt") as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "updated root" } })
    fireEvent.keyDown(textarea, { key: "s", metaKey: true })
    await waitFor(() => {
      expect(saveTextSpy).toHaveBeenCalledWith(
        "pg_skill_retry",
        expect.objectContaining({ path: "notes.txt", text: "updated root", ifMatch: "etag-txt-1" }),
      )
    })

    // Switching pageId resets selection back to SKILL.md
    rerender(
      <AlookDocSheetSurface
        openNonce={2}
        page={pageB}
        open={true}
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(title, srOnly) => <span className={srOnly ? "sr-only" : undefined}>{title}</span>}
        tocTrigger={() => <span />}
        shareTrigger={() => <span />}
      />,
    )
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-metadata-header"]')).not.toBeNull()
      expect(container.querySelector('[data-slot="skill-asset-header"]')).toBeNull()
    })
  })

  it("renders supporting .md/.mdx as safe editorial prose, .txt unboxed, and code in CodeBlockView", async () => {
    clearMermaidSvgCache()
    const renderMermaid = vi.fn(async () => ({
      svg: '<svg viewBox="0 0 100 40"><text>Flow</text></svg>',
    }))
    const getMermaidSpy = vi.spyOn(streamdownPlugins.mermaid, "getMermaid").mockReturnValue({
      initialize: vi.fn(),
      render: renderMermaid,
    })
    const typedAssets: bundleApi.PageBundleAssetItem[] = [
      { path: "references/motion.md", size: 640, contentType: "text/markdown" },
      { path: "references/guide.mdx", size: 220, contentType: "text/plain" },
      { path: "references/csharp.md", size: 64, contentType: "text/markdown" },
      { path: "references/README.MD", size: 96, contentType: "text/plain" },
      { path: "references/title-only.md", size: 40, contentType: "text/markdown" },
      { path: "references/empty.md", size: 4, contentType: "text/markdown" },
      { path: "notes.txt", size: 120, contentType: "text/plain" },
      { path: "NOTES.TXT", size: 80, contentType: "text/plain" },
      { path: "empty.txt", size: 3, contentType: "text/plain" },
      { path: "LICENSE", size: 80, contentType: "text/plain" },
      { path: "scripts/collect_prs.py", size: 160, contentType: "text/x-python" },
    ]
    const mdRich = [
      "---",
      "name: motion-spec",
      "---",
      "",
      "# Motion Guidelines",
      "",
      "Visit [Docs](https://example.com/docs), [Support](mailto:hi@example.com),",
      "[Section](#tokens), or [Bad](javascript:alert(1)).",
      "",
      "![Diagram](/api/community/pages/pg_skill_types/assets/a.png)",
      "![Unsafe](javascript:alert(2))",
      "",
      "## Tokens",
      "",
      "| Surface | Duration |",
      "| --- | --- |",
      "| Popover | 200ms |",
      "",
      "```css",
      ".drawer { opacity: 1; }",
      "```",
      "",
      "```",
      "plain",
      "```",
      "",
      "```",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
    ].join("\n")

    const previewMap: Record<string, string> = {
      "references/motion.md": mdRich,
      "references/guide.mdx": "Plain lead without H1.\n\n- First item",
      "references/csharp.md": "# C#\n\nBody for C#.",
      "references/README.MD": "# Title ###\r\nCRLF body line.",
      "references/title-only.md": "# Heading Only",
      "references/empty.md": "   ",
      "notes.txt": "Line one\n\nLine two",
      "NOTES.TXT": "Uppercase plain text.",
      "empty.txt": "   ",
      LICENSE: "MIT License",
      "scripts/collect_prs.py": "print('ok')",
    }
    vi.spyOn(bundleApi, "fetchPageBundleAssetText").mockImplementation(async (_id, relPath) => ({
      text: previewMap[relPath] ?? "",
      etag: `etag-${relPath}`,
    }))

    try {
      const { container } = renderSkillSheet(
        makeSkillDoc({ id: "pg_skill_types", assets: typedAssets }),
        { page: { ...SKILL_PAGE, id: "pg_skill_types" } },
      )
      const rail = await waitFor(() => {
        const el = container.querySelector('[data-slot="skill-file-tree-rail"]')
        expect(el).not.toBeNull()
        return el as HTMLElement
      })

      // 1. Supporting .md: frontmatter stripped, H1 promoted, table + code + mermaid + safe links/images
      fireEvent.click(within(rail).getByRole("button", { name: "motion.md" }))
      await waitFor(() => {
        const preview = container.querySelector('[data-slot="skill-file-preview"]')
        expect(preview?.getAttribute("data-preview-kind")).toBe("markdown")
        expect(preview?.querySelector("table")).not.toBeNull()
      })
      const header = container.querySelector('[data-slot="skill-asset-header"]') as HTMLElement
      expect(header.querySelector("h1")?.textContent).toBe("Motion Guidelines")
      expect(header.textContent).toContain("release-notes-helper/references/motion.md")
      expect(container.querySelectorAll("article h1")).toHaveLength(1)
      expect(container.textContent).not.toContain("name: motion-spec")

      const preview = container.querySelector('[data-slot="skill-file-preview"]') as HTMLElement
      expect(within(preview).getByRole("link", { name: "Docs" })).toHaveAttribute("target", "_blank")
      expect(within(preview).getByRole("link", { name: "Support" })).toHaveAttribute(
        "href",
        "mailto:hi@example.com",
      )
      expect(within(preview).getByRole("link", { name: "Section" })).toHaveAttribute("href", "#tokens")
      expect(within(preview).queryByRole("link", { name: "Bad" })).toBeNull()
      expect(preview.textContent).toContain("Bad")
      const imgs = preview.querySelectorAll("img")
      expect(imgs).toHaveLength(1)
      expect(imgs[0]?.getAttribute("src")).toBe("/api/community/pages/pg_skill_types/assets/a.png")
      expect(preview.querySelector("pre code")?.textContent).toContain(".drawer { opacity: 1; }")
      await waitFor(() => {
        expect(preview.querySelector('[data-streamdown="mermaid"] svg')).not.toBeNull()
      })

      // Edit mode preserves raw Markdown + frontmatter verbatim in Textarea
      fireEvent.click(screen.getByTestId(tid.docEditButton))
      const rawTextarea = screen.getByLabelText("motion.md") as HTMLTextAreaElement
      expect(rawTextarea.value).toBe(mdRich)
      fireEvent.click(screen.getByTestId(tid.docCancelButton))

      const activeRail = await waitFor(() => {
        const el = container.querySelector('[data-slot="skill-file-tree-rail"]')
        expect(el).not.toBeNull()
        return el as HTMLElement
      })

      // 2. Supporting .mdx without leading H1 keeps filename header and renders markdown prose
      fireEvent.click(within(activeRail).getByRole("button", { name: "guide.mdx" }))
      await waitFor(() => {
        const mdxPreview = container.querySelector('[data-slot="skill-file-preview"]')
        expect(mdxPreview?.getAttribute("data-preview-kind")).toBe("markdown")
        expect(mdxPreview?.querySelector("ul li")?.textContent).toContain("First item")
      })
      expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("guide.mdx")

      // 2b. CommonMark 4.2 closing hashes (# C# preserved; # Title ### stripped across CRLF) & uppercase .MD
      fireEvent.click(within(activeRail).getByRole("button", { name: "csharp.md" }))
      await waitFor(() => {
        expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("C#")
        expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("Body for C#.")
      })

      fireEvent.click(within(activeRail).getByRole("button", { name: "README.MD" }))
      await waitFor(() => {
        const upperMd = container.querySelector('[data-slot="skill-file-preview"]')
        expect(upperMd?.getAttribute("data-preview-kind")).toBe("markdown")
        expect(upperMd?.textContent).toContain("CRLF body line.")
      })
      expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("Title")

      // 3. Heading-only .md and whitespace-only .md
      fireEvent.click(within(activeRail).getByRole("button", { name: "title-only.md" }))
      await waitFor(() => {
        expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("Heading Only")
      })
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toBe("")

      fireEvent.click(within(activeRail).getByRole("button", { name: "empty.md" }))
      await waitFor(() => {
        expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("Empty document.")
      })

      // 4. Supporting .txt & unknown-ext text/plain render unboxed text without <pre>
      fireEvent.click(within(activeRail).getByRole("button", { name: "notes.txt" }))
      await waitFor(() => {
        const txtPreview = container.querySelector('[data-slot="skill-file-preview"]')
        expect(txtPreview?.getAttribute("data-preview-kind")).toBe("text")
        expect(txtPreview?.textContent).toContain("Line one")
      })
      expect(container.querySelector('[data-slot="skill-file-preview"] pre')).toBeNull()

      fireEvent.click(within(activeRail).getByRole("button", { name: "NOTES.TXT" }))
      await waitFor(() => {
        const upperTxt = container.querySelector('[data-slot="skill-file-preview"]')
        expect(upperTxt?.getAttribute("data-preview-kind")).toBe("text")
        expect(upperTxt?.textContent).toContain("Uppercase plain text.")
      })
      expect(container.querySelector('[data-slot="skill-file-preview"] pre')).toBeNull()

      fireEvent.click(within(activeRail).getByRole("button", { name: "empty.txt" }))
      await waitFor(() => {
        expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("Empty document.")
      })

      fireEvent.click(within(activeRail).getByRole("button", { name: "LICENSE" }))
      await waitFor(() => {
        const licPreview = container.querySelector('[data-slot="skill-file-preview"]')
        expect(licPreview?.getAttribute("data-preview-kind")).toBe("text")
        expect(licPreview?.textContent).toContain("MIT License")
      })

      // 5. Code file preserves borderless CodeBlockView
      fireEvent.click(within(activeRail).getByRole("button", { name: "collect_prs.py" }))
      await waitFor(() => {
        const codePreview = container.querySelector('[data-slot="skill-file-preview"]')
        expect(codePreview?.getAttribute("data-preview-kind")).toBe("code")
        expect(codePreview?.querySelector("pre code")?.textContent).toContain("print('ok')")
      })
    } finally {
      getMermaidSpy.mockRestore()
      clearMermaidSvgCache()
    }
  })

  it("extracts leading H1 in linear time and respects CommonMark indented-code and hashtag edges", async () => {
    const edgeAssets: bundleApi.PageBundleAssetItem[] = [
      { path: "references/redos.md", size: 80_020, contentType: "text/markdown" },
      { path: "references/redos-cr.md", size: 80_020, contentType: "text/markdown" },
      { path: "references/indented.md", size: 40, contentType: "text/markdown" },
      { path: "references/subhead.md", size: 40, contentType: "text/markdown" },
      { path: "references/blank-lead.md", size: 48, contentType: "text/markdown" },
      { path: "references/hashtag.md", size: 32, contentType: "text/markdown" },
      { path: "references/hashes-only.md", size: 24, contentType: "text/markdown" },
      { path: "references/fsharp.md", size: 32, contentType: "text/markdown" },
      { path: "references/crlf.md", size: 40, contentType: "text/markdown" },
    ]
    const redosMd = `# a${" ".repeat(80_000)}x\nBody`
    const redosCrMd = `# ${" ".repeat(80_000)}\r`
    const edgePreviews: Record<string, string> = {
      "references/redos.md": redosMd,
      "references/redos-cr.md": redosCrMd,
      "references/indented.md": "    # not-a-heading\n    code()",
      "references/subhead.md": "## Level Two\n\nSub body.",
      "references/blank-lead.md": "  \r\n\n   # After Blanks\nLead body.",
      "references/hashtag.md": "# #hashtag\n\nTagged body.",
      "references/hashes-only.md": "# ###\n\nBody after empty heading.",
      "references/fsharp.md": "# F#\n\nFunctional notes.",
      "references/crlf.md": "# Title ###\r\n\r\nCRLF body.",
    }
    vi.spyOn(bundleApi, "fetchPageBundleAssetText").mockImplementation(async (_id, relPath) => ({
      text: edgePreviews[relPath] ?? "",
      etag: `etag-${relPath}`,
    }))

    const { container } = renderSkillSheet(
      makeSkillDoc({ id: "pg_skill_h1_edges", assets: edgeAssets }),
      { page: { ...SKILL_PAGE, id: "pg_skill_h1_edges" } },
    )
    const rail = await waitFor(() => {
      const el = container.querySelector('[data-slot="skill-file-tree-rail"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })

    const redosStartMs = performance.now()
    const redosView = renderCommunity(
      <PageBundleAssetViewer
        asset={edgeAssets[0]!}
        skillSlug="release-notes-helper"
        canEdit={false}
        previewText={redosMd}
      />,
    )
    expect(performance.now() - redosStartMs).toBeLessThan(500)
    expect(redosView.container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toMatch(/^a +x$/)
    expect(redosView.container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("Body")
    redosView.unmount()

    // Bare-\r 80 KB whitespace heading must also finish in linear time (< 500ms) and not promote
    const crStartMs = performance.now()
    const crView = renderCommunity(
      <PageBundleAssetViewer
        asset={edgeAssets[1]!}
        skillSlug="release-notes-helper"
        canEdit={false}
        previewText={redosCrMd}
      />,
    )
    expect(performance.now() - crStartMs).toBeLessThan(500)
    expect(crView.container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("redos-cr.md")
    crView.unmount()

    // 4-space indented code block and ## H2 must NOT be promoted as H1
    fireEvent.click(within(rail).getByRole("button", { name: "indented.md" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-file-preview"] pre code')?.textContent).toContain(
        "# not-a-heading",
      )
    })
    expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("indented.md")

    fireEvent.click(within(rail).getByRole("button", { name: "subhead.md" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-file-preview"] h2')?.textContent).toBe("Level Two")
    })
    expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("subhead.md")

    // Leading blank lines + up to 3 spaces promote cleanly
    fireEvent.click(within(rail).getByRole("button", { name: "blank-lead.md" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("After Blanks")
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("Lead body.")
    })

    // # #hashtag promotes to "#hashtag"
    fireEvent.click(within(rail).getByRole("button", { name: "hashtag.md" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("#hashtag")
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("Tagged body.")
    })

    // # ### has empty heading text after stripping closing hashes -> must NOT promote
    fireEvent.click(within(rail).getByRole("button", { name: "hashes-only.md" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain(
        "Body after empty heading.",
      )
    })
    expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("hashes-only.md")

    // # F# preserves trailing hash when not preceded by whitespace
    fireEvent.click(within(rail).getByRole("button", { name: "fsharp.md" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("F#")
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("Functional notes.")
    })

    // # Title ###\r\n\r\nBody strips closing hashes across CRLF
    fireEvent.click(within(rail).getByRole("button", { name: "crlf.md" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-asset-header"] h1')?.textContent).toBe("Title")
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("CRLF body.")
    })
  })
})

describe("Surface 5: PageSharePopover Can edit writers list", () => {
  const writers: bundleApi.PageShareWriterSummary[] = [
    { userId: "u_maya", handle: "maya#2208", displayName: "Maya Chen", isBot: false },
    { userId: "u_toni", handle: "Toni#6453", displayName: "Toni", isBot: true },
  ]

  it("hides Can edit when writers is empty or viewer cannot manage share, and refreshes on reopen", async () => {
    const shareSpy = vi.spyOn(openArtifact, "fetchPageShareState")
      .mockResolvedValueOnce({
        canManage: true,
        publicAccess: true,
        shareUrl: "https://alook.ai/p/1",
        writers: [],
      })
      .mockResolvedValueOnce({
        canManage: true,
        publicAccess: true,
        shareUrl: "https://alook.ai/p/1",
        writers: [writers[0]!],
      })
    const { unmount } = renderCommunity(
      <PageSharePopover pageId={SKILL_PAGE.id} page={SKILL_PAGE} canManageShare={true} />,
    )
    const trigger = screen.getByTestId(tid.openArtifactShareTrigger)
    fireEvent.click(trigger)
    await waitFor(() => expect(screen.getByTestId(tid.openArtifactShareUrl)).toBeTruthy())
    expect(document.querySelector('[data-slot="page-share-writers"]')).toBeNull()
    expect(document.querySelector('input[type="text"]')).toBeNull()

    // Close and reopen -> refreshes writers from server without stale cache
    fireEvent.click(trigger)
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(shareSpy).toHaveBeenCalledTimes(2)
      expect(document.querySelector('[data-slot="page-share-writers"]')?.textContent).toContain("Maya Chen")
    })
    unmount()

    renderCommunity(
      <PageSharePopover
        pageId={SKILL_PAGE.id}
        page={SKILL_PAGE}
        canManageShare={false}
        preview={{ defaultOpen: true, canManageShare: false, publicAccess: true, writers }}
      />,
    )
    expect(document.querySelector('[data-slot="page-share-writers"]')).toBeNull()
  })

  it("renders Can edit list, revokes writer via DELETE + WAE target, and handles revoke failure", async () => {
    const sendBeacon = stubSendBeacon()
    vi.spyOn(openArtifact, "fetchPageShareState").mockResolvedValue({
      canManage: true,
      publicAccess: true,
      shareUrl: "https://alook.ai/p/1",
      writers,
    })
    let resolveFirstRevoke!: (v: { removed: boolean; writers: bundleApi.PageShareWriterSummary[] }) => void
    const revokeSpy = vi.spyOn(bundleApi, "revokePageShareWriter")
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstRevoke = resolve }))
      .mockRejectedValueOnce(new Error("forbidden"))

    renderCommunity(
      <PageSharePopover pageId={SKILL_PAGE.id} page={SKILL_PAGE} canManageShare={true} />,
    )
    fireEvent.click(screen.getByTestId(tid.openArtifactShareTrigger))

    const section = await waitFor(() => {
      const el = document.querySelector('[data-slot="page-share-writers"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    expect(section.textContent).toContain("Can edit")
    expect(section.textContent).toContain("Maya Chen")
    expect(section.textContent).toContain("#2208")
    expect(section.textContent).toContain("Toni")

    const rows = section.querySelectorAll('[data-slot="page-share-writer-row"]')
    const firstBtn = within(rows[0] as HTMLElement).getByRole("button") as HTMLButtonElement
    fireEvent.click(firstBtn)
    expect(firstBtn.disabled).toBe(true)
    expect(revokeSpy).toHaveBeenCalledWith(SKILL_PAGE.id, "u_maya")

    await act(async () => {
      resolveFirstRevoke({ removed: true, writers: [writers[1]!] })
    })
    await waitFor(() => {
      expect(section.querySelectorAll('[data-slot="page-share-writer-row"]')).toHaveLength(1)
    })

    const remainingBtn = within(
      section.querySelector('[data-slot="page-share-writer-row"]') as HTMLElement,
    ).getByRole("button")
    fireEvent.click(remainingBtn)
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy()
    })
    expect(section.querySelectorAll('[data-slot="page-share-writer-row"]')).toHaveLength(1)

    await act(async () => { flushAnalyticsEvents() })
    const events = await readBeaconEvents(sendBeacon)
    const revokeEvents = events.filter((e) => e.name === "page.writer_revoke")
    expect(revokeEvents.map((e) => e.outcome)).toEqual(["ok", "error"])
    expect(revokeEvents.every((e) => e.target === "skill")).toBe(true)
    for (const ev of revokeEvents) expect(parseAnalyticsEvent(ev)).not.toBeNull()
  })

  it("supports preview-mode writer revocation callback in PageSharePopover", () => {
    const onRevokeWriter = vi.fn()
    renderCommunity(
      <PageSharePopover
        pageId={SKILL_PAGE.id}
        page={SKILL_PAGE}
        canManageShare={true}
        preview={{
          defaultOpen: true,
          canManageShare: true,
          publicAccess: true,
          writers,
          onRevokeWriter,
        }}
      />,
    )
    const section = document.querySelector('[data-slot="page-share-writers"]') as HTMLElement
    const firstRow = section.querySelector('[data-slot="page-share-writer-row"]') as HTMLElement
    fireEvent.click(within(firstRow).getByRole("button"))
    expect(onRevokeWriter).toHaveBeenCalledWith("u_maya")
    expect(section.querySelectorAll('[data-slot="page-share-writer-row"]')).toHaveLength(1)
  })
})

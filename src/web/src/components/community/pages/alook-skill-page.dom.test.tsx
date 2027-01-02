import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act, fireEvent, screen, waitFor, within } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import { PageSharePopover } from "@/components/community/messages/media/page-share-popover"
import * as openArtifact from "@/lib/community/media/open-artifact"
import * as bundleApi from "@/lib/community/media/page-bundle-api"
import { tid } from "@/lib/community/testids"
import { formatBundleAssetSize } from "@/lib/community/media/page-bundle-api"
import { AlookDocSheetSurface } from "./alook-doc-sheet-body"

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
  vi.spyOn(openArtifact, "fetchDocContent").mockResolvedValue(docPayload)
  return renderCommunity(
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
  it("renders collapsible file tree, toggles desktop rail & mobile drawer, and has zero Add file inputs", async () => {
    const { container } = renderSkillSheet(makeSkillDoc())

    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-file-tree-rail"]')).not.toBeNull()
    })
    expect(container.querySelector('input[type="file"]')).toBeNull()
    expect(screen.queryByRole("button", { name: /add file/i })).toBeNull()

    const rail = container.querySelector('[data-slot="skill-file-tree-rail"]') as HTMLElement
    expect(rail.className).toContain("rounded-tr-2xl")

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
    const desktopToggle = container.querySelector('[data-skill-nav-toggle="skill-sidebar-toggle"]') as HTMLButtonElement
    expect(desktopToggle.getAttribute("aria-expanded")).toBe("true")
    fireEvent.click(desktopToggle)
    expect(container.querySelector('[data-slot="skill-file-tree-rail"]')).toBeNull()
    expect(desktopToggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(desktopToggle)
    expect(container.querySelector('[data-slot="skill-file-tree-rail"]')).not.toBeNull()

    // Mobile full-screen slide-over drawer opens, closes on Escape, and closes on file selection
    const mobileToggle = container.querySelector('[data-skill-nav-toggle="skill-mobile-drawer-toggle"]') as HTMLButtonElement
    const drawer = container.querySelector('[data-slot="skill-mobile-file-drawer"]') as HTMLElement
    expect(drawer.getAttribute("data-open")).toBe("false")
    fireEvent.click(mobileToggle)
    expect(drawer.getAttribute("data-open")).toBe("true")
    fireEvent.keyDown(window, { key: "Escape" })
    expect(drawer.getAttribute("data-open")).toBe("false")
    fireEvent.click(mobileToggle)
    expect(drawer.getAttribute("data-open")).toBe("true")
    fireEvent.click(within(drawer).getByRole("button", { name: "SKILL.md" }))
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

  it("previews code via fetch text, saves with If-Match + WAE, handles 409 conflict, and deletes with ConfirmDialog", async () => {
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

    const { container } = renderSkillSheet(makeSkillDoc())
    const rail = await waitFor(() => {
      const el = container.querySelector('[data-slot="skill-file-tree-rail"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })

    fireEvent.click(within(rail).getByRole("button", { name: "collect_prs.py" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("print('v1')")
    })
    expect(container.querySelector("iframe")).toBeNull()
    expect(container.querySelector('[data-slot="skill-asset-header"]')?.textContent).toContain(
      "release-notes-helper/scripts/",
    )
    expect(container.querySelector('[data-slot="skill-asset-actions"]')?.textContent).toContain("2.4\u00A0KB")

    // Edit -> 409 conflict -> Reload error -> Reload ok -> Overwrite / Save error / Save success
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

    // Overwrite action from conflict banner sends server etag (fails with non-conflict error)
    fireEvent.click(screen.getByRole("button", { name: /overwrite/i }))
    await waitFor(() => {
      expect(saveTextSpy).toHaveBeenLastCalledWith(
        SKILL_PAGE.id,
        expect.objectContaining({ path: "scripts/collect_prs.py", ifMatch: "etag-py-2" }),
      )
    })

    // Trigger conflict again -> reload failure -> reload success -> save success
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
    expect(container.querySelector('[data-slot="skill-asset-actions"]')?.textContent).toContain("3.0\u00A0KB")

    // Delete via ConfirmDialog: cancel first, then fail once, then succeed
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

  it("renders markdown asset via AlookDocProse/AlookDocEditor, hides Edit on binary/oversized, and blocks read-only edits", async () => {
    const fetchTextSpy = vi.spyOn(bundleApi, "fetchPageBundleAssetText")
      .mockResolvedValue({ text: "# Style Guide\n\nKeep it concise.", etag: "etag-md-1" })

    const { container, unmount } = renderSkillSheet(makeSkillDoc())
    const rail = await waitFor(() => {
      const el = container.querySelector('[data-slot="skill-file-tree-rail"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })

    // .md file opens AlookDocProse, enters AlookDocEditor, and saves via onSave
    const mdSaveSpy = vi.spyOn(bundleApi, "savePageBundleAssetText")
      .mockResolvedValueOnce({ path: "references/style-guide.md", size: 64, etag: "etag-md-2" })
    fireEvent.click(within(rail).getByRole("button", { name: "style-guide.md" }))
    await waitFor(() => {
      expect(container.querySelector('[data-slot="skill-file-preview"]')?.textContent).toContain("Style Guide")
    })
    fireEvent.click(screen.getByTestId(tid.docEditButton))
    const mdEditor = await waitFor(() => screen.getByTestId("mock-doc-editor"))
    fireEvent.click(within(mdEditor).getByRole("button", { name: "mark-dirty" }))
    fireEvent.click(within(mdEditor).getByRole("button", { name: "trigger-save" }))
    await waitFor(() => {
      expect(mdSaveSpy).toHaveBeenCalledWith(
        SKILL_PAGE.id,
        expect.objectContaining({
          path: "references/style-guide.md",
          text: "# Edited Markdown\n\nUpdated body.",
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

  it("handles fetch error + retry, Cmd/Ctrl+S shortcut, download link, and byte/KB/MB formatting", async () => {
    expect(formatBundleAssetSize(512)).toBe("512\u00A0B")
    expect(formatBundleAssetSize(2458)).toBe("2.4\u00A0KB")
    expect(formatBundleAssetSize(24 * 1024)).toBe("24\u00A0KB")
    expect(formatBundleAssetSize(2 * 1024 * 1024)).toBe("2.0\u00A0MB")

    const fetchTextSpy = vi.spyOn(bundleApi, "fetchPageBundleAssetText")
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ text: "hello root", etag: "etag-txt-1" })
    const saveTextSpy = vi.spyOn(bundleApi, "savePageBundleAssetText")
      .mockResolvedValueOnce({ path: "notes.txt", size: 12, etag: "etag-txt-2" })

    const { container } = renderSkillSheet(
      makeSkillDoc({ id: "pg_skill_retry" }),
      { page: { ...SKILL_PAGE, id: "pg_skill_retry" } },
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

    // Download button creates anchor without throwing
    const actions = container.querySelector('[data-slot="skill-asset-actions"]') as HTMLElement
    fireEvent.click(within(actions).getByRole("button", { name: /download/i }))

    // Edit + Cmd+S shortcut saves directly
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
  })
})

describe("Surface 5: PageSharePopover Can edit writers list", () => {
  const writers: bundleApi.PageShareWriterSummary[] = [
    { userId: "u_maya", handle: "maya#2208", displayName: "Maya Chen", isBot: false },
    { userId: "u_toni", handle: "Toni#6453", displayName: "Toni", isBot: true },
  ]

  it("hides Can edit when writers is empty or viewer cannot manage share, with zero add-writer form", async () => {
    vi.spyOn(openArtifact, "fetchPageShareState").mockResolvedValue({
      canManage: true,
      publicAccess: true,
      shareUrl: "https://alook.ai/p/1",
      writers: [],
    })
    const { unmount } = renderCommunity(
      <PageSharePopover pageId={SKILL_PAGE.id} page={SKILL_PAGE} canManageShare={true} />,
    )
    fireEvent.click(screen.getByTestId(tid.openArtifactShareTrigger))
    await waitFor(() => expect(screen.getByTestId(tid.openArtifactShareUrl)).toBeTruthy())
    expect(document.querySelector('[data-slot="page-share-writers"]')).toBeNull()
    expect(document.querySelector('input[type="text"]')).toBeNull()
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

  it("renders Can edit list, revokes writer via DELETE + WAE, and handles revoke failure gracefully", async () => {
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

    // First revoke shows in-flight disabled button, then removes row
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

    // Second revoke fails -> preserves row and shows error alert
    const remainingBtn = within(section.querySelector('[data-slot="page-share-writer-row"]') as HTMLElement)
      .getByRole("button")
    fireEvent.click(remainingBtn)
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy()
    })
    expect(section.querySelectorAll('[data-slot="page-share-writer-row"]')).toHaveLength(1)

    await act(async () => { flushAnalyticsEvents() })
    const events = await readBeaconEvents(sendBeacon)
    const revokeEvents = events.filter((e) => e.name === "page.writer_revoke")
    expect(revokeEvents.map((e) => e.outcome)).toEqual(["ok", "error"])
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

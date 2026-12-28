import "fake-indexeddb/auto"
import { keys } from "idb-keyval"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { ApplicationOwnerProvider, createApplicationOwner } from "@/lib/application-owner"
import {
  invalidateHtmlPreviewSourceMemoryCache,
  isHtmlPreviewSourceCacheKey,
  readHtmlPreviewMemorySource,
} from "@/lib/community/media/html-preview-source-cache"
import * as storage from "@/lib/query-cache-store"
import { clearAllPersistedCaches, createIdbPersister } from "@/lib/query-persister"
import { tid } from "@/lib/community/testids"
import { MessageBlockActionsContext } from "../markdown/message-block-action-bar"
import { HtmlAttachmentPreview } from "./html-attachment-preview"

const file = {
  id: "a-idb-1",
  name: "cached-demo.html",
  contentType: "text/html",
  kind: "file" as const,
  url: "/api/community/channels/c1/attachments/a-idb-1",
  size: "120 B",
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  invalidateHtmlPreviewSourceMemoryCache()
  await clearAllPersistedCaches()
})

describe("HtmlAttachmentPreview IndexedDB source cache", () => {
  it("fetches raw HTML on cold miss, persists to IDB, and serves subsequent cold-memory loads from IDB", async () => {
    const persister = createIdbPersister("sandbox-idb-viewer")
    expect(await persister.isCurrent()).toBe(true)
    await persister.rememberAccountIdentity(
      { id: "sandbox-idb-viewer", email: "sandbox-idb-viewer@example.test" },
      () => {},
    )
    const rawHtml = "<!doctype html><html><body><p>Persisted HTML</p></body></html>"
    const fetchMock = vi.fn(async () => (
      new Response(rawHtml, { status: 200, headers: { "Content-Type": "text/html" } })
    ))
    vi.stubGlobal("fetch", fetchMock)

    try {
      const owner = createApplicationOwner("sandbox-idb-viewer")
      const first = render(
        <ApplicationOwnerProvider owner={owner}>
          <MessageBlockActionsContext value={true}>
            <HtmlAttachmentPreview attachment={file} />
          </MessageBlockActionsContext>
        </ApplicationOwnerProvider>,
      )
      const frame = first.getByTestId(tid.htmlPreviewFrame(file.id)) as HTMLIFrameElement
      const post = vi.spyOn(frame.contentWindow!, "postMessage")
      fireEvent(window, new MessageEvent("message", {
        data: { type: "alook-html-shell-ready" },
        source: frame.contentWindow,
        origin: "null",
      }))
      await waitFor(() => {
        expect(post).toHaveBeenCalledWith({ type: "alook-html-render", html: rawHtml }, "*")
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(readHtmlPreviewMemorySource(owner.queryClient, file.id)).toBe(rawHtml)
      await waitFor(async () => {
        expect(
          (await keys(storage.cacheStore)).some((key) => isHtmlPreviewSourceCacheKey(key, "sandbox-idb-viewer")),
        ).toBe(true)
      })
      first.unmount()

      // Cold memory LRU reads through from IDB with zero network fetch
      fetchMock.mockClear()
      invalidateHtmlPreviewSourceMemoryCache()
      const freshOwner = createApplicationOwner("sandbox-idb-viewer")
      const second = render(
        <ApplicationOwnerProvider owner={freshOwner}>
          <MessageBlockActionsContext value={true}>
            <HtmlAttachmentPreview attachment={file} />
          </MessageBlockActionsContext>
        </ApplicationOwnerProvider>,
      )
      const secondFrame = second.getByTestId(tid.htmlPreviewFrame(file.id)) as HTMLIFrameElement
      const secondPost = vi.spyOn(secondFrame.contentWindow!, "postMessage")
      fireEvent(window, new MessageEvent("message", {
        data: { type: "alook-html-shell-ready" },
        source: secondFrame.contentWindow,
        origin: "null",
      }))
      await waitFor(() => {
        expect(secondPost).toHaveBeenCalledWith({ type: "alook-html-render", html: rawHtml }, "*")
      })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(readHtmlPreviewMemorySource(freshOwner.queryClient, file.id)).toBe(rawHtml)
      second.unmount()
    } finally {
      persister.stopPersisting()
    }
  })

  it("rejects forbidden 100vh HTML before persisting to IndexedDB", async () => {
    const persister = createIdbPersister("sandbox-vh-viewer")
    expect(await persister.isCurrent()).toBe(true)
    await persister.rememberAccountIdentity(
      { id: "sandbox-vh-viewer", email: "sandbox-vh-viewer@example.test" },
      () => {},
    )
    const badFile = { ...file, id: "a-vh-1", url: "/api/community/channels/c1/attachments/a-vh-1" }
    const fetchMock = vi.fn(async () => (
      new Response("<style>body{height:100vh}</style><p>Bad</p>", { status: 200 })
    ))
    vi.stubGlobal("fetch", fetchMock)
    try {
      const owner = createApplicationOwner("sandbox-vh-viewer")
      const view = render(
        <ApplicationOwnerProvider owner={owner}>
          <MessageBlockActionsContext value={true}>
            <HtmlAttachmentPreview attachment={badFile} />
          </MessageBlockActionsContext>
        </ApplicationOwnerProvider>,
      )
      await waitFor(() => {
        expect(view.getByRole("alert")).toHaveTextContent("Preview didn't finish loading.")
      })
      expect(readHtmlPreviewMemorySource(owner.queryClient, badFile.id)).toBeUndefined()
      expect(
        (await keys(storage.cacheStore)).filter((key) => isHtmlPreviewSourceCacheKey(key, "sandbox-vh-viewer")),
      ).toHaveLength(0)
      view.unmount()
    } finally {
      persister.stopPersisting()
    }
  })
})

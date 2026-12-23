import "fake-indexeddb/auto"
import { useEffect } from "react"
import { keys } from "idb-keyval"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { createApplicationOwner, retireApplicationOwner, type ApplicationOwner } from "@/lib/application-owner"
import { clearAllPersistedCaches, createIdbPersister } from "@/lib/query-persister"
import * as storage from "@/lib/query-cache-store"
import {
  captureHtmlPreviewHeightOwner,
  invalidateHtmlPreviewHeightMemoryCache,
  isHtmlPreviewHeightCacheKey,
  readHtmlPreviewHeight,
  readHtmlPreviewMemoryHeight,
  saveHtmlPreviewHeight,
  writeHtmlPreviewMemoryHeight,
} from "@/lib/community/media/html-preview-height-cache"
import * as heightCache from "@/lib/community/media/html-preview-height-cache"
import { useHtmlPreviewHeight } from "./use-html-preview-height"

function Harness({
  owner,
  attachmentId,
  attachmentUrl,
  onReady,
}: {
  owner: ApplicationOwner
  attachmentId: string
  attachmentUrl: string
  onReady?: (record: (height: number) => void) => void
}) {
  const { height, recordHeight } = useHtmlPreviewHeight(owner, attachmentId, attachmentUrl)
  useEffect(() => {
    onReady?.(recordHeight)
  }, [onReady, recordHeight])
  return <div data-testid="height">{height}</div>
}

afterEach(async () => {
  vi.restoreAllMocks()
  invalidateHtmlPreviewHeightMemoryCache()
  await clearAllPersistedCaches()
})

describe("useHtmlPreviewHeight", () => {
  it("hydrates from IDB via captured owner on cold miss and skips IDB read on warm memory hit", async () => {
    const url = "/api/community/channels/ch-1/attachments/att-1"
    const persister = createIdbPersister("viewer")
    expect(await persister.isCurrent()).toBe(true)
    await persister.rememberAccountIdentity({ id: "viewer", email: "viewer@example.test" }, () => {})
    const persistedOwner = await captureHtmlPreviewHeightOwner("viewer", url)
    expect(persistedOwner).not.toBeNull()
    expect(await saveHtmlPreviewHeight(persistedOwner!, "att-1", url, 540)).toBe(true)
    invalidateHtmlPreviewHeightMemoryCache()

    const coldOwner = createApplicationOwner("viewer")
    const coldView = render(<Harness owner={coldOwner} attachmentId="att-1" attachmentUrl={url} />)
    await waitFor(() => expect(coldView.getByTestId("height").textContent).toBe("540"))
    expect(readHtmlPreviewMemoryHeight(coldOwner.queryClient, "att-1")).toBe(540)
    coldView.unmount()

    const readSpy = vi.spyOn(heightCache, "readHtmlPreviewHeight")
    const warmOwner = createApplicationOwner("viewer")
    writeHtmlPreviewMemoryHeight(warmOwner.queryClient, "att-1", 612)
    const warmView = render(<Harness owner={warmOwner} attachmentId="att-1" attachmentUrl={url} />)
    expect(warmView.getByTestId("height").textContent).toBe("612")
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(readSpy).not.toHaveBeenCalled()
    warmView.unmount()
    persister.stopPersisting()
  })

  it("persists recorded heights for qualified channel attachments, blocks retired owners, and keeps non-channel URLs memory-only", async () => {
    const channelUrl = "/api/community/channels/ch-1/attachments/att-live"
    const persister = createIdbPersister("viewer")
    expect(await persister.isCurrent()).toBe(true)
    await persister.rememberAccountIdentity({ id: "viewer", email: "viewer@example.test" }, () => {})

    const owner = createApplicationOwner("viewer")
    let recordChannel!: (height: number) => void
    const channelView = render(
      <Harness
        owner={owner}
        attachmentId="att-live"
        attachmentUrl={channelUrl}
        onReady={(fn) => { recordChannel = fn }}
      />,
    )
    act(() => { recordChannel(475.2) })
    expect(channelView.getByTestId("height").textContent).toBe("476")

    const persistedOwner = await captureHtmlPreviewHeightOwner("viewer", channelUrl)
    await waitFor(async () => {
      expect(await readHtmlPreviewHeight(persistedOwner!, "att-live", channelUrl)).toBe(476)
    })

    // Retire the application owner -> subsequent recordHeight must not write to IDB
    retireApplicationOwner(owner)
    act(() => { recordChannel(900) })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await readHtmlPreviewHeight(persistedOwner!, "att-live", channelUrl)).toBe(476)
    channelView.unmount()

    // Non-channel / static fixture URL updates memory only and never writes empty `::` keys to IDB
    const fixtureOwner = createApplicationOwner("viewer")
    let recordFixture!: (height: number) => void
    const fixtureView = render(
      <Harness
        owner={fixtureOwner}
        attachmentId="att-fixture"
        attachmentUrl="/preview/demo.html"
        onReady={(fn) => { recordFixture = fn }}
      />,
    )
    act(() => { recordFixture(388) })
    expect(fixtureView.getByTestId("height").textContent).toBe("388")
    expect(readHtmlPreviewMemoryHeight(fixtureOwner.queryClient, "att-fixture")).toBe(388)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await keys(storage.cacheStore)).filter((key) => isHtmlPreviewHeightCacheKey(key) && String(key).includes("::"))).toHaveLength(0)
    fixtureView.unmount()
    persister.stopPersisting()
  })
})

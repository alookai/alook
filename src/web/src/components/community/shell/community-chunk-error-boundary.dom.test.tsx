import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  discoverDocumentUpdate: vi.fn(async (_options?: { reloadIfClean?: boolean; force?: boolean }) => undefined),
  reloadForLatestDocument: vi.fn(async () => undefined),
}))

vi.mock("@/lib/business-schema-lifecycle", async (original) => {
  const mod = await original<typeof import("@/lib/business-schema-lifecycle")>()
  return {
    ...mod,
    discoverDocumentUpdate: (options?: { reloadIfClean?: boolean; force?: boolean }) => mocks.discoverDocumentUpdate(options),
    reloadForLatestDocument: () => mocks.reloadForLatestDocument(),
  }
})

import type { ReactNode } from "react"
import { CommunityChunkErrorBoundary } from "./community-chunk-error-boundary"

function Thrower({ error }: { error: Error }): ReactNode {
  throw error
}

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("CommunityChunkErrorBoundary", () => {
  it("triggers discovery-only probe on chunk-load errors without auto-reloading", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const rawReload = vi.fn()
    vi.stubGlobal("location", { reload: rawReload })
    const chunkError = Object.assign(new Error("Failed to fetch dynamically imported module"), { name: "ChunkLoadError" })

    render(
      <CommunityChunkErrorBoundary resetKey="k1">
        <Thrower error={chunkError} />
      </CommunityChunkErrorBoundary>,
    )

    expect(screen.getByText("Couldn't load this view")).toBeVisible()
    expect(mocks.discoverDocumentUpdate).toHaveBeenCalledExactlyOnceWith({ reloadIfClean: true, force: true })
    expect(mocks.reloadForLatestDocument).not.toHaveBeenCalled()
    expect(rawReload).not.toHaveBeenCalled()
  })

  it("does not trigger discovery on non-chunk errors", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})

    render(
      <CommunityChunkErrorBoundary resetKey="k1">
        <Thrower error={new TypeError("Unexpected null state")} />
      </CommunityChunkErrorBoundary>,
    )

    expect(screen.getByText("Couldn't display this view")).toBeVisible()
    expect(mocks.discoverDocumentUpdate).not.toHaveBeenCalled()
  })

  it("retries in place when clicking Try again instead of raw location.reload", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const rawReload = vi.fn()
    vi.stubGlobal("location", { reload: rawReload })
    const onRetry = vi.fn()

    render(
      <CommunityChunkErrorBoundary resetKey="k1" onRetry={onRetry}>
        <Thrower error={new Error("Loading chunk 7 failed")} />
      </CommunityChunkErrorBoundary>,
    )

    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(onRetry).toHaveBeenCalledOnce()
    expect(mocks.reloadForLatestDocument).not.toHaveBeenCalled()
    expect(rawReload).not.toHaveBeenCalled()
  })
})

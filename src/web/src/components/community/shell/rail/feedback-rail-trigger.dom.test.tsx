import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { StrictMode, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { USER_FEEDBACK_MAX_BYTES } from "@alook/shared"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { ApiError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"
import {
  FEEDBACK_AUTO_CLOSE_MS,
  FEEDBACK_MATRIX_TOTAL_DOTS,
  resolveFeedbackChargeTier,
  resolveFeedbackErrorMessage,
  resolveFeedbackLitDots,
} from "@/hooks/community/use-zen-feedback"
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import { FeedbackRailTriggerView } from "./feedback-rail-trigger"
import { ServerRail } from "./server-rail"

const mocks = vi.hoisted(() => ({
  hydrated: true,
  tauri: false,
  submitUserFeedback: vi.fn(),
  toastError: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
}))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return { ...actual, isTauri: () => mocks.tauri }
})
vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydrated,
}))
vi.mock("@/lib/alook-sdk", () => ({
  webInternalTransport: {
    submitUserFeedback: mocks.submitUserFeedback,
  },
}))
vi.mock("sonner", () => ({
  toast: {
    error: mocks.toastError,
  },
}))
vi.mock("@/lib/analytics-foundation", async () => {
  const actual = await vi.importActual<typeof import("@/lib/analytics-foundation")>("@/lib/analytics-foundation")
  return {
    ...actual,
    trackAnalyticsEvent: mocks.trackAnalyticsEvent,
  }
})
vi.mock("@/hooks/community/mutations", () => ({
  useServerRailCommit: () => ({ mutate: vi.fn(), isPending: false, isCommandPending: () => false }),
}))
vi.mock("./use-server-rail-dnd", () => ({
  RailEndDropTarget: () => null,
  RailFolderGapDropTarget: () => null,
  useServerRailDrag: () => ({ entity: null, offset: null }),
  useServerRailDnd: () => ({ cancel: () => {} }),
}))
vi.mock("./sortable-server", () => ({ SortableServer: () => null }))
vi.mock("./rail-folder", () => ({ RailFolder: () => null }))
vi.mock("../../../brand/animated-alook-logo", () => ({ AnimatedAlookLogo: () => null }))
vi.mock("../../settings/create-server-dialog", () => ({ CreateServerDialog: () => null }))
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render: triggerRender, children }: { render?: ReactNode; children?: ReactNode }) =>
    triggerRender ?? children ?? null,
  TooltipContent: () => null,
}))
vi.mock("next/link", async () => ({ default: (await import("@/test/community-link-mock")).CommunityLinkMock }))

const servers = [
  { id: "s1", name: "Alpha", initial: "A", active: true, unread: false, mentions: 0 },
]

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const popoverEl = () => document.querySelector(`[data-testid="${tid.serverRailFeedbackPopover}"]`)
const composerEl = () => document.querySelector('[data-slot="zen-feedback-composer"]')
const composerTextarea = () =>
  document.querySelector<HTMLTextAreaElement>('[data-slot="zen-feedback-composer"] textarea')
const sentEl = () => document.querySelector('[data-slot="feedback-sent-confirmation"]')

describe("ServerRail Zen Feedback", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.hydrated = true
    mocks.tauri = false
    mocks.submitUserFeedback.mockResolvedValue({
      kind: "user_feedback",
      createdAt: "2026-12-29T12:00:00.000Z",
    })
    vi.stubGlobal("sessionStorage", { getItem: vi.fn(() => null), setItem: vi.fn() })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("places native feedback button below + and Search (above Download) and hides in preview/unhydrated", () => {
    const { getByTestId, queryByTestId, rerender } = render(
      <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />,
    )

    const addBtn = getByTestId(tid.serverAdd)
    const searchBtn = getByTestId(tid.serverRailQuickSwitcher)
    const feedbackBtn = getByTestId(tid.serverRailFeedback)
    const downloadLink = getByTestId(tid.serverRailDownload)

    expect(feedbackBtn).toHaveAttribute("aria-label", "Share feedback")
    expect(feedbackBtn.querySelector("svg.lucide-pen-line")).not.toBeNull()
    expect(feedbackBtn.className).toContain("motion-reduce:transition-none")
    expect(addBtn.compareDocumentPosition(searchBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(searchBtn.compareDocumentPosition(feedbackBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(feedbackBtn.compareDocumentPosition(downloadLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    rerender(
      <CommunityPreviewNavigation value={true}>
        <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />
      </CommunityPreviewNavigation>,
    )
    expect(queryByTestId(tid.serverRailFeedback)).toBeNull()

    mocks.hydrated = false
    rerender(<ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />)
    expect(queryByTestId(tid.serverRailFeedback)).toBeNull()
  })

  it("opens lazy frameless popover with 0 dividers, lights 7x4 dot-matrix, and preserves draft", async () => {
    const { getByTestId } = render(<FeedbackRailTriggerView />)
    const trigger = getByTestId(tid.serverRailFeedback)
    fireEvent.pointerEnter(trigger)
    fireEvent.click(trigger)

    await waitFor(() => { expect(composerEl()).not.toBeNull() })

    const popover = popoverEl()!
    expect(popover.textContent).toContain("Share a thought")
    expect(popover.textContent).toContain("to Alook team")
    expect(popover.querySelector("hr, [data-slot='separator']")).toBeNull()
    expect(popover.innerHTML).not.toMatch(/\b(?:border-t|border-b|divide-y)\b/)

    const textarea = composerTextarea()!
    expect(document.activeElement).toBe(textarea)
    expect(textarea.className).toContain("border-0")

    const matrix = () => popover.querySelector('[data-slot="feedback-dot-matrix"]')!
    expect(matrix()).toHaveAttribute("data-lit-dots", "0")
    expect(matrix()).toHaveAttribute("data-tier", "0")

    fireEvent.change(textarea, { target: { value: "Love the new" } })
    expect(matrix()).toHaveAttribute("data-lit-dots", String(resolveFeedbackLitDots("Love the new")))
    expect(matrix()).toHaveAttribute("data-tier", String(resolveFeedbackChargeTier(5)))

    fireEvent.change(textarea, { target: { value: "Switching channels feels super crisp" } })
    expect(matrix()).toHaveAttribute("data-lit-dots", "15")
    expect(matrix()).toHaveAttribute("data-tier", "2")

    const fullText = "a".repeat(70)
    fireEvent.change(textarea, { target: { value: fullText } })
    expect(matrix()).toHaveAttribute("data-lit-dots", String(FEEDBACK_MATRIX_TOTAL_DOTS))
    expect(matrix()).toHaveAttribute("data-tier", "3")
    expect(popover.querySelectorAll('[data-slot="feedback-dot-spark"]')).toHaveLength(3)

    // Close and reopen: controlled draft text is preserved
    fireEvent.click(trigger)
    await waitFor(() => { expect(composerEl()).toBeNull() })
    fireEvent.click(trigger)
    await waitFor(() => { expect(composerEl()).not.toBeNull() })
    expect(composerTextarea()!.value).toBe(fullText)

    await waitFor(() => {
      expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
        kind: "feature",
        name: "feedback.open",
        surface: "server_rail",
        target: "user_feedback",
      })
    })
    expect(parseAnalyticsEvent(mocks.trackAnalyticsEvent.mock.calls[0]?.[0])).not.toBeNull()
  })

  it("guards Cmd+Enter during IME and submits optimistically at 0ms before transport resolves", async () => {
    const deferred = createDeferred<{ kind: "user_feedback"; createdAt: string }>()
    mocks.submitUserFeedback.mockReturnValueOnce(deferred.promise)

    const { getByTestId } = render(<FeedbackRailTriggerView initialOpen />)
    await waitFor(() => { expect(composerEl()).not.toBeNull() })
    const textarea = composerTextarea()!
    // cjk-fixture
    const imeSample = "非常丝滑的体验"
    fireEvent.change(textarea, { target: { value: imeSample } })

    fireEvent.compositionStart(textarea)
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true })
    expect(mocks.submitUserFeedback).not.toHaveBeenCalled()
    expect(sentEl()).toBeNull()

    fireEvent.compositionEnd(textarea, { target: { value: imeSample } })
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true, keyCode: 229 })
    expect(mocks.submitUserFeedback).not.toHaveBeenCalled()

    vi.useFakeTimers()
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true })

    expect(mocks.submitUserFeedback).toHaveBeenCalledExactlyOnceWith({ text: imeSample })
    expect(sentEl()?.textContent).toContain("Thank you.")
    expect(sentEl()?.textContent).toContain("Your note is in.")

    act(() => { vi.advanceTimersByTime(FEEDBACK_AUTO_CLOSE_MS) })
    expect(popoverEl()).toBeNull()
    expect(getByTestId(tid.serverRailFeedback)).not.toHaveAttribute("data-open", "true")

    await act(async () => {
      deferred.resolve({ kind: "user_feedback", createdAt: "2026-12-29T12:00:00.000Z" })
      await Promise.resolve()
    })
    const submitCall = mocks.trackAnalyticsEvent.mock.calls.find(
      (call) => (call[0] as { name?: string }).name === "feedback.submit",
    )
    expect(submitCall?.[0]).toMatchObject({
      kind: "operation",
      name: "feedback.submit",
      surface: "server_rail",
      target: "user_feedback",
      outcome: "ok",
    })
    expect(parseAnalyticsEvent(submitCall?.[0])).not.toBeNull()
  })

  it("blocks >10 KiB UTF-8 drafts client-side before optimistic sent and maps 413/429 errors cleanly", async () => {
    render(<FeedbackRailTriggerView initialOpen />)
    await waitFor(() => { expect(composerEl()).not.toBeNull() })

    // Multi-byte UTF-8 > USER_FEEDBACK_MAX_BYTES (3 bytes * 3414 = 10,242 bytes)
    // cjk-fixture
    const oversizedUtf8 = "好".repeat(Math.floor(USER_FEEDBACK_MAX_BYTES / 3) + 1)
    fireEvent.change(composerTextarea()!, { target: { value: oversizedUtf8 } })
    fireEvent.click(composerEl()!.querySelector("button")!)

    expect(mocks.submitUserFeedback).not.toHaveBeenCalled()
    expect(sentEl()).toBeNull()
    expect(composerTextarea()!.value).toBe(oversizedUtf8)
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(m.community_shell_feedback_error_too_long())
    })

    // Server 413 also maps to the clear 10 KB limit message
    const deferred413 = createDeferred<never>()
    mocks.submitUserFeedback.mockReturnValueOnce(deferred413.promise)
    fireEvent.change(composerTextarea()!, { target: { value: "Slightly over server cap" } })
    fireEvent.click(composerEl()!.querySelector("button")!)
    expect(sentEl()).not.toBeNull()

    await act(async () => {
      deferred413.reject(new ApiError("Payload Too Large", 413, undefined, "/api/community/platform/user-feedback"))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(m.community_shell_feedback_error_too_long())
    })
    expect(sentEl()).toBeNull()
    expect(composerTextarea()!.value).toBe("Slightly over server cap")
  })

  it("cancels auto-close, exits sent state, and restores draft on fast failure in open sent view", async () => {
    const fastFail = createDeferred<never>()
    mocks.submitUserFeedback.mockReturnValueOnce(fastFail.promise)

    render(<FeedbackRailTriggerView initialOpen />)
    await waitFor(() => { expect(composerEl()).not.toBeNull() })

    fireEvent.change(composerTextarea()!, { target: { value: "Fast failure note" } })
    vi.useFakeTimers()
    fireEvent.click(composerEl()!.querySelector("button")!)
    expect(sentEl()).not.toBeNull()

    // Reject with transport-rewritten generic 429 before the 1.5s auto-close fires
    await act(async () => {
      fastFail.reject(
        new ApiError("Too many requests. Try again shortly.", 429, undefined, "/api/community/platform/user-feedback"),
      )
      await Promise.resolve()
    })

    // Immediately exits green sent view and restores controlled draft in place
    expect(sentEl()).toBeNull()
    expect(composerTextarea()!.value).toBe("Fast failure note")
    expect(composerEl()!.querySelector("button")).not.toBeDisabled()

    // Auto-close timer was cancelled — popover stays open past FEEDBACK_AUTO_CLOSE_MS
    act(() => { vi.advanceTimersByTime(FEEDBACK_AUTO_CLOSE_MS + 500) })
    expect(popoverEl()).not.toBeNull()
    expect(composerTextarea()!.value).toBe("Fast failure note")
    await act(async () => { await Promise.resolve() })
    expect(mocks.toastError).toHaveBeenCalledWith(m.community_shell_feedback_error_rate_limit())
  })

  it("restores draft into a reopened empty popover without clobbering newer typing", async () => {
    const inFlight = createDeferred<never>()
    mocks.submitUserFeedback.mockReturnValueOnce(inFlight.promise)

    const { getByTestId } = render(<FeedbackRailTriggerView initialOpen />)
    await waitFor(() => { expect(composerEl()).not.toBeNull() })

    fireEvent.change(composerTextarea()!, { target: { value: "Restore into reopened empty box" } })
    fireEvent.click(composerEl()!.querySelector("button")!)
    expect(sentEl()).not.toBeNull()

    // User closes sent popover and immediately reopens an empty composer while request is still in flight
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => { expect(popoverEl()).toBeNull() })
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => { expect(composerEl()).not.toBeNull() })
    expect(composerTextarea()!.value).toBe("")
    expect(composerEl()!.querySelector("button")).toBeDisabled()

    // Request fails while empty popover is mounted -> controlled textarea updates live
    await act(async () => {
      inFlight.reject(new Error("offline"))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(composerTextarea()!.value).toBe("Restore into reopened empty box")
    })
    expect(composerEl()!.querySelector('[data-slot="feedback-dot-matrix"]')).not.toHaveAttribute("data-lit-dots", "0")
    expect(composerEl()!.querySelector("button")).not.toBeDisabled()
    expect(mocks.toastError).toHaveBeenCalledWith(m.community_shell_feedback_error_fallback())

    // If user types a newer draft before a prior request fails, newer draft is preserved
    const secondFail = createDeferred<never>()
    mocks.submitUserFeedback.mockReturnValueOnce(secondFail.promise)
    fireEvent.click(composerEl()!.querySelector("button")!)
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => { expect(popoverEl()).toBeNull() })
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => { expect(composerEl()).not.toBeNull() })
    fireEvent.change(composerTextarea()!, { target: { value: "Brand new draft" } })

    await act(async () => {
      secondFail.reject(new Error("offline"))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledTimes(2)
    })
    expect(composerTextarea()!.value).toBe("Brand new draft")
  })

  it("resets trigger open state and toasts retry message when lazy popover chunk fails to load", async () => {
    vi.resetModules()
    vi.doMock("./feedback-rail-popover-body", () => {
      throw new Error("ChunkLoadError: feedback popover chunk failed")
    })
    try {
      const { FeedbackRailTriggerView: IsolatedTriggerView } = await import("./feedback-rail-trigger")
      const { getByTestId } = render(<IsolatedTriggerView />)
      const trigger = getByTestId(tid.serverRailFeedback)
      fireEvent.click(trigger)

      await waitFor(() => {
        expect(mocks.toastError).toHaveBeenCalledWith(m.community_shell_feedback_error_load())
      })
      expect(trigger).not.toHaveAttribute("data-open", "true")
    } finally {
      vi.doUnmock("./feedback-rail-popover-body")
      vi.resetModules()
    }
  })

  it("keeps .matrixFlash transparent after sweep and under reduced motion, and avoids double-tracking in StrictMode", async () => {
    const css = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "./feedback-rail-trigger.module.css"),
      "utf8",
    )
    const matrixFlashRule = css.match(/\.matrixFlash\s*\{([^}]*)\}/)?.[1] ?? ""
    expect(matrixFlashRule).toMatch(/\bopacity\s*:\s*0\s*;/)
    expect(matrixFlashRule).toMatch(/\banimation\s*:\s*fb-flash\s+620ms\s+ease-in-out\s+both\s*;/)
    expect(css).toMatch(/caret-color\s*:\s*var\(--tn-blue,\s*#3d67a8\)\s*;/)

    const { getByTestId } = render(
      <StrictMode>
        <FeedbackRailTriggerView />
      </StrictMode>,
    )
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => { expect(composerEl()).not.toBeNull() })
    await waitFor(() => {
      const openCalls = mocks.trackAnalyticsEvent.mock.calls.filter(
        (call) => (call[0] as { name?: string }).name === "feedback.open",
      )
      expect(openCalls).toHaveLength(1)
    })

    fireEvent.change(composerTextarea()!, { target: { value: "Crisp checkmark check" } })
    fireEvent.click(composerEl()!.querySelector("button")!)
    expect(sentEl()).not.toBeNull()
    expect(sentEl()!.querySelectorAll('svg circle[class*="matrixFlash"]')).toHaveLength(37)

    // Analytics failure during open must be swallowed cleanly without blocking the popover
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => { expect(popoverEl()).toBeNull() })
    mocks.trackAnalyticsEvent.mockImplementationOnce(() => {
      throw new Error("analytics unavailable")
    })
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => { expect(composerEl()).not.toBeNull() })
  })

  it("maps feedback domain codes and HTTP 413 through the unified error resolver", () => {
    expect(resolveFeedbackErrorMessage(new ApiError("too large", 413))).toBe(
      m.community_shell_feedback_error_too_long(),
    )
    expect(
      resolveFeedbackErrorMessage(
        new ApiError("too large", 400, undefined, undefined, { domainCode: "feedback_too_large" }),
      ),
    ).toBe(m.community_shell_feedback_error_too_long())
    expect(
      resolveFeedbackErrorMessage(
        new ApiError("too large", 400, undefined, undefined, { domainCode: "request_too_large" }),
      ),
    ).toBe(m.community_shell_feedback_error_too_long())
    expect(
      resolveFeedbackErrorMessage(
        new ApiError("limit", 429, undefined, undefined, { domainCode: "rate_limit_exceeded" }),
      ),
    ).toBe(m.community_shell_feedback_error_rate_limit())
    expect(
      resolveFeedbackErrorMessage(
        new ApiError("limit", 429, undefined, undefined, { domainCode: "rate_limited" }),
      ),
    ).toBe(m.community_shell_feedback_error_rate_limit())
  })
})

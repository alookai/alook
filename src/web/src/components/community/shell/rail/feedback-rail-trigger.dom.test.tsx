import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { StrictMode, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { USER_FEEDBACK_MAX_BYTES, WS_EVENTS, type UserFeedbackReply } from "@alook/shared"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { dispatchCommunityWsEvent } from "@/lib/community/ws/registry"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { tid } from "@/lib/community/testids"
import {
  FEEDBACK_AUTO_CLOSE_MS,
  FEEDBACK_MATRIX_TOTAL_DOTS,
  resolveFeedbackChargeTier,
  resolveFeedbackErrorMessage,
  resolveFeedbackLitDots,
} from "@/hooks/community/use-zen-feedback"
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import { FeedbackRailTrigger, FeedbackRailTriggerView } from "./feedback-rail-trigger"
import { ServerRail } from "./server-rail"

const mocks = vi.hoisted(() => ({
  hydrated: true,
  tauri: false,
  submitUserFeedback: vi.fn(),
  getLatestUserFeedbackReply: vi.fn(),
  updateUserFeedbackReplyState: vi.fn(),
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
    getLatestUserFeedbackReply: mocks.getLatestUserFeedbackReply,
    updateUserFeedbackReplyState: mocks.updateUserFeedbackReplyState,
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
    mocks.getLatestUserFeedbackReply.mockResolvedValue({ reply: null })
    mocks.updateUserFeedbackReplyState.mockResolvedValue({ ok: true, updated: true })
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

  it("shows inward cobalt unread dot, auto-marks read on open, dismisses cleanly, and rolls back on error", async () => {
    const unreadReply: UserFeedbackReply = {
      id: "fb_reply_1",
      feedbackText: "Adding search inside a thread would make mornings effortless.",
      replyText: "Shipped in-thread search today! Press Cmd+F inside any thread.",
      repliedAt: "2027-01-01T10:00:00.000Z",
      unread: true,
    }
    mocks.getLatestUserFeedbackReply.mockResolvedValue({ reply: unreadReply })

    const { getByTestId } = render(<FeedbackRailTrigger />)
    const trigger = getByTestId(tid.serverRailFeedback)
    // Boot wave issues 0 eager GETs until user hovers/focuses/opens or post-boot idle settles
    expect(mocks.getLatestUserFeedbackReply).not.toHaveBeenCalled()
    fireEvent.pointerEnter(trigger)

    await waitFor(() => {
      const dot = document.querySelector('[data-slot="feedback-unread-dot"]')
      expect(dot).not.toBeNull()
      expect(dot!.className).toContain("top-0.5")
      expect(dot!.className).toContain("right-0.5")
    })
    expect(trigger).toHaveAttribute("aria-label", m.community_shell_feedback_trigger_reply())

    // Opening popover auto-marks read (clears dot + tracks feedback.reply_read) while keeping reply slip visible
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-team-reply"]')).not.toBeNull()
      expect(mocks.updateUserFeedbackReplyState).toHaveBeenCalledExactlyOnceWith({
        id: "fb_reply_1",
        action: "read",
      })
    })
    const readTrack = mocks.trackAnalyticsEvent.mock.calls.find(
      (call) => (call[0] as { name?: string }).name === "feedback.reply_read",
    )
    expect(readTrack?.[0]).toEqual({
      kind: "interaction",
      name: "feedback.reply_read",
      surface: "server_rail",
      target: "user_feedback",
    })
    expect(parseAnalyticsEvent(readTrack?.[0])).not.toBeNull()

    const popover = popoverEl()!
    expect(popover.querySelector("hr, [data-slot='separator']")).toBeNull()
    expect(popover.innerHTML).not.toMatch(/\b(?:border-t|border-b|border-l|divide-y)\b/)
    const replyCard = document.querySelector('[data-slot="feedback-team-reply"]')!
    expect(replyCard.textContent).toContain("Alook Team")
    expect(replyCard.textContent).toContain(unreadReply.feedbackText)
    expect(replyCard.textContent).toContain(unreadReply.replyText)
    expect(replyCard.querySelector('[data-slot="scroll-area-viewport"]')?.className).toContain("max-h-40")

    // Closing popover after reading keeps dot hidden
    fireEvent.click(trigger)
    await waitFor(() => { expect(popoverEl()).toBeNull() })
    expect(document.querySelector('[data-slot="feedback-unread-dot"]')).toBeNull()

    // Reopen and test dismiss error rollback + toast
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-reply-dismiss"]')).not.toBeNull()
    })
    const dismissFail = createDeferred<never>()
    mocks.updateUserFeedbackReplyState.mockReturnValueOnce(dismissFail.promise)
    fireEvent.click(document.querySelector('[data-slot="feedback-reply-dismiss"]')!)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-team-reply"]')).toBeNull()
    })

    await act(async () => {
      dismissFail.reject(new Error("network failed"))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-team-reply"]')).not.toBeNull()
      expect(mocks.toastError).toHaveBeenCalledWith(m.community_shell_feedback_error_fallback())
    })

    // Successful dismiss hides reply slip and restores classic Zen card
    fireEvent.click(document.querySelector('[data-slot="feedback-reply-dismiss"]')!)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-team-reply"]')).toBeNull()
    })
    expect(composerEl()).not.toBeNull()
    expect(mocks.updateUserFeedbackReplyState).toHaveBeenLastCalledWith({
      id: "fb_reply_1",
      action: "dismiss",
    })
    const dismissTrack = mocks.trackAnalyticsEvent.mock.calls.find(
      (call) => (call[0] as { name?: string }).name === "feedback.reply_dismiss",
    )
    expect(dismissTrack?.[0]).toEqual({
      kind: "interaction",
      name: "feedback.reply_dismiss",
      surface: "server_rail",
      target: "user_feedback",
    })
    expect(parseAnalyticsEvent(dismissTrack?.[0])).not.toBeNull()
  })

  it("auto-marks a live WS reply read while popover is open and prevents stale GET from reverting dismiss", async () => {
    const owner = await createCommunityQueryOwner()
    mocks.getLatestUserFeedbackReply.mockResolvedValueOnce({ reply: null })

    const { render: rawRender } = await import("@/test/react-dom-harness")
    const { getByTestId } = rawRender(
      <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
        <FeedbackRailTrigger />
      </CommunityTestProvider>,
    )

    // Open popover while no reply exists yet (triggers immediate load -> 1 call)
    const trigger = getByTestId(tid.serverRailFeedback)
    expect(mocks.getLatestUserFeedbackReply).not.toHaveBeenCalled()
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(mocks.getLatestUserFeedbackReply).toHaveBeenCalledTimes(1)
      expect(composerEl()).not.toBeNull()
    })

    // Live WS USER_FEEDBACK_REPLY arrives while popover is ALREADY open -> renders & marks read automatically
    const liveReply: UserFeedbackReply = {
      id: "fb_live_open",
      feedbackText: "Keyboard shortcut for inbox",
      replyText: "Added Cmd+Shift+I in this release!",
      repliedAt: "2027-01-01T12:00:00.000Z",
      unread: true,
    }
    mocks.getLatestUserFeedbackReply.mockResolvedValueOnce({ reply: liveReply })

    await act(async () => {
      await dispatchCommunityWsEvent(
        {
          type: WS_EVENTS.USER_FEEDBACK_REPLY,
          id: liveReply.id,
          repliedAt: liveReply.repliedAt,
        },
        {
          queryClient: owner.client,
          contract: 26,
          viewerUserIdRef: { current: "viewer" },
        } as Parameters<typeof dispatchCommunityWsEvent>[1],
      )
    })

    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-team-reply"]')).not.toBeNull()
      expect(mocks.updateUserFeedbackReplyState).toHaveBeenCalledWith({
        id: "fb_live_open",
        action: "read",
      })
    })

    // Closing popover leaves zero unread dot (did not leak unread state)
    fireEvent.click(trigger)
    await waitFor(() => { expect(popoverEl()).toBeNull() })
    expect(document.querySelector('[data-slot="feedback-unread-dot"]')).toBeNull()

    // Reopen, start an in-flight GET refetch, click dismiss before GET resolves -> stale GET must NOT resurrect slip
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-reply-dismiss"]')).not.toBeNull()
    })
    const staleRefetch = createDeferred<{ reply: UserFeedbackReply | null }>()
    mocks.getLatestUserFeedbackReply.mockReturnValueOnce(staleRefetch.promise)
    void owner.client.invalidateQueries({ queryKey: communityKeys.userFeedbackLatestReply() })
    await waitFor(() => { expect(mocks.getLatestUserFeedbackReply).toHaveBeenCalledTimes(3) })

    fireEvent.click(document.querySelector('[data-slot="feedback-reply-dismiss"]')!)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-team-reply"]')).toBeNull()
    })

    await act(async () => {
      staleRefetch.resolve({ reply: liveReply })
      await Promise.resolve()
    })
    expect(document.querySelector('[data-slot="feedback-team-reply"]')).toBeNull()
    expect(document.querySelector('[data-slot="feedback-unread-dot"]')).toBeNull()
  })

  it("caches clean null on rolling-deploy 404 and supports standalone View read/dismiss state", async () => {
    const owner = await createCommunityQueryOwner()
    mocks.getLatestUserFeedbackReply.mockRejectedValueOnce(
      new ApiError("Not Found", 404, undefined, "/api/community/platform/user-feedback/latest-reply"),
    )

    const { render: rawRender } = await import("@/test/react-dom-harness")
    const first = rawRender(
      <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
        <FeedbackRailTrigger />
      </CommunityTestProvider>,
    )
    expect(mocks.getLatestUserFeedbackReply).not.toHaveBeenCalled()
    fireEvent.focus(first.getByTestId(tid.serverRailFeedback))
    await waitFor(() => {
      expect(mocks.getLatestUserFeedbackReply).toHaveBeenCalledTimes(1)
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(owner.client.getQueryState(communityKeys.userFeedbackLatestReply())?.status).toBe("success")

    // Remounting reuses cached { reply: null } without re-issuing 404
    first.unmount()
    const second = rawRender(
      <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
        <FeedbackRailTrigger />
      </CommunityTestProvider>,
    )
    await Promise.resolve()
    expect(mocks.getLatestUserFeedbackReply).toHaveBeenCalledTimes(1)
    second.unmount()

    // Standalone FeedbackRailTriggerView (Storybook mode without callbacks) clears dot on open & dismisses locally
    const standaloneReply: UserFeedbackReply = {
      id: "fb_story",
      feedbackText: "Story feedback",
      replyText: "Story reply",
      repliedAt: "2027-01-01T11:00:00.000Z",
      unread: true,
    }
    const { getByTestId } = render(<FeedbackRailTriggerView latestReply={standaloneReply} />)
    expect(document.querySelector('[data-slot="feedback-unread-dot"]')).not.toBeNull()
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-reply-dismiss"]')).not.toBeNull()
    })
    fireEvent.click(document.querySelector('[data-slot="feedback-reply-dismiss"]')!)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-team-reply"]')).toBeNull()
    })
    fireEvent.click(getByTestId(tid.serverRailFeedback))
    await waitFor(() => { expect(popoverEl()).toBeNull() })
    expect(document.querySelector('[data-slot="feedback-unread-dot"]')).toBeNull()
  })

  it("lights up the cobalt unread dot live when WS USER_FEEDBACK_REPLY arrives during the boot defer window", async () => {
    const owner = await createCommunityQueryOwner()

    const { render: rawRender } = await import("@/test/react-dom-harness")
    rawRender(
      <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
        <FeedbackRailTrigger />
      </CommunityTestProvider>,
    )

    // Zero eager boot-wave GET before idle or interaction
    expect(mocks.getLatestUserFeedbackReply).not.toHaveBeenCalled()
    expect(document.querySelector('[data-slot="feedback-unread-dot"]')).toBeNull()

    mocks.getLatestUserFeedbackReply.mockResolvedValueOnce({
      reply: {
        id: "fb_ws_2",
        feedbackText: "Keyboard shortcut for inbox",
        replyText: "Added Cmd+Shift+I in this release!",
        repliedAt: "2027-01-01T12:00:00.000Z",
        unread: true,
      },
    })

    await act(async () => {
      await dispatchCommunityWsEvent(
        {
          type: WS_EVENTS.USER_FEEDBACK_REPLY,
          id: "fb_ws_2",
          repliedAt: "2027-01-01T12:00:00.000Z",
        },
        {
          queryClient: owner.client,
          contract: 26,
          viewerUserIdRef: { current: "viewer" },
        } as Parameters<typeof dispatchCommunityWsEvent>[1],
      )
    })

    await waitFor(() => {
      expect(document.querySelector('[data-slot="feedback-unread-dot"]')).not.toBeNull()
    })
    expect(mocks.getLatestUserFeedbackReply).toHaveBeenCalledTimes(1)
  })

  it("defers latest-reply fetch off /c boot wave and auto-fetches after post-boot idle window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      const owner = await createCommunityQueryOwner()
      mocks.getLatestUserFeedbackReply.mockResolvedValueOnce({
        reply: {
          id: "fb_idle_1",
          feedbackText: "Boot budget",
          replyText: "Deferred off critical boot wave.",
          repliedAt: "2027-01-01T12:05:00.000Z",
          unread: true,
        },
      })
      const { render: rawRender } = await import("@/test/react-dom-harness")
      const view = rawRender(
        <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
          <FeedbackRailTrigger />
        </CommunityTestProvider>,
      )

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(mocks.getLatestUserFeedbackReply).not.toHaveBeenCalled()

      await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(mocks.getLatestUserFeedbackReply).toHaveBeenCalledTimes(1)
      expect(document.querySelector('[data-slot="feedback-unread-dot"]')).not.toBeNull()
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})

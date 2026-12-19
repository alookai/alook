import { createElement } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import type { InboxWorkThreadRespondPayload, UnreadDm, UnreadWorkThread } from "@/lib/community/models/inbox"
import { tid } from "@/lib/community/testids"
import {
  hydrateWorkLiveTurn,
  markWorkPendingInputResponded,
  patchWorkLiveTurnMeta,
  resetWorkStreamStore,
  workStreamStore,
} from "@/stores/community/work-stream"
import { communityKeys } from "@/lib/query-keys"
import { InboxPopover } from "./community-inbox-popover"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/client")>()),
  apiFetch: apiFetchMock,
}))

afterEach(() => {
  apiFetchMock.mockReset()
  resetWorkStreamStore()
})

const needsInputThread: UnreadWorkThread = {
  channelId: "wt-wait",
  title: "Migrate D1 read-state",
  status: "waiting_input",
  needsInput: true,
  lastMessageAt: "2026-12-14T10:05:00.000Z",
  lastUnreadSeq: 0,
  unreadCount: 0,
  pendingInput: null,
  hydratedPendingInput: {
    requestId: "req-1",
    turnId: "turn-1",
    kind: "question",
    title: "Choose migration rollout",
    options: [
      { id: "staging", label: "Verify on staging first", style: "primary" },
      { id: "direct", label: "Direct cutover" },
    ],
    allowFreeText: true,
    createdAt: "2026-12-14T10:05:00.000Z",
  },
}

const completedThread: UnreadWorkThread = {
  channelId: "wt-done",
  title: "Polish Inbox scroll masks",
  status: "idle",
  needsInput: false,
  lastMessageAt: "2026-12-14T10:02:00.000Z",
  lastUnreadSeq: 7,
  unreadCount: 1,
  pendingInput: null,
}

const sampleDm: UnreadDm = {
  channelId: "dm-1",
  otherUserId: "u2",
  otherUserName: "Maya",
  otherUserDiscriminator: "1042",
  otherUserAvatar: "M",
  otherUserAvatarVersion: 0,
  lastMessageAt: "2026-12-14T10:00:00.000Z",
  lastUnreadSeq: 5,
  unreadCount: 1,
}

describe("InboxPopover Workbench integration", () => {
  it("floats Needs input Workbench cards to the top, reflects total Unreads deck count, and routes /respond vs /send without calling /messages", async () => {
    const onOpenWorkThread = vi.fn()
    const onSendWorkTurn = vi.fn().mockResolvedValue({ ok: true })
    const onRespondWorkInput = vi.fn().mockResolvedValue({ ok: true })
    const onReplyChannel = vi.fn().mockResolvedValue({ id: "m1" })
    const onMarkChannelRead = vi.fn().mockResolvedValue(undefined)

    render(
      <TooltipProvider>
        <InboxPopover
          unreads={[]}
          unreadDms={[sampleDm]}
          unreadWorkThreads={[completedThread, needsInputThread]}
          mentions={[]}
          todos={[]}
          marked={[]}
          hasProjectedUnreads
          hasProjectedMentions={false}
          renderUnreadMessages={({ channelId }) => (
            <div data-testid={`preview-${channelId}`}>Assistant reply preview</div>
          )}
          onOpenWorkThread={onOpenWorkThread}
          onSendWorkTurn={onSendWorkTurn}
          onRespondWorkInput={onRespondWorkInput}
          onReplyChannel={onReplyChannel}
          onMarkChannelRead={onMarkChannelRead}
        />
      </TooltipProvider>,
    )

    // Needs input card floats to slot 0 ahead of completed thread and DM
    const needsCard = await screen.findByTestId(tid.inboxUnreadCard("wt-wait"))
    expect(needsCard.getAttribute("data-work-needs-input")).toBe("true")
    expect(screen.getByTestId(tid.inboxWorkNeedsInputBadge("wt-wait"))).toHaveTextContent("Needs input")

    // Unreads tab pill matches the total Unreads deck count (Needs input + completed Workbench + DM = 3)
    expect(screen.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 3")
    expect(screen.getByLabelText("3 unread items")).toHaveTextContent("3")

    // Identity link targets canonical /c/me/threads/:id route
    const link = screen.getByTestId(tid.inboxUnreadWorkThread("wt-wait"))
    expect(link.getAttribute("href")).toBe("/c/me/threads/wt-wait")
    fireEvent.click(link)
    expect(onOpenWorkThread).toHaveBeenCalledWith(needsInputThread)

    // Selecting an option + clicking Send answer routes to onRespondWorkInput (not onReplyChannel or onSendWorkTurn)
    fireEvent.click(screen.getByTestId("inbox-work-pending-option-staging"))
    fireEvent.click(screen.getByTestId("inbox-work-pending-submit"))
    await waitFor(() => {
      expect(onRespondWorkInput).toHaveBeenCalledWith("wt-wait", {
        requestId: "req-1",
        turnId: "turn-1",
        optionId: "staging",
        text: "Verify on staging first",
      } satisfies InboxWorkThreadRespondPayload)
    })
    expect(onReplyChannel).not.toHaveBeenCalled()
    expect(onSendWorkTurn).not.toHaveBeenCalled()

    // Navigate to Card 1 (completed unread Workbench card) and send follow-up reply -> routes to onSendWorkTurn
    fireEvent.click(screen.getByTestId(tid.inboxDeckNext))
    const doneInput = await screen.findByTestId(tid.inboxReplyInput("wt-done"))

    // Previous active Workbench card (wt-wait) now renders the inert static inline-reply shell (no + attach icon, no buttons, no live composer wrapper)
    const inactiveWorkFooter = screen.getByTestId(tid.inboxUnreadCard("wt-wait")).querySelector<HTMLElement>('[data-slot="inbox-card-footer"]')!
    const inactiveWorkShell = inactiveWorkFooter.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(inactiveWorkShell).not.toBeNull()
    expect(inactiveWorkShell).toHaveAttribute("aria-hidden", "true")
    expect(inactiveWorkShell).toHaveClass("rounded-(--community-composer-top-radius)", "bg-muted", "shadow-(--e1)", "ring-1", "ring-border/40")
    expect(inactiveWorkFooter.querySelector('[data-slot="inbox-reply-composer"]')).toBeNull()
    expect(inactiveWorkFooter.querySelectorAll("button")).toHaveLength(0)
    expect(screen.queryByTestId(tid.inboxReplyInput("wt-wait"))).toBeNull()
    expect(inactiveWorkShell).toHaveTextContent("Type your answer…")
    expect(inactiveWorkShell.querySelector("svg.lucide-circle-plus, svg.lucide-plus-circle")).toBeNull()
    expect(inactiveWorkShell.querySelector(".community-composer-send-glyph")).not.toBeNull()

    fireEvent.change(doneInput, { target: { value: "Run the contract test too" } })
    fireEvent.click(screen.getByTestId(tid.inboxReplySend("wt-done")))
    await waitFor(() => {
      expect(onSendWorkTurn).toHaveBeenCalledWith(
        "wt-done",
        "Run the contract test too",
        expect.any(String),
      )
    })
    expect(onReplyChannel).not.toHaveBeenCalled()

    // Mark read on completed Workbench card passes lastUnreadSeq
    fireEvent.click(screen.getByTestId(tid.inboxMarkChannelRead("wt-done")))
    expect(onMarkChannelRead).toHaveBeenCalledWith("wt-done", 7)

    // Advance to Card 2 (DM) so completed Workbench card (wt-done) now renders its follow-up static shell
    fireEvent.click(screen.getByTestId(tid.inboxDeckNext))
    await screen.findByTestId(tid.inboxReplyInput("dm-1"))
    const inactiveDoneFooter = screen.getByTestId(tid.inboxUnreadCard("wt-done")).querySelector<HTMLElement>('[data-slot="inbox-card-footer"]')!
    const inactiveDoneShell = inactiveDoneFooter.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(inactiveDoneShell).toHaveAttribute("aria-hidden", "true")
    expect(inactiveDoneShell).toHaveTextContent("Follow up in Workbench…")
    expect(inactiveDoneShell.querySelector("svg.lucide-circle-plus, svg.lucide-plus-circle")).toBeNull()
    expect(inactiveDoneFooter.querySelectorAll("button")).toHaveLength(0)
  })

  it("hydrates pendingInput on demand from GET /api/work/threads/:id/live only when a waiting_input card is active", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    apiFetchMock.mockResolvedValue({
      live: {
        channelId: "wt-lazy",
        turnId: "turn-lazy",
        runtime: "claude",
        streamSeq: 3,
        blocks: [],
        startedAt: "2026-12-14T10:00:00.000Z",
        pendingInput: {
          requestId: "req-lazy",
          turnId: "turn-lazy",
          kind: "plan",
          title: "Approve rollout plan",
          options: [
            { id: "approve", label: "Approve plan", style: "primary" },
            { id: "reject", label: "Reject plan", style: "danger" },
          ],
          allowFreeText: true,
          createdAt: "2026-12-14T10:05:00.000Z",
        },
      },
    })

    const unhydratedNeedsInput: UnreadWorkThread = {
      channelId: "wt-lazy",
      title: "Lazy hydration thread",
      status: "waiting_input",
      needsInput: true,
      lastMessageAt: "2026-12-14T10:05:00.000Z",
      lastUnreadSeq: 0,
      unreadCount: 0,
      pendingInput: null,
    }

    const onRespondWorkInput = vi.fn().mockResolvedValue({ ok: true })
    render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          CommunityDbProvider,
          { registry },
          createElement(
            TooltipProvider,
            null,
            createElement(InboxPopover, {
              unreads: [],
              unreadDms: [],
              unreadWorkThreads: [unhydratedNeedsInput],
              mentions: [],
              todos: [],
              marked: [],
              hasProjectedUnreads: true,
              hasMarkableUnreads: false,
              hasProjectedMentions: false,
              onRespondWorkInput,
            }),
          ),
        ),
      ),
    )

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/work/threads/wt-lazy/live",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
    })
    expect(await screen.findByText("Approve rollout plan")).toBeInTheDocument()

    // Clicking Approve plan routes to onRespondWorkInput with approved: true
    fireEvent.click(screen.getByTestId("inbox-work-pending-option-approve"))
    await waitFor(() => {
      expect(onRespondWorkInput).toHaveBeenCalledWith("wt-lazy", {
        requestId: "req-lazy",
        turnId: "turn-lazy",
        optionId: "approve",
        approved: true,
      })
    })
  })

  it("keeps the Unreads tab count aligned with the deck across needs-input-only and mixed unread states", () => {
    const { rerender } = render(
      <TooltipProvider>
        <InboxPopover
          unreads={[]}
          unreadDms={[]}
          unreadWorkThreads={[needsInputThread]}
          mentions={[]}
          todos={[]}
          marked={[]}
          hasProjectedUnreads
          hasMarkableUnreads={false}
          hasProjectedMentions={false}
        />
      </TooltipProvider>,
    )

    expect(screen.getByLabelText("1 pending question")).toHaveTextContent("1")

    rerender(
      <TooltipProvider>
        <InboxPopover
          unreads={[]}
          unreadDms={[sampleDm]}
          unreadWorkThreads={[completedThread]}
          mentions={[]}
          todos={[]}
          marked={[]}
          hasProjectedUnreads
          hasMarkableUnreads
          hasProjectedMentions={false}
        />
      </TooltipProvider>,
    )

    expect(screen.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 2")
    expect(screen.getByLabelText("2 unread items")).toHaveTextContent("2")

    rerender(
      <TooltipProvider>
        <InboxPopover
          unreads={[]}
          unreadDms={[sampleDm]}
          unreadWorkThreads={[completedThread, needsInputThread]}
          mentions={[]}
          todos={[]}
          marked={[]}
          hasProjectedUnreads
          hasMarkableUnreads
          hasProjectedMentions={false}
        />
      </TooltipProvider>,
    )

    // Active card stays on wt-done (now slot 2 of 3) while Needs input prepends at slot 1
    expect(screen.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 2 of 3")
    expect(screen.getByLabelText("3 unread items")).toHaveTextContent("3")
  })

  it("prevents 10s /live cache resurrection after cloud respond and hydrates back-to-back req-1 -> req-2 cleanly", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    apiFetchMock
      .mockResolvedValueOnce({
        live: {
          channelId: "wt-seq",
          turnId: "turn-1",
          runtime: "claude",
          streamSeq: 2,
          blocks: [],
          startedAt: "2026-12-14T10:00:00.000Z",
          pendingInput: {
            requestId: "req-1",
            turnId: "turn-1",
            kind: "plan",
            title: "First rollout plan",
            options: [{ id: "approve", label: "Approve plan", style: "primary" }],
            allowFreeText: true,
            createdAt: "2026-12-14T10:05:00.000Z",
          },
        },
      })
      .mockResolvedValueOnce({
        live: {
          channelId: "wt-seq",
          turnId: "turn-2",
          runtime: "claude",
          streamSeq: 4,
          blocks: [],
          startedAt: "2026-12-14T10:05:02.000Z",
          pendingInput: {
            requestId: "req-2",
            turnId: "turn-2",
            kind: "question",
            title: "Second follow-up question",
            options: [{ id: "yes", label: "Run full suite", style: "primary" }],
            allowFreeText: true,
            createdAt: "2026-12-14T10:05:02.000Z",
          },
        },
      })

    const baseThread: UnreadWorkThread = {
      channelId: "wt-seq",
      title: "Sequential prompts thread",
      status: "waiting_input",
      needsInput: true,
      lastMessageAt: "2026-12-14T10:05:00.000Z",
      lastUnreadSeq: 0,
      unreadCount: 0,
      pendingInput: null,
    }

    const onRespondWorkInput = vi.fn().mockImplementation(async (channelId: string, payload: InboxWorkThreadRespondPayload) => {
      markWorkPendingInputResponded(channelId, payload.requestId)
      patchWorkLiveTurnMeta(channelId, payload.turnId, { pendingInput: null, sessionPhase: "running" })
      client.removeQueries({ queryKey: [...communityKeys.workThreads(), "inbox-live", channelId] })
      return { ok: true }
    })

    const renderTree = (thread: UnreadWorkThread) =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          CommunityDbProvider,
          { registry },
          createElement(
            TooltipProvider,
            null,
            createElement(InboxPopover, {
              unreads: [],
              unreadDms: [],
              unreadWorkThreads: [thread],
              mentions: [],
              todos: [],
              marked: [],
              hasProjectedUnreads: true,
              hasMarkableUnreads: false,
              hasProjectedMentions: false,
              onRespondWorkInput,
            }),
          ),
        ),
      )

    const { rerender } = render(renderTree(baseThread))

    expect(await screen.findByText("First rollout plan")).toBeInTheDocument()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    // Respond via cloud path while D1/attention still reports needsInput: true
    fireEvent.click(screen.getByTestId("inbox-work-pending-option-approve"))
    await waitFor(() => expect(onRespondWorkInput).toHaveBeenCalledTimes(1))

    // Must NOT resurrect req-1 in workStreamStore or re-fetch /live for req-1
    await waitFor(() => {
      expect(screen.getByText("Response sent")).toBeInTheDocument()
    })
    expect(workStreamStore.state.get("wt-seq")?.pendingInput).toBeNull()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    // Late stale /live hydration carrying req-1 must also be rejected
    hydrateWorkLiveTurn("wt-seq", {
      channelId: "wt-seq",
      turnId: "turn-1",
      runtime: "claude",
      streamSeq: 3,
      blocks: [],
      startedAt: "2026-12-14T10:00:00.000Z",
      pendingInput: {
        requestId: "req-1",
        turnId: "turn-1",
        kind: "plan",
        title: "First rollout plan",
        options: [],
        createdAt: "2026-12-14T10:05:00.000Z",
      },
    })
    expect(workStreamStore.state.get("wt-seq")?.pendingInput).toBeNull()

    // Back-to-back prompt within 10s: needsInput flips false -> true for req-2
    rerender(renderTree({ ...baseThread, status: "running", needsInput: false }))
    rerender(renderTree({
      ...baseThread,
      status: "waiting_input",
      needsInput: true,
      pendingInput: {
        requestId: "req-2",
        turnId: "turn-2",
        kind: "question",
        title: "Second follow-up question",
      },
    }))

    expect(await screen.findByText("Second follow-up question")).toBeInTheDocument()
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId("inbox-work-pending-option-yes")).not.toBeDisabled()
  })

  it("coordinates option and free-text submission locks, recovers on error, unlocks on new requestId, and isolates footer drafts by key", async () => {
    let resolveFirst!: (value: unknown) => void
    let rejectFirst!: (reason?: unknown) => void
    let resolveSecond!: (value: unknown) => void
    const onRespondWorkInput = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        resolveFirst = resolve
        rejectFirst = reject
      }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveSecond = resolve
      }))
    const onSendWorkTurn = vi.fn().mockResolvedValue({ ok: true })

    const renderCard = (thread: UnreadWorkThread) => (
      <TooltipProvider>
        <InboxPopover
          unreads={[]}
          unreadDms={[]}
          unreadWorkThreads={[thread]}
          mentions={[]}
          todos={[]}
          marked={[]}
          hasProjectedUnreads
          hasMarkableUnreads={false}
          hasProjectedMentions={false}
          onRespondWorkInput={onRespondWorkInput}
          onSendWorkTurn={onSendWorkTurn}
        />
      </TooltipProvider>
    )

    const { rerender } = render(renderCard(needsInputThread))

    const optionBtn = await screen.findByTestId("inbox-work-pending-option-staging")
    const submitBtn = screen.getByTestId("inbox-work-pending-submit")
    const replyInput = screen.getByTestId(tid.inboxReplyInput("wt-wait")) as HTMLInputElement
    const replySend = screen.getByTestId(tid.inboxReplySend("wt-wait"))

    // Start submission via option buttons -> BOTH option controls AND footer free-text composer disable immediately
    fireEvent.click(optionBtn)
    fireEvent.click(submitBtn)
    expect(onRespondWorkInput).toHaveBeenCalledTimes(1)
    expect(optionBtn).toBeDisabled()
    expect(submitBtn).toBeDisabled()
    expect(replyInput).toBeDisabled()
    expect(replySend).toBeDisabled()

    // Error recovery: rejecting re-enables both option buttons and footer composer
    rejectFirst(new Error("Machine offline"))
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Machine offline")
    })
    expect(optionBtn).not.toBeDisabled()
    expect(replyInput).not.toBeDisabled()

    // Submit via free-text footer -> option buttons & footer disable while in flight and STAY disabled after resolution
    fireEvent.change(replyInput, { target: { value: "Use shadow tables first" } })
    fireEvent.click(replySend)
    expect(onRespondWorkInput).toHaveBeenCalledTimes(2)
    expect(onRespondWorkInput).toHaveBeenLastCalledWith("wt-wait", {
      requestId: "req-1",
      turnId: "turn-1",
      text: "Use shadow tables first",
    })
    expect(optionBtn).toBeDisabled()
    expect(replyInput).toBeDisabled()

    resolveSecond({ ok: true })
    await waitFor(() => {
      expect(screen.getByText("Response sent…")).toBeInTheDocument()
    })
    expect(optionBtn).toBeDisabled()
    expect(replyInput).toBeDisabled()

    // New requestId unlocks both option buttons and free-text footer
    const nextRequestThread: UnreadWorkThread = {
      ...needsInputThread,
      hydratedPendingInput: {
        ...needsInputThread.hydratedPendingInput!,
        requestId: "req-2",
        title: "Confirm canary window",
      },
    }
    rerender(renderCard(nextRequestThread))
    const nextOptionBtn = await screen.findByTestId("inbox-work-pending-option-staging")
    const nextReplyInput = screen.getByTestId(tid.inboxReplyInput("wt-wait")) as HTMLInputElement
    expect(nextOptionBtn).not.toBeDisabled()
    expect(nextReplyInput).not.toBeDisabled()

    // Mid-draft bleed check: typing in needs-input footer must NOT leak into follow-up composer when needsInput clears
    fireEvent.change(nextReplyInput, { target: { value: "Unfinished pending answer" } })
    expect(nextReplyInput.value).toBe("Unfinished pending answer")

    rerender(renderCard({
      ...nextRequestThread,
      status: "idle",
      needsInput: false,
      lastUnreadSeq: 9,
      unreadCount: 1,
      hydratedPendingInput: null,
    }))
    const followUpInput = await screen.findByTestId(tid.inboxReplyInput("wt-wait")) as HTMLInputElement
    expect(followUpInput.value).toBe("")
    expect(followUpInput.placeholder).toBe("Follow up in Workbench…")
    void resolveFirst
  })

  it("caches hydrated /live pending input across deck unmount/remount within 15s staleTime so deck flips do not re-fetch", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    apiFetchMock.mockResolvedValue({
      live: {
        channelId: "wt-cache-flip",
        turnId: "turn-cache-1",
        runtime: "claude",
        streamSeq: 1,
        blocks: [],
        startedAt: "2026-12-14T10:00:00.000Z",
        pendingInput: {
          requestId: "req-cache-1",
          turnId: "turn-cache-1",
          kind: "approval",
          title: "Approve cached command",
          options: [{ id: "allow", label: "Allow", style: "primary" }],
          allowFreeText: false,
          createdAt: "2026-12-14T10:05:00.000Z",
        },
      },
    })

    const unhydratedThread: UnreadWorkThread = {
      ...needsInputThread,
      channelId: "wt-cache-flip",
      hydratedPendingInput: null,
      pendingInput: {
        requestId: "req-cache-1",
        turnId: "turn-cache-1",
        kind: "approval",
        title: "Approve cached command",
      },
    }

    const renderPopover = () => (
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <TooltipProvider>
            <InboxPopover
              unreads={[]}
              unreadDms={[]}
              unreadWorkThreads={[unhydratedThread]}
              mentions={[]}
              todos={[]}
              marked={[]}
              hasProjectedUnreads
              hasProjectedMentions={false}
              onOpenWorkThread={vi.fn()}
              onSendWorkTurn={vi.fn().mockResolvedValue({ ok: true })}
              onRespondWorkInput={vi.fn().mockResolvedValue({ ok: true })}
            />
          </TooltipProvider>
        </CommunityDbProvider>
      </QueryClientProvider>
    )

    const first = render(renderPopover())
    expect(await screen.findByText("Approve cached command")).toBeInTheDocument()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    first.unmount()

    // Remounting card (e.g., flipping deck back) serves cached /live immediately without re-fetching
    const second = render(renderPopover())
    expect(await screen.findByText("Approve cached command")).toBeInTheDocument()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    second.unmount()
  })
})

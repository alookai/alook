import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"

const projectionCalls = vi.hoisted(() => ({
  profiles: 0,
  identities: 0,
  lastSheetProps: null as Record<string, unknown> | null,
}))

vi.mock("./community-sheet", () => ({
  CommunitySheet: ({ children, ...props }: { children: React.ReactNode } & Record<string, unknown>) => {
    projectionCalls.lastSheetProps = props
    return <div>{children}</div>
  },
}))
vi.mock("./shell-overlays-bundle", () => ({
  MemberList: () => <div data-testid="mock-member-list" />,
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const canonical = new Map([
    ["user_1", { id: "user_1", name: "Canonical long author name", avatar: "A" }],
  ])
  return {
    ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
    useCanonicalProfilesByUserId: () => {
      projectionCalls.profiles += 1
      return canonical
    },
    useCanonicalIdentitiesByUserId: () => {
      projectionCalls.identities += 1
      return canonical
    },
  }
})

import { CommunityPanel } from "./community-panel"

describe("auxiliary panel read states", () => {
  it("keeps unknown threads separate from a successful empty snapshot during failure", async () => {
    const retry = vi.fn()
    const props = {
      open: true,
      onOpenChange: vi.fn(),
      kind: "threads" as const,
      members: [],
      threads: [],
      onOpenThread: vi.fn(),
      threadsError: true,
      onRetryThreads: retry,
    }
    const view = render(<CommunityPanel {...props} threadsKnown={false} />)
    expect(await view.findByRole("alert")).toHaveTextContent("Could not load threads")
    expect(view.queryByText("0 threads")).toBeNull()
    expect(view.queryByText("No threads yet")).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Retry threads" }))
    expect(retry).toHaveBeenCalledOnce()
    view.rerender(<CommunityPanel {...props} threadsKnown />)
    expect(view.getByRole("alert")).toHaveTextContent("Could not refresh")
    expect(view.getByText("No threads yet")).toBeVisible()
  })

  it("retains the thread row and its destination while retrying a failed refresh", async () => {
    const retry = vi.fn(), open = vi.fn()
    const view = render(<CommunityPanel open onOpenChange={vi.fn()} kind="threads" members={[]}
      threads={[{ id: "cached-thread", name: "Saved thread", messageCount: 2, lastMessageAt: "2026-11-01T00:00:00Z", parent: { text: "Saved opener", authorName: "Author" } }]}
      threadsKnown threadsError onRetryThreads={retry} onOpenThread={open} />)
    expect(await view.findByText("Saved thread")).toBeVisible()
    fireEvent.click(view.getByRole("button", { name: "Retry threads" }))
    expect(retry).toHaveBeenCalledOnce()
    fireEvent.click(view.getByText("Saved thread"))
    expect(open).toHaveBeenCalledExactlyOnceWith("cached-thread")
  })

  it("renders a subtle pin indicator on pinned threads inside the single row button", async () => {
    const view = render(<CommunityPanel open onOpenChange={vi.fn()} kind="threads" members={[]}
      threads={[
        { id: "pinned-thread", name: "Pinned side thread", pinnedAt: "2026-11-02T00:00:00Z", messageCount: 4, lastMessageAt: "2026-11-01T00:00:00Z", parent: { text: "Opener", authorName: "Author" } },
        { id: "regular-thread", name: "Regular side thread", pinnedAt: null, messageCount: 2, lastMessageAt: "2026-11-01T00:00:00Z", parent: { text: "Opener", authorName: "Author" } },
      ]}
      threadsKnown onOpenThread={vi.fn()} />)
    const pinnedBadge = await view.findByTestId("community-panel-thread-pinned-pinned-thread")
    expect(pinnedBadge).toBeInTheDocument()
    expect(pinnedBadge.closest("button")?.querySelectorAll("button")).toHaveLength(0)
    expect(view.queryByTestId("community-panel-thread-pinned-regular-thread")).toBeNull()
  })

  it("skips profile and identity subscriptions while closed", () => {
    projectionCalls.profiles = 0
    projectionCalls.identities = 0
    const view = render(
      <CommunityPanel
        open={false}
        onOpenChange={vi.fn()}
        kind={null}
        members={[]}
        threads={[]}
        onOpenThread={vi.fn()}
      />,
    )
    expect(projectionCalls.profiles).toBe(0)
    expect(projectionCalls.identities).toBe(0)
    view.unmount()
  })

  it("disables the outer SheetBody ScrollArea for members while keeping it for threads", async () => {
    const view = render(
      <CommunityPanel
        open
        onOpenChange={vi.fn()}
        kind="members"
        members={[]}
        threads={[]}
        onOpenThread={vi.fn()}
      />,
    )
    expect(await view.findByTestId("mock-member-list")).toBeInTheDocument()
    expect(projectionCalls.lastSheetProps?.bodyScrollable).toBe(false)
    view.rerender(
      <CommunityPanel
        open
        onOpenChange={vi.fn()}
        kind="threads"
        members={[]}
        threads={[]}
        onOpenThread={vi.fn()}
      />,
    )
    expect(projectionCalls.lastSheetProps?.bodyScrollable).toBe(true)
    view.unmount()
  })
})

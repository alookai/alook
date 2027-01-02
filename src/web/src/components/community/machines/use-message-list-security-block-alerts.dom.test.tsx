import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import type { Msg } from "@/lib/community/models/message"
import {
  dispatchIncomingOwnerSecurityBlockFrame,
  resetOwnerSecurityBlocks,
  type OwnerSecurityBlockEvent,
} from "@/lib/owner-auth/security-blocks"
import { resetOwnerStubForTest } from "@/lib/owner-auth/egress-stub"
import { useMessageListSecurityBlockAlerts } from "./use-message-list-security-block-alerts"

const mocks = vi.hoisted(() => ({
  noticeLoaded: 0,
  noticeRendered: vi.fn(),
}))

vi.mock("../shell/shell-overlays-bundle", () => ({
  OwnerMessageBlockedNotice: (props: {
    item: OwnerSecurityBlockEvent
    onRetry?: () => void
    onApproveDevice?: () => void
    onViewLog?: () => void
  }) => {
    mocks.noticeLoaded += 1
    mocks.noticeRendered(props)
    return (
      <div data-testid="lazy-owner-blocked-notice">
        <span>{props.item.referenceId}</span>
        {props.onRetry ? <button type="button" onClick={props.onRetry}>Retry</button> : null}
        {props.onApproveDevice ? <button type="button" onClick={props.onApproveDevice}>Approve</button> : null}
        {props.onViewLog ? <button type="button" onClick={props.onViewLog}>View log</button> : null}
      </div>
    )
  },
}))

function makeRegistry(navigatePath: ReturnType<typeof vi.fn>) {
  return {
    accountId: "u1",
    collections: {
      channels: new Map([
        ["grp_1", { id: "grp_1", type: "group_dm", name: "Ops", parentChannelId: null }],
      ]),
      servers: new Map(),
      users: new Map(),
    },
    runtime: { ui: { get: () => ({ uiHandlers: { navigatePath } }) } },
  } as unknown as Parameters<typeof useMessageListSecurityBlockAlerts>[0]["registry"]
}

function Host({
  channelId,
  viewerId,
  registry,
  message,
  onResend,
}: {
  channelId: string
  viewerId: string
  registry: Parameters<typeof useMessageListSecurityBlockAlerts>[0]["registry"]
  message: Msg
  onResend?: (text: string) => void
}) {
  const renderNotice = useMessageListSecurityBlockAlerts({
    channelId,
    viewerId,
    registry,
    onResendMessageText: onResend,
  })
  return <div>{renderNotice?.(message) ?? null}</div>
}

describe("useMessageListSecurityBlockAlerts lazy notice path", () => {
  beforeEach(() => {
    resetOwnerSecurityBlocks()
    resetOwnerStubForTest()
    mocks.noticeLoaded = 0
    mocks.noticeRendered.mockClear()
  })

  it("skips lazy notice loading when there are no security blocks and loads on match", async () => {
    const navigatePath = vi.fn()
    const registry = makeRegistry(navigatePath)
    const message: Msg = {
      id: "m1",
      seq: 7,
      type: "chat",
      authorId: "u1",
      content: "Retry this payload",
      createdAt: "2026-01-01T00:00:00.000Z",
    }
    const onResend = vi.fn()

    const view = render(
      <Host channelId="grp_1" viewerId="u1" registry={registry} message={message} onResend={onResend} />,
    )
    expect(screen.queryByTestId("lazy-owner-blocked-notice")).toBeNull()
    expect(mocks.noticeLoaded).toBe(0)

    const nowMs = Date.now()
    act(() => {
      dispatchIncomingOwnerSecurityBlockFrame({
        type: "community:owner.security_blocks_snapshot",
        items: [
          {
            eventId: "ev-grp-1",
            occurredAt: nowMs,
            machineId: "cm_test_1",
            machineLabel: "Test Mac",
            category: "message",
            hint: "unexpected",
            count: 1,
            referenceId: "blk_lazy_01",
            targetLabel: "Chat message",
            channelRef: "/.group/grp_1",
            messageSeq: 7,
          },
        ],
      }, nowMs)
    })

    const notice = await screen.findByTestId("lazy-owner-blocked-notice")
    expect(notice).toHaveTextContent("blk_lazy_01")
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onResend).toHaveBeenCalledExactlyOnceWith("Retry this payload")
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    fireEvent.click(screen.getByRole("button", { name: "View log" }))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/privacy?tab=devices")
    view.unmount()
  })
})

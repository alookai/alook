import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import type { Msg } from "@/lib/community/models/message"
import {
  dispatchIncomingOwnerSecurityBlockFrame,
  resetOwnerSecurityBlocks,
} from "@/lib/owner-auth/security-blocks"
import { resetOwnerStubForTest } from "@/lib/owner-auth/egress-stub"
import { useMessageListSecurityBlockAlerts } from "./use-message-list-security-block-alerts"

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

describe("useMessageListSecurityBlockAlerts", () => {
  beforeEach(() => {
    resetOwnerSecurityBlocks()
    resetOwnerStubForTest()
  })

  it("renders inline notice synchronously on match and wires Retry, Approve, and View log", () => {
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
    expect(screen.queryByRole("status")).toBeNull()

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
            referenceId: "blk_sync_01",
            targetLabel: "Chat message",
            channelRef: "/.group/grp_1",
            messageSeq: 7,
          },
        ],
      }, nowMs)
    })

    const notice = screen.getByRole("status")
    expect(notice).toHaveTextContent("Not delivered to your bots")
    expect(notice).toHaveTextContent("Test Mac")
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onResend).toHaveBeenCalledExactlyOnceWith("Retry this payload")
    fireEvent.click(screen.getByRole("button", { name: "View log" }))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/privacy?tab=devices")

    act(() => {
      dispatchIncomingOwnerSecurityBlockFrame({
        type: "community:owner.security_blocks_snapshot",
        items: [
          {
            eventId: "ev-grp-2",
            occurredAt: nowMs + 1,
            machineId: "cm_test_1",
            machineLabel: "Test Mac",
            category: "message",
            hint: "device_reapproval",
            count: 1,
            referenceId: "blk_sync_02",
            targetLabel: "Chat message",
            channelRef: "/.group/grp_1",
            messageSeq: 7,
          },
        ],
      }, nowMs + 1)
    })

    fireEvent.click(screen.getByRole("button", { name: "Approve device" }))
    view.unmount()
  })
})

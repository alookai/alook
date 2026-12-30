import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import {
  installMessageScrollFixture,
  restoreMessageScrollFixture,
} from "@/test/message-scroll-fixture"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { resetEmptyStateTelemetryForTests } from "@/hooks/community/use-empty-state-telemetry"
import { MessageList } from "./message-list"
import { ArtifactErrorState } from "@/components/community/pages/page-loading-overlay"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"

describe("empty-state surface telemetry coverage", () => {
  let trackSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetEmptyStateTelemetryForTests()
    trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
  })

  afterEach(() => {
    cleanup()
    trackSpy.mockRestore()
  })

  it("gates MessageList empty_state.shown on empty + historyStartKnown + non-error + non-embedded", () => {
    installMessageScrollFixture()
    try {
      const baseProps = {
        channel: "general",
        messages: [],
        onOpenThread: vi.fn(),
        emptyStateTelemetry: { surface: "dm_hero" as const, variant: "dm_empty" as const },
      }
      const view = renderCommunity(
        <MessageList {...baseProps} historyStartKnown={false} />,
      )
      expect(trackSpy).not.toHaveBeenCalled()

      view.rerender(<MessageList {...baseProps} historyStartKnown embedded />)
      expect(trackSpy).not.toHaveBeenCalled()

      view.rerender(
        <MessageList {...baseProps} historyStartKnown initialLoadError={new Error("fail")} />,
      )
      expect(trackSpy).not.toHaveBeenCalled()

      view.rerender(<MessageList {...baseProps} historyStartKnown />)
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "empty_state.shown",
        surface: "dm_hero",
        target: "dm_empty",
      })
      view.unmount()
    } finally {
      restoreMessageScrollFixture()
    }
  })

  it("tracks ArtifactErrorState retry and close clicks for error and revoked variants", () => {
    const onRetry = vi.fn()
    const onClose = vi.fn()
    const view = render(
      <ArtifactErrorState
        error={{ kind: "revoked", title: "Revoked", description: "Gone", retryable: true }}
        onRetry={onRetry}
        onClose={onClose}
      />,
    )
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onRetry).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "pages",
      target: "artifact_revoked.retry",
    })
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "pages",
      target: "artifact_revoked.close",
    })
  })

  it("tracks DmSidebar empty CTA clicks", () => {
    const onShowBots = vi.fn()
    const onNewFriend = vi.fn()
    const dmView = renderCommunity(
      <DmSidebar
        dms={[]}
        activeDm={null}
        onPickDm={vi.fn()}
        onTogglePinDm={vi.fn()}
        onShowFriends={vi.fn()}
        onShowBots={onShowBots}
        onNewFriend={onNewFriend}
      />,
    )
    fireEvent.click(dmView.getByRole("button", { name: /Set up a bot/i }))
    fireEvent.click(dmView.getByRole("button", { name: /Add a friend/i }))
    expect(onShowBots).toHaveBeenCalledOnce()
    expect(onNewFriend).toHaveBeenCalledOnce()
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "dm_sidebar",
      target: "empty.setup_bot",
    })
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "dm_sidebar",
      target: "empty.add_friend",
    })
    dmView.unmount()
  })
})

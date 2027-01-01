import React from "react"
import { describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@/test/react-dom-harness"
import { ConversationActivityContext, ConversationPresentationContext } from "@/contexts/view-activity"
import { finishAnalyticsTimer, flushAnalyticsEvents, resetAnalyticsFoundationForTests, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { registerLoadedThemePack } from "@/lib/theme/pack-registry-runtime"
import { createDynamicPartnerDecorations } from "@/lib/theme/packs/dynamic-partner-decorations"
import festiveLightsPack from "@/lib/theme/packs/festive-lights"
import { createThemeScope, ThemeScopeProvider } from "@/lib/theme/theme-scope"
import { ConversationSurface } from "./conversation-surface"
import { PendingSkeletonHostContext } from "@/hooks/use-pending-skeleton-host"
import { MessageList } from "@/components/community/messages/list/message-list"
import { ConversationFooterShell } from "@/components/community/messages/composer/conversation-footer-shell"

const mountSpy = vi.hoisted(() => ({ mounted: vi.fn(), unmounted: vi.fn() }))

vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: vi.fn(function MessageListStub({ channelId }: { channelId?: string }) {
    React.useLayoutEffect(() => {
      mountSpy.mounted(channelId)
      return () => mountSpy.unmounted(channelId)
    }, [channelId])
    return React.createElement("div", { "data-testid": "stub-message-list", "data-channel-id": channelId })
  }),
}))

vi.mock("@/components/community/messages/composer/conversation-footer-shell", () => ({
  ConversationFooterSlotProvider: ({ children }: { children: React.ReactNode }) => children,
  ConversationFooterShell: vi.fn(({ children, ...props }: { children: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "stub-footer-shell", ...props }, children)),
}))

const mockedMessageList = vi.mocked(MessageList)
const mockedFooterShell = vi.mocked(ConversationFooterShell)

function ComposerActivityProbe() {
  const active = React.useContext(ConversationActivityContext)
  return React.createElement("div", { "data-testid": "composer-activity", "data-active": String(active) })
}

describe("ConversationSurface", () => {
  it("renders one unified shell across dm, text, and thread surfaces without remounting on prop updates", () => {
    mountSpy.mounted.mockReset()
    mountSpy.unmounted.mockReset()
    mockedMessageList.mockClear()
    mockedFooterShell.mockClear()

    const onFillHistory = vi.fn()
    const tree = (overrides: Partial<React.ComponentProps<typeof ConversationSurface>> = {}) => (
      <ConversationSurface
        channelId="ch_1"
        subtype="text"
        header={<header data-testid="surface-header">Header</header>}
        messageListProps={{
          channel: "general",
          messages: [],
          loading: false,
          onOpenThread: vi.fn(),
          onFillHistory,
        }}
        footer={<ComposerActivityProbe />}
        footerProps={{ "data-onboarding-target": "channel-composer", inert: false }}
        inputActive
        sidePanel={<aside data-testid="surface-panel" />}
        dialogs={<div data-testid="surface-dialog" />}
        {...overrides}
      />
    )

    const view = render(tree())
    const surface = view.container.querySelector('[data-slot="community-conversation-surface"]')!
    expect(surface.tagName).toBe("MAIN")
    expect(surface).toHaveAttribute("data-channel-id", "ch_1")
    expect(surface).toHaveAttribute("data-community-conversation-subtype", "text")
    expect(screen.getByTestId("surface-header")).toBeInTheDocument()
    expect(screen.getByTestId("stub-message-list")).toHaveAttribute("data-channel-id", "ch_1")
    expect(mockedMessageList.mock.calls.at(-1)?.[0]).toMatchObject({ channelId: "ch_1", onFillHistory })
    expect(screen.getByTestId("composer-activity")).toHaveAttribute("data-active", "true")
    expect(screen.getByTestId("surface-panel")).toBeInTheDocument()
    expect(screen.getByTestId("surface-dialog")).toBeInTheDocument()
    expect(mountSpy.mounted).toHaveBeenCalledTimes(1)
    expect(mountSpy.unmounted).not.toHaveBeenCalled()

    view.rerender(tree({ loadingPending: true, loadingPendingLabel: "Loading conversation", inputActive: false }))
    expect(view.container.querySelector('[data-slot="community-conversation-surface"]')).toBe(surface)
    expect(surface).toHaveAttribute("aria-busy", "true")
    expect(surface).toHaveAttribute("aria-label", "Loading conversation")
    expect(screen.getByTestId("composer-activity")).toHaveAttribute("data-active", "false")
    expect(mountSpy.mounted).toHaveBeenCalledTimes(1)
    expect(mountSpy.unmounted).not.toHaveBeenCalled()

    view.rerender(tree({ embedded: true, subtype: "thread", loadingPending: true, loadingPendingLabel: "Loading thread" }))
    const embeddedSurface = view.container.querySelector('[data-slot="community-conversation-surface"]')!
    expect(embeddedSurface.tagName).toBe("DIV")
    expect(embeddedSurface).toHaveAttribute("data-community-conversation-subtype", "thread")
    expect(embeddedSurface).not.toHaveAttribute("aria-busy")
    expect(embeddedSurface).not.toHaveAttribute("aria-label")
    view.unmount()
  })

  it("supports bodyOverride for DM denied/blocked/error states without mounting MessageList", () => {
    mockedMessageList.mockClear()
    const view = render(
      <ConversationSurface
        channelId="dm_1"
        subtype="dm"
        header={<header data-testid="dm-header" />}
        bodyOverride={<div role="alert">Denied</div>}
        footer={null}
      />,
    )
    const surface = view.container.querySelector('[data-slot="community-conversation-surface"]')!
    expect(surface).toHaveAttribute("data-channel-id", "dm_1")
    expect(surface).not.toHaveAttribute("data-community-conversation-subtype")
    expect(screen.getByRole("alert")).toHaveTextContent("Denied")
    expect(mockedMessageList).not.toHaveBeenCalled()
    view.unmount()
  })

  it("clips translated message content below the header and activates the GPU layer only in overlay-gpu mode", async () => {
    const originalWebkit = Object.getOwnPropertyDescriptor(window, "webkit")
    const originalTauri = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: {
        messageHandlers: {
          alookKeyboard: {
            postMessage: async () => ({
              mode: "overlay-gpu",
              targetInset: 0,
              viewportWidth: 390,
              durationMs: 0,
              easing: "cubic-bezier(0.32, 0.72, 0, 1)",
              phase: "settled",
              sequence: 0,
            }),
          },
        },
      },
    })
    const tree = (presented: boolean) => (
      <ConversationPresentationContext value={presented}>
        <ConversationSurface
          channelId="ch_gpu"
          subtype="text"
          header={<header data-testid="surface-header">Header</header>}
          messageListProps={{
            channel: "general",
            messages: [],
            loading: false,
            onOpenThread: vi.fn(),
          }}
          footer={<ComposerActivityProbe />}
        />
      </ConversationPresentationContext>
    )
    const view = render(tree(true))
    try {
      const surface = view.container.querySelector<HTMLElement>('[data-slot="community-conversation-surface"]')!
      expect(surface).not.toHaveClass("overflow-hidden")
      const listClip = view.container.querySelector<HTMLElement>('[data-slot="community-message-list-clip"]')!
      expect(listClip).toHaveClass("overflow-hidden")
      const listLayer = view.container.querySelector<HTMLElement>('[data-slot="community-message-list-keyboard-layer"]')!
      expect(listClip).toContainElement(listLayer)
      expect(listClip).not.toContainElement(screen.getByTestId("stub-footer-shell"))
      await waitFor(() => expect(listLayer).toHaveAttribute("data-alook-kb-gpu-layer", "true"))
      expect(listLayer).toHaveClass("alook-kb-gpu-layer")

      view.rerender(tree(false))
      expect(listLayer).not.toHaveAttribute("data-alook-kb-gpu-layer")
      expect(listLayer).not.toHaveClass("alook-kb-gpu-layer")
    } finally {
      view.unmount()
      document.documentElement.style.removeProperty("--alook-keyboard-progress")
      document.documentElement.style.removeProperty("--alook-keyboard-bottom")
      document.documentElement.style.removeProperty("--alook-kb-translate-y")
      document.documentElement.style.removeProperty("--alook-kb-transition")
      document.documentElement.removeAttribute("data-alook-kb-animating")
      if (originalWebkit) Object.defineProperty(window, "webkit", originalWebkit)
      else Reflect.deleteProperty(window, "webkit")
      if (originalTauri) Object.defineProperty(window, "__TAURI__", originalTauri)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it("wraps bodyOverride inside community-message-list-keyboard-layer so draft heroes glide with overlay-gpu keyboards", async () => {
    const originalWebkit = Object.getOwnPropertyDescriptor(window, "webkit")
    const originalTauri = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: {
        messageHandlers: {
          alookKeyboard: {
            postMessage: async () => ({
              mode: "overlay-gpu",
              targetInset: 300,
              viewportWidth: 390,
              durationMs: 250,
              easing: "cubic-bezier(0.32, 0.72, 0, 1)",
              phase: "animating",
              sequence: 1,
            }),
          },
        },
      },
    })
    const tree = (presented: boolean) => (
      <ConversationPresentationContext value={presented}>
        <ConversationSurface
          channelId="new"
          subtype="dm"
          header={<header data-testid="draft-header">New thread</header>}
          bodyOverride={<div data-testid="draft-body-override">New thread hero</div>}
          footer={<ComposerActivityProbe />}
        />
      </ConversationPresentationContext>
    )
    const view = render(tree(true))
    try {
      const listClip = view.container.querySelector<HTMLElement>('[data-slot="community-message-list-clip"]')!
      const listLayer = view.container.querySelector<HTMLElement>('[data-slot="community-message-list-keyboard-layer"]')!
      expect(listClip).toContainElement(listLayer)
      expect(listLayer).toContainElement(screen.getByTestId("draft-body-override"))
      await waitFor(() => expect(listLayer).toHaveAttribute("data-alook-kb-gpu-layer", "true"))
      expect(listLayer).toHaveClass("alook-kb-gpu-layer")

      view.rerender(tree(false))
      expect(listLayer).not.toHaveAttribute("data-alook-kb-gpu-layer")
      expect(listLayer).not.toHaveClass("alook-kb-gpu-layer")
    } finally {
      view.unmount()
      document.documentElement.style.removeProperty("--alook-keyboard-progress")
      document.documentElement.style.removeProperty("--alook-keyboard-bottom")
      document.documentElement.style.removeProperty("--alook-kb-translate-y")
      document.documentElement.style.removeProperty("--alook-kb-transition")
      document.documentElement.removeAttribute("data-alook-kb-animating")
      if (originalWebkit) Object.defineProperty(window, "webkit", originalWebkit)
      else Reflect.deleteProperty(window, "webkit")
      if (originalTauri) Object.defineProperty(window, "__TAURI__", originalTauri)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it("mounts theme conversationBackdrop inside an isolated stacking context behind bodyOverride", () => {
    const dynamicDecorations = createDynamicPartnerDecorations({
      id: "partner-conv-test",
      label: "Partner Conv Test",
      description: "Test dynamic partner conversation backdrop.",
      status: "active",
      sortOrder: 50,
      schemaVersion: 1,
      version: 1,
      updatedAt: "2026-12-30T00:00:00.000Z",
      config: {
        schemaVersion: 1,
        tokens: {
          light: { "--background": "#faf8f5", "--foreground": "#17161a" },
          dark: { "--background": "#111115", "--foreground": "#f4f1ec" },
        },
        swatch: {
          light: {
            background: "#faf8f5",
            sidebar: "#f3efe7",
            primary: "#b83227",
            accent: "#3b82f6",
            foreground: "#17161a",
          },
          dark: {
            background: "#111115",
            sidebar: "#0d0d11",
            primary: "#ff6b57",
            accent: "#60a5fa",
            foreground: "#f4f1ec",
          },
        },
        decoration: {
          conversation: {
            type: "diagonal-spectrum",
            angleDeg: 135,
            stopsLight: ["#b83227", "#3b82f6"],
            stopsDark: ["#ff6b57", "#60a5fa"],
            opacityLight: 0.2,
            opacityDark: 0.25,
            bandWidthPx: 96,
            anchor: "bottom-right",
          },
        },
      },
    })
    registerLoadedThemePack("partner-conv-test", {
      bodyClass: "",
      decorations: dynamicDecorations,
    })
    const scope = createThemeScope({
      scopeId: "server:partner-conv-test",
      packId: "partner-conv-test",
      mode: "dark",
    })

    const view = render(
      <ThemeScopeProvider scope={scope}>
        <ConversationSurface
          channelId="ch_ab"
          subtype="text"
          header={<header data-testid="ab-header">Header</header>}
          bodyOverride={<div data-testid="ab-body">Messages</div>}
          footer={<div data-testid="ab-footer">Composer</div>}
        />
      </ThemeScopeProvider>,
    )

    const surface = view.container.querySelector('[data-slot="community-conversation-surface"]')!
    expect(surface).toHaveClass("isolate")
    const backdropSlot = view.container.querySelector('[data-slot="community-conversation-backdrop"]')!
    expect(backdropSlot).toHaveClass("-z-10")
    expect(backdropSlot.querySelector('[data-theme-decoration="partner-conv-test-conversation"]')).not.toBeNull()
    expect(screen.getByTestId("ab-body")).toBeInTheDocument()
    view.unmount()
  })

  it("omits data-slot=\"community-conversation-surface\" while suppressed by PendingSkeletonHost and restores it when revealed", () => {
    const surfaceElement = (
      <ConversationSurface
        channelId="dm_suppressed"
        subtype="dm"
        loadingPending
        loadingPendingLabel="Loading direct message"
        header={<header data-testid="suppressed-header">Header</header>}
        messageListProps={{
          channel: "Alice",
          messages: [],
          loading: true,
          onOpenThread: vi.fn(),
        }}
        footer={<div data-testid="suppressed-footer">Composer</div>}
      />
    )
    const view = render(
      <PendingSkeletonHostContext.Provider value={{ suppressSkeleton: true, claimSkeleton: () => () => {} }}>
        {surfaceElement}
      </PendingSkeletonHostContext.Provider>,
    )
    expect(view.container.querySelector('[data-slot="community-conversation-surface"]')).toBeNull()
    expect(view.container.querySelector("main")).toHaveAttribute("data-channel-id", "dm_suppressed")
    expect(view.container.querySelector("main")).not.toHaveAttribute("aria-busy")

    view.rerender(
      <PendingSkeletonHostContext.Provider value={{ suppressSkeleton: false, claimSkeleton: () => () => {} }}>
        {surfaceElement}
      </PendingSkeletonHostContext.Provider>,
    )
    const revealed = view.container.querySelector('[data-slot="community-conversation-surface"]')!
    expect(revealed).not.toBeNull()
    expect(revealed).toHaveAttribute("data-channel-id", "dm_suppressed")
    expect(revealed).toHaveAttribute("aria-busy", "true")
    view.unmount()
  })

  it("finishes nav timers on embedded thread surfaces with matching matchId while sibling parent channels never steal them", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(0); return 1 })
    try {
      startAnalyticsTimer("nav", "thread.open", { surface: "open", matchId: "th_child" })
      const view = render(
        <>
          <ConversationSurface
            channelId="ch_parent"
            subtype="text"
            header={<header>Parent</header>}
            messageListProps={{ channel: "general", messages: [], loading: false, onOpenThread: vi.fn() }}
            footer={null}
          />
          <ConversationSurface
            channelId="th_child"
            subtype="thread"
            embedded
            header={<header>Thread</header>}
            messageListProps={{ channel: "thread", messages: [], loading: false, onOpenThread: vi.fn() }}
            footer={null}
          />
        </>,
      )
      flushAnalyticsEvents()
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      const payload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
      expect(payload.events.map((e) => [e.kind, e.name, e.surface, e.outcome])).toEqual([
        ["operation", "thread.open", "open", "ok"],
        ["operation", "ui.span.render", "thread.open", "ok"],
        ["operation", "ui.span.paint_gpu", "thread.open", "ok"],
      ])
      expect(finishAnalyticsTimer("nav", { matchId: "th_child" })).toBe(false)
      view.unmount()

      startAnalyticsTimer("nav", "inbox.jump", { surface: "inbox", matchId: "ch_sec" })
      const secView = render(
        <ConversationSurface
          channelId="ch_sec"
          subtype="text"
          secondary
          header={<header>Secondary</header>}
          messageListProps={{ channel: "secondary", messages: [], loading: false, onOpenThread: vi.fn() }}
          footer={null}
        />,
      )
      expect(finishAnalyticsTimer("nav", { matchId: "ch_sec" })).toBe(true)
      secView.unmount()

      flushAnalyticsEvents()
      sendBeacon.mockClear()
      const sameView = render(
        <ConversationSurface
          channelId="ch_same"
          subtype="text"
          navSeqKey={10}
          header={<header>Same</header>}
          messageListProps={{ channel: "general", messages: [], loading: false, onOpenThread: vi.fn() }}
          footer={null}
        />,
      )
      startAnalyticsTimer("nav", "inbox.jump", { surface: "inbox", matchId: "ch_same" })
      sameView.rerender(
        <ConversationSurface
          channelId="ch_same"
          subtype="text"
          navSeqKey={42}
          header={<header>Same</header>}
          messageListProps={{ channel: "general", messages: [], loading: false, onOpenThread: vi.fn() }}
          footer={null}
        />,
      )
      flushAnalyticsEvents()
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      const samePayload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
      expect(samePayload.events.map((e) => [e.kind, e.name, e.surface, e.outcome])).toEqual([
        ["operation", "inbox.jump", "inbox", "ok"],
        ["operation", "ui.span.render", "inbox.jump", "ok"],
        ["operation", "ui.span.paint_gpu", "inbox.jump", "ok"],
      ])
      expect(finishAnalyticsTimer("nav", { matchId: "ch_same" })).toBe(false)
      sameView.unmount()

      // push.e2e_dispatch finishes on double-rAF paint when target channel lands ready
      flushAnalyticsEvents()
      sendBeacon.mockClear()
      startAnalyticsTimer("push.e2e_dispatch", "push.e2e_dispatch", {
        surface: "web",
        target: "click_land",
        matchId: "ch_push",
        emitPhaseSpans: false,
      })
      const pushView = render(
        <ConversationSurface
          channelId="ch_push"
          subtype="text"
          loadingPending
          header={<header>Push</header>}
          messageListProps={{ channel: "push", messages: [], loading: true, onOpenThread: vi.fn() }}
          footer={null}
        />,
      )
      flushAnalyticsEvents()
      expect(sendBeacon).not.toHaveBeenCalled()
      pushView.rerender(
        <ConversationSurface
          channelId="ch_push"
          subtype="text"
          loadingPending={false}
          header={<header>Push</header>}
          messageListProps={{ channel: "push", messages: [], loading: false, onOpenThread: vi.fn() }}
          footer={null}
        />,
      )
      flushAnalyticsEvents()
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      const pushPayload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as {
        events: Array<Record<string, unknown>>
      }
      expect(pushPayload.events.map((e) => [e.kind, e.name, e.surface, e.target, e.outcome])).toEqual([
        ["operation", "push.e2e_dispatch", "web", "click_land", "ok"],
      ])
      pushView.unmount()
    } finally {
      rafSpy.mockRestore()
      resetAnalyticsFoundationForTests()
    }
  })

  it("mounts per-pane MainBackdrop below z-20 inside each split ConversationSurface with unique SVG IDs", () => {
    registerLoadedThemePack("festive-lights", festiveLightsPack)
    const scope = createThemeScope({ scopeId: "srv-festive-lights", packId: "festive-lights", mode: "dark" })
    const view = render(
      <ThemeScopeProvider scope={scope} mountPortalHost={false}>
        <div data-testid="split-primary">
          <ConversationSurface
            channelId="ch_primary"
            subtype="text"
            header={<header>Primary</header>}
            bodyOverride={<div>Primary messages</div>}
            footer={null}
          />
        </div>
        <div data-testid="split-secondary">
          <ConversationSurface
            channelId="ch_thread"
            subtype="thread"
            embedded
            header={<header>Thread</header>}
            bodyOverride={<div>Thread messages</div>}
            footer={null}
          />
        </div>
      </ThemeScopeProvider>,
    )

    const primaryBackdrop = screen
      .getByTestId("split-primary")
      .querySelector<HTMLElement>('[data-slot="community-main-backdrop"]')
    const secondaryBackdrop = screen
      .getByTestId("split-secondary")
      .querySelector<HTMLElement>('[data-slot="community-main-backdrop"]')

    expect(primaryBackdrop).not.toBeNull()
    expect(secondaryBackdrop).not.toBeNull()
    expect(primaryBackdrop).toHaveClass("z-10")
    expect(secondaryBackdrop).toHaveClass("z-10")
    expect(primaryBackdrop?.style.getPropertyValue("--alook-main-backdrop-top")).toBe("0px")
    expect(secondaryBackdrop?.style.getPropertyValue("--alook-main-backdrop-top")).toBe("0px")

    const ids = Array.from(view.container.querySelectorAll("svg [id]")).map(
      (node) => node.getAttribute("id") ?? "",
    )
    expect(ids.length).toBeGreaterThanOrEqual(10)
    expect(new Set(ids).size).toBe(ids.length)
    view.unmount()
  })
})

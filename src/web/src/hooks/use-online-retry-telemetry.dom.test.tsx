import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { ConversationResolutionErrorFrame } from "@/components/community/channels/conversation-resolution-error-frame"
import { resetClientErrorTelemetryForTests } from "@/lib/client-errors"
import {
  isTelemetryPreviewEnvironment,
  reportOnlineRetryAction,
  useOnlineErrorSurfaceTelemetry,
} from "./use-client-error-telemetry"

const ORIG_WINDOW = window

function stubHost(href = "https://alook.ai/c/channels/s1/c1", extra?: Record<string, unknown>) {
  const url = new URL(href)
  vi.stubGlobal("window", new Proxy(ORIG_WINDOW, {
    get(target, key) {
      if (key === "location") return url
      if (extra && key in extra) return extra[key as string]
      const value = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
    has(target, key) {
      if (extra && key in extra) return true
      return Reflect.has(target, key)
    },
  }))
}

async function decodeBeacons(sendBeacon: ReturnType<typeof vi.fn>) {
  const out: Array<Record<string, unknown>> = []
  for (const call of sendBeacon.mock.calls) {
    const blob = call[1] as Blob
    const parsed = JSON.parse(await blob.text()) as { events: Array<Record<string, unknown>> }
    out.push(...parsed.events)
  }
  return out
}

function RetrySurfaceHarness({
  visible,
  boundary,
  code,
  onRetry,
}: {
  visible: boolean
  boundary: string
  code: string
  onRetry: () => void
}) {
  useOnlineErrorSurfaceTelemetry(visible, boundary, code)
  if (!visible) return <div>Healthy content</div>
  return (
    <button
      type="button"
      onClick={() => {
        reportOnlineRetryAction(boundary, "try_again")
        onRetry()
      }}
    >
      Try again
    </button>
  )
}

describe("online Retry surface telemetry guardrails", () => {
  let sendBeaconMock: ReturnType<typeof vi.fn>
  let online: boolean

  beforeEach(() => {
    resetClientErrorTelemetryForTests()
    sendBeaconMock = vi.fn(() => true)
    online = true
    stubHost("https://alook.ai/c/channels/s1/c1")
    vi.stubGlobal("navigator", {
      get onLine() { return online },
      userAgent: "Mozilla/5.0",
      sendBeacon: sendBeaconMock,
      serviceWorker: { controller: { state: "activated" } },
    })
  })

  afterEach(() => {
    resetClientErrorTelemetryForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("emits once per mount when ConversationResolutionErrorFrame shows online and records Retry clicks", async () => {
    const onRetry = vi.fn()
    const view = render(<ConversationResolutionErrorFrame retrying={false} onRetry={onRetry} />)
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)

    // Rerendering while mounted does not duplicate the mount report
    view.rerender(<ConversationResolutionErrorFrame retrying={false} onRetry={onRetry} />)
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledOnce()
    expect(sendBeaconMock).toHaveBeenCalledTimes(2)

    const events = await decodeBeacons(sendBeaconMock)
    expect(events[0]).toMatchObject({
      boundary: "conversation_resolution_error",
      code: "load_failed",
      surface: "/c/channel",
    })
    expect(events[1]).toMatchObject({
      boundary: "conversation_resolution_error",
      code: "retry",
    })
    view.unmount()
  })

  it("suppresses completely when offline (navigator.onLine === false)", () => {
    online = false
    const onRetry = vi.fn()
    const view = render(<ConversationResolutionErrorFrame retrying={false} onRetry={onRetry} />)
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledOnce()
    expect(sendBeaconMock).not.toHaveBeenCalled()
    view.unmount()
  })

  it("never emits in /brand-visual, Storybook (/iframe.html, __STORYBOOK_PREVIEW__, data-storybook-product-surface), or healthy paths", () => {
    // Healthy path
    const healthyView = render(
      <RetrySurfaceHarness visible={false} boundary="community_shell_bootstrap" code="profile_stall" onRetry={vi.fn()} />,
    )
    expect(sendBeaconMock).not.toHaveBeenCalled()
    healthyView.unmount()

    // /brand-visual path
    stubHost("https://alook.ai/brand-visual")
    expect(isTelemetryPreviewEnvironment()).toBe(true)
    const bv = render(<ConversationResolutionErrorFrame retrying={false} onRetry={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(sendBeaconMock).not.toHaveBeenCalled()
    bv.unmount()

    // Storybook /iframe.html
    stubHost("http://localhost:6006/iframe.html")
    expect(isTelemetryPreviewEnvironment()).toBe(true)
    const sb1 = render(<ConversationResolutionErrorFrame retrying={false} onRetry={vi.fn()} />)
    expect(sendBeaconMock).not.toHaveBeenCalled()
    sb1.unmount()

    // Storybook global preview flag
    stubHost("http://localhost:6006/c/me", { __STORYBOOK_PREVIEW__: {} })
    expect(isTelemetryPreviewEnvironment()).toBe(true)
    const sb2 = render(<ConversationResolutionErrorFrame retrying={false} onRetry={vi.fn()} />)
    expect(sendBeaconMock).not.toHaveBeenCalled()
    sb2.unmount()

    // Storybook DOM surface wrapper
    stubHost("http://localhost:6006/c/me")
    const sb3 = render(
      <div data-storybook-product-surface="">
        <ConversationResolutionErrorFrame retrying={false} onRetry={vi.fn()} />
      </div>,
    )
    expect(sendBeaconMock).not.toHaveBeenCalled()
    sb3.unmount()
  })

  it("reports online community_session_entry and community_shell_bootstrap failures and Retry/Try again clicks", async () => {
    const onRetry = vi.fn()
    const v1 = render(
      <RetrySurfaceHarness visible boundary="community_session_entry" code="session_check_failed" onRetry={onRetry} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    v1.unmount()

    const v2 = render(
      <RetrySurfaceHarness visible boundary="community_shell_bootstrap" code="profile_stall" onRetry={onRetry} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    v2.unmount()

    const events = await decodeBeacons(sendBeaconMock)
    expect(events.map((e) => `${e.boundary}:${e.code}`)).toEqual([
      "community_session_entry:session_check_failed",
      "community_session_entry:try_again",
      "community_shell_bootstrap:profile_stall",
      "community_shell_bootstrap:try_again",
    ])
  })
})

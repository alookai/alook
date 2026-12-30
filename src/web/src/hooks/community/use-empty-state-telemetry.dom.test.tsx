import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { render } from "@/test/react-dom-harness"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import {
  flushAnalyticsEvents,
  resetAnalyticsFoundationForTests,
} from "@/lib/analytics-foundation"
import {
  EMPTY_STATE_INSTALL_AGENT_ACTIONS,
  EMPTY_STATE_SURFACES,
  resetEmptyStateTelemetryForTests,
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
  type EmptyStateSurface,
  type EmptyStateVariantMap,
} from "./use-empty-state-telemetry"

function Probe<S extends EmptyStateSurface>({
  surface,
  variant,
  active = true,
}: {
  surface: S
  variant: EmptyStateVariantMap[S] | null | undefined
  active?: boolean
}) {
  useTrackEmptyStateShown(surface, variant, active)
  return null
}

function clearConsentCookie() {
  document.cookie = "alook_analytics_consent=; Path=/; Max-Age=0"
}

function readSentEvents(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.flatMap((call) => {
    const init = call[1] as { body?: string } | undefined
    if (!init?.body) return []
    const parsed = JSON.parse(init.body) as {
      events?: Array<Record<string, unknown>>
    }
    return parsed.events ?? []
  })
}

describe("use-empty-state-telemetry", () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    resetAnalyticsFoundationForTests()
    resetEmptyStateTelemetryForTests()
    clearConsentCookie()
    window.history.replaceState({}, "", "/c/me/bots")
    fetchMock.mockReset()
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    vi.stubGlobal("fetch", fetchMock)
    Object.defineProperty(navigator, "sendBeacon", {
      value: undefined,
      configurable: true,
      writable: true,
    })
  })

  afterEach(() => {
    cleanup()
    clearConsentCookie()
    window.history.replaceState({}, "", "/c/me/bots")
    vi.unstubAllGlobals()
  })

  it("dedupes empty_state.shown per account, surface, and variant within a session", () => {
    const user = { id: "acct-1", name: "Alex", avatar: "A", email: "a@example.test" }
    const first = render(
      <CurrentUserProvider initialUser={user}>
        <Probe surface="bots" variant="needs_agent" />
      </CurrentUserProvider>,
    )
    first.rerender(
      <CurrentUserProvider initialUser={user}>
        <Probe surface="bots" variant="needs_agent" />
      </CurrentUserProvider>,
    )
    first.unmount()

    const remount = render(
      <CurrentUserProvider initialUser={user}>
        <Probe surface="bots" variant="needs_agent" />
      </CurrentUserProvider>,
    )
    remount.rerender(
      <CurrentUserProvider initialUser={user}>
        <Probe surface="bots" variant="no_machine" />
      </CurrentUserProvider>,
    )

    flushAnalyticsEvents()
    const events = readSentEvents(fetchMock)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      kind: "interaction",
      name: "empty_state.shown",
      surface: "bots",
      target: "needs_agent",
    })
    expect(events[1]).toMatchObject({
      kind: "interaction",
      name: "empty_state.shown",
      surface: "bots",
      target: "no_machine",
    })
  })

  it("resets session dedupe on account switch and account cache retirement", () => {
    const acctA = { id: "acct-a", name: "Alex", avatar: "A", email: "a@example.test" }
    const acctB = { id: "acct-b", name: "Blair", avatar: "B", email: "b@example.test" }
    const view = render(
      <CurrentUserProvider initialUser={acctA}>
        <Probe surface="machines" variant="needs_agent" />
      </CurrentUserProvider>,
    )
    view.rerender(
      <CurrentUserProvider initialUser={acctB}>
        <Probe surface="machines" variant="needs_agent" />
      </CurrentUserProvider>,
    )
    view.unmount()

    const client = new QueryClient()
    const registry = createCommunityDbRegistry(client, "acct-b")
    retireCommunityAccount(registry)

    render(
      <CurrentUserProvider initialUser={acctB}>
        <Probe surface="machines" variant="needs_agent" />
      </CurrentUserProvider>,
    )

    flushAnalyticsEvents()
    const events = readSentEvents(fetchMock)
    expect(events).toHaveLength(3)
    expect(events.every((e) => e.name === "empty_state.shown")).toBe(true)
  })

  it("suppresses empty_state.shown and cta_click when analytics consent is denied", () => {
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    render(<Probe surface="bots" variant="needs_agent" />)
    trackEmptyStateCtaClick("bots", "needs_agent", "install_agent_claude")
    flushAnalyticsEvents()

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("suppresses events in embedded previews without poisoning normal session dedupe", () => {
    window.history.replaceState({}, "", "/c/me/bots?embed=1")
    const embedView = render(<Probe surface="bots" variant="needs_agent" />)
    trackEmptyStateCtaClick("bots", "needs_agent", "install_agent_codex")
    flushAnalyticsEvents()
    expect(fetchMock).not.toHaveBeenCalled()
    embedView.unmount()

    window.history.replaceState({}, "", "/c/me/bots")
    trackEmptyStateCtaClick("bots", "needs_agent", "install_agent_codex", {
      preview: true,
    })
    render(<Probe surface="bots" variant="needs_agent" active={false} />)
    render(<Probe surface="bots" variant={null} active />)
    render(<Probe surface="bots" variant="needs_agent" active />)
    trackEmptyStateCtaClick("bots", "needs_agent", "install_agent_claude")
    flushAnalyticsEvents()

    const events = readSentEvents(fetchMock)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      kind: "interaction",
      name: "empty_state.shown",
      surface: "bots",
      target: "needs_agent",
    })
    expect(events[1]).toMatchObject({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "bots",
      target: "needs_agent.install_agent_claude",
    })
  })

  it("exports all 11 core surfaces and bounded install-agent actions", () => {
    expect(EMPTY_STATE_SURFACES).toHaveLength(11)
    expect(EMPTY_STATE_INSTALL_AGENT_ACTIONS).toEqual({
      claude: "install_agent_claude",
      codex: "install_agent_codex",
      opencode: "install_agent_opencode",
      cursor: "install_agent_cursor",
    })
  })
})

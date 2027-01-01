import {
  community_pages_opening_dashboard,
} from "#paraglide/messages/community_pages_opening_dashboard"
import { focusManager } from "@tanstack/react-query"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@/test/react-dom-harness"
import { dashboardPollInterval } from "@/components/community/pages/alook-dashboard-view"
import { clearMermaidSvgCache } from "@/hooks/community/use-message-block-actions"
import * as streamdownPlugins from "@/lib/streamdown-plugins"

const mockPathname = vi.fn<() => string | null>()
vi.mock("next/navigation", () => ({ usePathname: () => mockPathname() }))

import { DashboardShellClient } from "./dashboard-shell-client"

const TOKEN = "A".repeat(43)
const VALID_MARKDOWN = JSON.stringify({
  datasets: {
    rev: { columns: [{ key: "q", label: "Q" }, { key: "mrr", label: "MRR", type: "currency" }], rows: [["Q1", 150000]] },
  },
  widgets: [
    { id: "k1", type: "metric", title: "Total MRR", dataset: "rev", value: "mrr" },
    {
      id: "n1",
      type: "text",
      title: "Public Note",
      text: "**North America** beat target — see [playbook](https://alook.ai/blog).",
    },
  ],
})

describe("DashboardShellClient", () => {
  beforeEach(() => {
    const obs = class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() }
    vi.stubGlobal("ResizeObserver", obs)
    vi.stubGlobal("IntersectionObserver", obs)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("fetches /api/public/pages/:token/dashboard in an isolated QueryClient without /api/auth/get-session", async () => {
    mockPathname.mockReturnValue(`/d/${TOKEN}`)
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ title: "Public Pulse", markdown: VALID_MARKDOWN, updatedAt: "2026-12-26T12:00:00Z", etag: "e1:abc" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
    render(<DashboardShellClient />)
    await waitFor(() => expect(screen.getByText("$150K")).toBeTruthy())
    expect(screen.getByText("North America").tagName).toBe("STRONG")
    const link = screen.getByRole("link", { name: "playbook" })
    expect(link.getAttribute("href")).toBe("https://alook.ai/blog")
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledWith(
      `/api/public/pages/${TOKEN}/dashboard`,
      expect.objectContaining({ method: "GET", cache: "no-store", credentials: "omit" }),
    )
    expect(dashboardPollInterval({ status: 404 })).toBe(false)
    expect(dashboardPollInterval({ status: 403 })).toBe(false)
    expect(dashboardPollInterval({ status: 429 })).toBe(30_000)
    expect(dashboardPollInterval(null)).toBe(10_000)
  })

  it("renders NotFoundContent on invalid token or 404 and error state on 500", async () => {
    mockPathname.mockReturnValue(`/d/${"A".repeat(42)}`)
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const invalidView = render(<DashboardShellClient />)
    await waitFor(() => expect(screen.getByText(/page not found/i)).toBeTruthy())
    expect(fetchSpy).not.toHaveBeenCalled()
    invalidView.unmount()

    mockPathname.mockReturnValue(`/d/${TOKEN}`)
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "not found" }, { status: 404 }))
    const nfView = render(<DashboardShellClient />)
    await waitFor(() => expect(screen.getByText(/page not found/i)).toBeTruthy())
    nfView.unmount()

    fetchSpy.mockResolvedValueOnce(Response.json({ error: "boom" }, { status: 500 }))
    render(<DashboardShellClient />)
    await waitFor(() => expect(screen.getByText("Couldn't open this dashboard")).toBeTruthy())
    expect(
      screen.getByText("This dashboard couldn't load right now. Check your connection and try again."),
    ).toBeTruthy()
  })

  it("gates dashboard fetch behind the loading overlay while SSR or non-en dict script is pending", async () => {
    mockPathname.mockReturnValue(`/d/${TOKEN}`)
    const ssrHtml = renderToString(<DashboardShellClient />)
    expect(ssrHtml).toContain("Opening Dashboard")

    const win = window as Window & {
      __ALOOK_LOCALE__?: string
      __ALOOK_LOCALE_DICT_READY__?: Promise<void>
    }
    let resolveDict!: () => void
    win.__ALOOK_LOCALE__ = "zh-CN"
    win.__ALOOK_LOCALE_DICT_READY__ = new Promise<void>((resolve) => {
      resolveDict = resolve
    })

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ title: "Public Pulse", markdown: VALID_MARKDOWN }),
    )
    const view = render(<DashboardShellClient />)
    try {
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(
        screen.getByText(community_pages_opening_dashboard({}, { locale: "zh-CN" })),
      ).toBeTruthy()

      await act(async () => {
        delete win.__ALOOK_LOCALE_DICT_READY__
        resolveDict()
        await Promise.resolve()
      })
      await waitFor(() => expect(screen.getByText("$150K")).toBeTruthy())
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      delete win.__ALOOK_LOCALE__
      delete win.__ALOOK_LOCALE_DICT_READY__
      view.unmount()
    }
  })

  it("renders mermaid diagrams lazily on public /d/:token and switches to calm error fallback when a live poll returns invalid syntax", async () => {
    clearMermaidSvgCache()
    mockPathname.mockReturnValue(`/d/${TOKEN}`)
    const getMermaidSpy = vi.spyOn(streamdownPlugins.mermaid, "getMermaid").mockReturnValue({
      initialize: vi.fn(),
      render: vi.fn(async (_id: string, source: string) => {
        if (source.includes("BROKEN")) throw new Error("Syntax error")
        return { svg: '<svg viewBox="0 0 180 90"><text>Public Diagram</text></svg>' }
      }),
    })
    const validMd = JSON.stringify({
      datasets: {},
      widgets: [
        {
          id: "m1",
          type: "text",
          title: "Architecture",
          text: "```mermaid\nflowchart LR\n  Edge --> Worker\n```",
        },
      ],
    })
    const invalidMd = JSON.stringify({
      datasets: {},
      widgets: [
        {
          id: "m1",
          type: "text",
          title: "Architecture",
          text: "```mermaid\nflowchart BROKEN >>>\n```",
        },
      ],
    })
    let pollCount = 0
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      pollCount += 1
      return Response.json({
        title: "Public Flow",
        markdown: pollCount === 1 ? validMd : invalidMd,
        etag: pollCount === 1 ? "e1" : "e2",
      })
    })

    const view = render(<DashboardShellClient />)
    try {
      await waitFor(() => {
        expect(view.container.querySelector('[data-streamdown="mermaid"] svg')?.textContent).toBe("Public Diagram")
      })
      expect(view.getByRole("button", { name: "Copy diagram text" })).toBeInTheDocument()
      expect(view.getByRole("button", { name: "View fullscreen" })).toBeInTheDocument()

      // Simulate a live refetch returning invalid Mermaid syntax
      await act(async () => {
        focusManager.setFocused(false)
        focusManager.setFocused(true)
      })
      await waitFor(() => {
        expect(view.getByRole("alert").textContent).toContain("Couldn't draw this diagram.")
      })
      expect(view.container.querySelector('[data-streamdown="mermaid"] [role="img"] svg')).toBeNull()
    } finally {
      getMermaidSpy.mockRestore()
      clearMermaidSvgCache()
      view.unmount()
    }
  })
})

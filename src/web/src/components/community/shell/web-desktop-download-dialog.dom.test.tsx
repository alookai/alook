import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import {
  dismissWebDesktopDownloadPrompt,
  isWebDesktopDownloadPromptDismissed,
} from "@/lib/community/web-desktop-download-prompt"
import { tid } from "@/lib/community/testids"
import type { DownloadEnvironment, DownloadInstaller } from "@/lib/download-platforms"
import * as analytics from "@/lib/analytics"

const mocks = vi.hoisted(() => ({
  tauri: false,
  clientPlatform: "desktop" as "desktop" | "ios" | "android",
  hydrated: true,
  preview: false,
  environment: { platform: "macos", architecture: "arm64" } as DownloadEnvironment,
  installers: [
    {
      id: "mac-arm",
      version: "0.1.95",
      url: "https://downloads.alook.ai/Alook_0.1.95_aarch64.dmg",
      bytes: 18_000_000,
    },
  ] as DownloadInstaller[],
  machines: {
    machines: [] as Array<{ id: string; hostname: string; status: string; lastSeenAt?: string | null }>,
    isPending: false,
    isError: false,
    isFetching: false,
    data: { complete: true, source: "network" } as
      | { complete?: boolean; source?: string }
      | undefined,
  },
  bots: {
    bots: [] as Array<{ id: string }>,
    isPending: false,
    isError: false,
    isFetching: false,
    data: { complete: true, source: "network" } as
      | { complete?: boolean; source?: string }
      | undefined,
  },
  useServersSpy: vi.fn(),
  servers: {
    servers: [] as Array<{ id: string }>,
    isPending: false,
    isError: false,
    data: [] as string[] | undefined,
  },
  dms: {
    dms: [] as Array<{ id: string }>,
    isPending: false,
    isError: false,
    data: { ids: [] as string[] } as { ids: string[] } | undefined,
  },
  lastBotsEnabled: undefined as boolean | undefined,
  lastCatalogEnabled: undefined as boolean | undefined,
  pairSheetProps: null as Record<string, unknown> | null,
}))

vi.mock("./shell-overlays-bundle", async () => {
  const mod = await import("./web-desktop-download-dialog")
  return {
    WebDesktopDownloadDialog: mod.WebDesktopDownloadDialog,
    WebMobileWelcomeDialog: mod.WebMobileWelcomeDialog,
  }
})

vi.mock("../machines/pair-machine-sheet", () => ({
  PairMachineSheet: function MockPairMachineSheet(props: Record<string, unknown>) {
    mocks.pairSheetProps = props
    return props.open
      ? React.createElement("div", { "data-testid": "mock-pair-machine-sheet" }, "PairMachineSheet")
      : null
  },
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared/mode")>(),
  isTauri: () => mocks.tauri,
  getClientPlatform: () => mocks.clientPlatform,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydrated,
}))

vi.mock("./community-preview-navigation", () => ({
  useCommunityPreviewNavigation: () => mocks.preview,
}))

vi.mock("@/hooks/use-download-environment", () => ({
  useDownloadEnvironment: () => mocks.environment,
}))

vi.mock("@/hooks/use-download-catalog", () => ({
  useDownloadCatalog: (enabled = true) => {
    mocks.lastCatalogEnabled = enabled
    return { catalog: { installers: mocks.installers } }
  },
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => mocks.machines,
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: (options?: { enabled?: boolean }) => {
    mocks.lastBotsEnabled = options?.enabled
    return mocks.bots
  },
}))

vi.mock("@/hooks/community/use-servers", () => ({
  useServers: () => {
    mocks.useServersSpy()
    return mocks.servers
  },
}))

vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => mocks.dms,
}))

import { WEB_DESKTOP_PROMPT_DWELL_MS } from "@/hooks/community/use-web-desktop-download-prompt"
import {
  WebDesktopDownloadDialog,
  WebMobileWelcomeDialog,
} from "./web-desktop-download-dialog"
import { WebDesktopDownloadPrompt } from "./web-desktop-download-prompt-gate"

function resetActivityMocks() {
  mocks.machines = { machines: [], isPending: false, isError: false, isFetching: false, data: { complete: true, source: "network" } }
  mocks.bots = { bots: [], isPending: false, isError: false, isFetching: false, data: { complete: true, source: "network" } }
  mocks.servers = { servers: [], isPending: false, isError: false, data: [] }
  mocks.dms = { dms: [], isPending: false, isError: false, data: { ids: [] } }
}

async function flushDwell(ms = WEB_DESKTOP_PROMPT_DWELL_MS) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
    await Promise.resolve()
    await Promise.resolve()
  })
}

function renderPrompt(props?: Partial<React.ComponentProps<typeof WebDesktopDownloadPrompt>>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, props?.accountId ?? "acct-1")
  const tree = (nextProps?: Partial<React.ComponentProps<typeof WebDesktopDownloadPrompt>>) => (
    <CommunityTestProvider client={client} registry={registry}>
      <WebDesktopDownloadPrompt accountId="acct-1" breakpoint="desktop" {...(nextProps ?? props)} />
    </CommunityTestProvider>
  )
  const view = render(tree())
  return { view, rerender: (nextProps?: Partial<React.ComponentProps<typeof WebDesktopDownloadPrompt>>) => view.rerender(tree(nextProps)), client, registry }
}

describe("WebDesktopDownloadPrompt", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearAccountLocalStorage()
    localStorage.clear()
    vi.clearAllMocks()
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
    mocks.tauri = false
    mocks.clientPlatform = "desktop"
    mocks.hydrated = true
    mocks.preview = false
    mocks.environment = { platform: "macos", architecture: "arm64" }
    mocks.installers = [
      {
        id: "mac-arm",
        version: "0.1.95",
        url: "https://downloads.alook.ai/Alook_0.1.95_aarch64.dmg",
        bytes: 18_000_000,
      },
    ]
    resetActivityMocks()
    mocks.lastBotsEnabled = undefined
    mocks.lastCatalogEnabled = undefined
    mocks.pairSheetProps = null
  })

  afterEach(() => {
    vi.useRealTimers()
    clearAccountLocalStorage()
    localStorage.clear()
  })

  it("never opens inside Tauri Desktop or preview mode", () => {
    mocks.tauri = true
    const desktopRun = renderPrompt()
    act(() => { vi.advanceTimersByTime(WEB_DESKTOP_PROMPT_DWELL_MS) })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    desktopRun.view.unmount()

    mocks.tauri = false
    mocks.preview = true
    renderPrompt()
    act(() => { vi.advanceTimersByTime(WEB_DESKTOP_PROMPT_DWELL_MS) })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
  })

  it("stays closed while machines or bots are pending, errored, incomplete, or restoring from IDB", () => {
    mocks.machines.isPending = true
    const { rerender } = renderPrompt()
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()

    for (const mutate of [
      () => {
        mocks.machines.isPending = false
        mocks.machines.data = { complete: true, source: "restored_idb" }
        mocks.machines.isFetching = true
      },
      () => {
        mocks.machines.isFetching = false
        mocks.machines.data = { complete: false, source: "network" }
      },
      () => {
        mocks.machines.data = { complete: true, source: "network" }
        mocks.bots.data = { complete: true, source: "restored_idb" }
        mocks.bots.isFetching = true
      },
    ]) {
      mutate()
      rerender()
      expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    }
  })

  it("stays suppressed when machines > 0, bots > 0, another shell overlay is open, or another DOM dialog exists", () => {
    mocks.machines.machines = [{ id: "m1", hostname: "MacBook", status: "online" }]
    const first = renderPrompt({ accountId: "acct-has-machine" })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    expect(mocks.lastBotsEnabled).toBe(false)
    expect(isWebDesktopDownloadPromptDismissed("acct-has-machine")).toBe(true)
    first.view.unmount()

    mocks.machines.machines = []
    mocks.bots.bots = [{ id: "b1" }]
    const second = renderPrompt({ accountId: "acct-has-bot" })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    expect(isWebDesktopDownloadPromptDismissed("acct-has-bot")).toBe(true)
    second.view.unmount()

    mocks.bots.bots = []
    const third = renderPrompt({ accountId: "acct-overlay", hasActiveShellOverlay: true })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    third.view.unmount()

    const otherDialog = document.createElement("div")
    otherDialog.setAttribute("data-slot", "dialog-content")
    otherDialog.setAttribute("data-alook", "settings-dialog")
    document.body.appendChild(otherDialog)
    try {
      renderPrompt({ accountId: "acct-other-dialog" })
      expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    } finally {
      otherDialog.remove()
    }
  })

  it("waits 10s of visible page dwell (pausing when hidden), shows empathetic onboarding copy + muted terminal path, and persists dismissal per account", async () => {
    const first = renderPrompt({ accountId: "acct-1", breakpoint: "desktop" })

    // Stays closed before 10s dwell
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    act(() => { vi.advanceTimersByTime(WEB_DESKTOP_PROMPT_DWELL_MS - 4_000) })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()

    // Switching tab to hidden pauses dwell counting
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
    act(() => { document.dispatchEvent(new Event("visibilitychange")) })
    act(() => { vi.advanceTimersByTime(30_000) })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()

    // Returning to visible resumes the remaining 4s
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
    act(() => { document.dispatchEvent(new Event("visibilitychange")) })
    act(() => { vi.advanceTimersByTime(3_999) })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    await flushDwell(1)

    const dialog = screen.getByTestId(tid.webDesktopDownloadDialog)
    expect(dialog).toBeVisible()
    expect(screen.getByText("Want a smoother start?")).toBeVisible()
    expect(
      screen.getByText(
        "Download the desktop app for guided step-by-step setup on your machine.",
      ),
    ).toBeVisible()
    const primary = screen.getByTestId(tid.webDesktopDownloadPrimary)
    expect(primary).toHaveTextContent("Download for macOS")
    expect(primary).toHaveAttribute("href", "https://downloads.alook.ai/Alook_0.1.95_aarch64.dmg")
    expect(screen.getByTestId(tid.webDesktopDownloadUseTerminal)).toHaveTextContent(
      "Connect using a terminal command",
    )
    expect(screen.getByTestId(tid.webDesktopDownloadAllPlatforms)).toHaveAttribute("href", "/download")
    expect(mocks.lastCatalogEnabled).toBe(true)

    fireEvent.click(screen.getByTestId(tid.webDesktopDownloadContinue))
    expect(isWebDesktopDownloadPromptDismissed("acct-1")).toBe(true)
    expect(isWebDesktopDownloadPromptDismissed("acct-2")).toBe(false)
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    first.view.unmount()

    // Different account on same browser sees the modal after 10s and can switch to terminal pairing
    renderPrompt({ accountId: "acct-2", breakpoint: "desktop" })
    await flushDwell()
    expect(screen.getByTestId(tid.webDesktopDownloadDialog)).toBeVisible()
    fireEvent.click(screen.getByTestId(tid.webDesktopDownloadUseTerminal))
    expect(isWebDesktopDownloadPromptDismissed("acct-2")).toBe(true)
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    vi.useRealTimers()
    expect(await screen.findByTestId("mock-pair-machine-sheet")).toBeVisible()
    expect(mocks.pairSheetProps).toMatchObject({ open: true, mode: { kind: "pair" } })
  })

  it("renders Welcome modal on Web Mobile after 10s dwell, guides to Desktop download when choosing bots, and only opens PairMachineSheet via the muted terminal option", async () => {
    mocks.environment = { platform: "ios", architecture: "unknown" }
    renderPrompt({ accountId: "acct-mobile-1", breakpoint: "mobile" })

    expect(screen.queryByTestId(tid.webMobileWelcomeDialog)).toBeNull()
    await flushDwell()

    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    expect(screen.getByTestId(tid.webMobileWelcomeDialog)).toBeVisible()
    expect(screen.getByText("Welcome to Alook")).toBeVisible()
    expect(screen.getByTestId(tid.webMobileWelcomeBots)).toHaveTextContent("I want to have bots")
    expect(screen.getByTestId(tid.webMobileWelcomeChat)).toHaveTextContent("I just want to chat")
    expect(mocks.lastCatalogEnabled).toBe(false)

    // Choosing "I want to have bots" transitions to the Desktop download guide instead of opening terminal pairing directly
    fireEvent.click(screen.getByTestId(tid.webMobileWelcomeBots))
    expect(isWebDesktopDownloadPromptDismissed("acct-mobile-1")).toBe(false)
    expect(screen.queryByTestId(tid.webMobileWelcomeDialog)).toBeNull()
    expect(screen.getByTestId(tid.webDesktopDownloadDialog)).toBeVisible()
    expect(screen.getByTestId(tid.webDesktopDownloadPrimary)).toHaveTextContent("Download Desktop App")
    expect(screen.queryByTestId("mock-pair-machine-sheet")).toBeNull()

    // Clicking the muted terminal option opens PairMachineSheet
    fireEvent.click(screen.getByTestId(tid.webDesktopDownloadUseTerminal))
    expect(isWebDesktopDownloadPromptDismissed("acct-mobile-1")).toBe(true)
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    vi.useRealTimers()
    expect(await screen.findByTestId("mock-pair-machine-sheet")).toBeVisible()
    expect(mocks.pairSheetProps).toMatchObject({ open: true, mode: { kind: "pair" } })
  })

  it("dismisses Web Mobile welcome cleanly without mounting PairMachineSheet when choosing chat", async () => {
    renderPrompt({ accountId: "acct-mobile-2", breakpoint: "mobile" })
    await flushDwell()

    expect(screen.getByTestId(tid.webMobileWelcomeDialog)).toBeVisible()
    fireEvent.click(screen.getByTestId(tid.webMobileWelcomeChat))
    expect(isWebDesktopDownloadPromptDismissed("acct-mobile-2")).toBe(true)
    expect(screen.queryByTestId(tid.webMobileWelcomeDialog)).toBeNull()
    expect(screen.queryByTestId("mock-pair-machine-sheet")).toBeNull()
    expect(mocks.pairSheetProps).toBeNull()
  })

  it("wires controlled WebDesktopDownloadDialog and WebMobileWelcomeDialog callbacks directly", () => {
    const onDismiss = vi.fn()
    const desktopView = render(
      <WebDesktopDownloadDialog
        open
        onDismiss={onDismiss}
        environment={{ platform: "linux", architecture: "x64" }}
        installers={[]}
      />,
    )
    expect(screen.getByTestId(tid.webDesktopDownloadPrimary)).toHaveTextContent("Download for Linux")
    fireEvent.click(screen.getByTestId(tid.webDesktopDownloadAllPlatforms))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    desktopView.unmount()

    const onWantBots = vi.fn()
    const onJustChat = vi.fn()
    render(<WebMobileWelcomeDialog open onWantBots={onWantBots} onJustChat={onJustChat} />)
    fireEvent.click(screen.getByTestId(tid.webMobileWelcomeBots))
    fireEvent.click(screen.getByTestId(tid.webMobileWelcomeChat))
    expect(onWantBots).toHaveBeenCalledTimes(1)
    expect(onJustChat).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["machines", () => { mocks.machines.machines = [{ id: "m1", hostname: "MacBook", status: "online" }] }],
    ["servers", () => { mocks.servers = { servers: [{ id: "srv-1" }], isPending: false, isError: false, data: ["srv-1"] } }],
    ["dms", () => { mocks.dms = { dms: [{ id: "dm-1" }], isPending: false, isError: false, data: { ids: ["dm-1"] } } }],
  ])("suppresses and latches web prompt when %s already exist so later deletion never opens it", (label, seed) => {
    seed()
    const accountId = `acct-${label}`
    const { rerender } = renderPrompt({ accountId, breakpoint: "desktop" })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    expect(isWebDesktopDownloadPromptDismissed(accountId)).toBe(true)

    resetActivityMocks()
    rerender({ accountId, breakpoint: "desktop" })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
  })

  it("short-circuits dismissed returning web users before subscribing to useServers", () => {
    dismissWebDesktopDownloadPrompt("acct-returning-web")
    const { rerender } = renderPrompt({ accountId: "acct-returning-web", breakpoint: "desktop" })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    expect(mocks.useServersSpy).not.toHaveBeenCalled()

    mocks.servers = { servers: [{ id: "srv-unread" }], isPending: false, isError: false, data: ["srv-unread"] }
    rerender({ accountId: "acct-returning-web", breakpoint: "desktop" })
    expect(mocks.useServersSpy).not.toHaveBeenCalled()
  })

  it("prefetches the desktop download catalog on Web PC before open once machines and servers settle empty", () => {
    mocks.bots.isPending = true
    renderPrompt({ accountId: "acct-prefetch", breakpoint: "desktop" })
    expect(screen.queryByTestId(tid.webDesktopDownloadDialog)).toBeNull()
    expect(mocks.lastCatalogEnabled).toBe(true)
  })

  it("tracks web prompt shown once, primary download without dismiss double-count, switched_to_pair, and dismissed", async () => {
    const downloadSpy = vi.spyOn(analytics, "trackDesktopDownloadClicked").mockImplementation(() => {})
    const promptSpy = vi.spyOn(analytics, "trackWebDesktopPromptAction").mockImplementation(() => {})
    try {
      const desktopRun = renderPrompt({ accountId: "acct-analytics-1", breakpoint: "desktop" })
      await flushDwell()
      desktopRun.rerender()
      expect(promptSpy).toHaveBeenCalledTimes(1)
      expect(promptSpy).toHaveBeenCalledWith(
        { action: "shown", variant: "desktop_download", platform: "macos" },
        expect.any(Function),
      )

      const primary = screen.getByTestId(tid.webDesktopDownloadPrimary)
      expect(primary.querySelector('[data-platform-icon="macos"]')).not.toBeNull()
      expect(screen.getByTestId("web-desktop-download-size")).toHaveTextContent("18 MB")
      primary.addEventListener("click", (event) => event.preventDefault())
      fireEvent.click(primary)
      expect(downloadSpy).toHaveBeenCalledExactlyOnceWith(
        { surface: "web_prompt", platform: "macos", delivery: "direct_installer" },
        expect.any(Function),
      )
      expect(promptSpy.mock.calls.map(([arg]) => arg.action)).toEqual(["shown", "download_clicked"])
      desktopRun.view.unmount()

      downloadSpy.mockClear()
      promptSpy.mockClear()
      const dismissRun = renderPrompt({ accountId: "acct-analytics-2", breakpoint: "desktop" })
      await flushDwell()
      fireEvent.click(screen.getByTestId(tid.webDesktopDownloadContinue))
      expect(downloadSpy).not.toHaveBeenCalled()
      expect(promptSpy.mock.calls.map(([arg]) => arg.action)).toEqual(["shown", "dismissed"])
      dismissRun.view.unmount()

      promptSpy.mockClear()
      const mobileRun = renderPrompt({ accountId: "acct-analytics-3", breakpoint: "mobile" })
      await flushDwell()
      fireEvent.click(screen.getByTestId(tid.webMobileWelcomeBots))
      fireEvent.click(screen.getByTestId(tid.webDesktopDownloadUseTerminal))
      expect(promptSpy.mock.calls.map(([arg]) => [arg.action, arg.variant])).toEqual([
        ["shown", "mobile_welcome"],
        ["shown", "desktop_download"],
        ["switched_to_pair", "desktop_download"],
      ])
      mobileRun.view.unmount()
    } finally {
      downloadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("renders matching platform icons and fallback installer sizes when catalog installers are empty", () => {
    const cases: Array<[DownloadEnvironment, string | null]> = [
      [{ platform: "windows", architecture: "x64" }, "~5 MB"],
      [{ platform: "macos", architecture: "unknown" }, "~10 MB"],
      [{ platform: "linux", architecture: "x64" }, null],
      [{ platform: "unknown", architecture: "unknown" }, null],
    ]
    const view = render(
      <WebDesktopDownloadDialog open onDismiss={() => {}} environment={cases[0]![0]} installers={[]} />,
    )
    for (const [environment, expectedSize] of cases) {
      view.rerender(
        <WebDesktopDownloadDialog open onDismiss={() => {}} environment={environment} installers={[]} />,
      )
      const primary = screen.getByTestId(tid.webDesktopDownloadPrimary)
      expect(primary.querySelector(`[data-platform-icon="${environment.platform}"]`)).not.toBeNull()
      if (expectedSize) {
        expect(screen.getByTestId("web-desktop-download-size")).toHaveTextContent(expectedSize)
      } else if (environment.platform === "linux") {
        expect(screen.queryByTestId("web-desktop-download-size")).toBeNull()
      }
    }

    view.rerender(
      <WebDesktopDownloadDialog
        open
        onDismiss={() => {}}
        onUseTerminal={() => {}}
        environment={{ platform: "macos", architecture: "arm64" }}
        installers={[{
          id: "mac-arm",
          version: "0.1.95",
          bytes: 18 * 1024 * 1024,
          url: "https://downloads.alook.ai/Alook_0.1.95_aarch64.dmg",
        }]}
      />,
    )
    const pillText = screen.getByText(/macOS · Apple Silicon · v0\.1\.95/)
    expect(pillText).toHaveClass("truncate", "leading-snug")
    expect(pillText.parentElement).toHaveClass("tabular-nums")
    expect(pillText.parentElement).not.toHaveClass("font-mono")
    const dialog = screen.getByTestId(tid.webDesktopDownloadDialog)
    expect(dialog.querySelectorAll(":scope > .min-w-0").length).toBeGreaterThanOrEqual(2)
    const terminalBtn = screen.getByTestId(tid.webDesktopDownloadUseTerminal)
    expect(terminalBtn).toHaveTextContent("Connect using a terminal command")
    expect(terminalBtn.querySelector("svg")).not.toBeNull()
    view.unmount()
  })
})

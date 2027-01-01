import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, setupUser, waitFor, within } from "@/test/react-dom-harness"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityRuntime } from "@/stores/community/runtime"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
  isDesktop: vi.fn(() => true),
  isMobile: vi.fn(() => false),
  clientPlatform: vi.fn(() => "desktop" as "mobile" | "desktop" | "unknown"),
  hydratedClient: vi.fn(() => true),
  isMobileViewport: vi.fn(() => false),
  downloadPlatform: vi.fn(() => "unknown" as "macos" | "windows" | "linux" | "ios" | "android" | "unknown"),
  isLocalServiceEnvironment: vi.fn(() => false),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@alook/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared")>(),
  isDesktop: mocks.isDesktop,
  isMobile: mocks.isMobile,
  isTauri: mocks.isTauri,
  tauriInvoke: mocks.invoke,
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared/mode")>(),
  getClientPlatform: mocks.clientPlatform,
  isDesktop: mocks.isDesktop,
  isMobile: mocks.isMobile,
  isTauri: mocks.isTauri,
  tauriInvoke: mocks.invoke,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydratedClient(),
}))

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mocks.isMobileViewport(),
  useBreakpoint: () => (mocks.isMobileViewport() ? "mobile" : "desktop"),
}))

vi.mock("@/hooks/use-download-environment", () => ({
  useDownloadEnvironment: () => ({ platform: mocks.downloadPlatform(), architecture: "unknown" }),
}))

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: mocks.apiFetch,
}))

vi.mock("@/lib/utils", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/utils")>(),
  isLocalServiceEnvironment: mocks.isLocalServiceEnvironment,
  WS_DO_PORT_DEFAULT: 8788,
}))

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("button", props, children),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/c/me/machines",
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock("@/components/community/shell/community-sheet", () => ({
  CommunitySheet: ({ open, onOpenChange, children, footer }: {
    open?: boolean
    onOpenChange?: (open: boolean) => void
    children?: React.ReactNode
    footer?: React.ReactNode | ((requestClose: () => void) => React.ReactNode)
  }) => {
    if (open === false) return null
    return React.createElement(
      "div",
      {},
      children,
      typeof footer === "function" ? footer(() => onOpenChange?.(false)) : footer,
    )
  },
}))

import { ApiError } from "@/lib/errors"
import {
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
} from "@/lib/owner-auth/egress-stub"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useDesktopMachinePair } from "@/hooks/community/use-desktop-machine-pair"
import {
  buildPairCommand,
  DESKTOP_CONNECT_TIMEOUT_MS,
  PairMachineSheet,
  PairMachineSteps,
} from "./pair-machine-sheet"
import { MachineList } from "./machine-list"
import { resetDesktopSshSupportForTest } from "@/lib/community/desktop-ssh-remote"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { tid } from "@/lib/community/testids"

const renderSheet = (overrides: Partial<React.ComponentProps<typeof PairMachineSheet>> = {}) =>
  render(
    React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_desktop_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
      ...overrides,
    }),
  )

describe("PairMachineSheet desktop daemon integration", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetDesktopSshSupportForTest()
    vi.stubGlobal("location", { origin: "https://alook.ai" })
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)", media: query,
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.isMobile.mockReturnValue(false)
    mocks.clientPlatform.mockReturnValue("desktop")
    mocks.hydratedClient.mockReturnValue(true)
    mocks.isMobileViewport.mockReturnValue(false)
    mocks.downloadPlatform.mockReturnValue("unknown")
    mocks.isLocalServiceEnvironment.mockReturnValue(false)
    mocks.toastSuccess.mockClear()
    resetOwnerStubForTest()
    mocks.apiFetch.mockReset().mockResolvedValue({ tokenId: "cmt_generated", expiresAt: "soon" })
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "daemon_runtime_capability") {
        return Promise.resolve({ available: true, reason: null, nodeVersion: "v22.12.0" })
      }
      return Promise.resolve({ success: true, message: "Daemon paired and started" })
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetDesktopSshSupportForTest()
  })

  it.each(["pair", "reconnect"] as const)("keeps automatic %s unconsumed until confirmation and rejects its late cross-account result", async kind => {
    let registry!: CommunityDbRegistry
    let finish!: (value: { tokenId: string; expiresAt: string }) => void
    mocks.apiFetch.mockReturnValue(new Promise(resolve => { finish = resolve }))
    function PendingAccount({ children }: React.PropsWithChildren) {
      const current = getCommunityDbRegistry(useQueryClient())!
      const [ready, setReady] = React.useState(false)
      React.useLayoutEffect(() => { registry = current; current.bindAuthentication(() => undefined, async () => {}); setReady(true) }, [current])
      return ready ? children : null
    }
    const setToken = vi.fn()
    render(React.createElement(PendingAccount, null, React.createElement(PairMachineSheet, {
      open: true, onOpenChange: vi.fn(), pendingTokenId: null, setPendingTokenId: setToken, connectedHostname: null,
      mode: kind === "pair" ? { kind } : { kind, machineId: "machine-1", hostname: "Host" },
    })))
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(setToken).not.toHaveBeenCalled()
    await act(async () => { registry.bindAuthentication(() => "viewer", async () => {}); registry.confirmAuthentication() })
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce())
    expect(mocks.apiFetch.mock.calls[0][0]).toBe(kind === "pair" ? "/api/community/machines/pair" : "/api/community/machines/machine-1/reconnect")
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("daemon_runtime_capability"))
    await act(async () => { registry.bindAuthentication(() => "B", async () => {}); finish({ tokenId: "retired", expiresAt: "soon" }) })
    expect(setToken.mock.calls.filter(([token]) => token !== null)).toEqual([])
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it("opens command help by keyboard and tap without changing the command or copying it", async () => {
    const user = setupUser()
    const onCopy = vi.fn()
    const command = "npx --yes @alook/daemon@latest daemon start --machine-key cmt_example"
    const view = render(React.createElement(PairMachineSteps, {
      command, generating: false, onCopy, connectedHostname: null, concise: true,
    }))
    const help = view.getByTestId(tid.machinePairHelp)
    expect(help).toHaveAccessibleName("Why do I need to run this command?")
    expect(view.queryByTestId(tid.machinePairHelpContent)).not.toBeInTheDocument()
    await user.tab()
    expect(help).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(await view.findByTestId(tid.machinePairHelpContent)).toHaveTextContent("send and receive Alook messages")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(view.queryByTestId(tid.machinePairHelpContent)).not.toBeInTheDocument())
    await user.click(help)
    expect(await view.findByTestId(tid.machinePairHelpContent)).toHaveTextContent("send and receive Alook messages.")
    expect(view.getByTestId(tid.machinePairCommand)).toHaveTextContent(command)
    expect(onCopy).not.toHaveBeenCalled()
    // First click outside dismisses the open help popover without clicking through to Copy.
    fireEvent.click(view.getByTestId(tid.machinePairCopy))
    await waitFor(() => expect(view.queryByTestId(tid.machinePairHelpContent)).not.toBeInTheDocument())
    expect(onCopy).not.toHaveBeenCalled()
    fireEvent.click(view.getByTestId(tid.machinePairCopy))
    expect(onCopy).toHaveBeenCalledOnce()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it("hands a server quota rejection back to the machine limit flow", async () => {
    const onLimitReached = vi.fn()
    mocks.apiFetch.mockRejectedValue(new Error("MACHINE_LIMIT_REACHED"))
    renderSheet({ pendingTokenId: null, onLimitReached })
    await waitFor(() => expect(onLimitReached).toHaveBeenCalledOnce())
  })

  it("probes and pairs once through Tauri while retaining the command fallback", async () => {
    const renderer = renderSheet()

    const connect = await renderer.findByTestId(tid.machinePairDesktopConnect)
    fireEvent.click(connect)

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("daemon_pair", {
      machineKey: "cmt_desktop_token",
      machineId: null,
    }))
    expect(mocks.invoke).toHaveBeenCalledWith("daemon_runtime_capability")
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "daemon_pair")).toHaveLength(1)
    expect(mocks.toastSuccess).toHaveBeenCalledWith("This computer is connecting")
    expect(renderer.getByTestId(tid.machinePairDesktopConnect)).toBeDisabled()
    const command = (await renderer.findByTestId(tid.machinePairCommand)).textContent ?? ""
    expect(command).toContain("npx --yes @alook/daemon@latest daemon start")
    expect(command).toContain("--machine-key cmt_desktop_token")
    expect(command).not.toContain("npm exec --yes --package=@alook/daemon@latest -- alook-daemon")
    expect(command).not.toContain("--server-url")
    expect(command).not.toContain("--ws-url")
  })

  it("uses the short exact-machine reconnect command in terminal and native paths", async () => {
    const renderer = renderSheet({
      pendingTokenId: "cmt_reconnect_token",
      mode: { kind: "reconnect", machineId: "cm_abcdefgh", hostname: "host" },
    })

    const command = (await renderer.findByTestId(tid.machinePairCommand)).textContent ?? ""
    expect(command).toContain("npx --yes @alook/daemon@latest daemon reconnect")
    expect(command).toContain("--id cm_abcdefgh --machine-key cmt_reconnect_token")
    expect(command).not.toContain("--server-url")
    expect(command).not.toContain("--ws-url")

    fireEvent.click(await renderer.findByTestId(tid.machinePairDesktopConnect))
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("daemon_pair", {
      machineKey: "cmt_reconnect_token",
      machineId: "cm_abcdefgh",
    }))
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Reconnecting machine…")
    expect(mocks.toastSuccess).not.toHaveBeenCalledWith("Machine reconnected")
  })

  it("R9 P0-3: emits --owner-pubkey only when server inventory rootPubKey matches local desktop root key", async () => {
    const trustedPub = "A".repeat(43)
    const trustedId = "A".repeat(22)
    rememberActiveOwnerUserId("viewer")
    setAccountProtectionEnabled("viewer", true)
    mocks.apiFetch.mockImplementation(async (url: string) => {
      if (url === "/api/community/owner-security/inventory") {
        return { inventory: { rootKeyId: "K".repeat(22), rootPubKey: "E".repeat(43) }, revocationList: null }
      }
      return { tokenId: "cmt_desktop_token", expiresAt: "soon" }
    })
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "v22.12.0" }
      }
      if (command === "owner_auth_get_state") {
        return {
          ownerUserId: "viewer", rootKeyId: trustedId, rootPubKey: trustedPub,
          isPrimary: true, revocationRev: 1, trustedDevices: [], revocationList: null,
        }
      }
      return { success: true, message: "ok" }
    })
    const renderer = renderSheet()
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("owner_auth_get_state"))
    const command = (await renderer.findByTestId(tid.machinePairCommand)).textContent ?? ""
    expect(command).toContain("--machine-key cmt_desktop_token")
    expect(command).not.toContain("--owner-pubkey")
    renderer.unmount()
    resetOwnerStubForTest()
  })

  it("re-enables retry with a timeout hint when the daemon starts without confirming over WebSocket", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const renderer = renderSheet({ pendingTokenId: "cmt_timeout_token" })

      const connect = await renderer.findByTestId(tid.machinePairDesktopConnect)
      fireEvent.click(connect)
      await waitFor(() => expect(renderer.getByTestId(tid.machinePairDesktopConnect)).toBeDisabled())

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DESKTOP_CONNECT_TIMEOUT_MS)
      })

      const retryButton = renderer.getByTestId(tid.machinePairDesktopConnect)
      expect(retryButton).toBeEnabled()
      expect(retryButton).toHaveTextContent("Retry connection")
      expect(renderer.getByTestId(tid.machinePairRuntimeHint).textContent)
        .toContain("hasn't connected yet")

      fireEvent.click(retryButton)
      await waitFor(() => expect(
        mocks.invoke.mock.calls.filter(([command]) => command === "daemon_pair"),
      ).toHaveLength(2))
    } finally {
      vi.useRealTimers()
    }
  })

  it("surfaces a daemon launch error without removing command and copy fallback", async () => {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "daemon_runtime_capability") {
        return Promise.resolve({ available: true, reason: null, nodeVersion: "v22.12.0" })
      }
      return Promise.resolve({ success: false, message: "The daemon couldn't start" })
    })
    const renderer = renderSheet()

    fireEvent.click(await renderer.findByTestId(tid.machinePairDesktopConnect))

    await waitFor(() =>
      expect(renderer.getByTestId(tid.machinePairRuntimeHint).textContent)
        .toContain("The daemon couldn't start"),
    )
    expect(renderer.getByTestId(tid.machinePairRuntimeHint).textContent)
      .toContain("terminal command remains available")
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(renderer.getByTestId(tid.machinePairCopy)).toBeInTheDocument()
  })

  it("surfaces a native string rejection without removing the fallback", async () => {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "daemon_runtime_capability") {
        return Promise.resolve({ available: true, reason: null, nodeVersion: "v16.0.0" })
      }
      return Promise.reject("Node.js 20.9 or newer is required by @alook/daemon")
    })
    const renderer = renderSheet()

    fireEvent.click(await renderer.findByTestId(tid.machinePairDesktopConnect))

    await waitFor(() =>
      expect(renderer.getByTestId(tid.machinePairRuntimeHint).textContent)
        .toContain("Node.js 20.9 or newer is required by @alook/daemon"),
    )
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(renderer.getByTestId(tid.machinePairCopy)).toBeInTheDocument()
  })

  it("keeps the command fallback and explains an unavailable Desktop runtime", async () => {
    mocks.invoke.mockResolvedValue({
      available: false,
      reason: "npm 8.5.1 is too old. npm 10.0.0 or newer is required (Node.js v22.12.0 detected); upgrade Node.js/npm or remove the older system npm from your default shell PATH and try again.",
      nodeVersion: "v22.12.0",
    })
    const renderer = renderSheet()

    await waitFor(() => expect(renderer.queryAllByTestId(tid.machinePairDesktopConnect)).toHaveLength(0))
    const hint = renderer.getByTestId(tid.machinePairRuntimeHint).textContent ?? ""
    expect(hint).toContain("npm 8.5.1 is too old")
    expect(hint).toContain("npm 10.0.0 or newer is required")
    expect(renderer.getByText(/Needs Node\.js 22\.12\+ installed/)).toBeInTheDocument()
    expect(await renderer.findByTestId(tid.machinePairCommand)).toBeInTheDocument()
    expect(renderer.getByTestId(tid.machinePairCopy)).toBeInTheDocument()
  })

  it("defaults to With AI agent in a normal browser, copies prompt, and exposes Manual setup with terminal help", async () => {
    mocks.isTauri.mockReturnValue(false)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const renderer = renderSheet({ pendingTokenId: "cmt_browser_token" })

    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(renderer.queryAllByTestId(tid.machinePairDesktopConnect)).toHaveLength(0)

    const promptBox = await renderer.findByRole("textbox", { name: "Prompt for your AI agent" })
    expect(promptBox.textContent).toContain("cmt_browser_token")
    expect(promptBox.textContent).toContain("https://alook.ai/agent.md")

    fireEvent.click(renderer.getByRole("button", { name: "Copy prompt" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const copiedPrompt = writeText.mock.calls[0]?.[0] as string
    expect(copiedPrompt).toContain("npx --yes @alook/daemon@latest daemon start --machine-key cmt_browser_token")
    expect(copiedPrompt).toContain("Alook agent guide: https://alook.ai/agent.md")
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Prompt copied")

    writeText.mockRejectedValueOnce(new Error("clipboard denied"))
    fireEvent.click(renderer.getByRole("button", { name: "Copy prompt" }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Copy failed"))

    fireEvent.click(renderer.getByRole("tab", { name: "Manual setup" }))
    expect(await renderer.findByTestId(tid.machinePairCommand)).toBeInTheDocument()
    expect(renderer.getByTestId(tid.machinePairCopy)).toBeInTheDocument()

    const terminalHelpToggle = renderer.getByRole("button", { name: "How do I open Terminal?" })
    expect(terminalHelpToggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(terminalHelpToggle)
    expect(terminalHelpToggle).toHaveAttribute("aria-expanded", "true")
    expect(renderer.getByText(/⌘ \+ Space/)).toBeInTheDocument()
    expect(renderer.getByText(/PowerShell/)).toBeInTheDocument()
  })

  it("keeps the command copy surface in the reusable browser steps", () => {
    const renderer = render(React.createElement(PairMachineSteps, {
      command: "npx --yes @alook/daemon@latest daemon start",
      generating: false,
      onCopy: vi.fn(),
      connectedHostname: null,
    }))

    expect(renderer.getByTestId(tid.machinePairCommand).textContent)
      .toContain("@alook/daemon")
    expect(renderer.queryAllByTestId(tid.machinePairDesktopConnect)).toHaveLength(0)
  })

  it("exposes a canonical retry control when command generation fails", () => {
    const renderer = render(React.createElement(PairMachineSteps, {
      command: "",
      generating: false,
      generationError: "Couldn't connect. Try another network.",
      onRetry: vi.fn(),
      onCopy: vi.fn(),
      connectedHostname: null,
    }))

    expect(renderer.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network.")
    expect(renderer.queryByText(/Ref:/)).toBeNull()
    expect(renderer.getByTestId(tid.machinePairRetry)).toBeInTheDocument()
    const markers = renderer.container.querySelectorAll('[data-slot="step-number"]')
    expect(markers[0]).toHaveAttribute("data-state", "active")
    expect(markers[1]).toHaveAttribute("data-state", "pending")
    expect(markers[1]?.querySelector(".animate-spin")).toBeNull()
    expect(renderer.getByTestId(tid.machinePairStatus)).toHaveTextContent("Connect your computer")
    expect(renderer.queryByText(/Waiting for your computer to connect/)).not.toBeInTheDocument()
    renderer.unmount()

    const noRetry = render(React.createElement(PairMachineSteps, {
      command: "",
      generating: false,
      generationError: "Couldn't generate a key.",
      onCopy: vi.fn(),
      connectedHostname: null,
    }))
    expect(noRetry.getByRole("alert")).toHaveTextContent("Couldn't generate a key.")
    expect(noRetry.queryByTestId(tid.machinePairRetry)).toBeNull()
  })

  it("formats webSdk.machines.pair ApiErrors and routes MACHINE_LIMIT_REACHED without duplicate toasts", async () => {
    const onLimitReached = vi.fn()
    const wafErr = new ApiError(
      "Couldn't connect. Try another network.",
      403,
      undefined,
      "/api/community/machines/pair",
      { kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false },
    )
    const limitErr = new ApiError("Machine limit reached", 403, undefined, "/api/community/machines/pair", {
      kind: "permission",
      code: "not_allowed",
      serverCode: "MACHINE_LIMIT_REACHED",
      retryable: false,
      isJson: true,
    })
    mocks.apiFetch.mockRejectedValueOnce(wafErr).mockRejectedValueOnce(limitErr)

    function PairHookHarness() {
      const origin = useCommunityMutationOrigin()
      const source = useCommunityViewSource("hook-test", true)
      const pair = useDesktopMachinePair({
        enabled: true,
        mutationKey: ["community", "hook-test"],
        origin,
        source,
        successMessage: "Connected",
        errorFallback: "Couldn't finish setup.",
        onLimitReached,
      })
      return React.createElement(
        "div",
        null,
        React.createElement(
          "button",
          {
            type: "button",
            disabled: !pair.runtimeCapability?.available,
            onClick: () => void pair.connect(),
          },
          "Connect",
        ),
        pair.launchError ? React.createElement("p", { role: "alert" }, pair.launchError) : null,
      )
    }

    const view = render(React.createElement(PairHookHarness))
    const connectBtn = view.getByRole("button", { name: "Connect" })
    await waitFor(() => expect(connectBtn).toBeEnabled())
    fireEvent.click(connectBtn)
    await waitFor(() =>
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network."),
    )
    expect(mocks.toastError).not.toHaveBeenCalled()

    fireEvent.click(view.getByRole("button", { name: "Connect" }))
    await waitFor(() => expect(onLimitReached).toHaveBeenCalledOnce())
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("localizes structured TauriCommandError rejections on runtime capability checks", async () => {
    mocks.invoke.mockRejectedValueOnce({
      code: "untrusted_caller",
      message: "Caller is not trusted",
    })
    function CapErrorHarness() {
      const origin = useCommunityMutationOrigin()
      const source = useCommunityViewSource("cap-err-test", true)
      const pair = useDesktopMachinePair({
        enabled: true,
        mutationKey: ["test-desktop-cap-err"],
        origin,
        source,
        successMessage: "Connecting",
        errorFallback: "Could not start",
      })
      return React.createElement(
        "p",
        { role: "alert" },
        pair.runtimeCapability?.reason ?? "",
      )
    }
    const capView = render(React.createElement(CapErrorHarness))
    await waitFor(() =>
      expect(capView.getByRole("alert")).toHaveTextContent(
        "This desktop action was blocked for security reasons.",
      ),
    )
  })

  it("classifies Step 1 WAF failure, hides Ref, mutes Step 2, skips toast, and clears stale token", async () => {
    mocks.isTauri.mockReturnValue(false)
    const setPendingTokenId = vi.fn()
    const wafErr = new ApiError(
      "Couldn't connect. Try another network.",
      403,
      undefined,
      "/api/community/machines/pair",
      {
        kind: "network_blocked",
        code: "network_blocked",
        retryable: true,
        isJson: false,
        traceId: "8f1234-SJC",
      },
    )
    mocks.apiFetch.mockRejectedValueOnce(wafErr).mockResolvedValueOnce({
      tokenId: "cmt_recovered",
      expiresAt: "soon",
    })

    const renderer = renderSheet({ pendingTokenId: "cmt_stale", setPendingTokenId })

    await waitFor(() =>
      expect(renderer.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network."),
    )
    expect(renderer.queryByText(/Ref:/)).toBeNull()
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(renderer.getByTestId(tid.machinePairStatus)).toHaveTextContent("Connect your computer")
    expect(renderer.queryByText(/Waiting for your computer to connect/)).not.toBeInTheDocument()
    const markers = renderer.container.querySelectorAll('[data-slot="step-number"]')
    expect(markers[0]).toHaveAttribute("data-state", "active")
    expect(markers[1]).toHaveAttribute("data-state", "pending")
    expect(markers[1]?.querySelector(".animate-spin")).toBeNull()

    setPendingTokenId.mockClear()
    fireEvent.click(renderer.getByTestId(tid.machinePairRetry))

    await waitFor(() => expect(setPendingTokenId).toHaveBeenCalledWith("cmt_recovered", null))
    expect(setPendingTokenId.mock.calls[0]).toEqual([null])
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("keeps explicit endpoints only for local development", async () => {
    mocks.isLocalServiceEnvironment.mockReturnValue(true)
    vi.stubGlobal("location", { origin: "http://localhost:3000" })

    const renderer = renderSheet({ pendingTokenId: "cmt_local_token" })

    const command = (await renderer.findByTestId(tid.machinePairCommand)).textContent ?? ""
    expect(command).toContain("npx --yes @alook/daemon@latest daemon start --machine-key cmt_local_token")
    expect(command).toContain("--server-url http://localhost:3000")
    expect(command).toContain("--ws-url ws://localhost:8788/api/ws/community-daemon")
  })

  const sshHost = (alias: string, hostname: string, user = "ubuntu") => ({
    alias, hostname, user, port: 22, source: "ssh_config", hasProxy: false,
  })
  const machineRow = (id: string, hostname: string, status: "online" | "offline") => ({
    id, hostname, displayName: hostname, platform: "linux", arch: "x64", osRelease: "6.8",
    daemonVersion: "0.1.125", lastSeenAt: status === "online" ? "2026-12-31T10:00:00Z" : null,
    status, availableRuntimes: [], createdAt: "2026-12-31T00:00:00Z", updatedAt: "2026-12-31T00:00:00Z",
  })

  it("handles N-1 hide, Add/Reconnect SSH flows, Connect another reset, errors, and copy fallbacks", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "ssh_discover_hosts") throw new Error("Command ssh_discover_hosts not found")
      return { available: true, reason: null, nodeVersion: "22.14.0" }
    })
    const outdated = renderSheet({ pendingTokenId: "cmt_existing" })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("ssh_discover_hosts"))
    expect(outdated.queryByRole("tab", { name: "Remote SSH" })).toBeNull()
    expect(mocks.toastError).not.toHaveBeenCalled()
    outdated.unmount()

    resetDesktopSshSupportForTest()
    const user = setupUser()
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    let qc!: QueryClient
    const CaptureQc = () => {
      qc = useQueryClient()
      return React.createElement(MachineList)
    }
    let rows = [machineRow("cm_A", "host-a", "offline"), machineRow("cm_B", "staging-b", "offline")]
    const capacity = {
      plan: { id: "pro", displayName: "Pro" }, isFounder: false, limit: 5, ownedCount: 2, onlineCount: 0,
    }
    let pairSeq = 0
    let failNextReconnect = false
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes("view=observations")) return { machineCapacity: capacity, quotas: [] }
      if (path.startsWith("/api/community/machines/pair")) return { tokenId: `cmt_pair_${++pairSeq}` }
      if (path.endsWith("/reconnect") && failNextReconnect) throw new Error("MACHINE_LIMIT_REACHED")
      if (path.endsWith("/cm_A/reconnect")) return { tokenId: "cmt_reconn_A" }
      if (path.endsWith("/cm_B/reconnect")) return { tokenId: "cmt_reconn_B" }
      if (path.startsWith("/api/community/machines")) return { machines: rows, complete: true }
      return path.startsWith("/api/community/bots") ? { bots: [] } : {}
    })
    const sshHosts = [sshHost("staging-b", "10.0.1.43", "deploy"), sshHost("build-02", "10.0.1.44", "ci")]
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "daemon_runtime_capability") return { available: true, reason: null, nodeVersion: "22.14.0" }
      if (cmd === "ssh_discover_hosts") return { sshAvailable: true, hosts: sshHosts }
      if (cmd === "daemon_local_find_machine" || cmd === "daemon_status") return null
      if (cmd === "ssh_remote_pair_prepare" && args?.target === "auth-host") {
        return { ok: false, runId: args?.runId, errorCode: "auth_required" }
      }
      return { ok: true, runId: args?.runId }
    })
    const syncMachines = () => qc.setQueryData(
      communityKeys.machines(), { machines: rows, machineCapacity: capacity, complete: true, observed: true },
    )
    const publishOnline = (id: string, hostname: string, tokenId: string) => {
      const next = machineRow(id, hostname, "online")
      rows = rows.some((m) => m.id === id) ? rows.map((m) => (m.id === id ? next : m)) : [...rows, next]
      syncMachines()
      getCommunityRuntime(qc).ui.actions.setAcceptedMachinePairing({ tokenId, machineId: id })
    }
    const view = render(React.createElement(CaptureQc))
    await waitFor(() => expect(view.getByTestId(tid.machinePairOpen)).toBeInTheDocument())
    const rowEl = (alias: string) => view.container.querySelector(`[data-ssh-host="${alias}"]`) as HTMLElement | null
    const expectActivate = (match: Record<string, unknown>) => waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("ssh_remote_pair_activate", expect.objectContaining(match))
    })
    const expectOnlineBtn = () => waitFor(() => {
      expect(view.getByRole("button", { name: "Connect another computer" })).toBeInTheDocument()
    })
    const reconnectStagingB = async () => {
      await user.click(await view.findByRole("tab", { name: "Remote SSH" }))
      await waitFor(() => expect(rowEl("staging-b")).not.toBeNull())
      await user.click(within(rowEl("staging-b")!).getByRole("button", { name: "Reconnect" }))
      await expectActivate({ machineKey: "cmt_reconn_B", machineId: "cm_B" })
      expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/machines/cm_B/reconnect", expect.anything())
      expect(mocks.invoke).toHaveBeenCalledWith(
        "ssh_remote_pair_prepare", expect.objectContaining({ target: "staging-b", machineId: "cm_B" }),
      )
      await act(async () => { publishOnline("cm_B", "staging-b", "cmt_reconn_B") })
      await expectOnlineBtn()
    }
    await user.click(view.getByTestId(tid.machinePairOpen))
    await reconnectStagingB()
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({ name: "machine.ssh_enroll", outcome: "ok" }))
    await user.click(view.getByRole("button", { name: "Connect another computer" }))
    const pairBefore = pairSeq
    await user.click(within(rowEl("build-02")!).getByRole("button", { name: "Connect" }))
    await waitFor(() => expect(pairSeq).toBe(pairBefore + 1))
    const token2 = `cmt_pair_${pairSeq}`
    await expectActivate({ machineKey: token2 })
    expect(view.queryByRole("button", { name: "Connect another computer" })).toBeNull()
    await act(async () => { publishOnline("cm_2", "build-02", token2) })
    await expectOnlineBtn()
    await user.click(view.getByRole("button", { name: "Done" }))
    rows = rows.map((m) => (m.id === "cm_B" ? machineRow("cm_B", "staging-b", "offline") : m))
    await act(async () => { syncMachines() })
    await user.click(view.getAllByRole("button", { name: "Reconnect" })[0]!)
    await reconnectStagingB()
    await user.click(view.getByRole("button", { name: "Done" }))
    view.unmount()
    trackSpy.mockRestore()
    const onLimitReached = vi.fn()
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"))
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    failNextReconnect = true
    const sshView = renderSheet({
      pendingTokenId: "cmt_mount_pair", onLimitReached,
      existingMachines: [{ id: "cm_off", hostname: "staging-b", displayName: "B", status: "offline" }],
    })
    const click = (name: string) => user.click(sshView.getByRole("button", { name }))
    await user.click(await sshView.findByRole("tab", { name: "Remote SSH" }))
    await waitFor(() => expect(sshView.container.querySelector('[data-ssh-host="staging-b"]')).not.toBeNull())
    await click("Reconnect")
    await waitFor(() => expect(onLimitReached).toHaveBeenCalledTimes(1))
    expect(sshView.getByText("Couldn't connect over SSH")).toBeInTheDocument()
    await click("Back to hosts")
    await click("Connect by address")
    const input = sshView.getByRole("textbox", { name: "SSH address" })
    await user.type(input, "auth-host")
    fireEvent.submit(input.closest("form")!)
    await user.click(await sshView.findByRole("button", { name: "Use Manual setup" }))
    expect(await sshView.findByTestId(tid.machinePairCommand)).toBeInTheDocument()
    await user.click(sshView.getByTestId(tid.machinePairCopy))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Command copied"))
    await user.click(sshView.getByTestId(tid.machinePairCopy))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Copy failed"))
    sshView.rerender(React.createElement(PairMachineSheet, {
      open: true, onOpenChange: vi.fn(), pendingTokenId: "cmt_done",
      setPendingTokenId: vi.fn(), connectedHostname: "staging-b",
    }))
    expect(sshView.getByTestId(tid.machinePairStatus)).toHaveTextContent("staging-b")
    expect(sshView.getByTestId(tid.machinePairStatus)).toHaveTextContent("Online")
  })

  it("regenerates a valid mode token when leaving Remote SSH after reset or offline reconnect failure", async () => {
    const user = setupUser()
    let qc!: QueryClient
    const CaptureQc = () => {
      qc = useQueryClient()
      return React.createElement(MachineList)
    }
    let rows = [machineRow("cm_B", "staging-b", "offline")]
    const capacity = {
      plan: { id: "pro", displayName: "Pro" }, isFounder: false, limit: 5, ownedCount: 1, onlineCount: 0,
    }
    let pairSeq = 0
    let failActivate = false
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes("view=observations")) return { machineCapacity: capacity, quotas: [] }
      if (path.startsWith("/api/community/machines/pair")) return { tokenId: `cmt_pair_${++pairSeq}` }
      if (path.endsWith("/cm_B/reconnect")) return { tokenId: "cmt_reconn_B" }
      if (path.startsWith("/api/community/machines")) return { machines: rows, complete: true }
      return path.startsWith("/api/community/bots") ? { bots: [] } : {}
    })
    const sshHosts = [sshHost("gpu-1", "10.0.1.41"), sshHost("staging-b", "10.0.1.43", "deploy")]
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "daemon_runtime_capability") return { available: true, reason: null, nodeVersion: "22.14.0" }
      if (cmd === "ssh_discover_hosts") return { sshAvailable: true, hosts: sshHosts }
      if (cmd === "daemon_local_find_machine" || cmd === "daemon_status") return null
      if (cmd === "ssh_remote_pair_prepare" && args?.target === "auth-host") {
        return { ok: false, runId: args?.runId, errorCode: "auth_required" }
      }
      if (cmd === "ssh_remote_pair_activate" && failActivate) {
        return { ok: false, runId: args?.runId, errorCode: "activation_failed" }
      }
      return { ok: true, runId: args?.runId }
    })

    const view = render(React.createElement(CaptureQc))
    await waitFor(() => expect(view.getByTestId(tid.machinePairOpen)).toBeInTheDocument())
    await user.click(view.getByTestId(tid.machinePairOpen))
    await user.click(await view.findByRole("tab", { name: "Remote SSH" }))
    const rowEl = (alias: string) => view.container.querySelector(`[data-ssh-host="${alias}"]`) as HTMLElement | null
    await waitFor(() => expect(rowEl("gpu-1")).not.toBeNull())

    // P1-1: Computer #1 online -> Connect another -> auth_required -> Use Manual setup renders fresh command.
    await user.click(within(rowEl("gpu-1")!).getByRole("button", { name: "Connect" }))
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      "ssh_remote_pair_activate", expect.objectContaining({ machineKey: `cmt_pair_${pairSeq}` }),
    ))
    const tok1 = `cmt_pair_${pairSeq}`
    rows = [...rows, machineRow("cm_1", "gpu-1", "online")]
    await act(async () => {
      qc.setQueryData(
        communityKeys.machines(), { machines: rows, machineCapacity: capacity, complete: true, observed: true },
      )
      getCommunityRuntime(qc).ui.actions.setAcceptedMachinePairing({ tokenId: tok1, machineId: "cm_1" })
    })
    await user.click(await view.findByRole("button", { name: "Connect another computer" }))
    await user.click(view.getByRole("button", { name: "Connect by address" }))
    const input = view.getByRole("textbox", { name: "SSH address" })
    await user.type(input, "auth-host")
    fireEvent.submit(input.closest("form")!)
    const pairBeforeP1 = pairSeq
    await user.click(await view.findByRole("button", { name: "Use Manual setup" }))
    await waitFor(() => expect(pairSeq).toBe(pairBeforeP1 + 1))
    expect(await view.findByTestId(tid.machinePairCommand)).toHaveTextContent(`--machine-key cmt_pair_${pairSeq}`)

    // P1-2: In pair mode, failed offline SSH reconnect (cmt_reconn_B) -> Manual setup mints fresh pair token.
    failActivate = true
    await user.click(view.getByRole("tab", { name: "Remote SSH" }))
    await waitFor(() => expect(rowEl("staging-b")).not.toBeNull())
    await user.click(within(rowEl("staging-b")!).getByRole("button", { name: "Reconnect" }))
    await waitFor(() => expect(view.container.querySelector('[data-ssh-error="activation_failed"]')).not.toBeNull())
    const pairBeforeP2 = pairSeq
    await user.click(view.getByRole("tab", { name: "Manual setup" }))
    await waitFor(() => expect(pairSeq).toBe(pairBeforeP2 + 1))
    const cmdText = (await view.findByTestId(tid.machinePairCommand)).textContent ?? ""
    expect(cmdText).toContain(`--machine-key cmt_pair_${pairSeq}`)
    expect(cmdText).not.toContain("cmt_reconn_B")
  })
})


describe("portable pairing commands", () => {
  it.each([false, true])("uses an installable CLI for start and reconnect (local=%s)", (local) => {
    mocks.isLocalServiceEnvironment.mockReturnValue(local)
    vi.stubGlobal("location", { origin: "http://localhost:3235" })
    const endpoints = local
      ? " --server-url http://localhost:3235 --ws-url ws://localhost:8788/api/ws/community-daemon"
      : ""
    expect(buildPairCommand("test-key")).toBe(
      `npx --yes @alook/daemon@latest daemon start --machine-key test-key${endpoints}`,
    )
    expect(buildPairCommand("test-key", "test-machine")).toBe(
      `npx --yes @alook/daemon@latest daemon reconnect --id test-machine --machine-key test-key${endpoints}`,
    )
  })

  it("pins a valid semver daemonVersion and falls back to latest on invalid input", () => {
    mocks.isLocalServiceEnvironment.mockReturnValue(false)
    expect(buildPairCommand("test-key", undefined, "0.1.86")).toBe(
      "npx --yes @alook/daemon@0.1.86 daemon start --machine-key test-key",
    )
    expect(buildPairCommand("test-key", "test-machine", "0.1.86-rc.1")).toBe(
      "npx --yes @alook/daemon@0.1.86-rc.1 daemon reconnect --id test-machine --machine-key test-key",
    )
    expect(buildPairCommand("test-key", undefined, "0.1.86 && evil")).toBe(
      "npx --yes @alook/daemon@latest daemon start --machine-key test-key",
    )
  })

  it("uses server-supplied wsPort on localhost and includes --server-url/--ws-url for non-local self-hosted origins while keeping alook.ai prod identical", () => {
    mocks.isLocalServiceEnvironment.mockReturnValue(true)
    vi.stubGlobal("location", { origin: "http://localhost:15210" })
    expect(buildPairCommand("test-key", undefined, "0.1.109", { wsPort: 15212, selfHosted: true })).toBe(
      "npx --yes @alook/daemon@0.1.109 daemon start --machine-key test-key --server-url http://localhost:15210 --ws-url ws://localhost:15212/api/ws/community-daemon",
    )

    mocks.isLocalServiceEnvironment.mockReturnValue(false)
    vi.stubGlobal("location", { origin: "https://alook.internal.example" })
    expect(buildPairCommand("test-key", undefined, "0.1.109", { wsPort: 15212, selfHosted: true })).toBe(
      "npx --yes @alook/daemon@0.1.109 daemon start --machine-key test-key --server-url https://alook.internal.example --ws-url wss://alook.internal.example/api/ws/community-daemon",
    )

    vi.stubGlobal("location", { origin: "https://alook.ai" })
    expect(buildPairCommand("test-key", undefined, "0.1.109")).toBe(
      "npx --yes @alook/daemon@0.1.109 daemon start --machine-key test-key",
    )

    const pinnedCmd = buildPairCommand("code_1", undefined, undefined, {
      ownerPubKey: "P".repeat(43),
      ownerHandle: "@gus#1813",
    })
    expect(pinnedCmd).toContain(`--owner-pubkey ${"P".repeat(43)}`)
    expect(pinnedCmd).toContain("--owner-handle gus#1813")
  })

  it("keeps the help popover free of outbound links and pins daemonVersion in PairMachineSheet", async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.isLocalServiceEnvironment.mockReturnValue(false)
    const user = setupUser()
    const renderer = renderSheet({ pendingTokenId: "cmt_pinned_token", daemonVersion: "0.1.86" })

    const promptBox = await renderer.findByRole("textbox", { name: "Prompt for your AI agent" })
    expect(promptBox.textContent).toContain("@alook/daemon@0.1.86")

    await user.click(renderer.getByRole("button", { name: "Is this safe?" }))
    const agentHelp = await renderer.findByTestId(tid.machinePairHelpContent)
    expect(agentHelp).toHaveTextContent("Only chat messages pass through Alook — nothing else is uploaded.")
    expect(agentHelp.querySelector("a")).toBeNull()
    await user.keyboard("{Escape}")

    fireEvent.click(renderer.getByRole("tab", { name: "Manual setup" }))
    expect((await renderer.findByTestId(tid.machinePairCommand)).textContent).toContain("@alook/daemon@0.1.86")

    await user.click(renderer.getByRole("button", { name: "Why run this?" }))
    const manualHelp = await renderer.findByTestId(tid.machinePairHelpContent)
    expect(manualHelp).toHaveTextContent("Only chat messages pass through Alook — nothing else is uploaded.")
    expect(manualHelp.querySelector("a")).toBeNull()
  })

  it("gates mobile pair mode behind desktop download guidance without prematurely minting a token until expanded, while keeping reconnect 1-tap", async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.isDesktop.mockReturnValue(false)
    mocks.isMobileViewport.mockReturnValue(true)
    mocks.downloadPlatform.mockReturnValue("ios")
    const writeText = vi.fn(async () => {})
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    vi.stubGlobal("navigator", {
      ...navigator,
      share: undefined,
      clipboard: { writeText },
    })

    const renderer = renderSheet({ pendingTokenId: null })
    try {
      const mobileGuide = renderer.getByTestId(tid.machinePairMobileGuide)
      expect(mobileGuide).toBeInTheDocument()
      expect(renderer.getByText("Install Alook Desktop to run local coding agents.")).toBeInTheDocument()
      expect(renderer.getByText("macOS · Windows · Linux")).toBeInTheDocument()
      expect(renderer.queryByText(/Already at your desk/i)).toBeNull()
      expect(renderer.queryByText("alook.ai/download")).toBeNull()
      expect(mocks.apiFetch).not.toHaveBeenCalled()

      fireEvent.click(renderer.getByTestId(tid.machineMobileShareLink))
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("https://alook.ai/download")
        expect(renderer.getByTestId(tid.machineMobileShareLink)).toHaveTextContent("Link copied")
      })
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "interaction",
        name: "machine_pair.mobile",
        surface: "pair_sheet",
        target: "desktop_link_copy",
      })
      expect(mocks.apiFetch).not.toHaveBeenCalled()

      // Native share success and clipboard failure toast branches
      const share = vi.fn().mockResolvedValueOnce(undefined)
      vi.stubGlobal("navigator", { ...navigator, share, clipboard: { writeText } })
      fireEvent.click(renderer.getByTestId(tid.machineMobileShareLink))
      await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Desktop link shared"))

      share.mockRejectedValueOnce(new Error("share failed"))
      writeText.mockRejectedValueOnce(new Error("clipboard denied"))
      fireEvent.click(renderer.getByTestId(tid.machineMobileShareLink))
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't copy link"))

      // Expanding "I have a computer nearby" tracks the funnel event, reveals pairing tabs with no top banner, and mints once.
      fireEvent.click(renderer.getByTestId(tid.machinePairMobileExpand))
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "interaction",
        name: "machine_pair.mobile",
        surface: "pair_sheet",
        target: "computer_nearby",
      })
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
      expect(renderer.queryByTestId(tid.machinePairMobileGuide)).toBeNull()
      expect(renderer.queryByText(/Run this on your computer/i)).toBeNull()
      expect(renderer.getByRole("tab", { name: "With AI agent" })).toBeInTheDocument()

      // Reconnect stays 1-tap on mobile (does not show the pair-only mobile guide).
      mocks.apiFetch.mockClear()
      const reconnect = renderSheet({
        pendingTokenId: null,
        mode: { kind: "reconnect", machineId: "cm_1", hostname: "MacBook" },
      })
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
      expect(reconnect.queryByTestId(tid.machinePairMobileGuide)).toBeNull()
    } finally {
      trackSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it("never mints a pairing token before client hydration or on wide tablet browsers before expanding", async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.isDesktop.mockReturnValue(false)
    mocks.isMobileViewport.mockReturnValue(false)
    mocks.clientPlatform.mockReturnValue("mobile")
    mocks.downloadPlatform.mockReturnValue("unknown")
    mocks.hydratedClient.mockReturnValue(false)

    const renderer = renderSheet({ pendingTokenId: null })
    await act(async () => { await Promise.resolve() })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // Once hydrated on a wide tablet (clientPlatform === "mobile", downloadPlatform still "unknown"),
    // mobile guidance renders immediately with still 0 token mints.
    mocks.hydratedClient.mockReturnValue(true)
    renderer.rerender(
      React.createElement(PairMachineSheet, {
        open: true,
        onOpenChange: vi.fn(),
        pendingTokenId: null,
        setPendingTokenId: vi.fn(),
        connectedHostname: null,
      }),
    )
    await act(async () => { await Promise.resolve() })
    expect(renderer.getByTestId(tid.machinePairMobileGuide)).toBeInTheDocument()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("P1-4: useDesktopMachinePair resolves verified ownerPubKey via shared resolveVerifiedOwnerRoot", async () => {
    const {
      rememberActiveOwnerUserId,
      resetOwnerStubForTest,
      setAccountProtectionEnabled,
    } = await import("@/lib/owner-auth/egress-stub")
    const rootKeyId = "R".repeat(22)
    const rootPubKey = "P".repeat(43)
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.isMobile.mockReturnValue(false)
    mocks.hydratedClient.mockReturnValue(true)
    let capturedViewerId = ""
    mocks.apiFetch.mockImplementation(async (url: string) => {
      if (url.includes("/owner-security/inventory")) {
        return {
          inventory: { rootKeyId, rootPubKey, revocationRev: 0, trustedDevices: [] },
          revocationList: null,
        }
      }
      return {}
    })
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "owner_auth_get_state") {
        return {
          ownerUserId: capturedViewerId,
          rootKeyId,
          rootPubKey,
          isPrimary: true,
          revocationRev: 0,
          trustedDevices: [],
        }
      }
      if (cmd === "check_daemon_runtime" || cmd === "local_daemon_runtime_capability") {
        return { available: true, nodeVersion: "22.0.0", reason: null }
      }
      return null
    })

    function VerifiedRootHarness() {
      const qc = useQueryClient()
      const origin = useCommunityMutationOrigin()
      const source = useCommunityViewSource("pair-root-test", true)
      const viewerId = getCommunityDbRegistry(qc)?.accountId ?? "u_test"
      if (capturedViewerId !== viewerId) {
        capturedViewerId = viewerId
        rememberActiveOwnerUserId(viewerId)
        setAccountProtectionEnabled(viewerId, true)
      }
      const pair = useDesktopMachinePair({
        enabled: true,
        mutationKey: ["community", "pair-root-test"],
        origin,
        source,
        successMessage: "Connected",
        errorFallback: "Failed",
      })
      return React.createElement("div", { "data-testid": "pair-owner-pubkey" }, pair.ownerPubKey ?? "none")
    }

    try {
      const view = render(React.createElement(VerifiedRootHarness))
      await waitFor(() => expect(view.getByTestId("pair-owner-pubkey")).toHaveTextContent(rootPubKey))
    } finally {
      resetOwnerStubForTest()
    }
  })
})

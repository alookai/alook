import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, setupUser, waitFor } from "@/test/react-dom-harness"
import { useQueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { renderCommunity as render } from "@/test/community-owner-harness"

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

vi.mock("@/components/community/shell/community-sheet", () => ({
  CommunitySheet: ({ children, footer }: {
    children?: React.ReactNode
    footer?: React.ReactNode | ((requestClose: () => void) => React.ReactNode)
  }) => React.createElement(
    "div",
    {},
    children,
    typeof footer === "function" ? footer(vi.fn()) : footer,
  ),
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

    await waitFor(() => expect(setPendingTokenId).toHaveBeenCalledWith("cmt_recovered"))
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

  it("silently hides Remote SSH on N-1 shells and reconnects offline SSH hosts with machineId", async () => {
    resetDesktopSshSupportForTest()
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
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
    mocks.apiFetch.mockImplementation(async (path: string) => ({
      tokenId: path.endsWith("/reconnect") ? "cmt_reconnected_0123456789abcdef" : "cmt_pair_0123456789abcdef01234567",
    }))
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "daemon_runtime_capability") return { available: true, reason: null, nodeVersion: "22.14.0" }
      if (cmd === "ssh_discover_hosts") {
        const host = {
          alias: "prod-gpu-01", hostname: "10.0.1.42", user: "ubuntu",
          port: 22, source: "ssh_config", hasProxy: false,
        }
        return { sshAvailable: true, hosts: [host] }
      }
      return { ok: true, runId: args?.runId }
    })

    const renderer = renderSheet({
      pendingTokenId: "cmt_pair_existing",
      existingMachines: [{ id: "cm_off_gpu", hostname: "prod-gpu-01", displayName: "Prod GPU", status: "offline" }],
    })
    await user.click(await renderer.findByRole("tab", { name: "Remote SSH" }))
    await user.click(await renderer.findByRole("button", { name: "Reconnect" }))

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/machines/cm_off_gpu/reconnect", expect.anything())
      expect(mocks.invoke).toHaveBeenCalledWith(
        "ssh_remote_pair_prepare",
        expect.objectContaining({ target: "prod-gpu-01", machineId: "cm_off_gpu" }),
      )
      expect(mocks.invoke).toHaveBeenCalledWith(
        "ssh_remote_pair_activate",
        expect.objectContaining({ machineKey: "cmt_reconnected_0123456789abcdef", machineId: "cm_off_gpu" }),
      )
    })
  })
})

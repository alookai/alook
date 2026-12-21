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
  isLocalServiceEnvironment: vi.fn(() => false),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@alook/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared")>(),
  isDesktop: () => true,
  isTauri: mocks.isTauri,
  tauriInvoke: mocks.invoke,
}))

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: mocks.apiFetch,
  toastApiError: vi.fn(),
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

import {
  buildPairCommand,
  DESKTOP_CONNECT_TIMEOUT_MS,
  PairMachineSheet,
  PairMachineSteps,
} from "./pair-machine-sheet"
import { tid } from "@/lib/community/testids"

describe("PairMachineSheet desktop daemon integration", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal("location", { origin: "https://alook.ai" })
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)", media: query,
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    mocks.isTauri.mockReturnValue(true)
    mocks.isLocalServiceEnvironment.mockReturnValue(false)
    mocks.apiFetch.mockResolvedValue({ tokenId: "cmt_generated", expiresAt: "soon" })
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
    expect(await view.findByTestId(tid.machinePairHelpContent)).toHaveTextContent("your existing setup")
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
    render(React.createElement(PairMachineSheet, { open: true, onOpenChange: vi.fn(), pendingTokenId: null, setPendingTokenId: vi.fn(), connectedHostname: null, onLimitReached }))
    await waitFor(() => expect(onLimitReached).toHaveBeenCalledOnce())
  })

  it("probes and pairs once through Tauri while retaining the command fallback", async () => {
    const renderer = render(React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_desktop_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
    }))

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
    const renderer = render(React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_reconnect_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
      mode: { kind: "reconnect", machineId: "cm_abcdefgh", hostname: "host" },
    }))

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

  it("re-enables retry with a timeout hint when the daemon starts without confirming over WebSocket", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const renderer = render(React.createElement(PairMachineSheet, {
        open: true,
        onOpenChange: vi.fn(),
        pendingTokenId: "cmt_timeout_token",
        setPendingTokenId: vi.fn(),
        connectedHostname: null,
      }))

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
    const renderer = render(React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_desktop_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
    }))

    fireEvent.click(await renderer.findByTestId(tid.machinePairDesktopConnect))

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("The daemon couldn't start"))
    expect(renderer.getByTestId(tid.machinePairRuntimeHint).textContent)
      .toContain("terminal command remains available")
    expect(renderer.getByTestId(tid.machinePairCopy)).toBeInTheDocument()
  })

  it("surfaces a native string rejection without removing the fallback", async () => {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "daemon_runtime_capability") {
        return Promise.resolve({ available: true, reason: null, nodeVersion: "v16.0.0" })
      }
      return Promise.reject("Node.js 20.9 or newer is required by @alook/daemon")
    })
    const renderer = render(React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_desktop_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
    }))

    fireEvent.click(await renderer.findByTestId(tid.machinePairDesktopConnect))

    await waitFor(() => expect(mocks.toastError)
      .toHaveBeenCalledWith("Node.js 20.9 or newer is required by @alook/daemon"))
    expect(renderer.getByTestId(tid.machinePairRuntimeHint).textContent)
      .toContain("Node.js 20.9 or newer is required by @alook/daemon")
    expect(renderer.getByTestId(tid.machinePairCopy)).toBeInTheDocument()
  })

  it("keeps the command fallback and explains an unavailable Desktop runtime", async () => {
    mocks.invoke.mockResolvedValue({
      available: false,
      reason: "npm 8.5.1 is too old. npm 10.0.0 or newer is required (Node.js v22.12.0 detected); upgrade Node.js/npm or remove the older system npm from your default shell PATH and try again.",
      nodeVersion: "v22.12.0",
    })
    const renderer = render(React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_desktop_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
    }))

    await waitFor(() => expect(renderer.queryAllByTestId(tid.machinePairDesktopConnect)).toHaveLength(0))
    const hint = renderer.getByTestId(tid.machinePairRuntimeHint).textContent ?? ""
    expect(hint).toContain("npm 8.5.1 is too old")
    expect(hint).toContain("npm 10.0.0 or newer is required")
    expect(renderer.getByText(/Requires Node\.js 22\.12\+ & npm 10\+\./)).toBeInTheDocument()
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

    const renderer = render(React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_browser_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
    }))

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
      generationError: "Couldn’t prepare the command. Try again.",
      onRetry: vi.fn(),
      onCopy: vi.fn(),
      connectedHostname: null,
    }))

    expect(renderer.getByTestId(tid.machinePairRetry)).toBeInTheDocument()
  })

  it("keeps explicit endpoints only for local development", async () => {
    mocks.isLocalServiceEnvironment.mockReturnValue(true)
    vi.stubGlobal("location", { origin: "http://localhost:3000" })

    const renderer = render(React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_local_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
    }))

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
  })

  it("keeps the help popover free of outbound links and pins daemonVersion in PairMachineSheet", async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.isLocalServiceEnvironment.mockReturnValue(false)
    const user = setupUser()
    const renderer = render(React.createElement(PairMachineSheet, {
      open: true,
      onOpenChange: vi.fn(),
      pendingTokenId: "cmt_pinned_token",
      setPendingTokenId: vi.fn(),
      connectedHostname: null,
      daemonVersion: "0.1.86",
    }))

    const promptBox = await renderer.findByRole("textbox", { name: "Prompt for your AI agent" })
    expect(promptBox.textContent).toContain("@alook/daemon@0.1.86")

    await user.click(renderer.getByRole("button", { name: "Is this safe?" }))
    const agentHelp = await renderer.findByTestId(tid.machinePairHelpContent)
    expect(agentHelp).toHaveTextContent("Alook does not automatically upload any of your local file contents.")
    expect(agentHelp.querySelector("a")).toBeNull()
    await user.keyboard("{Escape}")

    fireEvent.click(renderer.getByRole("tab", { name: "Manual setup" }))
    expect((await renderer.findByTestId(tid.machinePairCommand)).textContent).toContain("@alook/daemon@0.1.86")

    await user.click(renderer.getByRole("button", { name: "Why run this?" }))
    const manualHelp = await renderer.findByTestId(tid.machinePairHelpContent)
    expect(manualHelp).toHaveTextContent("Alook does not automatically upload any of your local file contents.")
    expect(manualHelp.querySelector("a")).toBeNull()
  })
})

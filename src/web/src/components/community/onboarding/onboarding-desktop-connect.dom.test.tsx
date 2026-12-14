import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render as renderDom, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { machineResourceFixture } from "@/test/community-resource-fixtures"
import { DESKTOP_CONNECT_TIMEOUT_MS } from "@/components/community/machines/use-desktop-machine-pair"
import { handleMachineCreated, handleMachineStatus } from "@/lib/community/ws/presence-machine-events"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  tauriInvoke: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: mocks.apiFetch,
}))

vi.mock("@alook/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared")>(),
  tauriInvoke: mocks.tauriInvoke,
}))

import { OnboardingSurface } from "./onboarding-surface"
import { OnboardingDesktopConnect } from "./onboarding-desktop-connect"

describe("OnboardingDesktopConnect", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "22.14.0" }
      }
      if (cmd === "daemon_pair") {
        return { success: true, message: "Started" }
      }
      throw new Error(`Unexpected command ${cmd}`)
    })
    mocks.apiFetch.mockResolvedValue({
      tokenId: "pair-token-1",
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    })
  })

  it("pairs this computer in one click via daemon_pair and exposes the toggle for another computer", async () => {
    const onChooseAnotherComputer = vi.fn()
    const onConnectStart = vi.fn()
    render(
      <OnboardingSurface>
        <OnboardingDesktopConnect
          onChooseAnotherComputer={onChooseAnotherComputer}
          onConnectStart={onConnectStart}
        />
      </OnboardingSurface>,
    )

    const connectButton = await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Connect this computer" })
      expect(btn).toBeEnabled()
      return btn
    })

    fireEvent.click(connectButton)
    expect(onConnectStart).toHaveBeenCalledOnce()

    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/pair",
      expect.objectContaining({ method: "POST" }),
    ))
    await waitFor(() => expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
      machineKey: "pair-token-1",
      machineId: null,
    }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("This computer is connecting"))

    fireEvent.click(screen.getByRole("button", { name: "Or connect another computer" }))
    expect(onChooseAnotherComputer).toHaveBeenCalledOnce()
  })

  it("disables one-click connect and explains why when Node.js/npm runtime is unavailable", async () => {
    const onConnectStart = vi.fn()
    mocks.tauriInvoke.mockResolvedValueOnce({
      available: false,
      reason: "Node.js 22.12+ was not found on this computer.",
      nodeVersion: null,
    })

    render(
      <OnboardingSurface>
        <OnboardingDesktopConnect
          onChooseAnotherComputer={vi.fn()}
          onConnectStart={onConnectStart}
        />
      </OnboardingSurface>,
    )

    expect(await screen.findByText("Node.js 22.12+ was not found on this computer.")).toBeInTheDocument()
    const button = screen.getByRole("button", { name: "Connect this computer" })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(onConnectStart).not.toHaveBeenCalled()
  })

  it("routes MACHINE_LIMIT_REACHED to onLimitReached without leaking the internal code into the DOM", async () => {
    const onLimitReached = vi.fn()
    mocks.apiFetch.mockRejectedValueOnce(new Error("MACHINE_LIMIT_REACHED"))

    render(
      <OnboardingSurface>
        <OnboardingDesktopConnect
          onChooseAnotherComputer={vi.fn()}
          onLimitReached={onLimitReached}
        />
      </OnboardingSurface>,
    )

    const connectButton = await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Connect this computer" })
      expect(btn).toBeEnabled()
      return btn
    })

    fireEvent.click(connectButton)

    await waitFor(() => expect(onLimitReached).toHaveBeenCalledOnce())
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(screen.queryByTestId(tid.machinePairRuntimeHint)).toBeNull()
    expect(document.body.textContent).not.toContain("MACHINE_LIMIT_REACHED")
  })

  it("never renders raw MACHINE_LIMIT_REACHED when onLimitReached is omitted", async () => {
    mocks.apiFetch.mockRejectedValueOnce(new Error("MACHINE_LIMIT_REACHED"))

    render(
      <OnboardingSurface>
        <OnboardingDesktopConnect onChooseAnotherComputer={vi.fn()} />
      </OnboardingSurface>,
    )

    const connectButton = await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Connect this computer" })
      expect(btn).toBeEnabled()
      return btn
    })

    fireEvent.click(connectButton)

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(
      "Couldn't start the connector. Try connecting another computer instead.",
    ))
    expect(screen.getByTestId(tid.machinePairRuntimeHint)).toHaveTextContent(
      "Couldn't start the local connector.",
    )
    expect(document.body.textContent).not.toContain("MACHINE_LIMIT_REACHED")
  })

  it("clears Connecting and cancels the 30s timeout when 0 -> 1 machine connects online via pairing receipt", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const owner = await createCommunityQueryOwner()
      owner.client.setQueryData(communityKeys.machines(), {
        machines: [],
        complete: true,
        observed: true,
        source: "network",
      })
      const onConnected = vi.fn()

      renderDom(
        <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
          <OnboardingSurface>
            <OnboardingDesktopConnect
              onChooseAnotherComputer={vi.fn()}
              onConnected={onConnected}
            />
          </OnboardingSurface>
        </CommunityTestProvider>,
      )

      const connectButton = await waitFor(() => {
        const btn = screen.getByTestId(tid.machinePairDesktopConnect)
        expect(btn).toBeEnabled()
        return btn
      })

      fireEvent.click(connectButton)

      await waitFor(() => {
        expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Connecting…")
        expect(screen.getByTestId(tid.machinePairDesktopConnect)).toBeDisabled()
      })

      const createdMachine = machineResourceFixture({
        id: "machine-1",
        hostname: "Studio Mac",
        status: "offline",
        lastSeenAt: null,
      })
      await act(async () => {
        await handleMachineCreated(
          { type: "community:machine.created", tokenId: "pair-token-1", machine: createdMachine },
          { queryClient: owner.client },
        )
      })
      expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Connecting…")
      expect(onConnected).not.toHaveBeenCalled()

      await act(async () => {
        await handleMachineStatus(
          {
            type: "community:machine.status",
            machineId: "machine-1",
            status: "online",
            lastSeenAt: "2026-12-14T15:00:00.000Z",
          },
          { queryClient: owner.client },
        )
      })

      await waitFor(() => {
        expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Connected to Studio Mac")
      })
      expect(screen.getByTestId(tid.machinePairDesktopConnect)).not.toHaveTextContent("Connecting…")
      expect(onConnected).toHaveBeenCalledTimes(1)
      expect(onConnected).toHaveBeenCalledWith(expect.objectContaining({ id: "machine-1", hostname: "Studio Mac" }))

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DESKTOP_CONNECT_TIMEOUT_MS + 1_000)
      })

      expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Connected to Studio Mac")
      expect(screen.getByTestId(tid.machinePairRuntimeHint)).not.toHaveTextContent("hasn't connected yet")
    } finally {
      vi.useRealTimers()
    }
  })

  it("also completes on 0 -> 1 newly online machine arrival without a pairing receipt and still times out when no machine connects", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const owner = await createCommunityQueryOwner()
      owner.client.setQueryData(communityKeys.machines(), {
        machines: [],
        complete: true,
        observed: true,
        source: "network",
      })
      const onConnected = vi.fn()

      const view = renderDom(
        <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
          <OnboardingSurface>
            <OnboardingDesktopConnect
              onChooseAnotherComputer={vi.fn()}
              onConnected={onConnected}
            />
          </OnboardingSurface>
        </CommunityTestProvider>,
      )

      const connectButton = await waitFor(() => {
        const btn = screen.getByTestId(tid.machinePairDesktopConnect)
        expect(btn).toBeEnabled()
        return btn
      })

      fireEvent.click(connectButton)
      await waitFor(() => expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Connecting…"))

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DESKTOP_CONNECT_TIMEOUT_MS)
      })
      expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Retry connection")
      expect(screen.getByTestId(tid.machinePairDesktopConnect)).toBeEnabled()
      expect(screen.getByTestId(tid.machinePairRuntimeHint)).toHaveTextContent("hasn't connected yet")

      fireEvent.click(screen.getByTestId(tid.machinePairDesktopConnect))
      await waitFor(() => expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Connecting…"))

      const arrivedMachine = machineResourceFixture({
        id: "machine-2",
        hostname: "Desk Linux",
        status: "online",
        lastSeenAt: "2026-12-14T15:01:00.000Z",
      })
      act(() => {
        owner.client.setQueryData(communityKeys.machines(), {
          machines: [arrivedMachine],
          complete: true,
          observed: true,
          source: "network",
        })
      })

      await waitFor(() => {
        expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Connected to Desk Linux")
      })
      expect(onConnected).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DESKTOP_CONNECT_TIMEOUT_MS + 1_000)
      })
      expect(screen.getByTestId(tid.machinePairDesktopConnect)).toHaveTextContent("Connected to Desk Linux")
      expect(screen.getByTestId(tid.machinePairRuntimeHint)).not.toHaveTextContent("hasn't connected yet")
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})

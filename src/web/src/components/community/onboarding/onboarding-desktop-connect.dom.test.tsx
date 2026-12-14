import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"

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
    render(
      <OnboardingSurface>
        <OnboardingDesktopConnect onChooseAnotherComputer={onChooseAnotherComputer} />
      </OnboardingSurface>,
    )

    const connectButton = await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Connect this computer" })
      expect(btn).toBeEnabled()
      return btn
    })

    fireEvent.click(connectButton)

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
    mocks.tauriInvoke.mockResolvedValueOnce({
      available: false,
      reason: "Node.js 22.12+ was not found on this computer.",
      nodeVersion: null,
    })

    render(
      <OnboardingSurface>
        <OnboardingDesktopConnect onChooseAnotherComputer={vi.fn()} />
      </OnboardingSurface>,
    )

    expect(await screen.findByText("Node.js 22.12+ was not found on this computer.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Connect this computer" })).toBeDisabled()
  })

  it("routes MACHINE_LIMIT_REACHED to onLimitReached", async () => {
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
  })
})

import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { TooltipProvider } from "@/components/ui/tooltip"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
import {
  MainComputerSetupBanner,
  MainComputerSetupBannerView,
} from "./main-computer-setup-banner"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  navigatePath: vi.fn(),
  setCurrentChannelId: vi.fn(),
  profileViewerId: "u-1" as string | null,
  isPreview: false,
  isTauri: true,
  isDesktop: true,
  machines: [{ id: "cm_1" }] as Array<{ id: string }>,
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared/mode")>(),
  isTauri: () => mocks.isTauri,
  isDesktop: () => mocks.isDesktop,
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: (opts?: { enabled?: boolean }) => ({
    machines: opts?.enabled === false ? [] : mocks.machines,
  }),
}))

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: mocks.apiFetch,
}))

vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (selector: (s: { profileViewerId: string | null }) => unknown) =>
    selector({ profileViewerId: mocks.profileViewerId }),
}))

vi.mock("@/stores/community/runtime", () => ({
  useCommunityRuntime: () => ({
    ui: {
      actions: { setCurrentChannelId: mocks.setCurrentChannelId },
      get: () => ({ uiHandlers: { navigatePath: mocks.navigatePath } }),
    },
  }),
}))

vi.mock("../community-preview-navigation", () => ({
  useCommunityPreviewNavigation: () => mocks.isPreview,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => true,
}))

describe("MainComputerSetupBanner", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.profileViewerId = "u-1"
    mocks.isPreview = false
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.machines = [{ id: "cm_1" }]
  })

  const renderBanner = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
      <TooltipProvider>
        <QueryClientProvider client={qc}>
          <MainComputerSetupBanner />
        </QueryClientProvider>
      </TooltipProvider>,
    )
  }

  it("stays hidden with 0 fetches on Web/Mobile and on Desktop accounts with 0 machines", () => {
    mocks.isTauri = false
    mocks.isDesktop = false
    const webView = renderBanner()
    expect(webView.queryByTestId("sidebar-setup-main-computer-warning")).toBeNull()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    webView.unmount()

    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.machines = []
    const emptyView = renderBanner()
    expect(emptyView.queryByTestId("sidebar-setup-main-computer-warning")).toBeNull()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    emptyView.unmount()
  })

  it("does not flash while loading or on fetch error, shows on Desktop with machines when unconfigured, and navigates to Privacy -> Trusted devices", async () => {
    let resolveFetch!: (val: unknown) => void
    mocks.apiFetch.mockReturnValueOnce(new Promise((r) => { resolveFetch = r }))
    const view = renderBanner()

    // Loading -> zero flash
    expect(view.queryByTestId("sidebar-setup-main-computer-warning")).toBeNull()

    // Resolves with no rootKeyId -> renders compact ServerRail circular warning icon button
    resolveFetch({ inventory: { revocationRev: 0, trustedDevices: [] } })
    const btn = await view.findByTestId("sidebar-setup-main-computer-warning")
    expect(btn.getAttribute("aria-label")).toBe("Set up a main computer")

    // Clicking navigates straight to Home -> Privacy -> Trusted devices
    fireEvent.click(btn)
    expect(mocks.setCurrentChannelId).toHaveBeenCalledWith(null)
    expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/privacy?tab=devices")
    view.unmount()

    // Fetch error -> never renders
    mocks.apiFetch.mockRejectedValueOnce(new Error("offline"))
    const errView = renderBanner()
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(2))
    expect(errView.queryByTestId("sidebar-setup-main-computer-warning")).toBeNull()
    errView.unmount()
  })

  it("stays hidden when a main computer is configured and renders presentational view cleanly", async () => {
    mocks.apiFetch.mockResolvedValueOnce({ inventory: { rootKeyId: "root_key_1" } })
    const view = renderBanner()
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
    expect(view.queryByTestId("sidebar-setup-main-computer-warning")).toBeNull()
    view.unmount()

    const onOpen = vi.fn()
    const present = render(
      <TooltipProvider>
        <MainComputerSetupBannerView onOpenTrustedDevices={onOpen} />
      </TooltipProvider>,
    )
    fireEvent.click(present.getByRole("button", { name: "Set up a main computer" }))
    expect(onOpen).toHaveBeenCalledTimes(1)
    present.unmount()
  })
})

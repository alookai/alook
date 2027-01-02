import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { WebDesktopDownloadPrompt } from "./web-desktop-download-prompt-gate"

const mocks = vi.hoisted(() => ({
  tauri: false,
  dismissed: false,
  promptState: {
    open: false,
    showMobileWelcome: false,
    environment: "macos",
    installers: [],
    pairMounted: false,
    pairOpen: false,
    pendingTokenId: null as string | null,
    setPendingTokenId: vi.fn(),
    connectedHostname: null as string | null,
    handleDismiss: vi.fn(),
    handleDownload: vi.fn(),
    handleWantBots: vi.fn(),
    handleUseTerminal: vi.fn(),
    handlePairOpenChange: vi.fn(),
  },
}))

vi.mock("@alook/shared/mode", () => ({ isTauri: () => mocks.tauri }))
vi.mock("@/hooks/use-hydrated-client", () => ({ useHydratedClient: () => true }))
vi.mock("./community-preview-navigation", () => ({ useCommunityPreviewNavigation: () => false }))
vi.mock("@/lib/community-db/projections", () => ({ useOptionalCommunityDbRegistry: () => ({}) }))
vi.mock("@/lib/community/web-desktop-download-prompt", () => ({
  isWebDesktopDownloadPromptDismissed: () => mocks.dismissed,
  useWebDesktopDownloadPromptDismissed: () => mocks.dismissed,
}))
vi.mock("@/hooks/community/use-web-desktop-download-prompt", () => ({
  useWebDesktopDownloadPrompt: () => mocks.promptState,
}))
vi.mock("./shell-overlays-bundle", () => ({
  WebDesktopDownloadDialog: ({
    open,
    onOpenChangeComplete,
  }: {
    open: boolean
    onOpenChangeComplete?: (nextOpen: boolean) => void
  }) => (
    <div data-testid="lazy-desktop-download" data-open={String(open)}>
      <button type="button" onClick={() => onOpenChangeComplete?.(false)}>Finish close</button>
    </div>
  ),
  WebMobileWelcomeDialog: ({ open }: { open: boolean }) => (
    <div data-testid="lazy-mobile-welcome" data-open={String(open)} />
  ),
}))
vi.mock("../machines/pair-machine-sheet", () => ({
  PairMachineSheet: ({ open }: { open: boolean }) => (
    <div data-testid="lazy-pair-sheet" data-open={String(open)} />
  ),
}))

describe("WebDesktopDownloadPrompt", () => {
  beforeEach(() => {
    mocks.tauri = false
    mocks.dismissed = false
    mocks.promptState.open = false
    mocks.promptState.showMobileWelcome = false
    mocks.promptState.pairMounted = false
    mocks.promptState.pairOpen = false
  })

  it("renders nothing closed, lazy-loads desktop dialog on open, and unmounts on dismissed close", async () => {
    const view = render(
      <WebDesktopDownloadPrompt accountId="u1" breakpoint="desktop" hasActiveShellOverlay={false} />,
    )
    expect(screen.queryByTestId("lazy-desktop-download")).toBeNull()
    expect(screen.queryByTestId("lazy-mobile-welcome")).toBeNull()

    mocks.promptState.open = true
    view.rerender(
      <WebDesktopDownloadPrompt accountId="u1" breakpoint="desktop" hasActiveShellOverlay={false} />,
    )
    expect(await screen.findByTestId("lazy-desktop-download")).toHaveAttribute("data-open", "true")

    mocks.dismissed = true
    mocks.promptState.open = false
    view.rerender(
      <WebDesktopDownloadPrompt accountId="u1" breakpoint="desktop" hasActiveShellOverlay={false} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Finish close" }))
    view.rerender(
      <WebDesktopDownloadPrompt accountId="u1" breakpoint="desktop" hasActiveShellOverlay={false} />,
    )
    expect(screen.queryByTestId("lazy-desktop-download")).toBeNull()
    view.unmount()
  })

  it("short-circuits in Tauri and lazy-loads mobile welcome and pair sheet when activated on mobile", async () => {
    mocks.tauri = true
    const tauriView = render(
      <WebDesktopDownloadPrompt accountId="u1" breakpoint="desktop" hasActiveShellOverlay={false} />,
    )
    expect(tauriView.container.firstChild).toBeNull()
    tauriView.unmount()

    mocks.tauri = false
    mocks.promptState.open = true
    mocks.promptState.showMobileWelcome = true
    mocks.promptState.pairMounted = true
    mocks.promptState.pairOpen = true

    const view = render(
      <WebDesktopDownloadPrompt accountId="u1" breakpoint="mobile" hasActiveShellOverlay={false} />,
    )
    expect(await screen.findByTestId("lazy-mobile-welcome")).toHaveAttribute("data-open", "true")
    expect(await screen.findByTestId("lazy-pair-sheet")).toHaveAttribute("data-open", "true")
    view.unmount()
  })
})

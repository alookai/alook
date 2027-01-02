import { type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { tid } from "@/lib/community/testids"
import * as analytics from "@/lib/analytics"
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import { ServerRail } from "./server-rail"

const mocks = vi.hoisted(() => ({
  tauri: false,
  hydrated: true,
}))

vi.mock("@alook/shared/mode", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/mode")>("@alook/shared/mode")
  return {
    ...actual,
    isTauri: () => mocks.tauri,
  }
})
vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydrated,
}))
vi.mock("@/hooks/community/mutations", () => ({
  useServerRailCommit: () => ({ mutate: vi.fn(), isPending: false, isCommandPending: () => false }),
}))
vi.mock("./use-server-rail-dnd", () => ({
  RailEndDropTarget: () => null,
  RailFolderGapDropTarget: () => null,
  useServerRailDrag: () => ({ entity: null, offset: null }),
  useServerRailDnd: () => ({ cancel: () => {} }),
}))
vi.mock("./sortable-server", () => ({ SortableServer: () => null }))
vi.mock("./rail-folder", () => ({ RailFolder: () => null }))
vi.mock("../../../brand/animated-alook-logo", () => ({ AnimatedAlookLogo: () => null }))
vi.mock("../../settings/create-server-dialog", () => ({ CreateServerDialog: () => null }))
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render: triggerRender, children }: { render?: ReactNode; children?: ReactNode }) => triggerRender ?? children ?? null,
  TooltipContent: () => null,
}))
vi.mock("next/link", async () => ({ default: (await import("@/test/community-link-mock")).CommunityLinkMock }))

const servers = [
  { id: "s1", name: "Alpha", initial: "A", active: true, unread: false, mentions: 0 },
]

describe("ServerRail Download entry", () => {
  beforeEach(() => {
    mocks.tauri = false
    mocks.hydrated = true
    vi.stubGlobal("sessionStorage", { getItem: vi.fn(() => null), setItem: vi.fn() })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("renders dashed-circle Download App button last (after Add a Server and Quick Switcher) without a divider on hydrated non-Tauri web browsers", () => {
    const { container, getByTestId } = render(
      <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />,
    )

    const addSlot = container.querySelector('[data-slot="community-server-rail-add"]')
    expect(addSlot).not.toBeNull()
    expect(addSlot?.className).toContain("flex-col")
    expect(addSlot?.className).toContain("gap-2")

    const addButton = getByTestId(tid.serverAdd)
    const quickSwitcherButton = getByTestId(tid.serverRailQuickSwitcher)
    const downloadLink = getByTestId(tid.serverRailDownload)
    expect(container.querySelector('[data-slot="community-server-rail-download-divider"]')).toBeNull()

    expect(downloadLink.tagName).toBe("A")
    expect(downloadLink).toHaveAttribute("href", "/download")
    expect(downloadLink).toHaveAttribute("target", "_blank")
    expect(downloadLink).toHaveAttribute("rel", "noopener noreferrer")
    expect(downloadLink).toHaveAttribute("aria-label", "Download App")
    expect(downloadLink.className).toContain("rounded-[20px]")
    expect(downloadLink.className).toContain("border-dashed")
    expect(downloadLink.className).toContain("border-foreground/15")
    expect(downloadLink.className).toContain("text-muted-foreground")
    expect(downloadLink.className).toContain("hover:border-foreground/30")
    expect(downloadLink.className).toContain("hover:text-foreground")
    expect(downloadLink.className).toContain("hover:bg-accent")
    expect(downloadLink.className).toContain("hover:rounded-2xl")
    expect(downloadLink.className).not.toContain("bg-secondary")
    expect(downloadLink.previousElementSibling).toHaveAttribute("data-slot", "community-server-rail-indicator")

    expect(
      addButton.compareDocumentPosition(quickSwitcherButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      quickSwitcherButton.compareDocumentPosition(downloadLink) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it("hides Download App inside Tauri runtimes", () => {
    mocks.tauri = true
    const { queryByTestId, getByTestId } = render(
      <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />,
    )

    expect(getByTestId(tid.serverAdd)).toBeInTheDocument()
    expect(queryByTestId(tid.serverRailDownload)).toBeNull()
  })

  it("hides Download App in preview navigation mode", () => {
    const { queryByTestId, getByTestId } = render(
      <CommunityPreviewNavigation value={true}>
        <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />
      </CommunityPreviewNavigation>,
    )

    expect(getByTestId(tid.serverAdd)).toBeInTheDocument()
    expect(queryByTestId(tid.serverRailDownload)).toBeNull()
  })

  it("hides Download App before client hydration to avoid SSR mismatch", () => {
    mocks.hydrated = false
    const { queryByTestId, getByTestId } = render(
      <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />,
    )

    expect(getByTestId(tid.serverAdd)).toBeInTheDocument()
    expect(queryByTestId(tid.serverRailDownload)).toBeNull()
  })

  it("hides both Add and Download while initial server list is pending", () => {
    const { queryByTestId } = render(
      <ServerRail servers={[]} folders={[]} serversLoading view="dm" onHome={vi.fn()} />,
    )

    expect(queryByTestId(tid.serverAdd)).toBeNull()
    expect(queryByTestId(tid.serverRailDownload)).toBeNull()
    expect(queryByTestId(tid.serverRailQuickSwitcher)).toBeNull()
  })

  it("renders Quick Switcher between Add a Server and Download App outside preview mode", () => {
    const { getByTestId, queryByTestId, rerender } = render(
      <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />,
    )
    const addButton = getByTestId(tid.serverAdd)
    const quickSwitcherButton = getByTestId(tid.serverRailQuickSwitcher)
    const downloadLink = getByTestId(tid.serverRailDownload)
    expect(
      addButton.compareDocumentPosition(quickSwitcherButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      quickSwitcherButton.compareDocumentPosition(downloadLink) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    rerender(
      <CommunityPreviewNavigation value={true}>
        <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />
      </CommunityPreviewNavigation>,
    )
    expect(queryByTestId(tid.serverRailQuickSwitcher)).toBeNull()
  })

  it("tracks desktop_download_clicked with surface=server_rail when clicking Download App", () => {
    const spy = vi.spyOn(analytics, "trackDesktopDownloadClicked").mockImplementation(() => {})
    try {
      const { getByTestId } = render(
        <ServerRail servers={servers} folders={[]} view="server" onHome={vi.fn()} />,
      )
      const link = getByTestId(tid.serverRailDownload)
      link.addEventListener("click", (event) => event.preventDefault())
      fireEvent.click(link)
      expect(spy).toHaveBeenCalledExactlyOnceWith({
        surface: "server_rail",
        platform: "unknown",
        delivery: "download_page",
      })
    } finally {
      spy.mockRestore()
    }
  })
})

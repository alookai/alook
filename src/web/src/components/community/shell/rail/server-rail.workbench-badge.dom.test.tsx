import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { ServerRail } from "./server-rail"

vi.mock("@/hooks/community/mutations", () => ({
  useServerRailCommit: () => ({
    mutate: vi.fn(),
    isCommandPending: () => false,
  }),
}))

vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
}))

vi.mock("@/hooks/use-native-safe-area-top", () => ({
  useNativeSafeAreaTop: () => 0,
}))

function renderRail(props: { workbenchUnreadCount?: number; workbenchNeedsInputCount?: number }) {
  return render(
    <TooltipProvider>
      <ServerRail
        servers={[]}
        folders={[]}
        view="dm"
        onHome={vi.fn()}
        onThreads={vi.fn()}
        workbenchUnreadCount={props.workbenchUnreadCount}
        workbenchNeedsInputCount={props.workbenchNeedsInputCount}
      />
    </TooltipProvider>,
  )
}

describe("ServerRail Workbench badge", () => {
  it("renders unread count badge, muted-amber needs-input dot, and accessible label", () => {
    renderRail({ workbenchUnreadCount: 3, workbenchNeedsInputCount: 1 })

    const button = screen.getByTestId(tid.serverRailThreads)
    expect(button.getAttribute("aria-label")).toBe("Workbench · 1 needs input, 2 unread")
    expect(screen.getByTestId(tid.serverRailThreadsBadge)).toBeInTheDocument()
    expect(screen.getByTestId(tid.serverRailThreadsNeedsInput)).toBeInTheDocument()
    expect(screen.getByTestId(tid.serverRailThreadsIndicator).getAttribute("data-idle")).toBeNull()
  })

  it("caps numeric Workbench badge display at 99+ and omits needs-input dot when zero", () => {
    renderRail({ workbenchUnreadCount: 140, workbenchNeedsInputCount: 0 })

    const button = screen.getByTestId(tid.serverRailThreads)
    expect(button.getAttribute("aria-label")).toBe("Workbench · 140 unread")
    expect(screen.getByTestId(tid.serverRailThreadsBadge).textContent).toBe("99+")
    expect(screen.queryByTestId(tid.serverRailThreadsNeedsInput)).toBeNull()
  })

  it("hides badge and dot when Workbench has zero attention", () => {
    renderRail({ workbenchUnreadCount: 0, workbenchNeedsInputCount: 0 })

    const button = screen.getByTestId(tid.serverRailThreads)
    expect(button.getAttribute("aria-label")).toBe("Workbench")
    expect(screen.queryByTestId(tid.serverRailThreadsBadge)).toBeNull()
    expect(screen.queryByTestId(tid.serverRailThreadsNeedsInput)).toBeNull()
  })
})

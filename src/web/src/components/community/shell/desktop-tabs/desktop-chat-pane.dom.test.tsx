import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { act, fireEvent, mockElementGeometry, render, screen } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { DesktopChatPane } from "./desktop-chat-pane"
import tabBarCssRaw from "./desktop-tab-bar.module.css?raw"
import styles from "./desktop-tab-bar.module.css"
import {
  defaultPaneWidth, maxPaneWidth, mayRemoveDesktopPane, readPaneWidth, tryCloseFocusedDesktopSidePane,
  useDesktopPaneGuard, useDesktopPaneItem, useDesktopPaneToggle, useOpenDesktopPane, writePaneWidth,
} from "@/contexts/community/desktop-pane-context"
import { useDesktopSlotId } from "@/contexts/community/desktop-tabs"
import { useConversationActivity } from "@/contexts/view-activity"
import { useCommunityRuntime } from "@/stores/community/runtime"

vi.mock("sonner", () => ({ toast: vi.fn() }))

const slot = JSON.stringify(["account", "tab"])
const resize = new Map<Element, (width: number) => void>()

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class implements ResizeObserver {
    private targets = new Set<Element>()
    private readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }
    observe(target: Element) {
      this.targets.add(target)
      resize.set(target, width => this.callback([{
        target, contentRect: new DOMRect(0, 0, width, 400),
      } as ResizeObserverEntry], this))
    }
    unobserve(target: Element) {
      resize.delete(target)
      this.targets.delete(target)
    }
    disconnect() {
      for (const target of this.targets) this.unobserve(target)
    }
  })
})

afterEach(() => {
  resize.clear()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

let finishClose: () => void

function Preview({ id, url }: { id: string; url: string }) {
  const item = useDesktopPaneItem()
  const [note, setNote] = useState("")
  const [saving, setSaving] = useState(false)
  useDesktopPaneGuard(note !== "", saving)
  return (
    <>
      <a href={url}>Preview {id}</a>
      <output data-testid={id}>{item?.active ? "active" : "inactive"}</output>
      <input aria-label={"Note " + id} value={note} onChange={event => setNote(event.target.value)} />
      <button type="button" onClick={() => setSaving(!saving)}>{saving ? "Finish saving" : "Save"}</button>
      <button type="button" onClick={() => { if (item) finishClose = item.close }}>Defer close</button>
      <button type="button" onClick={item?.close}>Done</button>
    </>
  )
}

function Links() {
  const open = useOpenDesktopPane()
  const show = (id: string, version: number) => open?.({
    key: `attachment:${id}`,
    title: "Review",
    body: <Preview id={id} url={`/${id}?v=${version}`} />,
  })
  return (
    <>
      {[1, 2].map(source => <button type="button" key={source} onClick={() => open?.({
        key: "page:x", title: "Doc", body: <Preview key={source} id="doc" url="/doc" />,
      })}>Doc {source}</button>)}
      <button type="button" disabled={!open} onClick={() => show("a", 1)}>Open A</button>
      <button type="button" disabled={!open} onClick={() => show("b", 1)}>Open B</button>
      <button type="button" disabled={!open} onClick={() => show("a", 2)}>Refresh A</button>
    </>
  )
}

function Parent({ active = true, onPaste, onPointerDown }: { active?: boolean; onPaste?: () => void; onPointerDown?: () => void }) {
  return (
    <div hidden={!active} onPaste={onPaste} onPointerDown={onPointerDown}>
      <DesktopChatPane slotId={slot} active={active}>{active && <Links />}</DesktopChatPane>
    </div>
  )
}

function mountPane(props?: { onPaste?: () => void; onPointerDown?: () => void }) {
  const view = render(<Parent {...props} />)
  const host = view.container.querySelector("[data-desktop-focused]")!
  act(() => resize.get(host)!(960))
  click("Open A")
  return view
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }))
}

describe("DesktopChatPane and DesktopPaneTabs", () => {
  it("keeps a dirty Doc mounted across different source messages", () => {
    mountPane()
    click("Doc 1")
    const note = screen.getByRole("textbox")
    fireEvent.change(note, { target: { value: "Unsaved draft" } })
    click("Open A")
    click("Doc 2")
    expect(screen.getByRole("textbox")).toBe(note)
    expect(note).toHaveValue("Unsaved draft")
    click("Done")
    expect(screen.getByRole("button", { name: "Discard" })).toBeVisible()
  })

  it("keeps a newer dirty item when another close completes later", () => {
    mountPane()
    click("Defer close")
    click("Open B")
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep" } })
    act(() => finishClose())
    expect(screen.getByRole("textbox")).toHaveValue("Keep")
    expect(screen.queryByTestId("a")).toBeNull()
    click("Done")
    expect(screen.getByRole("button", { name: "Discard" })).toBeVisible()
  })

  it("ignores a deferred close for a reopened item with the same key", () => {
    mountPane()
    click("Defer close")
    click("Done")
    click("Open A")
    act(() => finishClose())
    expect(screen.getByTestId("a")).toHaveTextContent("active")
  })

  it("refreshes a URL in place and keeps separate tabs for distinct keys with the same label", () => {
    mountPane()
    const note = screen.getByLabelText("Note a")
    fireEvent.change(note, { target: { value: "In progress" } })
    click("Open B")
    expect(screen.getByTestId("a")).toHaveTextContent(/^inactive$/)
    expect(screen.getByTestId("b")).toHaveTextContent(/^active$/)
    expect(screen.getByRole("link")).toHaveAttribute("href", "/b?v=1")

    click("Refresh A")
    const tabs = screen.getAllByRole("tab", { name: "Review" })
    expect(tabs).toHaveLength(2)
    expect(tabs[0]).toHaveAttribute("aria-selected", "true")
    expect(tabs[1]).toHaveAttribute("aria-selected", "false")
    expect(screen.getByRole("link")).toHaveAttribute("href", "/a?v=2")
    expect(screen.getByRole("textbox")).toBe(note)
    expect(note).toHaveValue("In progress")
    expect(screen.getByTestId("b")).toHaveTextContent(/^inactive$/)
  })

  it("suspends both items while the parent is hidden and restores selection and local state on return", () => {
    const view = mountPane()
    click("Open B")
    const note = screen.getByLabelText("Note b")
    fireEvent.change(note, { target: { value: "Keep me" } })
    view.rerender(<Parent active={false} />)
    expect(note).not.toBeVisible()
    expect(screen.getByTestId("a")).toHaveTextContent(/^inactive$/)
    expect(screen.getByTestId("b")).toHaveTextContent(/^inactive$/)
    expect(mayRemoveDesktopPane(slot)).toBe(false)

    view.rerender(<Parent />)
    expect(screen.getByRole("textbox")).toBe(note)
    expect(note).toHaveValue("Keep me")
    expect(screen.getByTestId("a")).toHaveTextContent(/^inactive$/)
    expect(screen.getByTestId("b")).toHaveTextContent(/^active$/)
    view.unmount()
    expect(mayRemoveDesktopPane(slot)).toBe(true)
  })

  it("guards the parent and confirms only the targeted dirty item, even when it was inactive", () => {
    mountPane()
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Unsent" } })
    click("Open B")
    expect(mayRemoveDesktopPane(slot)).toBe(false)
    expect(toast).toHaveBeenCalledWith("Save or discard your changes before closing this tab")
    expect(mayRemoveDesktopPane(JSON.stringify(["other", "tab"]))).toBe(true)

    fireEvent.click(screen.getAllByRole("button", { name: "Close Review" })[0]!)
    expect(screen.getByText("Discard unsaved changes?")).toBeInTheDocument()
    click("Keep editing")
    expect(screen.getByRole("textbox")).toHaveValue("Unsent")
    expect(screen.getAllByRole("tab")).toHaveLength(2)
    expect(mayRemoveDesktopPane(slot)).toBe(false)

    fireEvent.keyDown(screen.getByRole("tab", { selected: true }), { key: "Delete" })
    click("Discard")
    expect(screen.getAllByRole("tab")).toHaveLength(1)
    expect(screen.queryByTestId("a")).toBeNull()
    expect(screen.getByTestId("b")).toHaveTextContent(/^active$/)
    expect(mayRemoveDesktopPane(slot)).toBe(true)
    click("Close Review")
    expect(screen.queryByRole("tablist")).toBeNull()
  })

  it("blocks close while saving even when clean and keeps the other item's guard after discard", () => {
    mountPane()
    click("Save")
    expect(mayRemoveDesktopPane(slot)).toBe(false)
    click("Done")
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" })
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull()
    expect(screen.getByTestId("a")).toHaveTextContent(/^active$/)

    click("Open B")
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Temporary" } })
    click("Done")
    click("Discard")
    expect(screen.queryByTestId("b")).toBeNull()
    expect(mayRemoveDesktopPane(slot)).toBe(false)
    click("Finish saving")
    expect(mayRemoveDesktopPane(slot)).toBe(true)
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" })
    expect(screen.queryByRole("region", { name: "Side panel" })).toBeNull()
  })
})

describe("useTabStrip in the side panel", () => {
  it("converts vertical overflow deltas only, leaving horizontal scrolling and zoom native", () => {
    mountPane()
    click("Open B")
    const list = screen.getByRole("tablist", { name: "Panel tabs" })
    const wheel = (init: WheelEventInit) => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init })
      fireEvent(list, event)
      return event.defaultPrevented
    }
    mockElementGeometry(list, { clientWidth: 120, scrollWidth: 480, scrollLeft: 0 })
    expect(wheel({ deltaY: 20, deltaX: 2 })).toBe(true)
    expect(list.scrollLeft).toBe(20)
    expect(wheel({ deltaY: 2, deltaMode: 1 })).toBe(true)
    expect(list.scrollLeft).toBe(52)
    expect(wheel({ deltaY: 1, deltaMode: 2 })).toBe(true)
    expect(list.scrollLeft).toBe(172)
    expect(wheel({ deltaX: 40, deltaY: 3 })).toBe(false)
    expect(wheel({ ctrlKey: true, deltaY: 30 })).toBe(false)
    mockElementGeometry(list, { scrollWidth: 120 })
    expect(wheel({ deltaY: 20 })).toBe(false)
    expect(list.scrollLeft).toBe(172)
  })

  it("reveals the selected tab on both edges after keyboard selection and resize", () => {
    mountPane()
    click("Open B")
    const list = screen.getByRole("tablist", { name: "Panel tabs" })
    const [first, last] = screen.getAllByRole("tab")
    mockElementGeometry(list, { clientWidth: 120, scrollWidth: 240, scrollLeft: 60, left: 100, width: 120 })
    mockElementGeometry(first!.parentElement!, { left: 40, width: 120 })
    fireEvent.keyDown(last!, { key: "Home" })
    expect(first).toHaveFocus()
    expect(first).toHaveAttribute("aria-selected", "true")
    expect(list.scrollLeft).toBe(0)

    mockElementGeometry(last!.parentElement!, { left: 220, width: 120 })
    fireEvent.keyDown(first!, { key: "End" })
    expect(last).toHaveFocus()
    expect(last).toHaveAttribute("aria-selected", "true")
    expect(list.scrollLeft).toBe(120)

    mockElementGeometry(last!.parentElement!, { left: 100, width: 120 })
    mockElementGeometry(list, { clientWidth: 100, left: 100, width: 100 })
    act(() => resize.get(list)!(100))
    expect(list.scrollLeft).toBe(140)
  })
})

describe("Phase 2 side panel width cap, t3code tabs, isolation, and exit motion", () => {
  it("caps initial defaultPaneWidth at min(44%, 640px) while maxPaneWidth allows drag up to min(70%, W-320)", () => {
    expect(defaultPaneWidth(0)).toBeUndefined()
    expect(defaultPaneWidth(2560)).toBe(640)
    expect(defaultPaneWidth(1280)).toBe(563)
    expect(defaultPaneWidth(800)).toBe(360)
    expect(maxPaneWidth(2560)).toBe(1792)
    expect(maxPaneWidth(1000)).toBe(680)
    expect(maxPaneWidth(681)).toBe(361)

    localStorage.clear()
    expect(readPaneWidth()).toBeNull()
    writePaneWidth(200)
    expect(readPaneWidth()).toBeNull()
    writePaneWidth(512.4)
    expect(readPaneWidth()).toBe(512)
  })

  it("supports right-side close stopPropagation, middle-click close, region landmark, and resize separator ARIA", () => {
    const parentPointerDown = vi.fn()
    mountPane({ onPointerDown: parentPointerDown })
    click("Open B")
    expect(screen.getByRole("region", { name: "Side panel" })).toBeInTheDocument()
    const sep = screen.getByRole("separator", { name: "Resize side panel" })
    expect(sep).toHaveAttribute("aria-valuemin", "360")
    expect(Number(sep.getAttribute("aria-valuemax"))).toBeGreaterThanOrEqual(360)
    expect(Number(sep.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(360)

    parentPointerDown.mockClear()
    fireEvent.pointerDown(screen.getAllByRole("button", { name: "Close Review" })[0]!)
    expect(parentPointerDown).not.toHaveBeenCalled()

    const tabs = screen.getAllByRole("tab", { name: "Review" })
    fireEvent.mouseDown(tabs[1]!, { button: 1 })
    fireEvent(tabs[1]!, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }))
    expect(screen.getAllByRole("tab")).toHaveLength(1)
  })

  it("renders resource icon on the left of the tab and close button on the right across single and multi-tab modes", () => {
    const parentPointerDown = vi.fn()
    mountPane({ onPointerDown: parentPointerDown })

    // Single-tab mode: icon inside tab before title, close button after tab and always visible
    const singleSlot = document.querySelector<HTMLElement>('[data-slot="desktop-pane-tab"]')!
    const singleTab = singleSlot.querySelector<HTMLElement>('[role="tab"]')!
    const singleIcon = singleTab.querySelector("svg")!
    const singleTitle = singleTab.querySelector("span")!
    const singleClose = screen.getByRole("button", { name: "Close Review" })
    expect(singleIcon.compareDocumentPosition(singleTitle) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(singleTab.compareDocumentPosition(singleClose) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(singleClose.parentElement).toHaveClass(styles.tabCloseWrap)
    expect(singleClose).not.toHaveClass(styles.tabCloseButton)
    expect(singleClose.querySelectorAll("svg")).toHaveLength(1)

    // Multi-tab mode: every tab preserves left icon and right hover/active close button
    click("Doc 1")
    click("Open B")
    const slots = [...document.querySelectorAll<HTMLElement>('[data-slot="desktop-pane-tab"]')]
    expect(slots).toHaveLength(3)
    for (const tabSlot of slots) {
      const tab = tabSlot.querySelector<HTMLElement>('[role="tab"]')!
      const icon = tab.querySelector("svg")!
      const title = tab.querySelector("span")!
      const closeBtn = tabSlot.querySelector<HTMLButtonElement>('button[aria-label^="Close "]')!
      expect(icon.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
      expect(tab.compareDocumentPosition(closeBtn) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
      expect(closeBtn.parentElement).toHaveClass(styles.tabCloseWrap)
      expect(closeBtn).toHaveClass(styles.tabCloseButton)
      expect(tabSlot).toHaveClass(styles.tabSlot, "group/tab")
      expect(tabSlot.className).not.toMatch(/\b(?:max-w-52|shrink-0|bg-accent\/85|hover:bg-accent\/55)\b/)
    }

    // Hidden multi-tab close buttons disable pointer events until active, hovered, or focused
    expect(tabBarCssRaw).toMatch(/\.tabCloseButton\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/)
    expect(tabBarCssRaw).toMatch(
      /\.tabSlot\[data-active="true"\]\s+\.tabCloseButton,\s*\.tabSlot:hover\s+\.tabCloseButton,\s*\.tabSlot:focus-within\s+\.tabCloseButton\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
    )

    // Keyboard navigation still cycles tabs cleanly
    const [firstTab, secondTab, thirdTab] = screen.getAllByRole("tab")
    expect(thirdTab).toHaveAttribute("aria-selected", "true")
    fireEvent.keyDown(thirdTab!, { key: "ArrowLeft" })
    expect(secondTab).toHaveAttribute("aria-selected", "true")
    expect(secondTab).toHaveFocus()
    fireEvent.keyDown(secondTab!, { key: "ArrowRight" })
    expect(thirdTab).toHaveAttribute("aria-selected", "true")
    expect(thirdTab).toHaveFocus()

    // Clicking an inactive tab's right close button closes it without switching active tab or propagating pointerDown
    parentPointerDown.mockClear()
    const inactiveDocClose = screen.getByRole("button", { name: "Close Doc" })
    fireEvent.pointerDown(inactiveDocClose)
    expect(parentPointerDown).not.toHaveBeenCalled()
    fireEvent.click(inactiveDocClose)
    expect(screen.queryByRole("tab", { name: "Doc" })).toBeNull()
    expect(screen.getAllByRole("tab")).toHaveLength(2)
    expect(screen.getByTestId("b")).toHaveTextContent(/^active$/)
    expect(firstTab).toHaveAttribute("aria-selected", "false")
  })

  it("isolates ConversationActivity and DesktopSlotContext inside PaneItemHost, guards Home via guardSlotId, and respects enablePane=false", () => {
    function ContextProbe() {
      const active = useConversationActivity()
      const paneSlot = useDesktopSlotId()
      useDesktopPaneGuard(true, false)
      return <output data-testid="ctx-probe">{`${active}:${paneSlot ?? "home"}`}</output>
    }
    function Trigger() {
      const open = useOpenDesktopPane()
      return <button type="button" disabled={!open} onClick={() => open?.({ key: "page:home", title: "Home Doc", body: <ContextProbe /> })}>Open Home Doc</button>
    }
    const homeGuard = JSON.stringify(["acc", "home"])
    const view = render(<DesktopChatPane guardSlotId={homeGuard} enablePane><Trigger /></DesktopChatPane>)
    expect(view.container.querySelector("[data-desktop-focused]")).toBeNull()
    const host = view.container.firstElementChild!
    act(() => resize.get(host)!(960))
    click("Open Home Doc")
    expect(screen.getByTestId("ctx-probe")).toHaveTextContent("true:home")
    expect(mayRemoveDesktopPane(homeGuard)).toBe(false)

    view.rerender(<DesktopChatPane guardSlotId={homeGuard} active={false} enablePane><Trigger /></DesktopChatPane>)
    expect(screen.getByTestId("ctx-probe")).toHaveTextContent("false:home")

    view.rerender(<DesktopChatPane guardSlotId={homeGuard} active enablePane={false}><Trigger /></DesktopChatPane>)
    expect(screen.getByRole("button", { name: "Open Home Doc" })).toBeDisabled()
    view.unmount()
    expect(mayRemoveDesktopPane(homeGuard)).toBe(true)
  })

  it("evicts channel-scoped items when WS access is revoked while keeping accessible items", () => {
    function ScopeLinks() {
      const runtime = useCommunityRuntime()
      const open = useOpenDesktopPane()
      return (
        <>
          <button type="button" onClick={() => open?.({ key: "page:revoked", title: "Secret", scope: { serverId: "srv-1", channelId: "ch-secret" }, body: <div>Secret</div> })}>Open Secret</button>
          <button type="button" onClick={() => open?.({ key: "page:ok", title: "Public", scope: { serverId: "srv-1", channelId: "ch-ok" }, body: <div>Public</div> })}>Open Public</button>
          <button type="button" onClick={() => runtime.ws.actions.revokeChannelAccess("srv-1", "ch-secret")}>Revoke Secret</button>
        </>
      )
    }
    const view = renderCommunity(<DesktopChatPane active enablePane><ScopeLinks /></DesktopChatPane>)
    const host = view.container.firstElementChild!
    act(() => resize.get(host)!(960))
    click("Open Secret")
    click("Open Public")
    expect(screen.getAllByRole("tab")).toHaveLength(2)

    click("Revoke Secret")
    expect(screen.queryByRole("tab", { name: "Secret" })).toBeNull()
    expect(screen.getByRole("tab", { name: "Public" })).toBeInTheDocument()
  })

  it("ignores repeated Escape, isolates paste inside side panel, and freezes wide geometry in fullscreen", () => {
    const hostPaste = vi.fn()
    const view = mountPane({ onPaste: hostPaste })
    const host = view.container.querySelector("[data-desktop-focused]")!
    const pane = screen.getByLabelText("Side panel")

    // Paste inside side panel does not bubble to chat host
    fireEvent.paste(pane)
    expect(hostPaste).not.toHaveBeenCalled()

    // Repeated Escape does not close
    fireEvent.keyDown(pane, { key: "Escape", repeat: true })
    expect(screen.getByLabelText("Side panel")).toBeInTheDocument()

    // Fullscreen freezes wide geometry against narrow ResizeObserver reports
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: pane })
    try {
      act(() => resize.get(host)!(500))
      expect(screen.getByLabelText("Side panel")).toHaveClass("border-l")
      expect(screen.getByLabelText("Side panel")).not.toHaveClass("rounded-xl")
    } finally {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null })
    }
  })

  it("runs GPU exit state on close and cancels exit cleanly if a new item opens mid-exit", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))
    mountPane()
    const pane = screen.getByLabelText("Side panel")
    mockElementGeometry(pane, { width: 420, height: 600 })

    click("Close Review")
    const exitingPane = document.querySelector<HTMLElement>("[data-slot='desktop-side-panel']")!
    expect(exitingPane).toHaveAttribute("data-pane-state", "exiting")
    expect(exitingPane).toHaveAttribute("aria-hidden", "true")

    // Reopening mid-exit cancels exit immediately and shows open state
    click("Open B")
    expect(screen.getByLabelText("Side panel")).toHaveAttribute("data-pane-state", "open")
    expect(screen.getByTestId("b")).toHaveTextContent("active")

    // Closing again clears exiting state cleanly after the exit animation window
    vi.useFakeTimers()
    try {
      mockElementGeometry(screen.getByLabelText("Side panel"), { width: 420, height: 600 })
      click("Close Review")
      const exitingAgain = document.querySelector<HTMLElement>("[data-slot='desktop-side-panel']")!
      expect(exitingAgain).toHaveAttribute("data-pane-state", "exiting")
      act(() => { vi.advanceTimersByTime(200) })
      expect(document.querySelector("[data-slot='desktop-side-panel']")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("collapses without deleting open tabs, preserves state and dirty guards, and restores via expand or new open", () => {
    mountPane()
    click("Doc 1")
    const note = screen.getByLabelText("Note doc")
    fireEvent.change(note, { target: { value: "Draft kept while collapsed" } })

    // Collapse hides the panel, deactivates items, keeps dirty guard active, and exposes the expand button
    click("Collapse panel")
    const pane = document.querySelector<HTMLElement>("[data-slot='desktop-side-panel']")!
    expect(pane).not.toBeVisible()
    expect(pane).toHaveAttribute("aria-hidden", "true")
    expect(screen.getByTestId("a")).toHaveTextContent(/^inactive$/)
    expect(screen.getByTestId("doc")).toHaveTextContent(/^inactive$/)
    expect(mayRemoveDesktopPane(slot)).toBe(false)

    const expand = screen.getByTestId("desktop-pane-expand")
    expect(expand).toHaveAccessibleName("Expand side panel (2)")
    expect(expand).toHaveClass("bg-background", "hover:bg-muted")
    expect(expand).not.toHaveClass("hover:bg-accent")

    // Expanding restores the exact active tab and preserved local draft
    fireEvent.click(expand)
    expect(screen.queryByTestId("desktop-pane-expand")).toBeNull()
    expect(screen.getByRole("region", { name: "Side panel" })).toBeVisible()
    expect(screen.getByLabelText("Note doc")).toBe(note)
    expect(note).toHaveValue("Draft kept while collapsed")
    expect(screen.getByTestId("doc")).toHaveTextContent(/^active$/)

    // Opening another item while collapsed automatically expands and preserves existing tabs
    click("Collapse panel")
    expect(screen.getByTestId("desktop-pane-expand")).toBeVisible()
    click("Open B")
    expect(screen.queryByTestId("desktop-pane-expand")).toBeNull()
    expect(screen.getAllByRole("tab")).toHaveLength(3)
    expect(screen.getByTestId("b")).toHaveTextContent(/^active$/)
    expect(screen.getByLabelText("Note doc")).toHaveValue("Draft kept while collapsed")
  })

  it("resets collapsed state and removes the expand handle when all collapsed items are evicted", () => {
    function ScopeLinks() {
      const runtime = useCommunityRuntime()
      const open = useOpenDesktopPane()
      return (
        <>
          <button type="button" onClick={() => open?.({ key: "page:revoked", title: "Secret", scope: { serverId: "srv-1", channelId: "ch-secret" }, body: <div>Secret</div> })}>Open Secret</button>
          <button type="button" onClick={() => runtime.ws.actions.revokeChannelAccess("srv-1", "ch-secret")}>Revoke Secret</button>
        </>
      )
    }
    const view = renderCommunity(<DesktopChatPane active enablePane><ScopeLinks /></DesktopChatPane>)
    const host = view.container.firstElementChild!
    act(() => resize.get(host)!(960))
    click("Open Secret")
    click("Collapse panel")
    expect(screen.getByTestId("desktop-pane-expand")).toBeVisible()

    click("Revoke Secret")
    expect(screen.queryByTestId("desktop-pane-expand")).toBeNull()
    expect(document.querySelector("[data-slot='desktop-side-panel']")).toBeNull()
  })

  it("registers per-slot toggle state for DesktopTabBar, hides canvas fallback when hosted, isolates slots, and unregisters on final close", () => {
    const homeSlot = JSON.stringify(["acc", "home"])
    const focusedSlot = JSON.stringify(["acc", "tab-1"])
    function TabBarToggleHost({ activeSlot }: { activeSlot: string }) {
      const toggle = useDesktopPaneToggle(activeSlot)
      if (!toggle) return <output data-testid="hosted-toggle">none</output>
      return (
        <button type="button" data-testid="hosted-toggle" aria-pressed={toggle.open} onClick={toggle.toggle}>
          {`${toggle.open ? "open" : "collapsed"}:${toggle.count}`}
        </button>
      )
    }
    function MultiSlotHarness({ activeSlot }: { activeSlot: string }) {
      return (
        <>
          <TabBarToggleHost activeSlot={activeSlot} />
          <div data-testid="home-host">
            <DesktopChatPane guardSlotId={homeSlot} active={activeSlot === homeSlot} enablePane>
              <Links />
            </DesktopChatPane>
          </div>
          <div data-testid="focused-host">
            <DesktopChatPane slotId={focusedSlot} active={activeSlot === focusedSlot} enablePane>
              <button type="button">Focused Idle</button>
            </DesktopChatPane>
          </div>
        </>
      )
    }

    const view = render(<MultiSlotHarness activeSlot={homeSlot} />)
    const homePaneHost = view.getByTestId("home-host").firstElementChild!
    const focusedPaneHost = view.getByTestId("focused-host").firstElementChild!
    act(() => {
      resize.get(homePaneHost)!(960)
      resize.get(focusedPaneHost)!(960)
    })
    expect(screen.getByTestId("hosted-toggle")).toHaveTextContent("none")

    // Open 2 items in Home -> hosted toggle reports open:2 and omits duplicate header collapse button
    click("Open A")
    click("Doc 1")
    const note = screen.getByLabelText("Note doc")
    fireEvent.change(note, { target: { value: "Hosted draft" } })
    expect(screen.getByTestId("hosted-toggle")).toHaveTextContent("open:2")
    expect(screen.getByTestId("hosted-toggle")).toHaveAttribute("aria-pressed", "true")
    expect(screen.queryByRole("button", { name: "Collapse panel" })).toBeNull()

    // Collapse via top-right hosted toggle -> zero canvas fallback button, state & dirty guard preserved
    fireEvent.click(screen.getByTestId("hosted-toggle"))
    expect(screen.getByTestId("hosted-toggle")).toHaveTextContent("collapsed:2")
    expect(screen.getByTestId("hosted-toggle")).toHaveAttribute("aria-pressed", "false")
    expect(screen.queryByTestId("desktop-pane-expand")).toBeNull()
    expect(mayRemoveDesktopPane(homeSlot)).toBe(false)

    // Switching active slot to Focused Tab isolates toggle state completely
    view.rerender(<MultiSlotHarness activeSlot={focusedSlot} />)
    expect(screen.getByTestId("hosted-toggle")).toHaveTextContent("none")

    // Switching back to Home restores collapsed:2 and expands back to exact draft
    view.rerender(<MultiSlotHarness activeSlot={homeSlot} />)
    expect(screen.getByTestId("hosted-toggle")).toHaveTextContent("collapsed:2")
    fireEvent.click(screen.getByTestId("hosted-toggle"))
    expect(screen.getByTestId("hosted-toggle")).toHaveTextContent("open:2")
    expect(screen.getByLabelText("Note doc")).toBe(note)
    expect(note).toHaveValue("Hosted draft")

    // Closing both items unregisters the toggle cleanly
    fireEvent.click(screen.getByRole("button", { name: "Close Doc" }))
    click("Discard")
    fireEvent.click(screen.getByRole("button", { name: "Close Review" }))
    expect(screen.getByTestId("hosted-toggle")).toHaveTextContent("none")
  })

  it("restores focus to a connected trigger and falls back to the primary composer when the trigger detaches", () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    }))
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    const flushFrames = () => act(() => { while (frames.length) frames.shift()!(0) })

    function ChannelHost({ showTrigger }: { showTrigger: boolean }) {
      const open = useOpenDesktopPane()
      return (
        <div>
          {showTrigger && <>
            <button type="button" onClick={() => open?.({
              key: "page:1", title: "Spec", body: <Preview id="a" url="/" />,
            })}>Open Spec</button>
            <button type="button" onClick={() => open?.({
              key: "page:2", title: "Frame", body: <iframe title="Local" tabIndex={0} />,
            })}>Open Frame</button>
          </>}
          <div contentEditable suppressContentEditableWarning data-testid="primary-composer" />
        </div>
      )
    }

    const view = render(<DesktopChatPane slotId="slot-focus"><ChannelHost showTrigger /></DesktopChatPane>)
    const host = view.container.querySelector<HTMLElement>("[data-desktop-focused]")!
    const rectList = () => [{ width: 100, height: 32 }] as unknown as DOMRectList
    mockElementGeometry(host, { width: 1000, height: 600 })
    host.getClientRects = rectList
    act(() => resize.get(host)!(1000))

    const trigger = screen.getByRole("button", { name: "Open Spec" })
    mockElementGeometry(trigger, { width: 100, height: 32 })
    trigger.getClientRects = rectList
    trigger.focus()
    fireEvent.click(trigger)
    flushFrames()
    expect(screen.getByRole("tab", { name: "Spec" })).toHaveFocus()

    const tryAt = (el: HTMLElement, ok: boolean) => {
      el.focus()
      act(() => { expect(tryCloseFocusedDesktopSidePane()).toBe(ok) })
    }
    click("Open Frame")
    tryAt(screen.getByTitle("Local"), true)
    expect(screen.queryByRole("tab", { name: "Frame" })).toBeNull()
    const note = screen.getByLabelText("Note a")
    fireEvent.change(note, { target: { value: "Draft" } })
    tryAt(screen.getByRole("tab", { name: "Spec" }), true)
    click("Keep editing")
    click("Save")
    tryAt(note, true)
    click("Finish saving")
    fireEvent.change(note, { target: { value: "" } })
    view.rerender(<DesktopChatPane slotId="slot-focus" active={false}><ChannelHost showTrigger /></DesktopChatPane>)
    tryAt(note, false)
    view.rerender(<DesktopChatPane slotId="slot-focus" active><ChannelHost showTrigger /></DesktopChatPane>)
    tryAt(note, true)
    flushFrames()
    expect(trigger).toHaveFocus()
    expect(tryCloseFocusedDesktopSidePane()).toBe(false)

    // Reopen, detach trigger (channel switch), then collapse -> falls back to primary composer
    fireEvent.click(trigger)
    flushFrames()
    view.rerender(<DesktopChatPane slotId="slot-focus"><ChannelHost showTrigger={false} /></DesktopChatPane>)
    const composer = screen.getByTestId("primary-composer")
    composer.tabIndex = 0
    click("Collapse panel")
    flushFrames()
    expect(composer).toHaveFocus()
    expect(tryCloseFocusedDesktopSidePane()).toBe(false)
  })

  it("focuses the visible composer inside an opened side panel tab even from serverRailScroll", () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    }))
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    const flushFrames = () => act(() => { while (frames.length) frames.shift()!(0) })

    function RailTaskTrigger() {
      const open = useOpenDesktopPane()
      return (
        <div data-testid="community-server-rail-scroll">
          <button
            type="button"
            onClick={() => open?.({
              key: "task:1",
              title: "Fix caret",
              icon: "tasks",
              body: (
                <div>
                  <div
                    contentEditable
                    tabIndex={0}
                    suppressContentEditableWarning
                    data-testid="sidepanel-task-composer"
                  />
                </div>
              ),
            })}
          >
            Open Task From Rail
          </button>
        </div>
      )
    }

    const view = render(<DesktopChatPane slotId="slot-task-focus"><RailTaskTrigger /></DesktopChatPane>)
    const host = view.container.querySelector<HTMLElement>("[data-desktop-focused]")!
    const rectList = () => [{ width: 100, height: 32 }] as unknown as DOMRectList
    mockElementGeometry(host, { width: 1000, height: 600 })
    host.getClientRects = rectList
    act(() => resize.get(host)!(1000))

    const railBtn = screen.getByRole("button", { name: "Open Task From Rail" })
    railBtn.focus()
    expect(railBtn).toHaveFocus()

    fireEvent.click(railBtn)
    flushFrames()
    expect(screen.getByTestId("sidepanel-task-composer")).toHaveFocus()
  })
})

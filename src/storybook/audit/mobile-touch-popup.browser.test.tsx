import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import { useState, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cdp } from "vitest/browser"

import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { ForumView } from "@/components/community/channels/forum/forum-view"
import { ChannelSidebar } from "@/components/community/channels/sidebar/channel-sidebar"
import { useChannelTree } from "@/components/community/channels/sidebar/use-channel-tree"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  SwipePopup,
  SwipePortal,
  SwipeRoot,
  SwipeTitle,
  SwipeViewport,
} from "@/components/ui/swipe-container"
import type { ForumThread } from "@/lib/community/models/message"
import type { DM } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null

function mountTouchApp(node: ReactNode): HTMLDivElement {
  const host = document.createElement("div")
  host.className = "alook-tn"
  host.style.width = "390px"
  host.style.minHeight = "844px"
  host.style.position = "relative"
  document.body.style.margin = "0"
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => {
    root.render(node)
  })
  activeHost = host
  activeRoot = root
  return host
}

afterEach(() => {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeHost?.remove()
  activeHost = null
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function centerPoint(element: Element): { x: number; y: number } {
  const rect = element.getBoundingClientRect()
  expect(rect.width, "target element must have non-zero width").toBeGreaterThan(0)
  expect(rect.height, "target element must have non-zero height").toBeGreaterThan(0)
  return {
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2),
  }
}

async function waitForSelector<T extends Element = HTMLElement>(
  selector: string,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const found = document.querySelector<T>(selector)
    if (found) return found
    await sleep(25)
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

async function waitForSelectorGone(selector: string, timeoutMs = 3_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (!document.querySelector(selector)) return
    await sleep(25)
  }
  throw new Error(`Timed out waiting for selector to disappear: ${selector}`)
}

async function touchLongPress(element: Element, holdMs: number): Promise<void> {
  const { x, y } = centerPoint(element)
  await cdp().send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, id: 1 }],
  })
  await sleep(holdMs)
  await cdp().send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  })
  await sleep(60)
}

async function touchTap(element: Element): Promise<void> {
  const { x, y } = centerPoint(element)
  await touchTapPoint(x, y)
}

async function touchTapPoint(x: number, y: number): Promise<void> {
  await cdp().send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, id: 2 }],
  })
  await sleep(30)
  await cdp().send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  })
  await sleep(60)
}

async function mouseClick(element: Element): Promise<void> {
  const { x, y } = centerPoint(element)
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    clickCount: 1,
    x,
    y,
  })
  await sleep(20)
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    x,
    y,
  })
  await sleep(60)
}

async function syntheticMouseMove(element: Element): Promise<void> {
  const { x, y } = centerPoint(element)
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
  })
  await sleep(40)
}

const SAMPLE_DM: DM = {
  id: "dm_mobile_1",
  userId: "u_alice",
  name: "Alice",
  discriminator: "0042",
  avatar: "A",
  avatarVersion: 0,
  status: "online",
  preview: "",
  unread: false,
  pinnedAt: null,
}

describe("Mobile coarse-pointer touch popups (real Chromium)", () => {
  it("keeps DM row context menu open after 600ms and >1000ms holds without click-through and activates Pin to top on first tap", async () => {
    expect(window.matchMedia("(pointer: coarse)").matches).toBe(true)
    expect(window.matchMedia("(hover: hover) and (pointer: fine)").matches).toBe(false)

    const onPickDm = vi.fn()
    const onTogglePinDm = vi.fn()

    mountTouchApp(
      <div className="flex h-150 w-72 flex-col bg-sidebar">
        <DmSidebar
          dms={[SAMPLE_DM]}
          activeDm={null}
          onPickDm={onPickDm}
          onShowFriends={() => {}}
          onTogglePinDm={onTogglePinDm}
        />
      </div>,
    )

    const dmRow = await waitForSelector(`[data-testid="${tid.dmRow(SAMPLE_DM.id)}"]`)

    // Standard long-press (~600ms): finger lift keeps menu open and does not open DM.
    await touchLongPress(dmRow, 620)
    const pinItem1 = await waitForSelector('[data-slot="context-menu-item"]')
    expect(pinItem1.textContent).toContain("Pin to top")
    expect(onPickDm).not.toHaveBeenCalled()

    // First single tap activates Pin to top immediately and closes menu.
    await touchTap(pinItem1)
    await waitForSelectorGone('[data-slot="context-menu-content"]')
    expect(onTogglePinDm).toHaveBeenCalledTimes(1)
    expect(onPickDm).not.toHaveBeenCalled()

    // Extended long-press (>= 1050ms): finger lift still keeps menu open without self-dismissing.
    await touchLongPress(dmRow, 1080)
    const pinItem2 = await waitForSelector('[data-slot="context-menu-item"]')
    expect(pinItem2.textContent).toContain("Pin to top")
    expect(onPickDm).not.toHaveBeenCalled()

    await touchTap(pinItem2)
    await waitForSelectorGone('[data-slot="context-menu-content"]')
    expect(onTogglePinDm).toHaveBeenCalledTimes(2)
    expect(onPickDm).not.toHaveBeenCalled()
  })

  it("gives ContextMenu, DropdownMenu, and Select items coarse pointer cursor/touch-action, ignores synthetic mousemove hover highlight, and activates on first tap", async () => {
    const onContextAction = vi.fn()
    const onDropdownAction = vi.fn()
    const onSelectChange = vi.fn()

    function PopupMatrix() {
      const [selected, setSelected] = useState("a")
      return (
        <div className="flex flex-col gap-6 p-6">
          <ContextMenu>
            <ContextMenuTrigger
              render={
                <button
                  type="button"
                  data-testid="generic-ctx-trigger"
                  className="h-12 w-full rounded-md border bg-card px-4 text-left text-sm"
                >
                  Long-press target
                </button>
              }
            />
            <ContextMenuContent>
              <ContextMenuItem data-testid="generic-ctx-item" onClick={onContextAction}>
                Context action
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  data-testid="generic-dd-trigger"
                  className="h-12 w-full rounded-md border bg-card px-4 text-left text-sm"
                >
                  Open dropdown
                </button>
              }
            />
            <DropdownMenuContent>
              <DropdownMenuItem data-testid="generic-dd-item" onClick={onDropdownAction}>
                Dropdown action
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Select
            value={selected}
            onValueChange={(next) => {
              if (next) {
                setSelected(next)
                onSelectChange(next)
              }
            }}
          >
            <SelectTrigger data-testid="generic-select-trigger" className="h-12 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem data-testid="generic-select-a" value="a">
                Option A
              </SelectItem>
              <SelectItem data-testid="generic-select-b" value="b">
                Option B
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      )
    }

    mountTouchApp(<PopupMatrix />)

    // 1. ContextMenu item checks
    const ctxTrigger = await waitForSelector('[data-testid="generic-ctx-trigger"]')
    await touchLongPress(ctxTrigger, 620)
    const ctxItem = await waitForSelector('[data-testid="generic-ctx-item"]')
    const ctxStyle = getComputedStyle(ctxItem)
    expect(ctxStyle.cursor).toBe("pointer")
    expect(ctxStyle.touchAction).toBe("manipulation")
    await syntheticMouseMove(ctxItem)
    expect(ctxItem.hasAttribute("data-highlighted")).toBe(false)
    await touchTap(ctxItem)
    await waitForSelectorGone('[data-slot="context-menu-content"]')
    expect(onContextAction).toHaveBeenCalledTimes(1)

    // 2. DropdownMenu item checks
    const ddTrigger = await waitForSelector('[data-testid="generic-dd-trigger"]')
    await touchTap(ddTrigger)
    const ddItem = await waitForSelector('[data-testid="generic-dd-item"]')
    const ddStyle = getComputedStyle(ddItem)
    expect(ddStyle.cursor).toBe("pointer")
    expect(ddStyle.touchAction).toBe("manipulation")
    await syntheticMouseMove(ddItem)
    expect(ddItem.hasAttribute("data-highlighted")).toBe(false)
    await touchTap(ddItem)
    await waitForSelectorGone('[data-slot="dropdown-menu-content"]')
    expect(onDropdownAction).toHaveBeenCalledTimes(1)

    // 3. Select item checks
    const selectTrigger = await waitForSelector('[data-testid="generic-select-trigger"]')
    await touchTap(selectTrigger)
    const optionB = await waitForSelector('[data-testid="generic-select-b"]')
    const selectStyle = getComputedStyle(optionB)
    expect(selectStyle.cursor).toBe("pointer")
    expect(selectStyle.touchAction).toBe("manipulation")
    await syntheticMouseMove(optionB)
    expect(optionB.hasAttribute("data-highlighted")).toBe(false)
    await touchTap(optionB)
    await waitForSelectorGone('[data-slot="select-content"][data-open]')
    expect(onSelectChange).toHaveBeenCalledWith("b")
  })

  it("prevents click-through on elevated z-20 surfaces when lifting finger or tapping outside an open ContextMenu", async () => {
    const onRowClick = vi.fn()
    const onOutsideClick = vi.fn()

    mountTouchApp(
      <div className="fixed inset-0 z-20 flex flex-col gap-6 bg-background p-6">
        <ContextMenu>
          <ContextMenuTrigger
            render={
              <button
                type="button"
                data-testid="elevated-row"
                onClick={onRowClick}
                className="h-14 w-full rounded-md border bg-card px-4 text-left text-sm"
              >
                Elevated forum card
              </button>
            }
          />
          <ContextMenuContent>
            <ContextMenuItem>Pin post</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>

        <button
          type="button"
          data-testid="elevated-outside-button"
          onClick={onOutsideClick}
          className="mt-40 h-14 w-full rounded-md border bg-card px-4 text-left text-sm"
        >
          Underlying z-20 button
        </button>
      </div>,
    )

    const row = await waitForSelector('[data-testid="elevated-row"]')
    const outsideButton = await waitForSelector('[data-testid="elevated-outside-button"]')

    await touchLongPress(row, 650)
    await waitForSelector('[data-slot="context-menu-content"]')
    const backdrop = await waitForSelector('[data-slot="context-menu-backdrop"]')
    expect(getComputedStyle(backdrop).zIndex).toBe("70")
    expect(onRowClick).not.toHaveBeenCalled()

    // Wait past Base UI's 500ms post-open outside-press grace period for touch-opened ContextMenus.
    await sleep(450)

    // Outside tap over the z-20 button should dismiss only the context menu without clicking through.
    await touchTap(outsideButton)
    await waitForSelectorGone('[data-slot="context-menu-content"]')
    expect(onOutsideClick).not.toHaveBeenCalled()
    expect(onRowClick).not.toHaveBeenCalled()
  })

  it("omits hover X on mobile touch in ChannelSidebar and leaves a thread/post via 620ms long-press popup on first tap", async () => {
    const onSelectThread = vi.fn()
    const onLeaveThread = vi.fn()
    const onTogglePinThread = vi.fn()
    const sampleThread = {
      id: "post_mobile_leave_1",
      parentChannelId: "ch_forum_1",
      parentMessageId: "op_1",
      title: "Mobile long-press post",
      activityAt: "2026-12-10T10:00:00.000Z",
      expiresAt: "2026-12-13T10:00:00.000Z",
      pinnedAt: null,
      unread: false,
    }

    function MobileChannelSidebarHarness() {
      const tree = useChannelTree([
        {
          id: "cat_main",
          name: "Workspace",
          channels: [
            { id: "ch_forum_1", name: "product-rfc", type: "forum", active: false, unread: false },
          ],
        },
      ])
      return (
        <div className="flex h-150 w-72 flex-col bg-sidebar">
          <ChannelSidebar
            tree={tree}
            serverName="Acme Studio"
            activeChannel="ch_forum_1"
            setActiveChannel={() => {}}
            isAdmin
            forumThreadsByParent={{ ch_forum_1: [sampleThread] }}
            onSelectForumThread={onSelectThread}
            onTogglePinThread={onTogglePinThread}
            onLeaveThread={onLeaveThread}
          />
        </div>
      )
    }

    mountTouchApp(<MobileChannelSidebarHarness />)

    const threadRow = await waitForSelector(`[data-testid="${tid.forumSidebarThread(sampleThread.id)}"]`)
    expect(document.querySelector(`[data-testid="${tid.forumSidebarThreadLeave(sampleThread.id)}"]`)).toBeNull()

    await touchLongPress(threadRow, 620)
    const leaveItem = await waitForSelector(`[data-testid="${tid.forumSidebarThreadLeaveMenuItem(sampleThread.id)}"]`)
    expect(leaveItem.textContent).toContain("Leave")
    expect(onSelectThread).not.toHaveBeenCalled()

    await touchTap(leaveItem)
    await waitForSelectorGone('[data-slot="context-menu-content"]')
    expect(onLeaveThread).toHaveBeenCalledTimes(1)
    expect(onLeaveThread).toHaveBeenCalledWith(sampleThread)
    expect(onSelectThread).not.toHaveBeenCalled()
  })

  it("allows right-swipe back from a populated ForumView post card while preserving tap, vertical scroll, and long-press Pin", async () => {
    const samplePosts: ForumThread[] = Array.from({ length: 12 }, (_, index) => ({
      id: `post_mobile_${index + 1}`,
      name: `Forum post ${index + 1}`,
      messageCount: index + 2,
      lastMessageAt: "2026-12-10T10:00:00.000Z",
      parent: { authorName: "Alice", text: `Root ${index + 1}` },
      authorId: "u_alice",
      authorAvatar: "A",
      authorAvatarVersion: 0,
      openerMessageId: `op_${index + 1}`,
      tags: ["bug"],
      preview: `Preview body for post ${index + 1} with enough copy to fill a realistic card`,
      participants: [{ id: "u_alice", name: "Alice", avatar: "A", avatarVersion: 0 }],
      participantCount: 1,
      parentSeq: index + 1,
      pinnedAt: null,
    }))

    const onOpenPost = vi.fn()
    const onTogglePinPost = vi.fn()
    const onSwipeBack = vi.fn()

    function MobileForumSwipeHarness() {
      const [open, setOpen] = useState(true)
      return (
        <div className="relative h-211 w-97.5 overflow-hidden bg-background">
          <SwipeRoot
            kind="page"
            open={open}
            onOpenChange={(next) => {
              onSwipeBack(next)
              setOpen(next)
            }}
          >
            <SwipePortal inline keepMounted>
              <SwipeViewport
                data-testid="forum-page-viewport"
                className="fixed inset-0 z-20 flex min-h-0 flex-1"
              >
                <SwipePopup
                  data-testid="forum-page-popup"
                  data-slot="mobile-page"
                  className="flex h-full w-full min-w-0 flex-col bg-background outline-none"
                >
                  <SwipeTitle className="sr-only">Forum</SwipeTitle>
                  <header className="flex h-12 shrink-0 items-center border-b px-4 text-sm font-semibold">
                    product-rfc
                  </header>
                  <main className="flex min-h-0 min-w-0 flex-1 flex-col">
                    <ForumView
                      forumChannelId="ch_forum_mobile"
                      members={[]}
                      posts={samplePosts}
                      tag="All"
                      tagsKnown
                      availableTags={["bug"]}
                      onTagChange={() => {}}
                      onOpenPost={onOpenPost}
                      onTogglePinPost={onTogglePinPost}
                    />
                  </main>
                </SwipePopup>
              </SwipeViewport>
            </SwipePortal>
          </SwipeRoot>
        </div>
      )
    }

    async function touchDrag(
      points: Array<{ x: number; y: number; waitMs?: number }>,
      id = 10,
    ) {
      const first = points[0]!
      await cdp().send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: first.x, y: first.y, id }],
      })
      for (const point of points.slice(1)) {
        if (point.waitMs) await sleep(point.waitMs)
        await cdp().send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: point.x, y: point.y, id }],
        })
      }
      await cdp().send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      })
      await sleep(80)
    }

    mountTouchApp(<MobileForumSwipeHarness />)

    const firstCard = await waitForSelector(`[data-testid="${tid.forumThreadCard("post_mobile_1")}"]`)
    const listScroller = await waitForSelector<HTMLElement>(`[data-testid="${tid.forumPostList}"]`)
    const popup = await waitForSelector<HTMLElement>('[data-testid="forum-page-popup"]')
    const cardRect = firstCard.getBoundingClientRect()
    const cardY = Math.round(cardRect.top + cardRect.height / 2)

    // 1. Short tap on a forum post card still opens the post.
    await touchTapPoint(Math.round(cardRect.left + 120), cardY)
    expect(onOpenPost).toHaveBeenCalledWith("post_mobile_1")
    onOpenPost.mockClear()

    // 2. Vertical drag on the post list scrolls vertically without triggering horizontal swipe-back.
    await touchDrag([
      { x: 40, y: cardY + 240 },
      { x: 40, y: cardY + 180, waitMs: 25 },
      { x: 40, y: cardY + 80, waitMs: 25 },
      { x: 40, y: cardY + 20, waitMs: 25 },
    ], 11)
    expect(listScroller.scrollTop).toBeGreaterThan(0)
    expect(onSwipeBack).not.toHaveBeenCalled()
    expect(popup.hasAttribute("data-swiping")).toBe(false)
    listScroller.scrollTop = 0
    await sleep(40)

    // 3. Long-press on a post card inside the left swipe strip opens Pin to top without click-through,
    //    and moving afterward while menu is open does not drag the page behind it.
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 36, y: cardY, id: 12 }],
    })
    await sleep(620)
    const pinItem = await waitForSelector('[data-slot="context-menu-item"]')
    expect(pinItem.textContent).toContain("Pin to top")
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 160, y: cardY, id: 12 }],
    })
    await sleep(30)
    expect(popup.hasAttribute("data-swiping")).toBe(false)
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    })
    await sleep(60)
    expect(onOpenPost).not.toHaveBeenCalled()
    await touchTap(pinItem)
    await waitForSelectorGone('[data-slot="context-menu-content"]')
    expect(onTogglePinPost).toHaveBeenCalledTimes(1)
    expect(onOpenPost).not.toHaveBeenCalled()
    expect(onSwipeBack).not.toHaveBeenCalled()

    // 4. Slow right-swipe (> 550ms) from the left edge of a forum post card drags the page and
    //    dismisses back WITHOUT firing the Pin context menu or opening the post.
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 32, y: cardY, id: 13 }],
    })
    await sleep(25)
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 42, y: cardY, id: 13 }],
    })
    await sleep(25)
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 56, y: cardY, id: 13 }],
    })
    await sleep(25)
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 140, y: cardY, id: 13 }],
    })
    expect(popup.hasAttribute("data-swiping")).toBe(true)
    const midMatrix = new DOMMatrixReadOnly(getComputedStyle(popup).transform)
    expect(midMatrix.m41).toBeGreaterThan(50)
    await sleep(560)
    expect(document.querySelector('[data-slot="context-menu-content"]')).toBeNull()
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 350, y: cardY, id: 13 }],
    })
    await sleep(25)
    await cdp().send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    })
    await sleep(120)
    expect(onSwipeBack).toHaveBeenCalledWith(false)
    expect(onOpenPost).not.toHaveBeenCalled()
    expect(document.querySelector('[data-slot="context-menu-content"]')).toBeNull()
  })

  it("swallows outside touch taps and mouse clicks over elevated z-20 targets when dismissing a Popover, while keeping trigger toggle and inside clicks working", async () => {
    const onOutsideClick = vi.fn()
    const onSelectItem = vi.fn()

    function PopoverOutsideHarness() {
      const [open, setOpen] = useState(false)
      return (
        <div className="fixed inset-0 z-20 flex flex-col justify-between bg-background p-6">
          <button
            type="button"
            data-testid="popover-elevated-outside"
            onClick={onOutsideClick}
            className="h-14 w-full rounded-md border bg-card px-4 text-left text-sm"
          >
            Elevated channel link
          </button>

          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-testid="popover-toggle-trigger"
                  className="h-12 w-full rounded-md border bg-card px-4 text-left text-sm"
                >
                  Open memes
                </button>
              }
            />
            <PopoverContent side="top" align="end" data-testid="popover-dismiss-panel" className="w-64 p-2">
              <button
                type="button"
                data-testid="popover-inside-item"
                onClick={() => {
                  onSelectItem()
                  setOpen(false)
                }}
                className="h-10 w-full rounded-md px-3 text-left text-sm"
              >
                Pick sticker
              </button>
            </PopoverContent>
          </Popover>
        </div>
      )
    }

    mountTouchApp(<PopoverOutsideHarness />)

    const trigger = await waitForSelector('[data-testid="popover-toggle-trigger"]')
    const outsideButton = await waitForSelector('[data-testid="popover-elevated-outside"]')

    // 1. Mobile touch tap outside closes Popover WITHOUT clicking through to elevated z-20 button.
    await touchTap(trigger)
    await waitForSelector('[data-testid="popover-dismiss-panel"]')
    await touchTap(outsideButton)
    await waitForSelectorGone('[data-testid="popover-dismiss-panel"]')
    expect(onOutsideClick).not.toHaveBeenCalled()

    // Subsequent touch tap reaches the outside button normally.
    await touchTap(outsideButton)
    expect(onOutsideClick).toHaveBeenCalledTimes(1)

    // 2. Desktop mouse click outside also closes Popover WITHOUT clicking through.
    await mouseClick(trigger)
    await waitForSelector('[data-testid="popover-dismiss-panel"]')
    await mouseClick(outsideButton)
    await waitForSelectorGone('[data-testid="popover-dismiss-panel"]')
    expect(onOutsideClick).toHaveBeenCalledTimes(1)

    // 3. Clicking own trigger toggles closed cleanly without reopening.
    await touchTap(trigger)
    await waitForSelector('[data-testid="popover-dismiss-panel"]')
    await touchTap(trigger)
    await waitForSelectorGone('[data-testid="popover-dismiss-panel"]')

    // 4. Inside item tap activates and closes cleanly.
    await touchTap(trigger)
    const insideItem = await waitForSelector('[data-testid="popover-inside-item"]')
    await touchTap(insideItem)
    await waitForSelectorGone('[data-testid="popover-dismiss-panel"]')
    expect(onSelectItem).toHaveBeenCalledTimes(1)
  })
})

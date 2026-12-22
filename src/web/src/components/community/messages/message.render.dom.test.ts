import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest"
import React from "react"
import { act, fireEvent, screen, waitFor, within, type RenderResult } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createMessageMenuPointAnchor,
  Message,
  messageCanShare,
  messageEventBelongsToRow,
  messageLinkClickUsesMenu,
  messageLinkPointerType,
  selectionBelongsToRow,
  shouldAdoptDesktopMenuInput,
  shouldActivateMessageOverlays,
  shouldSuppressTouchMenuOpen,
} from "./message"
import type { RenderMsg } from "@/lib/community/models/message"
import { MessageOverlayHostProvider } from "./message-overlay-host"
import { preloadMessageRichBlocks } from "./message-rich-blocks-lazy"
import { tid } from "@/lib/community/testids"

vi.mock("./message-rich-blocks-bundle", async () => ({
  WorkTurnBlocks: (await import("../work/work-turn-blocks")).WorkTurnBlocks,
  BotTriggerRequestCard: (await import("../social/bot-trigger-request-card")).BotTriggerRequestCard,
  LiveEmailSendApprovalCard: (await import("../social/email-send-approval-card")).LiveEmailSendApprovalCard,
}))

beforeAll(async () => {
  await preloadMessageRichBlocks()
})

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityProfile: (userId: string | null | undefined) => userId === "u1"
    ? { userId, name: "Alice", discriminator: "", avatar: "A", avatarVersion: 0 }
    : userId === "bot-1"
      ? { userId, name: "Maia", discriminator: "0001", avatar: "M", avatarVersion: 0, kind: "bot", ownerUserId: "u1" }
      : userId === "u_photo"
        ? { userId, name: "Bob", discriminator: "", avatar: "https://cdn.example.test/bob.png", avatarVersion: 1 }
        : undefined,
  useCanonicalCommunityIdentity: (userId: string | null | undefined) => userId === "u1"
    ? { userId, name: "Alice", discriminator: "", avatar: "A", avatarVersion: 0 }
    : userId === "bot-1"
      ? { userId, name: "Maia", discriminator: "0001", avatar: "M", avatarVersion: 0, kind: "bot", ownerUserId: "u1" }
      : userId === "u_photo"
        ? { userId, name: "Bob", discriminator: "", avatar: "https://cdn.example.test/bob.png", avatarVersion: 1 }
        : undefined,
}))
vi.mock("./emoji-picker-interactive", async () => {
  const ReactModule = await import("react")
  return { default: ({ onPick }: { onPick: (emoji: string) => void }) =>
    ReactModule.createElement("button", { onClick: () => onPick("🎉") }, "Pick celebration") }
})
vi.mock("@/hooks/community/use-reaction-details", () => ({
  useReactionDetails: () => ({ data: { actors: [] }, isLoading: false }),
}))
vi.mock("@/components/ui/number-ticker", () => ({
  NumberTicker: ({ value }: { value: string | number }) => React.createElement("span", null, value),
}))

vi.mock("@/components/community/social/community-invite-card", () => ({
  CommunityInviteCard: ({ token, perspective }: { token: string; perspective: "sender" | "recipient" | "neutral" }) => React.createElement("output", { "data-testid": "invite-perspective" }, `${token}:${perspective}`),
}))

type MessageProps = Parameters<typeof Message>[0]
let queryClient: QueryClient
const views = new Set<RenderResult>()
const restoreProperties: Array<() => void> = []
function replaceProperty(target: object, key: PropertyKey, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, { configurable: true, value })
  restoreProperties.push(() => {
    if (original) Object.defineProperty(target, key, original)
    else Reflect.deleteProperty(target, key)
  })
}
function rtlRender(tree: React.ReactNode) {
  const view = renderCommunity(tree)
  views.add(view)
  return view
}
function baseMsg(over: Partial<RenderMsg> = {}): RenderMsg {
  return { id: "m1", type: "chat", authorId: "u1", authorName: "Alice", content: "hello", createdAt: new Date(0).toISOString(), grouped: false, ...over }
}
function makeTree(props: MessageProps) {
  return React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(Message, props))
}
function mount(props: Partial<MessageProps> = {}) {
  return rtlRender(makeTree({ m: baseMsg(), onOpenThread: vi.fn(), ...props }))
}
function row(view: RenderResult): HTMLElement {
  const result = view.container.querySelector<HTMLElement>("[data-page-swipe-reply-row]")
  if (!result) throw new Error("Expected the actual message row")
  return result
}
function body(view: RenderResult): HTMLElement {
  const result = view.container.querySelector<HTMLElement>("[data-community-message-body]")
  if (!result) throw new Error("Expected the visible message body")
  return result
}
function activate(view: RenderResult) {
  fireEvent.pointerEnter(row(view), { pointerType: "mouse" })
}
async function contextMenu(view: RenderResult, target: Element = body(view)) {
  activate(view)
  fireEvent.contextMenu(target, { button: 2 })
  await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
  return screen.getByRole("menu")
}
async function touchMenu(view: RenderResult, target: Element = body(view), point = { clientX: 271, clientY: 603 }) {
  fireEvent.pointerDown(target, { pointerType: "touch", pointerId: 17, button: 0, ...point })
  fireEvent.touchStart(target)
  fireEvent.touchEnd(target)
  fireEvent.click(target, { button: 0, ...point })
  await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
  return screen.getByRole("menu")
}
async function closeMenu() {
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
}
function swipe(view: RenderResult, delta = { x: -68, y: 2 }) {
  const target = body(view)
  const capture = vi.fn()
  Object.defineProperty(row(view), "setPointerCapture", { configurable: true, value: capture })
  fireEvent.pointerDown(target, { pointerType: "touch", pointerId: 1, clientX: 80, clientY: 100 })
  fireEvent.pointerMove(target, { pointerType: "touch", pointerId: 1, clientX: 80 + delta.x, clientY: 100 + delta.y })
  fireEvent.pointerUp(target, { pointerType: "touch", pointerId: 1, clientX: 80 + delta.x, clientY: 100 + delta.y })
  return capture
}
function selectText(target: Element, substring?: string) {
  const selection = window.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(target)
  if (substring) {
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
    const nodes: Node[] = []
    while (walker.nextNode()) nodes.push(walker.currentNode)
    const text = nodes.map(node => node.textContent).join("")
    const start = text.indexOf(substring)
    if (start < 0) throw new Error("The intended visible selection is missing")
    let offset = 0, started = false
    for (const node of nodes) {
      const length = node.textContent?.length ?? 0
      if (!started && start < offset + length) {
        range.setStart(node, start - offset)
        started = true
      }
      if (started && start + substring.length <= offset + length) {
        range.setEnd(node, start + substring.length - offset)
        break
      }
      offset += length
    }
  }
  selection.removeAllRanges()
  selection.addRange(range)
  return selection
}
function reactionGroup(view: RenderResult) {
  return view.getByTestId(tid.reactionGroup("m1"))
}
function addReaction(view: RenderResult) {
  return within(reactionGroup(view)).getByRole("button", { name: "Add reaction", exact: true })
}
function holdReaction(view: RenderResult, emoji: string) {
  fireEvent.pointerDown(view.getByTestId(tid.reactionChip("m1", emoji)), { pointerType: "touch", clientX: 20, clientY: 20 })
  act(() => vi.advanceTimersByTime(450))
  return screen.getByRole("dialog")
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} })
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} })
})
afterEach(async () => {
  for (const view of views) view.unmount()
  views.clear()
  queryClient.clear()
  window.getSelection()?.removeAllRanges()
  await act(async () => { await Promise.resolve() })
  vi.useRealTimers()
  for (const restore of restoreProperties.splice(0).reverse()) restore()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const secondHref = "https://example.com/second/path?from=message&mode=full#details"
const insideAnchor = {} as Node
const insideFocus = {} as Node
const outside = {} as Node
const rowElement = { contains: (node: Node | null) => node === insideAnchor || node === insideFocus }

describe("Message author line", () => {

  it.each([false, true])("keeps selection local while grouped is %s", (grouped) => {
    const onToggleSelect = vi.fn()
    const view = rtlRender(makeTree({
      m: baseMsg({ grouped }),
      selectMode: true,
      selected: true,
      onToggleSelect,
    }))
    expect(view.container.querySelectorAll("[data-message-author-line]")).toHaveLength(grouped ? 0 : 1)
    const checkboxes = view.container.querySelectorAll('[data-message-selection-checkbox][data-slot="checkbox"]')
    expect(checkboxes).toHaveLength(1)
    expect(checkboxes[0]).toHaveAttribute("data-checked")
    fireEvent.click(view.getByText("hello"))
    expect(onToggleSelect).toHaveBeenCalledOnce()
  })


})

describe("Message memo comparator", () => {
  it("updates invite perspective when only the author or viewer changes", () => {
    const props = { m: baseMsg({ content: "/c/invite/token123" }), viewerUserId: "u1", onOpenThread: vi.fn() }
    const view = rtlRender(makeTree(props))
    expect(view.getByTestId("invite-perspective")).toHaveTextContent("token123:sender")
    const otherAuthor = { ...props, m: { ...props.m, authorId: "u2" } }
    view.rerender(makeTree(otherAuthor))
    expect(view.getByTestId("invite-perspective")).toHaveTextContent("token123:recipient")
    view.rerender(makeTree({ ...otherAuthor, viewerUserId: "u2" }))
    expect(view.getByTestId("invite-perspective")).toHaveTextContent("token123:sender")
    view.rerender(makeTree({ ...otherAuthor, viewerUserId: undefined }))
    expect(view.getByTestId("invite-perspective")).toHaveTextContent("token123:neutral")
  })

  it.each(["denied", "waiting"] as const)("updates an approval-only message to %s with stable row props", (state) => {
    const approval: NonNullable<RenderMsg["approval"]> = {
      friendshipId: "friendship", status: "pending", waitingOn: "you",
      otherProfile: { id: "u1", name: "Alice", discriminator: "0001", image: null, avatarVersion: 0 },
      botProfile: { id: "bot", name: "Bot", discriminator: "0002", image: null, avatarVersion: 0 },
    }
    const message = baseMsg({ content: "", approval })
    const props = { m: message, onOpenThread: vi.fn() }
    const view = rtlRender(makeTree(props))
    expect(view.getByRole("button", { name: "Approve", exact: true })).toBeVisible()
    expect(view.getByRole("button", { name: "Deny", exact: true })).toBeVisible()
    const nextApproval = state === "denied" ? { ...approval, status: "denied" as const, waitingOn: null }
      : { ...approval, waitingOn: "other-owner" as const, waitingOnProfile: approval.otherProfile }
    view.rerender(makeTree({ ...props, m: { ...message, approval: nextApproval } }))
    expect(view.queryByRole("button", { name: "Approve", exact: true })).toBeNull()
    expect(view.queryByRole("button", { name: "Deny", exact: true })).toBeNull()
    if (state === "denied") expect(view.getByText("Denied", { exact: true })).toBeVisible()
    else expect(view.getByText(/waiting for/i)).toBeVisible()
  })


  it.each([true, false])("selects an external-link message without navigating (hover: %s)", async (hoverCapable) => {
    const onToggleSelect = vi.fn()
    const view = rtlRender(makeTree({
      m: baseMsg({ content: "https://example.com/selection" }),
      onOpenThread: vi.fn(), onEnterSelect: vi.fn(), onToggleSelect,
      hoverCapable, selectMode: true, selected: true,
    }))
    const link = await view.findByRole("link", { name: "Link: https://example.com/selection" })
    const click = new MouseEvent("click", { bubbles: true, cancelable: true })
    act(() => { link.dispatchEvent(click) })
    expect(click.defaultPrevented).toBe(true)
    expect(onToggleSelect).toHaveBeenCalledOnce()
  })


  it.each([true, false])("preserves the activated live avatar through share selection (hover: %s)", (hoverCapable) => {
    const props = { m: baseMsg(), onOpenThread: vi.fn(), onEnterSelect: vi.fn(), hoverCapable }
    const view = rtlRender(makeTree(props))
    if (hoverCapable) {
      fireEvent.pointerEnter(row(view), { pointerType: "mouse" })
    }
    const avatar = view.container.querySelector("[data-avatar-kind]")
    expect(avatar).not.toBeNull()
    view.rerender(makeTree({ ...props, selectMode: true, selected: true }))
    expect(view.container.querySelector("[data-avatar-kind]")).toBe(avatar)
    view.rerender(makeTree({ ...props, selectMode: false }))
    expect(view.container.querySelector("[data-avatar-kind]")).toBe(avatar)
  })


  it("keeps an inactive desktop row stable with disabled menus while selecting", async () => {
    const props = { m: baseMsg(), onOpenThread: vi.fn(), onEnterSelect: vi.fn(), hoverCapable: true }
    const view = rtlRender(makeTree(props))
    const avatar = view.container.querySelector("[data-avatar-kind]")
    const originalRow = row(view)
    expect(screen.queryByRole("menu")).toBeNull()
    view.rerender(makeTree({ ...props, selectMode: true }))
    fireEvent.pointerEnter(row(view), { pointerType: "mouse" })
    fireEvent.pointerDown(body(view), { pointerType: "touch" })
    fireEvent.focus(row(view))
    fireEvent.keyDown(row(view), { key: "F10", shiftKey: true })
    fireEvent.contextMenu(body(view), { button: 2 })
    expect(row(view)).toBe(originalRow)
    expect(view.container.querySelector("[data-avatar-kind]")).toBe(avatar)
    expect(screen.queryByRole("menu")).toBeNull()
    view.rerender(makeTree(props))
    await contextMenu(view)
    expect(screen.getByRole("menuitem", { name: "Share Messages", exact: true })).toBeVisible()
    expect(row(view)).toBe(originalRow)
    expect(view.container.querySelector("[data-avatar-kind]")).toBe(avatar)
  })


  it("keeps the precise deleted-user fallback for unresolved live authors", () => {
    const view = mount({ m: baseMsg({ authorId: "unresolved", authorName: "Static fixture name" }) })
    expect(view.getByRole("button", { name: "Deleted user", exact: true })).toBeVisible()
    expect(view.queryByText("Static fixture name")).toBeNull()
  })


  it("bails out when compared fields are unchanged despite a fresh `m` clone", () => {
    const resolveUserName = vi.fn((id: string) => id)
    const props = { m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }), resolveUserName, onOpenThread: vi.fn(), onReply: vi.fn(), onToggleReaction: vi.fn() }
    const view = rtlRender(makeTree(props))
    expect(view.getByTestId(tid.reactionChip("m1", "👍"))).toHaveAttribute("aria-pressed", "false")
    expect(resolveUserName).not.toHaveBeenCalled()
    fireEvent.pointerEnter(row(view), { pointerType: "mouse" })
    const initial = resolveUserName.mock.calls.length
    expect(initial).toBeGreaterThan(0)
    view.rerender(makeTree({ ...props, m: { ...props.m } }))
    expect(resolveUserName.mock.calls.length).toBe(initial)
  })


  it("re-renders when content changes (edit)", () => {
    const props = { m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }), resolveUserName: vi.fn((id: string) => id), onOpenThread: vi.fn() }
    const view = rtlRender(makeTree(props))
    expect(body(view)).toHaveTextContent(/^hello$/)
    view.rerender(makeTree({ ...props, m: { ...props.m, content: "edited" } }))
    expect(body(view)).toHaveTextContent(/^edited$/)
    expect(within(body(view)).queryByText("hello", { exact: true })).toBeNull()
  })


  it("re-renders when reactions change", () => {
    const props = { m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }), onOpenThread: vi.fn() }
    const view = rtlRender(makeTree(props))
    const chip = () => view.getByTestId(tid.reactionChip("m1", "👍"))
    expect(chip()).toHaveAccessibleName("👍, 1 reaction, you have not reacted. Press to toggle")
    expect(chip()).toHaveAttribute("aria-pressed", "false")
    view.rerender(makeTree({ ...props, m: { ...props.m, reactions: [{ emoji: "👍", count: 2, me: true, userIds: ["u2", "u3"] }] } }))
    expect(chip()).toHaveAccessibleName("👍, 2 reactions, you reacted. Press to toggle")
    expect(chip()).toHaveAttribute("aria-pressed", "true")
  })


})

describe("Message visible reply body", () => {

  it("reuses the shared pending quote and preserves its jump when the real reference arrives", () => {
    const onJumpReply = vi.fn()
    const props = { onOpenThread: vi.fn(), onJumpReply, m: baseMsg({ replyTo: { id: "prior", authorName: "Bob", text: "", loading: true } }) }
    const view = mount(props)
    const button = view.getByRole("button", { name: "Show original message", exact: true })
    const reserved = getComputedStyle(button).height
    expect(view.getByRole("status", { name: "Loading quoted message" })).toBeVisible()
    expect(button.querySelector("[data-msg-id]")).toBeNull()
    fireEvent.click(button)
    expect(onJumpReply).toHaveBeenCalledTimes(1)
    view.rerender(makeTree({ ...props, m: baseMsg({ replyTo: { id: "prior", authorName: "Bob", text: "Loading message…", loading: false } }) }))
    expect(view.getByRole("button", { name: "Show original message: @Bob Loading message…", exact: true })).toBe(button)
    expect(getComputedStyle(button).height).toBe(reserved)
    expect(view.getByText("Loading message…")).toBeVisible()
    expect(view.queryByRole("status", { name: "Loading quoted message" })).toBeNull()
    fireEvent.click(button)
    expect(onJumpReply).toHaveBeenCalledTimes(2)
  })

  it("keeps the reply header and renders the full visible Markdown body", () => {
    const onJumpReply = vi.fn()
    const view = mount({ onJumpReply, m: baseMsg({ content: "@Bob Smith\n**visible** body", replyTo: { id: "prior", authorName: "Bob Smith", text: "original" } }) })
    expect(body(view)).toHaveTextContent("@Bob Smith")
    expect(within(body(view)).getByText("visible", { exact: true })).toBeVisible()
    expect(body(view)).toHaveTextContent("body")
    expect(body(view)).not.toHaveTextContent("**visible**")
    const replyPreview = view.getByRole("button", { name: "Show original message: @Bob Smith original", exact: true })
    expect(replyPreview).toHaveTextContent("@Bob Smith original")
    fireEvent.click(replyPreview)
    expect(onJumpReply).toHaveBeenCalledTimes(1)
  })


  it("keeps both different leading mentions and prefix-only reply text shareable", () => {
    const view = mount({ m: baseMsg({ content: "@Carol\nhello", replyTo: { id: "prior", authorName: "Bob", text: "original" } }) })
    expect(body(view)).toHaveTextContent("@Carol")
    expect(messageCanShare(baseMsg({ content: "@Bob\n", replyTo: { id: "prior", authorName: "Bob", text: "original" } }))).toBe(true)
  })


})

describe("Message embed links", () => {

  it("omits empty title and field blocks while retaining populated preview fields", () => {
    const props = { m: baseMsg({ embeds: [{ title: "", desc: "Preview summary", fields: [] }] }), onOpenThread: vi.fn() }
    const view = rtlRender(makeTree(props))
    expect(view.getByRole("article")).toHaveTextContent(/^Preview summary$/)
    view.rerender(makeTree({ ...props, m: baseMsg({ embeds: [{ title: "", desc: "Preview summary", fields: [{ name: "Status", value: "Ready" }] }] }) }))
    expect(within(view.getByRole("article")).getByText("Status", { exact: true })).toBeVisible()
    expect(within(view.getByRole("article")).getByText("Ready", { exact: true })).toBeVisible()
  })


  it("routes author and title URLs through the shared external-link anchor", () => {
    const view = mount({ m: baseMsg({ embeds: [{ title: "Example story", url: "https://example.com/story?from=embed", author: { name: "Example author", url: "https://example.com/author" } }] }) })
    const links = within(view.getByRole("article")).getAllByRole("link")
    expect(links).toHaveLength(2)
    expect(view.getByRole("link", { name: "Example author", exact: true })).toHaveAttribute("href", "https://example.com/author")
    expect(view.getByRole("link", { name: "Example story", exact: true })).toHaveAttribute("href", "https://example.com/story?from=embed")
    for (const link of links) {
      expect(link).toHaveAttribute("target", "_blank")
      expect(link).toHaveAttribute("rel", "noopener noreferrer")
    }
  })


})

describe("Message ordinary-link gesture ownership", () => {

  it("derives actual touch/mouse modality before using hover capability as fallback", () => {
    const ownedTarget = {} as EventTarget
    const portalTarget = {} as EventTarget
    const rowOwner = { contains: (target: Node | null) => target === ownedTarget }
    expect(messageEventBelongsToRow(ownedTarget, rowOwner)).toBe(true)
    expect(messageEventBelongsToRow(portalTarget, rowOwner)).toBe(false)

    expect(messageLinkPointerType({ type: "click", pointerType: "touch" })).toBe("touch")
    expect(messageLinkPointerType({
      type: "click",
      sourceCapabilities: { firesTouchEvents: true },
    })).toBe("touch")
    expect(messageLinkPointerType({ type: "click" })).toBeNull()

    expect(messageLinkClickUsesMenu({
      clickPointerType: "touch", capturedPointerType: "mouse", hoverCapable: true,
    })).toBe(true)
    expect(messageLinkClickUsesMenu({
      clickPointerType: null, capturedPointerType: "pen", hoverCapable: true,
    })).toBe(true)
    expect(messageLinkClickUsesMenu({
      clickPointerType: null, capturedPointerType: "mouse", hoverCapable: false,
    })).toBe(false)
    expect(messageLinkClickUsesMenu({
      clickPointerType: null, capturedPointerType: null, hoverCapable: false,
    })).toBe(true)
    expect(messageLinkClickUsesMenu({
      clickPointerType: null, capturedPointerType: null, hoverCapable: true,
    })).toBe(false)
    expect(messageLinkClickUsesMenu({
      clickPointerType: null,
      capturedPointerType: null,
      hoverCapable: false,
      desktopInputSeen: true,
    })).toBe(false)
  })


  it("keeps mouse primary click direct on a touch-default device", async () => {
    const view = mount({ m: baseMsg({ content: `first https://example.com/first second ${secondHref}` }), hoverCapable: false, onCopy: vi.fn() })
    const link = await view.findByRole("link", { name: `Link: ${secondHref}` })
    activate(view)
    fireEvent.pointerDown(link, { button: 0, pointerType: "mouse" })
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
    act(() => { link.dispatchEvent(click) })
    expect(click.defaultPrevented).toBe(false)
    expect(screen.queryByRole("menu")).toBeNull()
  })


  it("keeps keyboard Enter direct on a touch-default fallback", async () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    replaceProperty(window, "__TAURI__", { opener: { openUrl } })
    try {
      const view = mount({ m: baseMsg({ content: secondHref }), hoverCapable: false, onCopy: vi.fn() })
      const link = await view.findByRole("link", { name: `Link: ${secondHref}` })
      fireEvent.keyDown(link, { key: "Enter" })
      const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
      await act(async () => { link.dispatchEvent(click); await Promise.resolve() })
      expect(click.defaultPrevented).toBe(true)
      expect(openUrl).toHaveBeenCalledOnce()
      expect(openUrl).toHaveBeenCalledWith(secondHref)
      expect(screen.queryByRole("menu")).toBeNull()
    } finally {
      delete (window as Window & { __TAURI__?: unknown }).__TAURI__
    }
  })


  it("opens the existing menu first for a real touch tap on a hover-capable hybrid", async () => {
    const openWindow = vi.spyOn(window, "open").mockReturnValue(null)
    const writeText = vi.fn().mockResolvedValue(undefined)
    replaceProperty(navigator, "clipboard", { writeText })
    const view = mount({ m: baseMsg({ content: `first https://example.com/first second ${secondHref}` }), hoverCapable: true, onCopy: vi.fn(), onShareSingle: vi.fn() })
    const link = await view.findByRole("link", { name: `Link: ${secondHref}` })
    const tapLink = async () => {
      fireEvent.pointerDown(link, { pointerType: "touch", pointerId: 17, button: 0, clientX: 271, clientY: 603 })
      fireEvent.touchStart(link)
      fireEvent.touchEnd(link)
      const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, clientX: 271, clientY: 603 })
      expect(click.defaultPrevented).toBe(false)
      const outerClick = vi.fn()
      view.container.addEventListener("click", outerClick)
      try {
        let dispatched = true
        act(() => { dispatched = link.dispatchEvent(click) })
        expect(click.defaultPrevented).toBe(true)
        expect(dispatched).toBe(false)
        expect(outerClick).not.toHaveBeenCalled()
      } finally {
        view.container.removeEventListener("click", outerClick)
      }
      await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
    }
    await tapLink()
    expect(screen.getAllByRole("menuitem").map(item => item.textContent?.trim()).slice(-3)).toEqual(["Share Messages", "Copy Link", "Open Link"])
    expect(screen.getAllByRole("separator")).toHaveLength(1)
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link", exact: true }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(secondHref))
    expect(openWindow).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    await tapLink()
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Link", exact: true }))
    expect(openWindow).toHaveBeenCalledOnce()
    expect(openWindow).toHaveBeenCalledWith(secondHref, "_blank", "noopener,noreferrer")
  })


  it("adds the link suffix only for the exact desktop secondary-click target and clears it", async () => {
    const openWindow = vi.spyOn(window, "open").mockReturnValue(null)
    const view = mount({ m: baseMsg({ content: `first https://example.com/first second ${secondHref}` }), hoverCapable: false, onCopy: vi.fn(), onShareSingle: vi.fn() })
    const link = await view.findByRole("link", { name: `Link: ${secondHref}` })
    await contextMenu(view, link)
    expect(screen.getAllByRole("menuitem").map(item => item.textContent?.trim()).slice(-3)).toEqual(["Share Messages", "Copy Link", "Open Link"])
    expect(screen.getAllByRole("separator")).toHaveLength(1)
    expect(openWindow).not.toHaveBeenCalled()
    await closeMenu()
    await contextMenu(view)
    expect(screen.queryByRole("menuitem", { name: "Copy Link", exact: true })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Open Link", exact: true })).toBeNull()
    expect(screen.queryByRole("separator")).toBeNull()
  })


})

describe("Message Pin menu capability", () => {

  it.each([
    ["desktop right-click", true, "context-menu-item"],
    ["mobile touch", false, "dropdown-menu-item"],
  ] as const)("gates Pin and Unpin in the %s menu", async (_label, hoverCapable, _slot) => {
    const onPin = vi.fn()
    const props = { m: baseMsg(), hoverCapable, onOpenThread: vi.fn(), onCopy: vi.fn() }
    const view = rtlRender(makeTree(props))
    const open = () => hoverCapable ? contextMenu(view) : touchMenu(view)
    await open()
    expect(screen.queryByRole("menuitem", { name: "Pin Message", exact: true })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Unpin Message", exact: true })).toBeNull()
    await closeMenu()
    view.rerender(makeTree({ ...props, onPin, pinned: false }))
    await open()
    expect(screen.queryByRole("menuitem", { name: "Unpin Message", exact: true })).toBeNull()
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin Message", exact: true }))
    expect(onPin).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    view.rerender(makeTree({ ...props, onPin, pinned: true }))
    await open()
    expect(screen.queryByRole("menuitem", { name: "Pin Message", exact: true })).toBeNull()
    fireEvent.click(screen.getByRole("menuitem", { name: "Unpin Message", exact: true }))
    expect(onPin).toHaveBeenCalledTimes(2)
  })


})

describe("Message portal event ownership", () => {

  it("keeps a reaction dialog mounted and ignores its pointer, click, and swipe events", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const onReply = vi.fn()
    const vibrate = vi.fn()
    replaceProperty(navigator, "vibrate", vibrate)
    const view = mount({ m: baseMsg({ content: "portal ownership", reactions: [{ emoji: "🔥", count: 1, me: false, userIds: ["u2"] }] }), hoverCapable: false, onCopy: vi.fn(), onReply, onToggleReaction: vi.fn() })
    const dialog = holdReaction(view, "🔥")
    expect(dialog).toBeVisible()
    expect(row(view).contains(dialog)).toBe(false)
    const target = within(dialog).getByText("portal ownership", { exact: true })
    fireEvent.pointerEnter(target, { pointerType: "mouse" })
    fireEvent.click(target, { clientX: 25, clientY: 25 })
    fireEvent.pointerDown(target, { pointerType: "touch", pointerId: 77, clientX: 80, clientY: 100 })
    fireEvent.pointerMove(target, { pointerType: "touch", pointerId: 77, clientX: 10, clientY: 102 })
    fireEvent.pointerUp(target, { pointerType: "touch", pointerId: 77, clientX: 10, clientY: 102 })
    expect(screen.getByRole("dialog")).toBe(dialog)
    expect(dialog).toBeVisible()
    expect(screen.queryByRole("menu")).toBeNull()
    expect(onReply).not.toHaveBeenCalled()
    expect(vibrate).not.toHaveBeenCalled()
  })


})

describe("Message reaction picker", () => {

  it("retains an open reaction details dialog and its empty state through final reaction removal", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const reaction = { emoji: "👍", count: 1, me: true, userIds: ["u1"] }
    const props = { m: baseMsg({ reactions: [reaction] }), hoverCapable: false, onOpenThread: vi.fn(), onReact: vi.fn() }
    const view = rtlRender(makeTree(props))
    const group = reactionGroup(view)
    const dialog = holdReaction(view, "👍")
    view.rerender(makeTree({ ...props, m: baseMsg({ reactions: [] }) }))
    expect(screen.getByRole("dialog")).toBe(dialog)
    expect(within(dialog).getByText("No reactions yet", { exact: true })).toBeVisible()
    expect(group.isConnected).toBe(true)
    fireEvent.click(within(dialog).getByRole("button", { name: "Close", exact: true }))
    act(() => vi.runOnlyPendingTimers())
    expect(group).toHaveFocus()
    view.rerender(makeTree(props))
    expect(view.getByTestId(tid.reactionChip("m1", "👍"))).toBeVisible()
    expect(reactionGroup(view)).toBe(group)
  })


  it("removes the inline reaction row from flow on1→0 and restores it on0→1 while retaining menu add", async () => {
    const onReact = vi.fn()
    const reaction = { emoji: "👍", count: 1, me: true, userIds: ["u1"] }
    const props = { m: baseMsg({ reactions: [reaction] }), hoverCapable: false, onOpenThread: vi.fn(), onReact }
    const view = rtlRender(makeTree(props))
    const group = reactionGroup(view)
    expect(addReaction(view)).toBeVisible()
    view.rerender(makeTree({ ...props, m: baseMsg({ reactions: [] }) }))
    expect(within(group).queryByRole("button")).toBeNull()
    expect(view.queryByTestId(tid.reactionChip("m1", "👍"))).toBeNull()
    expect(reactionGroup(view)).toBe(group)
    await touchMenu(view)
    fireEvent.click(screen.getByRole("menuitem", { name: "Add Reaction", exact: true }))
    expect(onReact).toHaveBeenCalledOnce()
    expect(onReact).toHaveBeenCalledWith("👍")
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    view.rerender(makeTree(props))
    expect(addReaction(view)).toBeVisible()
    expect(view.getByTestId(tid.reactionChip("m1", "👍"))).toBeVisible()
    expect(reactionGroup(view)).toBe(group)
  })


  it("opens the non-hover picker and suppresses its Shadow DOM selection click at the row", async () => {
    const onReact = vi.fn()
    const view = mount({ m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }), hoverCapable: false, onReact })
    expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull()
    fireEvent.click(addReaction(view))
    fireEvent.click(await screen.findByRole("button", { name: "Pick celebration", exact: true }))
    expect(onReact).toHaveBeenCalledOnce()
    expect(onReact).toHaveBeenCalledWith("🎉")
    await waitFor(() => expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull())
    const host = document.createElement("span")
    const shadow = host.attachShadow({ mode: "open" })
    const control = document.createElement("button")
    control.textContent = "Shadow control"
    const selected = vi.fn()
    control.addEventListener("click", selected)
    shadow.append(control)
    body(view).append(host)
    act(() => { control.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true })) })
    expect(selected).toHaveBeenCalledOnce()
    expect(screen.queryByRole("menu")).toBeNull()
    expect(onReact).toHaveBeenCalledOnce()
  })


  it("keeps desktop hover activation separate from click-to-open", async () => {
    const view = mount({ m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }), hoverCapable: true, onReact: vi.fn() })
    expect(addReaction(view)).toBeVisible()
    expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull()
    activate(view)
    expect(addReaction(view)).toBeVisible()
    expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull()
    fireEvent.click(addReaction(view))
    expect(await screen.findByRole("button", { name: "Pick celebration", exact: true })).toBeVisible()
  })

  it.each(["hosted", "standalone"] as const)("opens the desktop inline reaction picker on the first click without hovering the row first (%s)", async (mode) => {
    const onReact = vi.fn()
    const tree = makeTree({
      m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }),
      hoverCapable: true,
      onOpenThread: vi.fn(),
      onReact,
    })
    const view = rtlRender(mode === "hosted"
      ? React.createElement(MessageOverlayHostProvider, null, tree)
      : tree)
    expect(view.container.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(0)
    expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull()
    fireEvent.click(addReaction(view))
    const option = await screen.findByRole("button", { name: "Pick celebration", exact: true })
    expect(option).toBeVisible()
    fireEvent.click(option)
    expect(onReact).toHaveBeenCalledExactlyOnceWith("🎉")
    await waitFor(() => expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull())
  })

  it("activates reaction-strip overlays when entering directly onto a chip or the inline add button", async () => {
    const onReact = vi.fn()
    const resolveUserName = vi.fn((id: string) => (id === "u2" ? "Bob" : id))
    const view = rtlRender(React.createElement(
      MessageOverlayHostProvider,
      null,
      makeTree({
        m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }),
        hoverCapable: true,
        onOpenThread: vi.fn(),
        onReact,
        onToggleReaction: vi.fn(),
        resolveUserName,
      }),
    ))
    const chip = view.getByTestId(tid.reactionChip("m1", "👍"))
    expect(shouldActivateMessageOverlays(chip)).toBe(false)
    expect(shouldActivateMessageOverlays(addReaction(view))).toBe(false)
    expect(resolveUserName).not.toHaveBeenCalled()
    expect(view.container.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(0)

    fireEvent.pointerEnter(chip, { pointerType: "mouse" })
    expect(resolveUserName).toHaveBeenCalledWith("u2")
    expect(view.container.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(2)

    fireEvent.pointerLeave(row(view), { pointerType: "mouse" })
    expect(view.container.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(0)

    fireEvent.pointerEnter(addReaction(view), { pointerType: "mouse" })
    expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull()
    fireEvent.click(addReaction(view))
    const option = await screen.findByRole("button", { name: "Pick celebration", exact: true })
    expect(option).toBeVisible()
    fireEvent.click(option)
    expect(onReact).toHaveBeenCalledExactlyOnceWith("🎉")
  })

  it.each(["hosted", "standalone"] as const)("keeps the desktop inline reaction picker open across row pointer-leave until selection or Escape (%s)", async (mode) => {
    const onReact = vi.fn()
    const tree = makeTree({
      m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }),
      hoverCapable: true,
      onOpenThread: vi.fn(),
      onReply: vi.fn(),
      onReact,
    })
    const view = rtlRender(mode === "hosted"
      ? React.createElement(MessageOverlayHostProvider, null, tree)
      : tree)

    activate(view)
    fireEvent.click(addReaction(view))
    const option = await screen.findByRole("button", { name: "Pick celebration", exact: true })
    expect(option).toBeVisible()

    fireEvent.pointerLeave(row(view), { pointerType: "mouse" })
    expect(screen.getByRole("button", { name: "Pick celebration", exact: true })).toBeVisible()

    fireEvent.click(option)
    expect(onReact).toHaveBeenCalledExactlyOnceWith("🎉")
    await waitFor(() => expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull())
    if (mode === "hosted") {
      fireEvent.blur(addReaction(view))
      expect(view.container.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(0)
      expect(view.queryByRole("button", { name: "Reply", exact: true })).toBeNull()
    }

    fireEvent.click(addReaction(view))
    const reopened = await screen.findByRole("button", { name: "Pick celebration", exact: true })
    expect(reopened).toBeVisible()
    fireEvent.pointerLeave(row(view), { pointerType: "mouse" })
    expect(screen.getByRole("button", { name: "Pick celebration", exact: true })).toBeVisible()
    fireEvent.keyDown(reopened, { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("button", { name: "Pick celebration", exact: true })).toBeNull())
    expect(onReact).toHaveBeenCalledOnce()
    if (mode === "hosted") {
      fireEvent.blur(addReaction(view))
      expect(view.container.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(0)
    }
  })

  it.each([
    { label: "missing onReact on desktop", props: { hoverCapable: true, onReact: undefined } },
    { label: "missing onReact on touch", props: { hoverCapable: false, onReact: undefined } },
    { label: "readOnly row", props: { hoverCapable: true, readOnly: true, onReact: vi.fn() } },
    { label: "compact row", props: { hoverCapable: true, compact: true, onReact: vi.fn() } },
    { label: "failed row", props: { hoverCapable: true, m: baseMsg({ failed: true, reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }), onReact: vi.fn() } },
    { label: "selectMode row", props: { hoverCapable: true, selectMode: true, onReact: vi.fn(), onToggleSelect: vi.fn() } },
  ])("omits the inline Add reaction button for $label", ({ props }) => {
    const view = mount({
      m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }),
      ...props,
    })
    expect(view.getByTestId(tid.reactionChip("m1", "👍"))).toBeVisible()
    expect(within(reactionGroup(view)).queryByRole("button", { name: "Add reaction", exact: true })).toBeNull()
  })

  it("keeps resting unhovered desktop rows free of closed popover/tooltip subscriptions", () => {
    let resizeObserverInstances = 0
    vi.stubGlobal("ResizeObserver", class {
      constructor() { resizeObserverInstances += 1 }
      observe() {}
      disconnect() {}
      unobserve() {}
    })
    const addWindowListener = vi.spyOn(window, "addEventListener")
    const resolveUserName = vi.fn((id: string) => id)
    const view = rtlRender(React.createElement(
      MessageOverlayHostProvider,
      null,
      makeTree({
        m: baseMsg({ reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u2"] }] }),
        hoverCapable: true,
        onOpenThread: vi.fn(),
        onReply: vi.fn(),
        onReact: vi.fn(),
        resolveUserName,
      }),
    ))

    expect(addReaction(view)).toBeVisible()
    expect(view.container.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(0)
    expect(view.container.querySelectorAll('[data-slot="tooltip-trigger"]')).toHaveLength(0)
    expect(view.queryByRole("button", { name: "Reply", exact: true })).toBeNull()
    expect(resolveUserName).not.toHaveBeenCalled()
    expect(resizeObserverInstances).toBe(0)
    expect(addWindowListener.mock.calls.filter(([type]) => type === "resize")).toHaveLength(0)
  })


  it("keeps existing reaction chips on their exact toggle callback", () => {
    const onToggleReaction = vi.fn()
    const view = mount({ m: baseMsg({ reactions: [{ emoji: "🔥", count: 2, me: true, userIds: ["u1", "u2"] }] }), hoverCapable: false, onToggleReaction, onReact: vi.fn() })
    fireEvent.click(view.getByTestId(tid.reactionChip("m1", "🔥")))
    expect(onToggleReaction).toHaveBeenCalledOnce()
    expect(onToggleReaction).toHaveBeenCalledWith("🔥")
  })


  it("keeps the touch action menu Add Reaction item as the direct thumbs-up shortcut", async () => {
    const onReact = vi.fn()
    const view = mount({ m: baseMsg({ reactions: [] }), hoverCapable: false, onReact })
    await touchMenu(view)
    fireEvent.click(screen.getByRole("menuitem", { name: "Add Reaction", exact: true }))
    expect(onReact).toHaveBeenCalledOnce()
    expect(onReact).toHaveBeenCalledWith("👍")
  })


})

describe("Message touch action menu", () => {

  it("recovers the same row from mouse input to a real touch tap and back", async () => {
    const onCopy = vi.fn()
    const view = mount({ hoverCapable: false, onCopy })
    const originalRow = row(view)
    const originalBody = body(view)
    activate(view)
    fireEvent.pointerDown(body(view), { pointerType: "mouse", button: 0 })
    fireEvent.click(body(view))
    expect(screen.queryByRole("menu")).toBeNull()
    await touchMenu(view)
    expect(row(view)).toBe(originalRow)
    expect(body(view)).toBe(originalBody)
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text", exact: true }))
    expect(onCopy).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    fireEvent.pointerDown(body(view), { pointerType: "mouse", button: 2 })
    await contextMenu(view)
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text", exact: true }))
    expect(onCopy).toHaveBeenCalledTimes(2)
    expect(row(view)).toBe(originalRow)
    expect(body(view)).toBe(originalBody)
  })


  it("uses the touch menu for a concrete body tap on a hover-capable hybrid", async () => {
    const view = mount({ hoverCapable: true, onCopy: vi.fn() })
    await touchMenu(view)
    expect(screen.getByRole("menuitem", { name: "Copy Text", exact: true })).toBeVisible()
  })


  it("swipes left past threshold into the existing reply callback exactly once", async () => {
    const vibrate = vi.fn()
    replaceProperty(navigator, "vibrate", vibrate)
    const onReply = vi.fn()
    const view = mount({ hoverCapable: false, onReply })
    const capture = swipe(view)
    expect(onReply).toHaveBeenCalledOnce()
    expect(vibrate).toHaveBeenCalledOnce()
    expect(capture).toHaveBeenCalledWith(1)
    expect(row(view).style.transform).toBe("")
    fireEvent.pointerUp(body(view), { pointerType: "touch", pointerId: 1 })
    expect(onReply).toHaveBeenCalledOnce()
  })

  it("moves left to reveal the right-side Reply affordance and leaves rightward drags alone", () => {
    const onReply = vi.fn()
    const view = mount({ hoverCapable: false, onReply })
    fireEvent.pointerDown(body(view), { pointerType: "touch", pointerId: 1, clientX: 180, clientY: 100 })
    fireEvent.pointerMove(body(view), { pointerType: "touch", pointerId: 1, clientX: 110, clientY: 100 })
    expect(row(view).style.transform).toContain("-70px")
    const affordance = view.container.querySelector("[data-mobile-reply-affordance]")!
    expect(affordance).toHaveClass("right-0")
    expect(affordance).toHaveStyle({ opacity: "1" })
    fireEvent.pointerCancel(body(view), { pointerType: "touch", pointerId: 1 })
    swipe(view, { x: 70, y: 1 })
    expect(onReply).not.toHaveBeenCalled()
    expect(row(view).style.transform).toBe("")
  })


  it("rejects vertical movement without replying or vibrating", async () => {
    const vibrate = vi.fn()
    replaceProperty(navigator, "vibrate", vibrate)
    const onReply = vi.fn()
    const view = mount({ hoverCapable: false, onReply })
    swipe(view, { x: 6, y: 30 })
    expect(onReply).not.toHaveBeenCalled()
    expect(vibrate).not.toHaveBeenCalled()
  })


  it("cancels a pending swipe when text selection starts inside the row", async () => {
    const vibrate = vi.fn()
    replaceProperty(navigator, "vibrate", vibrate)
    const onReply = vi.fn()
    const view = mount({ hoverCapable: false, onReply })
    const capture = vi.fn()
    Object.defineProperty(row(view), "setPointerCapture", { configurable: true, value: capture })
    fireEvent.pointerDown(body(view), { pointerType: "touch", pointerId: 1, clientX: 80, clientY: 100 })
    expect(selectText(body(view)).toString()).toBe("hello")
    fireEvent.pointerMove(body(view), { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 102 })
    fireEvent.pointerUp(body(view), { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 102 })
    expect(onReply).not.toHaveBeenCalled()
    expect(vibrate).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    expect(row(view).style.transform).toBe("")
  })

  it("yields mobile swipe-to-reply to overflowing horizontal tables, code blocks, SVG scrollers, and swipe-ignore descendants without breaking taps or non-overflowing blocks", async () => {
    const vibrate = vi.fn()
    replaceProperty(navigator, "vibrate", vibrate)
    const onReply = vi.fn()
    const markdown = [
      "| Column Alpha | Column Beta | Column Gamma | Column Delta |",
      "| --- | --- | --- | --- |",
      "| value-alpha-1 | value-beta-2 | value-gamma-3 | value-delta-4 |",
      "",
      "```ts",
      "const longLine = 'abcdefghijklmnopqrstuvwxyz0123456789_abcdefghijklmnopqrstuvwxyz'",
      "```",
    ].join("\n")
    const view = mount({ hoverCapable: false, onReply, m: baseMsg({ content: markdown }) })
    const capture = vi.fn()
    Object.defineProperty(row(view), "setPointerCapture", { configurable: true, value: capture })

    const getTableViewport = () => view.container.querySelector<HTMLElement>('[data-streamdown="table-wrapper"] [data-slot="scroll-area-viewport"]')!
    const getTableCell = () => view.container.querySelector<HTMLElement>('[data-streamdown="table-cell"]')!
    const getCodeBody = () => view.container.querySelector<HTMLElement>('[data-streamdown="code-block-body"]')!
    const getCodeTarget = () => {
      const currentCodeBody = getCodeBody()
      return currentCodeBody.querySelector<HTMLElement>("code") ?? currentCodeBody
    }
    expect(getTableViewport()).toBeTruthy()
    expect(getTableCell()).toBeTruthy()
    expect(getCodeBody()).toBeTruthy()

    const mockOverflow = (el: HTMLElement, clientWidth: number, scrollWidth: number) => {
      el.style.overflowX = "auto"
      Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth })
      Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth })
    }

    const swipeTarget = (target: Element, delta = { x: -72, y: 2 }) => {
      expect(row(view).contains(target)).toBe(true)
      fireEvent.pointerDown(target, { pointerType: "touch", pointerId: 7, clientX: 160, clientY: 120 })
      fireEvent.pointerMove(target, { pointerType: "touch", pointerId: 7, clientX: 160 + delta.x, clientY: 120 + delta.y })
      fireEvent.pointerUp(target, { pointerType: "touch", pointerId: 7, clientX: 160 + delta.x, clientY: 120 + delta.y })
    }

    // 1. Overflowing table yields swipe-to-reply and suppresses trailing click after drag
    mockOverflow(getTableViewport(), 280, 720)
    swipeTarget(getTableCell())
    fireEvent.click(getTableCell(), { button: 0, clientX: 88, clientY: 122 })
    expect(onReply).not.toHaveBeenCalled()
    expect(vibrate).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    expect(row(view).style.transform).toBe("")
    expect(screen.queryByRole("menu")).toBeNull()

    // 2. Normal tap inside overflowing table still opens touch menu
    await touchMenu(view, getTableCell())
    await closeMenu()

    // 3. Overflowing code block yields swipe-to-reply and suppresses trailing click after drag
    mockOverflow(getCodeBody(), 280, 680)
    const liveCodeTarget = getCodeTarget()
    swipeTarget(liveCodeTarget)
    fireEvent.click(liveCodeTarget, { button: 0, clientX: 88, clientY: 122 })
    expect(onReply).not.toHaveBeenCalled()
    expect(vibrate).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    expect(row(view).style.transform).toBe("")
    expect(screen.queryByRole("menu")).toBeNull()

    // 4. SVG inside an overflowing horizontal scroller and explicit data-swipe-ignore descendants also yield
    const svgScroller = document.createElement("div")
    mockOverflow(svgScroller, 240, 600)
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect")
    svg.appendChild(rect)
    svgScroller.appendChild(svg)
    const ignoreBox = document.createElement("div")
    ignoreBox.setAttribute("data-swipe-ignore", "")
    const ignoreSpan = document.createElement("span")
    ignoreBox.appendChild(ignoreSpan)
    body(view).appendChild(svgScroller)
    body(view).appendChild(ignoreBox)

    swipeTarget(rect)
    swipeTarget(ignoreSpan)
    expect(onReply).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()

    // 5. Non-overflowing table/code block still permits swipe-to-reply
    mockOverflow(getTableViewport(), 320, 320)
    swipeTarget(getTableCell())
    expect(onReply).toHaveBeenCalledOnce()
    expect(capture).toHaveBeenCalledWith(7)

    mockOverflow(getCodeBody(), 320, 320)
    swipeTarget(getCodeTarget())
    expect(onReply).toHaveBeenCalledTimes(2)
  })


  it("long-presses an avatar once, suppresses profile click, and cancels on movement", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const onMentionAuthor = vi.fn()
    const onOpenProfile = vi.fn()
    const view = mount({ hoverCapable: false, onReply: vi.fn(), onMentionAuthor, onOpenProfile })
    const avatar = view.getByRole("button", { name: "Open Alice profile; long press to mention", exact: true })
    expect(avatar).toHaveStyle({ userSelect: "none" })
    fireEvent.pointerDown(avatar, { pointerType: "mouse", clientX: 30, clientY: 40 })
    fireEvent.pointerMove(avatar, { pointerType: "mouse", clientX: 50, clientY: 40 })
    fireEvent.pointerDown(avatar, { pointerType: "touch", clientX: 30, clientY: 40 })
    const earlyContext = new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
    act(() => { avatar.dispatchEvent(earlyContext) })
    expect(earlyContext.defaultPrevented).toBe(true)
    act(() => vi.advanceTimersByTime(500))
    expect(onMentionAuthor).toHaveBeenCalledOnce()
    const context = new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
    act(() => { avatar.dispatchEvent(context) })
    expect(context.defaultPrevented).toBe(true)
    fireEvent.click(avatar)
    expect(onOpenProfile).not.toHaveBeenCalled()
    fireEvent.pointerDown(avatar, { pointerType: "touch", clientX: 30, clientY: 40 })
    fireEvent.pointerMove(avatar, { pointerType: "touch", clientX: 50, clientY: 40 })
    act(() => vi.advanceTimersByTime(500))
    expect(onMentionAuthor).toHaveBeenCalledOnce()
    fireEvent.click(avatar)
    expect(onOpenProfile).not.toHaveBeenCalled()
    fireEvent.pointerDown(avatar, { pointerType: "touch", clientX: 30, clientY: 40 })
    fireEvent.pointerCancel(avatar, { pointerType: "touch" })
    act(() => vi.advanceTimersByTime(500))
    fireEvent.click(avatar)
    expect(onMentionAuthor).toHaveBeenCalledOnce()
    expect(onOpenProfile).not.toHaveBeenCalled()
    fireEvent.pointerDown(avatar, { pointerType: "touch", clientX: 30, clientY: 40 })
    fireEvent.pointerUp(avatar, { pointerType: "touch" })
    fireEvent.click(avatar)
    expect(onOpenProfile).toHaveBeenCalledOnce()
    fireEvent.pointerDown(avatar, { pointerType: "touch", clientX: 30, clientY: 40 })
    view.unmount()
    act(() => vi.advanceTimersByTime(500))
    expect(onMentionAuthor).toHaveBeenCalledOnce()
  })

  it("guards photo avatar long-press against drag/callout and preserves tap-to-profile when self-mention is disabled", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const onMentionAuthor = vi.fn()
    const onOpenProfile = vi.fn()
    const photoView = mount({
      m: baseMsg({ authorId: "u_photo", authorName: "Bob" }),
      hoverCapable: false,
      onReply: vi.fn(),
      onMentionAuthor,
      onOpenProfile,
    })
    const avatarButton = photoView.getByRole("button", { name: "Open Bob profile; long press to mention", exact: true })
    expect(avatarButton).toHaveAttribute("draggable", "false")
    const photoImg = avatarButton.querySelector<HTMLImageElement>('[data-remote-image-kind="identity"]')!
    expect(photoImg).toHaveAttribute("draggable", "false")
    expect(photoImg.className).toContain("pointer-events-none")
    expect(photoImg.className).toContain("select-none")
    expect(photoImg.className).toContain("[-webkit-user-drag:none]")
    expect(photoImg.className).toContain("[-webkit-touch-callout:none]")

    const dragStart = new Event("dragstart", { bubbles: true, cancelable: true })
    act(() => { avatarButton.dispatchEvent(dragStart) })
    expect(dragStart.defaultPrevented).toBe(true)

    fireEvent.pointerDown(avatarButton, { pointerType: "touch", pointerId: 11, clientX: 30, clientY: 40 })
    fireEvent.pointerCancel(avatarButton, { pointerType: "touch", pointerId: 99 })
    act(() => vi.advanceTimersByTime(500))
    expect(onMentionAuthor).toHaveBeenCalledOnce()
    fireEvent.pointerUp(avatarButton, { pointerType: "touch", pointerId: 11 })
    fireEvent.click(avatarButton)
    expect(onOpenProfile).not.toHaveBeenCalled()

    fireEvent.pointerDown(avatarButton, { pointerType: "touch", pointerId: 12, clientX: 30, clientY: 40 })
    fireEvent.pointerCancel(avatarButton, { pointerType: "touch", pointerId: 12 })
    fireEvent.pointerDown(avatarButton, { pointerType: "mouse", pointerId: 1, clientX: 30, clientY: 40 })
    fireEvent.click(avatarButton)
    expect(onOpenProfile).toHaveBeenCalledOnce()
    photoView.unmount()

    const ownOnOpenProfile = vi.fn()
    const ownView = mount({
      m: baseMsg({ authorId: "u_photo", authorName: "Bob" }),
      hoverCapable: false,
      onMentionAuthor: undefined,
      onOpenProfile: ownOnOpenProfile,
    })
    const ownAvatar = ownView.getByRole("button", { name: "Open Bob profile", exact: true })
    expect(ownAvatar).toHaveClass("rounded-full", "outline-none", "focus-visible:ring-2", "focus-visible:ring-ring")
    fireEvent.pointerDown(ownAvatar, { pointerType: "touch", pointerId: 21, clientX: 30, clientY: 40 })
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerUp(ownAvatar, { pointerType: "touch", pointerId: 21 })
    fireEvent.click(ownAvatar)
    expect(ownOnOpenProfile).toHaveBeenCalledOnce()
  })


  it("creates a zero-size virtual anchor at the viewport click coordinates", () => {
    const rect = createMessageMenuPointAnchor(123, 456).getBoundingClientRect()

    expect(rect).toMatchObject({
      x: 123,
      y: 456,
      top: 456,
      right: 123,
      bottom: 456,
      left: 123,
      width: 0,
      height: 0,
    })
  })


  it("uses row taps with an invisible dropdown anchor and no persistent ellipsis", async () => {
    const view = mount({ hoverCapable: false, onReply: vi.fn(), onCopy: vi.fn() })
    expect(view.queryByRole("button", { name: "More actions", exact: true })).toBeNull()
    const hiddenAnchor = view.container.querySelector('button[data-slot="dropdown-menu-trigger"][aria-hidden="true"]')
    expect(hiddenAnchor).not.toBeNull()
    expect(hiddenAnchor).toHaveAttribute("tabindex", "-1")
    expect(row(view)).not.toHaveAttribute("role", "button")
    expect(row(view)).not.toHaveAttribute("tabindex")
    await touchMenu(view)
    expect(screen.getByRole("menuitem", { name: "Reply", exact: true })).toBeVisible()
  })


  it("anchors an accepted row tap to its viewport coordinates", async () => {
    const onCopy = vi.fn()
    const view = mount({ m: baseMsg({ content: "long message\n".repeat(200) }), hoverCapable: false, onReply: vi.fn(), onCopy })
    await touchMenu(view, body(view), { clientX: 271, clientY: 603 })
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text", exact: true }))
    expect(onCopy).toHaveBeenCalledOnce()
  })


  it("lets a short row tap reach the menu but suppresses long-press, selection, and nested-control taps", () => {
    expect(shouldSuppressTouchMenuOpen({
      nestedControl: false, selectionInsideRow: false, longPress: false,
    })).toBe(false)
    expect(shouldSuppressTouchMenuOpen({
      nestedControl: false, selectionInsideRow: false, longPress: true,
    })).toBe(true)
    expect(shouldSuppressTouchMenuOpen({
      nestedControl: false, selectionInsideRow: true, longPress: false,
    })).toBe(true)
    expect(shouldSuppressTouchMenuOpen({
      nestedControl: true, selectionInsideRow: false, longPress: false,
    })).toBe(true)
  })


})

describe("Message desktop text selection", () => {

  it("recognizes a non-collapsed selection with either endpoint inside the row", () => {
    expect(selectionBelongsToRow({
      isCollapsed: false,
      anchorNode: insideAnchor,
      focusNode: outside,
    }, rowElement)).toBe(true)
    expect(selectionBelongsToRow({
      isCollapsed: false,
      anchorNode: outside,
      focusNode: insideFocus,
    }, rowElement)).toBe(true)
  })


  it("rejects collapsed and outside-row selections", () => {
    expect(selectionBelongsToRow({
      isCollapsed: true,
      anchorNode: insideAnchor,
      focusNode: insideFocus,
    }, rowElement)).toBe(false)
    expect(selectionBelongsToRow({
      isCollapsed: false,
      anchorNode: outside,
      focusNode: outside,
    }, rowElement)).toBe(false)
    expect(selectionBelongsToRow(null, rowElement)).toBe(false)
  })


  it("recognizes a fully covered middle row in a cross-message selection", () => {
    const row = document.createElement("div")
    const before = document.createTextNode("first")
    const after = document.createTextNode("last")
    const container = document.createElement("div")
    container.append(before, row, after)
    row.textContent = "middle"
    const range = document.createRange()
    range.setStart(before, 1)
    range.setEnd(after, 2)
    expect(selectionBelongsToRow({
      isCollapsed: false, anchorNode: before, focusNode: after,
      rangeCount: 1, getRangeAt: () => range,
    }, row)).toBe(true)
    range.setEnd(before, 3)
    expect(selectionBelongsToRow({
      isCollapsed: false, anchorNode: before, focusNode: before,
      rangeCount: 1, getRangeAt: () => range,
    }, row)).toBe(false)
  })


  it("preserves secondary-click selection and copies its snapshot without reusing it on another open", async () => {
    const onCopy = vi.fn()
    const view = mount({ m: baseMsg({ content: "prefix chosen text suffix" }), onCopy })
    activate(view)
    expect(selectText(body(view), " chosen text ").toString()).toBe(" chosen text ")
    const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 2, pointerType: "mouse" })
    act(() => { body(view).dispatchEvent(down) })
    expect(down.defaultPrevented).toBe(true)
    await contextMenu(view)
    window.getSelection()?.removeAllRanges()
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text", exact: true }))
    expect(onCopy).toHaveBeenLastCalledWith(" chosen text ")
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    await contextMenu(view)
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text", exact: true }))
    expect(onCopy).toHaveBeenLastCalledWith(undefined)
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    const other = document.createElement("p")
    other.textContent = "other row"
    view.container.append(other)
    selectText(other)
    const foreignDown = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 2, pointerType: "mouse" })
    act(() => { body(view).dispatchEvent(foreignDown) })
    expect(foreignDown.defaultPrevented).toBe(false)
    await contextMenu(view)
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text", exact: true }))
    expect(onCopy).toHaveBeenLastCalledWith(undefined)
  })


  it("observes the desktop context target without taking over authenticated contextmenu policy", () => {
    const view = mount({ onCopy: vi.fn() })
    const observed = vi.fn()
    view.container.addEventListener("contextmenu", observed)
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })
    act(() => { body(view).dispatchEvent(event) })
    expect(observed).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(false)
    expect(screen.queryByRole("menu")).toBeNull()
  })


})

describe("Message image attachment layout", () => {

  it.each([
    { name: "attachment", fields: { attachments: [{ kind: "image" as const, name: "same.png", url: "/same.png" }] } },
    { name: "embed", fields: { embeds: [{ image: { url: "/same.png", width: 320, height: 200 } }] } },
    { name: "Markdown", fields: { content: "![Image](/same.png)" } },
  ])("retains a loaded $name image through activation, input menus and selection", async ({ fields }) => {
    const onImageLoad = vi.fn()
    const props = { m: baseMsg(fields), onOpenThread: vi.fn(), onCopy: vi.fn(), onImageLoad, onReply: vi.fn() }
    const view = rtlRender(makeTree(props))
    const image = view.container.querySelector<HTMLImageElement>('[data-remote-image-kind="content"]')!
    Object.defineProperties(image, {
      decode: { configurable: true, value: () => Promise.resolve() },
      naturalWidth: { configurable: true, value: 320 },
      naturalHeight: { configurable: true, value: 200 },
    })
    fireEvent.load(image)
    await act(async () => { await Promise.resolve() })
    expect(image).toHaveAttribute("data-remote-image-state", "ready")
    const originalRow = row(view)
    const retained = () => {
      expect(row(view)).toBe(originalRow)
      expect(view.container.querySelector('[data-remote-image-kind="content"]')).toBe(image)
      expect(image.isConnected).toBe(true)
      expect(image).toHaveAttribute("src", "/same.png")
      expect(image).toHaveAttribute("data-remote-image-state", "ready")
      expect(onImageLoad).toHaveBeenCalledTimes("content" in fields ? 0 : 1)
    }
    for (let cycle = 0; cycle < 3; cycle++) { activate(view); retained() }
    await contextMenu(view)
    retained()
    await closeMenu()
    await touchMenu(view)
    retained()
    await closeMenu()
    activate(view)
    retained()
    view.rerender(makeTree({ ...props, selectMode: true }))
    expect(view.container.querySelector('[data-remote-image-kind="content"]')).toBe(image)
    fireEvent.contextMenu(body(view), { button: 2 })
    expect(screen.queryByRole("menu")).toBeNull()
    view.rerender(makeTree(props))
    retained()
    view.rerender(makeTree({ ...props, hoverCapable: false }))
    retained()
    view.rerender(makeTree(props))
    retained()
  })


  it.each([
    { name: "attachment", fields: { attachments: [{ kind: "image" as const, name: "same.png", url: "/same.png" }] } },
    { name: "embed", fields: { embeds: [{ image: { url: "/same.png", width: 320, height: 200 } }] } },
    { name: "Markdown", fields: { content: "![Image](/same.png)" } },
  ])("retains a same-message $name image but retires readiness and late decode for a different message", async ({ fields }) => {
    const onOpenThread = vi.fn()
    const tree = (id: string, suffix = "") => makeTree({ m: baseMsg({ ...fields, id, reactions: suffix ? [{ emoji: "🔥", count: 1, me: false, userIds: [] }] : [] }), onOpenThread })
    const view = rtlRender(tree("one"))
    const current = () => view.container.querySelector<HTMLImageElement>('[data-remote-image-kind="content"]')!
    const prepare = (image: HTMLImageElement, decode = () => Promise.resolve()) => Object.defineProperties(image, {
      decode: { configurable: true, value: decode }, naturalWidth: { configurable: true, value: 320 }, naturalHeight: { configurable: true, value: 200 },
    })
    const first = current()
    prepare(first)
    fireEvent.load(first)
    await act(async () => { await Promise.resolve() })
    expect(first).toHaveAttribute("data-remote-image-state", "ready")
    view.rerender(tree("one", " update"))
    expect(current()).toBe(first)
    expect(first).toHaveAttribute("data-remote-image-state", "ready")
    view.rerender(tree("two"))
    const second = current()
    expect(second).not.toBe(first)
    expect(first.isConnected).toBe(false)
    let finish!: () => void
    const obsolete = new Promise<void>((resolve) => { finish = resolve })
    prepare(second, () => obsolete)
    fireEvent.load(second)
    view.rerender(tree("three"))
    const third = current()
    expect(third).not.toBe(second)
    await act(async () => { finish(); await obsolete })
    expect(third).toHaveAttribute("data-remote-image-state", "pending")
    prepare(third)
    fireEvent.load(third)
    await act(async () => { await Promise.resolve() })
    expect(third).toHaveAttribute("data-remote-image-state", "ready")
  })


  it("keeps a known portrait image intrinsic and constrains it by message width + max height", () => {
    const view = mount({ m: baseMsg({ attachments: [{ kind: "image", name: "portrait.png", url: "/portrait.png", width: 396, height: 702 }] }) })
    const image = view.getByRole("img", { name: "portrait.png", exact: true })
    expect(image).toHaveAttribute("src", "/portrait.png")
    expect(image).toHaveAttribute("width", "396")
    expect(image).toHaveAttribute("height", "702")
  })


  it("loads the canonical thumbnail in-list and opens the original identity on click", () => {
    const onPreviewImage = vi.fn()
    const view = mount({ m: baseMsg({ attachments: [{ kind: "image", name: "photo.png", url: "/original", thumbnailUrl: "/thumbnail", width: 640, height: 480 }] }), onPreviewImage })
    const image = view.getByRole("img", { name: "photo.png", exact: true })
    expect(image).toHaveAttribute("src", "/thumbnail")
    expect(image).toHaveAttribute("loading", "lazy")
    fireEvent.click(view.getByRole("button", { name: "Open photo.png" }))
    expect(onPreviewImage).toHaveBeenCalledOnce()
    expect(onPreviewImage).toHaveBeenCalledWith({ key: "m1:0", originalUrl: "/original", thumbnailUrl: "/thumbnail", name: "photo.png", width: 640, height: 480, images: [{ key: "m1:0", originalUrl: "/original", thumbnailUrl: "/thumbnail", name: "photo.png", width: 640, height: 480 }] })
  })


})

describe("Message file attachment", () => {
  const file = { kind: "file" as const, name: "notes.md", url: "/notes", contentType: "text/markdown", sizeBytes: 128, size: "128 B" }

  it("opens previewable files through the shared attachment card", () => {
    const onPreviewAttachment = vi.fn()
    const view = mount({ m: baseMsg({ attachments: [file] }), onPreviewAttachment })
    fireEvent.click(view.getByTestId("community-attachment-card-notes.md"))
    expect(onPreviewAttachment).toHaveBeenCalledOnce()
    expect(onPreviewAttachment).toHaveBeenCalledWith(file)
  })

  it("opens separate context menus for an attachment and its message", async () => {
    const onPreviewAttachment = vi.fn()
    const view = mount({
      m: baseMsg({ attachments: [file] }),
      onPreviewAttachment,
      onCopy: vi.fn(),
      hoverCapable: true,
    })
    const card = view.getByRole("button", { name: "Preview notes.md, 128 B" })
    const attachmentMenu = await contextMenu(view, card)
    expect(attachmentMenu).toHaveAccessibleName("Attachment actions for notes.md")
    expect(within(attachmentMenu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Open", "Download"])
    fireEvent.click(within(attachmentMenu).getByRole("menuitem", { name: "Open", exact: true }))
    expect(onPreviewAttachment).toHaveBeenCalledExactlyOnceWith(file)
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())

    const messageMenu = await contextMenu(view)
    expect(within(messageMenu).getByRole("menuitem", { name: "Copy Text" })).toBeVisible()
    expect(within(messageMenu).queryByRole("menuitem", { name: "Download" })).toBeNull()
  })

  it("opens the attachment menu by keyboard and leaves touch taps on the card", async () => {
    const onPreviewAttachment = vi.fn()
    const view = mount({
      m: baseMsg({ attachments: [file] }),
      onPreviewAttachment,
      onCopy: vi.fn(),
      hoverCapable: false,
    })
    const card = view.getByRole("button", { name: "Preview notes.md, 128 B" })
    fireEvent.keyDown(card, { key: "F10", shiftKey: true })
    await waitFor(() => expect(screen.getByRole("menu", { name: "Attachment actions for notes.md" })).toBeVisible())
    await closeMenu()
    fireEvent.pointerDown(card, { pointerType: "touch", pointerId: 10, button: 0 })
    fireEvent.touchStart(card, { touches: [{ clientX: 20, clientY: 20 }] })
    expect(fireEvent.contextMenu(card, { button: 0 })).toBe(true)
    fireEvent.touchEnd(card)
    fireEvent.click(card)
    expect(onPreviewAttachment).toHaveBeenCalledExactlyOnceWith(file)
    expect(screen.queryByRole("menu")).toBeNull()

    fireEvent.pointerDown(card, { pointerType: "mouse", pointerId: 11, button: 2 })
    fireEvent.contextMenu(card, { button: 2 })
    await waitFor(() => expect(screen.getByRole("menu", { name: "Attachment actions for notes.md" })).toBeVisible())
  })

  it("renders media through the shared progressive-disclosure block", async () => {
    const media = {
      kind: "file" as const,
      name: "voice.ogg",
      url: "/voice",
      contentType: "audio/ogg",
      sizeBytes: 256,
      size: "256 B",
    }
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
    const view = rtlRender(makeTree({
      m: baseMsg({ attachments: [media] }),
      onOpenThread: vi.fn(),
    }))

    expect(view.container.querySelectorAll("audio, video")).toHaveLength(0)
    fireEvent.click(view.getByRole("button", { name: "Play voice.ogg", exact: true }))
    await act(async () => { await Promise.resolve() })
    const player = view.container.querySelector("audio")
    expect(player).not.toBeNull()
    expect(player).toHaveAttribute("src", "/voice")
    expect(play).toHaveBeenCalledOnce()
    expect(play.mock.contexts[0]).toBe(player)
    fireEvent.click(view.getByRole("button", { name: "Pause voice.ogg", exact: true }))
    expect(pause).toHaveBeenCalledOnce()
    expect(pause.mock.contexts[0]).toBe(player)
    expect(view.getByRole("button", { name: "Play voice.ogg", exact: true })).toBeEnabled()
  })


})

describe("Message lazy overlays", () => {

  it("does not swap menu shells when portal close reveals the pointer over restored focus", () => {
    const focused = {} as Element
    const row = { contains: vi.fn((target: Node | null) => target === focused) }

    expect(shouldAdoptDesktopMenuInput("mouse", row, focused)).toBe(false)
    expect(shouldAdoptDesktopMenuInput("mouse", row, null)).toBe(true)
    expect(shouldAdoptDesktopMenuInput("touch", row, null)).toBe(false)
  })


  it("keeps coarse swipe reply available after the row sees mouse input", () => {
    const onReply = vi.fn()
    const view = mount({ hoverCapable: false, onReply })
    activate(view)
    swipe(view)
    expect(onReply).toHaveBeenCalledOnce()
  })


  it("does not remount the row when the pointer enters an author button", () => {
    const onOpenProfile = vi.fn()
    const view = mount({ onOpenProfile, onReply: vi.fn() })
    const author = view.getByRole("button", { name: "Alice", exact: true })
    const originalRow = row(view)
    fireEvent.pointerEnter(author, { pointerType: "mouse" })
    expect(view.getByRole("button", { name: "Alice", exact: true })).toBe(author)
    expect(row(view)).toBe(originalRow)
    fireEvent.click(author)
    expect(onOpenProfile).toHaveBeenCalledOnce()
    expect(shouldActivateMessageOverlays(author)).toBe(false)
    expect(shouldActivateMessageOverlays(body(view))).toBe(true)
  })


  it("keeps the first author click live while lazy overlays are inactive", () => {
    const onOpenProfile = vi.fn()
    const view = mount({ onOpenProfile, onReply: vi.fn() })
    const author = view.getByRole("button", { name: "Alice", exact: true })
    fireEvent.pointerEnter(author, { pointerType: "mouse" })
    expect(screen.queryByRole("menu")).toBeNull()
    expect(view.queryByRole("button", { name: "Reply", exact: true })).toBeNull()
    const click = new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 20 })
    act(() => { author.dispatchEvent(click) })
    expect(onOpenProfile).toHaveBeenCalledOnce()
    expect(onOpenProfile.mock.calls[0][0]).toBe("Alice")
    expect(onOpenProfile.mock.calls[0][1].nativeEvent).toBe(click)
    expect(onOpenProfile.mock.calls[0].slice(2)).toEqual([undefined, "u1"])
  })


  it("keeps menu contents and toolbar lazy with a stable disabled root until activation", async () => {
    const onReply = vi.fn()
    const view = mount({ onReply, onReact: vi.fn() })
    const originalRow = row(view)
    expect(screen.queryByRole("menu")).toBeNull()
    expect(view.queryByRole("button", { name: "Reply", exact: true })).toBeNull()
    expect(view.queryByTestId(tid.reactionAdd("m1"))).toBeNull()
    activate(view)
    expect(row(view)).toBe(originalRow)
    fireEvent.click(view.getByRole("button", { name: "Reply", exact: true }))
    expect(onReply).toHaveBeenCalledOnce()
    await contextMenu(view)
    expect(screen.getByRole("menuitem", { name: "Reply", exact: true })).toBeVisible()
    expect(row(view)).toBe(originalRow)
  })


  it.each([
    ["Retry", (onRetry: ReturnType<typeof vi.fn>, _onDismiss: ReturnType<typeof vi.fn>) => onRetry],
    ["Dismiss", (_onRetry: ReturnType<typeof vi.fn>, onDismiss: ReturnType<typeof vi.fn>) => onDismiss],
  ])("keeps a failed row out of lazy overlays so pointerenter → first %s click fires once", (label, expectedCallback) => {
    const onRetry = vi.fn()
    const onDismiss = vi.fn()
    const view = mount({ m: baseMsg({ failed: true }), onCopy: vi.fn(), onRetry, onDismiss })
    const originalRow = row(view)
    fireEvent.pointerEnter(row(view), { pointerType: "mouse" })
    expect(row(view)).toBe(originalRow)
    expect(screen.queryByRole("menu")).toBeNull()
    expect(view.queryByRole("button", { name: "More actions", exact: true })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: label === "Dismiss" ? "Dismiss" : "Message failed to send. Click to retry.", exact: true }))
    expect(expectedCallback(onRetry, onDismiss)).toHaveBeenCalledOnce()
    expect(label === "Dismiss" ? onRetry : onDismiss).not.toHaveBeenCalled()
  })


})

describe("Message selected-text menu focus", () => {

  it("retains keyboard focus policy through close and leaves pointer focus alone", async () => {
    const view = mount({ m: baseMsg({ content: "selected message" }), hoverCapable: true, onCopy: vi.fn() })
    activate(view)
    selectText(body(view))
    await contextMenu(view)
    await closeMenu()
    expect(row(view)).toHaveFocus()
    const outsideButton = document.createElement("button")
    outsideButton.textContent = "Outside target"
    document.body.append(outsideButton)
    try {
      selectText(body(view))
      await contextMenu(view)
      fireEvent.pointerDown(outsideButton, { pointerType: "mouse", button: 0 })
      outsideButton.focus()
      fireEvent.click(outsideButton)
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
      expect(outsideButton).toHaveFocus()
      window.getSelection()?.removeAllRanges()
      await contextMenu(view)
      await closeMenu()
      view.unmount()
      outsideButton.focus()
      fireEvent.keyDown(document, { key: "Escape" })
      expect(outsideButton).toHaveFocus()
    } finally { outsideButton.remove() }
  })

  it("opens the context menu via Shift+F10, invokes full-message copy, and restores trigger focus", async () => {
    const onCopy = vi.fn()
    const view = mount({ m: baseMsg({ content: "keyboard copy phrase" }), hoverCapable: true, onCopy })
    activate(view)
    const trigger = view.container.querySelector<HTMLElement>('[data-slot="context-menu-trigger"]')!
    trigger.focus()
    fireEvent.keyDown(trigger, { key: "F10", shiftKey: true })
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text", exact: true }))
    expect(onCopy).toHaveBeenCalledExactlyOnceWith(undefined)
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    expect(trigger.contains(document.activeElement)).toBe(true)

    fireEvent.keyDown(trigger, { key: "F10", shiftKey: true })
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
    await closeMenu()
    expect(trigger.contains(document.activeElement)).toBe(true)
  })

  it("omits the author header on grouped rows while keeping the hover More actions toolbar reachable", async () => {
    const onCopy = vi.fn()
    const view = mount({
      m: baseMsg({ grouped: true, content: "Grouped message body" }),
      hoverCapable: true,
      onCopy,
    })
    expect(view.container.querySelectorAll("[data-message-author-line]")).toHaveLength(0)
    expect(view.queryByRole("button", { name: "Alice", exact: true })).toBeNull()
    activate(view)
    const more = view.getByRole("button", { name: "More actions", exact: true })
    expect(more).toBeVisible()
    fireEvent.click(more)
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Copy Text", exact: true })).toBeVisible())
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text", exact: true }))
    expect(onCopy).toHaveBeenCalledOnce()
  })

  it("locks thread pill width across hover with a stacked opacity grid and preserves truncation", () => {
    const onOpenThread = vi.fn()
    const view = mount({
      m: baseMsg({
        content: "Thread opener",
        thread: { id: "th1", messageCount: 3, lastReplyAt: "2026-06-01T12:05:00Z" },
      }),
      onOpenThread,
    })
    const pill = view.getByTestId(tid.threadIndicator("m1"))
    const lastReply = pill.querySelector<HTMLElement>("[data-thread-pill-last-reply]")
    const cta = pill.querySelector<HTMLElement>("[data-thread-pill-cta]")
    expect(lastReply).not.toBeNull()
    expect(cta).not.toBeNull()
    expect(lastReply?.parentElement).toBe(cta?.parentElement)
    expect(lastReply?.parentElement?.className).toContain("inline-grid")
    expect(lastReply?.parentElement?.className).toContain("min-w-0")
    expect(lastReply?.className).toContain("col-start-1")
    expect(lastReply?.className).toContain("row-start-1")
    expect(lastReply?.className).toContain("truncate")
    expect(lastReply?.className).toContain("group-hover/thread:opacity-0")
    expect(lastReply?.className).not.toContain("group-hover/thread:hidden")
    expect(cta?.className).toContain("col-start-1")
    expect(cta?.className).toContain("row-start-1")
    expect(cta?.className).toContain("truncate")
    expect(cta?.className).toContain("opacity-0")
    expect(cta?.className).toContain("group-hover/thread:opacity-100")
    expect(cta?.className).not.toContain("group-hover/thread:inline")
    expect(cta).toHaveAttribute("aria-hidden", "true")
    expect(cta?.textContent?.trim()).toBe("· View thread")
    fireEvent.click(pill)
    expect(onOpenThread).toHaveBeenCalledWith("th1")
  })

  it("renders a static View thread label without hover width swap when lastReplyAt is absent", () => {
    const view = mount({
      m: baseMsg({
        content: "Thread opener without timestamp",
        thread: { id: "th2", messageCount: 1, lastReplyAt: null },
      }),
    })
    const pill = view.getByTestId(tid.threadIndicator("m1"))
    expect(pill.querySelector("[data-thread-pill-last-reply]")).toBeNull()
    const cta = pill.querySelector<HTMLElement>("[data-thread-pill-cta]")
    expect(cta).not.toBeNull()
    expect(cta?.className).not.toContain("opacity-0")
    expect(cta?.className).toContain("truncate")
    expect(cta?.textContent?.trim()).toBe("· View thread")
  })

  it("renders a subtle pin indicator inside pinned message-area thread capsules without breaking hover width stability", () => {
    const pinnedView = mount({
      m: baseMsg({
        id: "m-pin",
        content: "Pinned thread opener",
        thread: {
          id: "th-pin",
          name: "incident-runbook",
          messageCount: 6,
          lastReplyAt: "2026-06-01T12:05:00Z",
          pinnedAt: "2026-06-01T12:10:00Z",
        },
      }),
      onOpenThread: vi.fn(),
    })
    const pill = pinnedView.getByTestId(tid.threadIndicator("m-pin"))
    const pinBadge = pinnedView.getByTestId(tid.messageThreadPinnedBadge("th-pin"))
    expect(pill).toContainElement(pinBadge)
    expect(pill.querySelector("[data-thread-pill-last-reply]")?.parentElement?.className).toContain("inline-grid")
    pinnedView.unmount()

    const unpinnedView = mount({
      m: baseMsg({
        id: "m-plain",
        content: "Unpinned thread opener",
        thread: { id: "th-plain", name: "triage", messageCount: 2, lastReplyAt: "2026-06-01T12:05:00Z", pinnedAt: null },
      }),
      onOpenThread: vi.fn(),
    })
    expect(unpinnedView.queryByTestId(tid.messageThreadPinnedBadge("th-plain"))).toBeNull()
    unpinnedView.unmount()

    const deletedPinnedView = mount({
      m: baseMsg({
        id: "m-del-pin",
        content: "",
        deletedAt: "2026-06-01T12:15:00Z",
        thread: { id: "th-del-pin", name: "kept", messageCount: 3, lastReplyAt: "2026-06-01T12:05:00Z", pinnedAt: "2026-06-01T12:10:00Z" },
      }),
      onOpenThread: vi.fn(),
    })
    expect(deletedPinnedView.getByTestId(tid.messageThreadPinnedBadge("th-del-pin"))).toBeInTheDocument()
  })

  it("renders BotTriggerRequestCard for bot_trigger_request messages and hides actions in readOnly mode", () => {
    const botTrigger = {
      requestId: "req-msg-1",
      status: "pending" as const,
      requesterId: "bot-1",
      ownerUserId: "u1",
      createdAt: "2026-12-08T10:00:00.000Z",
      resolvedAt: null,
      action: "create" as const,
      provider: "github" as const,
      category: "webhook" as const,
      transport: "cloud_webhook" as const,
      targetTriggerId: null,
      targetName: "alook CI",
      reason: "Watch CI failures on main.",
      create: {
        name: "alook CI",
        eventFilter: ["workflow_run.completed"],
        instruction: "Summarize failures.",
      },
      result: null,
    }

    const view = mount({
      m: baseMsg({ type: "bot_trigger_request", content: "", botTrigger }),
      viewerUserId: "u1",
    })
    expect(view.getByTestId(tid.botTriggerRequestCard)).toBeInTheDocument()
    expect(view.getByTestId(tid.botTriggerApprove)).toBeInTheDocument()

    view.rerender(
      makeTree({
        m: baseMsg({ type: "bot_trigger_request", content: "", botTrigger }),
        viewerUserId: "u1",
        readOnly: true,
        onOpenThread: vi.fn(),
      }),
    )
    expect(view.getByTestId(tid.botTriggerRequestCard)).toBeInTheDocument()
    expect(view.queryByTestId(tid.botTriggerApprove)).toBeNull()
  })

  it("enforces botId === authorId defense-in-depth before enabling EmailSendApprovalCard actions (P2-3)", () => {
    const emailSendApproval = {
      kind: "email_send_approval" as const,
      botId: "bot-1",
      approvalId: "emap_p2_3",
      triggerId: "bwh_gm_1",
      accountEmail: "owner@gmail.com",
      digest: "a".repeat(64),
      expiresAt: "2026-12-22T09:00:00.000Z",
      status: "pending" as const,
      decidedAt: null,
      summary: {
        to: ["alice@example.com"],
        cc: [],
        bcc: [],
        subject: "Status update",
        attachmentCount: 0,
        attachments: [],
        snippet: "Ready to ship.",
        bodyTruncated: false,
        bodyCharLength: 14,
      },
    }

    const validView = mount({
      m: baseMsg({ authorId: "bot-1", authorName: "Maia", content: "", emailSendApproval }),
      viewerUserId: "u1",
    })
    expect(validView.getByTestId(tid.emailSendApprovalCard)).toBeInTheDocument()
    expect(validView.getByTestId(tid.emailSendApprove)).toBeInTheDocument()

    validView.rerender(
      makeTree({
        m: baseMsg({
          authorId: "bot-1",
          authorName: "Maia",
          content: "",
          emailSendApproval: { ...emailSendApproval, botId: "bot-other" },
        }),
        viewerUserId: "u1",
        onOpenThread: vi.fn(),
      }),
    )
    expect(validView.getByTestId(tid.emailSendApprovalCard)).toBeInTheDocument()
    expect(validView.queryByTestId(tid.emailSendApprove)).toBeNull()
    expect(validView.queryByTestId(tid.emailSendDecline)).toBeNull()

    // P2-B: email send approval cards cannot be shared/forwarded even with fallback text
    const approvalMsgWithFallback = baseMsg({
      authorId: "bot-1",
      authorName: "Maia",
      content: "Email send approval fallback text",
      emailSendApproval,
    })
    expect(messageCanShare(approvalMsgWithFallback)).toBe(false)
    validView.rerender(
      makeTree({
        m: approvalMsgWithFallback,
        viewerUserId: "u1",
        onOpenThread: vi.fn(),
        onShareSingle: vi.fn(),
      }),
    )
    expect(validView.queryByRole("menuitem", { name: /share|forward/i })).toBeNull()
    expect(validView.queryByRole("button", { name: /share|forward/i })).toBeNull()
  })

  it("renders the thread pill wrapper without extra bottom margin", () => {
    const view = mount({
      m: baseMsg({
        content: "Thread spacing check",
        thread: { id: "th3", messageCount: 2, lastReplyAt: "2026-06-01T12:05:00Z" },
      }),
    })
    const pill = view.getByTestId(tid.threadIndicator("m1"))
    expect(pill.parentElement?.className).toContain("-mt-0.5")
    expect(pill.parentElement?.className).not.toContain("mb-1.5")
  })

  it("renders high-contrast selection surface and checkbox markers in select mode", () => {
    const view = mount({
      m: baseMsg({ content: "Selectable message" }),
      selectMode: true,
      selected: true,
      onToggleSelect: vi.fn(),
    })
    const messageRow = row(view)
    expect(messageRow).toHaveAttribute("data-msg-selected", "true")
    expect(messageRow.className).toContain("dark:bg-primary/24")
    expect(messageRow.className).toContain("dark:ring-primary/55")
    const checkbox = view.container.querySelector("[data-message-selection-checkbox]")
    expect(checkbox).not.toBeNull()
    expect(checkbox).toHaveAttribute("aria-checked", "true")
  })

  it("renders a muted non-interactive DeletedMessageRow preserving clickable thread pill when deletedAt is set", () => {
    const onOpenThread = vi.fn()
    const view = mount({
      m: baseMsg({
        id: "m_tomb",
        content: "",
        deletedAt: "2026-08-24T01:05:00.000Z",
        thread: { id: "th_surviving", messageCount: 3, lastReplyAt: "2026-08-24T01:04:00.000Z" },
      }),
      onOpenThread,
      onDelete: vi.fn(),
      viewerUserId: "u1",
    })
    const tomb = view.getByTestId(tid.messageDeleted("m_tomb"))
    expect(tomb).toHaveAttribute("data-msg-deleted", "true")
    expect(tomb).toHaveTextContent("This message was deleted")
    const threadPill = view.getByTestId(tid.threadIndicator("m_tomb"))
    fireEvent.click(threadPill)
    expect(onOpenThread).toHaveBeenCalledWith("th_surviving")
  })

  it("gates Delete Message menu item to author or public-channel moderator only", async () => {
    const onDelete = vi.fn()
    // Author sees Delete Message on confirmed message
    const ownView = mount({
      m: baseMsg({ id: "m_own", seq: 1, authorId: "u1", content: "my msg" }),
      viewerUserId: "u1",
      onDelete,
    })
    const ownMenu = await contextMenu(ownView)
    const delItem = within(ownMenu).getByRole("menuitem", { name: "Delete Message" })
    fireEvent.click(delItem)
    expect(onDelete).toHaveBeenCalledOnce()
    ownView.unmount()

    // Non-author without canModerateDelete does NOT see Delete Message
    const otherView = mount({
      m: baseMsg({ id: "m_other", seq: 2, authorId: "u_photo", content: "other msg" }),
      viewerUserId: "u1",
      canModerateDelete: false,
      onCopy: vi.fn(),
      onDelete,
    })
    const otherMenu = await contextMenu(otherView)
    expect(within(otherMenu).queryByRole("menuitem", { name: "Delete Message" })).toBeNull()
    await closeMenu()
    otherView.unmount()

    // Public-channel moderator DOES see Delete Message on another user's message
    const modView = mount({
      m: baseMsg({ id: "m_mod", seq: 3, authorId: "u_photo", content: "other msg" }),
      viewerUserId: "u1",
      canModerateDelete: true,
      onDelete,
    })
    const modMenu = await contextMenu(modView)
    expect(within(modMenu).getByRole("menuitem", { name: "Delete Message" })).toBeVisible()
    await closeMenu()
  })

  it("shortens Bedrock workTurn model metadata and keeps author + timestamp shrink-0 while truncating metadata", () => {
    const bedrockId = "anthropic.claude-haiku-4-5-20251001-v1:0"
    const view = mount({
      m: baseMsg({
        id: "m_work_bedrock",
        seq: 10,
        authorName: "Assistant",
        content: "Done",
        workTurn: {
          turnId: "turn_bedrock_1",
          runtime: "claude",
          model: bedrockId,
          effort: "high",
          status: "completed",
          blocks: [{ type: "text", text: "Done" }],
        },
      }),
    })
    const authorLine = view.container.querySelector("[data-message-author-line]")!
    const author = within(authorLine as HTMLElement).getByTitle("Claude")
    const metadata = authorLine.querySelector("[data-message-author-metadata]")!
    const time = authorLine.querySelector("time")!

    expect(author).toHaveClass("shrink-0", "whitespace-nowrap")
    expect(metadata).toHaveClass("min-w-0", "truncate")
    expect(metadata).toHaveAttribute("title", bedrockId)
    expect(metadata).toHaveTextContent("Haiku 4.5 · high")
    expect(time).toHaveClass("shrink-0", "whitespace-nowrap")
    expect(time.textContent).not.toContain(bedrockId)
    expect(time.textContent).not.toContain("Haiku")
  })

  it("renders Work Thread approval cards under the Work Agent avatar and header rather than the human owner", () => {
    const approvalMsg = baseMsg({
      id: "m_wt_approval",
      seq: 12,
      authorId: "u_owner",
      authorName: "OwnerHuman",
      content: "Request to create 1 bot",
      botCreation: {
        requestId: "req_wt_1",
        requesterId: "u_owner",
        ownerUserId: "u_owner",
        status: "pending",
        createdAt: "2026-01-01T10:00:20.000Z",
        resolvedAt: null,
        bots: [{
          itemId: "item_wt_1",
          name: "Mira",
          description: "Helper bot",
          reason: "Same configuration as thread",
          machineId: "mach_1",
          machineName: "MacBook",
          backendId: "antigravity",
          model: "gemini-4-neon",
          reasoningEffort: "high",
          createdBot: null,
        }],
      },
    })

    const withRuntime = mount({
      m: approvalMsg,
      viewerUserId: "u_owner",
      workAgentRuntime: "antigravity",
    })
    expect(withRuntime.container.querySelector('[data-slot="work-turn-avatar"]')).not.toBeNull()
    expect(withRuntime.container.querySelector('[data-slot="work-turn-header"]')).not.toBeNull()
    expect(withRuntime.container.querySelector("[data-message-author-line]")).toHaveTextContent("Antigravity")
    expect(withRuntime.container.querySelector("[data-message-author-line]")?.textContent).not.toContain("OwnerHuman")
    expect(withRuntime.queryByRole("button", { name: /Open OwnerHuman profile/i })).toBeNull()
    withRuntime.unmount()

    const fallbackView = mount({
      m: approvalMsg,
      viewerUserId: "u_owner",
    })
    expect(fallbackView.container.querySelector('[data-slot="work-turn-avatar"]')).not.toBeNull()
    expect(fallbackView.container.querySelector("[data-message-author-line]")).toHaveTextContent("Work Agent")
  })

})

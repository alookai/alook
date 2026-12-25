import { hasHorizontalScrollableAncestor } from "@/components/ui/swipe-gesture-policy"
import type { RenderMsg } from "@/lib/community/models/message"

const MESSAGE_CONTROL_SELECTOR = "button, a, input, textarea, select, [role=button], [data-message-controls]"
const MESSAGE_INTERACTIVE_SURFACE_SELECTOR = [
  "[data-genui-preview]",
  "[data-genui-surface]",
  "[data-genui-error]",
  "[data-html-preview]",
  "[data-message-interactive-surface]",
].join(", ")
export const MESSAGE_TOUCH_CONTROL_SELECTOR = [
  MESSAGE_CONTROL_SELECTOR,
  MESSAGE_INTERACTIVE_SURFACE_SELECTOR,
  "label",
  "summary",
  "[role=tab]",
  "[role=switch]",
  "[role=checkbox]",
  "[role=slider]",
].join(", ")
const MESSAGE_REACTION_STRIP_SELECTOR = "[data-message-reaction-strip]"

export type MessageMenuPointAnchor = {
  getBoundingClientRect: () => DOMRect
}

export type SwipeVisualState = {
  offset: number
  active: boolean
  crossed: boolean
}

export function messageCanShare(m: RenderMsg, compact?: boolean): boolean {
  if (
    compact
    || m.approval
    || m.botCreation
    || m.serverSetup
    || m.botTrigger
    || m.emailSendApproval
    || m.decisionCard
    || m.botError
    || m.botMemoryUpdate
  ) {
    return false
  }
  return Boolean(
    (m.content ?? "").trim()
    || m.forwarded
    || m.attachments?.length
    || m.pages?.length,
  )
}

export function shouldActivateMessageOverlays(target: EventTarget | null): boolean {
  const element = target as { closest?: (selector: string) => unknown } | null
  return !element?.closest?.(MESSAGE_CONTROL_SELECTOR)
}

export function shouldAllowTouchMessageSurfaceAction(target: EventTarget | null): boolean {
  const element = target as { closest?: (selector: string) => unknown } | null
  return !element?.closest?.(MESSAGE_TOUCH_CONTROL_SELECTOR)
}

export function shouldIgnoreMessageSwipeReplyTarget(
  target: EventTarget | null,
  row: HTMLElement,
): boolean {
  if (hasHorizontalScrollableAncestor(target, row)) return true
  const start = target instanceof Element
    ? target
    : target instanceof Node
      ? target.parentElement
      : null
  if (!start || !row.contains(start)) return false
  for (let element: Element | null = start; element && element !== row; element = element.parentElement) {
    if (element.hasAttribute("data-swipe-ignore")) return true
    if (element.matches(MESSAGE_INTERACTIVE_SURFACE_SELECTOR)) return true
    const baseUiIgnore = element.getAttribute("data-base-ui-swipe-ignore")
    if (baseUiIgnore === "" || baseUiIgnore === "x") return true
  }
  return false
}

export function isMessageReactionStripTarget(target: EventTarget | null): boolean {
  const element = target as { closest?: (selector: string) => unknown } | null
  return Boolean(element?.closest?.(MESSAGE_REACTION_STRIP_SELECTOR))
}

export function messageEventBelongsToRow(
  target: EventTarget | null,
  row: Pick<HTMLElement, "contains">,
): boolean {
  return row.contains(target as Node | null)
}

export function shouldAdoptDesktopMenuInput(
  pointerType: string | null,
  row: Pick<HTMLElement, "contains">,
  activeElement: Element | null,
): boolean {
  if (pointerType !== "mouse") return false
  return !row.contains(activeElement)
}

export function shouldSuppressTouchMenuOpen({
  nestedControl,
  selectionInsideRow,
  longPress,
}: {
  nestedControl: boolean
  selectionInsideRow: boolean
  longPress: boolean
}): boolean {
  return nestedControl || selectionInsideRow || longPress
}

type RowSelection = Pick<Selection, "isCollapsed" | "anchorNode" | "focusNode">
  & Partial<Pick<Selection, "rangeCount" | "getRangeAt">>

export function selectionBelongsToRow(
  selection: RowSelection | null,
  row: Pick<HTMLElement, "contains">,
): boolean {
  if (!selection || selection.isCollapsed) return false
  if ((!!selection.anchorNode && row.contains(selection.anchorNode))
    || (!!selection.focusNode && row.contains(selection.focusNode))) return true
  for (let index = 0; index < (selection.rangeCount ?? 0); index += 1) {
    if (selection.getRangeAt?.(index).intersectsNode(row as Node)) return true
  }
  return false
}

export function createMessageMenuPointAnchor(clientX: number, clientY: number): MessageMenuPointAnchor {
  const rect = {
    x: clientX,
    y: clientY,
    top: clientY,
    right: clientX,
    bottom: clientY,
    left: clientX,
    width: 0,
    height: 0,
    toJSON: () => ({
      x: clientX,
      y: clientY,
      top: clientY,
      right: clientX,
      bottom: clientY,
      left: clientX,
      width: 0,
      height: 0,
    }),
  } satisfies DOMRect

  return { getBoundingClientRect: () => rect }
}

export function messageLinkPointerType(
  event: Pick<Event, "type"> & {
    pointerType?: unknown
    sourceCapabilities?: { firesTouchEvents?: boolean } | null
  } | null | undefined,
): string | null {
  if (!event) return null
  if (typeof event.pointerType === "string" && event.pointerType) return event.pointerType
  if (event.sourceCapabilities?.firesTouchEvents) return "touch"
  return null
}

export function messageLinkClickUsesMenu({
  clickPointerType,
  capturedPointerType,
  hoverCapable,
  desktopInputSeen = false,
}: {
  clickPointerType: string | null
  capturedPointerType: string | null
  hoverCapable: boolean
  desktopInputSeen?: boolean
}): boolean {
  const pointerType = clickPointerType ?? capturedPointerType
  if (pointerType === "touch" || pointerType === "pen") return true
  if (pointerType === "mouse") return false
  return !(hoverCapable || desktopInputSeen)
}

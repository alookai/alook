"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useRef } from "react"
import type React from "react"
import { isKeyboardContextMenu, isSecondaryContextPointer } from "@/components/ui/context-menu"
import { usePageSwipeStart } from "@/components/ui/swipe-container"
import { triggerMobileHaptic, triggerMobileHapticOrVibrate } from "@/lib/mobile-haptics"
import { isAttachmentContextMenuTarget } from "./media/attachment-context-menu"
import type { MessageExternalLinkTarget } from "./markdown/message-external-link"
import type { MessageMenuHandlers } from "./message-menu"
import {
  useMessageOverlayToolbarActive,
  useMessageOverlayToolbarOpen,
  type MessageOverlayHost,
} from "./message-overlay-host"
import {
  advanceMobileReplyGesture,
  beginMobileReplyGesture,
  movedBeyondLongPressTolerance,
  shouldCommitMobileReply,
  shouldSuppressClickAfterMobileReplyGesture,
  type MobileReplyGesture,
} from "./mobile-message-gesture"
import {
  MESSAGE_TOUCH_CONTROL_SELECTOR,
  createMessageMenuPointAnchor,
  isMessageReactionStripTarget,
  messageEventBelongsToRow,
  messageLinkClickUsesMenu,
  messageLinkPointerType,
  selectionBelongsToRow,
  shouldActivateMessageOverlays,
  shouldAdoptDesktopMenuInput,
  shouldAllowTouchMessageSurfaceAction,
  shouldIgnoreMessageSwipeReplyTarget,
  shouldSuppressTouchMenuOpen,
  type MessageMenuPointAnchor,
  type SwipeVisualState,
} from "./message-interaction-helpers"
import type { StandaloneMessageOverlayController } from "./standalone-message-menu-shell"

export function useMessageInteractions({
  messageId,
  overlayHost,
  standaloneOverlay,
  interactive,
  selectMode,
  selectable,
  hoverCapable,
  isBotCreation,
  disableSwipeReply = false,
  menuHandlers,
  onCopy,
  onReply,
  onToggleSelect,
  resolveExternalLinkTarget,
}: {
  messageId: string
  overlayHost: MessageOverlayHost | null
  standaloneOverlay?: StandaloneMessageOverlayController
  interactive: boolean
  selectMode?: boolean
  selectable?: boolean
  hoverCapable: boolean
  isBotCreation: boolean
  disableSwipeReply?: boolean
  menuHandlers: Omit<MessageMenuHandlers, "marked">
  onCopy?: (selectedText?: string) => void
  onReply?: () => void
  onToggleSelect?: () => void
  resolveExternalLinkTarget: (target: EventTarget | null) => MessageExternalLinkTarget | null
}) {
  const listToolbarActive = useMessageOverlayToolbarActive(overlayHost, messageId)
  const listToolbarOpen = useMessageOverlayToolbarOpen(overlayHost, messageId)
  const pageSwipe = usePageSwipeStart()
  const [menuInputModality, setMenuInputModality] = useAtom(useCreateAtom<"desktop" | "touch" | null>(null))
  const linkPointerRef = useRef<{
    href: string
    pointerType: string | null
  } | null>(null)
  const keyboardLinkActivationRef = useRef(false)
  const dismissTap = useRef<{ editor: HTMLElement | null; menu: boolean } | null>(null)
  const touchStartedAt = useRef<number | null>(null)
  const suppressLongPressClick = useRef(false)
  const swipeGestureRef = useRef<{ pointerId: number; gesture: MobileReplyGesture } | null>(null)
  const ignoredSwipeStartRef = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const [swipeVisual, setSwipeVisual] = useAtom(useCreateAtom<SwipeVisualState>({ offset: 0, active: false, crossed: false }))

  const cancelReplySwipe = () => {
    swipeGestureRef.current = null
    ignoredSwipeStartRef.current = null
    suppressLongPressClick.current = true
    setSwipeVisual({ offset: 0, active: false, crossed: false })
  }

  const toolbarOpen = overlayHost ? listToolbarOpen : (standaloneOverlay?.localToolbarOpen ?? false)
  const setToolbarOpen = (open: boolean) => {
    if (overlayHost) overlayHost.setToolbarOpen(messageId, open)
    else standaloneOverlay?.setLocalToolbarOpen(open)
  }

  const touchInputCapable = !hoverCapable
  const desktopMenuInputActive = menuInputModality === "desktop"
  const touchFallbackActive = menuInputModality === "touch"
    || (!desktopMenuInputActive && touchInputCapable)
  const touchMenuActive = touchFallbackActive || (standaloneOverlay?.touchMenuOpen ?? false)
  const contextMenuEnabled = (overlayHost ? true : (standaloneOverlay?.activated ?? false)) && !selectMode && !touchMenuActive
  const toolbarMounted = interactive && !selectMode && (
    overlayHost
      ? listToolbarActive
      : Boolean(standaloneOverlay?.localHovered || standaloneOverlay?.localToolbarOpen)
  )
  const swipePointerEnabled = interactive && touchInputCapable && !selectMode && !isBotCreation && !disableSwipeReply
  const swipeReplyEnabled = swipePointerEnabled && !!onReply
  const reactionOverlayReady = overlayHost
    ? listToolbarActive
    : Boolean(standaloneOverlay?.activated || standaloneOverlay?.localToolbarOpen)

  const activateRowOverlay = () => {
    if (overlayHost) {
      overlayHost.setHovered(messageId)
    } else {
      standaloneOverlay?.activate()
    }
  }
  const deactivateRowOverlay = () => {
    if (overlayHost) {
      overlayHost.clearHovered(messageId)
    } else {
      standaloneOverlay?.deactivate()
    }
  }
  const activateOverlays = interactive && !selectMode
    ? (event: React.SyntheticEvent<HTMLElement>) => {
        if (shouldActivateMessageOverlays(event.target)) activateRowOverlay()
      }
    : undefined
  const activateLinkOrOverlays = interactive && !selectMode
    ? (event: React.SyntheticEvent<HTMLElement>) => {
        if (resolveExternalLinkTarget(event.target)) {
          activateRowOverlay()
        } else {
          activateOverlays?.(event)
        }
      }
    : undefined
  const handleHoverActivation = (event: React.PointerEvent<HTMLElement>) => {
    if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
    const pointerType = messageLinkPointerType(event.nativeEvent)
    if (pointerType === "mouse") {
      const activeElement = typeof document === "undefined" ? null : document.activeElement
      if (shouldAdoptDesktopMenuInput(pointerType, event.currentTarget, activeElement)) {
        setMenuInputModality("desktop")
      }
      if (isMessageReactionStripTarget(event.target)) {
        activateRowOverlay()
      } else {
        activateLinkOrOverlays?.(event)
      }
    } else if (hoverCapable) {
      if (isMessageReactionStripTarget(event.target)) {
        activateRowOverlay()
      } else {
        activateOverlays?.(event)
      }
    }
  }
  const onPointerEnter = interactive && !selectMode ? handleHoverActivation : undefined

  const openSharedContextMenu = (
    rowElement: HTMLElement,
    target: EventTarget | null,
    anchor: MessageMenuPointAnchor,
    fromKeyboard: boolean,
  ) => {
    if (!overlayHost) return
    const selection = window.getSelection?.() ?? null
    const selectedText = selectionBelongsToRow(selection, rowElement)
      ? selection?.toString() || null
      : null
    const targetLink = resolveExternalLinkTarget(target)
    overlayHost.openMenu({
      kind: "context",
      messageId,
      anchor,
      rowEl: rowElement,
      restoreFocusOnKeyboardClose: fromKeyboard || Boolean(selectedText),
      linkTarget: targetLink,
      handlers: {
        ...menuHandlers,
        onCopy: onCopy ? () => onCopy(selectedText ?? undefined) : undefined,
      },
    })
  }

  const onKeyDownCapture = interactive && !selectMode
    ? (event: React.KeyboardEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        if (isKeyboardContextMenu(event.nativeEvent) && isAttachmentContextMenuTarget(event.target)) return
        dismissTap.current = null
        if (overlayHost && isKeyboardContextMenu(event.nativeEvent)) {
          event.preventDefault()
          setMenuInputModality("desktop")
          const rect = event.currentTarget.getBoundingClientRect()
          openSharedContextMenu(
            event.currentTarget,
            event.target,
            createMessageMenuPointAnchor(rect.left + 24, rect.top + 24),
            true,
          )
          return
        }
        if (
          (event.key === "Enter" || event.key === " ")
          && !shouldActivateMessageOverlays(event.target)
        ) {
          keyboardLinkActivationRef.current = !!resolveExternalLinkTarget(event.target)
          return
        }
        keyboardLinkActivationRef.current = false
        setMenuInputModality("desktop")
        activateLinkOrOverlays?.(event)
      }
    : undefined

  const onPointerLeave = interactive && !selectMode
    ? () => { deactivateRowOverlay() }
    : undefined

  const onPointerDownCapture = interactive && !selectMode
    ? (event: React.PointerEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        if (isSecondaryContextPointer(event.nativeEvent)
          && selectionBelongsToRow(window.getSelection?.() ?? null, event.currentTarget)) {
          event.preventDefault()
        }
        keyboardLinkActivationRef.current = false
        const target = resolveExternalLinkTarget(event.target)
        const pointerType = messageLinkPointerType(event.nativeEvent)
        const active = document.activeElement
        const allowTouchSurface = shouldAllowTouchMessageSurfaceAction(event.target)
        dismissTap.current = (pointerType === "touch" || pointerType === "pen") && (allowTouchSurface || !!target)
          ? {
              editor: active instanceof HTMLElement && active.matches('[contenteditable="true"], textarea, input:not([type]), input[type="text"], input[type="search"]') ? active : null,
              menu: !!document.querySelector('[data-message-touch-menu][data-open]'),
            }
          : null
        if (pointerType === "mouse") {
          if (shouldActivateMessageOverlays(event.target)) setMenuInputModality("desktop")
        } else if ((pointerType === "touch" || pointerType === "pen") && allowTouchSurface) {
          setMenuInputModality("touch")
        }
        linkPointerRef.current = target && event.button === 0
          ? { href: target.href, pointerType }
          : null
      }
    : undefined

  const onPointerCancelCapture = interactive
    ? (event: React.PointerEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        linkPointerRef.current = null
        dismissTap.current = null
      }
    : undefined

  const onPointerDown = swipePointerEnabled
    ? (event: React.PointerEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        if (event.pointerType !== "touch") return
        ignoredSwipeStartRef.current = null
        if (pageSwipe.reservesReply(event)) {
          ignoredSwipeStartRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
          suppressLongPressClick.current = false
          return
        }
        if (!swipeReplyEnabled) return
        if (!shouldAllowTouchMessageSurfaceAction(event.target)
          || selectionBelongsToRow(window.getSelection(), event.currentTarget)) return
        if (shouldIgnoreMessageSwipeReplyTarget(event.target, event.currentTarget)) {
          ignoredSwipeStartRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
          suppressLongPressClick.current = false
          return
        }
        const gesture = beginMobileReplyGesture(event.clientX, event.clientY)
        if (!gesture) return
        swipeGestureRef.current = { pointerId: event.pointerId, gesture }
        setSwipeVisual({ offset: 0, active: true, crossed: false })
      }
    : undefined

  const hoverMoveRecoveryEnabled = interactive && !selectMode && !toolbarMounted
  const onPointerMove = swipePointerEnabled || hoverMoveRecoveryEnabled
    ? (event: React.PointerEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        if (event.pointerType !== "touch") {
          if (hoverMoveRecoveryEnabled) handleHoverActivation(event)
          return
        }
        if (!swipePointerEnabled) return
        const ignoredStart = ignoredSwipeStartRef.current
        if (ignoredStart) {
          if (ignoredStart.pointerId === event.pointerId) {
            suppressLongPressClick.current ||= movedBeyondLongPressTolerance(
              ignoredStart.x,
              ignoredStart.y,
              event.clientX,
              event.clientY,
            )
          }
          return
        }
        const swipe = swipeGestureRef.current
        if (!swipe || swipe.pointerId !== event.pointerId) return
        if (selectionBelongsToRow(window.getSelection(), event.currentTarget)) {
          swipeGestureRef.current = null
          setSwipeVisual({ offset: 0, active: false, crossed: false })
          return
        }
        const next = advanceMobileReplyGesture(swipe.gesture, event.clientX, event.clientY)
        swipeGestureRef.current = { ...swipe, gesture: next.gesture }
        if (next.gesture.intent === "horizontal") {
          if (swipe.gesture.intent !== "horizontal") {
            event.currentTarget.setPointerCapture?.(event.pointerId)
          }
          event.preventDefault()
        }
        if (next.fireHaptic) triggerMobileHapticOrVibrate("light", 10)
        setSwipeVisual({
          offset: next.gesture.offset,
          active: next.gesture.intent !== "rejected",
          crossed: next.gesture.thresholdCrossed,
        })
      }
    : undefined

  const onPointerUp = swipePointerEnabled
    ? (event: React.PointerEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        if (event.pointerType !== "touch") return
        if (ignoredSwipeStartRef.current?.pointerId === event.pointerId) {
          ignoredSwipeStartRef.current = null
        }
        const swipe = swipeGestureRef.current
        if (!swipe || swipe.pointerId !== event.pointerId) return
        const { gesture } = swipe
        const commit = shouldCommitMobileReply(gesture)
        swipeGestureRef.current = null
        suppressLongPressClick.current = suppressLongPressClick.current
          || shouldSuppressClickAfterMobileReplyGesture(gesture)
        setSwipeVisual({ offset: 0, active: false, crossed: false })
        if (commit) onReply?.()
      }
    : undefined

  const onPointerCancel = swipePointerEnabled
    ? (event: React.PointerEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        const swipe = swipeGestureRef.current
        if (swipe && swipe.pointerId !== event.pointerId) return
        if (ignoredSwipeStartRef.current?.pointerId === event.pointerId) {
          ignoredSwipeStartRef.current = null
          suppressLongPressClick.current = true
          return
        }
        if (!swipe) {
          suppressLongPressClick.current = true
          return
        }
        cancelReplySwipe()
      }
    : undefined

  const onLostPointerCapture = (event: React.PointerEvent<HTMLElement>) => {
    const swipe = swipeGestureRef.current
    if (event.target !== event.currentTarget || !swipe || swipe.pointerId !== event.pointerId) return
    cancelReplySwipe()
  }

  const onFocusCapture = hoverCapable
    ? (event: React.FocusEvent<HTMLElement>) => {
        if (messageEventBelongsToRow(event.target, event.currentTarget)) activateOverlays?.(event)
      }
    : undefined

  const onBlurCapture = hoverCapable
    ? (event: React.FocusEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) deactivateRowOverlay()
      }
    : undefined

  const onTouchStart = interactive && touchFallbackActive
    ? (event: React.TouchEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        touchStartedAt.current = performance.now()
        suppressLongPressClick.current = false
      }
    : undefined

  const onTouchEnd = interactive && touchFallbackActive
    ? (event: React.TouchEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        const startedAt = touchStartedAt.current
        suppressLongPressClick.current = suppressLongPressClick.current || (
          startedAt !== null && performance.now() - startedAt >= 500
        )
        touchStartedAt.current = null
      }
    : undefined

  const onTouchCancel = interactive && touchFallbackActive
    ? (event: React.TouchEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        touchStartedAt.current = null
        suppressLongPressClick.current = true
      }
    : undefined

  const onClick = selectable
    ? (event: React.MouseEvent<HTMLElement>) => {
        if (messageEventBelongsToRow(event.target, event.currentTarget)) onToggleSelect?.()
      }
    : interactive && !selectMode && touchFallbackActive
      ? (event: React.MouseEvent<HTMLElement>) => {
          if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
          const selection = window.getSelection()
          const selectionInsideRow = selectionBelongsToRow(selection, event.currentTarget)
          const nearestControl = (event.target as Element).closest(MESSAGE_TOUCH_CONTROL_SELECTOR)
          const composedControl = event.nativeEvent?.composedPath?.().find(
            (target) => target !== event.currentTarget
              && !!(target as Element).matches?.(MESSAGE_TOUCH_CONTROL_SELECTOR),
          )
          const nestedControl = !!composedControl
            || (!!nearestControl && nearestControl !== event.currentTarget)
          const suppress = shouldSuppressTouchMenuOpen({
            nestedControl,
            selectionInsideRow,
            longPress: suppressLongPressClick.current,
          })
          suppressLongPressClick.current = false
          if (!suppress) {
            triggerMobileHaptic("medium")
            const anchor = createMessageMenuPointAnchor(event.clientX, event.clientY)
            if (overlayHost) {
              overlayHost.openMenu({
                kind: "touch",
                messageId,
                anchor,
                rowEl: event.currentTarget,
                restoreFocusOnKeyboardClose: false,
                linkTarget: null,
                handlers: menuHandlers,
              })
            } else {
              standaloneOverlay?.openTouchMenu(anchor)
            }
          }
        }
      : undefined

  const onClickCapture = interactive
    ? (event: React.MouseEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        if (selectMode) {
          event.preventDefault()
          return
        }
        const dismissal = dismissTap.current
        dismissTap.current = null
        if (dismissal && (dismissal.editor || dismissal.menu) && !suppressLongPressClick.current) {
          event.preventDefault()
          event.stopPropagation()
          dismissal.editor?.blur()
          if (overlayHost) overlayHost.closeMenu()
          else standaloneOverlay?.closeTouchMenu()
          return
        }
        const target = resolveExternalLinkTarget(event.target)
        if (!target) {
          linkPointerRef.current = null
          keyboardLinkActivationRef.current = false
          return
        }
        const capturedPointer = linkPointerRef.current?.href === target.href
          ? linkPointerRef.current.pointerType
          : null
        linkPointerRef.current = null
        const keyboardInputSeen = keyboardLinkActivationRef.current
        keyboardLinkActivationRef.current = false
        if (!messageLinkClickUsesMenu({
          clickPointerType: messageLinkPointerType(event.nativeEvent),
          capturedPointerType: capturedPointer,
          hoverCapable,
          desktopInputSeen: desktopMenuInputActive || keyboardInputSeen,
        })) return

        event.preventDefault()
        event.stopPropagation()
        triggerMobileHaptic("medium")
        const anchor = createMessageMenuPointAnchor(event.clientX, event.clientY)
        if (overlayHost) {
          overlayHost.openMenu({
            kind: "touch",
            messageId,
            anchor,
            rowEl: event.currentTarget,
            restoreFocusOnKeyboardClose: false,
            linkTarget: target,
            handlers: menuHandlers,
          })
        } else {
          standaloneOverlay?.openTouchMenu(anchor, target)
        }
      }
    : undefined

  const onContextMenu = overlayHost && interactive && !selectMode
    ? (event: React.MouseEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        if (isAttachmentContextMenuTarget(event.target)) return
        if (touchMenuActive) return
        event.preventDefault()
        openSharedContextMenu(
          event.currentTarget,
          event.target,
          createMessageMenuPointAnchor(event.clientX, event.clientY),
          false,
        )
      }
    : undefined

  const onContextMenuCapture = interactive && !overlayHost
    ? (event: React.MouseEvent<HTMLElement>) => {
        if (!messageEventBelongsToRow(event.target, event.currentTarget)) return
        if (isAttachmentContextMenuTarget(event.target)) return
        const selection = window.getSelection?.() ?? null
        const selectedText = selectionBelongsToRow(selection, event.currentTarget)
          ? selection?.toString() || null
          : null
        standaloneOverlay?.captureContextMenu(selectedText, resolveExternalLinkTarget(event.target))
      }
    : undefined

  return {
    pageSwipe,
    swipeVisual,
    swipeReplyEnabled,
    touchMenuActive,
    contextMenuEnabled,
    toolbarOpen,
    setToolbarOpen,
    toolbarMounted,
    reactionOverlayReady,
    onPointerEnter,
    onPointerLeave,
    onPointerDownCapture,
    onPointerCancelCapture,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture,
    onFocusCapture,
    onBlurCapture,
    onKeyDownCapture,
    onTouchStart,
    onTouchEnd,
    onTouchCancel,
    onClick,
    onClickCapture,
    onContextMenu,
    onContextMenuCapture,
  }
}

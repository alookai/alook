import { useCallback, useMemo, type Ref, type RefObject } from "react"

type OverlayCloseInteractionType = "mouse" | "touch" | "pen" | "keyboard" | ""

type OverlayFinalFocusValue =
  | boolean
  | RefObject<HTMLElement | null>
  | ((closeType: OverlayCloseInteractionType) => boolean | HTMLElement | null | void)

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") {
    ref(value)
    return
  }
  if (ref && typeof ref === "object") {
    ref.current = value
  }
}

export function restoreOverlayFocusOnKeyboardClose(
  closeType: OverlayCloseInteractionType,
  popup?: HTMLElement | null,
): boolean {
  if (closeType !== "keyboard") return false
  const doc = popup?.ownerDocument ?? (typeof document !== "undefined" ? document : null)
  const activeEl = doc?.activeElement ?? null
  const HtmlElementCtor = doc?.defaultView?.HTMLElement ?? (typeof HTMLElement !== "undefined" ? HTMLElement : null)
  if (
    HtmlElementCtor
    && activeEl instanceof HtmlElementCtor
    && activeEl.isConnected
    && activeEl !== doc?.body
    && activeEl !== doc?.documentElement
    && (!popup || !popup.contains(activeEl))
  ) {
    return false
  }
  return true
}

export function resolveOverlayFinalFocus<T extends OverlayFinalFocusValue>(
  finalFocus: T | undefined,
  getPopup?: () => HTMLElement | null,
): T | ((closeType: OverlayCloseInteractionType) => boolean) {
  if (finalFocus !== undefined) return finalFocus
  if (!getPopup) return restoreOverlayFocusOnKeyboardClose
  return (closeType) => restoreOverlayFocusOnKeyboardClose(closeType, getPopup())
}

export function useOverlayPopupRef<T>(
  popupRef: RefObject<T | null>,
  forwardedRef?: Ref<T>,
) {
  return useCallback(
    (node: T | null) => {
      popupRef.current = node
      assignRef(forwardedRef, node)
    },
    [forwardedRef, popupRef],
  )
}

export function useOverlayFinalFocus<T extends OverlayFinalFocusValue>(
  finalFocus: T | undefined,
  popupRef: RefObject<HTMLElement | null>,
): T | ((closeType: OverlayCloseInteractionType) => boolean) {
  const defaultFinalFocus = useMemo(
    () => (closeType: OverlayCloseInteractionType) =>
      restoreOverlayFocusOnKeyboardClose(closeType, popupRef.current),
    [popupRef],
  )
  return finalFocus === undefined ? defaultFinalFocus : finalFocus
}

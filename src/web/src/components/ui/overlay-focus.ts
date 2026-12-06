import type { RefObject } from "react"

type OverlayCloseInteractionType = "mouse" | "touch" | "pen" | "keyboard" | ""

type OverlayFinalFocusValue =
  | boolean
  | RefObject<HTMLElement | null>
  | ((closeType: OverlayCloseInteractionType) => boolean | HTMLElement | null | void)

export function restoreOverlayFocusOnKeyboardClose(
  closeType: OverlayCloseInteractionType,
): boolean {
  return closeType === "keyboard"
}

export function resolveOverlayFinalFocus<T extends OverlayFinalFocusValue>(
  finalFocus: T | undefined,
): T | typeof restoreOverlayFocusOnKeyboardClose {
  return finalFocus === undefined ? restoreOverlayFocusOnKeyboardClose : finalFocus
}

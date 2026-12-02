"use client"

import { useAtom, useCreateAtom, type Atom } from "@tanstack/react-store";
import { createContext, useCallback, useContext, useMemo, type HTMLAttributes, type ReactNode } from "react"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/conversation-layout"
import {
  COMPOSER_ACCESSORY_SLOT,
  CONVERSATION_FOOTER_SLOT,
  SELECTION_FOOTER_SLOT,
  SELECTION_QUOTE_SLOT,
} from "@/lib/community/conversation-dom-contract"
import { useNativeKeyboard } from "@/hooks/use-native-keyboard"
import { useConversationPresentation } from "@/contexts/view-activity"

type ConversationFooterSlot = {
  target: HTMLDivElement | null
  setTarget: Atom<HTMLDivElement | null>["set"]
  accessoryTarget: HTMLDivElement | null
  setAccessoryTarget: Atom<HTMLDivElement | null>["set"]
  quoteTarget: HTMLDivElement | null
  setQuoteTarget: Atom<HTMLDivElement | null>["set"]
  capsuleHeight: number
  selection: Atom<boolean>
  selectionActive: boolean
  setSelectionActive: Atom<boolean>["set"]
}

const ConversationFooterSlotContext = createContext<ConversationFooterSlot | null>(null)

export function ConversationFooterSlotProvider({
  children,
  reserveAccessorySlot = false,
}: {
  children: ReactNode
  reserveAccessorySlot?: boolean
}) {
  const [target, setTarget] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const [accessoryTarget, setAccessoryTarget] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const [quoteTarget, setQuoteTarget] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const selection = useCreateAtom(false)
  const [selectionActive, setSelectionActive] = useAtom(selection)
  const presented = useConversationPresentation()
  const capsuleHeight = (reserveAccessorySlot || accessoryTarget) && presented && !selectionActive ? CONVERSATION_TAIL_SPACE_PX : 0
  const value = useMemo(() => ({
    target,
    setTarget,
    accessoryTarget,
    setAccessoryTarget,
    quoteTarget,
    setQuoteTarget,
    selection,
    selectionActive,
    setSelectionActive,
    capsuleHeight,
  }), [accessoryTarget, capsuleHeight, quoteTarget, selection, selectionActive, setAccessoryTarget, setQuoteTarget, setSelectionActive, setTarget, target])

  return (
    <ConversationFooterSlotContext.Provider value={value}>
      {children}
    </ConversationFooterSlotContext.Provider>
  )
}

export function useConversationFooterSlot(): ConversationFooterSlot | null {
  return useContext(ConversationFooterSlotContext)
}

export function ConversationFooterShell({
  children,
  className,
  style,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  children: ReactNode
}) {
  const keyboard = useNativeKeyboard()
  const presented = useConversationPresentation()
  const footerSlot = useConversationFooterSlot()
  const setFooterTarget = footerSlot?.setTarget
  const setAccessoryTarget = footerSlot?.setAccessoryTarget
  const setQuoteTarget = footerSlot?.setQuoteTarget
  const bindFooterTarget = useCallback((target: HTMLDivElement | null) => {
    setFooterTarget?.(target)
  }, [setFooterTarget])
  const bindAccessoryTarget = useCallback((target: HTMLDivElement | null) => {
    setAccessoryTarget?.(target)
  }, [setAccessoryTarget])
  const bindQuoteTarget = useCallback((target: HTMLDivElement | null) => {
    setQuoteTarget?.(target)
  }, [setQuoteTarget])
  const selectionActive = footerSlot?.selectionActive ?? false
  const overlayGpuKeyboard = presented && keyboard?.mode === "overlay-gpu"

  return (
    <div
      {...props}
      data-slot={CONVERSATION_FOOTER_SLOT}
      data-selection-active={selectionActive ? "true" : "false"}
      data-alook-kb-gpu-layer={overlayGpuKeyboard ? "true" : undefined}
      className={`relative z-20 shrink-0${overlayGpuKeyboard ? " alook-kb-gpu-layer" : ""}${className ? ` ${className}` : ""}`}
      style={{
        ...style,
        ...(presented && keyboard
          ? { marginBottom: `var(--alook-keyboard-progress, ${typeof style?.marginBottom === "number" ? `${style.marginBottom}px` : style?.marginBottom ?? "0px"})` }
          : {}),
      }}
    >
      <div
        ref={bindAccessoryTarget}
        data-slot={COMPOSER_ACCESSORY_SLOT}
        style={{ height: CONVERSATION_TAIL_SPACE_PX }}
        className={`pointer-events-none absolute inset-x-0 bottom-full z-20 items-center pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) ${selectionActive ? "hidden" : "flex"}`}
      />
      <div
        aria-hidden={selectionActive || undefined}
        inert={selectionActive || undefined}
        className={selectionActive ? "invisible h-0 overflow-hidden" : undefined}
      >
        <div
          ref={bindQuoteTarget}
          data-slot={SELECTION_QUOTE_SLOT}
        />
        {children}
      </div>
      <div
        ref={bindFooterTarget}
        data-slot={SELECTION_FOOTER_SLOT}
        className={selectionActive
          ? "relative h-15"
          : "hidden"}
      />
    </div>
  )
}

import type { Editor } from "@tiptap/react"
import type { EditorView } from "@tiptap/pm/view"
import { cancelAnalyticsTimer, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { isImeConfirming } from "@/lib/ime"
import {
  createSuggestionCaretRectResolver,
  type SuggestionCaretAnchorProps,
} from "@/lib/community/messages/suggestion-caret-anchor"

export type SuggestionBridgePopupState<TItem, TCommandProps> = {
  items: TItem[]
  query?: string
  selectedIndex: number
  command: ((props: TCommandProps) => void) | null
  getRect: (() => DOMRect | null) | null
}

export type SuggestionBridgeCallbackProps<TItem, TCommandProps> = Omit<
  SuggestionCaretAnchorProps,
  "editor"
> & {
  editor: Editor
  items: TItem[]
  query?: string
  command: (props: TCommandProps) => void
  clientRect?: (() => DOMRect | null) | null
}

export type SuggestionBridgeOptions<
  TItem,
  TCommandProps,
  TPopupState extends SuggestionBridgePopupState<TItem, TCommandProps>,
> = {
  editorRef: { current: Editor | null }
  eligible: (editor: Editor) => boolean
  popupRef: { current: TPopupState }
  setPopup: (next: TPopupState | ((cur: TPopupState) => TPopupState)) => void
  emptyState: TPopupState
  queryRef?: { current: string }
  mapSelectedItem: (item: TItem) => TCommandProps
  invokeCommand: (
    rawCommand: (props: TCommandProps) => void,
    value: TCommandProps,
    currentItems: TItem[],
  ) => void
  onDismiss?: () => void
  onExitCleanup?: () => void
  analyticsSurface?: "mention" | "channel_ref"
  leadingItems?: {
    getItems: () => readonly unknown[]
    onSelect: (item: unknown) => void
  }
}

export function createSuggestionBridge<
  TItem,
  TCommandProps,
  TPopupState extends SuggestionBridgePopupState<TItem, TCommandProps>,
>(options: SuggestionBridgeOptions<TItem, TCommandProps, TPopupState>) {
  const {
    editorRef,
    eligible,
    popupRef,
    setPopup,
    emptyState,
    queryRef,
    mapSelectedItem,
    invokeCommand,
    onDismiss,
    onExitCleanup,
    analyticsSurface,
    leadingItems,
  } = options

  return () => {
    let activeAnchorProps: SuggestionCaretAnchorProps | null = null
    let stableGetRect: (() => DOMRect | null) | null = null

    const clearRectAnchor = () => {
      activeAnchorProps = null
      stableGetRect = null
    }

    const resolveGetRect = (
      props: SuggestionCaretAnchorProps,
    ): (() => DOMRect | null) | null => {
      if (!props.editor?.view && !props.clientRect) {
        clearRectAnchor()
        return null
      }
      activeAnchorProps = props
      if (!stableGetRect) {
        stableGetRect = () => {
          if (!activeAnchorProps) return null
          return createSuggestionCaretRectResolver(activeAnchorProps)?.() ?? null
        }
      }
      return stableGetRect
    }

    const commandFor = (props: SuggestionBridgeCallbackProps<TItem, TCommandProps>) => {
      const command = (value: TCommandProps) => {
        if (!eligible(props.editor) || popupRef.current.command !== command) return
        invokeCommand(props.command, value, popupRef.current.items)
      }
      return command
    }

    const dismiss = () => {
      clearRectAnchor()
      if (analyticsSurface) cancelAnalyticsTimer("autocomplete.open")
      onDismiss?.()
      if (queryRef) queryRef.current = ""
      setPopup(emptyState)
    }

    return {
      onStart: (props: SuggestionBridgeCallbackProps<TItem, TCommandProps>) => {
        if (!eligible(props.editor)) return
        if (analyticsSurface) {
          startAnalyticsTimer("autocomplete.open", "autocomplete.open", {
            surface: analyticsSurface,
            target: "warm",
          })
        }
        const query = props.query ?? ""
        if (queryRef) queryRef.current = query
        setPopup({
          items: props.items ?? [],
          query,
          selectedIndex: 0,
          command: commandFor(props),
          getRect: resolveGetRect(props),
        } as TPopupState)
      },
      onUpdate: (props: SuggestionBridgeCallbackProps<TItem, TCommandProps>) => {
        if (!eligible(props.editor) || !popupRef.current.command || props.editor.view?.composing) return
        const query = props.query ?? ""
        if (queryRef) queryRef.current = query
        const nextItems = props.items ?? []
        const getRect = resolveGetRect(props)
        const leadingCount = leadingItems?.getItems().length ?? 0
        const totalCount = leadingCount + nextItems.length
        setPopup((cur) => ({
          ...cur,
          items: nextItems,
          query,
          selectedIndex: cur.selectedIndex < totalCount ? cur.selectedIndex : 0,
          command: commandFor(props),
          getRect,
        }))
      },
      onKeyDown: ({ event, view }: { event: KeyboardEvent; view: EditorView }) => {
        const editor = editorRef.current
        if (!editor || !eligible(editor) || editor.view !== view) return false
        if (isImeConfirming(event) || view?.composing) return false
        const cur = popupRef.current
        if (!cur.command) return false
        if (event.key === "Escape") {
          event.preventDefault()
          event.stopPropagation?.()
          dismiss()
          return true
        }
        const leading = leadingItems?.getItems() ?? []
        const total = leading.length + cur.items.length
        if (total === 0) {
          if (event.key === "Enter") {
            dismiss()
          }
          return false
        }
        if (event.key === "ArrowDown") {
          event.preventDefault()
          setPopup({
            ...cur,
            selectedIndex: (cur.selectedIndex + 1) % total,
          })
          return true
        }
        if (event.key === "ArrowUp") {
          event.preventDefault()
          setPopup({
            ...cur,
            selectedIndex: (cur.selectedIndex - 1 + total) % total,
          })
          return true
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault()
          if (cur.selectedIndex < leading.length) {
            const skillItem = leading[cur.selectedIndex]
            if (skillItem !== undefined) leadingItems?.onSelect(skillItem)
          } else {
            const item = cur.items[cur.selectedIndex - leading.length]
            if (item && cur.command) {
              cur.command(mapSelectedItem(item))
            }
          }
          dismiss()
          return true
        }
        return false
      },
      onExit: ({ editor }: { editor: Editor }) => {
        if (editorRef.current !== editor) return
        clearRectAnchor()
        if (analyticsSurface) cancelAnalyticsTimer("autocomplete.open")
        onExitCleanup?.()
        if (queryRef) queryRef.current = ""
        setPopup(emptyState)
      },
    }
  }
}

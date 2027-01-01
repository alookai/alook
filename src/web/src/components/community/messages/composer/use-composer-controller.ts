import * as m from "#paraglide/messages"
import { useConversationActivity } from "@/contexts/view-activity"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { useAtom, useCreateAtom, useCreateStore } from "@tanstack/react-store"
import {
  useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, type ForwardedRef,
} from "react"
import { cancelAnalyticsTimer, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { useEditor, type Editor, type JSONContent } from "@tiptap/react"
import { DOMParser as PMDOMParser } from "@tiptap/pm/model"
import type { EditorView } from "@tiptap/pm/view"
import { isImeConfirming } from "@/lib/ime"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { useFileAttachments } from "@/hooks/use-file-attachments"
import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"
import { resolveStickerDisplayUrl } from "@/hooks/community/use-memes"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { schedulePostFrame } from "@/lib/post-frame"
import { tid } from "@/lib/community/testids"
import { emitThemeInteraction } from "@/lib/theme/pack-registry-runtime"
import {
  buildPlainTextComposerDoc,
  clearComposerDraft,
  flushComposerDraft,
  readComposerDraft,
  scheduleComposerDraftWrite,
  subscribeComposerDraftPrefill,
} from "@/lib/community/messages/composer-draft"
import { detectMentionType } from "@/lib/community/messages/mention-extension"
import { insertQuoteChip, resolveInferredQuoteReplyToId } from "@/lib/community/messages/quote-chip-extension"
import { buildPasteDom } from "@/lib/community/messages/paste-plain-text"
import {
  clipboardFiles,
  createComposerAttachmentInputHandlers,
  createLongPasteAttachment,
  pendingFilesToSendAttachments,
} from "./composer-file-utils"
import { createComposerDomKeyDownGuard, handleComposerEditorKeyDown } from "./composer-keydown"
import {
  composerDocumentExtensions,
  hasSendableContent,
  isVisuallyBareEmpty,
  normalizeComposerPaste,
  serializeComposerDocument,
  serializeComposerTextWithoutQuotes,
} from "./composer-schema"
import type { SelectedMeme } from "./memes-popover-content"
import type { SendAttachment } from "@/lib/community/models/message"
import type { ComposerHandle, ComposerProps } from "./composer-types"
import { mentionNodesForCaretInsertion, textNodeForCaretInsertion } from "./caret-text-insertion"
import type { ComposerViewProps } from "./composer-view"
import { useComposerSuggestions } from "./use-composer-suggestions"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import { useComposerReplyMention } from "./use-composer-reply-mention"
import { createComposerFilePickerKeyboard } from "./composer-file-picker-keyboard"

type ComposerDocState = {
  bareEmpty: boolean
  sendable: boolean
  showPlaceholder: boolean
}

type FlushableDomObserver = {
  forceFlush?: (always?: boolean) => void
  flush?: () => void
}

function flushViewDomObserver(view: EditorView | undefined): void {
  const observer = (
    view as (EditorView & { domObserver?: FlushableDomObserver }) | undefined
  )?.domObserver
  if (observer?.forceFlush) observer.forceFlush(true)
  else observer?.flush?.()
}

function readDocState(editor: Editor): { bareEmpty: boolean; sendable: boolean } {
  const doc = editor.state.doc
  return {
    bareEmpty: isVisuallyBareEmpty(doc),
    sendable: hasSendableContent(doc),
  }
}

export function useComposerController(
  {
    channel,
    channelType,
    context,
    members,
    mentionCandidates,
    channelRefCandidates = [],
    channelRefCandidateSource,
    onChannelRefIntent,
    onJumpToQuote,
    sendContract,
    onAcceptSend,
    onDeferredSubmit,
    onTyping,
    replyingTo,
    onCancelReply,
    autoFocus = false,
    shouldAutoFocus,
    mode = "chat",
    placeholder,
    enableMemes = false,
    hideAttach = false,
    preserveFocusOnSend = true,
    onDirty,
    onDraftChange,
    draftKey: requestedDraftKey,
    inputTestId,
    sendTestId,
    attachTestId,
    fileInputTestId,
    outerClassName,
  }: ComposerProps,
  ref: ForwardedRef<ComposerHandle>,
): ComposerViewProps {
  const active = useConversationActivity()
  const registry = useOptionalCommunityDbRegistry()
  const draftKey = registry && requestedDraftKey ? `${registry.accountId}:${requestedDraftKey}` : undefined
  const isForumThreadBody = mode === "forumThreadBody"
  const hoverCapable = useHoverCapable()
  const isComposingRef = useRef(false)
  const dirtyDuringCompositionRef = useRef(false)
  const compositionReconcileTokenRef = useRef(0)
  const refreshBackOwnerRef = useRef<(() => void) | undefined>(undefined)
  const docStateAtom = useCreateAtom<ComposerDocState>({
    bareEmpty: true,
    sendable: false,
    showPlaceholder: true,
  })
  const [docState] = useAtom(docStateAtom)
  const sendInFlightAtom = useCreateAtom(false)
  const [sendInFlight] = useAtom(sendInFlightAtom)
  const sendInFlightRef = useRef(false)
  const protocol = useCreateStore({
    active,
    hideAttach,
    generation: 0,
    scope: "",
    scopeVersion: 0,
    draftKey,
    nextLongPasteIndex: 1,
    suppress: false,
    previousHasContent: false,
    onJumpToQuote,
  })
  const enterKeyHint = isForumThreadBody || !hoverCapable ? "enter" : "send"
  const resolvedPlaceholder = placeholder ?? (
    context === "channel"
      ? m.agents_preview_composer_placeholder({ channel })
      : m.community_channels_thread_composer_placeholder({ name: channel })
  )
  const attachments = useFileAttachments(isForumThreadBody ? undefined : draftKey)
  const {
    pendingFiles,
    clearPendingFiles,
    transferPendingFiles,
    restorePendingFiles,
    awaitPendingFiles,
    addPendingFiles,
    readPendingFiles,
    fileInputRef,
    dragging,
  } = attachments

  const latestSnapshot = useMemo(() => ({
    context,
    hoverCapable,
    isForumThreadBody,
    enterKeyHint,
    placeholder: resolvedPlaceholder,
    hideAttach,
    addPendingFiles,
    readPendingFiles,
    awaitPendingFiles,
    transferPendingFiles,
    restorePendingFiles,
    pendingFiles,
    onTyping,
    onDirty,
    onDraftChange,
    sendContract,
    onAcceptSend,
    onDeferredSubmit,
    replyingTo,
  }), [
    addPendingFiles,
    awaitPendingFiles,
    context,
    enterKeyHint,
    hideAttach,
    hoverCapable,
    isForumThreadBody,
    onAcceptSend,
    onDeferredSubmit,
    onDirty,
    onDraftChange,
    onTyping,
    pendingFiles,
    readPendingFiles,
    replyingTo,
    resolvedPlaceholder,
    restorePendingFiles,
    sendContract,
    transferPendingFiles,
  ])
  const latestRef = useRef(latestSnapshot)
  useLayoutEffect(() => {
    latestRef.current = latestSnapshot
  }, [latestSnapshot])

  const typingTimer = useRef<NodeJS.Timeout | null>(null)
  const clearTypingTimer = useCallback(() => {
    if (typingTimer.current) {
      clearTimeout(typingTimer.current)
      typingTimer.current = null
    }
  }, [])

  const syncDocState = useCallback(
    (
      target: Editor,
      override?: { bareEmpty: boolean; sendable: boolean },
      composingOverride?: boolean,
    ) => {
      const raw = override ?? readDocState(target)
      const composing = composingOverride ?? isComposingRef.current
      const next: ComposerDocState = {
        ...raw,
        showPlaceholder: raw.bareEmpty && !composing,
      }
      const current = docStateAtom.get()
      if (
        current.bareEmpty === next.bareEmpty
        && current.sendable === next.sendable
        && current.showPlaceholder === next.showPlaceholder
      ) return
      docStateAtom.set(next)
      if (!next.bareEmpty || next.sendable) notifyAutoReloadBlockerChanged()
    },
    [docStateAtom],
  )

  const setComposing = useCallback((next: boolean) => {
    if (isComposingRef.current === next) return
    isComposingRef.current = next
    refreshBackOwnerRef.current?.()
    const current = docStateAtom.get()
    const nextShowPlaceholder = current.bareEmpty && !next
    if (current.showPlaceholder !== nextShowPlaceholder) {
      docStateAtom.set({ ...current, showPlaceholder: nextShowPlaceholder })
    }
  }, [docStateAtom])

  const sendRef = useRef<() => void>(() => {})
  const editorRef = useRef<Editor | null>(null)
  const scope = `${context}\u0000${channel}\u0000${draftKey ?? ""}`
  const canSuggest = useCallback((candidate: Editor) => {
    const current = protocol.get()
    return candidate === editorRef.current && current.active && current.scope === scope &&
      !current.suppress && !candidate.isDestroyed && candidate.isFocused
  }, [protocol, scope])
  const suppressSuggestions = useCallback((operation: () => void) => {
    const previous = protocol.get().suppress
    protocol.setState((state) => ({ ...state, suppress: true }))
    try { operation() } finally { protocol.setState((state) => ({ ...state, suppress: previous })) }
  }, [protocol])
  const suggestions = useComposerSuggestions({
    editorRef,
    canSuggest,
    scope,
    isComposingRef,
    members,
    context,
    mentionCandidates,
    channelRefCandidates,
    channelRefCandidateSource,
    onChannelRefIntent,
  })
  const { resetPopups, bindEditor, refreshBackOwner } = suggestions
  useLayoutEffect(() => {
    refreshBackOwnerRef.current = refreshBackOwner
  }, [refreshBackOwner])
  useLayoutEffect(() => {
    protocol.setState((state) => ({
      ...state,
      draftKey,
      hideAttach,
      scope,
      onJumpToQuote,
      ...(state.scope !== scope ? { scopeVersion: state.scopeVersion + 1, nextLongPasteIndex: 1 } : {}),
    }))
  }, [scope, draftKey, hideAttach, onJumpToQuote, protocol])

  const fireTyping = useCallback(() => {
    const onTypingLatest = latestRef.current.onTyping
    if (!protocol.get().active || !onTypingLatest || typingTimer.current) return
    onTypingLatest()
    typingTimer.current = setTimeout(() => {
      typingTimer.current = null
    }, 3_000)
  }, [protocol])

  const emitDirtyTransition = useCallback((targetEditor: Editor | null, sendableOverride?: boolean) => {
    if (!targetEditor) return
    const sendable = sendableOverride ?? hasSendableContent(targetEditor.state.doc)
    const next = sendable || latestRef.current.pendingFiles.length > 0
    if (next === protocol.get().previousHasContent) return
    protocol.setState((state) => ({ ...state, previousHasContent: next }))
    latestRef.current.onDirty?.(next)
  }, [protocol])

  const syncCommittedDraft = useCallback((target: Editor, sendable: boolean) => {
    emitDirtyTransition(target, sendable)
    latestRef.current.onDraftChange?.()
    const key = protocol.get().draftKey
    if (key && !latestRef.current.isForumThreadBody) {
      scheduleComposerDraftWrite(key, sendable ? target.getJSON() : null)
    }
  }, [emitDirtyTransition, protocol])

  const flushPendingComposition = useCallback((target: Editor | null, alwaysSyncDoc = false) => {
    const hadUpdate = dirtyDuringCompositionRef.current
    dirtyDuringCompositionRef.current = false
    if ((!hadUpdate && !alwaysSyncDoc) || !target || target.isDestroyed) return
    const nextState = readDocState(target)
    syncDocState(target, nextState)
    if (hadUpdate && !protocol.get().suppress) {
      syncCommittedDraft(target, nextState.sendable)
    }
  }, [protocol, syncCommittedDraft, syncDocState])

  const scheduleCompositionReconcile = useCallback((afterLeaveComposition = false) => {
    const token = ++compositionReconcileTokenRef.current
    const run = () => {
      if (compositionReconcileTokenRef.current !== token) return
      const target = editorRef.current
      if (!target || target.isDestroyed || target.view?.composing) return
      setComposing(false)
      flushPendingComposition(target, true)
    }
    if (afterLeaveComposition) {
      void Promise.resolve().then(() => Promise.resolve().then(run))
    } else {
      void Promise.resolve().then(run)
    }
  }, [flushPendingComposition, setComposing])

  const clearStuckComposition = useCallback((view: EditorView) => {
    if (!isComposingRef.current || view.composing) return
    setComposing(false)
    flushPendingComposition(editorRef.current, true)
  }, [flushPendingComposition, setComposing])

  const domKeyDownGuard = useMemo(() => createComposerDomKeyDownGuard(), [])
  const extensions = useMemo(
    () => [
      ...composerDocumentExtensions({
        onJumpToQuote: (target) => protocol.get().onJumpToQuote?.(target),
      }),
      suggestions.mentionExtension,
      suggestions.channelRefExtension,
    ],
    [protocol, suggestions.mentionExtension, suggestions.channelRefExtension],
  )
  const editorProps = useMemo<NonNullable<Parameters<typeof useEditor>[0]["editorProps"]>>(
    () => ({
      attributes: () => ({
        class: "outline-none",
        "aria-label": latestRef.current.placeholder,
        enterkeyhint: latestRef.current.enterKeyHint,
      }),
      handleKeyDown: (view, event) =>
        handleComposerEditorKeyDown(view, event, {
          hoverCapable: latestRef.current.hoverCapable,
          channelRefOpen:
            suggestions.channelRefPopupRef.current.command !== null
            && suggestions.channelRefPopupRef.current.items.length > 0,
          isForumThreadBody: latestRef.current.isForumThreadBody,
          mentionOpen:
            suggestions.mentionPopupRef.current.command !== null
            && suggestions.mentionPopupRef.current.items.length > 0,
          send: () => sendRef.current(),
        }),
      handleDOMEvents: {
        compositionstart: () => {
          dirtyDuringCompositionRef.current = false
          setComposing(true)
          domKeyDownGuard.onCompositionStart()
          return false
        },
        compositionend: () => {
          setComposing(false)
          domKeyDownGuard.onCompositionEnd()
          flushPendingComposition(editorRef.current, true)
          scheduleCompositionReconcile(true)
          return false
        },
        compositioncancel: () => {
          setComposing(false)
          domKeyDownGuard.onCompositionStart()
          flushPendingComposition(editorRef.current, true)
          scheduleCompositionReconcile(true)
          return false
        },
        input: (view, event) => {
          if (!(event instanceof InputEvent) || !event.isComposing) {
            clearStuckComposition(view)
          }
          return false
        },
        beforeinput: (view, event) => {
          if (!(event instanceof InputEvent) || !event.isComposing) {
            clearStuckComposition(view)
          }
          return false
        },
        focusout: (view, event) => {
          const nextTarget = event.relatedTarget
          if (!(nextTarget instanceof Node) || !view.dom.contains(nextTarget)) {
            setComposing(false)
          }
          return false
        },
        keydown: (view, event) => {
          if (!isImeConfirming(event)) clearStuckComposition(view)
          return domKeyDownGuard.onKeyDown(view, event)
        },
        paste: (_view, event) => {
          if (!protocol.get().active) { event.preventDefault(); return true }
          const files = clipboardFiles(event.clipboardData?.items)
          if (files.length > 0) {
            event.preventDefault()
            if (!latestRef.current.hideAttach) {
              void latestRef.current.addPendingFiles(files, { materialize: true })
            }
            return true
          }

          if (!latestRef.current.hideAttach) {
            const clipboardText = event.clipboardData?.getData("text/plain")
            const attachment = createLongPasteAttachment(
              clipboardText,
              latestRef.current.readPendingFiles().map(({ file }) => file.name),
              protocol.get().nextLongPasteIndex,
            )
            if (attachment) {
              event.preventDefault()
              protocol.setState((state) => ({ ...state, nextLongPasteIndex: attachment.nextIndex }))
              void latestRef.current.addPendingFiles([attachment.file])
              return true
            }
          }

          return false
        },
      },
      handlePaste: (view, event, slice) => {
        if (!protocol.get().active) { event.preventDefault(); return true }
        return normalizeComposerPaste(
          view,
          event.clipboardData?.getData("text/plain"),
          event.clipboardData?.getData("text/html"),
          slice,
        )
      },
      clipboardTextParser: (text, $context) => {
        const dom = buildPasteDom(text, document)
        return PMDOMParser.fromSchema($context.doc.type.schema).parseSlice(dom, {
          preserveWhitespace: true,
          context: $context,
        })
      },
    }),
    [
      clearStuckComposition,
      domKeyDownGuard,
      flushPendingComposition,
      protocol,
      scheduleCompositionReconcile,
      setComposing,
      suggestions.channelRefPopupRef,
      suggestions.mentionPopupRef,
    ],
  )
  const editor = useEditor({
    immediatelyRender: false,
    injectCSS: false,
    editable: active,
    extensions,
    editorProps,
    onCreate: ({ editor: createdEditor }) => {
      syncDocState(createdEditor)
    },
    onUpdate: ({ editor: updatedEditor }) => {
      const composing = Boolean(updatedEditor.view?.composing || isComposingRef.current)
      const nextState = readDocState(updatedEditor)
      syncDocState(updatedEditor, nextState, composing)
      const suppressed = protocol.get().suppress
      if (!suppressed) emitDirtyTransition(updatedEditor, nextState.sendable)
      if (composing) {
        dirtyDuringCompositionRef.current = true
        scheduleCompositionReconcile()
        if (!suppressed) fireTyping()
        return
      }
      if (suppressed) return
      fireTyping()
      syncCommittedDraft(updatedEditor, nextState.sendable)
    },
    onFocus: () => {
      notifyAutoReloadBlockerChanged()
    },
    onBlur: ({ editor: blurredEditor }) => {
      setComposing(false)
      flushPendingComposition(blurredEditor, true)
      resetPopups(blurredEditor)
      const key = protocol.get().draftKey
      if (key && !latestRef.current.isForumThreadBody) flushComposerDraft(key)
      notifyAutoReloadBlockerChanged()
    },
  })
  useLayoutEffect(() => {
    protocol.setState((state) => ({ ...state, active }))
    if (!active) {
      clearTypingTimer()
      setComposing(false)
      flushPendingComposition(editor, true)
      if (editor?.isFocused) {
        editor.commands.blur()
      }
      resetPopups(editor)
      const key = protocol.get().draftKey
      if (key && !isForumThreadBody) flushComposerDraft(key)
    }
    const onDestroy = () => {
      if (editorRef.current !== editor) return
      clearTypingTimer()
      setComposing(false)
      protocol.setState((state) => ({ ...state, active: false, generation: state.generation + 1 }))
      resetPopups(editor, false)
    }
    editor?.on("destroy", onDestroy)
    return () => {
      clearTypingTimer()
      setComposing(false)
      protocol.setState((state) => ({ ...state, active: false, generation: state.generation + 1 }))
      editor?.off("destroy", onDestroy)
      resetPopups(editor)
    }
  }, [
    active,
    clearTypingTimer,
    editor,
    flushPendingComposition,
    isForumThreadBody,
    protocol,
    resetPopups,
    setComposing,
  ])
  useEffect(() => {
    const currentEditable = editor?.options?.editable ?? editor?.isEditable
    if (!editor || currentEditable === active) return
    if (active) {
      editor.setEditable(true, false)
      return
    }
    const dom = editor.view?.dom
    if (dom?.ownerDocument?.activeElement === dom) {
      dom.blur?.()
    }
    if (typeof requestAnimationFrame === "function" && dom?.closest?.("[hidden], [data-mobile-page-active='false']") != null) {
      let cancelPostFrame: (() => void) | null = null
      const frameId = requestAnimationFrame(() => {
        cancelPostFrame = schedulePostFrame(() => {
          if (!editor.isDestroyed && (editor.options?.editable ?? editor.isEditable) !== false) {
            editor.setEditable(false, false)
          }
        })
      })
      return () => {
        cancelAnimationFrame(frameId)
        cancelPostFrame?.()
      }
    }
    editor.setEditable(false, false)
  }, [active, editor])
  useLayoutEffect(() => {
    editorRef.current = editor
    bindEditor?.(editor)
    return () => {
      if (editorRef.current === editor) editorRef.current = null
      bindEditor?.(null)
    }
  }, [bindEditor, editor])
  useAutoReloadBlocker(() => {
    const currentEditor = editorRef.current
    if (!currentEditor || currentEditor.isDestroyed) return true
    const doc = currentEditor.state.doc
    const hasContent = hasSendableContent(doc) || !isVisuallyBareEmpty(doc)
    const persistedChannelDraft = Boolean(protocol.get().draftKey) && !latestRef.current.isForumThreadBody
    if (hasContent && (currentEditor.isFocused || !persistedChannelDraft)) return true
    if (latestRef.current.replyingTo) return true
    if (latestRef.current.readPendingFiles().length > 0) return true
    if (sendInFlightRef.current || isComposingRef.current || Boolean(currentEditor.view?.composing)) return true
    return false
  })
  useLayoutEffect(() => {
    const dom = editor?.view?.dom
    if (dom && dom.getAttribute?.("aria-label") !== resolvedPlaceholder) {
      dom.setAttribute("aria-label", resolvedPlaceholder)
    }
  }, [editor, resolvedPlaceholder])
  useLayoutEffect(() => {
    const dom = editor?.view?.dom
    if (dom && dom.getAttribute?.("enterkeyhint") !== enterKeyHint) {
      dom.setAttribute("enterkeyhint", enterKeyHint)
    }
  }, [editor, enterKeyHint])

  const hydratedScopeRef = useRef<{ editor: Editor | null; draftKey: string | undefined }>({
    editor: null,
    draftKey: undefined,
  })
  useLayoutEffect(() => {
    if (!editor || isForumThreadBody || !draftKey) return
    const switchedWhileMounted =
      hydratedScopeRef.current.editor === editor &&
      hydratedScopeRef.current.draftKey !== undefined &&
      hydratedScopeRef.current.draftKey !== draftKey
    hydratedScopeRef.current = { editor, draftKey }
    const applyDraftDoc = (nextDoc: unknown) => {
      resetPopups(editor)
      suppressSuggestions(() => {
        try {
          editor.commands.setContent(nextDoc as JSONContent, {
            emitUpdate: false,
            errorOnInvalidContent: true,
          })
          syncDocState(editor)
        } catch {
          clearComposerDraft(draftKey)
        }
      })
    }
    const doc = readComposerDraft(draftKey)
    if (doc) {
      applyDraftDoc(doc)
    } else if (switchedWhileMounted) {
      resetPopups(editor)
      if (!editor.isEmpty) {
        suppressSuggestions(() => {
          editor.commands.clearContent(false)
          syncDocState(editor, { bareEmpty: true, sendable: false })
        })
      } else {
        syncDocState(editor, { bareEmpty: true, sendable: false })
      }
    }
    const unsubscribePrefill = subscribeComposerDraftPrefill(draftKey, (prefilledDoc) => {
      if (!editor.isDestroyed) applyDraftDoc(prefilledDoc)
    })
    return () => {
      unsubscribePrefill()
      flushComposerDraft(draftKey)
    }
  }, [draftKey, editor, isForumThreadBody, protocol, resetPopups, suppressSuggestions, syncDocState])

  const previousPendingCountRef = useRef(pendingFiles.length)
  const skipPendingDraftChangeRef = useRef(false)
  useEffect(() => {
    emitDirtyTransition(editor)
    if (previousPendingCountRef.current !== pendingFiles.length) {
      previousPendingCountRef.current = pendingFiles.length
      if (skipPendingDraftChangeRef.current) skipPendingDraftChangeRef.current = false
      else if (!protocol.get().suppress) latestRef.current.onDraftChange?.()
    }
  }, [pendingFiles, editor, emitDirtyTransition, protocol])

  const pickerKeyboard = useMemo(() => createComposerFilePickerKeyboard(editor,
    () => protocol.get().active && protocol.get().scope === scope,
    () => suppressSuggestions(() => { editor?.view.dom.blur(); editor?.view.focus() }),
    () => { const current = protocol.get(); return `${current.generation}:${current.scopeVersion}` },
  ), [editor, protocol, scope, suppressSuggestions])
  useLayoutEffect(() => () => pickerKeyboard.retire(), [active, pickerKeyboard])

  const send = useCallback(() => {
    pickerKeyboard.retire()
    if (!editor || sendInFlightRef.current) return
    const current = protocol.get()
    if (!current.active) return
    const { generation, scopeVersion } = current
    const targetEditor = editor
    sendInFlightRef.current = true
    sendInFlightAtom.set(true)
    const isCurrent = () => {
      const state = protocol.get()
      return state.active && state.generation === generation && state.scopeVersion === scopeVersion
    }
    void (async () => {
      let optimisticKey: "message.send_optimistic" | "inbox.reply_optimistic" | null = null
      let optimisticToken = 0
      const cancelOptimistic = () => {
        if (optimisticKey && optimisticToken) cancelAnalyticsTimer(optimisticKey, optimisticToken)
        optimisticToken = 0
      }
      try {
        if (!isCurrent()) return
        flushViewDomObserver(targetEditor.view)
        if (!targetEditor.view?.composing && isComposingRef.current) {
          setComposing(false)
        }
        const preparedFiles = await latestRef.current.awaitPendingFiles()
        if (!isCurrent()) return
        const sendable = hasSendableContent(targetEditor.state.doc)
        if (!sendable && preparedFiles.length === 0) return
        const currentDraftKey = protocol.get().draftKey ?? ""
        const isInboxReply = /(?:^|:)inbox\//.test(currentDraftKey)
        const isTaskReply = /(?:^|:)task\//.test(currentDraftKey)
        if (isInboxReply) {
          optimisticKey = "inbox.reply_optimistic"
          optimisticToken = startAnalyticsTimer(optimisticKey, optimisticKey, {
            surface: "inbox",
            target: preparedFiles.length > 0 ? "media" : "text",
          })
        } else if (latestRef.current.sendContract === "accepted" && !isTaskReply) {
          const isDmSurface = latestRef.current.context === "dm" || latestRef.current.context === "dm-contacts"
          optimisticKey = "message.send_optimistic"
          optimisticToken = startAnalyticsTimer(optimisticKey, optimisticKey, {
            surface: isDmSurface ? "dm" : "channel",
            target: preparedFiles.length > 0 ? "media" : "text",
          })
        }
        triggerMobileHaptic("light")
        const markdown = sendable ? serializeComposerDocument(targetEditor).trim() : ""
        const nonQuoteMarkdown = sendable ? serializeComposerTextWithoutQuotes(targetEditor) : ""
        const mentionType = detectMentionType(nonQuoteMarkdown)
        const inferredReplyToId = latestRef.current.replyingTo
          ? undefined
          : resolveInferredQuoteReplyToId(targetEditor.state.doc)
        const trimmedNonQuote = nonQuoteMarkdown.trim()
        const hasQuoteDiff = trimmedNonQuote !== markdown
        const meta = inferredReplyToId || hasQuoteDiff
          ? {
            ...(inferredReplyToId ? { inferredReplyToId } : {}),
            ...(hasQuoteDiff ? { nonQuoteMarkdown: trimmedNonQuote } : {}),
          }
          : undefined
        const payload = pendingFilesToSendAttachments([...preparedFiles])
        const {
          sendContract: contract,
          onAcceptSend: acceptSend,
          onDeferredSubmit: deferredSubmit,
          isForumThreadBody: forumMode,
        } = latestRef.current
        if (contract === "accepted") {
          const acceptedResult = meta
            ? acceptSend?.(markdown, payload, mentionType, meta)
            : acceptSend?.(markdown, payload, mentionType)
          if (!acceptedResult) {
            cancelOptimistic()
            return
          }
          // Once accepted into messageStream, useConversationTimeline finishes the timer post-commit.
          if (!isInboxReply) optimisticToken = 0
        } else if (meta) {
          await deferredSubmit?.(markdown, payload, mentionType, meta)
        } else {
          await deferredSubmit?.(markdown, payload, mentionType)
        }
        if (!isCurrent() || forumMode) {
          cancelOptimistic()
          return
        }
        if (markdown) emitThemeInteraction({ type: "message_sent", text: markdown })
        const accepted = contract === "accepted"
        if (accepted) clearTypingTimer()
        protocol.setState((state) => ({ ...state, suppress: accepted }))
        try { targetEditor.commands.clearContent() } finally { protocol.setState((state) => ({ ...state, suppress: false })) }
        dirtyDuringCompositionRef.current = false
        setComposing(false)
        syncDocState(targetEditor, { bareEmpty: true, sendable: false })
        const activeDraftKey = protocol.get().draftKey
        if (activeDraftKey) clearComposerDraft(activeDraftKey)
        latestRef.current.transferPendingFiles()
        protocol.setState((state) => ({ ...state, nextLongPasteIndex: 1 }))
        resetPopups()
      } catch {
        cancelOptimistic()
        // Keep draft intact and unlock single-flight gate in finally.
      } finally {
        sendInFlightRef.current = false
        sendInFlightAtom.set(false)
      }
    })()
  }, [clearTypingTimer, editor, pickerKeyboard, protocol, resetPopups, sendInFlightAtom, setComposing, syncDocState])

  useLayoutEffect(() => {
    sendRef.current = send
  }, [send])

  const attachmentInputHandlers = createComposerAttachmentInputHandlers(
    () => protocol.get().active,
    attachments,
    () => suppressSuggestions(() => editor?.commands.focus()),
    pickerKeyboard.prepare,
    () => !protocol.get().hideAttach,
  )

  useImperativeHandle(ref, () => ({
    focusEditor: () => {
      if (!protocol.get().active) return
      suppressSuggestions(() => {
        editor?.view?.dom?.focus?.({ preventScroll: true })
        editor?.commands.focus("end")
      })
    },
    insertTextAtCaret: (text) => {
      if (!protocol.get().active || !editor || !text) return
      const insertion = textNodeForCaretInsertion(text, editor.state)
      editor.chain().focus().insertContent(insertion).run()
    },
    insertMentionAtCaret: (mention) => {
      if (protocol.get().active && editor && mention.id && mention.label) {
        editor.chain().focus().insertContent(mentionNodesForCaretInsertion(mention, editor.state)).run()
      }
    },
    insertQuote: (quote) => {
      if (!protocol.get().active || !editor || editor.isDestroyed) return false
      let inserted = false
      suppressSuggestions(() => {
        inserted = insertQuoteChip(editor, quote)
      })
      if (!inserted) return false
      syncDocState(editor)
      emitDirtyTransition(editor)
      latestRef.current.onDraftChange?.()
      const activeDraftKey = protocol.get().draftKey
      if (activeDraftKey && !latestRef.current.isForumThreadBody) {
        scheduleComposerDraftWrite(activeDraftKey, editor.getJSON())
      }
      return true
    },
    submitNow: () => {
      send()
    },
    resetAfterSubmit: (options) => {
      if (!protocol.get().active || !editor) return
      pickerKeyboard.retire()
      clearTypingTimer()
      suppressSuggestions(() => {
        editor.commands.clearContent()
      })
      dirtyDuringCompositionRef.current = false
      setComposing(false)
      syncDocState(editor, { bareEmpty: true, sendable: false })
      const activeDraftKey = protocol.get().draftKey
      if (activeDraftKey) clearComposerDraft(activeDraftKey)
      if (options?.transferFiles) latestRef.current.transferPendingFiles()
      else clearPendingFiles()
      protocol.setState((state) => ({ ...state, nextLongPasteIndex: 1 }))
      resetPopups()
    },
    restoreDraft: (text, restoredAttachments) => {
      const hasAttachments = Boolean(restoredAttachments?.length && !protocol.get().hideAttach)
      if (!protocol.get().active || !editor || (!text && !hasAttachments)) return false
      if (hasSendableContent(editor.state.doc) || latestRef.current.readPendingFiles().length > 0) return false
      if (text) {
        const doc: JSONContent = buildPlainTextComposerDoc(text)
        suppressSuggestions(() => {
          editor.commands.setContent(doc, { emitUpdate: true })
          syncDocState(editor)
        })
      }
      if (hasAttachments && restoredAttachments) {
        skipPendingDraftChangeRef.current = true
        latestRef.current.restorePendingFiles?.(restoredAttachments)
      }
      return true
    },
    isEmpty: () => !editor || (!hasSendableContent(editor.state.doc) && latestRef.current.readPendingFiles().length === 0),
    openFilePicker: () => {
      if (!protocol.get().active) return
      const input = fileInputRef.current
      if (!input) return
      pickerKeyboard.prepare(input)
      input.click()
    },
  }), [
    clearPendingFiles, clearTypingTimer, editor, emitDirtyTransition,
    fileInputRef, pickerKeyboard, protocol, resetPopups,
    send, setComposing, suppressSuggestions, syncDocState,
  ])

  useEffect(() => {
    if (!active || !autoFocus || !editor || isForumThreadBody || editor.isFocused) return
    let cancelled = false
    let cancelPostFrame: (() => void) | null = null
    const frameId = requestAnimationFrame(() => {
      cancelPostFrame = schedulePostFrame(() => {
        if (cancelled || editor.isDestroyed || !protocol.get().active || editor.isFocused) return
        if (shouldAutoFocus && !shouldAutoFocus()) return
        const activeEl = document.activeElement
        if (
          activeEl?.closest(
            `[data-testid="${tid.serverRailScroll}"], [data-testid="${tid.serverRailQuickSwitcher}"]`,
          )
        ) {
          return
        }
        const blockingSurface = document.querySelector(
          `[role="dialog"], [role="alertdialog"], [data-testid="${tid.messageSelectionQuotePill}"]`,
        )
        if (blockingSurface && !blockingSurface.contains(editor.view.dom)) return
        const activeOverlay = activeEl?.closest('[role="menu"], [role="listbox"]')
        if (activeOverlay && !activeOverlay.contains(editor.view.dom)) return
        suppressSuggestions(() => editor.commands.focus("end", { scrollIntoView: false }))
      })
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frameId)
      cancelPostFrame?.()
    }
  }, [active, autoFocus, editor, channel, isForumThreadBody, protocol, shouldAutoFocus, suppressSuggestions])

  useComposerReplyMention({ editor, channelType, isForumThreadBody, replyingTo, members, suppressSuggestions })

  const selectMeme = useCallback((meme: SelectedMeme) => {
    if (sendInFlightRef.current || !protocol.get().active) return
    const isPersonal = "attachmentId" in meme
    const ext = meme.contentType.split("/")[1]?.replace("jpeg", "jpg") || "webp"
    const stickerAttachment: SendAttachment = {
      file: new File([], isPersonal ? `sticker.${ext}` : `${meme.slug}.${ext}`, { type: meme.contentType }),
      previewObjectUrl: isPersonal ? resolveStickerDisplayUrl(meme) : meme.url,
      width: meme.width ?? undefined,
      height: meme.height ?? undefined,
      ...(isPersonal
        ? { existingAttachmentId: meme.attachmentId, ...(meme.thumbnailUrl ? { hasThumbnail: true } : {}) }
        : { builtinMemeSlug: meme.slug, sourceUrl: meme.url }),
      displayMode: "sticker",
    }
    const { sendContract: contract, onAcceptSend: acceptSend, onDeferredSubmit: deferredSubmit } = latestRef.current
    if (contract === "accepted") {
      if (acceptSend?.("", [stickerAttachment])) clearTypingTimer()
      return
    }
    sendInFlightRef.current = true
    sendInFlightAtom.set(true)
    void Promise.resolve(deferredSubmit?.("", [stickerAttachment]))
      .catch(() => undefined)
      .finally(() => {
        sendInFlightRef.current = false
        sendInFlightAtom.set(false)
      })
  }, [clearTypingTimer, protocol, sendInFlightAtom])

  const memesTriggerVisible = enableMemes && !isForumThreadBody && !hideAttach

  return {
    ...attachmentInputHandlers,
    isForumThreadBody,
    dragging: active && !hideAttach && dragging,
    mentionPopup: suggestions.mentionPopup,
    mentionPresentation: suggestions.mentionPresentation,
    mentionPagination: suggestions.mentionPagination,
    channelRefPopup: suggestions.channelRefPopup,
    channelRefPresentation: suggestions.channelRefPresentation,
    channelRefRetry: channelRefCandidateSource?.retry,
    replyingTo,
    onCancelReply: onCancelReply ? () => { if (protocol.get().active) onCancelReply() } : undefined,
    pendingFiles,
    fileInputRef,
    editor,
    placeholder: resolvedPlaceholder,
    showPlaceholder: docState.showPlaceholder,
    hideAttach,
    showSend: !isForumThreadBody,
    preserveFocusOnSend,
    sending: sendInFlight,
    sendDisabled:
      !active || sendInFlight || pendingFiles.some((file) => file.preparationFailed) || (!docState.sendable && pendingFiles.length === 0),
    memesTriggerVisible,
    memesDisabled: !active || sendInFlight,
    inputTestId,
    sendTestId,
    attachTestId,
    fileInputTestId,
    outerClassName,
    motionScopeKey: draftKey ?? `${context}:${channel}`,
    onSend: send,
    onSelectMeme: enableMemes ? selectMeme : undefined,
  }
}

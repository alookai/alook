import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { Editor } from "@tiptap/react"
import { exitSuggestion } from "@tiptap/suggestion"
import { useNativeBackOwner } from "@/components/ui/native-back-layer"
import {
  buildCommunityMentionExtension,
  EMPTY_MENTION_STATE,
  rankMentionItems,
  type MentionCandidatePresentation,
  type MentionContext,
  type MentionItem,
  type MentionPopupState,
} from "@/lib/community/messages/mention-extension"
import {
  buildCommunityChannelRefExtension,
  EMPTY_CHANNEL_REF_STATE,
  rankChannelRefItems,
  type ChannelRefCandidatePresentation,
  type ChannelRefCandidate,
  type ChannelRefPopupState,
} from "@/lib/community/messages/channel-ref-extension"
import type { Member } from "@/lib/community/models/people"
import { isAbortError } from "@/lib/errors"
import type {
  ChannelRefCandidateSource,
  MentionCandidateSource,
} from "./composer-types"
import {
  useComposerSkillPicker,
  type SkillPickerCandidate,
} from "@/hooks/community/use-composer-skill-picker"

type ComposerSuggestionsOptions = {
  editorRef: { current: Editor | null }
  canSuggest: (editor: Editor) => boolean
  scope: string
  isComposingRef?: { current: boolean }
  members: Member[]
  context: MentionContext
  mentionCandidates?: MentionCandidateSource
  channelRefCandidates: ChannelRefCandidate[]
  channelRefCandidateSource?: ChannelRefCandidateSource
  onChannelRefIntent?: () => void
  enableSlashSkills?: boolean
}

function mentionItemsEqual(a: MentionItem[], b: MentionItem[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    const current = a[index]
    const next = b[index]
    if (
      current.kind !== next.kind ||
      current.id !== next.id ||
      current.label !== next.label
    ) return false
    if (current.kind === "member" && next.kind === "member") {
      if (
        current.avatar !== next.avatar ||
        current.status !== next.status
      ) return false
    }
  }
  return true
}

function channelRefItemsEqual(
  a: ChannelRefCandidate[],
  b: ChannelRefCandidate[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    if (
      a[index].id !== b[index].id ||
      a[index].name !== b[index].name ||
      a[index].serverId !== b[index].serverId ||
      a[index].serverName !== b[index].serverName ||
      a[index].serverDiscriminator !== b[index].serverDiscriminator
    ) return false
  }
  return true
}

export function useComposerSuggestions({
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
  enableSlashSkills = false,
}: ComposerSuggestionsOptions) {
  const [mentionPopup, setMentionPopup] = useAtom(useCreateAtom<MentionPopupState>(EMPTY_MENTION_STATE))
  const mentionPopupRef = useRef(mentionPopup)
  const mentionQueryRef = useRef("")
  const canSuggestRef = useRef(canSuggest)
  useLayoutEffect(() => { canSuggestRef.current = canSuggest }, [canSuggest])
  const eligible = useCallback((editor: Editor) => canSuggestRef.current(editor), [])
  const isOpenEditor = useCallback(() => {
    const editor = editorRef.current
    return Boolean(editor && eligible(editor))
  }, [editorRef, eligible])
  const publishMention = useCallback((next: MentionPopupState | ((current: MentionPopupState) => MentionPopupState)) => {
    const resolved = typeof next === "function" ? next(mentionPopupRef.current) : next
    mentionPopupRef.current = resolved
    mentionQueryRef.current = resolved.query
    setMentionPopup(resolved)
  }, [setMentionPopup])

  const [channelRefPopupState, setChannelRefPopup] =
    useAtom(useCreateAtom<ChannelRefPopupState>(EMPTY_CHANNEL_REF_STATE))
  const channelRefCandidatesRef = useRef(channelRefCandidates)
  const onChannelRefIntentRef = useRef<(() => void) | undefined>(undefined)
  const selectSlashSkillRef = useRef<(skill: SkillPickerCandidate) => void>(() => {})
  const clearSlashRangeRef = useRef<() => void>(() => {})
  const skillPicker = useComposerSkillPicker({
    enabled: enableSlashSkills,
    scope,
    query: channelRefPopupState.command ? (channelRefPopupState.query ?? "") : "",
    onClearSlashQuery: useCallback(() => { clearSlashRangeRef.current() }, []),
  })
  const leadingSkillCount = skillPicker.slashSkills.length
  const channelRefPopup = useMemo(() => {
    if (!channelRefPopupState.command) return channelRefPopupState
    const items = rankChannelRefItems(channelRefCandidates, channelRefPopupState.query ?? "")
    const totalCount = leadingSkillCount + items.length
    const clampedIndex = channelRefPopupState.selectedIndex < totalCount
      ? channelRefPopupState.selectedIndex
      : 0
    if (
      channelRefItemsEqual(channelRefPopupState.items, items)
      && clampedIndex === channelRefPopupState.selectedIndex
    ) return channelRefPopupState
    return {
      ...channelRefPopupState,
      items,
      selectedIndex: clampedIndex,
    }
  }, [channelRefCandidates, channelRefPopupState, leadingSkillCount])
  const channelRefPopupRef = useRef(channelRefPopup)
  const channelRefQueryRef = useRef("")
  const publishChannelRef = useCallback((next: ChannelRefPopupState | ((current: ChannelRefPopupState) => ChannelRefPopupState)) => {
    const resolved = typeof next === "function" ? next(channelRefPopupRef.current) : next
    channelRefPopupRef.current = resolved
    channelRefQueryRef.current = resolved.query ?? ""
    setChannelRefPopup(resolved)
  }, [setChannelRefPopup])
  useLayoutEffect(() => {
    if (!isOpenEditor() || channelRefPopup.command !== channelRefPopupRef.current.command) return
    if (channelRefPopup !== channelRefPopupState) publishChannelRef(channelRefPopup)
  }, [channelRefPopup, channelRefPopupState, isOpenEditor, publishChannelRef])

  const membersRef = useRef(members)
  const contextRef = useRef(context)
  const onSearchMembersRef = useRef(mentionCandidates?.search)
  useEffect(() => {
    membersRef.current = members
  }, [members])

  // eslint-disable-next-line react-hooks/refs -- runtime suggestion callbacks read these refs
  const [mentionExtension] = useState(() =>
    buildCommunityMentionExtension({
      editorRef,
      canSuggest: eligible,
      membersRef,
      contextRef,
      popupRef: mentionPopupRef,
      setPopup: publishMention,
      onSearchMembersRef,
      queryRef: mentionQueryRef,
    }),
  )

  useEffect(() => {
    channelRefCandidatesRef.current = channelRefCandidates
  }, [channelRefCandidates])

  const channelRefPresentation: ChannelRefCandidatePresentation | undefined =
    channelRefCandidateSource
      ? channelRefCandidateSource.failed
        ? { status: "error" }
        : channelRefCandidateSource.loading
          ? { status: "loading" }
          : channelRefPopup.items.length > 0 || skillPicker.slashSkills.length > 0
            ? { status: "ready" }
            : channelRefCandidates.length === 0
              ? { status: "empty" }
              : undefined
      : undefined

  // eslint-disable-next-line react-hooks/refs -- runtime suggestion callbacks read these refs
  const [channelRefExtension] = useState(() =>
    buildCommunityChannelRefExtension({
      editorRef,
      canSuggest: eligible,
      candidatesRef: channelRefCandidatesRef,
      popupRef: channelRefPopupRef,
      onIntentRef: onChannelRefIntentRef,
      setPopup: publishChannelRef,
      queryRef: channelRefQueryRef,
      leadingItems: {
        getItems: () => skillPicker.slashSkillsRef.current,
        onSelect: (item) => selectSlashSkillRef.current(item as SkillPickerCandidate),
      },
    }),
  )

  const { armSkillFetch, selectSlashSkill } = skillPicker
  useEffect(() => {
    selectSlashSkillRef.current = selectSlashSkill
    onChannelRefIntentRef.current = enableSlashSkills
      ? () => {
        armSkillFetch()
        onChannelRefIntent?.()
      }
      : onChannelRefIntent
    clearSlashRangeRef.current = () => {
      const editor = editorRef.current
      publishChannelRef(EMPTY_CHANNEL_REF_STATE)
      if (!editor || editor.isDestroyed) return
      const pluginKey = channelRefExtension.options.suggestion.pluginKey as {
        getState?: (state: unknown) => { active?: boolean; range?: { from: number; to: number } } | undefined
      } | undefined
      const pluginState = editor.view?.state ? pluginKey?.getState?.(editor.view.state) : undefined
      if (pluginState?.range) {
        editor.chain().focus().deleteRange(pluginState.range).run()
      }
      if (pluginState?.active && pluginKey) {
        exitSuggestion(editor.view, pluginKey as Parameters<typeof exitSuggestion>[1])
      }
    }
  }, [
    armSkillFetch, channelRefExtension, editorRef, enableSlashSkills,
    onChannelRefIntent, publishChannelRef, selectSlashSkill,
  ])

  const resetPopups = useCallback((editor = editorRef.current, exit = true) => {
    if (editor && editorRef.current !== editor) return
    if (mentionQueryRef.current || mentionPopupRef.current.command) {
      try { onSearchMembersRef.current?.("") } catch (error) { if (!isAbortError(error)) throw error }
    }
    publishMention(EMPTY_MENTION_STATE)
    publishChannelRef(EMPTY_CHANNEL_REF_STATE)
    if (!exit || !editor || editor.isDestroyed) return
    const exitIfActive = (pluginKey: unknown) => {
      if (
        pluginKey
        && typeof (pluginKey as { getState?: unknown }).getState === "function"
        && editor.view?.state
        && (pluginKey as { getState: (state: unknown) => { active?: boolean } | undefined })
          .getState(editor.view.state)?.active
      ) {
        exitSuggestion(editor.view, pluginKey as Parameters<typeof exitSuggestion>[1])
      }
    }
    exitIfActive(mentionExtension.options.suggestion.pluginKey)
    exitIfActive(channelRefExtension.options.suggestion.pluginKey)
  }, [editorRef, mentionExtension, channelRefExtension, publishMention, publishChannelRef])

  const retiredBackEditor = useRef<Editor | null>(null)
  const popupOpen = Boolean(mentionPopup.command || channelRefPopup.command)
  const isCurrentlyComposing = useCallback(
    (editor: Editor) => Boolean(isComposingRef?.current || editor.view.composing),
    [isComposingRef],
  )
  const readBackEditor = useCallback(() => {
    const editor = editorRef.current
    if (!editor || retiredBackEditor.current === editor || editor.isDestroyed || !eligible(editor) || !editor.view.hasFocus()) return null
    return popupOpen || mentionPopupRef.current.command || channelRefPopupRef.current.command
      || isCurrentlyComposing(editor) ? editor : null
  }, [editorRef, eligible, isCurrentlyComposing, popupOpen])
  const backElement = useCallback(() => readBackEditor()?.view.dom ?? null, [readBackEditor])
  const requestBack = useCallback(() => {
    const editor = readBackEditor()
    if (!editor) return "none"
    if (isCurrentlyComposing(editor)) return "blocked"
    resetPopups(editor)
    return "requested"
  }, [isCurrentlyComposing, readBackEditor, resetPopups])
  const refreshBackOwner = useNativeBackOwner(backElement, requestBack)
  const [boundEditor, setBoundEditor] = useAtom(useCreateAtom<Editor | null>(null))
  const bindEditor = useCallback((next: Editor | null) => {
    setBoundEditor(next)
  }, [setBoundEditor])
  useLayoutEffect(() => {
    refreshBackOwner()
  }, [scope, refreshBackOwner])
  useEffect(() => {
    const editor = boundEditor ?? editorRef.current
    refreshBackOwner()
    if (!editor || editor.isDestroyed) return
    const retire = () => {
      refreshBackOwner()
    }
    const destroy = () => {
      retiredBackEditor.current = editor
      retire()
    }
    editor.on("destroy", destroy)
    editor.on("blur", retire)
    return () => {
      editor.off("destroy", destroy)
      editor.off("blur", retire)
    }
  }, [boundEditor, editorRef, refreshBackOwner])
  useLayoutEffect(() => { resetPopups() }, [scope, resetPopups])
  useLayoutEffect(() => {
    contextRef.current = context
    onSearchMembersRef.current = mentionCandidates?.search
  }, [context, mentionCandidates?.search])

  useEffect(() => {
    if (context === "dm" || !isOpenEditor()) return
    const current = mentionPopupRef.current
    if (!current.command) return
    const query = mentionQueryRef.current
    const remoteSearchReady = !query || !mentionCandidates?.search || mentionCandidates.searchQuery === query
    if (!remoteSearchReady) {
      try { mentionCandidates?.search?.(query) } catch (error) { if (!isAbortError(error)) throw error }
    }
    const items = rankMentionItems(members, context, query)
    if (mentionItemsEqual(current.items, items)) return
    publishMention({
      ...current,
      items,
      selectedIndex:
        current.selectedIndex < items.length ? current.selectedIndex : 0,
    })
  }, [context, members, mentionCandidates, isOpenEditor, publishMention])

  const mentionPresentation: MentionCandidatePresentation = (() => {
    if (!mentionCandidates) {
      return { status: mentionPopup.items.length > 0 ? "ready" : "empty" }
    }
    const query = mentionPopup.query
    if (query && mentionCandidates.search && mentionCandidates.searchQuery !== query) {
      return {
        status: mentionPopup.items.length > 0
          ? (mentionCandidates.hasMore === false ? "ready" : "loading-more")
          : "loading",
      }
    }
    const searchStatus = query && mentionCandidates.search ? mentionCandidates.searchStatus : undefined
    if (mentionCandidates.failed || searchStatus === "error") return { status: "error" }
    if (mentionCandidates.loading || searchStatus === "loading" || searchStatus === "idle") {
      return { status: mentionPopup.items.length > 0 && searchStatus === "loading" ? "loading-more" : "loading" }
    }
    if (mentionCandidates.loadingMore || searchStatus === "loading-more") {
      return { status: "loading-more" }
    }
    return { status: mentionPopup.items.length > 0 ? "ready" : "empty" }
  })()

  return {
    mentionPopup,
    mentionPresentation,
    mentionPagination: mentionCandidates,
    mentionPopupRef,
    mentionExtension,
    channelRefPopup,
    channelRefPresentation,
    channelRefPopupRef,
    channelRefExtension,
    slashSkills: skillPicker.slashSkills,
    slashSkillsRef: skillPicker.slashSkillsRef,
    selectSlashSkill: skillPicker.selectSlashSkill,
    pendingPage: skillPicker.pendingPage,
    pendingPageRef: skillPicker.pendingPageRef,
    clearPendingPage: skillPicker.clearPendingPage,
    resetPopups,
    bindEditor,
    refreshBackOwner,
  }
}

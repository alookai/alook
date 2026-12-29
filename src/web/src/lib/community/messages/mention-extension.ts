import { detectChatMentionType } from "@alook/shared/chat-markdown"
import Mention from "@tiptap/extension-mention"
import type { Editor } from "@tiptap/react"
import { PluginKey } from "@tiptap/pm/state"
import { MENTION_TYPES, type MentionType } from "@alook/shared"
import type { Member } from "@/lib/community/models/people"
import type { Msg } from "@/lib/community/models/message"
import { createSuggestionBridge, type SuggestionBridgePopupState } from "@/lib/community/messages/suggestion-bridge"

export type MentionContext = "channel" | "thread" | "dm" | "dm-contacts"

type MemberMentionItem = {
  kind: "member"
  id: string
  userId: string
  // `label` stays name#discriminator — it's the mention token serialized into
  // the message and used for insertion. `name`/`discriminator` are split out
  // so the popover row can render the tag with the muted canonical styling.
  label: string
  name: string
  discriminator: string
  avatar: string
  status: "online" | "offline"
}

export type MentionItem =
  | { kind: MentionType; id: MentionType; label: MentionType }
  | MemberMentionItem

export type MentionCandidatePresentation = {
  status: "loading" | "loading-more" | "ready" | "empty" | "error"
}

const VIRTUAL_ITEMS: MentionItem[] = MENTION_TYPES.map((t) => ({ kind: t, id: t, label: t }))

// The disambiguated label (`Alex#0002`, set by `rankMentionItems` below) is
// what gets serialized into the message text via `renderText` — the backend
// needs it to resolve the exact user instead of falling back to a first-match
// guess. Humans should never see the number though, so the in-editor chip
// (`renderHTML`) and the rendered pill (message-markdown.tsx) both strip it
// for display only.
function mentionDisplayLabel(label: string): string {
  return label.replace(/#\d{4,}$/, "")
}

const recentSpeakerOrderCache = new WeakMap<
  Member[],
  { recentIds: readonly string[]; result: Member[] }
>()

// Reorders channel @-mention candidates so recent speakers in the current
// conversation appear first (most recent speaker first), while members who
// have not spoken in the loaded window keep their existing relative order.
export function orderMembersByRecentSpeakers(
  members: Member[],
  messages: readonly Pick<Msg, "authorId" | "type">[],
): Member[] {
  if (members.length <= 1 || messages.length === 0) return members
  const memberByUserId = new Map<string, Member>()
  for (const member of members) {
    memberByUserId.set(member.userId, member)
  }
  const recent: Member[] = []
  const recentIds: string[] = []
  const seen = new Set<string>()
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.type === "system" || !message.authorId || seen.has(message.authorId)) continue
    const member = memberByUserId.get(message.authorId)
    if (!member) continue
    seen.add(message.authorId)
    recent.push(member)
    recentIds.push(message.authorId)
    if (recent.length === members.length) break
  }
  if (recent.length === 0) return members
  const cached = recentSpeakerOrderCache.get(members)
  if (
    cached
    && cached.recentIds.length === recentIds.length
    && cached.recentIds.every((id, index) => id === recentIds[index])
  ) {
    return cached.result
  }
  const ordered = recent.length === members.length
    ? recent
    : [...recent, ...members.filter((member) => !seen.has(member.userId))]
  let sameAsInput = true
  for (let i = 0; i < members.length; i += 1) {
    if (ordered[i] !== members[i]) {
      sameAsInput = false
      break
    }
  }
  const result = sameAsInput ? members : ordered
  recentSpeakerOrderCache.set(members, { recentIds, result })
  return result
}

// Pure ranker — exported for tests. Items are everyone/here followed by
// members, ranked prefix-first then substring. Returns an empty list for DMs:
// a 1:1 conversation has no roster to disambiguate against, and the backend
// (message-handler.ts) explicitly skips mention extraction for DMs anyway, so
// the popover would be pure noise. The popover owns viewport containment, so
// this ranker returns the complete candidate set it receives.
export function rankMentionItems(
  members: Member[],
  context: MentionContext,
  query: string,
): MentionItem[] {
  if (context === "dm") return []

  const q = query.toLowerCase()
  const virtual = context === "dm-contacts"
    ? []
    : VIRTUAL_ITEMS.filter((v) => !q || v.label.startsWith(q))

  // Every member mention is serialized with its `#dddd` discriminator (via
  // `renderText`), so each pill resolves to the EXACT user — no name-collision
  // ambiguity, and the trailing tag lets the display parser accept spaced names.
  // A member with no
  // discriminator can't produce a valid mention token, so it is filtered OUT of
  // the popup entirely — the user physically can't pick an unmentionable member
  // and get an inert, non-notifying dud. This is a should-never-happen guard
  // (every member-list/search query selects `discriminator`, seeded at signup);
  // do NOT recompute it client-side, since the stored value is salted-unique.
  const sw: MemberMentionItem[] = []
  const inc: MemberMentionItem[] = []
  for (const m of members) {
    if (!m.discriminator) {
      if (typeof console !== "undefined") {
        console.warn(`rankMentionItems: skipping member ${m.id} with no discriminator`)
      }
      continue
    }
    const name = m.name.toLowerCase()
    const item: MemberMentionItem = {
      kind: "member",
      id: m.id,
      userId: m.userId,
      label: `${m.name}#${m.discriminator}`,
      name: m.name,
      discriminator: m.discriminator,
      avatar: m.avatar,
      status: m.status,
    }
    if (!q || name.startsWith(q)) sw.push(item)
    else if (name.includes(q)) inc.push(item)
  }

  return [...virtual, ...sw, ...inc]
}

// Keep TipTap's live `clientRect` resolver rather than a one-time DOMRect.
// Mobile visualViewport and keyboard movement can move the caret without
// causing another suggestion update; the popup subscribes to those signals
// and re-reads this resolver.
export type MentionPopupState = Omit<SuggestionBridgePopupState<MentionItem, { id: string; label: string }>, "query"> & {
  query: string
}

export const EMPTY_MENTION_STATE: MentionPopupState = {
  items: [],
  query: "",
  selectedIndex: 0,
  command: null,
  getRect: null,
}

/**
 * ArrowUp/Down wrap; Enter and Tab pick; Escape closes.
 * During IME composition, Enter must confirm the composition, not the mention.
 */
export function buildCommunityMentionExtension(opts: {
  editorRef: { current: Editor | null }
  canSuggest: (editor: Editor) => boolean
  membersRef: { current: Member[] }
  contextRef: { current: MentionContext }
  popupRef: { current: MentionPopupState }
  setPopup: (
    next: MentionPopupState | ((cur: MentionPopupState) => MentionPopupState),
  ) => void
  // Optional. Fired (fire-and-forget) with the current query each time the
  // suggestion popup asks for items — the Composer wires this to
  // `useServerMembers.searchMembers` so large-server searches can hit the
  // remote endpoint instead of being capped at the first eagerly-loaded page.
  onSearchMembersRef?: { current: ((q: string) => void) | undefined }
  // Optional. Kept in sync with the Composer's `queryRef` so the current
  // query can be re-used by the re-rank effect when `members` changes while
  // the popup is open. Assignment here (not by the popup consumer) keeps the
  // two paths in agreement.
  queryRef?: { current: string }
}) {
  const { editorRef, canSuggest, membersRef, contextRef, popupRef, setPopup, onSearchMembersRef, queryRef } = opts
  const eligible = (editor: Editor) =>
    contextRef.current !== "dm"
    && (contextRef.current !== "dm-contacts" || membersRef.current.length > 0)
    && canSuggest(editor)

  return Mention.configure({
    HTMLAttributes: { class: "mention-highlight" },
    renderText: ({ node }) => `@${node.attrs.label ?? node.attrs.id}`,
    renderHTML: ({ options, node }) =>
      ["span", options.HTMLAttributes, `@${mentionDisplayLabel(node.attrs.label ?? node.attrs.id ?? "")}`],
    suggestion: {
      char: "@",
      pluginKey: new PluginKey("communityMentionSuggestion"),
      // The extension is intentionally built once by the Composer, so this
      // boundary must read the live context ref. Returning no ranked items is
      // not enough: TipTap would still start the suggestion lifecycle and
      // capture keys for an empty popup in DMs.
      allow: ({ editor }) => eligible(editor),
      shouldShow: ({ editor, transaction }) => {
        if (popupRef.current.command) return true
        if (editor.view?.composing) return false
        return transaction.docChanged || transaction.selectionSet
      },
      items: ({ query, editor }: { query: string; editor: Editor }) => {
        // Defense-in-depth for an already-scheduled items callback during a
        // channel -> DM transition. A DM must not update query state or start
        // a remote member search even if TipTap invokes this stale callback.
        if (!eligible(editor)) return []
        if (editor.view?.composing) return popupRef.current.items
        if (queryRef) queryRef.current = query
        onSearchMembersRef?.current?.(query)
        return rankMentionItems(membersRef.current, contextRef.current, query)
      },
      render: createSuggestionBridge<MentionItem, { id: string; label: string }, MentionPopupState>({
        editorRef,
        eligible,
        popupRef,
        setPopup,
        emptyState: EMPTY_MENTION_STATE,
        queryRef,
        mapSelectedItem: (item) => ({ id: item.id, label: item.label }),
        invokeCommand: (rawCommand, value, currentItems) => {
          const item = currentItems.find(
            (candidate) => candidate.id === value.id && candidate.label === value.label,
          )
          rawCommand({ ...value, id: item?.kind === "member" ? item.userId : value.id })
        },
        onDismiss: () => {
          onSearchMembersRef?.current?.("")
        },
        onExitCleanup: () => {
          if (queryRef?.current || popupRef.current.command) {
            onSearchMembersRef?.current?.("")
          }
        },
      }),
    },
  })
}

/**
 * Automatic broadcasts use only genuine whole-body Markdown mention nodes.
 * Explicit API mentionType requests keep their separate broadcast contract.
 */
export const detectMentionType = detectChatMentionType

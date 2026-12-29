import Mention from "@tiptap/extension-mention"
import type { Editor } from "@tiptap/react"
import { PluginKey } from "@tiptap/pm/state"
import { formatHandle } from "@alook/shared"
import { createSuggestionBridge, type SuggestionBridgePopupState } from "@/lib/community/messages/suggestion-bridge"

export type ChannelRefCandidate = {
  id: string
  name: string
  serverId: string
  serverName: string
  serverDiscriminator: string // required public server identity suffix
}

export type ChannelRefCommandProps = {
  id: string
  label: string
  serverId: string
  serverName: string
  serverDiscriminator: string
}

export function toChannelRefCandidate(
  server: { id: string; name: string; discriminator: string },
  channel: { id: string; name: string },
): ChannelRefCandidate {
  return {
    id: channel.id,
    name: channel.name,
    serverId: server.id,
    serverName: server.name,
    serverDiscriminator: server.discriminator,
  }
}

export function toChannelRefCommandProps(item: ChannelRefCandidate): ChannelRefCommandProps {
  return {
    id: item.id,
    label: item.name,
    serverId: item.serverId,
    serverName: item.serverName,
    serverDiscriminator: item.serverDiscriminator,
  }
}

export type ChannelRefPopupState = SuggestionBridgePopupState<ChannelRefCandidate, ChannelRefCommandProps>

export type ChannelRefCandidatePresentation = {
  status: "loading" | "ready" | "empty" | "error"
}

export const EMPTY_CHANNEL_REF_STATE: ChannelRefPopupState = {
  items: [],
  selectedIndex: 0,
  command: null,
  getRect: null,
}

const CHANNEL_REF_LIMIT = 8

/**
 * Score `needle` against `haystack` (both lowercased):
 *   0 = prefix match
 *   1 = contiguous substring match
 *   2 = ordered fuzzy subsequence match
 *  -1 = no match
 */
function matchScore(haystack: string, needle: string, allowSubsequence = true): number {
  if (!needle) return 0
  if (haystack.startsWith(needle)) return 0
  if (haystack.includes(needle)) return 1
  if (!allowSubsequence) return -1
  let qi = 0
  for (let i = 0; i < haystack.length && qi < needle.length; i++) {
    if (haystack.charCodeAt(i) === needle.charCodeAt(qi)) qi++
  }
  return qi === needle.length ? 2 : -1
}

function bestScore(a: number, b: number): number {
  if (a < 0) return b
  if (b < 0) return a
  return Math.min(a, b)
}

export function rankChannelRefItems(
  candidates: ChannelRefCandidate[],
  query: string,
): ChannelRefCandidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return candidates.slice(0, CHANNEL_REF_LIMIT)

  const slashIdx = q.indexOf("/")
  if (slashIdx >= 0 && q.indexOf("/", slashIdx + 1) >= 0) return []
  const scored: Array<{ candidate: ChannelRefCandidate; rank: number; index: number }> = []

  for (let index = 0; index < candidates.length; index++) {
    const c = candidates[index]!
    const name = c.name.toLowerCase()
    const serverName = c.serverName.toLowerCase()
    const serverHandle = c.serverDiscriminator
      ? `${serverName}#${c.serverDiscriminator.toLowerCase()}`
      : serverName

    if (slashIdx >= 0) {
      const serverQuery = q.slice(0, slashIdx)
      const channelQuery = q.slice(slashIdx + 1)
      const serverRank = serverQuery
        ? bestScore(matchScore(serverName, serverQuery, false), matchScore(serverHandle, serverQuery, false))
        : 0
      if (serverRank < 0) continue
      const channelRank = channelQuery ? matchScore(name, channelQuery, false) : 0
      if (channelRank < 0) continue
      scored.push({ candidate: c, rank: serverRank * 4 + channelRank, index })
      continue
    }

    const nameScore = matchScore(name, q)
    const serverScore = bestScore(matchScore(serverName, q), matchScore(serverHandle, q))
    const combinedScore = matchScore(`${serverName}/${name}`, q)
    let rank = -1
    if (nameScore === 0) rank = 0
    else if (serverScore === 0) rank = 1
    else if (nameScore === 1) rank = 2
    else if (serverScore === 1) rank = 3
    else if (nameScore === 2) rank = 4
    else if (serverScore === 2) rank = 5
    else if (combinedScore >= 0) rank = 6 + combinedScore
    if (rank >= 0) scored.push({ candidate: c, rank, index })
  }

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return scored.slice(0, CHANNEL_REF_LIMIT).map((entry) => entry.candidate)
}

/**
 * Load-bearing rename: the default `Mention` export always creates a node
 * literally named `"mention"` — the composer already registers one
 * `Mention` instance for `@`, so two extensions sharing one node name in the
 * same editor schema is a genuine ProseMirror schema error. `.extend({ name:
 * "channelRef", addAttributes() {...} })` avoids that.
 */
const ChannelRefNode = Mention.extend({
  name: "channelRef",
  addAttributes() {
    return {
      ...this.parent?.(),
      serverId: { default: null },
      serverName: { default: null },
      serverDiscriminator: { default: null },
    }
  },
})

/**
 * Suggestions follow a space or start-of-line (Tiptap's default allowedPrefixes).
 * Serialized refs use ref-safe display names and the required server discriminator
 * so the canonical chat grammar can resolve them. Missing names use stored IDs.
 */
export function buildCommunityChannelRefExtension(opts: {
  editorRef: { current: Editor | null }
  canSuggest: (editor: Editor) => boolean
  candidatesRef: { current: ChannelRefCandidate[] }
  popupRef: { current: ChannelRefPopupState }
  onIntentRef?: { current: (() => void) | undefined }
  setPopup: (
    next: ChannelRefPopupState | ((cur: ChannelRefPopupState) => ChannelRefPopupState),
  ) => void
  // Optional. Kept in sync with the Composer's own query-tracking ref so the
  // "candidates changed while the popup is open" re-rank effect can re-use
  // the query the user actually sees — same purpose as the mention
  // extension's `queryRef`.
  queryRef?: { current: string }
}) {
  const { editorRef, canSuggest, candidatesRef, popupRef, onIntentRef, setPopup, queryRef } = opts
  let intentSessionActive = false

  return ChannelRefNode.configure({
    HTMLAttributes: { class: "channel-ref-highlight" },
    // Canonical refs require serverName + serverDiscriminator + channel label.
    // Never serialize internal serverId or channelId into message Markdown:
    // degraded/pasted nodes missing canonical identity fall back to plain
    // non-ref label text so raw database IDs never leak into content.
    renderText: ({ node }) => {
      const { serverName, serverDiscriminator, label } = node.attrs as {
        serverId?: string | null
        serverName?: string | null
        serverDiscriminator?: string | null
        id?: string | null
        label?: string | null
      }
      const cleanLabel = typeof label === "string" ? label.trim() : ""
      if (!serverName || !serverDiscriminator || !cleanLabel) {
        return cleanLabel
      }
      return `/${formatHandle(serverName, serverDiscriminator)}/${cleanLabel}`
    },
    renderHTML: ({ options, node }) => {
      const label = typeof node.attrs.label === "string" ? node.attrs.label.trim() : ""
      return ["span", options.HTMLAttributes, label ? `/${label}` : ""]
    },
    suggestion: {
      char: "/",
      allowToIncludeChar: true,
      pluginKey: new PluginKey("channelRefSuggestion"),
      allow: ({ editor, state, range }) => {
        if (!canSuggest(editor)) return false
        const text = state.doc.textBetween(range.from, range.to, "\0", "\0")
        const query = text.startsWith("/") ? text.slice(1) : text
        const firstSlash = query.indexOf("/")
        return firstSlash < 0 || query.indexOf("/", firstSlash + 1) < 0
      },
      shouldShow: ({ editor, transaction }) => {
        if (popupRef.current.command) return true
        if (editor.view?.composing) return false
        return transaction.docChanged || transaction.selectionSet
      },
      items: ({ query, editor }: { query: string; editor: Editor }) => {
        if (!canSuggest(editor)) return []
        if (editor.view?.composing) return popupRef.current.items
        if (!intentSessionActive) {
          intentSessionActive = true
          onIntentRef?.current?.()
        }
        if (queryRef) queryRef.current = query
        return rankChannelRefItems(candidatesRef.current, query)
      },
      render: createSuggestionBridge<ChannelRefCandidate, ChannelRefCommandProps, ChannelRefPopupState>({
        editorRef,
        eligible: canSuggest,
        popupRef,
        setPopup,
        emptyState: EMPTY_CHANNEL_REF_STATE,
        queryRef,
        mapSelectedItem: toChannelRefCommandProps,
        invokeCommand: (rawCommand, value) => rawCommand(value),
        onExitCleanup: () => {
          intentSessionActive = false
        },
      }),
    },
  })
}

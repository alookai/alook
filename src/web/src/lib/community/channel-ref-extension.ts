import Mention from "@tiptap/extension-mention"
import type { Editor } from "@tiptap/react"
import { PluginKey } from "@tiptap/pm/state"
import { formatHandle } from "@alook/shared"
import { createSuggestionBridge } from "@/lib/community/suggestion-bridge"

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

export interface ChannelRefPopupState {
  items: ChannelRefCandidate[]
  query?: string
  selectedIndex: number
  command: ((props: ChannelRefCommandProps) => void) | null
  getRect: (() => DOMRect | null) | null
}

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

export function rankChannelRefItems(
  candidates: ChannelRefCandidate[],
  query: string,
): ChannelRefCandidate[] {
  const q = query.toLowerCase()
  const prefix: ChannelRefCandidate[] = []
  const substr: ChannelRefCandidate[] = []
  for (const c of candidates) {
    const name = c.name.toLowerCase()
    if (!q || name.startsWith(q)) prefix.push(c)
    else if (name.includes(q)) substr.push(c)
  }
  return [...prefix, ...substr].slice(0, CHANNEL_REF_LIMIT)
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
      pluginKey: new PluginKey("channelRefSuggestion"),
      allow: ({ editor }) => canSuggest(editor),
      shouldShow: ({ transaction }) => Boolean(popupRef.current.command) || transaction.docChanged || transaction.selectionSet,
      items: ({ query, editor }: { query: string; editor: Editor }) => {
        if (!canSuggest(editor)) return []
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

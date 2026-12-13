import type React from "react"
import { RedactedBadge, RedactedCode } from "./redacted-content"
import { Spoiler, MentionPill } from "./inline-marks"
import { ChannelRefPill } from "./channel-ref-pill"
import { InlineQuoteRefPill } from "./inline-quote-pill"
import { ServerRefPill } from "./server-ref-pill"
import { PlatformLinkBadge } from "./platform-link-badge"
import { LocalFileLinkPill } from "./local-file-link"
import { RemoteMarkdownImage } from "@/components/remote-image/remote-markdown-image"

// Match `/c/invite/<token>` — with or without an origin.
// - token allows [A-Za-z0-9_-] (nanoid alphabet) and length 6..64 (short + old
//   32-char tokens both fit)
// - unrelated to chat-only syntax (mention/spoiler/channelRef, now parsed as
//   real markdown AST nodes by `chat-syntax-plugin.ts`/`spoiler-syntax.ts`) —
//   this regex only extracts invite tokens for the join-card row rendered
//   below the message body; the URL text itself stays untouched and is
//   auto-linked by Streamdown/GFM.
const INVITE_URL_RE = /(https?:\/\/[^\s/]+)?\/c\/invite\/([A-Za-z0-9_-]{6,64})/g

/**
 * Extract every invite token in a message body (URL text stays as-is, cards
 * render *below* the message). Returns the tokens in
 * discovery order, deduped so a friend spamming the same link doesn't stack
 * duplicate cards.
 */
export function extractInviteTokens(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  // A resettable non-global copy avoids inheriting `lastIndex` between calls.
  const re = new RegExp(INVITE_URL_RE.source, "g")
  for (const m of text.matchAll(re)) {
    const token = m[2]
    if (!token || seen.has(token)) continue
    seen.add(token)
    out.push(token)
  }
  return out
}

// Attribute names MUST be the camelCase hast property keys
// (`dataEveryone`/`dataTag`), matching what `chatSyntaxHandlers` emits in
// chat-syntax-plugin.ts — `hast-util-sanitize` matches its allowlist against
// the property key, and kebab-case (`data-tag`) silently drops both, so the
// mention pill would lose its discriminator (same-name pills all resolve to
// the first match) and @everyone loses its styling flag.
export const MD_ALLOWED_TAGS = {
  htmlpreview: ["dataAttachmentId"],
  redacted: ["dataPiiIdx"],
  redactedcode: ["dataRedactedBlock", "dataLanguage", "dataPiiMode"],
  spoiler: [],
  mention: ["dataEveryone", "dataTag"],
  channelref: [],
  serverref: [],
  inlinequote: ["dataCanonicalText", "dataSourceRef"],
  localfilelink: ["dataFilePath"],
}
// `spoiler` is deliberately excluded — unlike `mention`/`channelref`/`serverref`/`inlinequote`
// (leaf nodes whose content is always plain tag text), a spoiler must keep its
// nested markdown children (e.g. `||**bold**||`). Handing it to Streamdown's
// `literalTagContent` flattens all descendants into one text node, stripping
// the nested `<strong>`/`<em>` — see message-body.test.tsx's regression case.
export const MD_LITERAL_TAGS = ["redacted", "redactedcode", "mention", "channelref", "serverref", "inlinequote"]

// A mention pill's rendered text is always `@name` (produced by
// `chat-syntax-plugin.ts`'s `mentionReplacer`, which already drops the
// `#0042` discriminator) — this strips the leading `@` and, defensively, any
// trailing `#dddd` that slips through another path, so the result matches
// `Member.name`/`Msg.authorName` for the profile-card lookup in
// shell-frame.tsx's `openProfile`. Exported for tests.
export function mentionNameFromText(text: string): string {
  return text.replace(/^@/, "").replace(/#\d{4,}$/, "")
}

function mentionCanonicalText(text: string, tag?: string): string | undefined {
  if (!text) return undefined
  if (tag && !text.endsWith(`#${tag}`)) {
    return `${text}#${tag}`
  }
  return text
}

export const MD_COMPONENTS = {
  redacted: RedactedBadge,
  redactedcode: RedactedCode,
  a: PlatformLinkBadge,
  img: RemoteMarkdownImage,
  spoiler: ({ children }: { children?: React.ReactNode }) => <Spoiler>{children}</Spoiler>,
  mention: ({ children, ...rest }: Record<string, unknown> & { children?: React.ReactNode }) => {
    const raw = String(children ?? "")
    const tag = typeof rest["data-tag"] === "string" && rest["data-tag"].length > 0 ? rest["data-tag"] : undefined
    return (
      <MentionPill everyone={rest["data-everyone"] === "1"} canonicalText={mentionCanonicalText(raw, tag)}>
        {children}
      </MentionPill>
    )
  },
  // `channelref`/`serverref` are fully self-sufficient via hooks (resolve via
  // `useChannelRefDirectory`, navigate via `useRouter`) — unlike `mention`,
  // they need no closure injected by `buildMdComponents`, so the same static
  // entries are reused there too (see the spread below). A message ref
  // (`/server/channel#N`) is now a `channelref` too (message-ref-upgrade.md):
  // the pill navigates to the channel and shows `#N` as a trailing cursor,
  // same as an existing thread-message ref (`/s/c/#N#M`).
  channelref: ChannelRefPill,
  serverref: ServerRefPill,
  inlinequote: InlineQuoteRefPill,
  localfilelink: LocalFileLinkPill,
} as Record<string, React.ComponentType<Record<string, unknown> & { children?: React.ReactNode }>>

// Same as `MD_COMPONENTS`, but the `mention` pill opens the profile card on
// click (skipped for @everyone — there's no user behind it). Built per-render
// (memoized by the caller) rather than statically, since it closes over the
// `onOpenProfile` callback.
export function buildMdComponents(
  onOpenProfile?: (name: string, e: React.MouseEvent, discriminator?: string) => void,
): Record<string, React.ComponentType<Record<string, unknown> & { children?: React.ReactNode }>> {
  return {
    ...MD_COMPONENTS,
    mention: ({ children, ...rest }: Record<string, unknown> & { children?: React.ReactNode }) => {
      const everyone = rest["data-everyone"] === "1"
      const raw = String(children ?? "")
      const name = mentionNameFromText(raw)
      const tag = rest["data-tag"]
      const discriminator = typeof tag === "string" && tag.length > 0 ? tag : undefined
      return (
        <MentionPill
          everyone={everyone}
          canonicalText={mentionCanonicalText(raw, discriminator)}
          onClick={!everyone && onOpenProfile ? (e) => onOpenProfile(name, e, discriminator) : undefined}
        >
          {children}
        </MentionPill>
      )
    },
  }
}

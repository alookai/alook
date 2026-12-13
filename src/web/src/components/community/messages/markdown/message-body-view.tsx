import "./streamdown-message.css"
import { createContext, useContext, useMemo, useRef, type ComponentProps } from "react"
import type { PiiRedactionSpan } from "@alook/shared"
import { Code2Icon } from "@/components/icons/lucide"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { HtmlAttachmentPreview } from "../media/html-attachment-preview"
import { useMessageBlockScrollFade } from "@/hooks/community/use-message-block-scroll-fade"
import type { Attachment, FileAttachment } from "@/lib/community/models/message"
import { htmlPreviewPlugin, selectHtmlPreviews } from "@/lib/community/media/html-preview-markdown"
import { Streamdown } from "streamdown"
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize"
import { harden } from "rehype-harden"
import type { PluggableList } from "unified"
import { chatSyntaxHandlers } from "@/lib/community/messages/chat-syntax-plugin"
import { CHAT_REMARK_PLUGINS } from "@alook/shared/chat-markdown"
import {
  extractInviteTokens,
  MD_ALLOWED_TAGS,
  MD_LITERAL_TAGS,
  buildMdComponents,
} from "./message-markdown"
import {
  MarkdownBlockquote,
  MarkdownCodeOrMermaidBlock,
  MarkdownTableBlock,
  MessageMarkdownPluginsProvider,
} from "./message-markdown-blocks"
import { redactedContentPlugin, redactedSentinelContentPlugin } from "./redacted-content"
import { encodePiiSpanSentinels } from "./pii-sentinel"
import { RedactedAuthorProvider } from "./redacted-text"
import { localFileLinkPlugin } from "./local-file-link"
import { CommunityInviteCard } from "../../social/community-invite-card"
import type { MessagePerspective } from "@/components/community/messages/message-presentation-types"
import type { OpenProfile } from "@/components/community/social/profile-types"

const HtmlPreviewAttachments = createContext<ReadonlyMap<string, FileAttachment>>(new Map())
const EMPTY_INVITE_TOKENS: readonly string[] = []
const EMPTY_HTML_PREVIEWS: ReadonlyMap<string, FileAttachment> = new Map()

function HtmlPreviewMarkdown(props: Record<string, unknown>) {
  const selected = useContext(HtmlPreviewAttachments)
  const shareMode = useIsShareImage()
  const id = props["data-attachment-id"]
  const attachment = typeof id === "string" ? selected.get(id) : undefined
  if (!attachment || typeof id !== "string") return null
  if (shareMode) {
    return (
      <div
        data-share-html-preview=""
        className="my-1 flex items-center gap-2.5 rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs text-foreground"
      >
        <Code2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{attachment.name}</div>
          <div className="text-xs text-muted-foreground">HTML preview</div>
        </div>
      </div>
    )
  }
  return <HtmlAttachmentPreview attachment={{ ...attachment, id }} />
}

// The sanitize schema Streamdown builds internally when `allowedTags` is
// left at its default merge path (verified against Streamdown 2.5.0's
// compiled source): `defaultSchema` + `protocols.href` gains `"tel"` +
// `attributes.code` gains `"metastring"` (for the shiki code-highlighting
// metastring), THEN `MD_ALLOWED_TAGS`'s tag names/attributes are merged in.
// Reproduced here because dropping `rehype-raw` (below) requires supplying a
// custom `rehypePlugins` array, and Streamdown's `allowedTags`-merge-into-
// sanitize-schema auto-fire is gated by strict reference equality against
// Streamdown's own default `rehypePlugins` array — a gate any custom array
// breaks on purpose, so `allowedTags`/`MD_ALLOWED_TAGS` are NOT passed as a
// `<Streamdown>` prop below; this schema stands in for that merge instead.
const SANITIZE_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "tel"],
  },
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code ?? []), "metastring"],
  },
  tagNames: [...(defaultSchema.tagNames ?? []), ...Object.keys(MD_ALLOWED_TAGS)],
}
for (const [tag, attrs] of Object.entries(MD_ALLOWED_TAGS)) {
  SANITIZE_SCHEMA.attributes = { ...SANITIZE_SCHEMA.attributes, [tag]: attrs }
}

// The exact `rehype-harden` config Streamdown ships as its own default —
// verified against the compiled source. This is the layer that
// unconditionally blocks `javascript:`/`data:`/`vbscript:`/`file:` links
// regardless of any other configuration (see debt record #9's finding —
// `linkSafety={{ enabled: false }}` below does NOT gate this; it only
// toggles the AI-content confirm-before-navigating modal).
const HARDEN_CONFIG = {
  allowedImagePrefixes: ["*"],
  allowedLinkPrefixes: ["*"],
  allowedProtocols: ["*"],
  defaultOrigin: undefined,
  allowDataImages: true,
}

// Hand-rolled replacement for Streamdown's default `rehypePlugins` pipeline
// (`[rehype-raw, [rehype-sanitize, schema], [rehype-harden, config]]`,
// verified against the compiled source) with `rehype-raw` dropped — chat-
// only syntax (spoiler/mention/channelRef) is now parsed as real mdast
// nodes by `chatSyntaxPlugin` (see the `remarkPlugins`/`remarkRehypeOptions`
// props below), never spliced into the message string as HTML tags, so
// there is nothing left for `rehype-raw` to parse. With `rehype-raw` gone,
// Streamdown's own remark-side fallback (any literal `html`-type mdast node
// — i.e. raw HTML the user typed, like `<b>bold</b>` — becomes a plain-text
// node) makes user-typed HTML render as literal text automatically.
const REHYPE_PLUGINS: PluggableList = [
  redactedContentPlugin,
  localFileLinkPlugin,
  [rehypeSanitize, SANITIZE_SCHEMA],
  [harden, HARDEN_CONFIG],
]

const LINK_SAFETY = { enabled: false } as const
const REMARK_REHYPE_OPTIONS = { handlers: chatSyntaxHandlers }
const STREAMING_ANIMATE_OPTIONS = {
  animation: "fadeIn",
  duration: 150,
  easing: "ease-out",
  sep: "word",
} as const

const REHYPE_PLUGINS_EXPLICIT: PluggableList = [
  redactedSentinelContentPlugin,
  localFileLinkPlugin,
  [rehypeSanitize, SANITIZE_SCHEMA],
  [harden, HARDEN_CONFIG],
]

// Message body renderer. Standard markdown (bold/italic/strike/code/codeblock/quote)
// plus GFM constructs (tables, task lists, autolinks, strikethrough) render via
// `remarkGfm` in the remarkPlugins array below — it MUST be listed explicitly
// because passing a custom `remarkPlugins` replaces Streamdown's default array
// (which bundles remark-gfm), so without it GFM silently stops parsing. This
// matches agent-chat, which gets GFM from Streamdown's untouched defaults. The
// table tags GFM emits are already permitted by rehype-sanitize's defaultSchema
// (`table/thead/tbody/tr/td/th`); table controls are wired via `controls.table`
// below. The shared
// mermaid/math/cjk plugins give parity with the agent bubble (diagrams, KaTeX
// math, CJK spacing) and operate on different constructs than the chat-only
// syntax (spoilers, @mentions, @everyone, #channels) that `chatSyntaxPlugin`
// parses directly into mdast nodes and maps to pill components — no custom
// markdown parser, no HTML-string splicing.
//
// Community invite URLs (`/c/invite/<token>`) render inline: the
// URL stays as a plain auto-linked <a> in the message body, and a rich join
// card renders BELOW it. Both surfaces coexist so users can still copy/share
// the raw link even when the card is present.
export function MessageBodyView({
  messageId,
  authorId,
  text,
  piiSpans,
  attachments,
  plugins,
  pendingPlugins = false,
  streaming = false,
  onOpenProfile,
  perspective = "neutral",
}: {
  messageId?: string
  authorId?: string
  text: string
  piiSpans?: readonly PiiRedactionSpan[]
  attachments?: readonly Attachment[]
  plugins: ComponentProps<typeof Streamdown>["plugins"]
  pendingPlugins?: boolean
  streaming?: boolean
  onOpenProfile?: OpenProfile
  perspective?: MessagePerspective
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const disabledScrollFadeRef = useRef<HTMLDivElement>(null)
  const { encoded: markdownText, active: hasExplicitPii } = useMemo(
    () => (streaming ? { encoded: text, active: false } : encodePiiSpanSentinels(text, piiSpans)),
    [streaming, text, piiSpans],
  )
  const inviteTokens = useMemo(
    () => (streaming ? EMPTY_INVITE_TOKENS : extractInviteTokens(text)),
    [streaming, text],
  )
  const selected = useMemo(
    () => (streaming ? EMPTY_HTML_PREVIEWS : selectHtmlPreviews(text, attachments)),
    [streaming, text, attachments],
  )
  const remarkPlugins = useMemo<PluggableList>(() => selected.size
    ? [...CHAT_REMARK_PLUGINS, [htmlPreviewPlugin, { text, attachments }]]
    : CHAT_REMARK_PLUGINS, [text, attachments, selected])
  const components = useMemo(() => ({
    ...buildMdComponents(onOpenProfile),
    htmlpreview: HtmlPreviewMarkdown,
    blockquote: MarkdownBlockquote,
    table: MarkdownTableBlock,
    code: MarkdownCodeOrMermaidBlock,
  }), [onOpenProfile])
  const pluginKeys = plugins ? Object.keys(plugins).sort().join(",") : ""
  useMessageBlockScrollFade(
    streaming ? disabledScrollFadeRef : bodyRef,
    streaming ? "" : `${pluginKeys}\0${text}`,
  )
  return (
    <div
      ref={bodyRef}
      data-community-message-body
      data-message-body-streaming={streaming ? "true" : undefined}
      data-share-pending={pendingPlugins ? "true" : undefined}
      className="markdown markdown-chat flex flex-col gap-2 wrap-anywhere select-text text-[15px] leading-snug text-foreground"
    >
      <MessageMarkdownPluginsProvider plugins={plugins} messageId={messageId} streaming={streaming}>
        <RedactedAuthorProvider
          authorId={authorId}
          piiSpans={hasExplicitPii ? piiSpans : undefined}
          originalText={hasExplicitPii ? text : undefined}
        >
          <HtmlPreviewAttachments.Provider value={selected}>
            <Streamdown
              className="message-markdown-blocks flex flex-col gap-2 space-y-0"
              mode={streaming ? "streaming" : "static"}
              parseIncompleteMarkdown={streaming}
              isAnimating={Boolean(streaming)}
              animated={streaming ? STREAMING_ANIMATE_OPTIONS : false}
              plugins={plugins}
              remarkPlugins={remarkPlugins}
              remarkRehypeOptions={REMARK_REHYPE_OPTIONS}
              rehypePlugins={hasExplicitPii ? REHYPE_PLUGINS_EXPLICIT : REHYPE_PLUGINS}
              // Deliberately skips the AI-content confirm-before-navigating modal
              // — that feature exists for LLM-generated content where a model
              // could be prompt-injected into emitting a malicious-looking link;
              // community chat links are typed by the human sender, so a plain
              // hyperlink click is the expected behavior. Protocol/XSS filtering
              // is unconditional via `rehype-harden` above, unaffected by this
              // flag either way.
              linkSafety={LINK_SAFETY}
              controls={false}
              literalTagContent={MD_LITERAL_TAGS}
              components={components}
            >
              {markdownText}
            </Streamdown>
          </HtmlPreviewAttachments.Provider>
        </RedactedAuthorProvider>
      </MessageMarkdownPluginsProvider>
      {inviteTokens.length > 0 && (
        <div className="flex flex-col gap-2">
          {inviteTokens.map((token) => (
            <CommunityInviteCard
              key={token}
              token={token}
              perspective={perspective}
            />
          ))}
        </div>
      )}
    </div>
  )
}

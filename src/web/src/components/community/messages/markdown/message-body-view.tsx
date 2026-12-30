import { community_messages_markdown_web_preview } from "#paraglide/messages/community_messages_markdown_web_preview"
import "./streamdown-message.css"
import { createContext, useContext, useMemo, useRef, type ComponentProps } from "react"
import { Code2Icon } from "@/components/icons/lucide"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import {
  LazyCommunityInviteCard as CommunityInviteCard,
  LazyGenUiAttachmentPreview as GenUiAttachmentPreview,
  LazyHtmlAttachmentPreview as HtmlAttachmentPreview,
} from "./message-body-extras-lazy"
import { useMessageBlockScrollFade } from "@/hooks/community/use-message-block-scroll-fade"
import type { Attachment, FileAttachment } from "@/lib/community/models/message"
import { htmlPreviewPlugin, selectHtmlPreviews } from "@/lib/community/media/html-preview-markdown"
import { genUiPreviewPlugin, selectGenUiPreviews } from "@/lib/community/media/genui-preview-markdown"
import type { DecisionCardSubmitHandler } from "../decision-card"
import { Streamdown } from "streamdown/core"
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
import { localFileLinkPlugin } from "./local-file-link"
import { CachedStaticMarkdownBlock } from "./static-markdown-cache"
import type { MessagePerspective } from "@/components/community/messages/message-presentation-types"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { cn } from "@/lib/utils"

type GenUiPreviewContextValue = {
  attachments: ReadonlyMap<string, FileAttachment>
  messageId?: string
  viewerUserId?: string
  onSubmitReply?: DecisionCardSubmitHandler
}

const HtmlPreviewAttachments = createContext<ReadonlyMap<string, FileAttachment>>(new Map())
const EMPTY_INVITE_TOKENS: readonly string[] = []
const EMPTY_HTML_PREVIEWS: ReadonlyMap<string, FileAttachment> = new Map()
const GenUiPreviewContext = createContext<GenUiPreviewContextValue>({ attachments: EMPTY_HTML_PREVIEWS })

function GenUiPreviewMarkdown(props: Record<string, unknown>) {
  const ctx = useContext(GenUiPreviewContext)
  const id = props["data-attachment-id"]
  const attachment = typeof id === "string" ? ctx.attachments.get(id) : undefined
  if (!attachment || typeof id !== "string") return null
  return (
    <GenUiAttachmentPreview
      attachment={{ ...attachment, id }}
      messageId={ctx.messageId}
      viewerUserId={ctx.viewerUserId}
      onSubmitReply={ctx.onSubmitReply}
    />
  )
}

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
          <div className="text-xs text-muted-foreground">
            {community_messages_markdown_web_preview()}
          </div>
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
const SINGLE_STATIC_BLOCK = (markdown: string) => (markdown ? [markdown] : [])

export function MessageBodyView({
  messageId,
  viewerUserId,
  text,
  attachments,
  plugins,
  pendingPlugins = false,
  streaming = false,
  onOpenProfile,
  onSubmitReply,
  perspective = "neutral",
  className,
}: {
  messageId?: string
  authorId?: string
  viewerUserId?: string
  text: string
  attachments?: readonly Attachment[]
  plugins: ComponentProps<typeof Streamdown>["plugins"]
  pendingPlugins?: boolean
  streaming?: boolean
  onOpenProfile?: OpenProfile
  onSubmitReply?: DecisionCardSubmitHandler
  perspective?: MessagePerspective
  className?: string
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const disabledScrollFadeRef = useRef<HTMLDivElement>(null)
  const inviteTokens = useMemo(
    () => (streaming ? EMPTY_INVITE_TOKENS : extractInviteTokens(text)),
    [streaming, text],
  )
  const selected = useMemo(
    () => (streaming ? EMPTY_HTML_PREVIEWS : selectHtmlPreviews(text, attachments)),
    [streaming, text, attachments],
  )
  const genUiSelected = useMemo(
    () => (streaming ? EMPTY_HTML_PREVIEWS : selectGenUiPreviews(text, attachments)),
    [streaming, text, attachments],
  )
  const genUiContext = useMemo<GenUiPreviewContextValue>(
    () => ({ attachments: genUiSelected, messageId, viewerUserId, onSubmitReply }),
    [genUiSelected, messageId, viewerUserId, onSubmitReply],
  )
  const remarkPlugins = useMemo<PluggableList>(() => {
    if (!selected.size && !genUiSelected.size) return CHAT_REMARK_PLUGINS
    const list: PluggableList = [...CHAT_REMARK_PLUGINS]
    if (selected.size) list.push([htmlPreviewPlugin, { text, attachments }])
    if (genUiSelected.size) list.push([genUiPreviewPlugin, { text, attachments }])
    return list
  }, [text, attachments, selected, genUiSelected])
  const components = useMemo(() => ({
    ...buildMdComponents(onOpenProfile),
    htmlpreview: HtmlPreviewMarkdown,
    genuipreview: GenUiPreviewMarkdown,
    blockquote: MarkdownBlockquote,
    table: MarkdownTableBlock,
    code: MarkdownCodeOrMermaidBlock,
  }), [onOpenProfile])
  const pluginKeys = plugins ? Object.keys(plugins).sort().join(",") : ""
  const useStaticHastCache = !streaming && !pendingPlugins && selected.size === 0 && genUiSelected.size === 0 && !plugins?.math && !plugins?.mermaid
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
      className={cn(
        "markdown markdown-chat flex flex-col gap-2 wrap-anywhere select-text text-base text-foreground",
        className,
      )}
    >
      <MessageMarkdownPluginsProvider plugins={plugins} messageId={messageId} streaming={streaming}>
        <HtmlPreviewAttachments.Provider value={selected}>
          <GenUiPreviewContext.Provider value={genUiContext}>
            <Streamdown
              className="message-markdown-blocks space-y-0"
              mode={streaming || useStaticHastCache ? "streaming" : "static"}
              parseIncompleteMarkdown={streaming}
              isAnimating={Boolean(streaming)}
              animated={streaming ? STREAMING_ANIMATE_OPTIONS : false}
              BlockComponent={useStaticHastCache ? CachedStaticMarkdownBlock : undefined}
              parseMarkdownIntoBlocksFn={streaming ? undefined : SINGLE_STATIC_BLOCK}
              plugins={plugins}
              remarkPlugins={remarkPlugins}
              remarkRehypeOptions={REMARK_REHYPE_OPTIONS}
              rehypePlugins={REHYPE_PLUGINS}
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
              {text}
            </Streamdown>
          </GenUiPreviewContext.Provider>
        </HtmlPreviewAttachments.Provider>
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

"use client"

import { memo, useRef } from "react"
import { Film } from "lucide-react"
import { Code2Icon, FileText, Globe, Shield, Volume2 } from "@/components/icons/lucide"
import { Avatar } from "../community-avatar"
import {
  ShareImagePreparationContext,
  ShareImageRenderContext,
  ShareImageResolvedAssetsContext,
  lookupResolvedShareAsset,
} from "@/components/remote-image/share-image-context"
import { MessageBody } from "./markdown/message-body"
import { MessageBlockActionsContext } from "./markdown/message-block-action-bar"
import { MessageAuthorLine } from "./message-author-line"
import { attachmentAspectRatio } from "./media/attachment-layout"
import { IMAGE_STACK_MAX_VISIBLE_CARDS } from "./media/message-image-stack-layout"
import { ShareStickerFrame } from "./share-sticker-frame"
import { selectHtmlPreviews } from "@/lib/community/media/html-preview-markdown"
import { tid } from "@/lib/community/testids"
import { formatMessageTime } from "@/lib/community/format-time"
import type { FileAttachment, RenderMsg } from "@/lib/community/models/message"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import type { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { AnimatedAlookLogo } from "@/components/brand/animated-alook-logo"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { compactRuntimeLabel, formatWorkTurnMetadata } from "@/lib/community/bots/runtime-label"
import { formatWorkTurnFallbackText } from "@/lib/community/messages/format-selected-messages"
import { formatWorkTurnCopyText } from "@/lib/community/work/work-turn-presentation"

function shareFileKindMeta(attachment: FileAttachment): {
  label: string
  icon: "video" | "audio" | "html" | "file"
} {
  const mime = attachment.contentType?.toLowerCase() ?? ""
  if (mime.startsWith("video/")) return { label: "Video", icon: "video" }
  if (mime.startsWith("audio/")) return { label: "Audio", icon: "audio" }
  if (mime === "text/html" || /\.html?$/i.test(attachment.name)) return { label: "HTML preview", icon: "html" }
  return { label: "File", icon: "file" }
}

function ShareFileIcon({ kind }: { kind: "video" | "audio" | "html" | "file" }) {
  if (kind === "video") return <Film className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  if (kind === "audio") return <Volume2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  if (kind === "html") return <Code2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  return <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
}

export type ShareProfilesMap = ReturnType<typeof useCanonicalProfilesByUserId>

export const SHARE_CARD_WIDTH = 560

export type ShareCardProps = {
  messages: readonly RenderMsg[]
  profilesByUserId: ShareProfilesMap
  mode: "prepare" | "ready"
  resolvedAssets?: ReadonlyMap<string, string | null> | null
  cardRef?: (node: HTMLDivElement | null) => void
}

export const ShareCard = memo(function ShareCard({
  messages,
  profilesByUserId,
  mode,
  resolvedAssets = null,
  cardRef,
}: ShareCardProps) {
  const internalRef = useRef<HTMLDivElement | null>(null)
  const setRefs = (node: HTMLDivElement | null) => {
    internalRef.current = node
    cardRef?.(node)
  }

  return (
    <div
      ref={setRefs}
      data-share-card={mode === "ready" ? "" : undefined}
      data-share-card-source={mode === "prepare" ? "" : undefined}
      data-share-card-width={SHARE_CARD_WIDTH}
      data-share-session-state={mode === "ready" ? "ready" : undefined}
      data-share-sticker=""
      style={{ width: `${SHARE_CARD_WIDTH}px`, minWidth: `${SHARE_CARD_WIDTH}px`, maxWidth: `${SHARE_CARD_WIDTH}px` }}
      className="relative isolate shrink-0 overflow-hidden rounded-2xl bg-transparent p-3"
    >
      {mode === "ready" && <ShareStickerFrame targetRef={internalRef} />}
      <div className="relative z-10 flex min-w-0 flex-col p-6">
        <MessageBlockActionsContext value={false}>
          <ShareImageRenderContext value={true}>
          <ShareImagePreparationContext value={mode === "prepare"}>
            <ShareImageResolvedAssetsContext value={mode === "ready" ? resolvedAssets : null}>
              {messages.map((msg, messageIndex) => {
                const isGrouped = messageIndex > 0 && msg.grouped
                const author = msg.authorId
                  ? readCommunityProfile(profilesByUserId.get(msg.authorId), msg.authorId)
                  : null
                const replyAuthor = msg.replyTo?.authorId
                  ? readCommunityProfile(
                      profilesByUserId.get(msg.replyTo.authorId),
                      msg.replyTo.authorId,
                    )
                  : null
                const visibleContent = msg.workTurn
                  ? (formatWorkTurnCopyText(msg.workTurn.blocks, msg.content) || formatWorkTurnFallbackText(msg.workTurn))
                  : (msg.content ?? "")
                const workTurnMeta = msg.workTurn
                  ? formatWorkTurnMetadata(msg.workTurn.model, msg.workTurn.effort)
                  : null
                const inlineHtmlPreviews = visibleContent && msg.attachments?.length
                  ? selectHtmlPreviews(visibleContent, msg.attachments)
                  : new Map<string, FileAttachment>()
                const imageAttachments = (msg.attachments ?? []).flatMap((attachment, index) => (
                  attachment.kind === "image" ? [{ attachment, index }] : []
                ))
                const fileAttachments = (msg.attachments ?? []).filter((attachment): attachment is FileAttachment => (
                  attachment.kind === "file" && !(attachment.id && inlineHtmlPreviews.has(attachment.id))
                ))
                const useImageGrid = imageAttachments.length >= 2
                const visibleImages = useImageGrid
                  ? imageAttachments.slice(0, IMAGE_STACK_MAX_VISIBLE_CARDS)
                  : imageAttachments
                const overflowImageCount = useImageGrid
                  ? Math.max(0, imageAttachments.length - IMAGE_STACK_MAX_VISIBLE_CARDS)
                  : 0
                const imageGridLayout = imageAttachments.length === 1
                  ? "single"
                  : imageAttachments.length === 2
                    ? "grid-2"
                    : imageAttachments.length === 3
                      ? "grid-3"
                      : "grid-4"
                const replyAuthorName = replyAuthor?.name ?? msg.replyTo?.authorName ?? ""
                return (
                  <div key={msg.id} className={isGrouped ? "mt-0.5" : "mt-3 first:mt-0"}>
                    {msg.replyTo && (
                      <div
                        data-testid={`message-share-reply-${msg.id}`}
                        className="mb-1 ml-13 flex min-w-0 max-w-[calc(100%-3.25rem)] items-center gap-2 text-xs text-muted-foreground"
                      >
                        <div className="h-2 w-4 shrink-0 rounded-tl-md border-t-2 border-l-2 border-border" />
                        {msg.replyTo.deleted ? (
                          <span className="italic">Original message was deleted</span>
                        ) : msg.replyTo.loading || (!replyAuthorName && !msg.replyTo.text) ? (
                          <span className="italic">Replying to an earlier message</span>
                        ) : (
                          <>
                            <span className="shrink-0 font-medium text-foreground/80">
                              @{replyAuthorName}
                            </span>
                            <span className="min-w-0 truncate">{msg.replyTo.text}</span>
                          </>
                        )}
                      </div>
                    )}
                    <div className="flex min-w-0 gap-3">
                      {isGrouped
                        ? <div className="w-10 shrink-0" aria-hidden />
                        : msg.workTurn
                          ? (
                            <div
                              data-slot="work-turn-avatar"
                              className="grid size-10 shrink-0 place-items-center self-start rounded-xl bg-secondary text-foreground"
                            >
                              <ProviderLogo provider={msg.workTurn.runtime} className="size-5" />
                            </div>
                          )
                          : (
                            <div data-share-identity-id={msg.authorId} className="size-10 shrink-0">
                              <Avatar
                                label={author?.name ?? msg.authorName ?? "Deleted user"}
                                src={author?.avatar}
                                seed={msg.authorId}
                                size={40}
                              />
                            </div>
                          )}
                      <div data-share-content-column="" className="min-w-0 flex-1">
                        {!isGrouped && (
                          <MessageAuthorLine
                            className="mb-0.5"
                            authorName={msg.workTurn ? compactRuntimeLabel(msg.workTurn.runtime) : (author?.name ?? msg.authorName ?? "")}
                            color={msg.color ?? "var(--foreground)"}
                            metadata={workTurnMeta?.label}
                            metadataTitle={workTurnMeta?.title}
                            timestamp={formatMessageTime(msg.createdAt)}
                            timestampProps={{ dateTime: msg.createdAt, "data-share-timestamp": true }}
                          />
                        )}
                        {visibleContent && (
                          <div
                            data-share-body-id={msg.id}
                            className="min-w-0 wrap-anywhere [&_code]:wrap-anywhere [&_mark[data-hl]]:rounded-xs [&_mark[data-hl]]:bg-warning/40 [&_mark[data-hl]]:px-0.5 [&_mark[data-hl]]:text-inherit [&_mark[data-hl]]:[box-decoration-break:clone] [&_mark[data-hl]]:[-webkit-box-decoration-break:clone] [&_pre]:overflow-x-hidden [&_pre]:whitespace-pre-wrap [&_pre]:wrap-break-word"
                          >
                            <MessageBody
                              text={visibleContent}
                              piiSpans={visibleContent === (msg.content ?? "") ? msg.piiSpans : undefined}
                              attachments={msg.attachments}
                              perspective="neutral"
                            />
                          </div>
                        )}
                        {visibleImages.length > 0 && (
                          <div
                            data-testid={`message-share-images-${msg.id}`}
                            data-share-image-layout={imageGridLayout}
                            className={useImageGrid ? "mt-2 grid grid-cols-2 gap-1.5" : "mt-2 flex flex-col gap-2"}
                          >
                            {visibleImages.map(({ attachment, index }, tileIndex) => {
                              const sourceUrl = useImageGrid
                                ? (attachment.thumbnailUrl ?? attachment.url)
                                : attachment.url
                              const resolved = mode === "ready"
                                ? lookupResolvedShareAsset(resolvedAssets, sourceUrl, "content")
                                : { found: false as const }
                              const thumbnailAttr = !useImageGrid
                                && attachment.thumbnailUrl
                                && attachment.thumbnailUrl !== attachment.url
                                ? { "data-share-image-thumbnail-src": attachment.thumbnailUrl }
                                : {}
                              const imageProps = resolved.found && resolved.value
                                ? { src: resolved.value, "data-share-byte-backed": "true" as const }
                                : { "data-share-image-src": sourceUrl, ...thumbnailAttr }
                              if (useImageGrid) {
                                const isLeadWide = imageAttachments.length === 3 && tileIndex === 0
                                const showOverflow = overflowImageCount > 0 && tileIndex === IMAGE_STACK_MAX_VISIBLE_CARDS - 1
                                return (
                                  <div
                                    key={`${attachment.name}-${index}`}
                                    className={
                                      isLeadWide
                                        ? "relative col-span-2 aspect-video overflow-hidden rounded-lg border border-border bg-muted/30"
                                        : "relative aspect-4/3 overflow-hidden rounded-lg border border-border bg-muted/30"
                                    }
                                  >
                                    <img
                                      data-testid={tid.messageShareImage(msg.id, index)}
                                      {...imageProps}
                                      alt={attachment.name}
                                      width={attachment.width}
                                      height={attachment.height}
                                      loading="eager"
                                      className="block size-full object-cover"
                                    />
                                    {showOverflow && (
                                      <span
                                        data-share-image-overflow={overflowImageCount}
                                        className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/55 text-base font-semibold tracking-tight text-white tabular-nums"
                                      >
                                        +{overflowImageCount}
                                      </span>
                                    )}
                                  </div>
                                )
                              }
                              return (
                                <div
                                  key={`${attachment.name}-${index}`}
                                  className="w-fit max-w-full overflow-hidden rounded-lg border border-border"
                                >
                                  <img
                                    data-testid={tid.messageShareImage(msg.id, index)}
                                    {...imageProps}
                                    alt={attachment.name}
                                    width={attachment.width}
                                    height={attachment.height}
                                    loading="eager"
                                    className="block h-auto max-h-75 w-auto max-w-full rounded-lg object-contain"
                                    style={{ aspectRatio: attachmentAspectRatio(attachment.width, attachment.height) }}
                                  />
                                </div>
                              )
                            })}
                          </div>
                        )}
                        {fileAttachments.length > 0 && (
                          <div
                            data-testid={`message-share-files-${msg.id}`}
                            className="mt-2 flex flex-col gap-1.5"
                          >
                            {fileAttachments.map((attachment, index) => {
                              const meta = shareFileKindMeta(attachment)
                              return (
                                <div
                                  key={`${attachment.name}-${index}`}
                                  className="flex items-center gap-2.5 rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs text-foreground"
                                >
                                  <ShareFileIcon kind={meta.icon} />
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate font-medium">{attachment.name}</div>
                                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                      <span>{attachment.size ? `${meta.label} · ${attachment.size}` : meta.label}</span>
                                      {attachment.piiFiltered && (
                                        <span
                                          data-attachment-pii-filtered="true"
                                          className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm bg-muted px-1.5 py-0.5 font-sans text-xs font-medium leading-none text-muted-foreground"
                                        >
                                          <Shield aria-hidden="true" className="size-2.5 shrink-0 opacity-80" />
                                          <span>Filtered</span>
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        )}
                        {msg.pages && msg.pages.length > 0 && (
                          <div
                            data-testid={`message-share-pages-${msg.id}`}
                            className="mt-2 flex flex-col gap-1.5"
                          >
                            {msg.pages.map((page) => (
                              <div
                                key={`${msg.id}:${page.id}`}
                                className="flex items-center gap-2.5 rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs text-foreground"
                              >
                                <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-medium">{page.title}</div>
                                  <div className="text-xs text-muted-foreground">Alook Page</div>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                        {msg.embeds && msg.embeds.length > 0 && (
                          <div
                            data-testid={`message-share-embeds-${msg.id}`}
                            className="mt-2 flex flex-col gap-1.5"
                          >
                            {msg.embeds.map((embed, embedIndex) => (
                              <div
                                key={`${msg.id}:embed:${embedIndex}`}
                                className="flex items-start gap-2 rounded-lg border border-border bg-secondary/40 px-3 py-2 text-xs text-foreground"
                              >
                                {embed.color && (
                                  <span
                                    className="mt-1 size-2 shrink-0 rounded-full"
                                    style={{ backgroundColor: embed.color }}
                                  />
                                )}
                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                  {embed.provider && (
                                    <div className="text-xs text-muted-foreground">{embed.provider}</div>
                                  )}
                                  {embed.title && (
                                    <div className="font-medium text-foreground">{embed.title}</div>
                                  )}
                                  {embed.desc && (
                                    <div className="line-clamp-3 text-muted-foreground">{embed.desc}</div>
                                  )}
                                  {embed.fields && embed.fields.length > 0 && (
                                    <div className="mt-1 flex flex-wrap gap-2">
                                      {embed.fields.map((field, fieldIndex) => (
                                        <div key={fieldIndex} className={field.inline ? "min-w-[30%] flex-1" : "w-full"}>
                                          <div className="text-xs font-semibold">{field.name}</div>
                                          <div className="text-xs text-muted-foreground">{field.value}</div>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                        {msg.reactions && msg.reactions.length > 0 && (
                          <div
                            data-testid={`message-share-reactions-${msg.id}`}
                            className="mt-2 flex flex-wrap gap-1"
                          >
                            {msg.reactions.map((reaction) => (
                              <span
                                key={reaction.emoji}
                                className={[
                                  "flex h-6 items-center gap-1 rounded-md px-2 text-sm",
                                  reaction.me ? "border border-primary/50 bg-accent" : "bg-secondary",
                                ].join(" ")}
                              >
                                <span>{reaction.emoji}</span>
                                <span className="text-xs text-muted-foreground">{reaction.count}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </ShareImageResolvedAssetsContext>
          </ShareImagePreparationContext>
        </ShareImageRenderContext>
        </MessageBlockActionsContext>

        <div className="mt-4 flex shrink-0 items-center gap-1.5 border-t border-border/50 pt-3">
          <AnimatedAlookLogo className="size-4 shrink-0" />
          <span
            data-share-brand
            data-share-brand-font="caveat"
            className="text-sm font-bold tracking-tight text-muted-foreground"
            style={{ fontFamily: "var(--font-brand)" }}
          >
            Alook
          </span>
        </div>
      </div>
    </div>
  )
})

"use client"

import { memo, useRef } from "react"
import { Avatar } from "../avatar"
import {
  ShareImagePreparationContext,
  ShareImageResolvedAssetsContext,
  lookupResolvedShareAsset,
} from "@/components/remote-image/share-image-context"
import { MessageBody } from "./message-body"
import { MessageAuthorLine } from "./message-author-line"
import { attachmentAspectRatio } from "./attachment-layout"
import { ShareStickerFrame } from "./share-sticker-frame"
import { tid } from "@/lib/community/testids"
import { formatMessageTime } from "@/lib/community/format-time"
import type { RenderMsg } from "@/lib/community/models/message"
import { readCommunityProfile } from "@/lib/community/profile-read"
import type { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { AnimatedAlookLogo } from "@/components/community/shell/animated-alook-logo"

export type ShareProfilesMap = ReturnType<typeof useCanonicalProfilesByUserId>

export type ShareCardWidthPreset = "narrow" | "standard" | "wide"

export type ShareCardWidthPresetOption = Readonly<{
  id: ShareCardWidthPreset
  label: string
  width: number
}>

export const DEFAULT_SHARE_CARD_WIDTH_PRESET: ShareCardWidthPreset = "standard"

export const SHARE_CARD_WIDTH_PRESETS: readonly ShareCardWidthPresetOption[] = [
  { id: "narrow", label: "Narrow", width: 420 },
  { id: "standard", label: "Standard", width: 560 },
  { id: "wide", label: "Wide", width: 680 },
] as const

export const MAX_SHARE_CARD_WIDTH = 680

export function shareCardWidthPx(preset: ShareCardWidthPreset): number {
  return SHARE_CARD_WIDTH_PRESETS.find((option) => option.id === preset)?.width ?? 560
}

export type ShareCardProps = {
  messages: readonly RenderMsg[]
  profilesByUserId: ShareProfilesMap
  mode: "prepare" | "ready"
  width?: number
  resolvedAssets?: ReadonlyMap<string, string | null> | null
  cardRef?: (node: HTMLDivElement | null) => void
}

export const ShareCard = memo(function ShareCard({
  messages,
  profilesByUserId,
  mode,
  width = shareCardWidthPx(DEFAULT_SHARE_CARD_WIDTH_PRESET),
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
      data-share-card-width={width}
      data-share-session-state={mode === "ready" ? "ready" : undefined}
      data-share-sticker=""
      style={{ width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px` }}
      className="relative isolate shrink-0 overflow-hidden rounded-2xl bg-transparent p-3"
    >
      {mode === "ready" && <ShareStickerFrame targetRef={internalRef} />}
      <div className="relative z-10 flex min-w-0 flex-col p-6">
        <ShareImagePreparationContext value={mode === "prepare"}>
          <ShareImageResolvedAssetsContext value={mode === "ready" ? resolvedAssets : null}>
            {messages.map((msg) => {
              const author = msg.authorId
                ? readCommunityProfile(profilesByUserId.get(msg.authorId), msg.authorId)
                : null
              const replyAuthor = msg.replyTo?.authorId
                ? readCommunityProfile(
                    profilesByUserId.get(msg.replyTo.authorId),
                    msg.replyTo.authorId,
                  )
                : null
              const visibleContent = msg.content ?? ""
              return (
                <div key={msg.id} className={msg.grouped ? "mt-0.5" : "mt-3 first:mt-0"}>
                  {msg.replyTo && (
                    <div
                      data-testid={`message-share-reply-${msg.id}`}
                      className="mb-1 ml-13 flex min-w-0 max-w-[calc(100%-3.25rem)] items-center gap-2 text-xs text-muted-foreground"
                    >
                      <div className="h-2 w-4 shrink-0 rounded-tl-md border-t-2 border-l-2 border-border" />
                      {msg.replyTo.deleted ? (
                        <span className="italic">Original message was deleted</span>
                      ) : (
                        <>
                          <span className="shrink-0 font-medium text-foreground/80">
                            @{replyAuthor?.name ?? msg.replyTo.authorName}
                          </span>
                          <span className="min-w-0 truncate">{msg.replyTo.text}</span>
                        </>
                      )}
                    </div>
                  )}
                  <div className="flex min-w-0 gap-3">
                    {msg.grouped
                      ? <div className="w-10 shrink-0" aria-hidden />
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
                    <div className="min-w-0 flex-1">
                      {!msg.grouped && (
                        <MessageAuthorLine
                          className="mb-0.5"
                          authorName={author?.name ?? msg.authorName ?? ""}
                          color={msg.color ?? "var(--foreground)"}
                          timestamp={formatMessageTime(msg.createdAt)}
                          timestampProps={{ dateTime: msg.createdAt, "data-share-timestamp": true }}
                        />
                      )}
                      {visibleContent && (
                        <div
                          data-share-body-id={msg.id}
                          className="max-h-164 min-w-0 overflow-hidden wrap-anywhere [&_code]:wrap-anywhere [&_mark[data-hl]]:rounded-xs [&_mark[data-hl]]:bg-warning/40 [&_mark[data-hl]]:px-0.5 [&_mark[data-hl]]:text-inherit [&_mark[data-hl]]:[box-decoration-break:clone] [&_mark[data-hl]]:[-webkit-box-decoration-break:clone] [&_pre]:overflow-x-hidden [&_pre]:whitespace-pre-wrap [&_pre]:wrap-break-word"
                        >
                          <MessageBody
                            text={visibleContent}
                            perspective="neutral"
                          />
                        </div>
                      )}
                      {msg.attachments?.some((attachment) => attachment.kind === "image") && (
                        <div
                          data-testid={`message-share-images-${msg.id}`}
                          className="mt-2 flex flex-col gap-2"
                        >
                          {msg.attachments.map((attachment, index) => {
                            if (attachment.kind !== "image") return null
                            const resolved = mode === "ready"
                              ? lookupResolvedShareAsset(resolvedAssets, attachment.url, "content")
                              : { found: false as const }
                            const imageProps = resolved.found && resolved.value
                              ? { src: resolved.value, "data-share-byte-backed": "true" as const }
                              : { "data-share-image-src": attachment.url }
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

"use client"

import { community_messages_embed_image_alt } from "#paraglide/messages/community_messages_embed_image_alt"
import { community_messages_embed_thumbnail_alt } from "#paraglide/messages/community_messages_embed_thumbnail_alt"
import { community_messages_media_embed_image_error } from "#paraglide/messages/community_messages_media_embed_image_error"
import { community_messages_media_thumbnail_error } from "#paraglide/messages/community_messages_media_thumbnail_error"
import { withImageGallery } from "./media/image-preview-gallery"
import { MessageExternalLink } from "./markdown/message-external-link"
import { AttachmentCard } from "./media/attachment-card"
import { MessageOpenArtifactCard } from "./media/open-artifact-card"
import { MessageImageAttachment } from "./media/message-image-attachment"
import { MessageImageStack } from "./media/message-image-stack"
import { groupVisibleAttachments, stableMessageAttachmentKey } from "./media/message-image-stack-layout"
import { RemoteContentImage, RemoteIdentityImage } from "@/components/remote-image/remote-image"
import { avatarInitial } from "@/lib/community/media/avatar"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { Attachment, FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"

export function MessageEmbedList({
  message,
  visibleAttachments,
  pageSourceMessageId,
  selectMode,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  onImageLoad,
}: {
  message: RenderMsg
  visibleAttachments: Array<{ attachment: Attachment; index: number }>
  pageSourceMessageId?: string
  selectMode?: boolean
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  onImageLoad?: () => void
}) {
  const attachmentGroups = groupVisibleAttachments(visibleAttachments)
  const attachmentKeyPrefix = stableMessageAttachmentKey(message)

  return (
    <>
      {attachmentGroups.length > 0 && (
        <div className="flex flex-col gap-2">
          {attachmentGroups.map((group) => {
            if (group.kind === "image-stack") {
              const firstIndex = group.items[0]?.index ?? 0
              return (
                <MessageImageStack
                  key={`${attachmentKeyPrefix}:stack:${firstIndex}`}
                  message={message}
                  items={group.items}
                  selectMode={selectMode}
                  onPreviewImage={onPreviewImage}
                  onImageLoad={onImageLoad}
                />
              )
            }
            const { attachment: a, index: i } = group.item
            if (a.kind === "image") {
              return (
                <MessageImageAttachment
                  key={`${attachmentKeyPrefix}:${i}`}
                  sourceKey={`${message.id}:${i}`}
                  testId={tid.messageImage(message.id, i)}
                  attachment={a}
                  contextMenuDisabled={selectMode}
                  onOpen={a.displayMode === "sticker" || !onPreviewImage ? undefined : ((originRect) => onPreviewImage({
                    ...withImageGallery({
                      key: `${message.id}:${i}`,
                      ...(a.id ? { attachmentId: a.id } : {}),
                      originalUrl: a.url,
                      thumbnailUrl: a.thumbnailUrl,
                      name: a.name,
                      width: a.width,
                      height: a.height,
                    }, [message]),
                    ...(originRect ? { originRect } : {}),
                  }))}
                  onReady={onImageLoad}
                />
              )
            }
            return <AttachmentCard key={i} attachment={a} onPreview={onPreviewAttachment} contextMenuDisabled={selectMode} />
          })}
        </div>
      )}

      {message.pages && message.pages.length > 0 && (
        <div className="flex flex-col gap-2">
          {message.pages.map((page) => (
            <MessageOpenArtifactCard
              key={`${message.id}:${page.id}`}
              page={page}
              sourceMessageId={pageSourceMessageId ?? message.id}
              onOpenPage={onOpenPage}
              disabled={selectMode}
            />
          ))}
        </div>
      )}

      {message.embeds && message.embeds.length > 0 && (
        <div className="flex flex-col gap-2">
          {message.embeds.map((embed, ei) => (
            <article
              key={`${message.id}:${ei}`}
              className="flex max-w-108 items-start gap-2 overflow-hidden rounded-lg border border-border bg-card p-2"
            >
              {embed.color && (
                <span
                  className="size-2 shrink-0 self-center rounded-full"
                  style={{ backgroundColor: embed.color }}
                />
              )}
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                {embed.author && (
                  <div className="flex items-center gap-2">
                    {embed.author.iconUrl ? (
                      <span className="relative block size-5 overflow-hidden rounded-full" aria-hidden>
                        <RemoteIdentityImage
                          src={embed.author.iconUrl}
                          alt=""
                          className="rounded-full"
                          placeholderClassName="rounded-full"
                        />
                      </span>
                    ) : (
                      <span className="grid size-5 place-items-center rounded-full bg-muted text-[9px] font-semibold text-muted-foreground">{avatarInitial(embed.author.name)}</span>
                    )}
                    {embed.author.url ? (
                      <MessageExternalLink href={embed.author.url} target="_blank" rel="noopener noreferrer" className="text-xs font-medium hover:underline">{embed.author.name}</MessageExternalLink>
                    ) : (
                      <span className="text-xs font-medium">{embed.author.name}</span>
                    )}
                  </div>
                )}
                {embed.provider && <div className="text-xs text-muted-foreground">{embed.provider}</div>}
                {embed.title && (embed.url ? (
                  <MessageExternalLink href={embed.url} target="_blank" rel="noopener noreferrer" className="block font-medium text-primary hover:underline">{embed.title}</MessageExternalLink>
                ) : (
                  <div className="font-medium">{embed.title}</div>
                ))}
                {embed.desc && <p className="text-sm text-muted-foreground">{embed.desc}</p>}

                {embed.fields && embed.fields.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {embed.fields.map((f, fi) => (
                      <div key={fi} className={cn("flex flex-col gap-2", f.inline ? "min-w-[30%] flex-1" : "w-full")}>
                        <div className="text-xs font-semibold">{f.name}</div>
                        <div className="text-xs text-muted-foreground">{f.value}</div>
                      </div>
                    ))}
                  </div>
                )}

                {embed.image && (
                  <RemoteContentImage
                    src={embed.image.url}
                    alt={community_messages_embed_image_alt()}
                    width={embed.image.width}
                    height={embed.image.height}
                    loading="lazy"
                    frameClassName="w-full max-w-100 rounded-sm"
                    frameStyle={{ aspectRatio: embed.image.width && embed.image.height ? `${embed.image.width}/${embed.image.height}` : "40/21" }}
                    imageClassName="rounded-sm object-cover"
                    errorLabel={community_messages_media_embed_image_error()}
                    onReady={onImageLoad ? () => onImageLoad() : undefined}
                  />
                )}

                {embed.footer && (
                  <div className="flex items-center gap-2 text-[0.6875rem] text-muted-foreground">
                    {embed.footer.iconUrl && (
                      <span className="relative block size-4 overflow-hidden rounded-full" aria-hidden>
                        <RemoteIdentityImage
                          src={embed.footer.iconUrl}
                          alt=""
                          className="rounded-full"
                          placeholderClassName="rounded-full"
                        />
                      </span>
                    )}
                    <span>{embed.footer.text}</span>
                  </div>
                )}
              </div>

              {embed.thumbnail && (
                <RemoteContentImage
                  src={embed.thumbnail.url}
                  alt={community_messages_embed_thumbnail_alt()}
                  loading="lazy"
                  frameClassName="size-16 shrink-0 rounded-md"
                  imageClassName="rounded-md object-cover"
                  errorLabel={community_messages_media_thumbnail_error()}
                />
              )}
            </article>
          ))}
        </div>
      )}
    </>
  )
}

"use client"

import { common_action_download_image } from "#paraglide/messages/common_action_download_image"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import {
  community_messages_share_external_image,
} from "#paraglide/messages/community_messages_share_external_image"
import { errors_image_unavailable } from "#paraglide/messages/errors_image_unavailable"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Download, ImageOff } from "@/components/icons/lucide";
import { FileDownloadButton } from "@/components/runtime/file-download-button"
import { cn } from "@/lib/utils"
import { useShareImageSource } from "./share-image-context"
import { useRemoteImageAttempt } from "./remote-image-attempt"

function dimension(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

type MarkdownImageProps = Record<string, unknown> & {
  src?: string
  alt?: string
  className?: string
  width?: number | string
  height?: number | string
}

function markdownFallbackLabel(src: string, alt: string): string {
  const trimmedAlt = alt.trim()
  if (trimmedAlt) return trimmedAlt
  try {
    const parsed = new URL(src, typeof window !== "undefined" ? window.location.href : "https://alook.ai")
    if (parsed.hostname) return parsed.hostname
  } catch {
    // ignore malformed URL
  }
  return community_messages_share_external_image()
}

function MarkdownImageAttempt({
  src,
  alt = "",
  className,
  width,
  height,
  node,
  ...rest
}: MarkdownImageProps) {
  const sourceProps = useShareImageSource(src ?? "", "content")
  const byteBacked = sourceProps["data-share-byte-backed"] === "true"
  const unavailableFallback = sourceProps["data-share-image-fallback"] === "unavailable"
  void node
  const [status, attempt, , imageRef, onLoad, onError, retry, transition] = useRemoteImageAttempt({
    source: byteBacked || unavailableFallback ? undefined : sourceProps.src,
  })
  const showPendingSkeleton = status === "pending" && !transition.immediate
  const showActiveImage = status === "ready" || (status === "pending" && transition.immediate)
  const imageWidth = dimension(width)
  const imageHeight = dimension(height)
  const aspectRatio = imageWidth && imageHeight ? `${imageWidth}/${imageHeight}` : "4/3"
  const frameWidth = imageWidth && imageHeight
    ? Math.min(imageWidth, 300 * imageWidth / imageHeight)
    : imageWidth ? Math.min(imageWidth, 300) : 300

  if (!src) return null

  if (unavailableFallback) {
    return (
      <span
        data-share-image-fallback="unavailable"
        className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-muted px-2.5 py-1 text-xs text-muted-foreground"
      >
        <ImageOff className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{markdownFallbackLabel(src, alt)}</span>
      </span>
    )
  }

  if (byteBacked && sourceProps.src) {
    return (
      <div
        data-streamdown="image-wrapper"
        data-remote-image-state="ready"
        className="relative my-4 inline-block max-w-full overflow-hidden rounded-lg bg-muted/30"
        style={{ width: `min(100%, ${frameWidth}px)`, aspectRatio }}
      >
        <img
          {...rest}
          data-streamdown="image"
          data-remote-image-kind="content"
          data-remote-image-state="ready"
          data-share-byte-backed="true"
          src={sourceProps.src}
          alt={alt}
          width={imageWidth}
          height={imageHeight}
          loading="eager"
          decoding="sync"
          className={cn("absolute inset-0 size-full rounded-lg object-contain opacity-100", className)}
        />
      </div>
    )
  }

  return (
    <div
      data-streamdown="image-wrapper"
      data-remote-image-state={status}
      className="group relative my-4 inline-block max-w-full overflow-hidden rounded-lg bg-muted/30"
      style={{ width: `min(100%, ${frameWidth}px)`, aspectRatio }}
    >
      {showPendingSkeleton && (
        <Skeleton
          aria-hidden
          data-remote-image-placeholder=""
          className="absolute inset-0 rounded-none bg-muted/70"
        />
      )}
      <img
        {...rest}
        key={attempt}
        ref={imageRef}
        data-streamdown="image"
        data-remote-image-kind="content"
        data-remote-image-state={status}
        {...sourceProps}
        src={transition.resolvedSource}
        alt={alt}
        width={imageWidth}
        height={imageHeight}
        loading={transition.immediate ? "eager" : "lazy"}
        className={cn(
          "absolute inset-0 size-full rounded-lg object-contain",
          showActiveImage ? "opacity-100" : "opacity-0",
          className,
        )}
        onLoad={onLoad}
        onError={onError}
      />
      {status === "error" && (
        <div
          role="status"
          data-streamdown="image-fallback"
          className="absolute inset-0 z-2 flex flex-col items-center justify-center gap-1 bg-muted px-2 text-center text-xs text-muted-foreground"
        >
          <span>{errors_image_unavailable()}</span>
          <Button variant="ghost" size="sm"
            type="button"
            onClick={retry}
            className="inline-flex min-w-11 items-center justify-center rounded-md px-3 font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {common_action_retry()}
          </Button>
        </div>
      )}
      {status === "ready" && (
        <>
          <span className="pointer-events-none absolute inset-0 hidden rounded-lg bg-foreground/10 group-hover:block" />
          <FileDownloadButton
            tooltip={common_action_download_image()}
            url={src}
            filename={src.split(/[?#]/)[0].split("/").pop() || alt || "image"}
            className="absolute right-2 bottom-2 flex size-8 cursor-pointer items-center justify-center rounded-md border border-border bg-background/90 opacity-0 shadow-sm backdrop-blur-sm transition duration-200 hover:bg-background group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Download className="size-3.5" />
          </FileDownloadButton>
        </>
      )}
    </div>
  )
}

export function RemoteMarkdownImage(props: MarkdownImageProps) {
  const { src, alt, title } = props
  const sourceProps = useShareImageSource(src ?? "", "content")
  const modeKey = sourceProps["data-share-image-fallback"]
    ?? (sourceProps["data-share-byte-backed"] ? "byte-backed" : String("src" in sourceProps))
  return src
    ? (
        <MarkdownImageAttempt
          key={JSON.stringify([src, modeKey])}
          {...props}
          src={src}
          alt={alt}
          {...(title !== undefined ? { title } : {})}
        />
      )
    : null
}

"use client"

import { common_action_open_named } from "#paraglide/messages/common_action_open_named"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { errors_image_load_failed } from "#paraglide/messages/errors_image_load_failed"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Fragment,
  useEffect,
  useEffectEvent,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type ImgHTMLAttributes,
  type MouseEvent,
  type PointerEvent,
} from "react"
import { renderFaceSvg } from "@/lib/avatar/face"
import { cn } from "@/lib/utils"
import { useShareImageSource } from "./share-image-context"
import {
  useRemoteImageAttempt,
  type RemoteImageStatus,
} from "./remote-image-attempt"

type IdentityImageProps = {
  src: string
  identityKey?: string
  alt: string
  className?: string
  placeholderClassName?: string
  profilePhoto?: boolean
  "data-testid"?: string
}

function IdentityImageAttempt({
  src,
  identityKey,
  alt,
  className,
  placeholderClassName,
  profilePhoto = false,
  "data-testid": testId,
}: IdentityImageProps) {
  const sourceProps = useShareImageSource(src, "identity")
  const byteBacked = sourceProps["data-share-byte-backed"] === "true"
  const beamFallback = sourceProps["data-share-identity-fallback"] === "beam"
  const [status, , usableImage, imageRef, onLoad, onError, , transition] = useRemoteImageAttempt({
    source: byteBacked || beamFallback ? undefined : sourceProps.src,
    retainImage: true,
  })

  if (beamFallback) {
    const seed = identityKey?.replace(/^profile:/, "") || alt || src
    return (
      <span
        data-share-identity-fallback="beam"
        aria-hidden="true"
        className={cn("flex size-full overflow-hidden [&>svg]:block [&>svg]:size-full", className)}
        dangerouslySetInnerHTML={{ __html: renderFaceSvg(seed) }}
      />
    )
  }

  if (byteBacked && sourceProps.src) {
    return (
      <img
        data-testid={testId}
        data-slot={profilePhoto ? "avatar-image" : undefined}
        data-avatar-photo-state={profilePhoto ? "ready" : undefined}
        data-remote-image-kind="identity"
        data-remote-image-state="ready"
        data-share-byte-backed="true"
        src={sourceProps.src}
        alt={alt}
        draggable={false}
        loading="eager"
        decoding="sync"
        className={cn(
          "pointer-events-none select-none [-webkit-user-drag:none] [-webkit-touch-callout:none] absolute inset-0 size-full object-cover opacity-100 transition-none",
          className,
        )}
      />
    )
  }

  const visible = Boolean(usableImage)
  const placeholderStatus = visible ? "ready" : status
  const legacyStatus = status === "error" ? "failed" : status

  return (
    <>
      <span
        data-slot={profilePhoto ? "avatar-photo-placeholder" : undefined}
        data-avatar-photo-placeholder={profilePhoto && !visible ? legacyStatus : undefined}
        data-remote-image-placeholder="identity"
        data-remote-image-state={placeholderStatus}
        data-skeleton-shimmer={placeholderStatus === "pending" ? "true" : undefined}
        aria-hidden
        className={cn(
          "pointer-events-none select-none absolute inset-0 isolate overflow-hidden bg-muted",
          placeholderClassName,
        )}
      />
      <img
        ref={imageRef}
        data-testid={testId}
        data-slot={profilePhoto ? "avatar-image" : undefined}
        data-avatar-photo-state={profilePhoto ? legacyStatus : undefined}
        data-remote-image-kind="identity"
        data-remote-image-state={status}
        {...sourceProps}
        src={transition.resolvedSource}
        alt={alt}
        draggable={false}
        decoding="async"
        className={cn(
          "pointer-events-none select-none [-webkit-user-drag:none] [-webkit-touch-callout:none] absolute inset-0 size-full object-cover transition-none",
          visible ? "opacity-100" : "opacity-0",
          className,
        )}
        onLoad={onLoad}
        onError={onError}
      />
    </>
  )
}

export function RemoteIdentityImage(props: IdentityImageProps) {
  const sourceProps = useShareImageSource(props.src, "identity")
  const modeKey = sourceProps["data-share-identity-fallback"]
    ?? (sourceProps["data-share-byte-backed"] ? "byte-backed" : String("src" in sourceProps))
  return <IdentityImageAttempt key={JSON.stringify([props.identityKey || props.src, modeKey])} {...props} />
}

type ContentImageProps = Omit<
  ImgHTMLAttributes<HTMLImageElement>,
  "children" | "onError" | "onLoad" | "ref" | "src" | "style"
> & {
  src: string
  alt: string
  frameClassName?: string
  frameStyle?: CSSProperties
  renderFrame?: (frame: ReactElement) => ReactNode
  imageClassName?: string
  imageStyle?: CSSProperties
  loadingLabel?: string
  errorLabel?: ReactNode
  retryLabel?: string
  onActivate?: (event: MouseEvent<HTMLButtonElement>) => void
  onActivateIntent?: () => void
  onActivatePointerDown?: (event: PointerEvent<HTMLButtonElement>) => void
  activateLabel?: string
  onReady?: (image: HTMLImageElement) => void
  onStateChange?: (status: RemoteImageStatus) => void
  lightboxSourceKey?: string
  "data-testid"?: string
}

function ContentImageAttempt({
  src,
  alt,
  frameClassName,
  frameStyle,
  renderFrame,
  imageClassName,
  imageStyle,
  loading = "lazy",
  decoding = "async",
  loadingLabel,
  errorLabel = errors_image_load_failed(),
  retryLabel = common_action_retry(),
  onActivate,
  onActivateIntent,
  onActivatePointerDown,
  activateLabel,
  onReady,
  onStateChange,
  lightboxSourceKey,
  "data-testid": testId,
  ...imageProps
}: ContentImageProps) {
  const sourceProps = useShareImageSource(src, "content")
  const [status, attempt, readyImage, imageRef, onLoad, onError, retry, transition] = useRemoteImageAttempt({
    source: sourceProps.src,
    retainImage: true,
  })
  const notifyReady = useEffectEvent((image: HTMLImageElement) => onReady?.(image))

  useEffect(() => onStateChange?.(status), [onStateChange, status])
  useEffect(() => {
    if (status === "ready" && readyImage) notifyReady(readyImage)
  }, [readyImage, status])

  const hasRetainedUnderlay = Boolean(
    transition.retainedSource
    && transition.retainedSource !== transition.resolvedSource
    && status === "pending",
  )
  const showPendingSkeleton = status === "pending" && !hasRetainedUnderlay && !transition.immediate
  const showActiveImage = status === "ready" || (status === "pending" && transition.immediate && !hasRetainedUnderlay)
  const skipFadeTransition = hasRetainedUnderlay || transition.immediate

  const media = (
    <Fragment>
      {showPendingSkeleton && (
        <Skeleton
          data-remote-image-placeholder=""
          aria-hidden
          className="absolute inset-0 rounded-none bg-muted/70"
        />
      )}
      {showPendingSkeleton && loadingLabel && (
        <span className="absolute inset-0 flex items-center justify-center px-4 text-sm text-muted-foreground">
          {loadingLabel}
        </span>
      )}
      {hasRetainedUnderlay && transition.retainedSource && (
        <img
          data-remote-image-retained=""
          aria-hidden="true"
          src={transition.retainedSource}
          alt=""
          draggable={false}
          decoding="async"
          className={cn(
            "pointer-events-none absolute inset-0 size-full opacity-100 transition-none",
            imageClassName,
          )}
          style={imageStyle}
        />
      )}
      <img
        {...imageProps}
        key={attempt}
        ref={imageRef}
        data-testid={testId}
        data-remote-image-kind="content"
        data-remote-image-state={status}
        {...sourceProps}
        src={transition.resolvedSource}
        alt={alt}
        loading={hasRetainedUnderlay || transition.immediate ? "eager" : loading}
        decoding={decoding}
        className={cn(
          "absolute inset-0 size-full",
          skipFadeTransition
            ? "transition-none"
            : "transition-opacity duration-150 ease-out motion-reduce:transition-none",
          showActiveImage ? "opacity-100" : "opacity-0",
          imageClassName,
        )}
        style={imageStyle}
        onLoad={onLoad}
        onError={onError}
      />
    </Fragment>
  )

  const frame = (
    <div
      data-remote-image-frame
      data-remote-image-state={status}
      data-lightbox-source={lightboxSourceKey}
      className={cn("relative overflow-hidden bg-muted/30", frameClassName)}
      style={frameStyle}
    >
      {media}
      {onActivate && status !== "error" && (
        <button
          type="button"
          aria-label={activateLabel ?? common_action_open_named({ name: alt })}
          onClick={onActivate}
          onPointerDown={onActivatePointerDown}
          onPointerEnter={onActivateIntent}
          onFocus={onActivateIntent}
          onTouchStart={onActivateIntent}
          className="absolute inset-0 z-1 block size-full cursor-pointer alook-rounded-inherit bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      )}
      {status === "error" && (
        <div
          role="status"
          className="absolute inset-0 z-2 flex flex-col items-center justify-center gap-1 bg-muted px-2 text-center text-xs text-muted-foreground"
        >
          <span>{errorLabel}</span>
          <Button variant="ghost" size="sm"
            type="button"
            onClick={retry}
            className="inline-flex min-w-11 items-center justify-center rounded-md px-3 font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {retryLabel}
          </Button>
        </div>
      )}
    </div>
  )
  return renderFrame ? renderFrame(frame) : frame
}

export function RemoteContentImage(props: ContentImageProps) {
  const sourceProps = useShareImageSource(props.src, "content")
  return <ContentImageAttempt key={String("src" in sourceProps)} {...props} />
}

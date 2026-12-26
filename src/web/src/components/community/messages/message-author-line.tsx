import type { ComponentPropsWithoutRef, CSSProperties, MouseEventHandler, ReactNode } from "react"
import { cn } from "@/lib/utils"

type TimestampProps = Omit<ComponentPropsWithoutRef<"time">, "children" | "className"> & {
  [attribute: `data-${string}`]: string | number | boolean | undefined
}

type MessageAuthorLineProps = {
  authorName: string
  hideAuthor?: boolean
  metadata?: ReactNode
  metadataTitle?: string
  timestamp?: ReactNode
  timestampProps?: TimestampProps
  onAuthorClick?: MouseEventHandler<HTMLButtonElement>
  color?: CSSProperties["color"]
  variant?: "message" | "compact" | "note"
  className?: string
}

const typography = {
  message: {
    author: "text-base leading-5 font-semibold",
    timestamp: "text-xs tabular-nums text-muted-foreground",
  },
  compact: {
    author: "text-sm font-medium",
    timestamp: "text-xs tabular-nums text-muted-foreground",
  },
  note: {
    author: "font-semibold",
    timestamp: "font-mono text-[9px] tabular-nums text-(--note-muted)",
  },
}

export function MessageAuthorLine({
  authorName,
  hideAuthor = false,
  metadata,
  metadataTitle,
  timestamp,
  timestampProps,
  onAuthorClick,
  color,
  variant = "message",
  className,
}: MessageAuthorLineProps) {
  if (hideAuthor && timestamp == null && metadata == null) return null
  const hasMetadata = metadata != null
  const authorClassName = cn(
    hasMetadata ? "shrink-0 whitespace-nowrap" : "min-w-0 max-w-full truncate",
    typography[variant].author,
  )
  return (
    <div
      data-message-author-line
      className={cn(
        "flex min-w-0 max-w-full gap-2",
        hasMetadata ? "items-center" : "items-baseline",
        variant === "note" && "w-fit items-center text-xs leading-4",
        className,
      )}
    >
      {!hideAuthor && (onAuthorClick ? (
        <button
          type="button"
          onClick={onAuthorClick}
          title={authorName}
          className={cn(
            authorClassName,
            hasMetadata && "leading-snug",
            "-mx-1 -my-0.5 rounded-sm px-1 py-0.5 outline-none hover:underline",
            "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          )}
          style={{ color }}
        >
          {authorName}
        </button>
      ) : (
        <span title={authorName} className={cn(authorClassName, hasMetadata && "leading-snug")} style={{ color }}>
          {authorName}
        </span>
      ))}
      {hasMetadata ? (
        <div className="flex min-w-0 items-center gap-1">
          <span
            data-message-author-metadata=""
            title={metadataTitle}
            className={cn("min-w-0 truncate leading-snug", typography[variant].timestamp)}
          >
            {metadata}
          </span>
          {timestamp != null && (
            <>
              <span aria-hidden="true" className={cn("shrink-0 leading-snug", typography[variant].timestamp)}>
                ·
              </span>
              <time
                {...timestampProps}
                className={cn("shrink-0 whitespace-nowrap leading-snug", typography[variant].timestamp)}
                suppressHydrationWarning
              >
                {timestamp}
              </time>
            </>
          )}
        </div>
      ) : (
        timestamp != null && (
          <time
            {...timestampProps}
            className={cn("shrink-0 whitespace-nowrap", typography[variant].timestamp)}
            suppressHydrationWarning
          >
            {timestamp}
          </time>
        )
      )}
    </div>
  )
}

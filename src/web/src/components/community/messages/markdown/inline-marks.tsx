"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { Fragment, memo, useMemo, type ReactNode } from "react"
import type React from "react"
import { Quote } from "lucide-react"
import { Link2Off, CircleAlert, LoaderCircle, LockKeyhole, Users } from "@/components/icons/lucide";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { hasInlineMarkdownSyntax, parseInlineMarkdown, type InlineMarkdownNode } from "@/lib/community/messages/inline-markdown"
import styles from "./inline-marks.module.css"
import { ChannelIcon } from "../../channels/channel-icon"

function renderInlineNodes(nodes: readonly InlineMarkdownNode[], prefix = ""): ReactNode {
  return nodes.map((node, index) => {
    const key = `${prefix}${index}`
    if (node.type === "text") return <Fragment key={key}>{node.value}</Fragment>
    if (node.type === "code") return <code key={key} data-slot="inline-markdown-code" className={styles.inlineCode}>{node.value}</code>
    const children = renderInlineNodes(node.children, `${key}-`)
    return node.type === "strong" ? <strong key={key} className="font-bold">{children}</strong> : node.type === "em" ? <em key={key} className="italic">{children}</em> : <del key={key} className="line-through">{children}</del>
  })
}

export const InlineMarkdown = memo(function InlineMarkdown({ text }: { text: string }) {
  const nodes = useMemo(() => (hasInlineMarkdownSyntax(text) ? parseInlineMarkdown(text) : null), [text])
  if (!nodes) return text
  return nodes.length === 1 && nodes[0]!.type === "text" ? nodes[0]!.value : <>{renderInlineNodes(nodes)}</>
})

export function Spoiler({ children }: { children?: React.ReactNode }) {
  const [shown, setShown] = useAtom(useCreateAtom(false))
  return (
    <button
      onClick={() => setShown(true)}
      className={[
        "rounded-[4px] px-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
        shown ? "bg-muted text-foreground" : "bg-foreground/80 text-transparent select-none [&_[data-redacted]]:invisible",
      ].join(" ")}
    >
      {children}
    </button>
  )
}

export function MentionPill({
  children,
  everyone,
  onClick,
  label,
  canonicalText,
}: {
  children?: React.ReactNode
  everyone?: boolean
  onClick?: (e: React.MouseEvent) => void

  label?: string
  canonicalText?: string
}) {
  const title = label ?? (typeof children === "string" ? children : undefined)
  const className = [
    "inline-block max-w-[min(100%,12rem)] truncate align-bottom rounded-[4px] px-1 font-medium",
    everyone ? `${styles.broadcast} bg-primary/15 text-primary` : `${styles.reference} bg-accent text-foreground`,
    onClick ? "cursor-pointer transition-colors outline-none hover:bg-primary/15 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring" : "",
  ].join(" ")
  const canonicalAttr = canonicalText || undefined
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={title}
        className={className}
        data-slot="mention-pill"
        data-everyone={everyone ? "true" : undefined}
        data-canonical-text={canonicalAttr}
      >
        {children}
      </button>
    )
  }
  return (
    <span
      title={title}
      className={className}
      data-slot="mention-pill"
      data-everyone={everyone ? "true" : undefined}
      data-canonical-text={canonicalAttr}
    >
      {children}
    </span>
  )
}

// Channel-ref pill — leading channel icon + name. `onClick` navigates
// (rendered as a `<button>` when present, a `<span>` otherwise — same
// on/off pattern as `MentionPill`). `serverPrefix` renders a small
// "prefix /" segment before the name for cross-server refs. `muted` dims
// the pill while loading or when syntax matched without a resolved target;
// `showIcon` lets that unresolved state avoid implying a verified channel.
export function ChannelPill({
  children,
  onClick,
  serverPrefix,
  muted,
  showIcon = true,
  icon = "channel",
  seqSuffix,
  testId,
  state,
  statusLabel,
  canonicalText,
}: {
  children?: React.ReactNode
  onClick?: (e: React.MouseEvent) => void
  serverPrefix?: string
  muted?: boolean
  showIcon?: boolean
  icon?: "channel" | "group"
  testId?: string
  state?: "loading" | "ready" | "missing" | "forbidden" | "error"
  statusLabel?: string
  seqSuffix?: number
  canonicalText?: string
}) {
  const title = typeof children === "string" ? `${children}${statusLabel ? ` — ${statusLabel}` : ""}` : statusLabel
  const canonicalAttr = canonicalText || undefined
  const isMsgRef = seqSuffix !== undefined
  const StatusIcon = state === "loading" ? LoaderCircle : state === "missing" ? Link2Off : state === "forbidden" ? LockKeyhole : state === "error" ? CircleAlert : null
  const className = [
    `${styles.reference} inline-flex max-w-[min(100%,16rem)] min-w-0 items-center gap-1 overflow-hidden rounded-lg bg-accent px-1 align-bottom font-medium`,
    muted ? "text-muted-foreground" : "text-foreground",
    onClick ? "group/pill cursor-pointer transition-colors outline-none hover:bg-primary/15 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring" : "",
  ].join(" ")
  const content = (
    <>
      {showIcon && (icon === "group"
        ? <Users aria-hidden data-pill-icon="group" className="size-3.5 shrink-0" />
        : <ChannelIcon className="shrink-0 text-xs" />)}
      {StatusIcon && <StatusIcon aria-hidden data-ref-status={state} className={`size-3 shrink-0${state === "loading" ? " animate-spin motion-reduce:animate-none" : ""}`} />}
      {serverPrefix && (
        <span className={`${styles.prefix} min-w-0 shrink truncate text-muted-foreground transition-colors group-hover/pill:text-primary`}>{serverPrefix} /</span>
      )}
      <span className="min-w-0 truncate">{children}</span>
      {isMsgRef && <span className="shrink-0 font-semibold">#{seqSuffix}</span>}
    </>
  )
  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={title} aria-label={statusLabel ? title : undefined} className={className} data-testid={testId} data-ref-state={state} data-canonical-text={canonicalAttr}>
        {content}
      </button>
    )
  }
  return <span title={title} aria-label={statusLabel ? title : undefined} aria-busy={state === "loading" ? true : undefined} className={className} data-testid={testId} data-ref-state={state} data-canonical-text={canonicalAttr}>{content}</span>
}

// Server-ref pill — same icon/shape/on-off pattern as `ChannelPill` (reuses
// `ChannelIcon` rather than a distinct server icon, so a bare `/server` ref
// and a `/server/channel` ref read as the same visual family), but for a
// bare `/server` ref (no channel segment) — see `server-ref-pill.tsx`.
export function ServerPill({
  children,
  onClick,
  muted,
  canonicalText,
}: {
  children?: React.ReactNode
  onClick?: (e: React.MouseEvent) => void
  muted?: boolean
  canonicalText?: string
}) {
  const title = typeof children === "string" ? children : undefined
  const canonicalAttr = canonicalText || undefined
  const className = [
    `${styles.reference} inline-flex max-w-[min(100%,16rem)] min-w-0 items-center gap-1 overflow-hidden rounded-lg bg-accent px-1 align-bottom font-medium`,
    muted ? "text-muted-foreground" : "text-foreground",
    onClick ? "group/pill cursor-pointer transition-colors outline-none hover:bg-primary/15 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring" : "",
  ].join(" ")
  const content = (
    <>
      <ChannelIcon className="shrink-0 text-xs" />
      <span className="min-w-0 truncate">{children}</span>
    </>
  )
  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={title} className={className} data-canonical-text={canonicalAttr}>
        {content}
      </button>
    )
  }
  return <span title={title} className={className} data-canonical-text={canonicalAttr}>{content}</span>
}

export function InlineQuotePill({
  children,
  onClick,
  sourceRef,
  jumpLabel,
  canonicalText,
  disableTooltip = false,
}: {
  children?: React.ReactNode
  onClick?: (e: React.MouseEvent) => void
  sourceRef?: string
  jumpLabel?: string
  canonicalText?: string
  disableTooltip?: boolean
}) {
  const canonicalAttr = canonicalText || undefined
  const plainText = typeof children === "string" ? children : undefined
  const ariaLabel = jumpLabel
    ? plainText ? `${plainText} — ${jumpLabel}` : jumpLabel
    : undefined
  const handleClick = onClick
    ? (event: React.MouseEvent<HTMLButtonElement>) => {
        const selection = typeof window !== "undefined" ? window.getSelection() : null
        if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
          return
        }
        onClick(event)
      }
    : undefined
  const className = [
    `${styles.reference} inline-flex max-w-[min(100%,12rem)] sm:max-w-[min(100%,18rem)] min-w-0 items-center gap-1 overflow-hidden rounded-[4px] bg-accent px-1.5 align-bottom font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring`,
    handleClick ? "group/pill cursor-pointer transition-colors hover:bg-primary/15 hover:text-primary" : "",
  ].join(" ")
  const content = (
    <>
      <Quote
        aria-hidden="true"
        data-slot="inline-quote-pill-icon"
        className="size-3 shrink-0 text-muted-foreground transition-colors group-hover/pill:text-primary"
      />
      <span data-slot="inline-quote-pill-text" className="min-w-0 truncate">
        {children}
      </span>
    </>
  )
  const trigger = handleClick ? (
    <button
      type="button"
      onClick={handleClick}
      aria-label={ariaLabel}
      className={className}
      data-slot="inline-quote-pill"
      data-source-ref={sourceRef || undefined}
      data-jumpable="true"
      data-canonical-text={canonicalAttr}
    >
      {content}
    </button>
  ) : (
    <span
      tabIndex={disableTooltip ? undefined : 0}
      className={className}
      data-slot="inline-quote-pill"
      data-source-ref={sourceRef || undefined}
      data-canonical-text={canonicalAttr}
    >
      {content}
    </span>
  )
  if (disableTooltip) {
    return trigger
  }
  return (
    <Tooltip>
      <TooltipTrigger render={trigger} />
      <TooltipContent
        side="top"
        sideOffset={6}
        className="max-w-sm flex-col items-start gap-1 text-left whitespace-normal wrap-break-word"
      >
        <span data-slot="inline-quote-preview" className="leading-snug">
          {children}
        </span>
        {jumpLabel && (
          <span className="text-xs opacity-75">
            {jumpLabel}
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  )
}

"use client"

import { community_messages_local_file_copied_aria } from "#paraglide/messages/community_messages_local_file_copied_aria"
import {
  community_messages_local_file_copied_title,
} from "#paraglide/messages/community_messages_local_file_copied_title"
import { community_messages_local_file_copy_aria } from "#paraglide/messages/community_messages_local_file_copy_aria"
import { community_messages_local_file_ref_aria } from "#paraglide/messages/community_messages_local_file_ref_aria"
import type { ReactNode } from "react"
import type { Element, Root } from "hast"
import type { Plugin } from "unified"
import { Check, FileText } from "@/components/icons/lucide"
import { useCopyFeedback } from "@/hooks/community/use-message-block-actions"

const FILE_SCHEME_RE = /^\s*file:/i
const LOCALHOST_PREFIX_RE = /^\/\/localhost(?=\/)/i
const WINDOWS_DRIVE_RE = /^\/([A-Za-z]:\/)/

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function parseLocalFileHref(href: string): string | null {
  if (!FILE_SCHEME_RE.test(href)) return null
  const withoutScheme = href.trim().replace(FILE_SCHEME_RE, "")
  const hashIndex = withoutScheme.indexOf("#")
  const rawPath = hashIndex >= 0 ? withoutScheme.slice(0, hashIndex) : withoutScheme
  const rawHash = hashIndex >= 0 ? withoutScheme.slice(hashIndex) : ""

  let normalizedPath = rawPath
  if (LOCALHOST_PREFIX_RE.test(normalizedPath)) {
    normalizedPath = normalizedPath.replace(LOCALHOST_PREFIX_RE, "")
  } else if (normalizedPath.startsWith("//")) {
    normalizedPath = normalizedPath.slice(2)
  }
  if (WINDOWS_DRIVE_RE.test(normalizedPath)) {
    normalizedPath = normalizedPath.slice(1)
  }

  const decodedPath = safeDecode(normalizedPath)
  const decodedHash = rawHash.includes("%") ? safeDecode(rawHash) : rawHash
  const result = `${decodedPath}${decodedHash}`
  return result.length > 0 ? result : null
}

export const localFileLinkPlugin: Plugin<[], Root> = () => (tree) => {
  function visit(parent: Root | Element) {
    for (const node of parent.children) {
      if (node.type !== "element") continue
      if (node.tagName === "a") {
        const href = node.properties?.href
        if (typeof href === "string") {
          const localPath = parseLocalFileHref(href)
          if (localPath !== null) {
            node.tagName = "localfilelink"
            node.properties = { dataFilePath: localPath }
          }
        }
      }
      visit(node)
    }
  }
  visit(tree)
}

export function LocalFileLinkPill({
  children,
  ...props
}: Record<string, unknown> & { children?: ReactNode }) {
  const { copied, copyText } = useCopyFeedback()
  const filePath = typeof props["data-file-path"] === "string" ? props["data-file-path"] : ""
  const displayLabel =
    typeof children === "string"
      ? !children.trim() || FILE_SCHEME_RE.test(children)
        ? filePath || children
        : children
      : children ?? filePath

  return (
    <button
      type="button"
      data-local-file-link=""
      data-copied={copied ? "true" : undefined}
      title={copied ? community_messages_local_file_copied_title({ path: filePath }) : filePath || undefined}
      aria-label={
        copied
          ? community_messages_local_file_copied_aria({ path: filePath })
          : filePath
            ? community_messages_local_file_copy_aria({ path: filePath })
            : community_messages_local_file_ref_aria()
      }
      onClick={(event) => {
        event.stopPropagation()
        if (filePath) void copyText(filePath)
      }}
      className="local-file-link-pill inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border border-border/75 bg-muted/65 px-1.5 py-0.5 align-baseline font-mono text-xs leading-snug text-foreground/90 transition-colors hover:border-border hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {copied ? (
        <Check className="size-3 shrink-0 text-(--status-online)" aria-hidden="true" />
      ) : (
        <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <span className="min-w-0 truncate">{displayLabel}</span>
    </button>
  )
}

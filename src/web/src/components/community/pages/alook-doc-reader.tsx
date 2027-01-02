"use client"

import * as i18n from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"

import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_messages_artifact_type_skill } from "#paraglide/messages/community_messages_artifact_type_skill"
import { community_messages_on_this_page } from "#paraglide/messages/community_messages_on_this_page"
import { community_pages_doc_copy_code_aria } from "#paraglide/messages/community_pages_doc_copy_code_aria"
import { community_pages_doc_empty } from "#paraglide/messages/community_pages_doc_empty"
import { Fragment, useCallback, useMemo, useState } from "react"
import { Blocks, Check, Copy } from "@/components/icons/lucide"
import { LazyMermaidDiagramBlock } from "@/components/community/messages/markdown/mermaid-diagram-block-lazy"
import { MessageExternalLink } from "@/components/community/messages/markdown/message-external-link"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { useAnimationFrameStage } from "@/hooks/use-deferred-mount"
import { useTrackEmptyStateShown } from "@/hooks/community/use-empty-state-telemetry"
import { copyTextWithFeedback } from "@/lib/clipboard"
import {
  extractDocHeadings,
  extractPlainText,
  fallbackTextToDocJson,
  isSafeDocUrl,
  slugifyDocHeading,
  type DocHeading,
  type DocNode,
} from "@alook/shared/doc-markdown-ast"
import { parseSkillFrontmatter, type AlookSkillMeta } from "@alook/shared/skill-markdown"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./alook-doc-editorial.module.css"

const INITIAL_DOC_BLOCK_BATCH = 28

export function CodeBlockView({
  language,
  code,
  borderless = false,
}: {
  language: string
  code: string
  borderless?: boolean
}) {
  const [copied, setCopied] = useState(false)

  const handleCopy = useCallback(() => {
    void copyTextWithFeedback(code, {
      onSuccess: () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      },
    })
  }, [code])

  return (
    <div
      className={
        borderless
          ? "overflow-hidden rounded-xl bg-muted/35 dark:bg-white/3"
          : styles.codeBlock
      }
    >
      <div
        className={
          borderless
            ? "flex items-center justify-between gap-3 bg-muted/55 py-1.5 pr-2 pl-3.5 dark:bg-white/4"
            : styles.codeHeader
        }
      >
        <span
          className={
            borderless
              ? "font-mono text-xs font-medium leading-snug text-muted-foreground select-none"
              : styles.codeLang
          }
        >
          {language || "text"}
        </span>
        <button
          type="button"
          className={styles.codeCopy}
          onClick={handleCopy}
          aria-label={community_pages_doc_copy_code_aria()}
        >
          {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
          <span>{copied ? common_state_copied() : common_action_copy()}</span>
        </button>
      </div>
      {borderless ? (
        <ScrollArea orientation="horizontal">
          <pre
            className={cn(
              "m-0 bg-transparent px-3 py-3 font-mono text-xs",
              "leading-relaxed text-foreground sm:px-4 sm:py-3.5 sm:text-13",
            )}
          >
            <code>{code}</code>
          </pre>
        </ScrollArea>
      ) : (
        <pre>
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
}

export function DocSafeLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  const clean = typeof href === "string" ? href.trim() : ""
  if (!clean || !isSafeDocUrl(clean, true)) return <span>{children}</span>
  if (/^https?:\/\//i.test(clean)) {
    return (
      <MessageExternalLink
        href={clean.replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase())}
        target="_blank"
        rel="noopener noreferrer"
      >
        {children}
      </MessageExternalLink>
    )
  }
  if (/^mailto:/i.test(clean)) {
    return <MessageExternalLink href={clean.replace(/^mailto:/i, "mailto:")}>{children}</MessageExternalLink>
  }
  return <a href={clean}>{children}</a>
}

function renderInlineNodes(nodes: readonly DocNode[] | undefined, keyPrefix: string): React.ReactNode {
  if (!nodes || nodes.length === 0) return null
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    if (node.type === "hardBreak") {
      return <br key={key} />
    }
    if (node.type === "image") {
      const src = typeof node.attrs?.src === "string" ? node.attrs.src : ""
      if (!isSafeDocUrl(src, false)) return null
      const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt : ""
      return <img key={key} src={src} alt={alt} loading="lazy" decoding="async" />
    }
    if (node.type !== "text") return null
    let element: React.ReactNode = node.text ?? ""
    const marks = node.marks ?? []
    if (marks.some((m) => m.type === "code")) element = <code>{element}</code>
    if (marks.some((m) => m.type === "bold")) element = <strong>{element}</strong>
    if (marks.some((m) => m.type === "italic")) element = <em>{element}</em>
    if (marks.some((m) => m.type === "strike")) element = <del>{element}</del>
    const linkMark = marks.find((m) => m.type === "link")
    const href = typeof linkMark?.attrs?.href === "string" ? linkMark.attrs.href.trim() : ""
    if (href && isSafeDocUrl(href, true)) {
      element = <DocSafeLink href={href}>{element}</DocSafeLink>
    }
    return <Fragment key={key}>{element}</Fragment>
  })
}

function renderDocBlocks(
  nodes: readonly DocNode[] | undefined,
  seenHeadings: Map<string, number>,
  keyPrefix: string,
): React.ReactNode {
  if (!nodes || nodes.length === 0) return null
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    switch (node.type) {
      case "heading": {
        const level = Math.max(1, Math.min(Number(node.attrs?.level ?? 2), 6))
        const text = extractPlainText(node).trim()
        let id: string | undefined
        if (level >= 2 && level <= 3 && text) {
          const base = slugifyDocHeading(text)
          const count = seenHeadings.get(base) ?? 0
          seenHeadings.set(base, count + 1)
          id = count === 0 ? base : `${base}-${count + 1}`
        }
        const children = renderInlineNodes(node.content, key)
        if (level === 1) return <h1 key={key} id={id}>{children}</h1>
        if (level === 2) return <h2 key={key} id={id}>{children}</h2>
        if (level === 3) return <h3 key={key} id={id}>{children}</h3>
        if (level === 4) return <h4 key={key} id={id}>{children}</h4>
        if (level === 5) return <h5 key={key} id={id}>{children}</h5>
        return <h6 key={key} id={id}>{children}</h6>
      }
      case "paragraph":
        return <p key={key}>{renderInlineNodes(node.content, key)}</p>
      case "image": {
        const src = typeof node.attrs?.src === "string" ? node.attrs.src : ""
        if (!isSafeDocUrl(src, false)) return null
        const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt : ""
        return (
          <figure key={key}>
            <img src={src} alt={alt} loading="lazy" decoding="async" />
          </figure>
        )
      }
      case "blockquote":
        return <blockquote key={key}>{renderDocBlocks(node.content, seenHeadings, key)}</blockquote>
      case "callout": {
        const variant = node.attrs?.variant === "tip" || node.attrs?.variant === "warning" ? node.attrs.variant : "note"
        const label = variant === "tip"
          ? i18n.community_pages_doc_callout_tip()
          : variant === "warning"
            ? i18n.tools_audit_warning()
            : i18n.community_pages_dashboard_note()
        return (
          <aside key={key} className={styles.callout} data-variant={variant}>
            <div className={styles.calloutLabel}>{label}</div>
            <div className={styles.calloutBody}>{renderDocBlocks(node.content, seenHeadings, key)}</div>
          </aside>
        )
      }
      case "codeBlock": {
        const language = typeof node.attrs?.language === "string" ? node.attrs.language.trim() : ""
        const code = extractPlainText(node)
        if (language.toLowerCase() === "mermaid" && code.trim().length > 0) {
          return <LazyMermaidDiagramBlock key={key} chart={code} surface="doc" showActions />
        }
        return <CodeBlockView key={key} language={language} code={code} />
      }
      case "horizontalRule":
        return <Separator key={key} className="my-7" />
      case "bulletList":
        return (
          <ul key={key}>
            {(node.content ?? []).map((item, itemIdx) => (
              <li key={`${key}-li-${itemIdx}`}>{renderDocBlocks(item.content, seenHeadings, `${key}-li-${itemIdx}`)}</li>
            ))}
          </ul>
        )
      case "orderedList": {
        const start = Number(node.attrs?.start ?? 1)
        return (
          <ol key={key} start={start > 1 ? start : undefined}>
            {(node.content ?? []).map((item, itemIdx) => (
              <li key={`${key}-li-${itemIdx}`}>{renderDocBlocks(item.content, seenHeadings, `${key}-li-${itemIdx}`)}</li>
            ))}
          </ol>
        )
      }
      case "taskList":
        return (
          <ul key={key} className={styles.taskList}>
            {(node.content ?? []).map((item, itemIdx) => {
              const checked = Boolean(item.attrs?.checked)
              return (
                <li key={`${key}-ti-${itemIdx}`} data-checked={checked ? "true" : "false"}>
                  <span className={styles.taskCheckbox} aria-hidden="true">{checked ? "✓" : ""}</span>
                  <div className={styles.taskItemBody}>
                    {renderDocBlocks(item.content, seenHeadings, `${key}-ti-${itemIdx}`)}
                  </div>
                </li>
              )
            })}
          </ul>
        )
      case "table": {
        const rows = node.content ?? []
        if (rows.length === 0) return null
        const headRow = rows[0]
        const bodyRows = rows.slice(1)
        return (
          <div key={key} className={styles.tableScroll}>
            <table>
              <thead>
                <tr>
                  {(headRow?.content ?? []).map((cell, cellIdx) => (
                    <th key={`${key}-th-${cellIdx}`}>
                      {(cell.content ?? []).map((p, pIdx) => (
                        <Fragment key={`${key}-th-${cellIdx}-${pIdx}`}>
                          {pIdx > 0 && <br />}
                          {renderInlineNodes(p.content, `${key}-th-${cellIdx}-${pIdx}`)}
                        </Fragment>
                      ))}
                    </th>
                  ))}
                </tr>
              </thead>
              {bodyRows.length > 0 && (
                <tbody>
                  {bodyRows.map((row, rowIdx) => (
                    <tr key={`${key}-tr-${rowIdx}`}>
                      {(row.content ?? []).map((cell, cellIdx) => (
                        <td key={`${key}-td-${rowIdx}-${cellIdx}`}>
                          {(cell.content ?? []).map((p, pIdx) => (
                            <Fragment key={`${key}-td-${rowIdx}-${cellIdx}-${pIdx}`}>
                              {pIdx > 0 && <br />}
                              {renderInlineNodes(p.content, `${key}-td-${rowIdx}-${cellIdx}-${pIdx}`)}
                            </Fragment>
                          ))}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              )}
            </table>
          </div>
        )
      }
      default:
        return null
    }
  })
}

function formatDocUpdatedMeta(updatedAt?: string): string {
  if (!updatedAt) return i18n.community_messages_artifact_doc_desc()
  const parsed = new Date(updatedAt)
  if (!Number.isFinite(parsed.getTime())) return i18n.community_messages_artifact_doc_desc()
  const time = parsed.toLocaleDateString(getLocale(), { month: "short", day: "numeric", year: "numeric" })
  return i18n.community_bots_quota_updated_ago({ time })
}

function collectDocCodeLanguages(node: DocNode, out: string[] = []): string[] {
  if (node.type === "codeBlock" && typeof node.attrs?.language === "string" && node.attrs.language.trim()) {
    out.push(node.attrs.language)
  }
  if (node.content) {
    for (const child of node.content) collectDocCodeLanguages(child, out)
  }
  return out
}

export function SkillEditorialHeader({
  title,
  eyebrowCode,
  description,
  slot = "skill-metadata-header",
}: {
  title: string
  eyebrowCode?: string
  description?: string
  slot?: string
}) {
  return (
    <div className={cn(styles.headerBlock, "mb-7")} data-slot={slot}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5",
            "text-2xs font-semibold leading-snug text-muted-foreground",
          )}
        >
          <Blocks className="size-3 shrink-0" aria-hidden="true" />
          <span>{community_messages_artifact_type_skill()}</span>
        </span>
        {eyebrowCode && (
          <code className="font-mono text-xs leading-snug text-muted-foreground">
            {eyebrowCode}
          </code>
        )}
      </div>
      <h1 className="text-balance text-2xl font-bold leading-tight tracking-tight text-foreground sm:text-3xl">
        {title}
      </h1>
      {description && (
        <p className="mt-2 text-base leading-relaxed text-muted-foreground">{description}</p>
      )}
    </div>
  )
}

function scrollToDocHeading(id: string): void {
  const el = document.getElementById(id)
  if (el) {
    el.scrollIntoView({ behavior: "smooth", block: "start" })
  }
}

export function AlookDocReader({
  title,
  markdown,
  parsedDoc: externalDoc,
  updatedAt,
  fullscreen,
  headerless = false,
  headings: externalHeadings,
  isSkill = false,
  skillMeta,
}: {
  title: string
  markdown: string
  parsedDoc?: DocNode
  updatedAt?: string
  fullscreen: boolean
  headerless?: boolean
  headings?: DocHeading[]
  isSkill?: boolean
  skillMeta?: AlookSkillMeta
}) {
  const parsed = useMemo(() => {
    if (externalDoc) {
      return {
        doc: externalDoc,
        headings: externalHeadings ?? extractDocHeadings(externalDoc),
      }
    }
    const body = isSkill ? parseSkillFrontmatter(markdown).bodyMarkdown : markdown
    const doc = fallbackTextToDocJson(body)
    return {
      doc,
      headings: externalHeadings ?? extractDocHeadings(doc),
    }
  }, [externalDoc, isSkill, markdown, externalHeadings])

  const totalBlocks = parsed.doc.content?.length ?? 0
  const codeLanguages = useMemo(() => collectDocCodeLanguages(parsed.doc), [parsed.doc])
  useBrandCjkFont(codeLanguages)
  const { stage: revealStage, settleNow: revealNow } = useAnimationFrameStage(
    parsed.doc,
    1,
    totalBlocks > INITIAL_DOC_BLOCK_BATCH,
  )
  const fullyRendered = revealStage >= 1

  const visibleNodes = useMemo(() => {
    const nodes = parsed.doc.content
    if (!nodes || fullyRendered) return nodes
    return nodes.slice(0, INITIAL_DOC_BLOCK_BATCH)
  }, [fullyRendered, parsed.doc.content])

  const renderedBlocks = useMemo(() => {
    const seen = new Map<string, number>()
    return renderDocBlocks(visibleNodes, seen, "doc")
  }, [visibleNodes])

  const handleTocClick = useCallback((id: string) => {
    if (!fullyRendered) {
      revealNow()
      requestAnimationFrame(() => scrollToDocHeading(id))
      return
    }
    scrollToDocHeading(id)
  }, [fullyRendered, revealNow])

  const hasToc = parsed.headings.length >= 3
  useTrackEmptyStateShown("pages", "doc_empty", !markdown.trim())

  return (
    <ScrollArea className={styles.scrollArea}>
      <div
        className={`${styles.layout} ${hasToc ? styles.layoutWithToc : ""}`}
        data-fullscreen={fullscreen ? "true" : "false"}
        data-headerless={headerless ? "true" : "false"}
      >
        <article className={styles.article} data-testid={tid.docReader}>
          {isSkill ? (
            <SkillEditorialHeader
              title={title}
              eyebrowCode={skillMeta?.name && skillMeta.name !== title ? skillMeta.name : undefined}
              description={skillMeta?.description}
            />
          ) : (
            <div className={styles.headerBlock}>
              <h1 className={styles.docTitle}>{title}</h1>
              <p className={styles.byline}>{formatDocUpdatedMeta(updatedAt)}</p>
            </div>
          )}
          <div className={`${styles.prose} ${styles.readerProse}`}>
            {markdown.trim() ? renderedBlocks : (
              <p className="text-muted-foreground">{community_pages_doc_empty()}</p>
            )}
          </div>
        </article>

        {hasToc && (
          <nav className={styles.tocRail} aria-label={community_messages_on_this_page()}>
            <p className={styles.tocHeading}>{community_messages_on_this_page()}</p>
            <ScrollArea className="min-h-0 flex-1" viewportClassName="overscroll-contain pr-2">
              <ul className={styles.tocList}>
                {parsed.headings.map((heading) => (
                  <li key={heading.id}>
                    <button
                      type="button"
                      className={`${styles.tocLink} ${heading.level === 3 ? styles.tocLinkSub : ""}`}
                      onClick={() => handleTocClick(heading.id)}
                    >
                      {heading.text}
                    </button>
                  </li>
                ))}
              </ul>
            </ScrollArea>
          </nav>
        )}
      </div>
    </ScrollArea>
  )
}

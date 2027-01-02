"use client"

import * as m from "#paraglide/messages"
import { isValidElement, useMemo, type ComponentProps, type ReactNode } from "react"
import remarkGfm from "remark-gfm"
import rehypeSanitize, { defaultSchema } from "rehype-sanitize"
import type { PluggableList } from "unified"
import { isSafeDocUrl } from "@alook/shared/doc-markdown-ast"
import { parseSkillFrontmatter } from "@alook/shared/skill-markdown"
import {
  Blocks, ChevronRight, Download, File, FileCode2, FileText, Folder,
  PanelLeft, PanelLeftClose, Trash2, XIcon,
} from "@/components/icons/lucide"
import { LazyMermaidDiagramBlock } from "@/components/community/messages/markdown/mermaid-diagram-block-lazy"
import { CachedStaticMarkdownBlock } from "@/components/community/messages/markdown/static-markdown-cache"
import { useEscapeKeyDismiss } from "@/hooks/community/use-page-bundle-files"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import type { AlookSkillAssetItem } from "@/lib/community/media/open-artifact"
import {
  bundleAssetExtOf,
  isPreviewableBundleAsset,
  PROSE_EXTS,
  SKILL_ENTRY_PATH,
  TEXT_EXT_LANG,
} from "@/lib/community/media/page-bundle-api"
import { formatBytes } from "@/lib/query-persister"
import { cn } from "@/lib/utils"
import { CodeBlockView, DocSafeLink, SkillEditorialHeader } from "./alook-doc-reader"
import styles from "./alook-doc-editorial.module.css"

const BUNDLE_NAV_BTN_CLASS = cn(
  "size-8 rounded-lg bg-transparent text-muted-foreground hover:bg-foreground/6",
  "hover:text-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground",
  "dark:hover:bg-white/8",
)

export function PageBundleNavToggle({
  expanded,
  slot,
  visibilityClass,
  onClick,
}: {
  expanded: boolean
  slot: string
  visibilityClass: string
  onClick: () => void
}) {
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="icon-sm"
      data-skill-nav-toggle={slot}
      aria-expanded={expanded}
      tooltip={expanded ? m.community_pages_skill_hide_files() : m.community_pages_skill_show_files()}
      onClick={onClick}
      className={cn(visibilityClass, BUNDLE_NAV_BTN_CLASS)}
    >
      {expanded
        ? <PanelLeftClose className="size-4" aria-hidden="true" />
        : <PanelLeft className="size-4" aria-hidden="true" />}
    </IconButton>
  )
}

function BundleAssetIcon({ path, className }: { path: string; className: string }) {
  if (path === SKILL_ENTRY_PATH) return <Blocks className={className} aria-hidden="true" />
  const ext = bundleAssetExtOf(path)
  if (PROSE_EXTS.has(ext)) return <FileText className={className} aria-hidden="true" />
  if (Object.hasOwn(TEXT_EXT_LANG, ext)) return <FileCode2 className={className} aria-hidden="true" />
  return <File className={className} aria-hidden="true" />
}

function groupBundleFiles(assets: readonly AlookSkillAssetItem[]) {
  const rootFiles: AlookSkillAssetItem[] = []
  const byFolder = new Map<string, AlookSkillAssetItem[]>()
  for (const asset of assets) {
    const slash = asset.path.indexOf("/")
    if (slash < 0) rootFiles.push(asset)
    else {
      const folder = asset.path.slice(0, slash)
      const list = byFolder.get(folder) ?? []
      list.push(asset)
      byFolder.set(folder, list)
    }
  }
  const byPath = (a: AlookSkillAssetItem, b: AlookSkillAssetItem) => a.path.localeCompare(b.path)
  rootFiles.sort(byPath)
  const folders = [...byFolder.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([folder, files]) => ({ folder, files: [...files].sort(byPath) }))
  return { rootFiles, folders }
}

const ROW_BASE = cn(
  "flex w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left font-mono text-xs leading-snug",
  "max-md:min-h-11 max-md:py-2.5",
  "outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
)
const ROW_ACTIVE = "bg-foreground/8 font-medium text-foreground dark:bg-white/10"
const ROW_RESTING = "text-muted-foreground hover:bg-foreground/4.5 hover:text-foreground dark:hover:bg-white/6"

type TreeProps = {
  assets: readonly AlookSkillAssetItem[]
  selectedPath: string
  onSelectPath: (path: string) => void
}

function PageBundleFileTree({ assets, selectedPath, onSelectPath }: TreeProps) {
  const { rootFiles, folders } = useMemo(() => groupBundleFiles(assets), [assets])
  const renderRow = (path: string, label: string, slot: string) => {
    const active = selectedPath === path
    return (
      <li key={path} data-slot={slot} data-active={active ? "true" : "false"}>
        <button
          type="button"
          onClick={() => onSelectPath(path)}
          aria-current={active ? "page" : undefined}
          title={path}
          className={cn(ROW_BASE, active ? ROW_ACTIVE : ROW_RESTING)}
        >
          <BundleAssetIcon
            path={path}
            className={cn("size-3.5 shrink-0", active ? "text-foreground" : "text-muted-foreground")}
          />
          <span className="min-w-0 flex-1 truncate">{label}</span>
        </button>
      </li>
    )
  }

  return (
    <ul data-slot="skill-file-tree" className="flex w-full min-w-0 flex-col space-y-0.5">
      {renderRow(SKILL_ENTRY_PATH, SKILL_ENTRY_PATH, "skill-tree-entry-row")}
      {rootFiles.map((a) => renderRow(a.path, a.path, "skill-tree-file-row"))}
      {folders.map(({ folder, files }) => (
        <li key={folder} data-slot="skill-tree-folder">
          <Collapsible defaultOpen className="group/collapsible">
            <CollapsibleTrigger
              className={cn(ROW_BASE, ROW_RESTING, "[&[data-panel-open]>svg:first-child]:rotate-90")}
            >
              <ChevronRight
                className="size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none"
                aria-hidden="true"
              />
              <Folder className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{folder}</span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ul className="ml-3 space-y-0.5 pl-1.5 pt-0.5">
                {files.map((a) =>
                  renderRow(a.path, a.path.slice(a.path.indexOf("/") + 1), "skill-tree-file-row"),
                )}
              </ul>
            </CollapsibleContent>
          </Collapsible>
        </li>
      ))}
    </ul>
  )
}

export function PageBundleFileTreeRail(props: TreeProps) {
  const heading = m.community_onboarding_machine_files_label()
  return (
    <aside
      data-slot="skill-file-tree-rail"
      aria-label={heading}
      className={cn(
        "hidden min-h-0 w-56 shrink-0 flex-col rounded-tr-2xl bg-muted/30",
        "dark:bg-white/2.5 md:flex",
      )}
    >
      <div className="flex shrink-0 items-baseline gap-1.5 px-3 pt-3 pb-2">
        <span className="text-xs font-semibold leading-snug text-muted-foreground">{heading}</span>
        <span className="text-xs leading-snug tabular-nums text-muted-foreground/80">
          {props.assets.length + 1}
        </span>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <nav aria-label={heading} className="px-2 pb-3">
          <PageBundleFileTree {...props} />
        </nav>
      </ScrollArea>
    </aside>
  )
}

export function PageBundleMobileFileDrawer({
  open, embedded = false, onClose, onSelectPath, ...treeProps
}: TreeProps & { open: boolean; embedded?: boolean; onClose: () => void }) {
  useEscapeKeyDismiss(open, onClose)

  const heading = m.community_onboarding_machine_files_label()
  return (
    <div
      role="dialog"
      aria-modal={open || undefined}
      aria-hidden={!open || undefined}
      inert={!open}
      aria-label={heading}
      data-slot="skill-mobile-file-drawer"
      data-open={open ? "true" : "false"}
      className={cn(
        "absolute inset-0 z-20 flex flex-col bg-background transition-transform duration-200",
        "ease-out motion-reduce:transition-none",
        !embedded && "md:hidden",
        open ? "translate-x-0" : "pointer-events-none -translate-x-full",
      )}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3 pb-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="text-sm font-semibold leading-snug text-foreground">{heading}</span>
          <span className="text-xs leading-snug tabular-nums text-muted-foreground">
            {treeProps.assets.length + 1}
          </span>
        </div>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip={m.community_bots_tasks_close_tooltip()}
          onClick={onClose}
          className={cn(
            "size-8 rounded-lg bg-transparent text-muted-foreground",
            "hover:bg-foreground/6 hover:text-foreground",
          )}
        >
          <XIcon className="size-4" aria-hidden="true" />
        </IconButton>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <nav aria-label={heading} className="px-3 pt-1 pb-6">
          <PageBundleFileTree
            {...treeProps}
            onSelectPath={(path) => {
              onSelectPath(path)
              onClose()
            }}
          />
        </nav>
      </ScrollArea>
    </div>
  )
}

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"])
const CODE_LANG_RE = /language-([^\s]+)/
const BUNDLE_MD_REMARK_PLUGINS: PluggableList = [remarkGfm]
const BUNDLE_MD_REHYPE_PLUGINS: PluggableList = [[rehypeSanitize, defaultSchema]]

function classifyBundlePreviewKind(asset: AlookSkillAssetItem): "markdown" | "text" | "code" {
  const ext = bundleAssetExtOf(asset.path)
  const mime = asset.contentType.split(";")[0]?.trim().toLowerCase() ?? ""
  if (MARKDOWN_EXTS.has(ext) || mime === "text/markdown") return "markdown"
  if (ext === "txt" || (mime === "text/plain" && !Object.hasOwn(TEXT_EXT_LANG, ext))) return "text"
  return "code"
}

function isLineBreak(ch: string | undefined): boolean {
  return ch === "\n" || ch === "\r"
}

function splitMarkdownAssetHeading(markdown: string): { heading: string | null; body: string } {
  const body = parseSkillFrontmatter(markdown).bodyMarkdown
  const len = body.length
  let pos = 0

  while (pos < len) {
    let scan = pos
    while (scan < len && (body[scan] === " " || body[scan] === "\t")) scan += 1
    if (scan >= len || !isLineBreak(body[scan])) break
    pos = scan + 1
  }

  let spaces = 0
  while (pos < len && body[pos] === " " && spaces < 4) {
    pos += 1
    spaces += 1
  }
  if (spaces >= 4 || body[pos] !== "#") return { heading: null, body }
  pos += 1

  const afterHash = pos
  while (pos < len && (body[pos] === " " || body[pos] === "\t")) pos += 1
  if (pos === afterHash) return { heading: null, body }

  const lineStart = pos
  while (pos < len && !isLineBreak(body[pos])) pos += 1
  let heading = body.slice(lineStart, pos).trimEnd()
  let end = heading.length
  while (end > 0 && heading[end - 1] === "#") end -= 1
  if (end === 0 || heading[end - 1] === " " || heading[end - 1] === "\t") {
    heading = heading.slice(0, end).trimEnd()
  }
  if (!heading) return { heading: null, body }

  while (pos < len && isLineBreak(body[pos])) pos += 1
  return { heading, body: body.slice(pos) }
}

function extractReactText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractReactText).join("")
  if (isValidElement<{ children?: ReactNode }>(node)) return extractReactText(node.props.children)
  return ""
}

const BUNDLE_MD_COMPONENTS = {
  a: ({ href, children }: ComponentProps<"a">) => (
    <DocSafeLink href={href}>{children}</DocSafeLink>
  ),
  img: ({ src, alt }: ComponentProps<"img">) => {
    const clean = typeof src === "string" ? src.trim() : ""
    if (!clean || !isSafeDocUrl(clean, false)) return null
    return <img src={clean} alt={typeof alt === "string" ? alt : ""} loading="lazy" decoding="async" />
  },
  table: ({ children }: ComponentProps<"table">) => (
    <div className={styles.tableScroll}>
      <table>{children}</table>
    </div>
  ),
  pre: ({ children }: ComponentProps<"pre">) => {
    const codeChild = isValidElement<{ className?: string }>(children) ? children : null
    const langMatch = typeof codeChild?.props.className === "string"
      ? CODE_LANG_RE.exec(codeChild.props.className)
      : null
    const language = langMatch?.[1] ?? ""
    const code = extractReactText(children).replace(/\n$/, "")
    if (language.toLowerCase() === "mermaid" && code.trim().length > 0) {
      return <LazyMermaidDiagramBlock chart={code} surface="doc" showActions />
    }
    return <CodeBlockView language={language} code={code} />
  },
}

export function PageBundleAssetViewer({
  asset, skillSlug, canEdit, previewText, loading = false, loadError = null,
  editing = false, draftText = "", saving = false,
  onDraftChange, onSaveShortcut, onRetry, onDownload, onDelete,
}: {
  asset: AlookSkillAssetItem
  skillSlug?: string
  canEdit: boolean
  previewText?: string
  loading?: boolean
  loadError?: string | null
  editing?: boolean
  draftText?: string
  saving?: boolean
  onDraftChange?: (next: string) => void
  onSaveShortcut?: () => void
  onRetry?: () => void
  onDownload?: (asset: AlookSkillAssetItem) => void
  onDelete?: (asset: AlookSkillAssetItem) => void
}) {
  const slash = asset.path.lastIndexOf("/")
  const filename = asset.path.slice(slash + 1)
  const parentDir = slash > 0 ? asset.path.slice(0, slash + 1) : null
  const eyebrowPath = skillSlug ? `${skillSlug}/${parentDir ?? ""}` : (parentDir ?? "/")
  const previewable = isPreviewableBundleAsset(asset) && previewText !== undefined
  const previewKind = classifyBundlePreviewKind(asset)
  const language = TEXT_EXT_LANG[bundleAssetExtOf(asset.path)] ?? (bundleAssetExtOf(asset.path) || "text")
  const parsedMarkdown = useMemo(
    () => (previewable && previewKind === "markdown" ? splitMarkdownAssetHeading(previewText) : null),
    [previewKind, previewText, previewable],
  )
  const headerTitle = !editing && parsedMarkdown?.heading ? parsedMarkdown.heading : filename
  const headerEyebrow = !editing && parsedMarkdown?.heading
    ? (skillSlug ? `${skillSlug}/${asset.path}` : asset.path)
    : eyebrowPath

  return (
    <ScrollArea className={styles.scrollArea}>
      <div className={styles.layout} data-slot="skill-asset-viewer">
        <article className={styles.article}>
          <SkillEditorialHeader title={headerTitle} eyebrowCode={headerEyebrow} slot="skill-asset-header" />

          {editing ? (
            <div data-slot="skill-file-editor">
              <Textarea
                aria-label={filename}
                value={draftText}
                disabled={saving}
                onChange={(e) => onDraftChange?.(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault()
                    onSaveShortcut?.()
                  }
                }}
                className={cn(
                  "min-h-80 w-full resize-y rounded-xl border-0 bg-muted/35 p-3.5 font-mono text-xs",
                  "leading-relaxed text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                  "dark:bg-white/3 sm:text-13",
                )}
              />
            </div>
          ) : loading ? (
            <div role="status" aria-busy="true" className="space-y-2.5 rounded-xl bg-muted/35 p-4">
              <Skeleton className="h-4 w-1/3 rounded" />
              <Skeleton className="h-4 w-5/6 rounded" />
              <Skeleton className="h-4 w-2/3 rounded" />
            </div>
          ) : loadError ? (
            <div role="alert" className="flex flex-col items-center gap-3 rounded-2xl bg-muted/35 p-6 text-center">
              <p className="text-xs leading-relaxed text-muted-foreground">{loadError}</p>
              {onRetry && (
                <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
                  {m.common_action_retry()}
                </Button>
              )}
            </div>
          ) : previewable ? (
            previewKind === "markdown" && parsedMarkdown ? (
              <div
                data-slot="skill-file-preview"
                data-preview-kind="markdown"
                className={cn(styles.prose, styles.readerProse)}
              >
                {parsedMarkdown.body.trim() ? (
                  <CachedStaticMarkdownBlock
                    content={parsedMarkdown.body}
                    index={0}
                    components={BUNDLE_MD_COMPONENTS}
                    remarkPlugins={BUNDLE_MD_REMARK_PLUGINS}
                    rehypePlugins={BUNDLE_MD_REHYPE_PLUGINS}
                    isIncomplete={false}
                    shouldParseIncompleteMarkdown={false}
                    shouldNormalizeHtmlIndentation={false}
                  />
                ) : !parsedMarkdown.heading ? (
                  <p className="text-muted-foreground">{m.community_pages_doc_empty()}</p>
                ) : null}
              </div>
            ) : previewKind === "text" ? (
              <div
                data-slot="skill-file-preview"
                data-preview-kind="text"
                className="whitespace-pre-wrap wrap-break-word font-sans text-base leading-relaxed text-foreground"
              >
                {previewText.trim() ? previewText : (
                  <span className="text-muted-foreground">{m.community_pages_doc_empty()}</span>
                )}
              </div>
            ) : (
              <div data-slot="skill-file-preview" data-preview-kind="code">
                <CodeBlockView borderless language={language} code={previewText} />
              </div>
            )
          ) : (
            <div className="flex flex-col items-center gap-3 rounded-2xl bg-muted/35 p-6 text-center">
              <BundleAssetIcon path={asset.path} className="size-7 text-muted-foreground" />
              <div className="space-y-1">
                <p className="font-mono text-xs font-medium leading-snug text-foreground">{filename}</p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {m.community_pages_skill_preview_unavailable()}
                </p>
              </div>
            </div>
          )}

          {!editing && (
            <div className="mt-6 flex items-center justify-between gap-3" data-slot="skill-asset-actions">
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => onDownload?.(asset)}
                  className="h-8 gap-1.5 rounded-lg px-2.5 text-xs font-medium"
                >
                  <Download className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{m.nav_download()}</span>
                </Button>
                {canEdit && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onDelete?.(asset)}
                    className={cn(
                      "h-8 gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground",
                      "hover:bg-destructive/10 hover:text-destructive",
                    )}
                  >
                    <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{m.community_bots_local_triggers_delete_action()}</span>
                  </Button>
                )}
              </div>
              <span className="shrink-0 text-xs leading-snug tabular-nums text-muted-foreground">
                {formatBytes(asset.size)}
              </span>
            </div>
          )}
        </article>
      </div>
    </ScrollArea>
  )
}

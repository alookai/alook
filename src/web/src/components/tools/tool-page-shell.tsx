"use client"

import { useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import Link from "next/link"
import * as m from "#paraglide/messages"
import { AlertCircle, ArrowRight, ArrowUpRight, Check, ChevronDown, Code2Icon, Copy, Download, FileText, Link2, RotateCcw, Shield, TriangleAlertIcon, Upload } from "@/components/icons/lucide"
import technostalgia from "@/components/brand/technostalgia"
import landing from "@/components/home/landing-page.module.css"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { MAX_TEXT_TOOL_UPLOAD_BYTES, downloadTextFile, readBoundedLocalFile } from "@/lib/tools/tool-browser-actions"
import { TOOL_CONTAINER_CLASS, pluralize, type AuditCheck, type AuditStatus } from "@/lib/tools/tool-shared"

export const TOOL_SURFACE_CLASS = "border border-border bg-background"
export const TOOL_CHIP_CLASS = "h-auto min-h-9 rounded-lg px-2.5 py-1.5 text-xs data-[selected=true]:border-primary/50 data-[selected=true]:bg-primary/10 data-[selected=true]:font-semibold"
export const TOOL_SUMMARY_CLASS = "flex cursor-pointer list-none items-center justify-between gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
const TOOL_PRE_CLASS = "m-0 p-4 font-mono text-xs leading-relaxed wrap-break-word whitespace-pre-wrap"
export const TOOL_ACTION_BTN = "min-h-9 sm:min-h-8"
export const TOOL_TABS_SCROLL_CLASS = "max-w-full overflow-x-auto scrollbar-none py-2 -my-2"
export const TOOL_TABS_LIST_CLASS = "w-max max-w-none flex-nowrap justify-start whitespace-nowrap"
export const TOOL_SPLIT_CLASS = "grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:gap-6"
export const TOOL_BRIDGE_CLASS = "flex flex-wrap items-center justify-between gap-2 bg-primary/5 px-4 py-2.5 text-sm leading-snug"
export const TOOL_BRIDGE_LINK_CLASS = "inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-75 sm:whitespace-nowrap"
const TOOL_PAGE_FOCUS = "[&_a:focus-visible]:rounded-md [&_a:focus-visible]:outline-2 [&_a:focus-visible]:outline-offset-4 [&_a:focus-visible]:outline-ring [&_summary:not([data-slot=tool-summary]):focus-visible]:rounded-md [&_summary:not([data-slot=tool-summary]):focus-visible]:outline-2 [&_summary:not([data-slot=tool-summary]):focus-visible]:outline-offset-2 [&_summary:not([data-slot=tool-summary]):focus-visible]:outline-ring"

const subWin = (event: "popstate" | "hashchange") => (onChange: () => void) => {
  if (typeof window === "undefined") return () => {}
  window.addEventListener(event, onChange)
  return () => window.removeEventListener(event, onChange)
}
const subPopstate = subWin("popstate"), subHashchange = subWin("hashchange")

export const useUrlSearchParam = (key: string) =>
  useSyncExternalStore(subPopstate, () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get(key)), () => null)

export const useEmbedMode = () => useUrlSearchParam("embed") === "1"

export const useUrlConfigHash = () =>
  useSyncExternalStore(subHashchange, () => (typeof window === "undefined" ? "" : window.location.hash), () => "")

type FrameProps = { embedTitle: string; embedUrl: string; embedSubtitle: string; embedPoweredBy: string; header: ReactNode; hero: ReactNode; workbench: ReactNode; guide: ReactNode; footer: ReactNode }
export function ToolPageFrame({ embedTitle, embedUrl, embedSubtitle, embedPoweredBy, header, hero, workbench, guide, footer }: FrameProps) {
  if (useEmbedMode()) {
    return (
      <div className={`landing ${technostalgia.theme} ${landing.page} flex min-h-svh flex-col bg-(--landing-section-bg) p-4 text-foreground ${TOOL_PAGE_FOCUS}`} data-embed-mode="true">
        <div className="mx-auto mb-3 flex w-full max-w-295 flex-wrap items-center justify-between gap-2">
          <span className="font-heading text-base font-semibold">{embedTitle}</span>
          <a
            href={embedUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs font-medium underline underline-offset-4 hover:opacity-75"
          >
            {m.tools_shell_open_full_guide()}
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </div>
        <main className="flex-1">{workbench}</main>
        <footer className="mx-auto mt-3 flex w-full max-w-295 flex-wrap items-center justify-between gap-2 pt-2 text-xs text-muted-foreground">
          <span>{embedSubtitle}</span>
          <a href={embedUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-foreground underline underline-offset-4 hover:opacity-75">{embedPoweredBy}</a>
        </footer>
      </div>
    )
  }
  return (
    <div className={`landing ${technostalgia.theme} ${landing.page} flex min-h-svh flex-col bg-(--landing-section-bg) text-foreground ${TOOL_PAGE_FOCUS}`}>
      {header}
      <main className="flex-1">{hero}{workbench}{guide}</main>
      {footer}
    </div>
  )
}

type WorkbenchProps = { ariaLabel: string; mode: string; onModeChange: (v: string) => void; modeAriaLabel: string; modes: ReadonlyArray<{ id: string; label: string }>; headerRight?: ReactNode; children: ReactNode }
export function ToolWorkbenchSection({ ariaLabel, mode, onModeChange, modeAriaLabel, modes, headerRight, children }: WorkbenchProps) {
  const isEmbed = useEmbedMode()
  return (
    <section className={isEmbed ? "pb-3" : "pb-12"} aria-label={ariaLabel}>
      <div className={isEmbed ? "mx-auto w-full max-w-295" : TOOL_CONTAINER_CLASS}>
        <div data-slot="card" className="overflow-hidden rounded-2xl border border-border bg-card shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/30 px-3 py-2.5 sm:px-4">
            <Tabs value={mode} onValueChange={onModeChange} className="max-w-full">
              <div className={TOOL_TABS_SCROLL_CLASS}>
                <TabsList aria-label={modeAriaLabel} className={TOOL_TABS_LIST_CLASS}>
                  {modes.map((item) => (
                    <TabsTrigger key={item.id} value={item.id} className="shrink-0">
                      {item.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </div>
            </Tabs>
            {headerRight}
          </div>
          {children}
        </div>
      </div>
    </section>
  )
}

export function ToolSteps({ children, className }: { children: ReactNode; className?: string }) {
  return <ol className={`m-0 flex min-w-0 list-none flex-col gap-2 px-0 py-1 ${className ?? ""}`}>{children}</ol>
}

export function ToolStep({ step, title, hint, status = "active", action, children }: { step: number; title: string; hint?: string; status?: "active" | "done" | "idle"; action?: ReactNode; children: ReactNode }) {
  const badgeClass = status === "active" ? "bg-primary text-primary-foreground" : status === "done" ? "bg-primary/12 text-primary" : "border border-border text-muted-foreground"
  return (
    <li className="px-4 py-3.5 sm:px-5 sm:py-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-xs font-semibold tabular-nums ${badgeClass}`}>{step}</span>
          <div className="min-w-0">
            <span className="block font-heading text-sm font-semibold leading-5 text-foreground">{title}</span>
            {hint ? <p className="mt-0.5 mb-0 text-xs leading-snug text-muted-foreground">{hint}</p> : null}
          </div>
        </div>
        {action ? <div className="flex shrink-0 flex-wrap items-center gap-1.5">{action}</div> : null}
      </div>
      <div className="mt-2.5 flex flex-col gap-2.5">{children}</div>
    </li>
  )
}

export function ToolAdvancedDisclosure({ label, summary, defaultOpen, children }: { label: string; summary: string; defaultOpen?: boolean; children: ReactNode }) {
  return (
    <details open={defaultOpen} className="group mt-2">
      <summary data-slot="tool-summary" className={`${TOOL_SUMMARY_CLASS} rounded-xl bg-muted/25 mx-4 px-3.5 py-2.5 text-xs font-medium text-muted-foreground transition-colors group-open:rounded-b-none hover:text-foreground sm:mx-5`}>
        <span className="flex min-w-0 flex-col gap-0.5 text-left">
          <span className="text-foreground">{label}</span>
          <span className="font-mono text-xs wrap-break-word text-muted-foreground">{summary}</span>
        </span>
        <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="mx-4 mb-4 flex flex-col gap-3.5 rounded-b-xl bg-muted/25 px-3.5 pb-3.5 pt-2 sm:mx-5">{children}</div>
    </details>
  )
}

type PresetMenuProps = { triggerLabel: string; menuLabel: string; triggerTestId: string; icon?: ReactNode; items: ReadonlyArray<{ id: string; label: string; description: string; selected?: boolean }>; onSelect: (id: string) => void }
export function ToolPresetMenu({ triggerLabel, menuLabel, triggerTestId, icon, items, onSelect }: PresetMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="outline" size="sm" className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`} data-testid={triggerTestId} />}>
        {icon}<span>{triggerLabel}</span><ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[min(22rem,calc(100vw-2rem))] sm:w-96">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{menuLabel}</DropdownMenuLabel>
          {items.map((item) => (
            <DropdownMenuItem key={item.id} className="flex-col items-start gap-0.5 py-2" onClick={() => onSelect(item.id)}>
              <span className="flex w-full items-center justify-between gap-2 text-sm font-medium leading-snug">
                <span>{item.label}</span>
                {item.selected ? <Check className="size-3.5 text-primary" aria-hidden="true" /> : null}
              </span>
              <span className="text-xs leading-snug text-muted-foreground">{item.description}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type TextInputCardProps = {
  className?: string; stepNumber?: number; stepTitle?: string; presetTriggerLabel: string; presetMenuLabel: string; presetTriggerTestId: string; presetItems: PresetMenuProps["items"]; onSelectPreset: (id: string) => void
  extraToolbar?: ReactNode; rightBadges?: ReactNode; accept: string; uploadAriaLabel: string; uploadLabel: string; maxBytes?: number
  inputId: string; inputLabel: string; placeholder: string; textareaClassName?: string; value: string; onChange: (next: string) => void; onClear: () => void; onFileLoaded?: (text: string, name: string) => void
  footer?: ReactNode; children?: ReactNode
}
export function ToolTextInputCard(p: TextInputCardProps) {
  const [uploadedName, setUploadedName] = useState<string | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  async function handleFile(file: File | null | undefined) {
    const res = await readBoundedLocalFile(file, p.maxBytes ?? MAX_TEXT_TOOL_UPLOAD_BYTES)
    if (!res) return
    if ("error" in res) { setUploadError(res.error); return }
    setUploadError(null); setUploadedName(res.name)
    if (p.onFileLoaded) p.onFileLoaded(res.text, res.name)
    else p.onChange(res.text)
  }

  return (
    <div className={`flex min-w-0 flex-col gap-3.5 p-4 sm:p-5 ${p.className ?? ""}`} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void handleFile(e.dataTransfer.files?.[0]) }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {p.stepNumber ? <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary font-mono text-xs font-semibold text-primary-foreground tabular-nums">{p.stepNumber}</span> : null}
          {p.stepTitle ? <span className="font-heading text-sm font-semibold">{p.stepTitle}</span> : null}
        </div>
        {(p.rightBadges || uploadedName) ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {p.rightBadges}
            {uploadedName ? <Badge variant="outline" className="max-w-36 truncate font-mono text-xs">{uploadedName}</Badge> : null}
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <ToolPresetMenu triggerLabel={p.presetTriggerLabel} menuLabel={p.presetMenuLabel} triggerTestId={p.presetTriggerTestId} items={p.presetItems} onSelect={(id) => { setUploadedName(null); setUploadError(null); p.onSelectPreset(id) }} />
        {p.extraToolbar}
        <input ref={fileRef} type="file" accept={p.accept} className="sr-only" aria-label={p.uploadAriaLabel} onChange={(e) => { void handleFile(e.target.files?.[0]); e.target.value = "" }} />
        <Button type="button" variant="outline" size="sm" className={`${TOOL_ACTION_BTN} px-2.5 text-xs`} onClick={() => fileRef.current?.click()}><Upload className="size-3.5" aria-hidden="true" />{p.uploadLabel}</Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`}
          onClick={() => {
            setUploadedName(null)
            setUploadError(null)
            p.onClear()
          }}
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          {m.common_action_clear()}
        </Button>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={p.inputId} className="text-xs text-muted-foreground">{p.inputLabel}</Label>
        <Textarea id={p.inputId} value={p.value} onChange={(e) => { setUploadError(null); p.onChange(e.target.value) }} placeholder={p.placeholder} className={p.textareaClassName ?? "min-h-72 font-mono text-xs leading-relaxed sm:min-h-96"} />
        {uploadError ? <p role="alert" className="m-0 text-xs font-medium text-destructive">{uploadError}</p> : null}
        {p.footer}
      </div>
      {p.children}
    </div>
  )
}

export function ToolShareButton({ fallbackUrl, getHash, testId }: { fallbackUrl: string; getHash: () => string; testId: string }) {
  const isEmbed = useEmbedMode()
  const [copied, setCopied] = useTransientState<"share">(2000)
  if (isEmbed) return null
  const handleShare = async () => {
    const hash = getHash()
    const url = typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}${hash}` : `${fallbackUrl}${hash}`
    if (typeof window !== "undefined") window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`)
    try { await copyTextToClipboard(url); setCopied("share") } catch { /* ignore clipboard denial */ }
  }
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={TOOL_ACTION_BTN}
      onClick={() => void handleShare()}
      data-testid={testId}
    >
      {copied === "share" ? (
        <>
          <Check className="size-3.5" aria-hidden="true" />
          {m.tools_shell_link_copied()}
        </>
      ) : (
        <>
          <Link2 className="size-3.5" aria-hidden="true" />
          {m.tools_shell_share_link()}
        </>
      )}
    </Button>
  )
}

export function ToolEmbedDisclosure({
  label,
  snippet,
  testId,
  copied,
  onCopy,
}: {
  label: string
  snippet: string
  testId: string
  copied: boolean
  onCopy: () => void
}) {
  return (
    <details className="group">
      <summary data-slot="tool-summary" className={`${TOOL_SUMMARY_CLASS} rounded-b-2xl px-4 py-2.5 text-xs font-medium text-muted-foreground transition-colors group-open:rounded-b-none hover:text-foreground`}>
        <span className="inline-flex items-center gap-2"><Code2Icon className="size-3.5" aria-hidden="true" /><span>{label}</span></span>
        <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="flex flex-col gap-2.5 bg-muted/20 px-4 py-3">
        <pre className="m-0 rounded-lg bg-muted px-3 py-2.5 font-mono text-xs leading-normal wrap-break-word whitespace-pre-wrap" data-testid={testId}><code>{snippet}</code></pre>
        <div>
          <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={onCopy}>
            {copied ? (
              <>
                <Check className="size-3.5" aria-hidden="true" />
                {m.tools_shell_embed_copied()}
              </>
            ) : (
              <>
                <Copy className="size-3.5" aria-hidden="true" />
                {m.tools_shell_copy_embed()}
              </>
            )}
          </Button>
        </div>
      </div>
    </details>
  )
}

export function ToolSecretBanner({
  secretCount,
  actionLabel,
  onAction,
  actionTestId,
  bannerTestId,
  done,
  doneText,
}: {
  secretCount: number
  actionLabel: string
  onAction: () => void
  actionTestId: string
  bannerTestId: string
  done: boolean
  doneText: string
}) {
  if (secretCount > 0) {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 bg-destructive/10 px-4 py-2 text-xs text-foreground"
        data-testid={bannerTestId}
      >
        <span className="inline-flex items-center gap-1.5 font-medium">
          <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
          {m.tools_shell_secrets_found({
            countLabel: pluralize(secretCount, "hardcoded secret"),
          })}
        </span>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`}
          onClick={onAction}
          data-testid={actionTestId}
        >
          <Shield className="size-3.5" aria-hidden="true" />
          {actionLabel}
        </Button>
      </div>
    )
  }
  return done ? (
    <div className="flex items-center gap-1.5 bg-primary/8 px-4 py-2 font-mono text-xs text-foreground">
      <Check className="size-3.5 text-primary" aria-hidden="true" />
      {doneText}
    </div>
  ) : null
}

type OutputPanelProps = {
  tabs: ReadonlyArray<{ id: string; label: string }>; activeTab: string; onTabChange: (id: string) => void; tabsAriaLabel: string
  pathLabel: string; pathTestId: string; metaText: string; extraBadge?: ReactNode; topBanner?: ReactNode; previewTestId: string; content: string; filename: string; mimeType?: string
  disabled?: boolean; extraAction?: ReactNode; copySuccessHook?: { message: string; linkLabel?: string; href?: string }; bridge?: ReactNode; embed?: { label: string; snippet: string; testId: string }
}
export function ToolOutputPanel(p: OutputPanelProps) {
  const isEmbed = useEmbedMode()
  const [copiedState, setCopiedState] = useTransientState<"output" | "embed">(2000)
  const [showCopyHook, setShowCopyHook] = useState(false)
  const copy = (kind: "output" | "embed", text: string) => {
    void copyTextToClipboard(text).then(() => {
      setCopiedState(kind)
      if (kind === "output" && p.copySuccessHook) setShowCopyHook(true)
    }).catch(() => {})
  }

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex flex-col gap-2 bg-muted/20 px-4 py-2.5">
        {p.tabs.length > 1 ? (
          <Tabs value={p.activeTab} onValueChange={p.onTabChange} className="max-w-full">
            <div className={TOOL_TABS_SCROLL_CLASS}>
              <TabsList aria-label={p.tabsAriaLabel} className={TOOL_TABS_LIST_CLASS}>
                {p.tabs.map((t) => <TabsTrigger key={t.id} value={t.id} className={p.tabs.length >= 5 ? "shrink-0 text-xs" : "shrink-0"}>{t.label}</TabsTrigger>)}
              </TabsList>
            </div>
          </Tabs>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-xs font-medium text-foreground" data-testid={p.pathTestId}><FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="truncate">{p.pathLabel}</span></span>
            <span className="font-mono text-xs text-muted-foreground">· {p.metaText}</span>
            {p.extraBadge}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              className={TOOL_ACTION_BTN}
              disabled={p.disabled}
              onClick={() => copy("output", p.content)}
            >
              {copiedState === "output" ? (
                <>
                  <Check className="size-3.5" aria-hidden="true" />
                  {m.common_state_copied()}
                </>
              ) : (
                <>
                  <Copy className="size-3.5" aria-hidden="true" />
                  {m.common_action_copy()}
                </>
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={TOOL_ACTION_BTN}
              disabled={p.disabled}
              onClick={() => downloadTextFile(p.filename, p.content, p.mimeType)}
            >
              <Download className="size-3.5" aria-hidden="true" />
              {m.nav_download()}
            </Button>
            {p.extraAction}
            <span className="sr-only" role="status" aria-live="polite">
              {copiedState === "output"
                ? m.tools_shell_copied_sr()
                : copiedState === "embed"
                  ? m.tools_shell_embed_copied_sr()
                  : ""}
            </span>
          </div>
        </div>
      </div>
      {p.topBanner}
      <div className="flex h-96 min-w-0 flex-col bg-background/60 sm:h-118">
        {!isEmbed && p.copySuccessHook && showCopyHook ? (
          <div
            role="status"
            data-testid="tool-copy-download-hook"
            className="flex shrink-0 items-center justify-between gap-2 bg-primary/8 px-4 py-2 text-xs leading-snug text-foreground"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span>{p.copySuccessHook.message}</span>
              </span>
              <Link
                href={p.copySuccessHook.href ?? "/download"}
                className="inline-flex items-center gap-1 font-semibold whitespace-nowrap text-(--landing-accent-dim) underline underline-offset-4 hover:opacity-75 dark:text-(--landing-accent)"
              >
                {p.copySuccessHook.linkLabel ?? m.agents_rt_docs_download_alook()}
                <ArrowRight className="size-3 shrink-0" aria-hidden="true" />
              </Link>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowCopyHook(false)}
              className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              {m.tools_shell_dismiss()}
            </Button>
          </div>
        ) : null}
        <ScrollArea className="min-h-0 flex-1"><pre className={TOOL_PRE_CLASS} data-testid={p.previewTestId}><code>{p.content}</code></pre></ScrollArea>
      </div>
      {!isEmbed && p.bridge ? <div className={TOOL_BRIDGE_CLASS}>{p.bridge}</div> : null}
      {!isEmbed && p.embed ? <ToolEmbedDisclosure label={p.embed.label} snippet={p.embed.snippet} testId={p.embed.testId} copied={copiedState === "embed"} onCopy={() => copy("embed", p.embed!.snippet)} /> : null}
    </div>
  )
}

const STATUS_META: Record<AuditStatus, { order: number; label: string; variant: "destructive" | "outline" | "secondary" }> = {
  error: { order: 0, label: m.tools_audit_error(), variant: "destructive" },
  warning: { order: 1, label: m.tools_audit_warning(), variant: "outline" },
  pass: { order: 2, label: m.tools_audit_pass(), variant: "secondary" },
}

type AuditCardProps = { score: number; grade: string; scoreLabel: string; progressLabel: string; summary: string; metaText: string; checks: readonly AuditCheck[]; emptyHint: string; action?: ReactNode; footer?: ReactNode }
export function ToolAuditScoreCard({ score, grade, scoreLabel, progressLabel, summary, metaText, checks, emptyHint, action, footer }: AuditCardProps) {
  const tone = score >= 80 ? "pass" : score >= 55 ? "warn" : "error"
  const barClass = tone === "error" ? "bg-destructive" : tone === "warn" ? "bg-warning" : "bg-primary"
  const sorted = [...checks].sort((a, b) => STATUS_META[a.status].order - STATUS_META[b.status].order)
  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex flex-col gap-3 bg-muted/20 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-baseline gap-2">
            <span className="font-heading text-3xl font-semibold tabular-nums" data-testid="audit-score">{score}</span>
            <span className="text-sm text-muted-foreground">{scoreLabel}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2" aria-live="polite">
            {action}
            <Badge
              variant={tone === "error" ? "destructive" : tone === "warn" ? "outline" : "secondary"}
              className="font-mono text-xs"
              data-testid="audit-grade"
            >
              {m.tools_audit_grade({ grade })}
            </Badge>
          </div>
        </div>
        <div role="progressbar" aria-label={progressLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={score} className="h-2 w-full overflow-hidden rounded-full bg-muted">
          <div className={`h-full rounded-full ${barClass}`} style={{ width: `${score}%` }} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{summary}</span>
          <span className="font-mono tabular-nums">{metaText}</span>
        </div>
      </div>
      {sorted.length === 0 ? (
        <div className="p-5 text-sm text-muted-foreground">{emptyHint}</div>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 px-0 py-2" data-testid="audit-diagnostics">
          {sorted.map((item) => {
            const meta = STATUS_META[item.status]
            return (
              <li key={item.id} className="flex flex-col gap-1 px-4 py-2 sm:px-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-sm font-semibold">
                    {item.status === "error" ? <AlertCircle className="size-4 text-destructive" aria-hidden="true" /> : item.status === "warning" ? <TriangleAlertIcon className="size-4 text-warning" aria-hidden="true" /> : <Check className="size-4 text-primary" aria-hidden="true" />}
                    {item.title}
                  </span>
                  <Badge variant={meta.variant} className="text-xs">{meta.label}</Badge>
                </div>
                <p className="m-0 text-sm leading-snug text-muted-foreground">{item.detail}</p>
                {item.fix ? (
                  <p className="m-0 text-xs leading-snug text-foreground">
                    <span className="font-semibold">{m.tools_audit_fix_label()}</span> {item.fix}
                  </p>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {footer}
    </div>
  )
}

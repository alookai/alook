"use client"

import { useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { AlertCircle, ArrowUpRight, Check, ChevronDown, Code2Icon, Copy, Download, FileText, Link2, RotateCcw, TriangleAlertIcon, Upload } from "@/components/icons/lucide"
import technostalgia from "@/components/brand/technostalgia"
import landing from "@/components/home/landing-page.module.css"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { MAX_TEXT_TOOL_UPLOAD_BYTES, downloadTextFile, readBoundedLocalFile } from "@/lib/tools/tool-browser-actions"
import { TOOL_CONTAINER_CLASS, type AuditCheck, type AuditStatus } from "@/lib/tools/tool-shared"

export const TOOL_CARD_CLASS = "rounded-2xl border border-border bg-card shadow-xs"
export const TOOL_SURFACE_CLASS = "border border-border bg-background"
export const TOOL_CHIP_CLASS = "h-auto min-h-11 rounded-lg px-3 py-1.5 text-xs sm:min-h-9 data-[selected=true]:border-primary/50 data-[selected=true]:bg-primary/10 data-[selected=true]:font-semibold"
export const TOOL_SUMMARY_CLASS = "flex cursor-pointer list-none items-center justify-between gap-2 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
const TOOL_PRE_CLASS = "m-0 p-4 font-mono text-xs leading-relaxed wrap-break-word whitespace-pre-wrap"
export const TOOL_ACTION_BTN = "min-h-11 sm:min-h-8"
export const TOOL_TABS_LIST_CLASS = "h-auto max-w-full flex-wrap justify-start gap-1 overflow-visible rounded-2xl!"
export const TOOL_BRIDGE_CLASS = "flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/8 px-3.5 py-3 text-sm leading-snug"
export const TOOL_BRIDGE_LINK_CLASS = "inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-75 sm:whitespace-nowrap"
const TOOL_PAGE_FOCUS = "[&_a:focus-visible]:rounded-md [&_a:focus-visible]:outline-2 [&_a:focus-visible]:outline-offset-4 [&_a:focus-visible]:outline-ring [&_summary:not([data-slot=tool-summary]):focus-visible]:rounded-md [&_summary:not([data-slot=tool-summary]):focus-visible]:outline-2 [&_summary:not([data-slot=tool-summary]):focus-visible]:outline-offset-2 [&_summary:not([data-slot=tool-summary]):focus-visible]:outline-ring"

const subWin = (event: "popstate" | "hashchange") => (onChange: () => void) => {
  if (typeof window === "undefined") return () => {}
  window.addEventListener(event, onChange)
  return () => window.removeEventListener(event, onChange)
}
const subPopstate = subWin("popstate")
const subHashchange = subWin("hashchange")

export const useEmbedMode = () =>
  useSyncExternalStore(subPopstate, () => (typeof window === "undefined" ? false : new URLSearchParams(window.location.search).get("embed") === "1"), () => false)

export const useUrlConfigHash = () =>
  useSyncExternalStore(subHashchange, () => (typeof window === "undefined" ? "" : window.location.hash), () => "")

type FrameProps = { embedTitle: string; embedUrl: string; embedSubtitle: string; embedPoweredBy: string; header: ReactNode; hero: ReactNode; workbench: ReactNode; guide: ReactNode; footer: ReactNode }
export function ToolPageFrame({ embedTitle, embedUrl, embedSubtitle, embedPoweredBy, header, hero, workbench, guide, footer }: FrameProps) {
  if (useEmbedMode()) {
    return (
      <div className={`landing ${technostalgia.theme} ${landing.page} flex min-h-svh flex-col bg-(--landing-section-bg) p-4 text-foreground ${TOOL_PAGE_FOCUS}`} data-embed-mode="true">
        <div className="mx-auto mb-3 flex w-full max-w-295 flex-wrap items-center justify-between gap-2">
          <span className="font-heading text-base font-semibold">{embedTitle}</span>
          <a href={embedUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium underline underline-offset-4 hover:opacity-75">Open full guide<ArrowUpRight className="size-3.5" aria-hidden="true" /></a>
        </div>
        <main className="flex-1">{workbench}</main>
        <footer className="mx-auto flex w-full max-w-295 flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-xs text-muted-foreground">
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

type WorkbenchProps = { ariaLabel: string; mode: string; onModeChange: (v: string) => void; modeAriaLabel: string; modes: ReadonlyArray<{ id: string; label: string }>; children: ReactNode }
export function ToolWorkbenchSection({ ariaLabel, mode, onModeChange, modeAriaLabel, modes, children }: WorkbenchProps) {
  const isEmbed = useEmbedMode()
  return (
    <section className={isEmbed ? "pb-3" : "pb-14"} aria-label={ariaLabel}>
      <div className={isEmbed ? "mx-auto w-full max-w-295" : TOOL_CONTAINER_CLASS}>
        <div className="mb-4 flex items-center">
          <Tabs value={mode} onValueChange={onModeChange}>
            <TabsList aria-label={modeAriaLabel} className={TOOL_TABS_LIST_CLASS}>{modes.map((m) => <TabsTrigger key={m.id} value={m.id}>{m.label}</TabsTrigger>)}</TabsList>
          </Tabs>
        </div>
        {children}
      </div>
    </section>
  )
}

type PresetMenuProps = { triggerLabel: string; menuLabel: string; triggerTestId: string; icon?: ReactNode; items: ReadonlyArray<{ id: string; label: string; description: string; selected?: boolean }>; onSelect: (id: string) => void }
export function ToolPresetMenu({ triggerLabel, menuLabel, triggerTestId, icon, items, onSelect }: PresetMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="outline" size="sm" className={`${TOOL_ACTION_BTN} gap-1.5 px-3 text-xs`} data-testid={triggerTestId} />}>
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
  className?: string; presetTriggerLabel: string; presetMenuLabel: string; presetTriggerTestId: string; presetItems: PresetMenuProps["items"]; onSelectPreset: (id: string) => void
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
    <Card className={`${TOOL_CARD_CLASS} gap-4 p-4 sm:p-5 ${p.className ?? ""}`} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void handleFile(e.dataTransfer.files?.[0]) }}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <ToolPresetMenu triggerLabel={p.presetTriggerLabel} menuLabel={p.presetMenuLabel} triggerTestId={p.presetTriggerTestId} items={p.presetItems} onSelect={(id) => { setUploadedName(null); setUploadError(null); p.onSelectPreset(id) }} />
          {p.extraToolbar}
          <input ref={fileRef} type="file" accept={p.accept} className="sr-only" aria-label={p.uploadAriaLabel} onChange={(e) => { void handleFile(e.target.files?.[0]); e.target.value = "" }} />
          <Button type="button" variant="outline" size="sm" className={`${TOOL_ACTION_BTN} px-3 text-xs`} onClick={() => fileRef.current?.click()}><Upload className="size-3.5" aria-hidden="true" />{p.uploadLabel}</Button>
          <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2.5 text-xs text-muted-foreground`} onClick={() => { setUploadedName(null); setUploadError(null); p.onClear() }}><RotateCcw className="size-3.5" aria-hidden="true" />Clear</Button>
        </div>
        {(p.rightBadges || uploadedName) ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {p.rightBadges}
            {uploadedName ? <Badge variant="outline" className="max-w-36 truncate font-mono text-xs">{uploadedName}</Badge> : null}
          </div>
        ) : null}
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor={p.inputId}>{p.inputLabel}</Label>
        <Textarea id={p.inputId} value={p.value} onChange={(e) => { setUploadError(null); p.onChange(e.target.value) }} placeholder={p.placeholder} className={p.textareaClassName ?? "min-h-80 font-mono text-xs leading-relaxed sm:min-h-104"} />
        {uploadError ? <p role="alert" className="m-0 text-xs font-medium text-destructive">{uploadError}</p> : null}
        {p.footer}
      </div>
      {p.children}
    </Card>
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
    <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={() => void handleShare()} data-testid={testId}>
      {copied === "share" ? <><Check className="size-3.5" aria-hidden="true" />Link copied</> : <><Link2 className="size-3.5" aria-hidden="true" />Share link</>}
    </Button>
  )
}

export function ToolEmbedDisclosure({ label, snippet, testId, copied, onCopy }: { label: string; snippet: string; testId: string; copied: boolean; onCopy: () => void }) {
  return (
    <details className={`${TOOL_SURFACE_CLASS} overflow-hidden rounded-xl`}>
      <summary data-slot="tool-summary" className={`${TOOL_SUMMARY_CLASS} px-3.5 py-2.5 text-sm font-medium`}>
        <span className="inline-flex items-center gap-2"><Code2Icon className="size-4" aria-hidden="true" /><span>{label}</span></span>
        <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
      </summary>
      <div className="flex flex-col gap-2.5 border-t border-border px-3.5 py-3">
        <pre className="m-0 rounded-lg bg-muted px-3 py-2.5 font-mono text-xs leading-normal wrap-break-word whitespace-pre-wrap" data-testid={testId}><code>{snippet}</code></pre>
        <div>
          <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={onCopy}>
            {copied ? <><Check className="size-3.5" aria-hidden="true" />Embed code copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy embed code</>}
          </Button>
        </div>
      </div>
    </details>
  )
}

type OutputPanelProps = {
  tabs: ReadonlyArray<{ id: string; label: string }>; activeTab: string; onTabChange: (id: string) => void; tabsAriaLabel: string
  pathLabel: string; pathTestId: string; metaText: string; extraBadge?: ReactNode; previewTestId: string; content: string; filename: string; mimeType?: string
  disabled?: boolean; extraAction?: ReactNode; bridge?: ReactNode; embed?: { label: string; snippet: string; testId: string }
}
export function ToolOutputPanel(p: OutputPanelProps) {
  const isEmbed = useEmbedMode()
  const [copiedState, setCopiedState] = useTransientState<"output" | "embed">(2000)
  const copy = (kind: "output" | "embed", text: string) => { void copyTextToClipboard(text).then(() => setCopiedState(kind)).catch(() => {}) }

  return (
    <Card className={`${TOOL_CARD_CLASS} gap-4 p-4 sm:p-5 ${isEmbed ? "" : "lg:sticky lg:top-19"}`}>
      {p.tabs.length > 1 ? (
        <Tabs value={p.activeTab} onValueChange={p.onTabChange}>
          <TabsList aria-label={p.tabsAriaLabel} className={TOOL_TABS_LIST_CLASS}>
            {p.tabs.map((t) => <TabsTrigger key={t.id} value={t.id} className={p.tabs.length >= 5 ? "shrink-0 text-xs" : "shrink-0"}>{t.label}</TabsTrigger>)}
          </TabsList>
        </Tabs>
      ) : null}
      <CardHeader className="flex flex-wrap items-center justify-between gap-3 p-0">
        <div className="flex flex-wrap items-center gap-2">
          {p.extraBadge}
          <Badge variant="secondary" className="gap-1 font-mono text-xs" data-testid={p.pathTestId}><FileText className="size-3.5" aria-hidden="true" />{p.pathLabel}</Badge>
          <span className="font-mono text-xs text-muted-foreground">{p.metaText}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" className={TOOL_ACTION_BTN} disabled={p.disabled} onClick={() => copy("output", p.content)}>
            {copiedState === "output" ? <><Check className="size-3.5" aria-hidden="true" />Copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy</>}
          </Button>
          <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} disabled={p.disabled} onClick={() => downloadTextFile(p.filename, p.content, p.mimeType)}>
            <Download className="size-3.5" aria-hidden="true" />Download
          </Button>
          {p.extraAction}
          <span className="sr-only" role="status" aria-live="polite">{copiedState === "output" ? "Copied to clipboard" : copiedState === "embed" ? "Embed code copied to clipboard" : ""}</span>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <div className={`${TOOL_SURFACE_CLASS} overflow-hidden rounded-xl`}>
          <ScrollArea className="h-90 sm:h-112"><pre className={TOOL_PRE_CLASS} data-testid={p.previewTestId}><code>{p.content}</code></pre></ScrollArea>
        </div>
      </CardContent>
      {!isEmbed && p.bridge ? <div className={TOOL_BRIDGE_CLASS}>{p.bridge}</div> : null}
      {!isEmbed && p.embed ? <ToolEmbedDisclosure label={p.embed.label} snippet={p.embed.snippet} testId={p.embed.testId} copied={copiedState === "embed"} onCopy={() => copy("embed", p.embed!.snippet)} /> : null}
    </Card>
  )
}

const STATUS_META: Record<AuditStatus, { order: number; label: string; variant: "destructive" | "outline" | "secondary" }> = {
  error: { order: 0, label: "Error", variant: "destructive" },
  warning: { order: 1, label: "Warning", variant: "outline" },
  pass: { order: 2, label: "Pass", variant: "secondary" },
}

type AuditCardProps = { score: number; grade: string; scoreLabel: string; progressLabel: string; summary: string; metaText: string; checks: readonly AuditCheck[]; emptyHint: string; action?: ReactNode }
export function ToolAuditScoreCard({ score, grade, scoreLabel, progressLabel, summary, metaText, checks, emptyHint, action }: AuditCardProps) {
  const isEmbed = useEmbedMode()
  const tone = score >= 80 ? "pass" : score >= 55 ? "warn" : "error"
  const barClass = tone === "error" ? "bg-destructive" : tone === "warn" ? "bg-warning" : "bg-primary"
  const sorted = [...checks].sort((a, b) => STATUS_META[a.status].order - STATUS_META[b.status].order)
  return (
    <Card className={`${TOOL_CARD_CLASS} gap-4 p-4 sm:p-5 ${isEmbed ? "" : "lg:sticky lg:top-19"}`}>
      <CardHeader className="flex flex-col gap-3 p-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-baseline gap-2">
            <span className="font-heading text-3xl font-semibold tabular-nums" data-testid="audit-score">{score}</span>
            <span className="text-sm text-muted-foreground">{scoreLabel}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2" aria-live="polite">
            {action}
            <Badge variant={tone === "error" ? "destructive" : tone === "warn" ? "outline" : "secondary"} className="font-mono text-xs" data-testid="audit-grade">Grade {grade}</Badge>
          </div>
        </div>
        <div role="progressbar" aria-label={progressLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={score} className="h-2 w-full overflow-hidden rounded-full bg-muted">
          <div className={`h-full rounded-full ${barClass}`} style={{ width: `${score}%` }} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{summary}</span>
          <span className="font-mono tabular-nums">{metaText}</span>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {sorted.length === 0 ? (
          <div className={`${TOOL_SURFACE_CLASS} rounded-xl p-4 text-sm text-muted-foreground`}>{emptyHint}</div>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2.5 p-0" data-testid="audit-diagnostics">
            {sorted.map((item) => {
              const meta = STATUS_META[item.status]
              return (
                <li key={item.id} className={`${TOOL_SURFACE_CLASS} flex flex-col gap-1.5 rounded-xl p-3`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-sm font-semibold">
                      {item.status === "error" ? <AlertCircle className="size-4 text-destructive" aria-hidden="true" /> : item.status === "warning" ? <TriangleAlertIcon className="size-4 text-warning" aria-hidden="true" /> : <Check className="size-4 text-primary" aria-hidden="true" />}
                      {item.title}
                    </span>
                    <Badge variant={meta.variant} className="text-xs">{meta.label}</Badge>
                  </div>
                  <p className="m-0 text-sm leading-snug text-muted-foreground">{item.detail}</p>
                  {item.fix ? <p className="m-0 text-xs leading-snug text-foreground"><span className="font-semibold">Fix:</span> {item.fix}</p> : null}
                </li>
              )
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  AlertCircle, ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Code2Icon,
  ImagePlus, ListFilter, Lock, Maximize, Minimize, Pencil, Plus, RefreshCw, Trash2, XIcon,
} from "@/components/icons/lucide"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { applicationKey, assertApplicationOwner, captureApplicationOwner, useApplicationOwner } from "@/lib/application-owner"
import {
  countSlideClicks, defaultSlideFontForTheme, normalizeSlideHexColor, parseSlidesDeck, serializeSlidesDeck,
  SLIDE_ACCENT_SWATCHES, SLIDE_FONTS, SLIDE_LAYOUTS, SLIDE_THEMES, SLIDE_TONES,
  type SlideItem, type SlidesDeck, type SlideTheme,
} from "@alook/shared/slide-markdown"
import { scopeSlideThemeCss } from "@alook/shared/slide-theme-css"
import {
  AlookDocConflictError, classifyPageViewerError, fetchDocContent, saveDocContent, uploadPageAsset,
  type AlookDocConflictSnapshot, type AlookDocPayload, type AlookPageOpenTarget,
} from "@/lib/community/media/open-artifact"
import { useConsumePrefetchedDoc } from "@/hooks/community/use-page-viewer-prefetch"
import { useSlideKeyboardNav } from "@/hooks/community/use-slides-stage"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { SlideStage, SlideThumb } from "./alook-slides-stage"
import styles from "./alook-slides.module.css"

const CORNER_CLUSTER_CLASS = "absolute top-3 right-3 z-20 flex items-center gap-0.5 rounded-full border border-border bg-card p-1 text-foreground shadow-sm"
const THEME_META: Record<SlideTheme, { label: string; bg: string; accent: string }> = {
  "alook-light": { label: "Alook Light", bg: "#faf6ee", accent: "#3d67a8" },
  "alook-dark": { label: "Alook Dark", bg: "#0d0d0d", accent: "#5b7cff" },
  paper: { label: "Paper", bg: "#faf6ee", accent: "#5e5446" },
  swiss: { label: "Swiss", bg: "#ffffff", accent: "#141414" },
  editorial: { label: "Editorial", bg: "#f7f2e7", accent: "#c84b31" },
  noir: { label: "Noir", bg: "#12141a", accent: "#9aa1b0" },
}

export function AlookSlidesSheetSurface({
  openNonce, page, sourceMessageId, open, fullscreen, onToggleFullscreen, onClose, titleSlot, shareTrigger,
}: {
  openNonce: number
  page: AlookPageOpenTarget | null
  sourceMessageId?: string
  open: boolean
  fullscreen: boolean
  onToggleFullscreen: () => void
  onClose: () => void
  titleSlot: (title: string, srOnly?: boolean) => React.ReactNode
  shareTrigger: (pageId: string) => React.ReactNode
}) {
  const owner = useApplicationOwner()
  const { initialData: prefetched, consumeInFlightPrefetch } = useConsumePrefetchedDoc(page?.id ?? null, sourceMessageId, open)
  const [savedDoc, setSavedDoc] = useState<AlookDocPayload | null>(null)
  const [editing, setEditing] = useState(false)
  const [draftMarkdown, setDraftMarkdown] = useState("")
  const [useCustomTheme, setUseCustomTheme] = useState(false)
  const [slideIdx, setSlideIdx] = useState(0)
  const [clickStep, setClickStep] = useState(0)
  const [showGrid, setShowGrid] = useState(false)
  const [showMd, setShowMd] = useState(false)
  const [saving, setSaving] = useState(false)
  const [uploadingImg, setUploadingImg] = useState(false)
  const [conflict, setConflict] = useState<AlookDocConflictSnapshot | null>(null)
  const [customHex, setCustomHex] = useState("")
  const fileInputRef = useRef<HTMLInputElement>(null)

  const docQuery = useQuery({
    queryKey: applicationKey(owner, "alook-doc-content", page?.id ?? null, sourceMessageId ?? null, openNonce),
    enabled: open && page !== null,
    initialData: prefetched,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      assertApplicationOwner(token, signal)
      if (!page) throw new Error("No slides selected")
      const inFlight = await consumeInFlightPrefetch(signal)
      assertApplicationOwner(token, signal)
      if (inFlight) return inFlight
      const result = await fetchDocContent(page.id, { signal, sourceMessageId })
      assertApplicationOwner(token, signal)
      return result
    },
  }, owner.queryClient)

  const doc = savedDoc ?? docQuery.data ?? null
  const activeMarkdown = editing ? draftMarkdown : (doc?.markdown ?? "")
  const deck = useMemo(() => parseSlidesDeck(activeMarkdown), [activeMarkdown])
  const safeIdx = Math.min(slideIdx, Math.max(0, deck.slides.length - 1))
  const currentSlide = deck.slides[safeIdx] ?? deck.slides[0]!
  const maxClicks = countSlideClicks(currentSlide)
  const activeThemeCss = editing ? (useCustomTheme ? (doc?.themeCss ?? null) : null) : (doc?.themeCss ?? null)
  const isDirty = editing && doc !== null && (draftMarkdown !== doc.markdown || useCustomTheme !== Boolean(doc.themeCss))
  const displayTitle = doc?.title ?? page?.title ?? "Slides"
  const assetBaseUrl = useMemo(() => {
    if (!page) return "/api/community/pages/none/assets"
    const base = `/api/community/pages/${encodeURIComponent(page.id)}/assets`
    const srcId = sourceMessageId?.trim()
    return srcId ? `${base}?sourceMessageId=${encodeURIComponent(srcId)}` : base
  }, [page, sourceMessageId])

  const commitDeck = useCallback((fn: (prev: SlidesDeck) => SlidesDeck) => setDraftMarkdown(serializeSlidesDeck(fn(deck))), [deck])
  const updateCurrentSlide = useCallback((patch: Partial<SlideItem>) => {
    commitDeck((prev) => ({ ...prev, slides: prev.slides.map((s, i) => (i === safeIdx ? { ...s, ...patch } : s)) }))
  }, [commitDeck, safeIdx])

  const goNext = useCallback(() => {
    if (!editing && clickStep < maxClicks) { setClickStep((c) => c + 1); return }
    if (safeIdx < deck.slides.length - 1) { setSlideIdx(safeIdx + 1); setClickStep(0) }
  }, [clickStep, deck.slides.length, editing, maxClicks, safeIdx])

  const goPrev = useCallback(() => {
    if (!editing && clickStep > 0) { setClickStep((c) => c - 1); return }
    if (safeIdx > 0) {
      const prevIdx = safeIdx - 1
      setSlideIdx(prevIdx)
      setClickStep(editing ? 0 : countSlideClicks(deck.slides[prevIdx]!))
    }
  }, [clickStep, deck.slides, editing, safeIdx])

  const toggleGrid = useCallback(() => setShowGrid((v) => !v), [])
  const closeGrid = useCallback(() => setShowGrid(false), [])
  useSlideKeyboardNav({ enabled: open, showGrid, onNext: goNext, onPrev: goPrev, onToggleGrid: toggleGrid, onCloseGrid: closeGrid })

  const handleEnterEdit = useCallback(() => {
    if (!doc?.canEdit) return
    setDraftMarkdown(doc.markdown)
    setUseCustomTheme(Boolean(doc.themeCss))
    setConflict(null)
    setShowGrid(false)
    setEditing(true)
  }, [doc])

  const performSave = useCallback(async (overrideEtag?: string) => {
    if (!doc || !page || saving) return
    setSaving(true)
    setConflict(null)
    try {
      const clearCustomTheme = Boolean(doc.themeCss) && !useCustomTheme
      const updated = await saveDocContent(page.id, {
        markdown: draftMarkdown,
        ...(clearCustomTheme ? { themeCss: null } : {}),
        ifMatch: overrideEtag ?? doc.etag,
        sourceMessageId,
      })
      setSavedDoc(updated)
      setDraftMarkdown(updated.markdown)
      setUseCustomTheme(Boolean(updated.themeCss))
      setEditing(false)
      toast.success("Slides saved")
    } catch (error) {
      if (error instanceof AlookDocConflictError) { setConflict(error.current ?? null); toast.error("Slides were updated elsewhere") }
      else toast.error(error instanceof Error ? error.message : "Could not save slides")
    } finally {
      setSaving(false)
    }
  }, [doc, draftMarkdown, page, saving, sourceMessageId, useCustomTheme])

  const handleImageUpload = useCallback(async (file: File) => {
    if (!page || uploadingImg) return
    setUploadingImg(true)
    try {
      const res = await uploadPageAsset(page.id, file, { sourceMessageId })
      const alt = file.name.replace(/\.[^.]+$/, "").slice(0, 60) || "Slide image"
      updateCurrentSlide({ body: `${currentSlide.body.trim()}\n\n![${alt}](${res.path})`.trim() })
      toast.success("Image added")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not upload image")
    } finally {
      setUploadingImg(false)
    }
  }, [currentSlide.body, page, sourceMessageId, updateCurrentSlide, uploadingImg])

  const handleAddSlide = () => {
    commitDeck((p) => { const n = [...p.slides]; n.splice(safeIdx + 1, 0, { layout: "default", tone: "surface", clicks: false, body: "## New slide\n\nAdd key points here." }); return { ...p, slides: n } })
    setSlideIdx(safeIdx + 1)
  }
  const handleMoveSlide = (dir: -1 | 1) => {
    const target = safeIdx + dir
    if (target < 0 || target >= deck.slides.length) return
    commitDeck((p) => { const n = [...p.slides]; const [m] = n.splice(safeIdx, 1); n.splice(target, 0, m!); return { ...p, slides: n } })
    setSlideIdx(target)
  }
  const handleDeleteSlide = () => {
    if (deck.slides.length <= 1) return
    commitDeck((p) => ({ ...p, slides: p.slides.filter((_, i) => i !== safeIdx) }))
    setSlideIdx(Math.max(0, safeIdx - 1))
  }

  const showHeader = Boolean(doc?.canEdit)
  const errorInfo = docQuery.isError && !doc ? classifyPageViewerError(docQuery.error) : null
  const counterLabel = `${String(safeIdx + 1).padStart(2, "0")} / ${String(deck.slides.length).padStart(2, "0")}`
  const scopeId = `slides-${(page?.id ?? "none").replace(/[^A-Za-z0-9_-]/g, "")}`
  const scopedThemeCss = useMemo(
    () => (activeThemeCss ? scopeSlideThemeCss(activeThemeCss, `[data-slide-scope="${scopeId}"]`, assetBaseUrl) : ""),
    [activeThemeCss, assetBaseUrl, scopeId],
  )

  return (
    <div className={`${styles.shell} alook-slide-stage`} data-slide-scope={scopeId} data-theme={activeThemeCss ? "custom" : deck.theme} data-font={deck.font} data-slide-font={deck.font} style={deck.accent ? ({ "--slide-accent": deck.accent } as React.CSSProperties) : undefined}>
      {scopedThemeCss && <style>{scopedThemeCss}</style>}
      {showHeader ? (
        <header data-testid={tid.slidesHeader} className={styles.floatingHeader}>
          <div className={`${styles.floatingTitle} flex min-w-0 items-baseline gap-2.5`}>
            {titleSlot(displayTitle, false)}
            <span data-testid={tid.slidesCounter} className="hidden shrink-0 font-mono text-xs tabular-nums opacity-70 sm:inline">{counterLabel}</span>
            {editing && <span className={cn("size-1.5 shrink-0 rounded-full", isDirty ? "bg-warning" : "bg-primary")} aria-hidden="true" />}
          </div>

          <div className="flex shrink-0 items-center gap-0.5 rounded-full border border-border bg-card px-1.5 py-1 text-foreground shadow-sm">
            <Button type="button" variant={showGrid ? "secondary" : "ghost"} size="sm" data-testid={tid.slidesGridTrigger} onClick={() => setShowGrid((v) => !v)} className="hidden h-8 px-2 text-xs font-medium sm:inline-flex">Grid</Button>
            <Button type="button" variant={showMd ? "secondary" : "ghost"} size="sm" data-testid={tid.slidesMdTrigger} onClick={() => setShowMd((v) => !v)} className="h-8 gap-1 px-2 text-xs font-medium">
              <Code2Icon className="size-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">MD</span>
            </Button>

            {editing && (
              <>
                <Popover>
                  <PopoverTrigger render={<Button type="button" variant="ghost" size="sm" data-testid={tid.slidesLayoutTrigger} className="h-8 gap-1 px-2 text-xs font-medium" />}>
                    <ListFilter className="size-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">Layout</span>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-56 p-3">
                    <p className="mb-2 text-xs font-medium text-foreground">Slide layout</p>
                    <div className="grid grid-cols-2 gap-1.5">
                      {SLIDE_LAYOUTS.map((l) => (
                        <Button key={l} type="button" size="sm" variant={currentSlide.layout === l ? "default" : "outline"} onClick={() => updateCurrentSlide({ layout: l })} className="h-8 text-xs capitalize">{l}</Button>
                      ))}
                    </div>
                    <label className="mt-3 flex items-center justify-between gap-2 text-xs text-foreground">
                      <span>Step-by-step clicks</span>
                      <input type="checkbox" checked={currentSlide.clicks} onChange={(e) => updateCurrentSlide({ clicks: e.target.checked })} />
                    </label>
                  </PopoverContent>
                </Popover>

                <Popover>
                  <PopoverTrigger render={<IconButton type="button" variant="ghost" size="icon-sm" data-testid={tid.slidesImageTrigger} tooltip="Add image" className="size-8" />}>
                    <ImagePlus className="size-4" aria-hidden="true" />
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-60 p-3">
                    <p className="mb-2 text-xs font-medium text-foreground">Slide image</p>
                    <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleImageUpload(f); e.target.value = "" }} />
                    <Button type="button" size="sm" variant="secondary" disabled={uploadingImg} onClick={() => fileInputRef.current?.click()} className="w-full text-xs">{uploadingImg ? "Uploading…" : "Upload image (≤ 5 MiB)"}</Button>
                    <p className="mt-2 text-xs text-muted-foreground">Or drag and drop onto the slide.</p>
                  </PopoverContent>
                </Popover>
              </>
            )}

            <Popover>
              <PopoverTrigger render={<button type="button" aria-label="Deck and slide style" data-testid={tid.slidesStyleTrigger} onClick={() => { if (!editing && doc?.canEdit) handleEnterEdit() }} className="inline-flex size-8 items-center justify-center rounded-full outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1" />}>
                <span className="size-4 rounded-full border border-border" style={{ background: currentSlide.accent ?? deck.accent ?? "#3D67A8" }} />
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 p-3">
                <div className="flex flex-col gap-3">
                  <div>
                    <p className="mb-1.5 text-xs font-medium text-foreground">Deck theme</p>
                    {doc?.themeCss && (
                      <Button
                        type="button"
                        size="sm"
                        variant={activeThemeCss ? "default" : "outline"}
                        aria-pressed={Boolean(activeThemeCss)}
                        onClick={() => setUseCustomTheme(true)}
                        className="mb-1.5 h-7 w-full justify-between px-2.5 text-xs"
                      >
                        <span>Custom</span>
                        <span className={cn("font-mono text-xs", activeThemeCss ? "opacity-80" : "text-muted-foreground")}>theme.css</span>
                      </Button>
                    )}
                    <div className="grid grid-cols-2 gap-1.5">
                      {SLIDE_THEMES.map((t) => {
                        const selected = !activeThemeCss && deck.theme === t
                        const meta = THEME_META[t]
                        return (
                          <Button
                            key={t}
                            type="button"
                            size="sm"
                            variant={selected ? "default" : "outline"}
                            aria-pressed={selected}
                            onClick={() => {
                              setUseCustomTheme(false)
                              commitDeck((p) => ({
                                ...p,
                                theme: t,
                                font: p.font === defaultSlideFontForTheme(p.theme) ? defaultSlideFontForTheme(t) : p.font,
                              }))
                            }}
                            className="h-7 justify-start gap-1.5 px-2 text-xs"
                          >
                            <span
                              aria-hidden="true"
                              className="size-3 shrink-0 rounded-full border border-border/70"
                              style={{ background: `linear-gradient(135deg, ${meta.bg} 55%, ${meta.accent} 55%)` }}
                            />
                            <span className="truncate">{meta.label}</span>
                          </Button>
                        )
                      })}
                    </div>
                  </div>
                  <div>
                    <p className="mb-1.5 text-xs font-medium text-foreground">Font</p>
                    <div className="grid grid-cols-3 gap-1.5">
                      {SLIDE_FONTS.map((f) => <Button key={f} type="button" size="sm" variant={deck.font === f ? "default" : "outline"} onClick={() => commitDeck((p) => ({ ...p, font: f }))} className="h-7 text-xs capitalize">{f}</Button>)}
                    </div>
                  </div>
                  <div>
                    <p className="mb-1.5 text-xs font-medium text-foreground">Accent</p>
                    <div className="flex items-center gap-1.5">
                      {SLIDE_ACCENT_SWATCHES.map((hex) => (
                        <button key={hex} type="button" aria-label={`Accent ${hex}`} onClick={() => commitDeck((p) => ({ ...p, accent: hex }))} className={cn("size-6 rounded-full border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1", deck.accent?.toLowerCase() === hex.toLowerCase() ? "ring-2 ring-ring" : "border-border")} style={{ background: hex }} />
                      ))}
                    </div>
                    <div className="mt-2 flex gap-1.5">
                      <input type="text" value={customHex} onChange={(e) => setCustomHex(e.target.value)} placeholder="#3D67A8" aria-label="Custom slide accent hex" className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs" />
                      <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => { const valid = normalizeSlideHexColor(customHex); if (valid) updateCurrentSlide({ accent: valid }) }}>Slide</Button>
                    </div>
                  </div>
                  <div>
                    <p className="mb-1.5 text-xs font-medium text-foreground">Slide tone</p>
                    <div className="grid grid-cols-3 gap-1.5">
                      {SLIDE_TONES.map((tone) => <Button key={tone} type="button" size="sm" variant={currentSlide.tone === tone ? "default" : "outline"} onClick={() => updateCurrentSlide({ tone })} className="h-7 text-xs capitalize">{tone}</Button>)}
                    </div>
                  </div>
                </div>
              </PopoverContent>
            </Popover>

            {!editing ? (
              <>
                <Button type="button" variant="ghost" size="sm" data-testid={tid.slidesEditButton} onClick={handleEnterEdit} className="h-8 gap-1 px-2 text-xs font-medium">
                  <Pencil className="size-3.5" aria-hidden="true" />
                  <span>Edit</span>
                </Button>
                {page && doc?.canManageShare && shareTrigger(page.id)}
              </>
            ) : (
              <>
                <Button type="button" variant="ghost" size="sm" disabled={saving} data-testid={tid.slidesCancelButton} onClick={() => { setEditing(false); setConflict(null) }} className="h-8 px-2 text-xs font-medium">Cancel</Button>
                <Button type="button" variant="default" size="sm" disabled={saving || !isDirty} data-testid={tid.slidesSaveButton} onClick={() => { void performSave() }} className="h-8 px-2.5 text-xs font-medium">{saving ? "Saving…" : "Save"}</Button>
              </>
            )}

            <IconButton type="button" variant="ghost" size="icon-sm" data-testid={tid.openArtifactFullscreen} tooltip={fullscreen ? "Exit full screen" : "Expand to full screen"} aria-pressed={fullscreen} onClick={onToggleFullscreen} className="hidden size-8 sm:inline-flex">
              {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
            </IconButton>
            <IconButton type="button" variant="ghost" size="icon-sm" tooltip="Close slides" onClick={onClose} className="size-8">
              <XIcon className="size-4" />
            </IconButton>
          </div>
        </header>
      ) : (
        <>
          <div className="sr-only">{titleSlot(displayTitle, true)}</div>
          <div data-testid={tid.sheetCornerActions} className={CORNER_CLUSTER_CLASS}>
            <IconButton type="button" variant="ghost" size="icon-sm" data-testid={tid.openArtifactFullscreen} tooltip={fullscreen ? "Exit full screen" : "Expand to full screen"} aria-pressed={fullscreen} onClick={onToggleFullscreen} className="hidden size-8 sm:inline-flex">
              {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
            </IconButton>
            <IconButton type="button" variant="ghost" size="icon-sm" tooltip="Close slides" onClick={onClose} className="size-11 sm:size-8">
              <XIcon className="size-4" />
            </IconButton>
          </div>
        </>
      )}

      {conflict && editing && (
        <div role="alert" data-testid={tid.docConflictBanner} className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted px-4 py-2 text-xs">
          <p className="text-foreground">These slides changed on the server while you were editing.</p>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => { if (!doc) return; setSavedDoc({ ...doc, title: conflict.title, markdown: conflict.markdown, etag: conflict.etag, updatedAt: conflict.updatedAt }); setDraftMarkdown(conflict.markdown); setConflict(null) }} className="h-7 px-2.5 text-xs">Reload latest</Button>
            <Button type="button" size="sm" variant="default" disabled={saving} onClick={() => { void performSave(conflict.etag) }} className="h-7 px-2.5 text-xs">Overwrite with mine</Button>
          </div>
        </div>
      )}

      {docQuery.isPending && !doc && <PageLoadingOverlay compact label="Opening Slides…" testId={tid.openArtifactStatus} />}

      {errorInfo && (
        <div role="alert" data-testid={errorInfo.kind === "revoked" ? tid.openArtifactRevoked : tid.openArtifactStatus} className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center">
          <div className="grid size-14 place-items-center rounded-full bg-muted text-muted-foreground">
            {errorInfo.kind === "revoked" || errorInfo.kind === "unauthenticated" ? <Lock className="size-7" aria-hidden="true" /> : <AlertCircle className="size-7" aria-hidden="true" />}
          </div>
          <p className="text-sm font-medium text-foreground">{errorInfo.title}</p>
          <p className="max-w-xs text-xs text-muted-foreground">{errorInfo.description}</p>
          <div className="flex items-center gap-2">
            {errorInfo.retryable && <Button type="button" variant="outline" data-testid={tid.openArtifactRetry} onClick={() => { void docQuery.refetch() }} className="gap-1.5"><RefreshCw className="size-3.5" aria-hidden="true" /><span>Retry</span></Button>}
            <Button type="button" variant="outline" onClick={onClose}>Close</Button>
          </div>
        </div>
      )}

      {doc && (
        <div className={styles.workspace}>
          {editing && !showGrid && (
            <aside className={`${styles.filmstrip} text-foreground`} aria-label="Slides list">
              <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
                <span className="text-xs font-medium text-muted-foreground">Slides</span>
                <div className="flex items-center gap-0.5">
                  <IconButton type="button" variant="ghost" size="icon-sm" tooltip="Move up" disabled={safeIdx === 0} onClick={() => handleMoveSlide(-1)} className="size-6"><ArrowUp className="size-3" /></IconButton>
                  <IconButton type="button" variant="ghost" size="icon-sm" tooltip="Move down" disabled={safeIdx >= deck.slides.length - 1} onClick={() => handleMoveSlide(1)} className="size-6"><ArrowDown className="size-3" /></IconButton>
                  <IconButton type="button" variant="ghost" size="icon-sm" tooltip="Add slide" onClick={handleAddSlide} className="size-6"><Plus className="size-3" /></IconButton>
                  <IconButton type="button" variant="ghost" size="icon-sm" tooltip="Delete slide" disabled={deck.slides.length <= 1} onClick={handleDeleteSlide} className="size-6"><Trash2 className="size-3" /></IconButton>
                </div>
              </div>
              <ScrollArea className="min-h-0 flex-1">
                <div className="flex flex-col gap-2 p-2">
                  {deck.slides.map((s, idx) => (
                    <button key={idx} type="button" onClick={() => { setSlideIdx(idx); setClickStep(0) }} className={cn("flex flex-col items-start gap-1 rounded-lg p-1 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring", idx === safeIdx ? "bg-accent ring-1 ring-primary" : "hover:bg-accent/50")}>
                      <SlideThumb slide={s} deckAccent={deck.accent} assetBaseUrl={assetBaseUrl} width={118} />
                      <span className="px-1 font-mono text-xs text-muted-foreground">{String(idx + 1).padStart(2, "0")}</span>
                    </button>
                  ))}
                </div>
              </ScrollArea>
            </aside>
          )}

          <div className={styles.stageArea}>
            {showGrid ? (
              <ScrollArea className="h-full w-full">
                <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
                  {deck.slides.map((s, idx) => (
                    <button key={idx} type="button" onClick={() => { setSlideIdx(idx); setClickStep(0); setShowGrid(false) }} className={cn("flex flex-col items-center gap-2 rounded-xl border border-border bg-card p-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring", idx === safeIdx ? "ring-2 ring-primary" : "hover:bg-accent/40")}>
                      <SlideThumb slide={s} deckAccent={deck.accent} assetBaseUrl={assetBaseUrl} width={220} />
                      <span className="font-mono text-xs text-muted-foreground">Slide {idx + 1}</span>
                    </button>
                  ))}
                </div>
              </ScrollArea>
            ) : (
              <SlideStage slide={currentSlide} deckAccent={deck.accent} assetBaseUrl={assetBaseUrl} clickStep={clickStep} editable={editing} onChangeSlide={updateCurrentSlide} onDropImage={(file) => { void handleImageUpload(file) }} />
            )}

            {!showGrid && (
              <nav className={`${styles.navPill} text-foreground`} aria-label="Slide navigation">
                <IconButton type="button" variant="ghost" size="icon-sm" data-testid={tid.slidesPrev} tooltip="Previous slide" disabled={safeIdx === 0 && clickStep === 0} onClick={goPrev} className="size-7 rounded-full"><ChevronLeft className="size-4" /></IconButton>
                <div className="flex items-center gap-1.5 px-1">
                  {deck.slides.map((_, idx) => <button key={idx} type="button" aria-label={`Slide ${idx + 1}`} data-active={idx === safeIdx ? "true" : "false"} onClick={() => { setSlideIdx(idx); setClickStep(0) }} className={styles.dotBtn} />)}
                </div>
                <IconButton type="button" variant="ghost" size="icon-sm" data-testid={tid.slidesNext} tooltip="Next slide" disabled={safeIdx === deck.slides.length - 1 && (editing || clickStep >= maxClicks)} onClick={goNext} className="size-7 rounded-full"><ChevronRight className="size-4" /></IconButton>
              </nav>
            )}
          </div>

          {showMd && (
            <aside className="flex w-72 shrink-0 flex-col border-l border-border bg-card sm:w-80">
              <div className="flex items-center justify-between border-b border-border px-3 py-2">
                <span className="font-mono text-xs font-medium text-foreground">slides.md</span>
                <IconButton type="button" variant="ghost" size="icon-sm" tooltip="Close Markdown" onClick={() => setShowMd(false)} className="size-6"><XIcon className="size-3.5" /></IconButton>
              </div>
              <textarea value={activeMarkdown} readOnly={!editing} onChange={(e) => { if (editing) setDraftMarkdown(e.target.value) }} aria-label="Slides Markdown source" className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-xs leading-relaxed text-foreground outline-none" />
            </aside>
          )}
        </div>
      )}
    </div>
  )
}

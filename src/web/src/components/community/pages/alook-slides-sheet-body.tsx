"use client"

import * as m from "#paraglide/messages"

import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_save } from "#paraglide/messages/common_action_save"
import {
  community_machines_accounts_move_down,
} from "#paraglide/messages/community_machines_accounts_move_down"
import {
  community_machines_accounts_move_up,
} from "#paraglide/messages/community_machines_accounts_move_up"
import { community_onboarding_gallery_slides } from "#paraglide/messages/community_onboarding_gallery_slides"
import { community_pages_opening_slides } from "#paraglide/messages/community_pages_opening_slides"
import { community_pages_slides_accent } from "#paraglide/messages/community_pages_slides_accent"
import { community_pages_slides_accent_aria } from "#paraglide/messages/community_pages_slides_accent_aria"
import { community_pages_slides_add } from "#paraglide/messages/community_pages_slides_add"
import { community_pages_slides_add_image } from "#paraglide/messages/community_pages_slides_add_image"
import { community_pages_slides_apply_to_slide } from "#paraglide/messages/community_pages_slides_apply_to_slide"
import { community_pages_slides_background } from "#paraglide/messages/community_pages_slides_background"
import { community_pages_slides_close_text } from "#paraglide/messages/community_pages_slides_close_text"
import { community_pages_slides_custom_color_aria } from "#paraglide/messages/community_pages_slides_custom_color_aria"
import { community_pages_slides_custom_theme } from "#paraglide/messages/community_pages_slides_custom_theme"
import { community_pages_slides_deck_theme } from "#paraglide/messages/community_pages_slides_deck_theme"
import { community_pages_slides_delete } from "#paraglide/messages/community_pages_slides_delete"
import { community_pages_slides_font } from "#paraglide/messages/community_pages_slides_font"
import { community_pages_slides_grid } from "#paraglide/messages/community_pages_slides_grid"
import { community_pages_slides_image_drop_hint } from "#paraglide/messages/community_pages_slides_image_drop_hint"
import { community_pages_slides_image_heading } from "#paraglide/messages/community_pages_slides_image_heading"
import { community_pages_slides_layout } from "#paraglide/messages/community_pages_slides_layout"
import { community_pages_slides_layout_heading } from "#paraglide/messages/community_pages_slides_layout_heading"
import { community_pages_slides_list_aria } from "#paraglide/messages/community_pages_slides_list_aria"
import { community_pages_slides_markdown_heading } from "#paraglide/messages/community_pages_slides_markdown_heading"
import { community_pages_slides_navigation_aria } from "#paraglide/messages/community_pages_slides_navigation_aria"
import { community_pages_slides_next } from "#paraglide/messages/community_pages_slides_next"
import { community_pages_slides_prev } from "#paraglide/messages/community_pages_slides_prev"
import { community_pages_slides_reveal_bullets } from "#paraglide/messages/community_pages_slides_reveal_bullets"
import { community_pages_slides_slide_number } from "#paraglide/messages/community_pages_slides_slide_number"
import { community_pages_slides_style_aria } from "#paraglide/messages/community_pages_slides_style_aria"
import { community_pages_slides_text } from "#paraglide/messages/community_pages_slides_text"
import {
  community_pages_slides_theme_alook_dark,
} from "#paraglide/messages/community_pages_slides_theme_alook_dark"
import {
  community_pages_slides_theme_alook_light,
} from "#paraglide/messages/community_pages_slides_theme_alook_light"
import {
  community_pages_slides_theme_editorial,
} from "#paraglide/messages/community_pages_slides_theme_editorial"
import { community_pages_slides_theme_noir } from "#paraglide/messages/community_pages_slides_theme_noir"
import { community_pages_slides_theme_paper } from "#paraglide/messages/community_pages_slides_theme_paper"
import { community_pages_slides_theme_swiss } from "#paraglide/messages/community_pages_slides_theme_swiss"
import { community_pages_slides_upload_image } from "#paraglide/messages/community_pages_slides_upload_image"
import { community_pages_slides_uploading } from "#paraglide/messages/community_pages_slides_uploading"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { home_demo_edit } from "#paraglide/messages/home_demo_edit"
import { useDesktopPaneGuard, useDesktopPaneItem } from "@/contexts/community/desktop-pane-context"
import { useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Code2Icon, ImagePlus, ListFilter, Pencil, Plus, Trash2, XIcon } from "@/components/icons/lucide"
import {
  ARTIFACT_TOOLBAR_BTN_CLASS,
  ARTIFACT_TOOLBAR_ICON_BTN_CLASS,
  ARTIFACT_TOOLBAR_ICON_OR_LABEL_BTN_CLASS,
  ARTIFACT_TOOLBAR_PRIMARY_BTN_CLASS,
  ArtifactActionBar,
  ArtifactConflictBanner,
  ArtifactCornerActions,
  ArtifactErrorState,
  ArtifactWindowButtons,
  PageLoadingOverlay,
} from "@/components/community/pages/page-loading-overlay"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  countSlideClicks,
  defaultSlideFontForTheme,
  extractSlideBrandAccentTexts,
  normalizeSlideHexColor,
  parseSlidesDeck,
  serializeSlidesDeck,
  SLIDE_ACCENT_SWATCHES, SLIDE_FONTS, SLIDE_LAYOUTS, SLIDE_THEMES, SLIDE_TONES,
  type SlideItem, type SlideLayout, type SlidesDeck, type SlideTheme, type SlideTone,
} from "@alook/shared/slide-markdown"
import { SLIDE_BUILTIN_THEME_CSS, scopeSlideThemeCss } from "@alook/shared/slide-theme-css"
import {
  AlookDocConflictError,
  classifyPageViewerError,
  formatPagesError,
  saveDocContent,
  uploadPageAsset,
  type AlookDocConflictSnapshot,
  type AlookDocPayload,
  type AlookPageOpenTarget,
} from "@/lib/community/media/open-artifact"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { useAlookDocQuery } from "@/hooks/community/use-page-viewer-prefetch"
import { useSlideKeyboardNav } from "@/hooks/community/use-slides-stage"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { SlideStage, SlideThumb } from "./alook-slides-stage"
import styles from "./alook-slides.module.css"

const SLIDE_LAYOUT_LABELS: Record<SlideLayout, () => string> = {
  cover: () => m.community_pages_slides_layout_cover(),
  default: () => m.community_pages_slides_layout_standard(),
  split: () => m.community_pages_slides_layout_split(),
  "two-col": () => m.community_pages_slides_layout_two_col(),
  quote: () => m.community_messages_action_quote(),
}

const SLIDE_TONE_LABELS: Record<SlideTone, () => string> = {
  surface: () => m.community_pages_slides_tone_plain(),
  tinted: () => m.community_pages_slides_tone_tinted(),
  inverted: () => m.community_settings_theme_mode_dark(),
}

const THEME_META: Record<SlideTheme, { label: () => string; bg: string; accent: string }> = {
  "alook-light": { label: community_pages_slides_theme_alook_light, bg: "#faf6ee", accent: "#3d67a8" },
  "alook-dark": { label: community_pages_slides_theme_alook_dark, bg: "#0d0d0d", accent: "#5b7cff" },
  paper: { label: community_pages_slides_theme_paper, bg: "#faf6ee", accent: "#5e5446" },
  swiss: { label: community_pages_slides_theme_swiss, bg: "#ffffff", accent: "#141414" },
  editorial: { label: community_pages_slides_theme_editorial, bg: "#f7f2e7", accent: "#c84b31" },
  noir: { label: community_pages_slides_theme_noir, bg: "#12141a", accent: "#9aa1b0" },
}

export function AlookSlidesSheetSurface({
  openNonce: _openNonce, page, sourceMessageId, open, fullscreen, onToggleFullscreen, onClose, titleSlot, shareTrigger,
}: {
  openNonce: number; page: AlookPageOpenTarget | null; sourceMessageId?: string; open: boolean; fullscreen: boolean
  onToggleFullscreen: () => void; onClose: () => void
  titleSlot: (title: string, srOnly?: boolean) => React.ReactNode
  shareTrigger: (pageId: string, canManageShare?: boolean) => React.ReactNode
}) {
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
  useAutoReloadBlocker(() => editing || saving || uploadingImg)
  const [conflict, setConflict] = useState<AlookDocConflictSnapshot | null>(null)
  const [customHex, setCustomHex] = useState("")
  const fileInputRef = useRef<HTMLInputElement>(null)

  const docQuery = useAlookDocQuery(page?.id ?? null, sourceMessageId, open)
  const doc = savedDoc ?? docQuery.data ?? null
  const activeMarkdown = editing ? draftMarkdown : (doc?.markdown ?? "")
  const deck = useMemo(() => parseSlidesDeck(activeMarkdown), [activeMarkdown])
  const safeIdx = Math.min(slideIdx, Math.max(0, deck.slides.length - 1))
  const currentSlide = deck.slides[safeIdx] ?? deck.slides[0]!
  const maxClicks = countSlideClicks(currentSlide)
  const activeThemeCss = editing ? (useCustomTheme ? (doc?.themeCss ?? null) : null) : (doc?.themeCss ?? null)
  const slideBrandAccentTexts = useMemo(
    () => extractSlideBrandAccentTexts(deck, Boolean(activeThemeCss)),
    [deck, activeThemeCss],
  )
  useBrandCjkFont(slideBrandAccentTexts)
  const isDirty = editing && doc !== null && (draftMarkdown !== doc.markdown || useCustomTheme !== Boolean(doc.themeCss))
  useDesktopPaneGuard(isDirty, saving || uploadingImg)
  const paneItem = useDesktopPaneItem()
  const embedded = Boolean(paneItem)
  const paneActive = paneItem ? paneItem.active : true
  const SideTag = embedded ? "div" : "aside"
  const displayTitle = doc?.title ?? page?.title ?? m.community_onboarding_gallery_slides()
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
    if (safeIdx > 0) { setSlideIdx(safeIdx - 1); setClickStep(editing ? 0 : countSlideClicks(deck.slides[safeIdx - 1]!)) }
  }, [clickStep, deck.slides, editing, safeIdx])

  const toggleGrid = useCallback(() => setShowGrid((v) => !v), [])
  const closeGrid = useCallback(() => setShowGrid(false), [])
  useSlideKeyboardNav({
    enabled: open && paneActive,
    showGrid,
    onNext: goNext,
    onPrev: goPrev,
    onToggleGrid: toggleGrid,
    onCloseGrid: closeGrid,
  })

  const handleEnterEdit = useCallback(() => {
    if (!doc?.canEdit) return
    setDraftMarkdown(doc.markdown); setUseCustomTheme(Boolean(doc.themeCss)); setConflict(null); setShowGrid(false); setEditing(true)
  }, [doc])

  const performSave = useCallback(async (overrideEtag?: string) => {
    if (!doc || !page || saving) return
    setSaving(true); setConflict(null)
    try {
      const updated = await saveDocContent(page.id, {
        markdown: draftMarkdown,
        ...(Boolean(doc.themeCss) && !useCustomTheme ? { themeCss: null } : {}),
        ifMatch: overrideEtag ?? doc.etag,
        sourceMessageId,
      })
      setSavedDoc(updated); setDraftMarkdown(updated.markdown); setUseCustomTheme(Boolean(updated.themeCss)); setEditing(false)
      toast.success(m.community_pages_slides_saved())
    } catch (error) {
      if (error instanceof AlookDocConflictError) {
        setConflict(error.current ?? null)
        toast.error(m.community_pages_slides_updated_elsewhere())
      } else {
        toast.error(formatPagesError(error, m.community_pages_slides_save_error()))
      }
    } finally { setSaving(false) }
  }, [doc, draftMarkdown, page, saving, sourceMessageId, useCustomTheme])

  const handleImageUpload = useCallback(async (file: File) => {
    if (!page || uploadingImg) return
    setUploadingImg(true)
    try {
      const res = await uploadPageAsset(page.id, file, { sourceMessageId })
      const alt = file.name.replace(/\.[^.]+$/, "").replace(/[\[\]\r\n]+/g, " ").trim().slice(0, 60)
        || m.community_pages_slides_image_heading()
      updateCurrentSlide({ body: `${currentSlide.body.trim()}\n\n![${alt}](${res.path})`.trim() })
      toast.success(m.community_pages_slides_image_added())
    } catch (error) {
      toast.error(formatPagesError(error, m.community_pages_slides_image_upload_error()))
    } finally { setUploadingImg(false) }
  }, [currentSlide.body, page, sourceMessageId, updateCurrentSlide, uploadingImg])

  const handleAddSlide = () => {
    commitDeck((prev) => {
      const next = [...prev.slides]
      next.splice(safeIdx + 1, 0, {
        layout: "default",
        tone: "surface",
        clicks: false,
        body: m.community_pages_slides_new_slide_template(),
      })
      return { ...prev, slides: next }
    })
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
    <div className={`${styles.shell} alook-slide-stage`} data-slide-scope={scopeId} data-theme={activeThemeCss ? "custom" : deck.theme} data-font={deck.font} style={!activeThemeCss && deck.accent ? ({ "--slide-accent": deck.accent } as React.CSSProperties) : undefined}>
      <style>{SLIDE_BUILTIN_THEME_CSS}</style>
      {scopedThemeCss && <style data-slides-custom-theme="true">{scopedThemeCss}</style>}
      {showHeader ? (
        <header
          data-testid={tid.slidesHeader}
          data-slides-editing={editing ? "true" : undefined}
          className={styles.floatingHeader}
        >
          <div className={`${styles.floatingTitle} flex min-w-0 items-baseline gap-2.5`}>
            {titleSlot(displayTitle, false)}
            <span data-testid={tid.slidesCounter} className="hidden shrink-0 font-mono text-xs tabular-nums opacity-70 sm:inline">{counterLabel}</span>
            {editing && <span className={cn("size-1.5 shrink-0 rounded-full", isDirty ? "bg-warning" : "bg-primary")} aria-hidden="true" />}
          </div>

          <ArtifactActionBar className={editing ? "max-sm:gap-0" : undefined}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-pressed={showGrid}
              data-testid={tid.slidesGridTrigger}
              onClick={() => setShowGrid((v) => !v)}
              className={cn("hidden sm:inline-flex", ARTIFACT_TOOLBAR_BTN_CLASS)}
            >
              {community_pages_slides_grid()}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={community_pages_slides_text()}
              aria-pressed={showMd}
              data-testid={tid.slidesMdTrigger}
              onClick={() => setShowMd((v) => !v)}
              className={ARTIFACT_TOOLBAR_ICON_OR_LABEL_BTN_CLASS}
            >
              <Code2Icon className="size-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">{community_pages_slides_text()}</span>
            </Button>

            {editing && (
              <>
                <Popover>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={community_pages_slides_layout()}
                        data-testid={tid.slidesLayoutTrigger}
                        className={ARTIFACT_TOOLBAR_ICON_OR_LABEL_BTN_CLASS}
                      />
                    }
                  >
                    <ListFilter className="size-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">{community_pages_slides_layout()}</span>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-56 p-3">
                    <p className="mb-2 text-xs font-medium text-foreground">{community_pages_slides_layout_heading()}</p>
                    <div className="grid grid-cols-2 gap-1.5">
                      {SLIDE_LAYOUTS.map((l) => (
                        <Button
                          key={l}
                          type="button"
                          size="sm"
                          variant={currentSlide.layout === l ? "default" : "outline"}
                          onClick={() => updateCurrentSlide({ layout: l })}
                          className="h-8 text-xs"
                        >
                          {SLIDE_LAYOUT_LABELS[l]()}
                        </Button>
                      ))}
                    </div>
                    <label className="mt-3 flex items-center justify-between gap-2 text-xs text-foreground">
                      <span>{community_pages_slides_reveal_bullets()}</span>
                      <Checkbox checked={currentSlide.clicks} onCheckedChange={(checked) => updateCurrentSlide({ clicks: Boolean(checked) })} />
                    </label>
                  </PopoverContent>
                </Popover>

                <Popover>
                  <Tooltip>
                    <PopoverTrigger
                      render={
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={community_pages_slides_add_image()}
                              data-testid={tid.slidesImageTrigger}
                              className={ARTIFACT_TOOLBAR_ICON_BTN_CLASS}
                            />
                          }
                        />
                      }
                    >
                      <ImagePlus className="size-4" aria-hidden="true" />
                    </PopoverTrigger>
                    <TooltipContent>{community_pages_slides_add_image()}</TooltipContent>
                  </Tooltip>
                  <PopoverContent align="end" className="w-60 p-3">
                    <p className="mb-2 text-xs font-medium text-foreground">{community_pages_slides_image_heading()}</p>
                    <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleImageUpload(f); e.target.value = "" }} />
                    <Button
                      type="button" size="sm" variant="secondary" disabled={uploadingImg}
                      onClick={() => fileInputRef.current?.click()} className="w-full text-xs"
                    >
                      {uploadingImg ? community_pages_slides_uploading() : community_pages_slides_upload_image()}
                    </Button>
                    <p className="mt-2 text-xs text-muted-foreground">{community_pages_slides_image_drop_hint()}</p>
                  </PopoverContent>
                </Popover>
              </>
            )}

            <Popover>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={community_pages_slides_style_aria()}
                    data-testid={tid.slidesStyleTrigger}
                    onClick={() => {
                      if (!editing && doc?.canEdit) handleEnterEdit()
                    }}
                    className={ARTIFACT_TOOLBAR_ICON_BTN_CLASS}
                  />
                }
              >
                <span className="size-4 rounded-full border border-border" style={{ background: currentSlide.accent ?? deck.accent ?? "#3D67A8" }} />
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 p-3">
                <div className="flex flex-col gap-3">
                  <div>
                    <p className="mb-1.5 text-xs font-medium text-foreground">{community_pages_slides_deck_theme()}</p>
                    {doc?.themeCss && (
                      <Button type="button" size="sm" variant={activeThemeCss ? "default" : "outline"} aria-pressed={Boolean(activeThemeCss)} onClick={() => setUseCustomTheme(true)} className="mb-1.5 h-7 w-full justify-between px-2.5 text-xs">
                        <span>{community_pages_slides_custom_theme()}</span>
                      </Button>
                    )}
                    <div className="grid grid-cols-2 gap-1.5">
                      {SLIDE_THEMES.map((t) => {
                        const selected = !activeThemeCss && deck.theme === t
                        const meta = THEME_META[t]
                        return (
                          <Button key={t} type="button" size="sm" variant={selected ? "default" : "outline"} aria-pressed={selected} onClick={() => { setUseCustomTheme(false); commitDeck((p) => ({ ...p, theme: t, font: p.font === defaultSlideFontForTheme(p.theme) ? defaultSlideFontForTheme(t) : p.font })) }} className="h-7 justify-start gap-1.5 px-2 text-xs">
                            <span aria-hidden="true" className="size-3 shrink-0 rounded-full border border-border/70" style={{ background: `linear-gradient(135deg, ${meta.bg} 55%, ${meta.accent} 55%)` }} />
                            <span className="truncate">{meta.label()}</span>
                          </Button>
                        )
                      })}
                    </div>
                  </div>
                  <div>
                    <p id={`${scopeId}-font-label`} className="mb-1.5 text-xs font-medium text-foreground">
                      {community_pages_slides_font()}
                    </p>
                    <Tabs value={deck.font} onValueChange={(v) => { if (SLIDE_FONTS.includes(v as (typeof SLIDE_FONTS)[number])) commitDeck((p) => ({ ...p, font: v as (typeof SLIDE_FONTS)[number] })) }}>
                      <TabsList scrollable size="sm" aria-labelledby={`${scopeId}-font-label`}>
                        {SLIDE_FONTS.map((f) => (
                          <TabsTrigger key={f} value={f}>
                            {f === "serif"
                              ? m.community_pages_slides_font_serif()
                              : f === "sans"
                                ? m.community_pages_slides_font_sans()
                                : m.community_pages_slides_font_mono()}
                          </TabsTrigger>
                        ))}
                      </TabsList>
                    </Tabs>
                  </div>
                  <div>
                    <p className="mb-1.5 text-xs font-medium text-foreground">{community_pages_slides_accent()}</p>
                    <div className="grid grid-cols-3 justify-items-center gap-y-6 py-2 sm:flex sm:items-center sm:gap-1.5 sm:py-0">
                      {SLIDE_ACCENT_SWATCHES.map((hex) => (
                        <button
                          key={hex}
                          type="button"
                          aria-label={community_pages_slides_accent_aria({ hex })}
                          onClick={() => commitDeck((p) => ({ ...p, accent: hex }))}
                          className={cn(
                            "relative size-6 rounded-full border outline-none focus-visible:ring-2",
                            "focus-visible:ring-ring focus-visible:ring-offset-1",
                            "max-sm:after:absolute max-sm:after:content-[''] alook-icon-touch",
                            deck.accent?.toLowerCase() === hex.toLowerCase()
                              ? "ring-2 ring-ring"
                              : "border-border",
                          )}
                          style={{ background: hex }}
                        />
                      ))}
                    </div>
                    <div className="mt-2 flex gap-1.5">
                      <Input
                        type="text"
                        value={customHex}
                        onChange={(e) => setCustomHex(e.target.value)}
                        placeholder="#3D67A8"
                        aria-label={community_pages_slides_custom_color_aria()}
                        className="h-7 min-w-0 flex-1 rounded-md bg-background px-2 font-mono text-xs"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 shrink-0 px-2 text-xs"
                        onClick={() => {
                          const valid = normalizeSlideHexColor(customHex)
                          if (valid) updateCurrentSlide({ accent: valid })
                        }}
                      >
                        {community_pages_slides_apply_to_slide()}
                      </Button>
                    </div>
                  </div>
                  <div>
                    <p id={`${scopeId}-tone-label`} className="mb-1.5 text-xs font-medium text-foreground">
                      {community_pages_slides_background()}
                    </p>
                    <Tabs
                      value={currentSlide.tone}
                      onValueChange={(v) => {
                        if (SLIDE_TONES.includes(v as SlideTone)) {
                          updateCurrentSlide({ tone: v as SlideTone })
                        }
                      }}
                    >
                      <TabsList scrollable size="sm" aria-labelledby={`${scopeId}-tone-label`}>
                        {SLIDE_TONES.map((tone) => (
                          <TabsTrigger key={tone} value={tone}>
                            {SLIDE_TONE_LABELS[tone]()}
                          </TabsTrigger>
                        ))}
                      </TabsList>
                    </Tabs>
                  </div>
                </div>
              </PopoverContent>
            </Popover>

            {!editing ? (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={tid.slidesEditButton}
                  onClick={handleEnterEdit}
                  className={ARTIFACT_TOOLBAR_BTN_CLASS}
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                  <span>{home_demo_edit()}</span>
                </Button>
                {page && doc && shareTrigger(page.id, Boolean(doc.canManageShare))}
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  data-testid={tid.slidesCancelButton}
                  onClick={() => {
                    setEditing(false)
                    setConflict(null)
                  }}
                  className={cn(ARTIFACT_TOOLBAR_BTN_CLASS, "max-sm:px-1.5")}
                >
                  {common_action_cancel()}
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={saving || !isDirty}
                  data-testid={tid.slidesSaveButton}
                  onClick={() => { void performSave() }}
                  className={ARTIFACT_TOOLBAR_PRIMARY_BTN_CLASS}
                >
                  {saving ? community_settings_saving() : common_action_save()}
                </Button>
              </>
            )}

            <ArtifactWindowButtons
              fullscreen={fullscreen}
              onToggleFullscreen={onToggleFullscreen}
              onClose={onClose}
              closeTooltip={m.community_pages_slides_close_tooltip()}
            />
          </ArtifactActionBar>
        </header>
      ) : (
        <>
          <div className="sr-only">{titleSlot(displayTitle, true)}</div>
          <ArtifactCornerActions
            fullscreen={fullscreen}
            onToggleFullscreen={onToggleFullscreen}
            onClose={onClose}
            closeTooltip={m.community_pages_slides_close_tooltip()}
            leading={page && doc ? shareTrigger(page.id, Boolean(doc.canManageShare)) : undefined}
          />
        </>
      )}

      {conflict && editing && (
        <ArtifactConflictBanner
          message={m.community_pages_slides_conflict_banner()}
          saving={saving}
          onReload={() => {
            if (!doc) return
            setSavedDoc({ ...doc, title: conflict.title, markdown: conflict.markdown, themeCss: conflict.themeCss, etag: conflict.etag, updatedAt: conflict.updatedAt })
            setDraftMarkdown(conflict.markdown); setUseCustomTheme(Boolean(conflict.themeCss)); setConflict(null)
          }}
          onOverwrite={() => { void performSave(conflict.etag) }}
        />
      )}

      {docQuery.isPending && !doc && (
        <PageLoadingOverlay
          compact
          label={community_pages_opening_slides()}
          testId={tid.openArtifactStatus}
        />
      )}
      {errorInfo && <ArtifactErrorState error={errorInfo} onRetry={() => { void docQuery.refetch() }} onClose={onClose} />}

      {doc && (
        <div className={styles.workspace}>
          {editing && !showGrid && (
            <SideTag className={`${styles.filmstrip} text-foreground`} aria-label={community_pages_slides_list_aria()}>
              <div className="flex items-center justify-between px-2.5 py-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {community_onboarding_gallery_slides()}
                </span>
                <div className="flex items-center gap-0.5">
                  <IconButton
                    type="button" variant="ghost" size="icon-sm" tooltip={community_machines_accounts_move_up()}
                    disabled={safeIdx === 0} onClick={() => handleMoveSlide(-1)} className="size-6"
                  >
                    <ArrowUp className="size-3" />
                  </IconButton>
                  <IconButton
                    type="button" variant="ghost" size="icon-sm" tooltip={community_machines_accounts_move_down()}
                    disabled={safeIdx >= deck.slides.length - 1} onClick={() => handleMoveSlide(1)} className="size-6"
                  >
                    <ArrowDown className="size-3" />
                  </IconButton>
                  <IconButton
                    type="button" variant="ghost" size="icon-sm" tooltip={community_pages_slides_add()}
                    onClick={handleAddSlide} className="size-6"
                  >
                    <Plus className="size-3" />
                  </IconButton>
                  <IconButton
                    type="button" variant="ghost" size="icon-sm" tooltip={community_pages_slides_delete()}
                    disabled={deck.slides.length <= 1} onClick={handleDeleteSlide} className="size-6"
                  >
                    <Trash2 className="size-3" />
                  </IconButton>
                </div>
              </div>
              <ScrollArea className="min-h-0 flex-1">
                <div className="flex flex-col gap-2 p-2">
                  {deck.slides.map((s, idx) => (
                    <button key={idx} type="button" onClick={() => { setSlideIdx(idx); setClickStep(0) }} className={cn("flex flex-col items-start gap-1 rounded-lg p-1 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring", idx === safeIdx ? "bg-accent ring-1 ring-primary" : "hover:bg-accent/50")}>
                      <SlideThumb slide={s} deckAccent={deck.accent} assetBaseUrl={assetBaseUrl} width={118} />
                      <span className="px-1 font-mono text-xs tabular-nums text-muted-foreground">{String(idx + 1).padStart(2, "0")}</span>
                    </button>
                  ))}
                </div>
              </ScrollArea>
            </SideTag>
          )}

          <div className={styles.stageArea}>
            {showGrid ? (
              <ScrollArea className="h-full w-full">
                <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
                  {deck.slides.map((s, idx) => (
                    <button key={idx} type="button" onClick={() => { setSlideIdx(idx); setClickStep(0); setShowGrid(false) }} className={cn("flex flex-col items-center gap-2 rounded-xl border border-border bg-card p-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring", idx === safeIdx ? "ring-2 ring-primary" : "hover:bg-accent/40")}>
                      <SlideThumb slide={s} deckAccent={deck.accent} assetBaseUrl={assetBaseUrl} width={220} />
                      <span className="font-mono text-xs tabular-nums text-muted-foreground">
                        {community_pages_slides_slide_number({ number: String(idx + 1) })}
                      </span>
                    </button>
                  ))}
                </div>
              </ScrollArea>
            ) : (
              <SlideStage slide={currentSlide} deckAccent={deck.accent} assetBaseUrl={assetBaseUrl} clickStep={clickStep} editable={editing} onChangeSlide={updateCurrentSlide} onDropImage={(file) => { void handleImageUpload(file) }} />
            )}

            {!showGrid && (
              <nav
                className={`${styles.navPill} text-foreground`}
                aria-label={community_pages_slides_navigation_aria()}
              >
                <IconButton
                  type="button" variant="ghost" size="icon-sm" data-testid={tid.slidesPrev}
                  tooltip={community_pages_slides_prev()} disabled={safeIdx === 0 && clickStep === 0}
                  onClick={goPrev} className="size-7 shrink-0 rounded-full"
                >
                  <ChevronLeft className="size-4" />
                </IconButton>
                <div className="hidden min-w-0 items-center gap-1.5 overflow-hidden px-1.5 py-1.5 sm:flex">
                  {deck.slides.map((_, idx) => (
                    <button
                      key={idx}
                      type="button"
                      aria-label={community_pages_slides_slide_number({ number: String(idx + 1) })}
                      data-active={idx === safeIdx ? "true" : "false"}
                      onClick={() => {
                        setSlideIdx(idx)
                        setClickStep(0)
                      }}
                      className={styles.dotBtn}
                    />
                  ))}
                </div>
                <span className={cn("shrink-0 whitespace-nowrap px-1 font-mono text-xs tabular-nums text-muted-foreground", showHeader && "sm:hidden")}>{counterLabel}</span>
                <IconButton
                  type="button" variant="ghost" size="icon-sm" data-testid={tid.slidesNext}
                  tooltip={community_pages_slides_next()}
                  disabled={safeIdx === deck.slides.length - 1 && (editing || clickStep >= maxClicks)}
                  onClick={goNext} className="size-7 shrink-0 rounded-full"
                >
                  <ChevronRight className="size-4" />
                </IconButton>
              </nav>
            )}
          </div>

          {showMd && (
            <SideTag className="flex w-72 shrink-0 flex-col border-l border-border bg-card sm:w-80">
              <div className="flex items-center justify-between px-3 py-2">
                <span className="font-mono text-xs font-medium text-foreground">
                  {community_pages_slides_markdown_heading()}
                </span>
                <IconButton
                  type="button" variant="ghost" size="icon-sm" tooltip={community_pages_slides_close_text()}
                  onClick={() => setShowMd(false)} className="size-6"
                >
                  <XIcon className="size-3.5" />
                </IconButton>
              </div>
              <textarea
                value={activeMarkdown}
                readOnly={!editing}
                onChange={(e) => {
                  if (editing) setDraftMarkdown(e.target.value)
                }}
                aria-label={community_pages_slides_markdown_heading()}
                className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-xs leading-relaxed text-foreground outline-none"
              />
            </SideTag>
          )}
        </div>
      )}
    </div>
  )
}

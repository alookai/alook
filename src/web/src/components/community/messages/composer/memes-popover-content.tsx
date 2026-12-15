"use client"

import { useRef, useState } from "react"
import { MAX_MEME_TAG_LENGTH, type CommunityMemeResource } from "@alook/shared"
import { LoaderCircle, Plus, Search, Sticker, Tag, Trash2, X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { isAnimatedMeme, useMemesPanel, useTouchLongPress } from "@/hooks/community/use-memes"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

const TILE_ACTION_CLASS =
  "grid size-5 cursor-pointer place-items-center rounded-md border border-border/70 bg-background/90 text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

type FooterState =
  | { mode: "touch"; meme: CommunityMemeResource }
  | { mode: "edit"; meme: CommunityMemeResource; tag: string }
  | null

export type MemesPopoverContentProps = {
  onSelectMeme: (meme: CommunityMemeResource) => void
  onClose: () => void
}

export function MemesPopoverContent({ onSelectMeme, onClose }: MemesPopoverContentProps) {
  const hoverCapable = useHoverCapable()
  const reducedMotion = useReducedMotion()
  const { query: memesQuery, upload, updateTag, remove, markUsedLocally } = useMemesPanel(true)

  const [search, setSearch] = useState("")
  const [dragging, setDragging] = useState(false)
  const [activeTileId, setActiveTileId] = useState<string | null>(null)
  const [footer, setFooter] = useState<FooterState>(null)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const longPress = useTouchLongPress()

  const memes = memesQuery.data?.memes ?? []
  const trimmedSearch = search.trim().toLowerCase()
  const filteredMemes = trimmedSearch ? memes.filter((m) => m.tag.toLowerCase().includes(trimmedSearch)) : memes

  const uploadFiles = (files: FileList | null) => {
    for (const file of Array.from(files ?? [])) {
      if (file.type.startsWith("image/")) upload.mutate({ file })
    }
  }
  const commitTagEdit = () => {
    if (footer?.mode !== "edit") return
    updateTag.mutate({ id: footer.meme.id, tag: footer.tag.trim() })
    setFooter(null)
  }
  const handleDelete = (meme: CommunityMemeResource) => {
    if (footer?.meme.id === meme.id) setFooter(null)
    remove.mutate(meme.id)
  }

  return (
    <div
      data-testid={tid.memesPopover}
      data-slot="memes-popover-panel"
      className="relative flex min-h-0 w-80 max-w-full flex-col overflow-hidden"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return
        e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = "copy"; setDragging(true)
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false) }}
      onDrop={(e) => { e.preventDefault(); e.stopPropagation(); setDragging(false); uploadFiles(e.dataTransfer.files) }}
    >
      <input
        ref={fileInputRef} data-testid={tid.memesUploadInput} type="file"
        accept="image/png,image/jpeg,image/webp,image/gif" multiple className="hidden"
        onChange={(e) => { uploadFiles(e.currentTarget.files); e.currentTarget.value = "" }}
      />

      <div className="flex shrink-0 items-center gap-2 px-2.5 pt-2.5 pb-2">
        <div className="relative min-w-0 flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            ref={searchInputRef} data-testid={tid.memesSearchInput} type="search" enterKeyHint="search"
            value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by tag…" aria-label="Search memes by tag"
            className="h-9 w-full rounded-lg border border-border/70 bg-background/60 pr-7 pl-8 text-base text-foreground outline-none transition-colors placeholder:text-muted-foreground/80 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 sm:h-8 sm:text-sm"
          />
          {search.length > 0 && (
            <IconButton
              type="button" variant="ghost" size="icon" tooltip="Clear search" aria-label="Clear search"
              onClick={() => { setSearch(""); searchInputRef.current?.focus() }}
              className="absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 cursor-pointer place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3" />
            </IconButton>
          )}
        </div>
        <IconButton
          variant="outline" size="icon" type="button" data-testid={tid.memesUploadButton}
          tooltip="Upload sticker" aria-label="Upload sticker" disabled={upload.isPending}
          onClick={() => fileInputRef.current?.click()} className="size-9 shrink-0 rounded-lg sm:size-8"
        >
          {upload.isPending ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" /> : <Plus className="size-4" />}
        </IconButton>
      </div>

      <ScrollArea className="flex min-h-0 flex-col" viewportClassName="min-h-0 max-h-64">
        <div className="px-2.5 pb-2.5">
          {memesQuery.isLoading ? (
            <div role="status" aria-label="Loading memes" className="grid grid-cols-4 gap-1.5">
              {Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="aspect-square rounded-lg" />)}
            </div>
          ) : memesQuery.isError || filteredMemes.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center">
              {!memesQuery.isError && <Sticker aria-hidden="true" className="size-6 text-muted-foreground/70" />}
              <p className="text-xs leading-relaxed text-muted-foreground">
                {memesQuery.isError ? "Couldn’t load memes." : memes.length === 0 ? "No memes yet — upload one or save any image in chat." : `No memes match “${search.trim()}”.`}
              </p>
              {memesQuery.isError ? (
                <Button variant="outline" size="sm" type="button" onClick={() => void memesQuery.refetch()}>Retry</Button>
              ) : memes.length === 0 ? (
                <Button variant="outline" size="sm" type="button" onClick={() => fileInputRef.current?.click()}>Upload sticker</Button>
              ) : null}
            </div>
          ) : (
            <div data-testid={tid.memesGrid} className="grid grid-cols-4 gap-1.5">
              {filteredMemes.map((meme) => {
                const animated = isAnimatedMeme(meme)
                const playAnimated = activeTileId === meme.id && hoverCapable && !reducedMotion && animated
                const setHover = (on: boolean) => setActiveTileId((id) => (on ? meme.id : id === meme.id ? null : id))
                return (
                  <div
                    key={meme.id} data-slot="meme-tile-wrapper"
                    className={cn("group/tile relative aspect-square rounded-lg transition-colors", footer?.meme.id === meme.id && "ring-2 ring-ring")}
                    onPointerEnter={hoverCapable ? () => setHover(true) : undefined}
                    onPointerLeave={hoverCapable ? () => setHover(false) : undefined}
                  >
                    <button
                      type="button" data-testid={tid.memeTile(meme.id)} title={meme.tag || undefined}
                      aria-label={meme.tag ? `Send ${meme.tag} sticker` : "Send sticker"}
                      onFocus={hoverCapable ? () => setHover(true) : undefined}
                      onBlur={hoverCapable ? () => setHover(false) : undefined}
                      onPointerDown={(e) => { if (!hoverCapable && e.pointerType !== "mouse") longPress.start(() => setFooter({ mode: "touch", meme })) }}
                      onPointerUp={longPress.clear} onPointerCancel={longPress.clear} onPointerMove={longPress.clear}
                      onClick={() => {
                        if (longPress.consumeFired()) return
                        markUsedLocally(meme.id); onSelectMeme(meme); onClose()
                      }}
                      className="flex size-full cursor-pointer items-center justify-center overflow-hidden rounded-lg p-1.5 transition-colors hover:bg-accent/70 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                    >
                      <img
                        src={playAnimated ? meme.url : (meme.thumbnailUrl ?? meme.url)}
                        alt={meme.tag || "Sticker"} width={meme.width ?? undefined} height={meme.height ?? undefined}
                        loading="lazy" decoding="async" draggable={false} className="max-h-full max-w-full object-contain select-none"
                      />
                    </button>
                    {animated && (
                      <span aria-hidden="true" data-slot="meme-gif-badge" className="pointer-events-none absolute bottom-1 left-1 origin-bottom-left scale-75 rounded bg-foreground/75 px-1.5 py-0.5 text-xs leading-none font-semibold tracking-wide text-background uppercase">
                        GIF
                      </span>
                    )}
                    {hoverCapable && (
                      <div data-slot="meme-tile-actions" className="pointer-events-none absolute top-1 right-1 flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/tile:pointer-events-auto group-hover/tile:opacity-100 group-focus-within/tile:pointer-events-auto group-focus-within/tile:opacity-100 motion-reduce:transition-none">
                        <IconButton
                          type="button" variant="ghost" size="icon" tooltip="Edit tag"
                          aria-label={meme.tag ? `Edit tag for ${meme.tag}` : "Edit sticker tag"}
                          onClick={(e) => { e.stopPropagation(); setFooter({ mode: "edit", meme, tag: meme.tag }) }}
                          className={cn(TILE_ACTION_CLASS, "hover:bg-accent hover:text-foreground")}
                        >
                          <Tag className="size-2.5" />
                        </IconButton>
                        <IconButton
                          type="button" variant="ghost" size="icon" tooltip="Remove sticker"
                          aria-label={meme.tag ? `Remove ${meme.tag} sticker` : "Remove sticker"}
                          onClick={(e) => { e.stopPropagation(); handleDelete(meme) }}
                          className={cn(TILE_ACTION_CLASS, "hover:bg-destructive/15 hover:text-destructive")}
                        >
                          <Trash2 className="size-2.5" />
                        </IconButton>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </ScrollArea>

      {footer && (
        <div
          data-slot={footer.mode === "edit" ? "meme-tag-editor" : "meme-touch-actions"}
          className="flex shrink-0 items-center justify-between gap-1.5 border-t border-border/60 px-2.5 py-2"
        >
          {footer.mode === "touch" ? (
            <>
              <span className="min-w-0 truncate text-xs text-muted-foreground">{footer.meme.tag ? `#${footer.meme.tag}` : "Selected sticker"}</span>
              <div className="flex shrink-0 items-center gap-1">
                <Button type="button" variant="ghost" size="sm" className="h-9 gap-1.5 px-2.5 text-xs" onClick={() => setFooter({ mode: "edit", meme: footer.meme, tag: footer.meme.tag })}>
                  <Tag className="size-3.5" />Tag
                </Button>
                <Button type="button" variant="ghost" size="sm" className="h-9 gap-1.5 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => handleDelete(footer.meme)}>
                  <Trash2 className="size-3.5" />Remove
                </Button>
                <IconButton type="button" variant="ghost" size="icon" className="size-9" tooltip="Cancel" aria-label="Cancel selection" onClick={() => setFooter(null)}>
                  <X className="size-3.5" />
                </IconButton>
              </div>
            </>
          ) : (
            <>
              <Tag aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                aria-label="Sticker tag" type="text" maxLength={MAX_MEME_TAG_LENGTH} value={footer.tag} autoFocus placeholder="Add a short tag…"
                onChange={(e) => setFooter((prev) => (prev?.mode === "edit" ? { ...prev, tag: e.target.value } : prev))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); commitTagEdit() }
                  else if (e.key === "Escape") { e.preventDefault(); setFooter(null) }
                }}
                className="h-9 min-w-0 flex-1 rounded-md border border-border/70 bg-background/70 px-2 text-base text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 sm:h-8 sm:text-xs"
              />
              <Button type="button" variant="secondary" size="sm" className="h-8 px-2.5 text-xs" onClick={commitTagEdit}>Save</Button>
              <IconButton type="button" variant="ghost" size="icon" className="size-8" tooltip="Cancel" aria-label="Cancel tag edit" onClick={() => setFooter(null)}>
                <X className="size-3.5" />
              </IconButton>
            </>
          )}
        </div>
      )}

      {dragging && (
        <div data-slot="memes-drop-overlay" className="pointer-events-none absolute inset-1.5 z-10 grid place-items-center rounded-xl border-2 border-dashed border-ring bg-background/85">
          <p className="text-sm font-medium text-foreground">Drop image or GIF to save</p>
        </div>
      )}
    </div>
  )
}

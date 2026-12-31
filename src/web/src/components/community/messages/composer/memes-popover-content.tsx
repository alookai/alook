"use client"

import { common_action_remove } from "#paraglide/messages/common_action_remove"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_messages_memes_drop_to_save } from "#paraglide/messages/community_messages_memes_drop_to_save"
import { community_messages_memes_item_alt } from "#paraglide/messages/community_messages_memes_item_alt"
import { community_messages_memes_label } from "#paraglide/messages/community_messages_memes_label"
import { community_messages_memes_load_error } from "#paraglide/messages/community_messages_memes_load_error"
import { community_messages_memes_remove } from "#paraglide/messages/community_messages_memes_remove"
import { community_messages_memes_send_aria } from "#paraglide/messages/community_messages_memes_send_aria"
import { community_messages_memes_send_named_aria } from "#paraglide/messages/community_messages_memes_send_named_aria"
import { community_messages_memes_upload } from "#paraglide/messages/community_messages_memes_upload"
import { useRef, useState } from "react"
import { BUILTIN_MEMES, type BuiltinMemeResource, type CommunityMemeResource } from "@alook/shared"
import { LoaderCircle, Plus, Trash2 } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverPopup, PopoverPortal, PopoverPositioner } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { isAnimatedMeme, resolveMemePreviewUrl, useMemesPanel, useTouchLongPress, warmMemeImage } from "@/hooks/community/use-memes"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export type SelectedMeme = CommunityMemeResource | BuiltinMemeResource

export type MemesPopoverContentProps = {
  open?: boolean
  onSelectMeme: (meme: SelectedMeme) => void
  onClose: () => void
}

const EAGER_TILE_COUNT = 20

export function MemesPopoverContent({ open = true, onSelectMeme, onClose }: MemesPopoverContentProps) {
  const hoverCapable = useHoverCapable()
  const reducedMotion = useReducedMotion()
  const { query: memesQuery, upload, remove, markUsedLocally } = useMemesPanel(true)

  const [dragging, setDragging] = useState(false)
  const [activeTileId, setActiveTileId] = useState<string | null>(null)
  const [touchSelected, setTouchSelected] = useState<{ meme: CommunityMemeResource; anchor: HTMLElement } | null>(null)

  const [prevOpen, setPrevOpen] = useState(open)
  const [openEpoch, setOpenEpoch] = useState(0)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) setOpenEpoch((n) => n + 1)
  }

  const fileInputRef = useRef<HTMLInputElement>(null)
  const pickedEpochRef = useRef(-1)
  const longPress = useTouchLongPress()

  const memes = memesQuery.data?.memes ?? []
  const pickMeme = (meme: SelectedMeme) => {
    if (!open || pickedEpochRef.current === openEpoch) return
    pickedEpochRef.current = openEpoch
    if ("attachmentId" in meme) markUsedLocally(meme.id)
    onSelectMeme(meme)
    onClose()
  }

  const uploadFiles = (files: FileList | null) => {
    for (const file of Array.from(files ?? [])) {
      if (file.type.startsWith("image/")) upload.mutate(file)
    }
  }
  const handleDelete = (meme: CommunityMemeResource) => {
    if (touchSelected?.meme.id === meme.id) setTouchSelected(null)
    remove.mutate(meme.id)
  }

  return (
    <div
      data-testid={tid.memesPopover}
      data-slot="memes-popover-panel"
      className="relative flex min-h-0 w-[calc(100vw-1.5rem)] max-w-full flex-col overflow-hidden sm:w-80"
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

      <div className="flex shrink-0 items-center justify-between gap-2 px-2.5 pt-2 pb-1.5">
        <span className="px-0.5 text-xs font-medium text-muted-foreground">{community_messages_memes_label()}</span>
        <IconButton
          variant="outline" size="icon" type="button" data-testid={tid.memesUploadButton}
          tooltip={community_messages_memes_upload()}
          aria-label={community_messages_memes_upload()}
          disabled={upload.isPending}
          onClick={() => fileInputRef.current?.click()} className="size-8 shrink-0 rounded-lg"
        >
          {upload.isPending ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" /> : <Plus className="size-4" />}
        </IconButton>
      </div>

      <ScrollArea className="flex min-h-0 flex-col" viewportClassName="min-h-0 max-h-68 rounded-b-2xl">
        <div className="space-y-2 px-2.5 pb-2.5">
          {memesQuery.isError && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 px-2.5 py-2">
              <p className="text-xs text-muted-foreground">{community_messages_memes_load_error()}</p>
              <Button variant="outline" size="sm" type="button" className="h-7 px-2 text-xs" onClick={() => void memesQuery.refetch()}>
                {common_action_retry()}
              </Button>
            </div>
          )}
          <div data-testid={tid.memesGrid} aria-busy={memesQuery.isLoading || undefined} className="grid grid-cols-4 gap-1.5">
            {memes.map((meme, index) => {
              const eager = index < EAGER_TILE_COUNT
              const animated = isAnimatedMeme(meme)
              const playAnimated = activeTileId === meme.id && hoverCapable && !reducedMotion && animated
              const setHover = (on: boolean) => setActiveTileId((id) => (on ? meme.id : id === meme.id ? null : id))
              return (
                <div
                  key={meme.id} data-slot="meme-tile-wrapper"
                  className={cn("group/tile relative aspect-square rounded-lg transition-colors", touchSelected?.meme.id === meme.id && "ring-2 ring-inset ring-ring")}
                  onPointerEnter={hoverCapable ? () => setHover(true) : undefined}
                  onPointerLeave={hoverCapable ? () => setHover(false) : undefined}
                >
                  <button
                    type="button" data-testid={tid.memeTile(meme.id)} aria-label={community_messages_memes_send_aria()}
                    onFocus={hoverCapable ? () => setHover(true) : undefined}
                    onBlur={hoverCapable ? () => setHover(false) : undefined}
                    onPointerDown={(e) => {
                      if (animated && meme.thumbnailUrl && meme.thumbnailUrl !== meme.url) warmMemeImage(meme.url)
                      if (!hoverCapable && e.pointerType !== "mouse") {
                        const anchor = e.currentTarget
                        longPress.start(() => setTouchSelected({ meme, anchor }))
                      }
                    }}
                    onPointerUp={longPress.clear} onPointerCancel={longPress.clear} onPointerMove={longPress.clear}
                    onClick={() => {
                      if (longPress.consumeFired()) return
                      pickMeme(meme)
                    }}
                    className="flex size-full cursor-pointer items-center justify-center overflow-hidden rounded-lg p-1.5 transition-colors hover:bg-accent/70 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  >
                    <img
                      src={playAnimated ? meme.url : resolveMemePreviewUrl(meme)}
                      alt={community_messages_memes_item_alt()}
                      width={meme.width ?? undefined}
                      height={meme.height ?? undefined}
                      loading={eager ? "eager" : "lazy"} decoding={eager ? "sync" : "async"} draggable={false} className="max-h-full max-w-full object-contain select-none"
                    />
                  </button>
                  {animated && (
                    <span aria-hidden="true" data-slot="meme-gif-badge" className="pointer-events-none absolute bottom-1 left-1 origin-bottom-left scale-75 rounded bg-foreground/75 px-1.5 py-0.5 text-xs leading-none font-semibold tracking-wide text-background uppercase">
                      GIF
                    </span>
                  )}
                  {hoverCapable && (
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="icon"
                      tooltip={community_messages_memes_remove()}
                      aria-label={community_messages_memes_remove()}
                      onClick={(e) => { e.stopPropagation(); handleDelete(meme) }}
                      className="pointer-events-none absolute top-1 right-1 grid size-5 cursor-pointer place-items-center rounded-md border border-border/70 bg-background text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/tile:pointer-events-auto group-hover/tile:opacity-100 group-focus-within/tile:pointer-events-auto group-focus-within/tile:opacity-100 hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                    >
                      <Trash2 className="size-2.5" />
                    </IconButton>
                  )}
                </div>
              )
            })}
            {BUILTIN_MEMES.map((meme, builtinIdx) => {
              const eager = memes.length + builtinIdx < EAGER_TILE_COUNT
              return (
                <button
                  key={meme.slug} type="button" data-testid={tid.memeTile(meme.slug)}
                  aria-label={community_messages_memes_send_named_aria({ label: meme.label })} title={meme.label}
                  onClick={() => pickMeme(meme)}
                  className="flex aspect-square cursor-pointer items-center justify-center overflow-hidden rounded-lg p-0.5 transition-colors hover:bg-accent/70 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                >
                  <img
                    src={meme.url} alt={meme.label} width={meme.width} height={meme.height}
                    loading={eager ? "eager" : "lazy"} decoding={eager ? "sync" : "async"} draggable={false} className="max-h-full max-w-full object-contain select-none"
                  />
                </button>
              )
            })}
          </div>
        </div>
      </ScrollArea>

      <Popover
        open={touchSelected !== null}
        onOpenChange={(open, details) => {
          if (open) return
          if (details.reason === "outside-press" && details.event?.type === "click" && touchSelected?.anchor.contains(details.event.target as Node | null)) return
          setTouchSelected(null)
        }}
      >
        <PopoverPortal>
          <PopoverPositioner anchor={touchSelected?.anchor} side="top" align="center" sideOffset={6} collisionPadding={8} style={{ zIndex: 70 }}>
            <PopoverPopup initialFocus={false} finalFocus={false} className="w-auto rounded-xl p-1 shadow-md">
              <div data-slot="meme-touch-actions">
                <Button
                  type="button" variant="ghost" size="sm"
                  className="h-8 gap-1.5 rounded-lg px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => { if (touchSelected) handleDelete(touchSelected.meme) }}
                >
                  <Trash2 className="size-3.5" />{common_action_remove()}
                </Button>
              </div>
            </PopoverPopup>
          </PopoverPositioner>
        </PopoverPortal>
      </Popover>

      {dragging && (
        <div data-slot="memes-drop-overlay" className="pointer-events-none absolute inset-1.5 z-10 grid place-items-center rounded-xl border-2 border-dashed border-ring bg-background/85">
          <p className="text-sm font-medium text-foreground">{community_messages_memes_drop_to_save()}</p>
        </div>
      )}
    </div>
  )
}

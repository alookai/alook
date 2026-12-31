"use client"

import { common_action_done } from "#paraglide/messages/common_action_done"
import { common_action_next } from "#paraglide/messages/common_action_next"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import {
  community_onboarding_gallery_go_to_aria,
} from "#paraglide/messages/community_onboarding_gallery_go_to_aria"
import { community_onboarding_gallery_previous } from "#paraglide/messages/community_onboarding_gallery_previous"
import { community_onboarding_gallery_slides } from "#paraglide/messages/community_onboarding_gallery_slides"
import { useState, type ComponentType, type KeyboardEvent } from "react"

import { ChevronLeft, ChevronRight, X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { cn } from "@/lib/utils"
import styles from "./onboarding-tiles.module.css"

export interface HelpGallerySlide {
  readonly key: string
  readonly title: string
  readonly body: string
  readonly tile: ComponentType<{ idPrefix?: string }>
}

export interface HelpGalleryDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  slides: readonly HelpGallerySlide[]
  idPrefixBase: string
  testId?: string
}

export function HelpGalleryDialog({
  open,
  onOpenChange,
  title,
  description,
  slides,
  idPrefixBase,
  testId,
}: HelpGalleryDialogProps) {
  const [state, setState] = useState({ open, index: 0 })
  if (open !== state.open) {
    setState({ open, index: open ? 0 : state.index })
  }

  const hoverCapable = useHoverCapable()
  const safeIndex = state.index < slides.length ? state.index : 0
  const slide = slides[safeIndex]!
  const Tile = slide.tile
  const isFirst = safeIndex === 0
  const isLast = safeIndex === slides.length - 1

  const setIndex = (next: number | ((current: number) => number)) =>
    setState((prev) => ({
      ...prev,
      index: typeof next === "function" ? next(prev.index) : next,
    }))

  const step = (dir: 1 | -1) =>
    setIndex((current) => Math.min(slides.length - 1, Math.max(0, current + dir)))

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return
    if (event.key === "ArrowLeft") {
      event.preventDefault()
      step(-1)
    } else if (event.key === "ArrowRight") {
      event.preventDefault()
      step(1)
    }
  }

  const closeButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={community_bots_tasks_close_tooltip()}
      className="-mr-1 shrink-0 text-muted-foreground hover:text-foreground"
    />
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-own-padding=""
        data-testid={testId}
        showCloseButton={false}
        onKeyDown={handleKeyDown}
        className="flex w-full max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <div data-slot="help-gallery-body" className="flex min-w-0 flex-col">
          <header className="flex items-start justify-between gap-4 px-5 pt-4 pb-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <DialogTitle className="text-base font-medium text-foreground">{title}</DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                {description}
              </DialogDescription>
            </div>
            {hoverCapable ? (
              <Tooltip>
                <DialogClose render={<TooltipTrigger render={closeButton} />}>
                  <X className="size-4" />
                </DialogClose>
                <TooltipContent>{community_bots_tasks_close_tooltip()}</TooltipContent>
              </Tooltip>
            ) : (
              <DialogClose render={closeButton}>
                <X className="size-4" />
              </DialogClose>
            )}
          </header>

          <div className="flex min-w-0 flex-col gap-4 px-5 pb-5">
            <div
              className={cn(
                styles.stage,
                "overflow-hidden rounded-xl border border-border/70",
              )}
            >
              <div className="aspect-200/130 w-full">
                <Tile key={slide.key} idPrefix={`${idPrefixBase}-${slide.key}`} />
              </div>
            </div>

            <div
              aria-live="polite"
              className="flex min-h-22 flex-col items-center justify-start gap-1 text-center"
            >
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium text-foreground">{slide.title}</h3>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  {safeIndex + 1}/{slides.length}
                </span>
              </div>
              <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">{slide.body}</p>
            </div>

            <footer className="flex items-center justify-between gap-2 pt-1">
              <IconButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={community_onboarding_gallery_previous()}
                tooltip={community_onboarding_gallery_previous()}
                onClick={() => step(-1)}
                disabled={isFirst}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <ChevronLeft className="size-5" />
              </IconButton>

              <div
                role="group"
                aria-label={community_onboarding_gallery_slides()}
                className="flex items-center gap-5 sm:gap-3"
              >
                {slides.map((entry, idx) => {
                  const active = idx === safeIndex
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      aria-current={active ? "step" : undefined}
                      aria-label={community_onboarding_gallery_go_to_aria({ title: entry.title })}
                      onClick={() => setIndex(idx)}
                      className={cn(
                        "relative size-2 rounded-full transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none max-sm:after:absolute max-sm:after:-inset-4.5 max-sm:after:content-['']",
                        active
                          ? "bg-foreground"
                          : "bg-border hover:bg-muted-foreground/70",
                      )}
                    />
                  )
                })}
              </div>

              {isLast ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                  className="shrink-0"
                >
                  {common_action_done()}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => step(1)}
                  className="shrink-0 gap-1"
                >
                  <span>{common_action_next()}</span>
                  <ChevronRight className="size-4" aria-hidden="true" />
                </Button>
              )}
            </footer>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

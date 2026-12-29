"use client"

import { useCallback, useState, type KeyboardEvent } from "react"
import * as m from "#paraglide/messages"
import { ChevronLeft, ChevronRight, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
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
import { useBotRolesStageMotion } from "@/hooks/community/use-bot-roles-stage-motion"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useIsMobile } from "@/hooks/use-mobile"
import { profileBannerBackground } from "@/lib/avatar/profile-banner"
import {
  BOT_ROLE_UI_META,
  type BotRoleTemplateId,
} from "@/lib/community/bots/bot-role-templates"
import { cn } from "@/lib/utils"
import { BotRoleIcon } from "./bot-role-template-picker"
import badgeStyles from "./bot-role-badges.module.css"
import styles from "./bot-roles-dialog.module.css"

function circularOffset(index: number, activeIndex: number, count: number): number {
  let delta = index - activeIndex
  if (delta > Math.floor(count / 2)) delta -= count
  if (delta < -Math.floor(count / 2)) delta += count
  return delta
}

export function BotRolesDialog({
  open,
  onOpenChange,
  onPickRole,
  onStartBlank,
  initialRoleId = "design-frontend",
  hasOnlineMachine = true,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onPickRole: (id: BotRoleTemplateId) => void
  onStartBlank: () => void
  initialRoleId?: BotRoleTemplateId
  hasOnlineMachine?: boolean
}) {
  const initialIndex = Math.max(
    0,
    BOT_ROLE_UI_META.findIndex((item) => item.id === initialRoleId),
  )
  const [activeIndex, setActiveIndex] = useState(initialIndex)
  const hoverCapable = useHoverCapable()
  const isMobile = useIsMobile()
  const count = BOT_ROLE_UI_META.length
  const activeRole = BOT_ROLE_UI_META[activeIndex] ?? BOT_ROLE_UI_META[0]!

  const step = useCallback(
    (dir: 1 | -1) => setActiveIndex((current) => (current + dir + count) % count),
    [count],
  )

  const { setStageRef, setSheenRef, registerSlotRef, consumeSuppressedClick, handlers } =
    useBotRolesStageMotion({ open, isMobile, activeIndex, onStep: step })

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
      aria-label={m.community_bots_roles_close_aria()}
      className="-mr-1 shrink-0 text-muted-foreground hover:text-foreground"
    />
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-own-padding=""
        data-testid="bot-roles-dialog"
        showCloseButton={false}
        onKeyDown={handleKeyDown}
        className={cn(
          styles.dialogContent,
          "flex max-h-[calc(var(--app-overlay-safe-height)-2rem)] w-full flex-col gap-0 overflow-hidden p-0",
        )}
      >
        <div data-slot="bot-roles-dialog-shell" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex shrink-0 items-start justify-between gap-4 px-5 pt-4 pb-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <DialogTitle className="text-base font-medium text-balance text-foreground">
                {m.community_bots_browse_roles()}
              </DialogTitle>
              <DialogDescription className="text-xs leading-relaxed text-muted-foreground">
                {m.community_bots_roles_description()}
              </DialogDescription>
            </div>
            {hoverCapable ? (
              <Tooltip>
                <DialogClose render={<TooltipTrigger render={closeButton} />}>
                  <X className="size-4" />
                </DialogClose>
                <TooltipContent>{m.community_bots_tasks_close_tooltip()}</TooltipContent>
              </Tooltip>
            ) : (
              <DialogClose render={closeButton}>
                <X className="size-4" />
              </DialogClose>
            )}
          </header>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex justify-center px-5 pt-3" aria-live="polite">
              <div
                data-role-tone={activeRole.id}
                data-selected="true"
                data-slot="bot-roles-active-badge"
                className={cn(badgeStyles.tone, badgeStyles.roleKeycap, badgeStyles.featuredBadge)}
              >
                <span className={badgeStyles.medallion}>
                  <BotRoleIcon id={activeRole.id} className="size-3 shrink-0" />
                </span>
                <span>{activeRole.role}</span>
              </div>
            </div>

            <div
              ref={setStageRef}
              className={cn(styles.stage, "touch-none select-none")}
              aria-roledescription="carousel"
              aria-label={m.community_bots_roles_carousel_aria()}
              {...handlers}
            >
              <IconButton
                type="button"
                variant="ghost"
                size="icon-sm"
                data-role-nav-arrow=""
                aria-label={m.community_bots_roles_previous()}
                tooltip={m.community_bots_roles_previous()}
                onClick={() => step(-1)}
                className={cn(
                  styles.navArrow,
                  styles.navPrev,
                  "text-muted-foreground hover:text-foreground",
                )}
              >
                <ChevronLeft className="size-4" />
              </IconButton>

              <div className={styles.deck}>
                {BOT_ROLE_UI_META.map((item, index) => {
                  const offset = circularOffset(index, activeIndex, count)
                  const isActive = offset === 0
                  return (
                    <button
                      key={item.id}
                      ref={registerSlotRef(index)}
                      type="button"
                      data-offset={String(offset)}
                      data-role-id={item.id}
                      aria-current={isActive ? "true" : undefined}
                      aria-label={
                        isActive
                          ? m.community_bots_roles_use_aria({ role: item.role })
                          : m.community_bots_roles_inspect_aria({ role: item.role })
                      }
                      onClick={() => {
                        if (consumeSuppressedClick()) return
                        if (isActive) onPickRole(item.id)
                        else setActiveIndex(index)
                      }}
                      className={styles.cardSlot}
                    >
                      <div className={styles.cardSurface}>
                        {isActive ? (
                          <div aria-hidden="true" className={styles.sheen}>
                            <div ref={setSheenRef} className={styles.sheenGlare} />
                          </div>
                        ) : null}
                        <div
                          aria-hidden="true"
                          className={styles.banner}
                          style={{ background: profileBannerBackground(item.avatarSeed) }}
                        />
                        <div className={styles.avatarRow}>
                          <div className={styles.avatarRing}>
                            <Avatar
                              label={item.role}
                              seed={item.avatarSeed}
                              size={68}
                              presence="online"
                              ringColor="var(--popover)"
                            />
                          </div>
                          <div className={styles.statusPill}>
                            <span aria-hidden="true">{item.statusEmoji}</span>
                            <span className="min-w-0 truncate">{item.statusText}</span>
                          </div>
                        </div>

                        <div className={styles.cardBody}>
                          <div className="flex min-w-0 flex-col gap-1">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="min-w-0 truncate text-base font-semibold leading-snug text-foreground">
                                {item.role}
                              </span>
                              <span
                                data-role-tone={item.id}
                                data-role-badge="pin"
                                className={cn(badgeStyles.tone, badgeStyles.enamelPin)}
                              >
                                <BotRoleIcon id={item.id} className={badgeStyles.enamelPinIcon} />
                                <span>{m.community_bots_roles_bot_badge()}</span>
                              </span>
                            </div>
                            <p className="text-xs leading-relaxed text-muted-foreground">
                              {item.shortSummary}
                            </p>
                          </div>

                          <div className={styles.stickersRow}>
                            {item.tags.map((tag) => (
                              <span
                                key={tag}
                                data-role-tone={item.id}
                                className={cn(badgeStyles.tone, badgeStyles.capabilitySticker)}
                              >
                                <span aria-hidden="true" className={badgeStyles.stickerDot} />
                                <span>{tag}</span>
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>

              <IconButton
                type="button"
                variant="ghost"
                size="icon-sm"
                data-role-nav-arrow=""
                aria-label={m.community_bots_roles_next()}
                tooltip={m.community_bots_roles_next()}
                onClick={() => step(1)}
                className={cn(
                  styles.navArrow,
                  styles.navNext,
                  "text-muted-foreground hover:text-foreground",
                )}
              >
                <ChevronRight className="size-4" />
              </IconButton>
            </div>

            <div
              role="group"
              aria-label={m.community_bots_roles_choose_aria()}
              className={styles.dotStrip}
            >
              {BOT_ROLE_UI_META.map((item, index) => {
                const active = index === activeIndex
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    aria-label={item.role}
                    data-role-tone={item.id}
                    data-active={active ? "true" : undefined}
                    onClick={() => setActiveIndex(index)}
                    className={cn(badgeStyles.tone, styles.dotButton)}
                  />
                )
              })}
            </div>

            {!hasOnlineMachine ? (
              <p className="px-5 pt-2 text-center text-xs leading-relaxed text-muted-foreground">
                {m.community_bots_roles_offline_note()}
              </p>
            ) : null}
          </div>

          <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-5 pt-6 pb-5">
            <Button type="button" variant="outline" onClick={onStartBlank}>
              {m.community_bots_roles_start_blank()}
            </Button>
            <Button type="button" onClick={() => onPickRole(activeRole.id)}>
              {m.community_bots_roles_use_cta()}
            </Button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  )
}

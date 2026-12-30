"use client"

import { useCallback, useState, type KeyboardEvent } from "react"
import { community_bots_browse_roles } from "#paraglide/messages/community_bots_browse_roles"
import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import { community_bots_roles_carousel_aria } from "#paraglide/messages/community_bots_roles_carousel_aria"
import { community_bots_roles_choose_aria } from "#paraglide/messages/community_bots_roles_choose_aria"
import { community_bots_roles_description } from "#paraglide/messages/community_bots_roles_description"
import { community_bots_roles_inspect_aria } from "#paraglide/messages/community_bots_roles_inspect_aria"
import { community_bots_roles_next } from "#paraglide/messages/community_bots_roles_next"
import { community_bots_roles_offline_note } from "#paraglide/messages/community_bots_roles_offline_note"
import { community_bots_roles_previous } from "#paraglide/messages/community_bots_roles_previous"
import { community_bots_roles_start_blank } from "#paraglide/messages/community_bots_roles_start_blank"
import { community_bots_roles_use_aria } from "#paraglide/messages/community_bots_roles_use_aria"
import { community_bots_roles_use_cta } from "#paraglide/messages/community_bots_roles_use_cta"
import { ChevronLeft, ChevronRight } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { useBotRolesStageMotion } from "@/hooks/community/use-bot-roles-stage-motion"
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
  const half = Math.floor(count / 2)
  const delta = index - activeIndex
  return delta > half ? delta - count : delta < -half ? delta + count : delta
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
  const [activeIndex, setActiveIndex] = useState(() =>
    Math.max(0, BOT_ROLE_UI_META.findIndex((item) => item.id === initialRoleId)),
  )
  const isMobile = useIsMobile()
  const count = BOT_ROLE_UI_META.length
  const activeRole = BOT_ROLE_UI_META[activeIndex] ?? BOT_ROLE_UI_META[0]!

  const step = useCallback(
    (dir: 1 | -1) => setActiveIndex((current) => (current + dir + count) % count),
    [count],
  )
  const { setStageRef, setSheenRef, registerSlotRef, consumeSuppressedClick, handlers } =
    useBotRolesStageMotion({ open, activeIndex, onStep: step })

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const tag = (event.target as HTMLElement | null)?.tagName
    if (tag === "INPUT" || tag === "TEXTAREA") return
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    event.preventDefault()
    step(event.key === "ArrowLeft" ? -1 : 1)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal={isMobile || "trap-focus"}>
      <DialogContent
        data-own-padding=""
        data-testid="bot-roles-dialog"
        onKeyDown={handleKeyDown}
        className={cn(
          styles.dialogContent,
          "flex max-h-[calc(var(--app-overlay-safe-height)-2rem)] w-full flex-col gap-0 overflow-hidden p-0",
        )}
      >
        <div data-slot="bot-roles-dialog-shell" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className={cn(styles.header, "flex shrink-0 flex-col gap-0.5 px-5 pt-4 pb-2")}>
            <DialogTitle className="text-base font-medium text-balance text-foreground">
              {community_bots_browse_roles()}
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed text-muted-foreground">
              {community_bots_roles_description()}
            </DialogDescription>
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
                aria-label={community_bots_roles_carousel_aria()}
                {...handlers}
              >
                {([-1, 1] as const).map((dir) => {
                  const label = dir < 0 ? community_bots_roles_previous() : community_bots_roles_next()
                  return (
                    <IconButton
                      key={dir}
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      data-role-nav-arrow=""
                      aria-label={label}
                      tooltip={label}
                      onClick={() => step(dir)}
                      className={cn(
                        styles.navArrow,
                        dir < 0 ? styles.navPrev : styles.navNext,
                        "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {dir < 0 ? <ChevronLeft className="size-4" /> : <ChevronRight className="size-4" />}
                    </IconButton>
                  )
                })}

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
                          ? community_bots_roles_use_aria({ role: item.role })
                          : community_bots_roles_inspect_aria({ role: item.role })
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
                                <span className="uppercase">{community_bots_privacy_bot_label()}</span>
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
            </div>

            <div role="group" aria-label={community_bots_roles_choose_aria()} className={styles.dotStrip}>
              {BOT_ROLE_UI_META.map((item, index) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={index === activeIndex}
                  aria-label={item.role}
                  data-role-tone={item.id}
                  data-active={index === activeIndex ? "true" : undefined}
                  onClick={() => setActiveIndex(index)}
                  className={cn(badgeStyles.tone, styles.dotButton)}
                />
              ))}
            </div>

            {!hasOnlineMachine ? (
              <p className="px-5 pt-2 text-center text-xs leading-relaxed text-muted-foreground">
                {community_bots_roles_offline_note()}
              </p>
            ) : null}
          </div>

          <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-5 pt-6 pb-5">
            <Button type="button" variant="outline" onClick={onStartBlank}>
              {community_bots_roles_start_blank()}
            </Button>
            <Button type="button" onClick={() => onPickRole(activeRole.id)}>
              {community_bots_roles_use_cta()}
            </Button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  )
}

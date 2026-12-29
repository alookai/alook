"use client"

import { Pause, Play, RotateCcw } from "lucide-react"
import { useRef } from "react"
import * as m from "#paraglide/messages"
import technostalgia from "@/components/brand/technostalgia"
import { PublicConnectMachineFrames } from "@/components/public-preview/public-preview-cards"
import { Button } from "@/components/ui/button"
import { useConnectMachineReplay } from "@/hooks/use-connect-machine-replay"
import { cn } from "@/lib/utils"
import styles from "./faq-connect-machine-replay.module.css"

const CTRL_BTN = "min-h-8 max-sm:min-h-11"
const LINK_CLS =
  "text-sm font-medium text-foreground underline underline-offset-4 hover:text-muted-foreground " +
  "focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-ring"

export default function FaqConnectMachineReplay({ active }: { active: boolean }) {
  const stageRef = useRef<HTMLDivElement>(null)
  const { status, play, pause, retry } = useConnectMachineReplay(stageRef, active)
  const enabled = status === "playing" || status === "paused" || status === "ended"

  return (
    <figure
      className={cn(styles.replay, "-mt-3 mb-8 max-sm:-mt-2 max-sm:mb-6")}
      aria-label={m.home_faq_replay_aria()}
      data-testid="faq-connect-machine-replay"
      data-demo-status={status}
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
          <span className="font-mono text-xs text-muted-foreground">{m.home_preview_connect_machine()}</span>
          <a href="/tutorials" className={LINK_CLS}>{m.home_faq_replay_tutorials()}</a>
        </div>
        <div
          className={cn(technostalgia.theme, styles.controls, "flex shrink-0 items-center gap-1")}
          role="group"
          aria-label={m.home_faq_replay_controls_aria()}
        >
          {status === "failed" ? (
            <Button type="button" variant="ghost" size="sm" className={CTRL_BTN} onClick={retry}>
              {m.home_faq_replay_retry()}
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={CTRL_BTN}
              disabled={!enabled}
              aria-label={status === "playing" ? m.home_faq_replay_pause_aria() : m.home_faq_replay_play_aria()}
              onClick={() => (status === "playing" ? pause() : play())}
            >
              {status === "playing" ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
              <span>{status === "playing" ? m.home_faq_replay_pause() : m.home_faq_replay_play()}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={CTRL_BTN}
            disabled={!enabled}
            aria-label={m.home_faq_replay_replay_aria()}
            onClick={() => play(true)}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span>{m.home_faq_replay_replay()}</span>
          </Button>
        </div>
      </div>
      <div
        ref={stageRef}
        className={cn(
          technostalgia.theme,
          styles.stage,
          "relative aspect-1120/660 w-full overflow-hidden rounded-lg border border-border bg-background",
        )}
        aria-hidden="true"
        inert
      >
        <PublicConnectMachineFrames
          userAvatar="avatar:beam:tutorial-gus"
          pointerClassName={cn(
            styles.pointer,
            "pointer-events-none absolute top-0 left-0 z-2 size-6 origin-top-left max-sm:size-4",
          )}
          pointerSize={24}
        />
      </div>
    </figure>
  )
}

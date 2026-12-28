"use client"

import { Pause, Play, RotateCcw } from "lucide-react"
import { useRef } from "react"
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
      aria-label="Connect a machine replay"
      data-testid="faq-connect-machine-replay"
      data-demo-status={status}
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
          <span className="font-mono text-xs text-muted-foreground">Connect a machine</span>
          <a href="/tutorials" className={LINK_CLS}>Full tutorials</a>
        </div>
        <div
          className={cn(technostalgia.theme, styles.controls, "flex shrink-0 items-center gap-1")}
          role="group"
          aria-label="Connect a machine replay playback"
        >
          {status === "failed" ? (
            <Button type="button" variant="ghost" size="sm" className={CTRL_BTN} onClick={retry}>
              Retry replay
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={CTRL_BTN}
              disabled={!enabled}
              aria-label={status === "playing" ? "Pause Connect a machine replay" : "Play Connect a machine replay"}
              onClick={() => (status === "playing" ? pause() : play())}
            >
              {status === "playing" ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
              <span>{status === "playing" ? "Pause" : "Play"}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={CTRL_BTN}
            disabled={!enabled}
            aria-label="Replay Connect a machine"
            onClick={() => play(true)}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span>Replay</span>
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

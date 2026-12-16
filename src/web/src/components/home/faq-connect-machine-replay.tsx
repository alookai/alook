"use client"

import { MousePointer2, Pause, Play, RotateCcw, Terminal } from "lucide-react"
import { useRef, type ReactNode } from "react"
import type { CommunityMachineSummary } from "@alook/shared"
import technostalgia from "@/components/brand/technostalgia"
import { MachineCard } from "@/components/community/machines/machine-card"
import { PairMachineSteps } from "@/components/community/machines/pair-machine-sheet"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { Button } from "@/components/ui/button"
import { SheetBody, SheetFooter, SheetHeader } from "@/components/ui/sheet"
import { useConnectMachineReplay } from "@/hooks/use-connect-machine-replay"
import { defaultTutorialPair, type TutorialPair } from "@/lib/step-guides"
import { LandingShellMotion, PrototypeSheet } from "./landing-shell-motion"
import styles from "./faq-connect-machine-replay.module.css"

const PAIRING_COMMAND = "npx --yes @alook/daemon@latest daemon start --machine-key <YOUR_MACHINE_KEY>"
const IGNORE = () => {}
const CTRL_BTN = "min-h-8 max-sm:min-h-11"
const KEYCAP = "invisible col-start-1 row-start-1 justify-self-end rounded-xs border border-border px-1.5 py-0.5 opacity-0"

export const CONNECT_SAMPLE_MACHINE: CommunityMachineSummary = {
  id: "tutorial-machine", hostname: "studio-mac", displayName: "Studio Mac", platform: "darwin", arch: "arm64", osRelease: "15.6", daemonVersion: "0.1.60",
  status: "online", lastSeenAt: "2026-10-27T12:00:00Z", createdAt: "2026-10-27T12:00:00Z", updatedAt: "2026-10-27T12:00:00Z",
  availableRuntimes: [{ id: "codex", status: "healthy" }, { id: "claude", status: "healthy" }],
}

function MachinesShell({ children }: { children: ReactNode }) {
  return <CommunityPreviewNavigation value={true}><LandingShellMotion userAvatar="avatar:beam:tutorial-gus" scene="machine" beat={0}>{children}</LandingShellMotion></CommunityPreviewNavigation>
}

function MachineListHeader() {
  return <div className="flex flex-1 flex-col gap-6 p-6"><header className="flex items-center justify-between"><div className="text-xl font-medium">Machines</div><Button data-connect-entry>Connect a machine</Button></header></div>
}

export function ConnectMachineFrames({ agents = defaultTutorialPair }: { agents?: TutorialPair }) {
  return (
    <>
      <div data-demo-frame><MachinesShell><MachineListHeader /></MachinesShell></div>
      <div data-demo-frame>
        <MachinesShell>
          <MachineListHeader />
          <PrototypeSheet label="Connect a machine">
            <SheetHeader><div className="text-lg font-semibold">Connect a machine</div></SheetHeader>
            <SheetBody><PairMachineSteps command={PAIRING_COMMAND} generating={false} onCopy={IGNORE} connectedHostname={null} headingAs="div" /></SheetBody>
            <SheetFooter><Button variant="secondary">Done</Button></SheetFooter>
          </PrototypeSheet>
        </MachinesShell>
      </div>
      <div data-demo-frame>
        <div className="m-auto w-[calc(100%-32px)] max-w-130 rounded-lg border border-border bg-background font-mono text-foreground max-sm:w-[calc(100%-16px)]">
          <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5 text-xs text-muted-foreground max-sm:px-2.5 max-sm:py-1.5" data-terminal-header>
            <Terminal size={14} aria-hidden="true" /><span>Terminal · your computer</span>
            <span className="ml-auto grid"><span className={KEYCAP} data-paste-key>⌘ V</span><span className={KEYCAP} data-enter-key>Enter ↵</span></span>
          </div>
          <pre className="m-0 p-5 font-mono text-xs leading-6 whitespace-pre-wrap wrap-anywhere max-sm:px-3 max-sm:py-2.5 max-sm:leading-5" data-command>
            <span className="select-none text-muted-foreground">$ </span><span data-command-text>{PAIRING_COMMAND}</span><span data-terminal-newline>{"\n"}</span><span className={styles.caret} data-terminal-caret />
          </pre>
        </div>
      </div>
      <div data-demo-frame>
        <MachinesShell>
          <div className="flex flex-1 flex-col gap-6 p-6">
            <div className="text-xl font-medium">Machines</div>
            <MachineCard machine={{ ...CONNECT_SAMPLE_MACHINE, availableRuntimes: agents.map((id) => ({ id, status: "healthy" })) }} onDelete={IGNORE} onReconnect={IGNORE} />
          </div>
        </MachinesShell>
      </div>
      <MousePointer2 className={`${styles.pointer} pointer-events-none absolute top-0 left-0 z-2 size-6 origin-top-left max-sm:size-4`} data-demo-pointer fill="var(--background)" />
    </>
  )
}

export default function FaqConnectMachineReplay({ active }: { active: boolean }) {
  const stageRef = useRef<HTMLDivElement>(null)
  const { status, play, pause, retry } = useConnectMachineReplay(stageRef, active)
  const enabled = status === "playing" || status === "paused" || status === "ended"

  return (
    <figure className={`${styles.replay} -mt-3 mb-8 max-sm:-mt-2 max-sm:mb-6`} aria-label="Connect a machine replay" data-testid="faq-connect-machine-replay" data-demo-status={status}>
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
          <span className="font-mono text-xs text-muted-foreground">Connect a machine</span>
          <a href="/tutorials" className="text-sm font-medium text-foreground underline underline-offset-4 hover:text-muted-foreground focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-ring">Full tutorials</a>
        </div>
        <div className={`${technostalgia.theme} ${styles.controls} flex shrink-0 items-center gap-1`} role="group" aria-label="Connect a machine replay playback">
          {status === "failed" ? (
            <Button type="button" variant="ghost" size="sm" className={CTRL_BTN} onClick={retry}>Retry replay</Button>
          ) : (
            <Button type="button" variant="ghost" size="sm" className={CTRL_BTN} disabled={!enabled} aria-label={status === "playing" ? "Pause Connect a machine replay" : "Play Connect a machine replay"} onClick={() => (status === "playing" ? pause() : play())}>
              {status === "playing" ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}<span>{status === "playing" ? "Pause" : "Play"}</span>
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" className={CTRL_BTN} disabled={!enabled} aria-label="Replay Connect a machine" onClick={() => play(true)}>
            <RotateCcw size={14} aria-hidden="true" /><span>Replay</span>
          </Button>
        </div>
      </div>
      <div ref={stageRef} className={`${technostalgia.theme} ${styles.stage} relative aspect-1120/660 w-full overflow-hidden rounded-lg border border-border bg-background`} aria-hidden="true" inert>
        <ConnectMachineFrames />
      </div>
    </figure>
  )
}

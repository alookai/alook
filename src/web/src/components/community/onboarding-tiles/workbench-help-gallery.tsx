"use client"

import { cn } from "@/lib/utils"
import { HelpGalleryDialog, type HelpGallerySlide } from "./help-gallery-dialog"
import { TileAvatar, TileIcon, TilePulseDot, TileStepRows, TileSvg, TileWindow } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function WorkbenchProjectTile({ idPrefix = "ot-wb-project" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Start private threads tied to any folder on your machine, or jot down quick ideas."
    >
      {(id) => (
        <>
          <line x1="74" y1="65" x2="90" y2="65" className={styles.trackDashed} />

          <g transform="translate(44 65)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.wbFolderPulse)}>
              <rect x="-30" y="-27" width="60" height="54" rx="10" className={styles.recessed} />
              <TileIcon id={id.folderLock} x={-10} y={-17} size={20} className="text-foreground" />
              <text x="0" y="16" textAnchor="middle" fontSize="8" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
                my-app/
              </text>
            </g>
          </g>

          <TilePulseDot haloR={5.5} coreR={3} fillClassName={styles.blueFill} className={styles.wbSpark} rmHide />

          <TileWindow x={90} y={20} width={96} height={90} title="Thread" titleAlign="start" headerHeight={19} />

          <g transform="translate(172 29.5)">
            <circle cx="0" cy="0" r="8.5" data-ot-anim="" data-ot-rm="hide" className={cn(styles.blueStroke, styles.originCenter, styles.wbLockRing)} opacity="0" />
            <circle cx="0" cy="0" r="7.5" className={styles.blueTint} />
            <TileIcon id={id.lock} size={9} style={{ color: "var(--tn-blue, var(--primary))" }} />
          </g>

          <g data-ot-anim="" className={styles.wbLine1}>
            <rect x="100" y="49" width="76" height="22" rx="6" className={styles.recessed} />
            <rect x="107" y="56" width="38" height="3" rx="1.5" className={styles.ink} opacity="0.72" />
            <rect x="107" y="63" width="54" height="3" rx="1.5" className={styles.mutedInk} opacity="0.52" />
          </g>

          <g data-ot-anim="" className={styles.wbLine2}>
            <rect x="100" y="77" width="76" height="22" rx="6" className={styles.blueTint} />
            <circle cx="110" cy="88" r="3" className={styles.onlineFill} />
            <rect x="118" y="86.5" width="44" height="3" rx="1.5" className={styles.blueFill} opacity="0.85" />
          </g>
        </>
      )}
    </TileSvg>
  )
}

export function WorkbenchAgentTile({ idPrefix = "ot-wb-agent" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Pick the AI agent you want for each thread to edit files, run commands, and show clean steps."
    >
      {(id) => (
        <>
          <rect x="40" y="14" width="120" height="24" rx="12" className={styles.recessed} />
          <g transform="translate(43 17)">
            <rect x="0" y="0" width="36" height="18" rx="9" data-ot-anim="" className={cn(styles.surface, styles.wbSwitcherKnob)} />
          </g>
          <circle cx="61" cy="26" r="3.4" className={styles.blueFill} />
          <rect x="97" y="23" width="6" height="6" rx="1.8" className={styles.onlineFill} />
          <polygon points="139,22.4 142.8,29.2 135.2,29.2" className={styles.mutedInk} opacity="0.78" />

          <rect x="26" y="46" width="148" height="68" rx="11" className={styles.surface} />

          <TileStepRows variant="wide" labelWidths={[38, 46]} checkId={id.check} />
        </>
      )}
    </TileSvg>
  )
}

export function WorkbenchMentionBotTile({ idPrefix = "ot-wb-mention" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Mention any of your bots in a Workbench thread to hand off reviews or get a second opinion."
    >
      {(id) => (
        <>
          <line x1="130" y1="65" x2="148" y2="65" className={styles.trackDashed} />

          <TileWindow x={14} y={20} width={116} height={90} title="Workbench" />

          <g data-ot-anim="" className={cn(styles.originCenter, styles.wbMentionPill)}>
            <rect x="24" y="47" width="42" height="17" rx="8.5" className={styles.blueTint} />
            <text x="45" y="58.2" textAnchor="middle" fontSize="8.5" fontWeight="600" style={{ fill: "var(--tn-blue, var(--primary))" }} className={styles.mono}>
              @Bot
            </text>
            <rect x="72" y="54" width="46" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
          </g>

          <g data-ot-anim="" className={styles.wbReplyCard}>
            <rect x="24" y="73" width="96" height="27" rx="7" className={styles.recessed} />
            <circle cx="34" cy="83" r="3" className={styles.onlineFill} />
            <rect x="42" y="81.5" width="48" height="3" rx="1.5" className={styles.ink} opacity="0.75" />
            <rect x="31" y="91" width="76" height="3" rx="1.5" className={styles.mutedInk} opacity="0.52" />
          </g>

          <g transform="translate(164 65)">
            <circle cx="0" cy="0" r="19" data-ot-anim="" data-ot-rm="hide" className={cn(styles.onlineStroke, styles.originCenter, styles.wbBotRing)} opacity="0" />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.wbBotJoin)}>
              <TileAvatar discId={id.disc} faceId={id.faceB} size={32} />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

export const WORKBENCH_HELP_SLIDES: readonly HelpGallerySlide[] = [
  {
    key: "project",
    title: "Private local workspace",
    tile: WorkbenchProjectTile,
    body: "Start private threads tied to any folder on your machine — or jot down quick ideas.",
  },
  {
    key: "agent",
    title: "Run any AI agent",
    tile: WorkbenchAgentTile,
    body: "Pick the AI agent you want for each thread to edit files, run commands, and show clean steps.",
  },
  {
    key: "mention-bot",
    title: "Pull in your bots",
    tile: WorkbenchMentionBotTile,
    body: "Mention any of your bots in a Workbench thread to hand off reviews or get a second opinion.",
  },
] as const

export function WorkbenchHelpGallery({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <HelpGalleryDialog
      open={open}
      onOpenChange={onOpenChange}
      title="How Workbench works"
      description="Three essentials for private local sessions."
      slides={WORKBENCH_HELP_SLIDES}
      idPrefixBase="workbench-help"
      testId="workbench-help-gallery"
    />
  )
}

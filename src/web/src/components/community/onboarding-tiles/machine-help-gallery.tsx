"use client"

import { community_bots_machine_label } from "#paraglide/messages/community_bots_machine_label"
import {
  community_onboarding_machine_bots_body,
} from "#paraglide/messages/community_onboarding_machine_bots_body"
import {
  community_onboarding_machine_bots_title,
} from "#paraglide/messages/community_onboarding_machine_bots_title"
import {
  community_onboarding_machine_connect_body,
} from "#paraglide/messages/community_onboarding_machine_connect_body"
import {
  community_onboarding_machine_connect_title,
} from "#paraglide/messages/community_onboarding_machine_connect_title"
import { community_onboarding_machine_cross_alt } from "#paraglide/messages/community_onboarding_machine_cross_alt"
import {
  community_onboarding_machine_cross_body,
} from "#paraglide/messages/community_onboarding_machine_cross_body"
import {
  community_onboarding_machine_cross_title,
} from "#paraglide/messages/community_onboarding_machine_cross_title"
import { community_onboarding_machine_files_label } from "#paraglide/messages/community_onboarding_machine_files_label"
import {
  community_onboarding_machine_gallery_desc,
} from "#paraglide/messages/community_onboarding_machine_gallery_desc"
import {
  community_onboarding_machine_gallery_title,
} from "#paraglide/messages/community_onboarding_machine_gallery_title"
import { community_onboarding_machine_local_alt } from "#paraglide/messages/community_onboarding_machine_local_alt"
import { community_onboarding_machine_local_title } from "#paraglide/messages/community_onboarding_machine_local_title"
import { community_onboarding_machine_multi_alt } from "#paraglide/messages/community_onboarding_machine_multi_alt"
import {
  community_onboarding_machine_privacy_body,
} from "#paraglide/messages/community_onboarding_machine_privacy_body"
import {
  community_onboarding_machine_privacy_title,
} from "#paraglide/messages/community_onboarding_machine_privacy_title"
import { community_onboarding_machine_work_title } from "#paraglide/messages/community_onboarding_machine_work_title"
import { seo_home_breadcrumb } from "#paraglide/messages/seo_home_breadcrumb"
import { cn } from "@/lib/utils"
import { HelpGalleryDialog, type HelpGallerySlide } from "./help-gallery-dialog"
import { MachineConnectTile } from "./machine-connect-tile"
import {
  TileAvatar, TileCheckBadge, TileIcon, TileMessageChip, TilePulseDot, TilePulseRing, TileSvg, TileWindow,
} from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

const MACHINE_BRANCHES = (
  <>
    <path d="M100 84 V66 Q100 60 94 60 H54 Q48 60 48 54 V52" />
    <path d="M100 84 V44" />
    <path d="M100 84 V66 Q100 60 106 60 H146 Q152 60 152 54 V52" />
  </>
)

export function MachinePrivacyTile({ idPrefix = "ot-machine-privacy" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_machine_local_alt()}
    >
      {(id) => (
        <>
          <TileWindow
            x={14}
            y={18}
            width={84}
            height={94}
            title={community_onboarding_machine_local_title()}
          />

          <g transform="translate(37 56)">
            <TileAvatar discId={id.disc} faceId={id.faceA} size={24} ringFill="var(--tn-surface, var(--card))" />
          </g>

          <rect x="24" y="76" width="64" height="24" rx="6" className={styles.recessed} />
          <TileIcon id={id.folderLock} x={31} y={81} size={14} />
          <text x="51" y="91" fontSize="8" fontWeight="500" className={cn(styles.mono, styles.mutedInk)}>
            {community_onboarding_machine_files_label()}
          </text>

          <line x1="118" y1="20" x2="118" y2="110" className={styles.trackDashed} />
          <line x1="56" y1="56" x2="148" y2="56" className={styles.track} />

          <g transform="translate(166 56)">
            <circle cx="0" cy="0" r="18" className={styles.surface} />
            <image href="/alook.svg" x="-12" y="-12" width="24" height="24" />
          </g>

          <TileMessageChip tone="allow" className={styles.mpSafeChip} />

          <g data-ot-anim="" className={cn(styles.originCenter, styles.mpSecretChip)}>
            <rect x="-10" y="-7" width="20" height="14" rx="4.5" className={styles.surface} />
            <rect x="-10" y="-7" width="20" height="14" rx="4.5" className={styles.roseStroke} />
            <circle cx="-3.5" cy="0" r="2.2" className={styles.roseFill} />
            <line x1="0.5" y1="0" x2="5.5" y2="0" className={styles.roseStroke} strokeWidth="1.5" />
          </g>

          <g transform="translate(118 56)">
            <TilePulseRing r={15} className={cn(styles.onlineStroke, styles.mpShieldGreenRing)} />
            <TilePulseRing r={15} className={cn(styles.roseStroke, styles.mpShieldRoseRing)} />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.mpShieldBody)}>
              <circle cx="0" cy="0" r="14" className={styles.surface} />
              <TileIcon id={id.shield} size={16} className="text-foreground" />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

export function MachineBotsTile({ idPrefix = "ot-machine-bots" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_machine_multi_alt()}
    >
      {(id) => (
        <>
          <g className={styles.track}>{MACHINE_BRANCHES}</g>
          <g data-ot-anim="" className={cn(styles.onlineStroke, styles.mbBranchActive)} strokeWidth="1.6">
            {MACHINE_BRANCHES}
          </g>

          {(
            [
              { x: 48, y: 38, size: 26, face: id.faceA, botCls: styles.mbBotA, dotCls: styles.mbBotDotA },
              { x: 100, y: 30, size: 28, face: id.faceB, botCls: styles.mbBotB, dotCls: styles.mbBotDotB },
              { x: 152, y: 38, size: 26, face: id.faceC, botCls: styles.mbBotC, dotCls: styles.mbBotDotC },
            ] as const
          ).map((b) => (
            <g key={b.face} transform={`translate(${b.x} ${b.y})`}>
              <g data-ot-anim="" className={cn(styles.originCenter, b.botCls)}>
                <TileAvatar discId={id.disc} faceId={b.face} size={b.size} onlineClassName={b.dotCls} />
              </g>
            </g>
          ))}

          <g transform="translate(100 98)">
            <rect x="-42" y="-14" width="84" height="28" rx="9" className={styles.surface} />
            <TileIcon id={id.monitor} x={-32} y={-9} size={18} />
            <text x="2" y="3" textAnchor="middle" fontSize="7.8" fontWeight="600" className={styles.ink}>
              {community_bots_machine_label()}
            </text>
            <g transform="translate(30 0)">
              <TilePulseRing r={6.5} className={cn(styles.onlineStroke, styles.mbMachineWakeRing)} />
              <circle cx="0" cy="0" r="3.4" className={styles.offlineFill} />
              <circle cx="0" cy="0" r="3.4" data-ot-anim="" className={cn(styles.onlineFill, styles.originCenter, styles.mbMachineOnline)} />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

export function MachineCrossControlTile({ idPrefix = "ot-machine-cross" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_machine_cross_alt()}
    >
      {(id) => (
        <>
          <line x1="72" y1="65" x2="128" y2="65" className={styles.trackDashed} />

          <TileWindow x={14} y={26} width={58} height={78} title={seo_home_breadcrumb()} headerHeight={17} />
          <g transform="translate(43 72)">
            <TilePulseRing r={15} className={cn(styles.onlineStroke, styles.mxBotHalo)} />
            <TileAvatar discId={id.disc} faceId={id.faceA} size={26} ringFill="var(--tn-surface, var(--card))" />
          </g>

          <TileWindow
            x={128}
            y={26}
            width={58}
            height={78}
            title={community_onboarding_machine_work_title()}
            headerHeight={17}
          />
          <rect x="136" y="52" width="42" height="38" rx="6" className={styles.screen} />
          <line x1="142" y1="62" x2="158" y2="62" className={styles.track} opacity="0.7" />
          <line x1="142" y1="70" x2="170" y2="70" className={styles.track} opacity="0.55" />

          <TileCheckBadge x={166} y={79} r={8} checkId={id.check} className={styles.mxCheck} />

          <TilePulseDot haloR={6.5} coreR={3.6} fillClassName={styles.blueFill} className={styles.mxCmdPacket} />
          <TilePulseDot haloR={6.5} coreR={3.6} fillClassName={styles.onlineFill} className={styles.mxAckPacket} rmHide />

          <g transform="translate(100 65)">
            <TilePulseRing r={14} className={cn(styles.blueStroke, styles.mxLockRing)} />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.mxLockPulse)}>
              <circle cx="0" cy="0" r="13" className={styles.surface} />
              <circle cx="0" cy="0" r="13" className={styles.blueStroke} strokeWidth="1.25" opacity="0.6" />
              <TileIcon id={id.lock} size={13} style={{ color: "var(--tn-blue, var(--primary))" }} />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

export const MACHINE_HELP_SLIDES: readonly HelpGallerySlide[] = [
  {
    key: "connect",
    get title() { return community_onboarding_machine_connect_title() },
    tile: MachineConnectTile,
    get body() { return community_onboarding_machine_connect_body() },
  },
  {
    key: "privacy",
    get title() { return community_onboarding_machine_privacy_title() },
    tile: MachinePrivacyTile,
    get body() { return community_onboarding_machine_privacy_body() },
  },
  {
    key: "bots",
    get title() { return community_onboarding_machine_bots_title() },
    tile: MachineBotsTile,
    get body() { return community_onboarding_machine_bots_body() },
  },
  {
    key: "cross-control",
    get title() { return community_onboarding_machine_cross_title() },
    tile: MachineCrossControlTile,
    get body() { return community_onboarding_machine_cross_body() },
  },
] as const

export function MachineHelpGallery({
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
      title={community_onboarding_machine_gallery_title()}
      description={community_onboarding_machine_gallery_desc()}
      slides={MACHINE_HELP_SLIDES}
      idPrefixBase="machine-help"
      testId="machine-help-gallery"
    />
  )
}

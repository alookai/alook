"use client"

import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import { community_bots_trigger_history } from "#paraglide/messages/community_bots_trigger_history"
import { community_members_hidden_badge } from "#paraglide/messages/community_members_hidden_badge"
import {
  community_messages_memory_update_notes,
} from "#paraglide/messages/community_messages_memory_update_notes"
import {
  community_onboarding_agent_background_alt,
} from "#paraglide/messages/community_onboarding_agent_background_alt"
import {
  community_onboarding_agent_background_label,
} from "#paraglide/messages/community_onboarding_agent_background_label"
import { community_onboarding_agent_card_label } from "#paraglide/messages/community_onboarding_agent_card_label"
import { community_onboarding_agent_doc_label } from "#paraglide/messages/community_onboarding_agent_doc_label"
import { community_onboarding_agent_gallery_desc } from "#paraglide/messages/community_onboarding_agent_gallery_desc"
import { community_onboarding_agent_gallery_title } from "#paraglide/messages/community_onboarding_agent_gallery_title"
import { community_onboarding_agent_memory_alt } from "#paraglide/messages/community_onboarding_agent_memory_alt"
import { community_onboarding_agent_memory_body } from "#paraglide/messages/community_onboarding_agent_memory_body"
import {
  community_onboarding_agent_memory_prefs_label,
} from "#paraglide/messages/community_onboarding_agent_memory_prefs_label"
import { community_onboarding_agent_memory_title } from "#paraglide/messages/community_onboarding_agent_memory_title"
import {
  community_onboarding_agent_parallel_body,
} from "#paraglide/messages/community_onboarding_agent_parallel_body"
import {
  community_onboarding_agent_parallel_title,
} from "#paraglide/messages/community_onboarding_agent_parallel_title"
import { community_onboarding_agent_privacy_alt } from "#paraglide/messages/community_onboarding_agent_privacy_alt"
import {
  community_onboarding_agent_privacy_title,
} from "#paraglide/messages/community_onboarding_agent_privacy_title"
import { community_onboarding_agent_rich_alt } from "#paraglide/messages/community_onboarding_agent_rich_alt"
import { community_onboarding_agent_rich_body } from "#paraglide/messages/community_onboarding_agent_rich_body"
import { community_onboarding_agent_rich_title } from "#paraglide/messages/community_onboarding_agent_rich_title"
import { community_onboarding_agent_schedule_alt } from "#paraglide/messages/community_onboarding_agent_schedule_alt"
import {
  community_onboarding_agent_schedules_title,
} from "#paraglide/messages/community_onboarding_agent_schedules_title"
import { community_onboarding_gallery_slides } from "#paraglide/messages/community_onboarding_gallery_slides"
import { home_demo_chat } from "#paraglide/messages/home_demo_chat"
import { cn } from "@/lib/utils"
import { HelpGalleryDialog, type HelpGallerySlide } from "./help-gallery-dialog"
import {
  TileAvatar, TileIcon, TileMemberSilhouette, TilePulseDot, TilePulseRing, TileStepRows, TileSvg, TileWindow,
} from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function MemoryTile({ idPrefix = "ot-memory" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_agent_memory_alt()}
    >
      {(id) => (
        <>
          <rect x="64" y="6" width="72" height="16" rx="8" className={styles.surface} />
          {(
            [
              ["preferences", community_onboarding_agent_memory_prefs_label(), styles.memLabel0, false],
              ["history", community_bots_trigger_history(), styles.memLabel1, true],
              ["notes", community_messages_memory_update_notes(), styles.memLabel2, true],
            ] as const
          ).map(([key, label, cls, rmHide]) => (
            <text
              key={key}
              x="100"
              y="16.5"
              textAnchor="middle"
              fontSize="8.5"
              fontWeight="600"
              data-ot-anim=""
              data-ot-rm={rmHide ? "hide" : undefined}
              className={cn(styles.ink, cls)}
            >
              {label}
            </text>
          ))}

          <circle cx="100" cy="74" r="36" className={styles.trackDashed} />

          <g transform="translate(100 74)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.memBot)}>
              <TileAvatar discId={id.disc} faceId={id.faceA} size={32} showStatus={false} />
            </g>
            <circle cx="12" cy="12" r="5" fill="var(--tn-surface-2, var(--muted))" />
            <circle cx="12" cy="12" r="3.3" className={styles.offlineFill} />
            <circle cx="12" cy="12" r="3.3" data-ot-anim="" className={cn(styles.onlineFill, styles.memDot)} />
          </g>

          <g transform="translate(100 74)">
            <g data-ot-anim="" className={styles.memOrbit}>
              {(
                [
                  { x: 0, y: -36, icon: id.book, accent: true },
                  { x: 31.18, y: 18, icon: id.layers, accent: false },
                  { x: -31.18, y: 18, icon: id.clock, accent: true },
                ] as const
              ).map((item) => (
                <g key={item.icon} transform={`translate(${item.x} ${item.y})`}>
                  <g data-ot-anim="" className={cn(styles.originCenter, styles.memCounter)}>
                    <circle cx="0" cy="0" r="12" className={styles.surface} />
                    <TileIcon
                      id={item.icon}
                      size={14}
                      className={item.accent ? "ot-accent" : undefined}
                      style={item.accent ? undefined : { color: "var(--tn-blue, var(--primary))" }}
                    />
                  </g>
                </g>
              ))}
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

export function BotParallelWorkTile({ idPrefix = "ot-bot-parallel" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_agent_background_alt()}
    >
      {(id) => (
        <>
          <rect x="14" y="20" width="70" height="90" rx="11" className={styles.surface} />
          <g transform="translate(34 40)">
            <TileAvatar discId={id.disc} faceId={id.faceA} size={22} ringFill="var(--tn-surface, var(--card))" />
          </g>
          <text x="51" y="43" fontSize="8.5" fontWeight="600" className={styles.ink}>
            {home_demo_chat()}
          </text>

          <g data-ot-anim="" className={styles.bpChat1}>
            <rect x="23" y="60" width="52" height="16" rx="6" className={styles.recessed} />
            <rect x="29" y="66.5" width="30" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
          </g>

          <g data-ot-anim="" className={styles.bpChat2}>
            <rect x="23" y="82" width="52" height="18" rx="6" className={styles.blueTint} />
            <rect x="29" y="89.5" width="36" height="3" rx="1.5" className={styles.blueFill} opacity="0.8" />
          </g>

          <rect x="94" y="20" width="92" height="90" rx="11" className={styles.recessed} />
          <text x="104" y="36" fontSize="8" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
            {community_onboarding_agent_background_label()}
          </text>

          <TileStepRows variant="compact" labelWidths={[30, 34]} checkId={id.check} />
        </>
      )}
    </TileSvg>
  )
}

export function BotRichOutputTile({ idPrefix = "ot-bot-rich" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_agent_rich_alt()}
    >
      {(id) => (
        <>
          <g transform="translate(34 62)">
            <TileAvatar discId={id.disc} faceId={id.faceB} size={32} />
          </g>

          <line x1="52" y1="62" x2="64" y2="62" className={styles.trackDashed} />

          <TileWindow x={64} y={16} width={122} height={92} />

          <g data-ot-anim="" className={styles.brCard1}>
            <text x="176" y="27.5" textAnchor="end" fontSize="7.5" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
              {community_onboarding_agent_card_label()}
            </text>
            <rect x="74" y="43" width="102" height="18" rx="6" className={styles.blueTint} />
            <circle cx="84" cy="52" r="3" className={styles.blueFill} />
            <rect x="92" y="50.5" width="52" height="3" rx="1.5" className={styles.blueFill} />
            <rect x="74" y="66" width="102" height="16" rx="6" className={styles.recessed} />
            <circle cx="84" cy="74" r="3" stroke="var(--tn-line, var(--border))" strokeWidth="1.4" fill="none" />
            <rect x="92" y="72.5" width="44" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
            <rect x="74" y="88" width="44" height="11" rx="5.5" className={styles.blueFill} />
            <rect x="123" y="88" width="38" height="11" rx="5.5" className={styles.recessed} />
          </g>

          <g data-ot-anim="" data-ot-rm="hide" className={styles.brCard2}>
            <text x="176" y="27.5" textAnchor="end" fontSize="7.5" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
              {community_onboarding_agent_doc_label()}
            </text>
            <rect x="75" y="44" width="56" height="5" rx="2.5" className={styles.ink} opacity="0.8" />
            <rect x="75" y="55" width="98" height="3" rx="1.5" className={styles.mutedInk} opacity="0.5" />
            <rect x="75" y="62" width="88" height="3" rx="1.5" className={styles.mutedInk} opacity="0.5" />
            <rect x="75" y="71" width="100" height="24" rx="6" className={styles.recessed} />
            <rect x="82" y="78" width="4" height="10" rx="2" className={styles.onlineFill} />
            <rect x="91" y="79" width="58" height="3" rx="1.5" className={styles.ink} opacity="0.7" />
            <rect x="91" y="85" width="42" height="3" rx="1.5" className={styles.mutedInk} opacity="0.5" />
          </g>

          <g data-ot-anim="" data-ot-rm="hide" className={styles.brCard3}>
            <text x="176" y="27.5" textAnchor="end" fontSize="7.5" fontWeight="600" className={cn(styles.mono, styles.mutedInk)}>
              {community_onboarding_gallery_slides()}
            </text>
            <rect x="74" y="42" width="102" height="54" rx="7" className={styles.screen} />
            <rect x="82" y="50" width="38" height="4.5" rx="2" className={styles.ink} opacity="0.8" />
            <rect x="82" y="58" width="26" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
            <rect x="132" y="74" width="8" height="14" rx="2" className={styles.blueFill} opacity="0.55" />
            <rect x="144" y="64" width="8" height="24" rx="2" className={styles.blueFill} opacity="0.8" />
            <rect x="156" y="54" width="8" height="34" rx="2" className={styles.onlineFill} />
          </g>

          <g transform="translate(125 118)">
            <circle cx="-10" cy="0" r="2.2" data-ot-anim="" className={cn(styles.ink, styles.originCenter, styles.brDot1)} />
            <circle cx="0" cy="0" r="2.2" data-ot-anim="" className={cn(styles.ink, styles.originCenter, styles.brDot2)} />
            <circle cx="10" cy="0" r="2.2" data-ot-anim="" className={cn(styles.ink, styles.originCenter, styles.brDot3)} />
          </g>
        </>
      )}
    </TileSvg>
  )
}

export function BotScheduleTriggerTile({ idPrefix = "ot-bot-schedule" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_agent_schedule_alt()}
    >
      {(id) => (
        <>
          <line x1="49" y1="45" x2="82" y2="58" className={styles.trackDashed} />
          <line x1="49" y1="85" x2="82" y2="72" className={styles.trackDashed} />
          <line x1="118" y1="65" x2="136" y2="65" className={styles.track} />

          <g transform="translate(36 40)">
            <TilePulseRing r={15} className={cn(styles.blueStroke, styles.bsClockRing)} />
            <circle cx="0" cy="0" r="14" className={styles.surface} />
            <TileIcon id={id.clock} size={15} style={{ color: "var(--tn-blue, var(--primary))" }} />
          </g>

          <g transform="translate(36 90)">
            <TilePulseRing r={15} className={cn(styles.onlineStroke, styles.bsMailRing)} />
            <circle cx="0" cy="0" r="14" className={styles.surface} />
            <TileIcon id={id.mail} size={15} className="ot-accent" />
          </g>

          <TilePulseDot haloR={6} coreR={3.4} fillClassName={styles.blueFill} className={styles.bsPulseClock} />
          <TilePulseDot haloR={6} coreR={3.4} fillClassName={styles.onlineFill} className={styles.bsPulseMail} rmHide />

          <g transform="translate(100 65)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.bsBotWake)}>
              <TileAvatar discId={id.disc} faceId={id.faceA} size={32} />
            </g>
          </g>

          <g transform="translate(136 38)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.bsUpdateCard)}>
              <rect x="0" y="0" width="50" height="54" rx="10" className={styles.surface} />
              <circle cx="11" cy="13" r="3" className={styles.onlineFill} />
              <rect x="18" y="11.5" width="21" height="3" rx="1.5" className={styles.ink} opacity="0.78" />
              <rect x="8" y="24" width="34" height="3" rx="1.5" className={styles.mutedInk} opacity="0.52" />
              <rect x="8" y="31" width="26" height="3" rx="1.5" className={styles.mutedInk} opacity="0.52" />
              <rect x="8" y="40" width="22" height="6" rx="3" className={styles.blueTint} />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

export function BotPrivacyTile({ idPrefix = "ot-bot-privacy" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_agent_privacy_alt()}
    >
      {(id) => (
        <>
          <g transform="translate(100 26)">
            <rect x="-32" y="-11" width="64" height="22" rx="11" data-ot-anim="" data-ot-rm="hide" className={cn(styles.blueStroke, styles.originCenter, styles.bvShieldRing)} opacity="0" />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.bvShieldPill)}>
              <rect x="-32" y="-11" width="64" height="22" rx="11" className={styles.surface} />
              <rect x="-32" y="-11" width="64" height="22" rx="11" className={styles.blueTint} opacity="0.65" />
              <TileIcon id={id.shield} x={-24} y={-6.5} size={13} style={{ color: "var(--tn-blue, var(--primary))" }} />
              <text x="6" y="3" textAnchor="middle" fontSize="8" fontWeight="600" className={styles.ink}>
                {community_members_hidden_badge()}
              </text>
            </g>
          </g>

          <rect x="20" y="48" width="160" height="62" rx="14" className={styles.surface} />

          <TileMemberSilhouette cx={54} cy={76} />
          <TileMemberSilhouette cx={146} cy={76} />

          <g transform="translate(100 76)">
            <TileAvatar discId={id.disc} faceId={id.faceA} size={30} showStatus={false} />

            <g data-ot-anim="" className={cn(styles.originCenter, styles.bvCloak)}>
              <TileMemberSilhouette cx={0} cy={0} />
              <circle cx="0" cy="0" r="17.5" className={styles.trackDashed} stroke="var(--tn-blue, var(--primary))" opacity="0.65" />
            </g>

            <g data-ot-anim="" data-ot-rm="hide" className={styles.bvBotTag}>
              <rect x="-12" y="18" width="24" height="11" rx="5.5" className={styles.blueTint} />
              <text x="0" y="25.8" textAnchor="middle" fontSize="7" fontWeight="600" className={styles.ink}>
                {community_bots_privacy_bot_label()}
              </text>
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

export const AGENT_HELP_SLIDES: readonly HelpGallerySlide[] = [
  {
    key: "memory",
    get title() { return community_onboarding_agent_memory_title() },
    tile: MemoryTile,
    get body() { return community_onboarding_agent_memory_body() },
  },
  {
    key: "parallel",
    get title() { return community_onboarding_agent_parallel_title() },
    tile: BotParallelWorkTile,
    get body() { return community_onboarding_agent_parallel_body() },
  },
  {
    key: "rich-output",
    get title() { return community_onboarding_agent_rich_title() },
    tile: BotRichOutputTile,
    get body() { return community_onboarding_agent_rich_body() },
  },
  {
    key: "schedules",
    get title() { return community_onboarding_agent_schedules_title() },
    tile: BotScheduleTriggerTile,
    get body() { return community_onboarding_agent_schedule_alt() },
  },
  {
    key: "privacy",
    get title() { return community_onboarding_agent_privacy_title() },
    tile: BotPrivacyTile,
    get body() { return community_onboarding_agent_privacy_alt() },
  },
] as const

export function AgentHelpGallery({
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
      title={community_onboarding_agent_gallery_title()}
      description={community_onboarding_agent_gallery_desc()}
      slides={AGENT_HELP_SLIDES}
      idPrefixBase="agent-help"
      testId="agent-help-gallery"
    />
  )
}

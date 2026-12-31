"use client"

import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import {
  community_onboarding_privacy_channel_label,
} from "#paraglide/messages/community_onboarding_privacy_channel_label"
import {
  community_onboarding_privacy_gallery_desc,
} from "#paraglide/messages/community_onboarding_privacy_gallery_desc"
import {
  community_onboarding_privacy_gallery_title,
} from "#paraglide/messages/community_onboarding_privacy_gallery_title"
import {
  community_settings_bot_privacy_hide_label,
} from "#paraglide/messages/community_settings_bot_privacy_hide_label"
import { community_onboarding_privacy_hide_body } from "#paraglide/messages/community_onboarding_privacy_hide_body"
import { community_onboarding_privacy_private_alt } from "#paraglide/messages/community_onboarding_privacy_private_alt"
import {
  community_onboarding_privacy_private_body,
} from "#paraglide/messages/community_onboarding_privacy_private_body"
import {
  community_onboarding_privacy_private_pill,
} from "#paraglide/messages/community_onboarding_privacy_private_pill"
import {
  community_onboarding_privacy_private_room_label,
} from "#paraglide/messages/community_onboarding_privacy_private_room_label"
import {
  community_onboarding_privacy_readonly_alt,
} from "#paraglide/messages/community_onboarding_privacy_readonly_alt"
import {
  community_onboarding_privacy_readonly_body,
} from "#paraglide/messages/community_onboarding_privacy_readonly_body"
import {
  community_settings_bot_privacy_readonly_label,
} from "#paraglide/messages/community_settings_bot_privacy_readonly_label"
import {
  community_onboarding_privacy_reads_only_label,
} from "#paraglide/messages/community_onboarding_privacy_reads_only_label"
import {
  community_onboarding_privacy_teammate_label,
} from "#paraglide/messages/community_onboarding_privacy_teammate_label"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { BotPrivacyTile } from "./agent-help-gallery"
import { HelpGalleryDialog, type HelpGallerySlide } from "./help-gallery-dialog"
import {
  TileAvatar, TileCheckBadge, TileIcon, TileMemberSilhouette, TileMessageChip, TilePulseDot, TilePulseRing, TileSvg,
} from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

function TileTopPill({ label, width }: { label: string; width: number }) {
  const half = width / 2
  return (
    <g transform="translate(100 19)">
      <rect x={-half} y="-10" width={width} height="20" rx="10" className={styles.surface} />
      <rect x={-half} y="-10" width={width} height="20" rx="10" className={styles.blueTint} opacity="0.65" />
      <text x="0" y="3" textAnchor="middle" fontSize="8" fontWeight="600" className={styles.ink}>{label}</text>
    </g>
  )
}

function PrivateInvitesTile({ idPrefix = "ot-bpa-private" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_privacy_private_alt()}
    >
      {(id) => (
        <>
          <TileTopPill label={community_onboarding_privacy_private_pill()} width={96} />
          <TileMemberSilhouette cx={36} cy={52} r={14} surfaceClassName={styles.surface} opacity={0.65} />
          <text x="36" y="75" textAnchor="middle" fontSize="7" fontWeight="500" className={styles.mutedInk}>
            {community_onboarding_privacy_teammate_label()}
          </text>

          <line x1="50" y1="56" x2="104" y2="70" className={styles.trackDashed} />
          <TilePulseDot
            haloR={5.5}
            coreR={3.1}
            fillClassName={styles.blueFill}
            className={styles.bpaInvitePacket}
            rmHide
          />

          <rect x="96" y="36" width="88" height="76" rx="12" className={styles.surface} />
          <rect x="104" y="44" width="60" height="16" rx="6" className={styles.recessed} />
          <TileIcon id={id.lock} x={109} y={47} size={10} style={{ color: "var(--tn-blue, var(--primary))" }} />
          <text x="122" y="54.8" fontSize="7.4" fontWeight="600" className={styles.ink}>
            {community_onboarding_privacy_private_room_label()}
          </text>
          <TileMemberSilhouette cx={164} cy={84} r={10.5} opacity={0.6} />
          <TileCheckBadge x={176} y={44} r={7.5} checkId={id.check} className={styles.bpaInviteCheck} />

          <g transform="translate(68 92)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.bpaInviteBot)}>
              <TilePulseRing r={16} className={cn(styles.blueStroke, styles.bpaInviteRing)} />
              <TileAvatar discId={id.disc} faceId={id.faceB} size={26} ringFill="var(--tn-surface, var(--card))" />
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

function ReadOnlyTile({ idPrefix = "ot-bpa-readonly" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label={community_onboarding_privacy_readonly_alt()}
    >
      {(id) => (
        <>
          <TileTopPill label={community_members_perm_read_only()} width={68} />

          <rect x="16" y="36" width="68" height="76" rx="12" className={styles.surface} />
          <text x="26" y="51" fontSize="7.5" fontWeight="600" className={styles.ink}>
            {community_onboarding_privacy_channel_label()}
          </text>
          <rect x="25" y="59" width="48" height="12" rx="5" className={styles.blueTint} />
          <rect x="30" y="63.5" width="32" height="3" rx="1.5" className={styles.blueFill} opacity="0.8" />
          <rect x="25" y="76" width="48" height="12" rx="5" className={styles.recessed} />
          <rect x="30" y="80.5" width="26" height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
          <rect x="25" y="93" width="38" height="10" rx="5" className={styles.recessed} />

          <line x1="86" y1="54" x2="142" y2="54" className={styles.track} />
          <TileMessageChip tone="allow" className={styles.bpaReadIn} />

          <line x1="86" y1="84" x2="142" y2="84" className={styles.trackDashed} />
          <TileMessageChip tone="block" className={styles.bpaReadBlockOut} />

          <g transform="translate(105 84)">
            <TilePulseRing r={12} className={cn(styles.roseStroke, styles.bpaReadShieldRing)} />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.bpaReadShield)}>
              <circle cx="0" cy="0" r="10.5" className={styles.surface} />
              <circle cx="0" cy="0" r="10.5" className={styles.roseStroke} strokeWidth="1.5" />
              <line x1="-4" y1="-4" x2="4" y2="4" className={styles.roseStroke} strokeWidth="1.7" />
              <line x1="4" y1="-4" x2="-4" y2="4" className={styles.roseStroke} strokeWidth="1.7" />
            </g>
          </g>

          <g transform="translate(162 68)">
            <TilePulseRing r={18} className={cn(styles.onlineStroke, styles.bpaReadAlertRing)} />
            <TileAvatar discId={id.disc} faceId={id.faceA} size={30} />
          </g>
          <text x="162" y="103" textAnchor="middle" fontSize="7" fontWeight="500" className={styles.mutedInk}>
            {community_onboarding_privacy_reads_only_label()}
          </text>
        </>
      )}
    </TileSvg>
  )
}

export const BOT_PRIVACY_HELP_SLIDES: readonly HelpGallerySlide[] = [
  {
    key: "hide",
    get title() { return community_settings_bot_privacy_hide_label() },
    tile: BotPrivacyTile,
    get body() { return community_onboarding_privacy_hide_body() },
  },
  {
    key: "private-channels",
    get title() { return community_onboarding_privacy_private_pill() },
    tile: PrivateInvitesTile,
    get body() { return community_onboarding_privacy_private_body() },
  },
  {
    key: "read-only",
    get title() { return community_settings_bot_privacy_readonly_label() },
    tile: ReadOnlyTile,
    get body() { return community_onboarding_privacy_readonly_body() },
  },
] as const

export function BotPrivacyHelpGallery({
  open, onOpenChange,
}: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <HelpGalleryDialog
      open={open}
      onOpenChange={onOpenChange}
      title={community_onboarding_privacy_gallery_title()}
      description={community_onboarding_privacy_gallery_desc()}
      slides={BOT_PRIVACY_HELP_SLIDES}
      idPrefixBase="bot-privacy-help"
      testId={tid.botPrivacyHelpGallery}
    />
  )
}

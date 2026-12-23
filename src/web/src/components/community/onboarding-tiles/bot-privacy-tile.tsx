"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

function MemberSilhouette({ cx, cy }: { cx: number; cy: number }) {
  return (
    <g transform={`translate(${cx} ${cy})`}>
      <circle cx="0" cy="0" r="15" className={styles.recessed} />
      <circle cx="0" cy="-3.5" r="4.6" className={styles.mutedInk} opacity="0.62" />
      <path d="M-8 9.2 C-7.2 4.6 -3.8 2.8 0 2.8 C3.8 2.8 7.2 4.6 8 9.2" className={styles.mutedInk} opacity="0.62" />
    </g>
  )
}

export function BotPrivacyTile({ idPrefix = "ot-bot-privacy" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="Hide your bots as regular members in servers, block sensitive data locally, and choose where they act."
    >
      {(id) => (
        <>
          <g transform="translate(100 26)">
            <rect x="-32" y="-11" width="64" height="22" rx="11" data-ot-anim="" className={cn(styles.blueStroke, styles.originCenter, styles.bvShieldRing)} opacity="0" />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.bvShieldPill)}>
              <rect x="-32" y="-11" width="64" height="22" rx="11" className={styles.surface} />
              <rect x="-32" y="-11" width="64" height="22" rx="11" className={styles.blueTint} opacity="0.65" />
              <svg x="-24" y="-6.5" width="13" height="13" viewBox="0 0 24 24" style={{ color: "var(--tn-blue, var(--primary))" }}>
                <use href={`#${id.shield}`} />
              </svg>
              <text x="6" y="3" textAnchor="middle" fontSize="8" fontWeight="600" className={styles.ink}>
                Hidden
              </text>
            </g>
          </g>

          <rect x="20" y="48" width="160" height="62" rx="14" className={styles.surface} />

          <MemberSilhouette cx={54} cy={76} />
          <MemberSilhouette cx={146} cy={76} />

          <g transform="translate(100 76)">
            <TileAvatar discId={id.disc} faceId={id.faceA} size={30} showStatus={false} />

            <g data-ot-anim="" className={cn(styles.originCenter, styles.bvCloak)}>
              <MemberSilhouette cx={0} cy={0} />
              <circle cx="0" cy="0" r="17.5" className={styles.trackDashed} stroke="var(--tn-blue, var(--primary))" opacity="0.65" />
            </g>

            <g data-ot-anim="" className={styles.bvBotTag}>
              <rect x="-12" y="18" width="24" height="11" rx="5.5" className={styles.blueTint} />
              <text x="0" y="25.8" textAnchor="middle" fontSize="7" fontWeight="600" className={styles.ink}>
                Bot
              </text>
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

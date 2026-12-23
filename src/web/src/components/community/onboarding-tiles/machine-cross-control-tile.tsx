"use client"

import { cn } from "@/lib/utils"
import { TileAvatar, TileSvg, TileWindow } from "./tile-primitives"
import styles from "./onboarding-tiles.module.css"

export function MachineCrossControlTile({ idPrefix = "ot-machine-cross" }: { idPrefix?: string }) {
  return (
    <TileSvg
      idPrefix={idPrefix}
      label="A bot on one machine can run commands, edit files, or use apps on your other online machine over an encrypted link."
    >
      {(id) => (
        <>
          <line x1="72" y1="65" x2="128" y2="65" className={styles.trackDashed} />

          <TileWindow x={14} y={26} width={58} height={78} title="Home" headerHeight={17} />
          <g transform="translate(43 72)">
            <circle cx="0" cy="0" r="15" data-ot-anim="" className={cn(styles.onlineStroke, styles.originCenter, styles.mxBotHalo)} opacity="0" />
            <TileAvatar discId={id.disc} faceId={id.faceA} size={26} ringFill="var(--tn-surface, var(--card))" />
          </g>

          <TileWindow x={128} y={26} width={58} height={78} title="Work" headerHeight={17} />
          <rect x="136" y="52" width="42" height="38" rx="6" className={styles.screen} />
          <line x1="142" y1="62" x2="158" y2="62" className={styles.track} opacity="0.7" />
          <line x1="142" y1="70" x2="170" y2="70" className={styles.track} opacity="0.55" />

          <g transform="translate(166 79)">
            <g data-ot-anim="" className={cn(styles.originCenter, styles.mxCheck)}>
              <circle cx="0" cy="0" r="8" className={styles.surface} />
              <circle cx="0" cy="0" r="8" className={styles.onlineStroke} />
              <svg x="-5" y="-5" width="10" height="10" viewBox="0 0 24 24" className="ot-accent">
                <use href={`#${id.check}`} />
              </svg>
            </g>
          </g>

          <g data-ot-anim="" className={cn(styles.originCenter, styles.mxCmdPacket)}>
            <circle cx="0" cy="0" r="6.5" className={styles.blueFill} opacity="0.22" />
            <circle cx="0" cy="0" r="3.6" className={styles.blueFill} />
          </g>

          <g data-ot-anim="" className={cn(styles.originCenter, styles.mxAckPacket)}>
            <circle cx="0" cy="0" r="6.5" className={styles.onlineFill} opacity="0.22" />
            <circle cx="0" cy="0" r="3.6" className={styles.onlineFill} />
          </g>

          <g transform="translate(100 65)">
            <circle cx="0" cy="0" r="14" data-ot-anim="" className={cn(styles.blueStroke, styles.originCenter, styles.mxLockRing)} opacity="0" />
            <g data-ot-anim="" className={cn(styles.originCenter, styles.mxLockPulse)}>
              <circle cx="0" cy="0" r="13" className={styles.surface} />
              <circle cx="0" cy="0" r="13" className={styles.blueStroke} strokeWidth="1.25" opacity="0.6" />
              <svg x="-6.5" y="-6.5" width="13" height="13" viewBox="0 0 24 24" style={{ color: "var(--tn-blue, var(--primary))" }}>
                <use href={`#${id.lock}`} />
              </svg>
            </g>
          </g>
        </>
      )}
    </TileSvg>
  )
}

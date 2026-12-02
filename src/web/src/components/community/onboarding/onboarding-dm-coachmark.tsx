"use client"

import { HAND_DRAWN_RING_PATH } from "@/components/ui/hand-drawn-annotation"
import { useOnboardingDmCoachmark } from "@/hooks/community/use-onboarding-dm-coachmark"
import { tid } from "@/lib/community/testids"
import styles from "./onboarding-dm-coachmark.module.css"

export function OnboardingDmCoachmark({ dmId }: { dmId: string }) {
  const { active, rect, exiting } = useOnboardingDmCoachmark(dmId)

  if (!active || !rect) return null

  const padX = 14
  const padY = 12
  const rx = (rect.width + padX * 2) / 56
  const ry = (rect.height + padY * 2) / 56
  const tx = rect.left + rect.width / 2 - 28 * rx
  const ty = rect.top + rect.height / 2 - 28 * ry

  const labelLeft = Math.max(16, Math.min(rect.left + 20, rect.vw - 260))
  const labelTop = Math.max(64, rect.top - 96)

  const sx = labelLeft + 150
  const sy = labelTop + 42
  const ex = Math.min(rect.left + Math.max(64, rect.width * 0.28), rect.vw - 24)
  const ey = rect.top - 10
  const cx1 = sx + 26
  const cy1 = sy + 18
  const cx2 = ex - 16
  const cy2 = ey - 22

  const arrowD = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`
  const headD = `M ${(ex - 11).toFixed(1)} ${(ey - 5).toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)} L ${(ex + 4).toFixed(1)} ${(ey - 11).toFixed(1)}`

  return (
    <div
      className={styles.overlay}
      data-testid={tid.onboardingDmCoachmark}
      data-state={exiting ? "exiting" : "visible"}
      aria-hidden="true"
    >
      <svg className={styles.svg} viewBox={`0 0 ${rect.vw} ${rect.vh}`} width={rect.vw} height={rect.vh} fill="none">
        <g transform={`translate(${tx.toFixed(1)} ${ty.toFixed(1)}) scale(${rx.toFixed(3)} ${ry.toFixed(3)})`}>
          <path
            className={styles.ring}
            pathLength={1}
            vectorEffect="non-scaling-stroke"
            d={HAND_DRAWN_RING_PATH}
          />
        </g>
        <path className={styles.arrow} pathLength={1} d={arrowD} />
        <path className={styles.arrowHead} pathLength={1} d={headD} />
      </svg>
      <div
        className={styles.label}
        style={{ left: `${labelLeft.toFixed(1)}px`, top: `${labelTop.toFixed(1)}px` }}
      >
        <span className={styles.title}>Chat with {active.botName} here!</span>
        <span className={styles.hint}>your first Alook assistant</span>
      </div>
    </div>
  )
}

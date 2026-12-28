import Image from "next/image"
import { useId, type CSSProperties } from "react"
import { GeneratedAvatar } from "@/components/avatar/generated-avatar"
import styles from "./landing-sky.module.css"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"

type CubicCurve = readonly [number, number, number, number, number, number]
type Sheet = {
  size: number
  delay: number
  duration: number
  curve: CubicCurve
  mobileCurve: CubicCurve
  spin: number
  line: { who: string; seed: string; text: string }
}

// Arcs start at the typewriter's paper slot (0,0) and drift up and outwards
// with the wind. Phone paths drift out sideways from the paper top and stay
// below the copy (they never cross the headline).
const SHEETS: readonly Sheet[] = [
  { size: 118, delay: 0, duration: 13, spin: -1, curve: [-30, -90, -150, -150, -260, -330], mobileCurve: [-50, -10, -120, 0, -175, -40], line: { who: "Gus", seed: "gus", text: "ship it tonight?" } },
  { size: 100, delay: 2.6, duration: 15, spin: 1, curve: [40, -110, 160, -170, 220, -380], mobileCurve: [50, -5, 120, 5, 170, -35], line: { who: "Shelly", seed: "shelly", text: "looks good to me" } },
  { size: 126, delay: 5.2, duration: 14, spin: 1, curve: [-10, -140, -60, -240, -120, -460], mobileCurve: [-40, 10, -100, 30, -160, 10], line: { who: "Alli · agent", seed: "alli", text: "on it, 2 fixes" } },
  { size: 96, delay: 7.8, duration: 12, spin: -1, curve: [70, -60, 200, -120, 330, -260], mobileCurve: [40, 10, 110, 25, 165, 5], line: { who: "Tracy", seed: "tracy", text: "who has the logs?" } },
  { size: 112, delay: 10.4, duration: 16, spin: -1, curve: [20, -120, 90, -260, 60, -480], mobileCurve: [30, -60, 80, -100, 130, -180], line: { who: "Claude Code", seed: "claude-code", text: "tests pass ✓" } },
  { size: 92, delay: 12.2, duration: 13, spin: 1, curve: [-80, -60, -220, -90, -360, -220], mobileCurve: [-50, -30, -120, -40, -175, -80], line: { who: "Codex", seed: "codex", text: "logs attached" } },
]

const WAYPOINT_TS = [0.08, 0.28, 0.52, 0.78, 1] as const

function evalCubic(curve: CubicCurve, t: number): readonly [number, number] {
  const [x1, y1, x2, y2, x3, y3] = curve
  const u = 1 - t
  const x = 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3
  const y = 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3
  return [Math.round(x * 10) / 10, Math.round(y * 10) / 10] as const
}

function sheetVars(sheet: Sheet, index: number): CSSProperties {
  const vars: Record<string, string | number> = {
    "--sheet-size": `${sheet.size}px`,
    "--sheet-delay": `${sheet.delay}s`,
    "--sheet-duration": `${sheet.duration}s`,
    "--sheet-spin": sheet.spin,
  }
  WAYPOINT_TS.forEach((t, step) => {
    const [dx, dy] = evalCubic(sheet.curve, t)
    const [mx, my] = evalCubic(sheet.mobileCurve, t)
    vars[`--s-x${step + 1}`] = `${dx}px`
    vars[`--s-y${step + 1}`] = `${dy}px`
    vars[`--sm-x${step + 1}`] = `${mx}px`
    vars[`--sm-y${step + 1}`] = `${my}px`
  })
  const restT = (42 + index * 9) / 100
  const [rx, ry] = evalCubic(sheet.curve, restT)
  const [mrx, mry] = evalCubic(sheet.mobileCurve, restT)
  vars["--s-rx"] = `${rx}px`
  vars["--s-ry"] = `${ry}px`
  vars["--sm-rx"] = `${mrx}px`
  vars["--sm-ry"] = `${mry}px`
  return vars as CSSProperties
}

const SHEET_STYLES: readonly CSSProperties[] = SHEETS.map(sheetVars)

function PaperAvatar({ src, seed, size }: { src?: string; seed: string; size: number }) {
  if (src) {
    return (
      <Image
        src={src}
        alt=""
        width={size}
        height={size}
        aria-hidden="true"
        className="shrink-0 rounded-full object-cover"
      />
    )
  }
  return (
    <span aria-hidden="true" className="inline-flex shrink-0">
      <GeneratedAvatar seed={seed} size={size} className="shrink-0 rounded-full" />
    </span>
  )
}

function CurledSheet({ line, size }: { line: Sheet["line"]; size: number }) {
  const id = useId()
  const avatarSize = Math.round(size * 0.17)
  return (
    <>
      <svg viewBox="0 0 100 126" className={styles.paper}>
        <defs>
          {/* The bend: lit on one side, shaded across the curl */}
          <linearGradient id={`${id}-bend`} x1="0" y1="0" x2="1" y2="0.25">
            <stop offset="0" stopColor="#fffdf8" />
            <stop offset="0.45" stopColor="#f6efe1" />
            <stop offset="0.78" stopColor="#ded2bb" />
            <stop offset="1" stopColor="#f3ecdf" />
          </linearGradient>
          <linearGradient id={`${id}-curl`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#cfc2a8" />
            <stop offset="1" stopColor="#fffdf8" />
          </linearGradient>
        </defs>
        <path d="M5 23 C 30 15, 68 13, 93 20 C 96 56, 97 94, 94 127 C 66 134, 34 135, 7 129 C 2 94, 2 56, 5 23 Z" fill="rgb(20 40 80 / 12%)" />
        <path d="M7 19 C 30 11, 68 9, 91 16 C 94 52, 95 90, 92 123 C 66 130, 34 131, 9 125 C 4 90, 4 52, 7 19 Z" fill="rgb(20 40 80 / 14%)" />
        <path d="M6 12 C 30 4, 68 2, 92 9 C 95 46, 96 84, 93 117 C 66 124, 34 125, 8 119 C 3 84, 3 46, 6 12 Z" fill={`url(#${id}-bend)`} />
        <path d="M30 8 C 32 46, 33 86, 31 122" stroke="#ffffff" strokeOpacity="0.8" strokeWidth="2.4" fill="none" />
        <path d="M72 5 C 76 44, 78 86, 75 123" stroke="#bfb196" strokeOpacity="0.35" strokeWidth="5" fill="none" />
        <path d="M80 6 C 86 8, 90 10, 92 9 C 91 16, 89 22, 86 26 C 84 18, 83 12, 80 6 Z" fill={`url(#${id}-curl)`} />
      </svg>
      <span className={styles.line}>
        <span className={styles.lineAuthor}>
          <PaperAvatar src={LANDING_HUMAN_AVATARS[line.seed]} seed={line.seed} size={avatarSize} />
          <b>{line.who}</b>
        </span>
        {line.text}
      </span>
    </>
  )
}

/** Paper flurry (Gus #2461, #2465): curled sheets arc up out of the paper
 * slot and drift with the wind, fluttering in 3D. A separate layer anchored to
 * the hero artwork — it does not reach into the typewriter. */
export function PaperFlurry() {
  return (
    <div className={styles.flurry} aria-hidden="true">
      {SHEETS.map((sheet, index) => (
        <div
          key={index}
          className={styles.sheet}
          style={SHEET_STYLES[index]}
          data-mobile-hidden={index >= 4 || undefined}
        >
          <div className={styles.flutter}>
            <CurledSheet line={sheet.line} size={sheet.size} />
          </div>
        </div>
      ))}
    </div>
  )
}

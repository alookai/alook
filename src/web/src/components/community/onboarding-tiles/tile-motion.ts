import gsap from "gsap"

export const OT_EASE = "sine.inOut"

export function comeOnline(tl: gsap.core.Timeline, sel: string, ox: number, oy: number, pos?: gsap.Position) {
  tl.set(sel, { opacity: 1 }, pos)
    .to(sel, { scale: 1.35, duration: 0.18, ease: "power2.out", svgOrigin: `${ox} ${oy}` }, pos)
    .to(sel, { scale: 1, duration: 0.28, ease: "power2.inOut", svgOrigin: `${ox} ${oy}` })
}

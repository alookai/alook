"use client"

import { useRef } from "react"
import gsap from "gsap"
import { useGSAP } from "@gsap/react"
import { TileDefs, tileIds } from "./tile-defs"
import { OT_EASE, comeOnline, goOffline } from "./tile-motion"

function freshStartCaption(fillPercent: number, resetting: boolean): string {
  if (resetting) return "Starting fresh…"
  if (fillPercent >= 85) return "Full"
  if (fillPercent >= 35) return "Long chat"
  return "Fresh chat"
}

export function NapTile({ idPrefix = "ot-fresh-start" }: { idPrefix?: string }) {
  const ref = useRef<SVGSVGElement>(null)
  const id = tileIds(idPrefix)

  useGSAP(
    () => {
      const scope = ref.current
      if (!scope) return
      const C = 188.5
      const ringEl = scope.querySelector(".ot-ring") as SVGCircleElement
      const pctEl = scope.querySelector(".ot-pct") as SVGTextElement
      gsap.set(".ot-refresh-badge", { opacity: 0, scale: 0.85, transformOrigin: "152px 40px" })
      gsap.set(".ot-refresh-spin", { rotation: 0, transformOrigin: "12px 12px" })
      gsap.set(".ot-dot", { opacity: 1 })
      gsap.set(ringEl, { attr: { "stroke-dashoffset": C } })
      pctEl.textContent = "Fresh chat"
      const br = gsap.to(".ot-agent", { scale: 1.03, duration: 2, ease: OT_EASE, yoyo: true, repeat: -1, transformOrigin: "center" })

      const ctx = { v: 0, resetting: false }
      const sync = () => {
        pctEl.textContent = freshStartCaption(ctx.v, ctx.resetting)
        ringEl.setAttribute("stroke-dashoffset", (C * (1 - ctx.v / 100)).toFixed(1))
      }
      const tl = gsap.timeline({ repeat: -1, defaults: { ease: OT_EASE } })

      tl.to(ctx, {
        v: 100,
        duration: 3.2,
        ease: "power1.in",
        onStart: () => { ctx.resetting = false; sync() },
        onUpdate: () => { sync(); br.timeScale(1 - (ctx.v / 100) * 0.7) },
      })
        .to({}, { duration: 0.55 })
        .to(".ot-agent", { opacity: 0.38, duration: 0.45, onStart: () => { ctx.resetting = true; sync() } })
        .to(".ot-refresh-badge", { opacity: 1, scale: 1, duration: 0.35, ease: "power2.out" }, "<0.05")
        .to(".ot-refresh-spin", { rotation: -360, duration: 0.85, ease: "power2.inOut" }, "<")
      goOffline(tl, ".ot-dot", 112, 71, "<")

      tl.to(ctx, { v: 0, duration: 0.75, ease: "power2.inOut", onUpdate: sync }, "<0.1")
        .to(".ot-refresh-badge", { opacity: 0, scale: 0.85, duration: 0.35 })
        .to(".ot-agent", { opacity: 1, duration: 0.45, onStart: () => { ctx.resetting = false; sync(); br.timeScale(1) } }, "+=0.2")
        .set(".ot-refresh-spin", { rotation: 0 })
      comeOnline(tl, ".ot-dot", 112, 71, "<")
      tl.to({}, { duration: 1.1 })
    },
    { scope: ref }
  )

  return (
    <svg ref={ref} viewBox="0 0 200 130" className="ot-svg h-full w-full">
      <TileDefs idPrefix={idPrefix} />
      <circle cx="100" cy="60" r="30" fill="none" stroke="var(--muted)" strokeWidth="5" />
      <circle
        className="ot-ring"
        cx="100"
        cy="60"
        r="30"
        fill="none"
        stroke="var(--status-online)"
        strokeWidth="5"
        strokeLinecap="round"
        transform="rotate(-90 100 60)"
        strokeDasharray="188.5"
        strokeDashoffset="188.5"
      />
      <g className="ot-agent ot-center">
        <svg x="83" y="43" width="34" height="34" viewBox="0 0 36 36">
          <g clipPath={`url(#${id.disc})`}>
            <use href={`#${id.faceA}`} />
          </g>
        </svg>
      </g>
      <g className="ot-online">
        <circle cx="112" cy="71" r="6" fill="var(--card)" />
        <circle cx="112" cy="71" r="4" fill="var(--muted-foreground)" />
        <circle className="ot-dot" cx="112" cy="71" r="4" fill="var(--status-online)" />
      </g>
      <text className="ot-pct" x="100" y="106" textAnchor="middle" fontFamily="DM Sans, sans-serif" fontSize="10" fontWeight="500" fill="var(--muted-foreground)">
        Fresh chat
      </text>
      <g className="ot-refresh-badge ot-accent" opacity="0">
        <circle cx="152" cy="40" r="12" fill="var(--muted)" />
        <svg x="144" y="32" width="16" height="16" viewBox="0 0 24 24">
          <g className="ot-refresh-spin">
            <use href={`#${id.refresh}`} />
          </g>
        </svg>
      </g>
    </svg>
  )
}

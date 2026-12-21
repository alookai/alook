import { createRef } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"

const animation = vi.hoisted(() => ({
  controls: {
    start: vi.fn<(state: string) => Promise<void>>(() => Promise.resolve()),
    subscribe: () => () => {},
  },
  reduced: false,
}))

vi.mock("motion/react", async (original) => ({
  ...await original<typeof import("motion/react")>(),
  useAnimation: () => animation.controls,
}))

vi.mock("@/hooks/use-reduced-motion", () => ({ useReducedMotion: () => animation.reduced }))

import {
  createAnimatedIcon,
  createLayeredAnimatedIcon,
  createNudgeAnimatedIcon,
  createRotateAnimatedIcon,
  createScaleAnimatedIcon,
  createSlashOffAnimatedIcon,
} from "./animated-icon"
import { Button } from "@/components/ui/button"
import * as LucideIcons from "./lucide"
import {
  Archive,
  ArrowDown,
  Ban,
  Bell,
  BellOff,
  Bot,
  Check,
  CheckIcon,
  ChevronRight,
  CircleHelp,
  File,
  Gauge,
  HelpCircle,
  ImageOff,
  InfoIcon,
  Loader2,
  LoaderCircleIcon,
  Lock,
  Mail,
  Moon,
  Play,
  Plus,
  Pointer,
  User,
  WifiOff,
} from "./lucide"

const Fixture = createAnimatedIcon(["fixture"], function useArtwork() {
  return <path d="M2 2h20v20" />
})

beforeEach(() => {
  animation.controls.start.mockClear()
  animation.reduced = false
})

describe("animated icon integration", () => {
  it("keeps a real nested SVG, geometry, accessible name and SVG ref", () => {
    const ref = createRef<SVGSVGElement>()
    const view = render(<svg><Fixture ref={ref} x="88" y="86" width="32" height="26" strokeWidth="1.5" stroke="green" fill="none" role="img" aria-label="Local files" /></svg>)
    const icon = view.getByRole("img", { name: "Local files" })
    expect(ref.current).toBe(icon)
    expect(icon.namespaceURI).toBe("http://www.w3.org/2000/svg")
    expect(icon.parentElement?.tagName).toBe("svg")
    expect(["x", "y", "width", "height", "stroke-width", "stroke"].map((name) => icon.getAttribute(name))).toEqual(["88", "86", "32", "26", "1.5", "green"])
    expect(view.container.querySelector("div")).toBeNull()
    expect(icon.hasAttribute("aria-hidden")).toBe(false)
  })

  it("keeps current aliases bound to the same selected component", () => {
    expect(Check).toBe(CheckIcon)
    expect(Loader2).toBe(LoaderCircleIcon)
    expect(CircleHelp).toBe(HelpCircle)
  })

  it("uses button enter/leave without taking over click, focus or touch", () => {
    const click = vi.fn()
    const view = render(<Button onClick={click}><Fixture style={{ pointerEvents: "none" }} className="size-4 animate-spin" />Run</Button>)
    const button = view.getByRole("button", { name: "Run" })
    const icon = button.querySelector("svg")!
    fireEvent.focus(button)
    fireEvent.touchStart(button)
    fireEvent.click(button)
    expect(click).toHaveBeenCalledTimes(1)
    expect(animation.controls.start).not.toHaveBeenCalled()
    fireEvent.mouseEnter(button)
    fireEvent.mouseLeave(button)
    expect(animation.controls.start.mock.calls.map((args) => args[0])).toEqual(["animate", "normal"])
    expect(icon.style.pointerEvents).toBe("none")
    expect(icon.classList.contains("animate-spin")).toBe(true)
  })

  it("does not start animation on disabled or inert controls", () => {
    const view = render(<><Button disabled><Fixture />Disabled</Button><div inert><Button><Fixture />Inert</Button></div><div role="menuitem" data-disabled=""><Fixture />Unavailable</div></>)
    for (const owner of view.container.querySelectorAll("button,[role=menuitem]")) fireEvent.mouseEnter(owner)
    expect(animation.controls.start).not.toHaveBeenCalled()
  })

  it("leaves decorative input hit testing unchanged", () => {
    const view = render(<div data-testid="field"><Fixture style={{ pointerEvents: "none" }} /><input aria-label="Search" /></div>)
    fireEvent.mouseEnter(view.getByTestId("field"))
    expect(animation.controls.start).toHaveBeenCalledWith("animate")
    expect(view.container.querySelector("svg")?.style.pointerEvents).toBe("none")
    view.getByRole("textbox", { name: "Search" }).focus()
    expect(document.activeElement).toBe(view.getByRole("textbox", { name: "Search" }))
  })

  it("removes the listener when an icon leaves a retained control", () => {
    const view = render(<button><Fixture />Action</button>)
    const button = view.getByRole("button", { name: "Action" })
    fireEvent.mouseEnter(button)
    expect(animation.controls.start).toHaveBeenCalledTimes(1)
    view.rerender(<button>Action</button>)
    fireEvent.mouseLeave(button)
    fireEvent.mouseEnter(button)
    expect(animation.controls.start).toHaveBeenCalledTimes(1)
  })

  it("keeps the upstream animation opt-out and reduced-motion guard", () => {
    const view = render(<button><Fixture isAnimated={false} />Action</button>)
    fireEvent.mouseEnter(view.getByRole("button", { name: "Action" }))
    expect(animation.controls.start).not.toHaveBeenCalled()
    animation.reduced = true
    view.rerender(<button><Fixture />Action</button>)
    fireEvent.mouseEnter(view.getByRole("button", { name: "Action" }))
    expect(animation.controls.start).not.toHaveBeenCalled()
  })

  it("resolves pointer-events-none ancestors without invoking getComputedStyle on mount", () => {
    const computedSpy = vi.spyOn(window, "getComputedStyle")
    try {
      const view = render(
        <div>
          <div data-testid="tw-field"><Fixture className="pointer-events-none" /></div>
          <div data-testid="parent-svg-field" className="[&_svg]:pointer-events-none"><Fixture /></div>
        </div>,
      )
      expect(computedSpy).not.toHaveBeenCalled()
      fireEvent.mouseEnter(view.getByTestId("tw-field"))
      expect(animation.controls.start).toHaveBeenCalledWith("animate")
      animation.controls.start.mockClear()
      fireEvent.mouseEnter(view.getByTestId("parent-svg-field"))
      expect(animation.controls.start).toHaveBeenCalledWith("animate")
    } finally {
      computedSpy.mockRestore()
    }
  })

  it("renders Pointer with a closed fill silhouette layer while keeping open outline paths unfilled", () => {
    const view = render(<Pointer fill="currentColor" />)
    const svg = view.container.querySelector("svg.lucide-pointer")!
    expect(svg).not.toBeNull()
    expect(svg).toHaveAttribute("fill", "currentColor")
    const fillLayer = svg.querySelector("path[data-fill-layer]")!
    expect(fillLayer).not.toBeNull()
    expect(fillLayer.getAttribute("d")).toMatch(/Z$/)
    expect(fillLayer).toHaveAttribute("stroke", "none")
    const outlinePaths = [...svg.querySelectorAll("path:not([data-fill-layer])")]
    expect(outlinePaths.length).toBeGreaterThan(0)
    for (const path of outlinePaths) {
      expect(path).toHaveAttribute("fill", "none")
    }
  })

  it("preserves exact transformBox and pixel transformOrigin on representative icons across motion families", () => {
    const cases = [
      { name: "Gauge", Icon: Gauge, expectedOrigins: ["12px 12px", "12px 14px"] },
      { name: "Bell", Icon: Bell, expectedOrigins: ["50% 50%"] },
      { name: "Archive", Icon: Archive, expectedOrigins: ["12px 12px", "2px 8px", "12px 21px"] },
      { name: "Moon", Icon: Moon, expectedOrigins: ["12px 12px"] },
      { name: "Plus", Icon: Plus, expectedOrigins: ["12px 12px"] },
      { name: "File", Icon: File, expectedOrigins: ["12px 12px"] },
      { name: "Mail", Icon: Mail, expectedOrigins: ["12px 12px", "12px 7px"] },
      { name: "User", Icon: User, expectedOrigins: ["12px 12px", "12px 21px"] },
      { name: "Bot", Icon: Bot, expectedOrigins: ["12px 12px", "12px 8px", "15px 14px", "9px 14px"] },
      { name: "Lock", Icon: Lock, expectedOrigins: ["12px 12px"] },
      { name: "Play", Icon: Play, expectedOrigins: ["12px 12px"] },
    ]
    for (const { name, Icon, expectedOrigins } of cases) {
      const view = render(<Icon />)
      const originsWithBox = [...view.container.querySelectorAll("svg *")]
        .filter((el): el is SVGElement => el instanceof SVGElement && Boolean(el.style.transformOrigin))
        .map((el) => ({
          origin: el.style.transformOrigin.replace(/ 0px$| 0$/, ""),
          box: el.style.transformBox,
        }))
      for (const expected of expectedOrigins) {
        expect(originsWithBox, `${name} should contain ${expected} in view-box`).toContainEqual({
          origin: expected,
          box: "view-box",
        })
      }
      view.unmount()
    }
  })

  it("preserves exact SVG paint order, coordinates, slash-off dash attributes, and resting optical offset", () => {
    const banView = render(<Ban />)
    const banShapes = [...banView.container.querySelectorAll("svg circle, svg path")]
    expect(banShapes.map((el) => el.tagName.toLowerCase())).toEqual(["circle", "path"])
    banView.unmount()

    const infoView = render(<InfoIcon />)
    const infoShapes = [...infoView.container.querySelectorAll("svg circle, svg path")]
    expect(infoShapes.map((el) => `${el.tagName.toLowerCase()}:${el.getAttribute("d") ?? el.getAttribute("r")}`)).toEqual([
      "circle:10",
      "path:M12 16v-4",
      "path:M12 8h.01",
    ])
    infoView.unmount()

    const wifiOffView = render(<WifiOff />)
    const wifiSlash = wifiOffView.container.querySelector('svg path[d="m2 2 20 20"]')!
    expect(wifiSlash).not.toBeNull()
    expect(wifiSlash.getAttribute("stroke-dasharray")).toBe("30 200")
    expect(wifiSlash.getAttribute("stroke-dashoffset")).toBe("0")
    wifiOffView.unmount()

    const imageOffView = render(<ImageOff />)
    const imageSlash = imageOffView.container.querySelector('svg line[x1="2"][x2="22"][y1="2"][y2="22"]')!
    expect(imageSlash).not.toBeNull()
    expect(imageSlash.getAttribute("stroke-dasharray")).toBe("29")
    expect(imageSlash.getAttribute("stroke-dashoffset")).toBe("0")
    imageOffView.unmount()

    const playView = render(<Play />)
    const playAnimated = [...playView.container.querySelectorAll("svg *")]
      .find((el): el is SVGElement => el instanceof SVGElement && el.style.transform.includes("translateX(0.5px)"))
    expect(playAnimated, "Play should preserve resting x: 0.5 optical offset").toBeDefined()
    playView.unmount()
  })

  it("renders all lucide.ts exports as real 24x24 SVGs with SVGSVGElement ref, className, and hover behavior", () => {
    const entries = Object.entries(LucideIcons)
    expect(entries.length).toBeGreaterThanOrEqual(117)
    for (const [exportName, Icon] of entries) {
      const ref = createRef<SVGSVGElement>()
      const view = render(<button><Icon ref={ref} className="size-4 custom-probe" />{exportName}</button>)
      const svg = view.container.querySelector("svg")!
      expect(svg, `${exportName} should render <svg>`).not.toBeNull()
      expect(ref.current, `${exportName} ref`).toBe(svg)
      expect(svg.getAttribute("viewBox"), `${exportName} viewBox`).toBe("0 0 24 24")
      expect(svg.classList.contains("lucide"), `${exportName} lucide class`).toBe(true)
      expect(svg.classList.contains("custom-probe"), `${exportName} className forwarding`).toBe(true)
      expect(svg.querySelectorAll("path,circle,rect,line,polyline,ellipse").length, `${exportName} shapes`).toBeGreaterThan(0)
      view.unmount()
    }

    for (const Icon of [ArrowDown, ChevronRight, BellOff, Moon, File, User]) {
      animation.controls.start.mockClear()
      const view = render(<button><Icon />Run</button>)
      const button = view.getByRole("button", { name: "Run" })
      fireEvent.mouseEnter(button)
      fireEvent.mouseLeave(button)
      expect(animation.controls.start.mock.calls.map((args) => args[0])).toEqual(["animate", "normal"])
      view.unmount()
    }
  })

  it("supports all five declarative preset factories with exact pixel view-box origins, refs, hover, and reduced motion", () => {
    const NudgeFixture = createNudgeAnimatedIcon(["preset-nudge"], {
      x: [0, 2, 0],
      paths: ["M5 12h14"],
      staticAfter: <path d="M2 2h4" />,
    })
    const SlashLineFixture = createSlashOffAnimatedIcon(
      ["preset-slash"],
      <><path d="M4 4h16" /><line x1="6" x2="18" y1="12" y2="12" /></>,
      undefined,
      { bodyOpacity: 0.4, dashOffset: 29, dashArray: "29", slashLine: [2, 22, 2, 22] },
    )
    const RotateFixture = createRotateAnimatedIcon(["preset-rotate"], {
      rotate: [0, 90],
      scale: [1, 1.2, 1],
      duration: 0.5,
      instantReset: true,
      origin: [16.5, 7.5],
      staticBefore: <circle cx="12" cy="12" r="10" />,
      paths: ["M12 6v6"],
    })
    const ScaleFixture = createScaleAnimatedIcon(["preset-scale"], {
      scaleY: [1, 0.4, 1],
      duration: 0.6,
      origin: [12, 17],
      staticBefore: <path d="M3 21h18" />,
      items: [
        { artwork: <path d="M8 17v-3" />, delay: 0 },
        { artwork: <path d="M16 17V9" />, origin: [16, 17], delay: 0.1 },
      ],
    })
    const LayeredFixture = createLayeredAnimatedIcon(["preset-layered"], [
      {
        motion: { rotate: [0, -5, 0], duration: 0.7 },
        origin: [12, 17],
        artwork: <rect width="20" height="14" x="2" y="3" rx="2" />,
        children: [
          { motion: { scale: [1, 1.25, 1], duration: 0.5, delay: 0.1 }, origin: [19, 6], artwork: <circle cx="19" cy="6" r="3" /> },
        ],
      },
      { static: <path d="M12 17v4" /> },
    ])

    const presets = [
      { name: "nudge", Icon: NudgeFixture, expectedOrigins: ["12px 12px"] },
      { name: "slash-off", Icon: SlashLineFixture, expectedOrigins: ["12px 12px"] },
      { name: "rotate", Icon: RotateFixture, expectedOrigins: ["12px 12px", "16.5px 7.5px"] },
      { name: "scale", Icon: ScaleFixture, expectedOrigins: ["12px 12px", "12px 17px", "16px 17px"] },
      { name: "layered", Icon: LayeredFixture, expectedOrigins: ["12px 12px", "12px 17px", "19px 6px"] },
    ]

    for (const { name, Icon, expectedOrigins } of presets) {
      animation.controls.start.mockClear()
      animation.reduced = false
      const ref = createRef<SVGSVGElement>()
      const view = render(<button><Icon ref={ref} className="preset-probe" />{name}</button>)
      const button = view.getByRole("button", { name })
      const svg = button.querySelector("svg")!
      expect(ref.current, `${name} ref`).toBe(svg)
      expect(svg.getAttribute("viewBox"), `${name} viewBox`).toBe("0 0 24 24")
      expect(svg.classList.contains("preset-probe"), `${name} className`).toBe(true)

      const originsWithBox = [...svg.querySelectorAll("*")]
        .filter((el): el is SVGElement => el instanceof SVGElement && Boolean(el.style.transformOrigin))
        .map((el) => ({ origin: el.style.transformOrigin.replace(/ 0px$| 0$/, ""), box: el.style.transformBox }))
      for (const expected of expectedOrigins) {
        expect(originsWithBox, `${name} origin ${expected}`).toContainEqual({ origin: expected, box: "view-box" })
      }

      fireEvent.mouseEnter(button)
      fireEvent.mouseLeave(button)
      expect(animation.controls.start.mock.calls.map((args) => args[0]), `${name} hover`).toEqual(["animate", "normal"])

      animation.controls.start.mockClear()
      view.rerender(<button><Icon isAnimated={false} />{name}</button>)
      fireEvent.mouseEnter(button)
      expect(animation.controls.start, `${name} isAnimated=false`).not.toHaveBeenCalled()

      animation.reduced = true
      view.rerender(<button><Icon />{name}</button>)
      fireEvent.mouseEnter(button)
      expect(animation.controls.start, `${name} reduced-motion`).not.toHaveBeenCalled()
      view.unmount()
    }

    const rotateView = render(<RotateFixture />)
    expect([...rotateView.container.querySelectorAll("svg circle, svg path")].map((el) => el.tagName.toLowerCase())).toEqual(["circle", "path"])
    rotateView.unmount()

    const slashView = render(<SlashLineFixture />)
    const slashLine = slashView.container.querySelector('svg line[x1="2"][x2="22"][y1="2"][y2="22"]')!
    expect(slashLine).not.toBeNull()
    expect(slashLine.getAttribute("stroke-dasharray")).toBe("29")
    expect(slashLine.getAttribute("stroke-dashoffset")).toBe("0")
    slashView.unmount()

    const layeredView = render(<LayeredFixture />)
    const nestedGroups = layeredView.container.querySelectorAll("svg g g g")
    expect(nestedGroups.length).toBeGreaterThanOrEqual(1)
    layeredView.unmount()
  })
})

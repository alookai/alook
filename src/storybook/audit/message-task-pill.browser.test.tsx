import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { cdp } from "vitest/browser"

import { Message } from "@/components/community/messages/message"
import { MessageTaskPill } from "@/components/community/tasks/message-task-pill"
import type { BotTask, BotTaskBlocker, BotTaskParticipant } from "@/lib/community/models/bot-task"
import type { RenderMsg } from "@/lib/community/models/message"

const LONG_NOTE_180 =
  "Waiting for final owner review on the message-list blocked badge flex geometry across narrow mobile 390px, split-pane desktop 420px, and full-width 640px columns before running CI checks"

const SINGLE_BOT: readonly BotTaskParticipant[] = [
  {
    botId: "b-claudette",
    botName: "Claudette",
    status: "blocked",
    latestNote: LONG_NOTE_180,
    createdAt: "2026-12-24T01:00:00.000Z",
    updatedAt: "2026-12-24T01:05:00.000Z",
  },
]

const MULTI_BOT: readonly BotTaskParticipant[] = [
  {
    botId: "b-evan",
    botName: "Evan You",
    status: "blocked",
    latestNote: LONG_NOTE_180,
    createdAt: "2026-12-24T01:00:00.000Z",
    updatedAt: "2026-12-24T01:05:00.000Z",
  },
  {
    botId: "b-alli",
    botName: "Alli",
    status: "running",
    latestNote: LONG_NOTE_180,
    createdAt: "2026-12-24T01:01:00.000Z",
    updatedAt: "2026-12-24T01:04:00.000Z",
  },
  {
    botId: "b-maia",
    botName: "Maia",
    status: "done",
    latestNote: "Verified API contract",
    createdAt: "2026-12-24T01:02:00.000Z",
    updatedAt: "2026-12-24T01:03:00.000Z",
  },
]

const BLOCKER_GUS: readonly BotTaskBlocker[] = [{ id: "u-gus", name: "gus" }]
const BLOCKER_LONG: readonly BotTaskBlocker[] = [
  { id: "u-alex", name: "Alexandria Montgomery-Smythe" },
  { id: "u-jordan", name: "Jordan" },
  { id: "u-maya", name: "Maya" },
]

function makeTask(
  id: string,
  participants: readonly BotTaskParticipant[],
  blockedBy?: readonly BotTaskBlocker[],
): BotTask {
  return {
    id,
    messageId: id,
    channelId: "ch-uiux",
    channelName: "design-review",
    messageSeq: 42,
    title: "Fix blocked badge layout",
    status: "blocked",
    latestNote: LONG_NOTE_180,
    blockedBy,
    createdAt: "2026-12-24T01:00:00.000Z",
    updatedAt: "2026-12-24T01:05:00.000Z",
    participants,
  }
}

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null

async function mountPillAtWidth(
  task: BotTask,
  widthPx: number,
  viewerUserId?: string,
): Promise<HTMLDivElement> {
  document.body.className = "alook-tn"
  document.body.style.margin = "0"
  const host = document.createElement("div")
  host.style.width = `${widthPx}px`
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => {
    root.render(<MessageTaskPill task={task} viewerUserId={viewerUserId} />)
  })
  activeHost = host
  activeRoot = root
  await document.fonts.ready
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  return host
}

function measurePill(host: HTMLElement) {
  const pill = host.querySelector<HTMLElement>('[data-slot="message-task-pill"]')
  const blocked = host.querySelector<HTMLElement>('[data-slot="message-task-blocked-pill"]')
  const label = blocked?.querySelector<HTMLElement>("span.truncate") ?? null
  const arrow = pill?.querySelector<SVGElement>("svg:last-of-type") ?? null
  expect(pill, "message-task-pill should render").not.toBeNull()
  expect(blocked, "message-task-blocked-pill should render").not.toBeNull()
  expect(label, "blocked pill label should render").not.toBeNull()
  expect(arrow, "ArrowUpRight icon should render").not.toBeNull()
  return {
    pill: pill!,
    blocked: blocked!,
    label: label!,
    arrow: arrow!,
    pillRect: pill!.getBoundingClientRect(),
    blockedRect: blocked!.getBoundingClientRect(),
    labelRect: label!.getBoundingClientRect(),
    arrowRect: arrow!.getBoundingClientRect(),
  }
}

afterEach(() => {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeHost?.remove()
  activeHost = null
  document.body.className = ""
  document.body.removeAttribute("data-tn-mode")
})

describe("MessageTaskPill blocked badge layout (real Chromium)", () => {
  it.each([308, 338, 558])(
    "never squeezes Blocked or Blocked · gus into a dot under a 180-char note (width=%ipx)",
    async (widthPx) => {
      const noBlockerHost = await mountPillAtWidth(makeTask("t-none", SINGLE_BOT), widthPx)
      const noBlocker = measurePill(noBlockerHost)
      expect(noBlocker.labelRect.width).toBeGreaterThanOrEqual(35)
      expect(noBlocker.label.scrollWidth).toBeLessThanOrEqual(noBlocker.label.clientWidth + 1)
      expect(getComputedStyle(noBlocker.blocked).flexShrink).toBe("0")
      expect(noBlocker.pill.scrollWidth).toBeLessThanOrEqual(noBlocker.pill.clientWidth + 1)
      expect(noBlocker.arrowRect.right).toBeLessThanOrEqual(noBlocker.pillRect.right + 1)

      flushSync(() => {
        activeRoot?.unmount()
      })
      activeRoot = null
      activeHost?.remove()
      activeHost = null

      const gusHost = await mountPillAtWidth(makeTask("t-gus", SINGLE_BOT, BLOCKER_GUS), widthPx)
      const gus = measurePill(gusHost)
      expect(gus.label.textContent).toBe("Blocked · gus")
      expect(gus.labelRect.width).toBeGreaterThanOrEqual(55)
      expect(gus.label.scrollWidth).toBeLessThanOrEqual(gus.label.clientWidth + 1)
      expect(gus.pill.scrollWidth).toBeLessThanOrEqual(gus.pill.clientWidth + 1)
      expect(gus.arrowRect.right).toBeLessThanOrEqual(gus.pillRect.right + 1)
    },
  )

  it.each([308, 338, 558])(
    "caps long blocker labels with intact tooltip and zero ArrowUpRight clipping even for 3-bot tasks (width=%ipx)",
    async (widthPx) => {
      const host = await mountPillAtWidth(makeTask("t-long-multi", MULTI_BOT, BLOCKER_LONG), widthPx)
      const m = measurePill(host)
      const expectedCapPx = Math.min(176, Math.max(80, widthPx * 0.42))

      expect(m.blocked.getAttribute("title")).toBe(
        "Waiting on Alexandria Montgomery-Smythe, Jordan, Maya",
      )
      expect(m.blockedRect.width).toBeLessThanOrEqual(expectedCapPx + 1)
      expect(m.labelRect.width).toBeGreaterThanOrEqual(40)
      expect(m.label.scrollWidth).toBeGreaterThan(m.label.clientWidth)
      expect(m.pill.scrollWidth).toBeLessThanOrEqual(m.pill.clientWidth + 1)
      expect(m.arrowRect.right).toBeLessThanOrEqual(m.pillRect.right + 1)
    },
  )

  it("fits Needs you and Needs you +1 cleanly at 308px without clipping or showing viewer name", async () => {
    const selfHost = await mountPillAtWidth(makeTask("t-self", SINGLE_BOT, BLOCKER_GUS), 308, "u-gus")
    const selfM = measurePill(selfHost)
    expect(selfM.label.textContent).toBe("Needs you")
    expect(selfM.blocked.getAttribute("title")).toBe("Waiting on you")
    expect(selfM.label.scrollWidth).toBeLessThanOrEqual(selfM.label.clientWidth + 1)
    expect(selfM.pill.scrollWidth).toBeLessThanOrEqual(selfM.pill.clientWidth + 1)
    expect(selfM.arrowRect.right).toBeLessThanOrEqual(selfM.pillRect.right + 1)

    flushSync(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
    activeHost?.remove()
    activeHost = null

    const coBlockers: readonly BotTaskBlocker[] = [
      { id: "u-gus", name: "gus" },
      { id: "u-jordan", name: "Jordan" },
    ]
    const coHost = await mountPillAtWidth(makeTask("t-co", SINGLE_BOT, coBlockers), 308, "u-gus")
    const coM = measurePill(coHost)
    expect(coM.label.textContent).toBe("Needs you +1")
    expect(coM.blocked.getAttribute("title")).toBe("Also waiting on Jordan")
    expect(coM.label.scrollWidth).toBeLessThanOrEqual(coM.label.clientWidth + 1)
    expect(coM.pill.scrollWidth).toBeLessThanOrEqual(coM.pill.clientWidth + 1)
    expect(coM.arrowRect.right).toBeLessThanOrEqual(coM.pillRect.right + 1)
  })
})

function splitCssShadowLayers(boxShadow: string): string[] {
  const layers: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < boxShadow.length; i += 1) {
    const ch = boxShadow[i]
    if (ch === "(") depth += 1
    else if (ch === ")") depth = Math.max(0, depth - 1)
    else if (ch === "," && depth === 0) {
      layers.push(boxShadow.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = boxShadow.slice(start).trim()
  if (tail) layers.push(tail)
  return layers
}

async function mountReactionMessage(mode: "light" | "dark"): Promise<HTMLDivElement> {
  document.body.className = "alook-tn"
  document.body.setAttribute("data-tn-mode", mode)
  document.body.style.margin = "0"
  const host = document.createElement("div")
  host.style.width = "480px"
  host.style.padding = "16px"
  document.body.appendChild(host)
  const msg: RenderMsg = {
    id: `msg-react-${mode}`,
    seq: 1,
    type: "chat",
    grouped: false,
    authorId: "u-alice",
    authorName: "Alice",
    content: "Check the inline Add reaction spacing above the bot task pill.",
    createdAt: "2026-12-30T14:24:00.000Z",
    reactions: [{ emoji: "👍", count: 1, me: true, userIds: ["u-alice"] }],
  }
  const task: BotTask = {
    ...makeTask(`task-react-${mode}`, [
      {
        botId: "b-alli",
        botName: "Alli",
        status: "running",
        latestNote: "Comparing inset 3D keycap depth",
        createdAt: "2026-12-30T14:24:00.000Z",
        updatedAt: "2026-12-30T14:24:05.000Z",
      },
    ]),
    status: "running",
  }
  const root = createRoot(host)
  flushSync(() => {
    root.render(
      <Message
        m={msg}
        botTask={task}
        onReact={() => {}}
        onToggleReaction={() => {}}
      />,
    )
  })
  activeHost = host
  activeRoot = root
  await document.fonts.ready
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  return host
}

describe("Inline Add reaction inset 3D keycap above MessageTaskPill (real Chromium)", () => {
  it.each(["light", "dark"] as const)(
    "keeps 0px outer lip, 0 outer neon spill, inset bevel, specular ::before, and 2px clearance above MessageTaskPill (%s)",
    async (mode) => {
      await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 })
      const host = await mountReactionMessage(mode)
      const getInlineBtn = () =>
        host.querySelector<HTMLButtonElement>('[data-message-reaction-strip] button[aria-label="Add reaction"]')
      const btn = getInlineBtn()
      const pill = host.querySelector<HTMLButtonElement>('[data-slot="message-task-pill"]')
      expect(btn, "inline Add reaction button should render").not.toBeNull()
      expect(pill, "MessageTaskPill should render below reactions").not.toBeNull()

      const restRect = btn!.getBoundingClientRect()
      const pillRect = pill!.getBoundingClientRect()
      expect(restRect.height).toBeCloseTo(24, 0)
      expect(restRect.width).toBeCloseTo(28, 0)
      expect(pillRect.top - restRect.bottom).toBeGreaterThanOrEqual(1.5)
      expect(pillRect.top - restRect.bottom).toBeLessThanOrEqual(2.5)

      const restStyle = getComputedStyle(btn!)
      expect(restStyle.borderRadius).toBe("999px")
      expect(restStyle.borderTopWidth).toBe("0px")
      expect(restStyle.boxShadow).not.toBe("none")
      const restLayers = splitCssShadowLayers(restStyle.boxShadow)
      expect(restLayers.length).toBeGreaterThanOrEqual(2)
      for (const layer of restLayers) {
        expect(layer, `${mode} rest shadow layer must be strictly inset`).toContain("inset")
      }
      if (mode === "dark") {
        expect(restStyle.textShadow).toBe("none")
      }

      expect(btn!.hasAttribute("data-message-reaction-add")).toBe(true)
      expect(btn!.getAttribute("data-variant")).toBe("secondary")
      expect(btn!.getAttribute("data-size")).toBe("icon-xs")

      const beforeStyle = getComputedStyle(btn!, "::before")
      expect(beforeStyle.content).not.toBe("none")
      expect(beforeStyle.backgroundImage).toContain("linear-gradient")

      // Keyboard :focus-visible outline stays strictly inside the 24x28px button box
      await cdp().send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab" })
      await cdp().send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab" })
      btn!.focus()
      if (btn!.matches(":focus-visible")) {
        expect(getComputedStyle(btn!).outlineOffset).toBe("-2px")
      }
      btn!.blur()

      // aria-expanded preserves inset-only shadow and strict 24px height
      btn!.setAttribute("aria-expanded", "true")
      const expandedStyle = getComputedStyle(btn!)
      for (const layer of splitCssShadowLayers(expandedStyle.boxShadow)) {
        expect(layer, `${mode} aria-expanded shadow layer must stay inset`).toContain("inset")
      }
      expect(btn!.getBoundingClientRect().height).toBeCloseTo(24, 0)
      btn!.removeAttribute("aria-expanded")

      // Real hover (which mounts PopoverTrigger and changes data-slot) + :active press
      // must stay inset-only and never cross the 2px gap onto MessageTaskPill
      const cx = restRect.left + restRect.width / 2
      const cy = restRect.top + restRect.height / 2
      await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy })
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const hoveredBtn = getInlineBtn()
      expect(hoveredBtn, "inline Add reaction button stays mounted on hover").not.toBeNull()
      for (const layer of splitCssShadowLayers(getComputedStyle(hoveredBtn!).boxShadow)) {
        expect(layer, `${mode} hovered shadow layer must stay inset`).toContain("inset")
      }
      await cdp().send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: cx,
        y: cy,
        button: "left",
        clickCount: 1,
      })
      try {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const activeBtn = getInlineBtn()
        expect(activeBtn, "inline Add reaction button stays mounted on press").not.toBeNull()
        expect(activeBtn!.matches(":active")).toBe(true)
        const activeStyle = getComputedStyle(activeBtn!)
        expect(activeStyle.boxShadow).not.toBe("none")
        for (const layer of splitCssShadowLayers(activeStyle.boxShadow)) {
          expect(layer, `${mode} :active shadow layer must stay inset`).toContain("inset")
        }
        const activeRect = activeBtn!.getBoundingClientRect()
        expect(pillRect.top - activeRect.bottom).toBeGreaterThan(0.5)
      } finally {
        await cdp().send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: cx,
          y: cy,
          button: "left",
          clickCount: 1,
        })
        await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 })
      }
    },
  )
})

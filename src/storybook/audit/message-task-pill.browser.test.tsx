import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"

import { MessageTaskPill } from "@/components/community/tasks/message-task-pill"
import type { BotTask, BotTaskBlocker, BotTaskParticipant } from "@/lib/community/models/bot-task"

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

async function mountPillAtWidth(task: BotTask, widthPx: number): Promise<HTMLDivElement> {
  document.body.className = "alook-tn"
  document.body.style.margin = "0"
  const host = document.createElement("div")
  host.style.width = `${widthPx}px`
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => {
    root.render(<MessageTaskPill task={task} />)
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
})

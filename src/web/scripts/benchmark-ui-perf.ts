#!/usr/bin/env tsx
/**
 * Alook UI Performance Benchmark Suite (v1 — Production Build)
 *
 * Industry-standard UI interaction benchmark following Google Core Web Vitals (INP),
 * RAIL frame budgets (16.67ms @ 60Hz), Chrome DevTools CDP internals (TaskDuration,
 * RecalcStyle, Layout, LongAnimationFrame), and structural ratchet budgets.
 *
 * Usage:
 *   pnpm --filter @alook/web perf:ui --url http://127.0.0.1:3150 --label main --out /tmp/main.json --check-budgets
 *   pnpm --filter @alook/web perf:ui --url http://127.0.0.1:3150 --label main-4x --cpu-throttle 4 --runs 3 --out /tmp/main-4x.json
 *   pnpm --filter @alook/web perf:ui --compare /tmp/main.json /tmp/pr.json --max-regression-pct 15
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { chromium, webkit, type CDPSession, type Page } from "@playwright/test"
import {
  compareReports,
  evaluateStructuralBudgets,
  formatSummaryMarkdown,
  summarize,
  type CssomHealthSnapshot,
  type EngineReport,
  type SeriesSummary,
  type UiPerfBudgetsFile,
  type UiPerfReport,
} from "./benchmark-ui-perf-report"

const BENCH_PASSWORD = "BenchPassword123!"
const OWNER_EMAIL = "ui-perf-owner@local.test"
const PEER1_EMAIL = "ui-perf-peer1@local.test"
const PEER2_EMAIL = "ui-perf-peer2@local.test"
const DEFAULT_BUDGETS_PATH = path.resolve(import.meta.dirname, "ui-perf-budgets.json")

const RICH_BODIES: ReadonlyArray<(i: number) => string> = [
  (i) =>
    `Update #${i}: Verified **layout shift** and \`useSafeAreaBoundary\` clamping on macOS WKWebView.\n\n- Checked \`scrollWidth\` vs \`clientWidth\`\n- Confirmed \`ReactQuery\` cache hit with zero refetch`,
  (i) =>
    `Message #${i} quick note: \`globals.css\` had \`:has(:focus-visible)\` on message rows, which forces ancestor invalidation during click & hover sweeps.`,
  (i) =>
    `Review #${i}:\n\`\`\`ts\nexport function clampSidebar(px: number, vw: number) {\n  return Math.max(200, Math.min(420, Math.round(px)))\n}\n\`\`\`\nLooks clean on 1400px and 1000px viewports.`,
  (i) =>
    `Thread checkpoint #${i} — comparing production \`next start\` numbers across Chromium CDP and WebKit parity. Multi-author grouping keeps avatars and headers realistic.`,
  (i) =>
    `Short ping #${i}: confirmed zero console errors and 0px sidebar bounce on resize.`,
]

interface CliArgs {
  url: string
  label: string
  engines: string[]
  runs: number
  cpuThrottle: number
  channelMsgs: number
  dmMsgs: number
  threadMsgs: number
  out: string | null
  summaryOut: string | null
  checkBudgets: boolean
  checkReport: string | null
  budgetsPath: string
  compare: [string, string] | null
  maxRegressionPct: number | null
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    url: "http://127.0.0.1:3150",
    label: "run",
    engines: ["chromium"],
    runs: 5,
    cpuThrottle: 1,
    channelMsgs: 60,
    dmMsgs: 50,
    threadMsgs: 15,
    out: null,
    summaryOut: null,
    checkBudgets: false,
    checkReport: null,
    budgetsPath: DEFAULT_BUDGETS_PATH,
    compare: null,
    maxRegressionPct: null,
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--url") args.url = argv[++i]
    else if (a === "--label") args.label = argv[++i]
    else if (a === "--engines") args.engines = argv[++i].split(",").map((s) => s.trim()).filter(Boolean)
    else if (a === "--runs") args.runs = Math.max(1, Number(argv[++i]))
    else if (a === "--cpu-throttle") args.cpuThrottle = Math.max(1, Number(argv[++i]))
    else if (a === "--channel-msgs") args.channelMsgs = Math.max(20, Number(argv[++i]))
    else if (a === "--dm-msgs") args.dmMsgs = Math.max(15, Number(argv[++i]))
    else if (a === "--out") args.out = argv[++i]
    else if (a === "--summary-out") args.summaryOut = argv[++i]
    else if (a === "--check-budgets") {
      args.checkBudgets = true
      if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        args.budgetsPath = argv[++i]
      }
    } else if (a === "--budgets") args.budgetsPath = argv[++i]
    else if (a === "--check-report") args.checkReport = argv[++i]
    else if (a === "--compare") args.compare = [argv[++i], argv[++i]]
    else if (a === "--max-regression-pct") args.maxRegressionPct = Number(argv[++i])
  }
  return args
}

function assertLocalBenchmarkUrl(rawUrl: string): void {
  const host = new URL(rawUrl).hostname
  if (!["127.0.0.1", "localhost"].includes(host)) {
    throw new Error(`Refusing to run benchmark against non-local host: ${host}`)
  }
}

interface HttpError extends Error {
  status?: number
}

class HttpClient {
  private readonly baseUrl: string
  private readonly cookies = new Map<string, string>()

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "")
  }

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
  }

  private ingestCookies(res: Response): void {
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie") as string]
          : []
    for (const raw of setCookies) {
      const pair = raw.split(";")[0]
      const eq = pair.indexOf("=")
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }

  async req<T = Record<string, unknown>>(
    method: string,
    pathname: string,
    body?: unknown,
    options?: { pace?: boolean },
  ): Promise<T> {
    for (let attempt = 0; attempt < 8; attempt++) {
      if (options?.pace) await new Promise((r) => setTimeout(r, 30))
      const headers: Record<string, string> = {
        "content-type": "application/json",
        origin: this.baseUrl,
        "x-alook-community-contract": "11",
      }
      const ck = this.cookieHeader()
      if (ck) headers.cookie = ck
      const res = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      this.ingestCookies(res)
      if (res.status === 429 && attempt < 7) {
        const ra = Number(res.headers.get("retry-after") ?? 0)
        const waitMs = Math.max(1500, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2500)
        await new Promise((r) => setTimeout(r, waitMs))
        continue
      }
      const text = await res.text()
      let data: unknown = null
      try {
        data = text ? JSON.parse(text) : null
      } catch {
        data = text
      }
      if (!res.ok) {
        const err: HttpError = new Error(
          `${method} ${pathname} -> ${res.status}: ${typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data)}`,
        )
        err.status = res.status
        throw err
      }
      return data as T
    }
    throw new Error(`${method} ${pathname} failed after retries`)
  }

  async auth(email: string, name: string): Promise<{ user: { id: string } }> {
    const signIn = async () => {
      const res = await fetch(`${this.baseUrl}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: this.baseUrl },
        body: JSON.stringify({ email, password: BENCH_PASSWORD }),
      })
      this.ingestCookies(res)
      return res
    }
    let res = await signIn()
    if (!res.ok) {
      res = await fetch(`${this.baseUrl}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: this.baseUrl },
        body: JSON.stringify({ email, password: BENCH_PASSWORD, name }),
      })
      this.ingestCookies(res)
      if (!res.ok) {
        throw new Error(`Auth failed for ${email}: ${res.status} ${await res.text()}`)
      }
    }
    return (await res.json()) as { user: { id: string } }
  }
}

interface BenchDataset {
  ownerEmail: string
  serverA: { id: string; ch1: string; ch2: string; threadAnchorMsgId: string | null; threadId: string | null }
  serverB: { id: string; ch1: string }
  dm1: string
  dm2: string
}

async function seedDataset(
  baseUrl: string,
  { channelMsgs, dmMsgs, threadMsgs }: { channelMsgs: number; dmMsgs: number; threadMsgs: number },
): Promise<BenchDataset> {
  const owner = new HttpClient(baseUrl)
  const peer1 = new HttpClient(baseUrl)
  const peer2 = new HttpClient(baseUrl)
  const [oAuth, p1Auth, p2Auth] = await Promise.all([
    owner.auth(OWNER_EMAIL, "Bench Owner"),
    peer1.auth(PEER1_EMAIL, "Bench Alice"),
    peer2.auth(PEER2_EMAIL, "Bench Bob"),
  ])
  const ownerId = oAuth.user.id
  const peer1Id = p1Auth.user.id
  const peer2Id = p2Auth.user.id

  const ensureFriend = async (peerClient: HttpClient, peerId: string) => {
    for (const [client, target] of [
      [owner, peerId],
      [peerClient, ownerId],
    ] as const) {
      try {
        await client.req("POST", "/api/community/friends/request", { userId: target })
      } catch (err) {
        if ((err as HttpError).status !== 409) throw err
      }
    }
  }
  await ensureFriend(peer1, peer1Id)
  await ensureFriend(peer2, peer2Id)

  const existingServers = (await owner.req<{ servers?: Array<{ id: string; name: string }> }>("GET", "/api/community/servers")).servers ?? []
  const ensureServer = async (name: string) => {
    let srv = existingServers.find((s) => s.name === name)
    if (!srv) {
      const created = await owner.req<{ server: { id: string; name: string } }>("POST", "/api/community/servers", {
        name,
        description: `${name} UI perf benchmark`,
      })
      srv = created.server
    }
    const detail = await owner.req<{ channels?: Array<{ id: string; name: string }> }>(
      "GET",
      `/api/community/servers/${srv.id}/channels`,
    )
    const channels = [...(detail.channels ?? [])]
    const neededNames = ["general", "alpha-dense", "beta-dense", "design-review", "release-ops", "qa-logs", "frontend", "infra"]
    for (const chName of neededNames) {
      if (!channels.some((c) => c.name === chName)) {
        const created = await owner.req<{ channel: { id: string; name: string } }>("POST", "/api/community/channels", {
          serverId: srv.id,
          name: chName,
          type: "text",
        })
        channels.push(created.channel)
      }
    }
    const membersRes = await owner.req<{ members?: Array<{ userId?: string; id?: string; user?: { id: string } }> }>(
      "GET",
      `/api/community/servers/${srv.id}/members`,
    )
    const members = membersRes.members ?? []
    const missingPeers = [
      { id: peer1Id, client: peer1 },
      { id: peer2Id, client: peer2 },
    ].filter((p) => !members.some((m) => (m.userId ?? m.user?.id ?? m.id) === p.id))
    if (missingPeers.length) {
      const inv = await owner.req<{ invite?: { token?: string; code?: string }; token?: string; code?: string }>(
        "POST",
        `/api/community/servers/${srv.id}/invites`,
        { maxUses: 10 },
      )
      const code = inv.invite?.token ?? inv.token ?? inv.invite?.code ?? inv.code
      if (!code) throw new Error(`Missing invite token for server ${srv.id}`)
      for (const p of missingPeers) {
        await p.client.req("POST", `/api/community/invites/${code}/join`, {})
      }
    }
    return { id: srv.id, name: srv.name, channels }
  }

  const serverA = await ensureServer("Perf Alpha")
  const serverB = await ensureServer("Perf Beta")

  const dm1 = (await owner.req<{ conversation: { id: string } }>("POST", "/api/community/channels", { type: "dm", userId: peer1Id })).conversation
  const dm2 = (await owner.req<{ conversation: { id: string } }>("POST", "/api/community/channels", { type: "dm", userId: peer2Id })).conversation

  interface SeedMsg {
    id: string
    seq?: number
    threadId?: string | null
  }
  const seedMessages = async (channelId: string, targetCount: number, senders: HttpClient[]): Promise<SeedMsg[]> => {
    const existing = await owner.req<{ messages?: SeedMsg[]; hasMore?: boolean }>(
      "GET",
      `/api/community/channels/${channelId}/messages?limit=100`,
    )
    const msgs = existing.messages ?? []
    const count = msgs.length
    if (count >= targetCount || (existing.hasMore && count >= 50)) return msgs
    const todo = targetCount - count
    for (let i = 0; i < todo; i++) {
      const idx = count + i + 1
      const sender = senders[idx % senders.length]
      const body = RICH_BODIES[idx % RICH_BODIES.length](idx)
      await sender.req(
        "POST",
        `/api/community/channels/${channelId}/messages`,
        { content: body, nonce: `bench-${channelId}-${idx}` },
        { pace: true },
      )
    }
    return (
      (await owner.req<{ messages?: SeedMsg[] }>("GET", `/api/community/channels/${channelId}/messages?limit=100`)).messages ?? []
    )
  }

  const chA1 = serverA.channels.find((c) => c.name === "alpha-dense")
  const chA2 = serverA.channels.find((c) => c.name === "beta-dense")
  const chB1 = serverB.channels.find((c) => c.name === "alpha-dense")
  if (!chA1 || !chA2 || !chB1) throw new Error("Benchmark channels not created")

  console.error("[bench] Seeding deterministic multi-author dataset (idempotent)...")
  const chA1Msgs = await seedMessages(chA1.id, channelMsgs, [owner, peer1, peer2])
  await seedMessages(chA2.id, channelMsgs, [peer1, owner, peer2])
  await seedMessages(chB1.id, channelMsgs, [peer2, owner, peer1])
  await seedMessages(dm1.id, dmMsgs, [owner, peer1])
  await seedMessages(dm2.id, dmMsgs, [peer2, owner])

  const sortedA1 = [...chA1Msgs].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  const anchorMsg = sortedA1[Math.max(0, sortedA1.length - 3)]
  let threadId = anchorMsg?.threadId ?? null
  if (!threadId && anchorMsg?.id) {
    try {
      const th = await owner.req<{ id?: string; channel?: { id: string } }>("POST", "/api/community/channels", {
        type: "thread",
        messageId: anchorMsg.id,
        name: "perf-side-thread",
      })
      threadId = th.id ?? th.channel?.id ?? null
    } catch {
      const threadsRes = await owner
        .req<{ threads?: Array<{ id: string; parentMessageId: string }> }>("GET", `/api/community/channels/${chA1.id}/threads`)
        .catch(() => null)
      const found = (threadsRes?.threads ?? []).find((t) => t.parentMessageId === anchorMsg.id)
      threadId = found?.id ?? null
    }
  }
  if (threadId) {
    await seedMessages(threadId, threadMsgs, [peer1, owner, peer2])
  }

  console.error("[bench] Dataset ready.")
  return {
    ownerEmail: OWNER_EMAIL,
    serverA: { id: serverA.id, ch1: chA1.id, ch2: chA2.id, threadAnchorMsgId: anchorMsg?.id ?? null, threadId },
    serverB: { id: serverB.id, ch1: chB1.id },
    dm1: dm1.id,
    dm2: dm2.id,
  }
}

type CdpMetricMap = Record<string, number>

async function getCdpMetrics(cdp: CDPSession | null): Promise<CdpMetricMap | null> {
  if (!cdp) return null
  const { metrics } = await cdp.send("Performance.getMetrics")
  const map: CdpMetricMap = {}
  for (const m of metrics) map[m.name] = m.value
  return map
}

function diffCdp(before: CdpMetricMap | null, after: CdpMetricMap | null): Record<string, number> {
  if (!before || !after) return {}
  const ms = (k: string) => Number((((after[k] ?? 0) - (before[k] ?? 0)) * 1000).toFixed(2))
  const cnt = (k: string) => Math.round((after[k] ?? 0) - (before[k] ?? 0))
  return {
    taskMs: ms("TaskDuration"),
    scriptMs: ms("ScriptDuration"),
    recalcStyleMs: ms("RecalcStyleDuration"),
    recalcStyleCount: cnt("RecalcStyleCount"),
    layoutMs: ms("LayoutDuration"),
    layoutCount: cnt("LayoutCount"),
    domNodes: Math.round(after.Nodes ?? 0),
  }
}

interface BenchWindow extends Window {
  __UI_BENCH_OBS_INSTALLED__?: boolean
  __UI_BENCH_LOAFS__?: Array<{ duration: number; blockingDuration: number }>
  __UI_BENCH_ARM_RESIZE__?: () => void
  __UI_BENCH_RESIZE_PROMISE__?: Promise<{
    wallMs: number
    sidebarBouncePx: number
    userBarDesyncPx: number
    shellTop: number | null
  }>
}

async function installPerfObservers(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as BenchWindow
    if (win.__UI_BENCH_OBS_INSTALLED__) return
    win.__UI_BENCH_OBS_INSTALLED__ = true
    win.__UI_BENCH_LOAFS__ = []
    try {
      if (
        typeof PerformanceObserver !== "undefined"
        && PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")
      ) {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const loaf = entry as PerformanceEntry & { blockingDuration?: number }
            win.__UI_BENCH_LOAFS__?.push({
              duration: Number(loaf.duration.toFixed(2)),
              blockingDuration: Number((loaf.blockingDuration ?? 0).toFixed(2)),
            })
          }
        })
        obs.observe({ type: "long-animation-frame", buffered: false })
      }
    } catch {
      // Unsupported browser engine (e.g. WebKit)
    }
  })
}

async function drainLoafs(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    const win = window as BenchWindow
    const items = win.__UI_BENCH_LOAFS__ ?? []
    win.__UI_BENCH_LOAFS__ = []
    if (!items.length) return { loafCount: 0, loafMaxMs: 0, loafBlockingMs: 0 }
    return {
      loafCount: items.length,
      loafMaxMs: Number(Math.max(...items.map((x) => x.duration)).toFixed(2)),
      loafBlockingMs: Number(items.reduce((a, b) => a + b.blockingDuration, 0).toFixed(2)),
    }
  })
}

async function waitForChannelPainted(page: Page, channelId: string): Promise<void> {
  await page.waitForFunction(
    (cid) => {
      const surface = document.querySelector(`[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`)
      if (!surface || surface.getAttribute("aria-busy") === "true") return false
      const scroller = surface.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return false
      if (scroller.querySelector('[data-slot="skeleton"]')) return false
      return scroller.querySelectorAll("[data-msg-id]").length >= 5
    },
    channelId,
    { timeout: 30_000 },
  )
}

async function measureClickAction(
  page: Page,
  cdp: CDPSession | null,
  selector: string,
  waitTargetChannelId: string | null,
  options?: { waitSelector?: string | null; waitGoneSelector?: string | null },
): Promise<Record<string, number>> {
  await drainLoafs(page)
  const before = await getCdpMetrics(cdp)
  const timing = await page.evaluate(
    ({ selector: sel, waitTargetChannelId: targetId, waitSelector, waitGoneSelector }) =>
      new Promise<{ syncClickMs: number; toPaintMs: number; domNodes: number }>((resolve, reject) => {
        const el = document.querySelector(sel) as HTMLElement | null
        if (!el) {
          reject(new Error(`Selector not found: ${sel}`))
          return
        }
        const t0 = window.performance.now()
        el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }))
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
        el.click()
        const syncClickMs = window.performance.now() - t0
        const checkReady = () => {
          if (targetId) {
            const surface = document.querySelector(`[data-slot="community-conversation-surface"][data-channel-id="${targetId}"]`)
            if (!surface || surface.getAttribute("aria-busy") === "true") return false
            const scroller = surface.querySelector('[data-testid="community-message-scroller"]')
            return Boolean(scroller && scroller.querySelectorAll("[data-msg-id]").length >= 5)
          }
          if (waitSelector) return Boolean(document.querySelector(waitSelector))
          if (waitGoneSelector) return !document.querySelector(waitGoneSelector)
          return true
        }
        let frames = 0
        const waitFrame = () => {
          frames += 1
          if (checkReady() || frames > 120) {
            setTimeout(() => {
              resolve({
                syncClickMs: Number(syncClickMs.toFixed(2)),
                toPaintMs: Number((window.performance.now() - t0).toFixed(2)),
                domNodes: document.getElementsByTagName("*").length,
              })
            }, 0)
            return
          }
          requestAnimationFrame(waitFrame)
        }
        requestAnimationFrame(waitFrame)
      }),
    {
      selector,
      waitTargetChannelId,
      waitSelector: options?.waitSelector ?? null,
      waitGoneSelector: options?.waitGoneSelector ?? null,
    },
  )
  await page.waitForTimeout(60)
  const after = await getCdpMetrics(cdp)
  const loaf = await drainLoafs(page)
  return { ...timing, ...diffCdp(before, after), ...loaf }
}

async function measureResizeSweep(page: Page, cdp: CDPSession | null): Promise<Record<string, number>> {
  const widths = [1400, 1200, 1000, 1150, 1400]
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.waitForTimeout(220)

  await page.evaluate(() => {
    const win = window as BenchWindow
    win.__UI_BENCH_ARM_RESIZE__ = () => {
      const readGeom = () => {
        const sidebar = document.querySelector('[data-alook="shell-sidebar"]')
        const userBar = document.querySelector('[data-testid="community-user-bar"]')
        const shell = document.querySelector('[data-slot="community-shell-root"]')
        const sbRect = sidebar?.getBoundingClientRect()
        const ubRect = userBar?.getBoundingClientRect()
        const shRect = shell?.getBoundingClientRect()
        return {
          sidebarW: sbRect ? sbRect.width : null,
          sidebarRight: sbRect ? sbRect.right : null,
          userBarRight: ubRect ? ubRect.right : null,
          shellTop: shRect ? shRect.top : null,
        }
      }
      win.__UI_BENCH_RESIZE_PROMISE__ = new Promise((resolve) => {
        let done = false
        const finish = (f1: ReturnType<typeof readGeom>, t0: number) => {
          if (done) return
          done = true
          requestAnimationFrame(() => {
            setTimeout(() => {
              const f3 = readGeom()
              const sidebarBouncePx =
                f1.sidebarW !== null && f3.sidebarW !== null ? Math.abs(f1.sidebarW - f3.sidebarW) : 0
              const userBarDesyncPx =
                f3.sidebarRight !== null && f3.userBarRight !== null
                  ? Math.abs(f3.sidebarRight - f3.userBarRight)
                  : 0
              resolve({
                wallMs: Number((window.performance.now() - t0).toFixed(2)),
                sidebarBouncePx: Number(sidebarBouncePx.toFixed(2)),
                userBarDesyncPx: Number(userBarDesyncPx.toFixed(2)),
                shellTop: f3.shellTop,
              })
            }, 70)
          })
        }
        const onResize = () => finish(readGeom(), window.performance.now())
        window.addEventListener("resize", onResize, { once: true })
        setTimeout(() => {
          window.removeEventListener("resize", onResize)
          finish(readGeom(), window.performance.now())
        }, 1500)
      })
    }
  })

  await drainLoafs(page)
  const before = await getCdpMetrics(cdp)
  const tStart = performance.now()
  let maxSidebarBouncePx = 0
  let maxUserBarDesyncPx = 0
  const shellTops: number[] = []

  for (let i = 1; i < widths.length; i++) {
    const w = widths[i]
    await page.evaluate(() => (window as BenchWindow).__UI_BENCH_ARM_RESIZE__?.())
    await page.setViewportSize({ width: w, height: 900 })
    const s = await page.evaluate(() => (window as BenchWindow).__UI_BENCH_RESIZE_PROMISE__!)
    maxSidebarBouncePx = Math.max(maxSidebarBouncePx, s.sidebarBouncePx)
    maxUserBarDesyncPx = Math.max(maxUserBarDesyncPx, s.userBarDesyncPx)
    if (typeof s.shellTop === "number") shellTops.push(s.shellTop)
  }

  const totalWallMs = Number((performance.now() - tStart).toFixed(2))
  const after = await getCdpMetrics(cdp)
  const loaf = await drainLoafs(page)
  const cdpDiff = diffCdp(before, after)
  const steps = widths.length - 1
  const shellTopDriftPx =
    shellTops.length >= 2 ? Number((Math.max(...shellTops) - Math.min(...shellTops)).toFixed(2)) : 0

  return {
    steps,
    totalWallMs,
    msPerStepWall: Number((totalWallMs / steps).toFixed(2)),
    sidebarBounceMaxPx: Number(maxSidebarBouncePx.toFixed(2)),
    userBarDesyncMaxPx: Number(maxUserBarDesyncPx.toFixed(2)),
    shellTopDriftPx,
    ...loaf,
    ...(cdp
      ? {
          totalTaskMs: cdpDiff.taskMs,
          msPerStepTask: Number((cdpDiff.taskMs / steps).toFixed(2)),
          estFps: cdpDiff.taskMs > 0 ? Number(Math.min(120, 1000 / (cdpDiff.taskMs / steps)).toFixed(1)) : 60,
          recalcStyleMs: cdpDiff.recalcStyleMs,
          recalcStylePerStep: Number((cdpDiff.recalcStyleCount / steps).toFixed(2)),
          layoutMs: cdpDiff.layoutMs,
          layoutPerStep: Number((cdpDiff.layoutCount / steps).toFixed(2)),
          scriptMs: cdpDiff.scriptMs,
        }
      : {}),
  }
}

async function measureHoverSweep(page: Page, cdp: CDPSession | null): Promise<Record<string, number> | null> {
  const boxes = await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="community-message-scroller"]')
    if (!scroller) return []
    const sr = scroller.getBoundingClientRect()
    return Array.from(scroller.querySelectorAll("[data-msg-id]"))
      .map((el) => {
        const r = el.getBoundingClientRect()
        return {
          x: Math.round(r.left + Math.min(120, r.width / 2)),
          y: Math.round(r.top + r.height / 2),
          top: r.top,
          bottom: r.bottom,
        }
      })
      .filter((b) => b.top >= sr.top + 8 && b.bottom <= sr.bottom - 8)
      .slice(-10)
  })
  if (boxes.length < 2) return null

  await drainLoafs(page)
  const before = await getCdpMetrics(cdp)
  const stepMs: number[] = []
  for (const b of boxes) {
    const t0 = performance.now()
    await page.mouse.move(b.x, b.y)
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0))))
    stepMs.push(Number((performance.now() - t0).toFixed(2)))
  }
  const after = await getCdpMetrics(cdp)
  const loaf = await drainLoafs(page)
  const cdpDiff = diffCdp(before, after)
  const hovers = boxes.length
  const st = summarize(stepMs)!
  return {
    hovers,
    msPerHover: st.p50,
    p95HoverMs: st.p95,
    ...loaf,
    ...(cdp
      ? {
          taskMs: cdpDiff.taskMs,
          taskPerHoverMs: Number((cdpDiff.taskMs / hovers).toFixed(2)),
          recalcStyleMs: cdpDiff.recalcStyleMs,
          recalcStylePerHover: Number((cdpDiff.recalcStyleCount / hovers).toFixed(2)),
          layoutMs: cdpDiff.layoutMs,
          layoutPerHover: Number((cdpDiff.layoutCount / hovers).toFixed(2)),
        }
      : {}),
  }
}

async function measureComposerTyping(page: Page, cdp: CDPSession | null): Promise<Record<string, number>> {
  const input = page.locator('[data-testid="community-composer-input"]').first()
  await input.waitFor({ state: "visible", timeout: 10_000 })
  await input.click()
  await page.keyboard.press("Meta+A").catch(() => {})
  await page.keyboard.press("Backspace")
  await page.waitForTimeout(80)

  const sampleText = "Checking typing frame latency!"
  await drainLoafs(page)
  const before = await getCdpMetrics(cdp)
  const keyTimes: number[] = []
  for (const ch of sampleText) {
    const t0 = performance.now()
    await page.keyboard.type(ch)
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0))))
    keyTimes.push(Number((performance.now() - t0).toFixed(2)))
  }
  const after = await getCdpMetrics(cdp)
  const loaf = await drainLoafs(page)
  const cdpDiff = diffCdp(before, after)
  await page.keyboard.press("Meta+A").catch(() => {})
  await page.keyboard.press("Control+A").catch(() => {})
  await page.keyboard.press("Backspace")
  const keys = sampleText.length
  const st = summarize(keyTimes)!
  return {
    keys,
    msPerKeyP50: st.p50,
    msPerKeyP95: st.p95,
    ...loaf,
    ...(cdp
      ? {
          taskMs: cdpDiff.taskMs,
          taskPerKeyMs: Number((cdpDiff.taskMs / keys).toFixed(2)),
          recalcStyleMs: cdpDiff.recalcStyleMs,
          recalcStylePerKey: Number((cdpDiff.recalcStyleCount / keys).toFixed(2)),
          layoutMs: cdpDiff.layoutMs,
          layoutPerKey: Number((cdpDiff.layoutCount / keys).toFixed(2)),
        }
      : {}),
  }
}

async function measureMessageListScroll(page: Page, cdp: CDPSession | null): Promise<Record<string, number> | null> {
  await drainLoafs(page)
  const before = await getCdpMetrics(cdp)
  const res = await page.evaluate(
    () =>
      new Promise<{ steps: number; deltas: number[]; droppedFrames: number } | null>((resolve) => {
        const scroller = document.querySelector('[data-testid="community-message-scroller"]')
        if (!scroller) {
          resolve(null)
          return
        }
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        scroller.scrollTop = maxScroll
        const steps = 12
        const deltas: number[] = []
        let i = 0
        const runStep = () => {
          if (i >= steps) {
            scroller.scrollTop = maxScroll
            const droppedFrames = deltas.filter((d) => d > 20).length
            resolve({ steps, deltas, droppedFrames })
            return
          }
          const dir = i < steps / 2 ? -1 : 1
          const stepPx = Math.max(240, Math.round(maxScroll / (steps / 2)))
          const t0 = window.performance.now()
          scroller.scrollTop = Math.max(0, Math.min(maxScroll, scroller.scrollTop + dir * stepPx))
          requestAnimationFrame(() => {
            setTimeout(() => {
              deltas.push(Number((window.performance.now() - t0).toFixed(2)))
              i += 1
              runStep()
            }, 0)
          })
        }
        requestAnimationFrame(runStep)
      }),
  )
  await page.waitForTimeout(60)
  const after = await getCdpMetrics(cdp)
  const loaf = await drainLoafs(page)
  const cdpDiff = diffCdp(before, after)
  if (!res) return null
  const st = summarize(res.deltas)!
  return {
    steps: res.steps,
    stepFrameP50Ms: st.p50,
    stepFrameP95Ms: st.p95,
    droppedFrames: res.droppedFrames,
    ...loaf,
    ...(cdp
      ? {
          totalTaskMs: cdpDiff.taskMs,
          msPerStepTask: Number((cdpDiff.taskMs / res.steps).toFixed(2)),
          estFps: cdpDiff.taskMs > 0 ? Number(Math.min(120, 1000 / (cdpDiff.taskMs / res.steps)).toFixed(1)) : 60,
          recalcStyleMs: cdpDiff.recalcStyleMs,
          recalcStylePerStep: Number((cdpDiff.recalcStyleCount / res.steps).toFixed(2)),
          layoutMs: cdpDiff.layoutMs,
          layoutPerStep: Number((cdpDiff.layoutCount / res.steps).toFixed(2)),
        }
      : {}),
  }
}

async function measureCssomHealth(page: Page): Promise<CssomHealthSnapshot> {
  return page.evaluate(() => {
    let totalCssRules = 0
    let hasRuleCount = 0
    let containerRuleCount = 0
    const walk = (rules: CSSRuleList) => {
      for (const r of Array.from(rules)) {
        totalCssRules += 1
        if (r.cssText && r.cssText.trimStart().startsWith("@container")) {
          containerRuleCount += 1
        }
        const styleRule = r as CSSStyleRule
        if (styleRule.selectorText && styleRule.selectorText.includes(":has(")) {
          hasRuleCount += 1
        }
        const groupRule = r as CSSGroupingRule
        if (groupRule.cssRules) walk(groupRule.cssRules)
      }
    }
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        walk(sheet.cssRules)
      } catch {
        // Cross-origin stylesheet
      }
    }
    return {
      totalCssRules,
      hasRuleCount,
      containerRuleCount,
      domNodesOnChannel: document.getElementsByTagName("*").length,
      renderedMessageRows: document.querySelectorAll("[data-msg-id]").length,
    }
  })
}

function summarizeSeries(samples: Array<Record<string, number>>): SeriesSummary {
  const keys = [
    "syncClickMs",
    "toPaintMs",
    "taskMs",
    "recalcStyleMs",
    "recalcStyleCount",
    "layoutMs",
    "layoutCount",
    "scriptMs",
    "domNodes",
    "loafCount",
    "loafMaxMs",
    "loafBlockingMs",
  ]
  const out: SeriesSummary = {}
  for (const k of keys) {
    const s = summarize(samples.map((x) => x[k]))
    if (s) out[k] = s
  }
  return out
}

function summarizeRecords(records: Array<Record<string, number>>, keys: string[]): SeriesSummary {
  const out: SeriesSummary = {}
  for (const k of keys) {
    const s = summarize(records.map((x) => x[k]))
    if (s) out[k] = s
  }
  return out
}

async function runEngine(
  engineName: string,
  baseUrl: string,
  dataset: BenchDataset,
  { runs, cpuThrottle }: { runs: number; cpuThrottle: number },
): Promise<EngineReport> {
  const launcher = engineName === "webkit" ? webkit : chromium
  const browser = await launcher.launch({ headless: true })
  const errors: string[] = []
  try {
    const context = await browser.newContext({
      viewport: { width: 1400, height: 900 },
      deviceScaleFactor: 1,
      colorScheme: "light",
      serviceWorkers: "block",
    })
    const page = await context.newPage()
    // tsx (esbuild keepNames) emits __name(...) wrappers for nested arrow helpers inside
    // Playwright page.evaluate callbacks; define a no-op shim before any script evaluates.
    await page.addInitScript("globalThis.__name = globalThis.__name || ((fn) => fn);")
    const cdp = engineName === "chromium" ? await context.newCDPSession(page) : null
    if (cdp) {
      await cdp.send("Performance.enable")
      await cdp.send("Network.enable")
      await cdp.send("Network.setBlockedURLs", {
        urls: ["*googletagmanager.com/*", "*google-analytics.com/*", "*grafana.net/*"],
      })
      if (cpuThrottle > 1) {
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle })
      }
    }

    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
    page.on("response", (r) => {
      if (new URL(r.url()).origin === new URL(baseUrl).origin && r.status() >= 400) {
        errors.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`)
      }
    })

    await page.goto(`${baseUrl}/sign-in`, { waitUntil: "domcontentloaded", timeout: 60_000 })
    const authStatus = await page.evaluate(
      async ({ email, password }) => {
        const r = await fetch("/api/auth/sign-in/email", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        })
        return r.status
      },
      { email: dataset.ownerEmail, password: BENCH_PASSWORD },
    )
    if (authStatus !== 200) throw new Error(`Browser sign-in failed: ${authStatus}`)

    // Warmup pass: populate React Query cache + JIT compile hot paths
    await page.goto(`${baseUrl}/c/channels/${dataset.serverA.id}/${dataset.serverA.ch1}`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    })
    await waitForChannelPainted(page, dataset.serverA.ch1)
    await installPerfObservers(page)
    await page.locator(`[data-testid="community-channel-row-${dataset.serverA.ch2}"]`).click()
    await waitForChannelPainted(page, dataset.serverA.ch2)
    await page.locator(`[data-testid="community-server-icon-${dataset.serverB.id}"]`).click()
    await page.locator(`[data-testid="community-channel-row-${dataset.serverB.ch1}"]`).waitFor({ state: "visible", timeout: 15_000 })
    await page.locator(`[data-testid="community-channel-row-${dataset.serverB.ch1}"]`).click()
    await waitForChannelPainted(page, dataset.serverB.ch1)
    await page.locator('[data-testid="community-home-button"]').click()
    await page.locator(`[data-testid="community-dm-row-${dataset.dm1}"]`).waitFor({ state: "visible", timeout: 15_000 })
    await page.locator(`[data-testid="community-dm-row-${dataset.dm1}"]`).click()
    await waitForChannelPainted(page, dataset.dm1)
    await page.locator(`[data-testid="community-dm-row-${dataset.dm2}"]`).click()
    await waitForChannelPainted(page, dataset.dm2)

    await page.locator(`[data-testid="community-server-icon-${dataset.serverA.id}"]`).click()
    await page.locator(`[data-testid="community-channel-row-${dataset.serverA.ch1}"]`).waitFor({ state: "visible", timeout: 15_000 })
    await page.locator(`[data-testid="community-channel-row-${dataset.serverA.ch1}"]`).click()
    await waitForChannelPainted(page, dataset.serverA.ch1)
    await page.waitForTimeout(350)

    // 1. CSSOM & DOM Health
    const cssomHealth = await measureCssomHealth(page)
    console.error(`  [${engineName}] 1/12 cssom_health: ${cssomHealth.domNodesOnChannel} DOM nodes, ${cssomHealth.hasRuleCount} :has(), ${cssomHealth.containerRuleCount} @container`)

    // 2. Warm Channel Switch
    const channelSamples: Array<Record<string, number>> = []
    for (let i = 0; i < runs; i++) {
      channelSamples.push(await measureClickAction(page, cdp, `[data-testid="community-channel-row-${dataset.serverA.ch2}"]`, dataset.serverA.ch2))
      channelSamples.push(await measureClickAction(page, cdp, `[data-testid="community-channel-row-${dataset.serverA.ch1}"]`, dataset.serverA.ch1))
    }
    console.error(`  [${engineName}] 2/12 warm_channel_switch p50=${summarize(channelSamples.map((x) => x.toPaintMs))?.p50}ms`)

    // 3. Message Click Interaction (real pointer click on visible rows — virtualization-safe)
    const msgIds = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="community-message-scroller"]')
      const sr = scroller?.getBoundingClientRect()
      return Array.from(document.querySelectorAll("[data-msg-id]"))
        .filter((el) => {
          if (!sr) return true
          const r = el.getBoundingClientRect()
          return r.height >= 24 && r.top >= sr.top + 8 && r.bottom <= sr.bottom - 8
        })
        .map((el) => el.getAttribute("data-msg-id"))
        .filter((id): id is string => Boolean(id))
    })
    const messageClickSamples: Array<Record<string, number>> = []
    for (const id of msgIds.slice(-runs)) {
      await drainLoafs(page)
      const before = await getCdpMetrics(cdp)
      const t0 = performance.now()
      await page.locator(`[data-msg-id="${id}"]`).first().click({ position: { x: 80, y: 12 } })
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0))))
      const toPaintMs = Number((performance.now() - t0).toFixed(2))
      await page.waitForTimeout(40)
      const after = await getCdpMetrics(cdp)
      const loaf = await drainLoafs(page)
      messageClickSamples.push({ toPaintMs, ...diffCdp(before, after), ...loaf })
    }
    console.error(`  [${engineName}] 3/12 message_click p50=${summarize(messageClickSamples.map((x) => x.toPaintMs))?.p50}ms`)

    // 4. Message Hover Sweep
    const hoverSweeps: Array<Record<string, number>> = []
    for (let i = 0; i < Math.min(3, runs); i++) {
      const h = await measureHoverSweep(page, cdp)
      if (h) hoverSweeps.push(h)
    }
    const hoverSummary = summarizeRecords(hoverSweeps, [
      "msPerHover", "p95HoverMs", "taskMs", "taskPerHoverMs", "recalcStyleMs", "recalcStylePerHover", "layoutMs", "layoutPerHover", "loafCount",
    ])
    console.error(`  [${engineName}] 4/12 message_hover_sweep p50=${hoverSummary.msPerHover?.p50}ms/hover`)

    // 5. Composer Typing
    const typingRuns: Array<Record<string, number>> = []
    for (let i = 0; i < Math.min(2, runs); i++) {
      typingRuns.push(await measureComposerTyping(page, cdp))
    }
    const typingSummary = summarizeRecords(typingRuns, [
      "msPerKeyP50", "msPerKeyP95", "taskMs", "taskPerKeyMs", "recalcStyleMs", "recalcStylePerKey", "layoutMs", "layoutPerKey", "loafCount",
    ])
    console.error(`  [${engineName}] 5/12 composer_typing p50=${typingSummary.msPerKeyP50?.p50}ms/key`)

    // 6. Message List Scroll
    const scrollRuns: Array<Record<string, number>> = []
    for (let i = 0; i < Math.min(3, runs); i++) {
      const sc = await measureMessageListScroll(page, cdp)
      if (sc) scrollRuns.push(sc)
    }
    const scrollSummary = summarizeRecords(scrollRuns, [
      "stepFrameP50Ms", "stepFrameP95Ms", "droppedFrames", "totalTaskMs", "msPerStepTask", "estFps", "recalcStyleMs", "recalcStylePerStep", "layoutMs", "layoutPerStep", "loafCount",
    ])
    console.error(`  [${engineName}] 6/12 message_list_scroll p50=${scrollSummary.stepFrameP50Ms?.p50}ms/step`)

    // 7. Thread Split Panel Open & Close
    const threadOpenSamples: Array<Record<string, number>> = []
    const threadCloseSamples: Array<Record<string, number>> = []
    if (dataset.serverA.threadAnchorMsgId) {
      const triggerSel = `[data-testid="community-thread-indicator-${dataset.serverA.threadAnchorMsgId}"]`
      if ((await page.locator(triggerSel).count()) > 0) {
        await page.locator(triggerSel).click()
        await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: "visible", timeout: 10_000 })
        await page.waitForTimeout(200)
        await page.locator('[data-testid="community-thread-split-close"]').click()
        await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: "hidden", timeout: 10_000 })
        await page.waitForTimeout(150)

        for (let i = 0; i < Math.min(3, runs); i++) {
          threadOpenSamples.push(
            await measureClickAction(page, cdp, triggerSel, null, { waitSelector: '[data-testid="community-thread-split-panel"]' }),
          )
          threadCloseSamples.push(
            await measureClickAction(page, cdp, '[data-testid="community-thread-split-close"]', null, {
              waitGoneSelector: '[data-testid="community-thread-split-panel"]',
            }),
          )
        }
      }
    }
    console.error(`  [${engineName}] 7/12 thread_panel_toggle open p50=${summarize(threadOpenSamples.map((x) => x.toPaintMs))?.p50 ?? "n/a"}ms`)

    // 8. Inbox Popover Open & Close
    const inboxOpenSamples: Array<Record<string, number>> = []
    const inboxCloseSamples: Array<Record<string, number>> = []
    const inboxBtn = '[data-testid="community-inbox-trigger"]'
    if ((await page.locator(inboxBtn).count()) > 0) {
      await page.locator(inboxBtn).click()
      await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: "visible", timeout: 8_000 }).catch(() => {})
      await page.keyboard.press("Escape")
      await page.waitForTimeout(150)

      for (let i = 0; i < Math.min(4, runs); i++) {
        inboxOpenSamples.push(
          await measureClickAction(page, cdp, inboxBtn, null, { waitSelector: '[data-testid="community-inbox-tab-list"]' }),
        )
        const beforeClose = await getCdpMetrics(cdp)
        const t0 = performance.now()
        await page.keyboard.press("Escape")
        await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {})
        await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0))))
        const closeMs = Number((performance.now() - t0).toFixed(2))
        const afterClose = await getCdpMetrics(cdp)
        inboxCloseSamples.push({ toPaintMs: closeMs, ...diffCdp(beforeClose, afterClose) })
      }
    }
    console.error(`  [${engineName}] 8/12 popover_inbox_toggle open p50=${summarize(inboxOpenSamples.map((x) => x.toPaintMs))?.p50 ?? "n/a"}ms`)

    // 9. Settings Modal Open & Close
    const settingsOpenSamples: Array<Record<string, number>> = []
    const settingsCloseSamples: Array<Record<string, number>> = []
    const settingsBtn = '[data-testid="community-user-settings-open"]'
    if ((await page.locator(settingsBtn).count()) > 0) {
      await page.locator(settingsBtn).click()
      await page.locator('[data-testid="community-settings-shell"]').waitFor({ state: "visible", timeout: 8_000 }).catch(() => {})
      await page.locator('[data-testid="community-settings-close"]').click()
      await page.locator('[data-testid="community-settings-shell"]').waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {})
      await page.waitForTimeout(150)

      for (let i = 0; i < Math.min(3, runs); i++) {
        settingsOpenSamples.push(
          await measureClickAction(page, cdp, settingsBtn, null, { waitSelector: '[data-testid="community-settings-shell"]' }),
        )
        settingsCloseSamples.push(
          await measureClickAction(page, cdp, '[data-testid="community-settings-close"]', null, {
            waitGoneSelector: '[data-testid="community-settings-shell"]',
          }),
        )
      }
    }
    console.error(`  [${engineName}] 9/12 settings_modal_toggle open p50=${summarize(settingsOpenSamples.map((x) => x.toPaintMs))?.p50 ?? "n/a"}ms`)

    // 10. Warm Server Switch + DOM growth check
    const domBeforeServerLoop = await page.evaluate(() => document.getElementsByTagName("*").length)
    const serverSamples: Array<Record<string, number>> = []
    for (let i = 0; i < runs; i++) {
      serverSamples.push(await measureClickAction(page, cdp, `[data-testid="community-server-icon-${dataset.serverB.id}"]`, dataset.serverB.ch1))
      serverSamples.push(await measureClickAction(page, cdp, `[data-testid="community-server-icon-${dataset.serverA.id}"]`, dataset.serverA.ch1))
    }
    const domAfterServerLoop = await page.evaluate(() => document.getElementsByTagName("*").length)
    console.error(`  [${engineName}] 10/12 warm_server_switch p50=${summarize(serverSamples.map((x) => x.toPaintMs))?.p50}ms (DOM delta=${domAfterServerLoop - domBeforeServerLoop})`)

    // 11. Window Width Resize Sweep
    const resizeSweeps: Array<Record<string, number>> = []
    for (let i = 0; i < Math.min(3, runs); i++) {
      resizeSweeps.push(await measureResizeSweep(page, cdp))
    }
    const resizeSummary = summarizeRecords(resizeSweeps, [
      "totalWallMs", "msPerStepWall", "totalTaskMs", "msPerStepTask", "estFps",
      "recalcStyleMs", "recalcStylePerStep", "layoutMs", "layoutPerStep", "scriptMs",
      "sidebarBounceMaxPx", "userBarDesyncMaxPx", "shellTopDriftPx", "loafCount", "loafMaxMs",
    ])
    console.error(`  [${engineName}] 11/12 window_width_resize wall=${resizeSummary.msPerStepWall?.p50}ms/step bounce=${resizeSummary.sidebarBounceMaxPx?.max}px`)

    // 12. Warm DM Switch
    await page.locator('[data-testid="community-home-button"]').click()
    await page.locator(`[data-testid="community-dm-row-${dataset.dm1}"]`).waitFor({ state: "visible", timeout: 15_000 })
    await page.locator(`[data-testid="community-dm-row-${dataset.dm1}"]`).click()
    await waitForChannelPainted(page, dataset.dm1)
    await page.waitForTimeout(200)
    const dmSamples: Array<Record<string, number>> = []
    for (let i = 0; i < runs; i++) {
      dmSamples.push(await measureClickAction(page, cdp, `[data-testid="community-dm-row-${dataset.dm2}"]`, dataset.dm2))
      dmSamples.push(await measureClickAction(page, cdp, `[data-testid="community-dm-row-${dataset.dm1}"]`, dataset.dm1))
    }
    console.error(`  [${engineName}] 12/12 warm_dm_switch p50=${summarize(dmSamples.map((x) => x.toPaintMs))?.p50}ms`)

    return {
      engine: engineName,
      browserVersion: browser.version(),
      cpuThrottle,
      errors,
      cssom_health: cssomHealth,
      warm_channel_switch: summarizeSeries(channelSamples),
      warm_server_switch: {
        ...summarizeSeries(serverSamples),
        domBeforeLoop: domBeforeServerLoop,
        domAfterLoop: domAfterServerLoop,
        domGrowthDelta: domAfterServerLoop - domBeforeServerLoop,
      },
      warm_dm_switch: summarizeSeries(dmSamples),
      message_click: summarizeSeries(messageClickSamples),
      message_hover_sweep: hoverSummary,
      composer_typing: typingSummary,
      message_list_scroll: scrollSummary,
      thread_panel_open: summarizeSeries(threadOpenSamples),
      thread_panel_close: summarizeSeries(threadCloseSamples),
      popover_inbox_open: summarizeSeries(inboxOpenSamples),
      popover_inbox_close: summarizeSeries(inboxCloseSamples),
      settings_modal_open: summarizeSeries(settingsOpenSamples),
      settings_modal_close: summarizeSeries(settingsCloseSamples),
      window_width_resize: resizeSummary,
    }
  } finally {
    await browser.close()
  }
}

async function main() {
  const args = parseArgs(process.argv)
  const budgetsFile = JSON.parse(fs.readFileSync(args.budgetsPath, "utf8")) as UiPerfBudgetsFile

  if (args.compare) {
    const base = JSON.parse(fs.readFileSync(args.compare[0], "utf8")) as UiPerfReport
    const cand = JSON.parse(fs.readFileSync(args.compare[1], "utf8")) as UiPerfReport
    const { markdown, regressions } = compareReports(base, cand, {
      timingBudgets: budgetsFile.timing,
      maxRegressionPct: args.maxRegressionPct,
    })
    console.log(markdown)
    if (regressions.length > 0) {
      console.error(`\n[bench] FAIL: ${regressions.length} regression(s) exceeded --max-regression-pct ${args.maxRegressionPct}%:`)
      for (const r of regressions) {
        console.error(`  - [${r.engine}] ${r.metric}: ${r.baseline}${r.unit} -> ${r.candidate}${r.unit} (+${r.deltaPct}%)`)
      }
      process.exit(1)
    }
    return
  }

  if (args.checkReport) {
    const saved = JSON.parse(fs.readFileSync(args.checkReport, "utf8")) as UiPerfReport
    const check = evaluateStructuralBudgets(saved, budgetsFile.structural, budgetsFile.latencyCeilings)
    console.log(formatSummaryMarkdown(saved, budgetsFile))
    if (!check.passed) {
      console.error(`\n[bench] FAIL: ${check.violations.length} budget violation(s):`)
      for (const v of check.violations) {
        console.error(`  - [${v.engine}] ${v.metric}: ${v.actual} ${v.unit} > limit ${v.limit} ${v.unit}`)
      }
      process.exit(1)
    }
    console.error("[bench] PASS: All UI performance budgets passed.")
    return
  }

  assertLocalBenchmarkUrl(args.url)
  const dataset = await seedDataset(args.url, args)
  const report: UiPerfReport = {
    schemaVersion: 1,
    label: args.label,
    timestamp: new Date().toISOString(),
    url: args.url,
    runs: args.runs,
    cpuThrottle: args.cpuThrottle,
    datasetSpec: {
      servers: 2,
      channelsPerServer: 8,
      channelMessages: args.channelMsgs,
      dmMessages: args.dmMsgs,
      threadMessages: args.threadMsgs,
      authors: 3,
    },
    host: {
      platform: os.platform(),
      arch: os.arch(),
      cpu: os.cpus()[0]?.model ?? "unknown",
      cores: os.cpus().length,
      node: process.version,
    },
    budgets: budgetsFile.timing,
    engines: {},
  }

  for (const engineName of args.engines) {
    console.error(`[bench] Running engine=${engineName} (runs=${args.runs}, cpuThrottle=${args.cpuThrottle}x)...`)
    report.engines[engineName] = await runEngine(engineName, args.url, dataset, args)
  }

  const json = JSON.stringify(report, null, 2)
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
    fs.writeFileSync(args.out, json)
    console.error(`[bench] Wrote report to ${args.out}`)
  } else {
    console.log(json)
  }

  if (args.summaryOut) {
    const md = formatSummaryMarkdown(report, budgetsFile)
    fs.mkdirSync(path.dirname(path.resolve(args.summaryOut)), { recursive: true })
    fs.appendFileSync(args.summaryOut, `${md}\n`)
    console.error(`[bench] Appended Markdown summary to ${args.summaryOut}`)
  }

  if (args.checkBudgets) {
    const check = evaluateStructuralBudgets(report, budgetsFile.structural, budgetsFile.latencyCeilings)
    if (!check.passed) {
      console.error(`\n[bench] FAIL: ${check.violations.length} budget violation(s):`)
      for (const v of check.violations) {
        console.error(`  - [${v.engine}] ${v.metric}: ${v.actual} ${v.unit} > limit ${v.limit} ${v.unit}`)
      }
      process.exit(1)
    }
    console.error("[bench] PASS: All UI performance budgets passed.")
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})

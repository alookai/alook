import { DurableObject } from "cloudflare:workers"
import { AUTOMATION_PERMISSION_LIMITS, type RateLimitResult } from "@alook/shared"

// One DO per policy/key keeps admission atomic. Automation uses rolling windows;
// general policies use caller-supplied fixed windows.

type WindowState = { count: number; windowStart: number; windowEnd?: number }

const STATE_KEY = "state"
const AUTOMATION_KEY = "automation"
const AUTOMATION_HOUR_MS = 3_600_000
const AUTOMATION_DAY_MS = 24 * AUTOMATION_HOUR_MS

export class RateLimitDurableObject extends DurableObject<Env> {
  // Hot in-memory cache for fixed-window `/check` policies. Cold start hydrates
  // once via `ensureStateLoaded()`, then warm checks execute synchronously in
  // memory (atomic within the single-threaded DO) and flush asynchronously via
  // `ctx.waitUntil` + cleanup `alarm()`. Rolling 24h automation quotas remain
  // strictly transactional on `ctx.storage` for durability across evictions.
  private stateLoaded = false
  private hydratePromise: Promise<void> | null = null
  private cachedState: WindowState | null = null
  private dirtyState = false
  private flushPromise: Promise<void> | null = null
  private scheduledAlarmMs: number | null = null
  private mutationEpoch = 0
  private activeAutomationOps = 0
  private lastAutomationExpiryMs: number | null = null

  private hasPendingFixedFlush(): boolean {
    return this.dirtyState || this.flushPromise !== null
  }

  private async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded) return
    if (!this.hydratePromise) {
      this.hydratePromise = (async () => {
        const [state, alarm] = await Promise.all([
          this.ctx.storage.get<WindowState>(STATE_KEY),
          this.ctx.storage.getAlarm(),
        ])
        this.cachedState = state ?? null
        this.scheduledAlarmMs = alarm
        this.stateLoaded = true
      })().finally(() => {
        this.hydratePromise = null
      })
    }
    await this.hydratePromise
  }

  private scheduleFlush(): void {
    this.dirtyState = true
    if (this.flushPromise) return
    let settled = false
    let work: Promise<void> | null = null
    work = (async () => {
      try {
        while (this.dirtyState) {
          this.dirtyState = false
          const snapshot = this.cachedState
          if (!snapshot) continue
          await this.ctx.storage.put<WindowState>(STATE_KEY, snapshot)
          if (
            snapshot.windowEnd !== undefined
            && (this.scheduledAlarmMs === null || this.scheduledAlarmMs < snapshot.windowEnd)
          ) {
            await this.ctx.storage.setAlarm(snapshot.windowEnd)
            this.scheduledAlarmMs = snapshot.windowEnd
          }
        }
      } catch {
        // Retain dirty flag so a subsequent check or cleanup alarm retries persistence.
        this.dirtyState = true
      } finally {
        settled = true
        if (this.flushPromise === work) {
          this.flushPromise = null
        }
      }
    })()
    if (!settled) {
      this.flushPromise = work
    }
    this.ctx.waitUntil(work)
  }

  private async scheduleCleanupAlarm(
    storage: DurableObjectStorage | DurableObjectTransaction,
    expiresAtMs: number,
  ): Promise<void> {
    const currentAlarm = await storage.getAlarm()
    if (currentAlarm === null || currentAlarm < expiresAtMs) {
      await storage.setAlarm(expiresAtMs)
      this.scheduledAlarmMs = expiresAtMs
    } else if (this.scheduledAlarmMs === null || this.scheduledAlarmMs < currentAlarm) {
      this.scheduledAlarmMs = currentAlarm
    }
  }

  async alarm(): Promise<void> {
    while (this.flushPromise) {
      await this.flushPromise
    }
    // Cloudflare clears the stored alarm when firing `alarm()`.
    this.scheduledAlarmMs = null
    const startEpoch = this.mutationEpoch
    const now = Date.now()
    const shouldDeleteAll = await this.ctx.storage.transaction(async (transaction) => {
      const state = this.hasPendingFixedFlush()
        ? this.cachedState
        : ((await transaction.get<WindowState>(STATE_KEY)) ?? null)
      const timestamps = (await transaction.get<number[]>(AUTOMATION_KEY)) ?? null

      let nextExpiry: number | null = null
      let stateActive = false
      if (state) {
        if (state.windowEnd !== undefined && now >= state.windowEnd) {
          await transaction.delete(STATE_KEY)
          if (this.mutationEpoch === startEpoch && !this.hasPendingFixedFlush()) {
            this.cachedState = null
            this.dirtyState = false
          }
        } else {
          stateActive = true
          if (this.dirtyState && this.cachedState === state) {
            await transaction.put<WindowState>(STATE_KEY, state)
            // Only clear dirtyState if no newer `/check` mutated cachedState while awaiting put().
            if (this.cachedState === state) {
              this.dirtyState = false
            }
          } else if (!this.hasPendingFixedFlush() && this.mutationEpoch === startEpoch) {
            this.cachedState = state
          }
          if (state.windowEnd !== undefined) {
            nextExpiry = state.windowEnd
          }
        }
      } else if (!this.hasPendingFixedFlush() && this.mutationEpoch === startEpoch) {
        this.cachedState = null
      }

      let automationActive = false
      if (timestamps !== null) {
        const recentDay = timestamps.filter((time) => time > now - AUTOMATION_DAY_MS)
        if (recentDay.length === 0) {
          await transaction.delete(AUTOMATION_KEY)
          if (this.mutationEpoch === startEpoch && this.activeAutomationOps === 0) {
            this.lastAutomationExpiryMs = null
          }
        } else {
          automationActive = true
          if (recentDay.length !== timestamps.length) {
            await transaction.put(AUTOMATION_KEY, recentDay)
          }
          const latestExpiry = recentDay[recentDay.length - 1]! + AUTOMATION_DAY_MS
          this.lastAutomationExpiryMs = this.lastAutomationExpiryMs === null
            ? latestExpiry
            : Math.max(this.lastAutomationExpiryMs, latestExpiry)
          nextExpiry = nextExpiry === null ? latestExpiry : Math.max(nextExpiry, latestExpiry)
        }
      }

      if (!stateActive && !automationActive) {
        return true
      }

      if (nextExpiry !== null) {
        await transaction.setAlarm(nextExpiry)
        this.scheduledAlarmMs = nextExpiry
      }
      return false
    })

    const canSafelyDeleteAll = () =>
      this.mutationEpoch === startEpoch
      && this.activeAutomationOps === 0
      && !this.hasPendingFixedFlush()
      && this.cachedState === null

    // Re-check mutationEpoch, activeAutomationOps & in-flight flush state BEFORE
    // deleteAlarm() AND AGAIN immediately BEFORE deleteAll() so a concurrent
    // `/check` or `/check-automation` can never have its committed state wiped.
    if (shouldDeleteAll && canSafelyDeleteAll()) {
      await this.ctx.storage.deleteAlarm()
      if (this.mutationEpoch === startEpoch) {
        this.scheduledAlarmMs = null
      }
      if (canSafelyDeleteAll()) {
        await this.ctx.storage.deleteAll()
        if (this.mutationEpoch === startEpoch) {
          this.scheduledAlarmMs = null
          this.stateLoaded = true
        }
      } else {
        // A concurrent request arrived while deleteAlarm() was suspended:
        // abort deleteAll() and restore any alarm deleteAlarm() may have cleared.
        this.scheduledAlarmMs = null
        if (this.cachedState !== null) {
          this.scheduleFlush()
        }
        if (this.lastAutomationExpiryMs !== null && this.lastAutomationExpiryMs > Date.now()) {
          await this.scheduleCleanupAlarm(this.ctx.storage, this.lastAutomationExpiryMs)
        }
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === "/check-automation" && request.method === "POST") {
      let body: unknown
      try { body = await request.json() } catch { return new Response("invalid json", { status: 400 }) }
      const { max, period } = (body ?? {}) as { max?: unknown; period?: unknown }
      if ((period !== "hour" && period !== "day") || typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > AUTOMATION_PERMISSION_LIMITS[period]) {
        return new Response("invalid automation policy", { status: 400 })
      }
      return Response.json(await this.checkAutomation(max, period))
    }

    if (url.pathname === "/check" && request.method === "POST") {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return new Response("invalid json", { status: 400 })
      }
      const { windowMs, max } = (body ?? {}) as { windowMs?: unknown; max?: unknown }
      if (
        typeof windowMs !== "number" || !Number.isFinite(windowMs) || windowMs <= 0 ||
        typeof max !== "number" || !Number.isFinite(max) || max <= 0
      ) {
        return new Response("windowMs and max must be positive numbers", { status: 400 })
      }
      return Response.json(await this.check(windowMs, max))
    }

    return new Response("not found", { status: 404 })
  }

  private async checkAutomation(max: number, period: "hour" | "day"): Promise<RateLimitResult> {
    // Bump mutationEpoch & track activeAutomationOps synchronously BEFORE any
    // await so a concurrent alarm() suspended at deleteAlarm() can never enter
    // deleteAll() while this transaction is opening or awaiting storage.
    this.mutationEpoch += 1
    this.activeAutomationOps += 1
    try {
      return await this.ctx.storage.transaction(async (transaction) => {
        const now = Date.now()
        const timestamps = (await transaction.get<number[]>(AUTOMATION_KEY)) ?? []
        const day = timestamps.filter((time) => time > now - AUTOMATION_DAY_MS)
        const recentHour = day.filter((time) => time > now - AUTOMATION_HOUR_MS)
        const configured = period === "hour" ? recentHour : day
        let retryMs = 0
        if (recentHour.length >= AUTOMATION_PERMISSION_LIMITS.hour) retryMs = recentHour[recentHour.length - AUTOMATION_PERMISSION_LIMITS.hour]! + AUTOMATION_HOUR_MS - now
        if (configured.length >= max) retryMs = Math.max(retryMs, configured[configured.length - max]! + (period === "hour" ? AUTOMATION_HOUR_MS : AUTOMATION_DAY_MS) - now)
        if (retryMs > 0) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)) }
        day.push(now)
        this.mutationEpoch += 1
        const expiresAtMs = now + AUTOMATION_DAY_MS
        this.lastAutomationExpiryMs = this.lastAutomationExpiryMs === null
          ? expiresAtMs
          : Math.max(this.lastAutomationExpiryMs, expiresAtMs)
        await transaction.put(AUTOMATION_KEY, day)
        await this.scheduleCleanupAlarm(transaction, expiresAtMs)
        return { allowed: true }
      })
    } finally {
      this.activeAutomationOps -= 1
    }
  }

  private async check(windowMs: number, max: number): Promise<RateLimitResult> {
    if (!this.stateLoaded) {
      await this.ensureStateLoaded()
    }
    const now = Date.now()
    const state = this.cachedState

    if (!state || now - state.windowStart >= windowMs) {
      const windowEnd = now + windowMs
      this.mutationEpoch += 1
      this.cachedState = { count: 1, windowStart: now, windowEnd }
      this.scheduleFlush()
      return { allowed: true }
    }

    const windowEnd = state.windowEnd ?? state.windowStart + windowMs
    if (state.count >= max) {
      if (state.windowEnd === undefined) {
        this.mutationEpoch += 1
        this.cachedState = { ...state, windowEnd }
        this.scheduleFlush()
      }
      const retryAfterSec = Math.ceil((state.windowStart + windowMs - now) / 1000)
      return { allowed: false, retryAfterSec: Math.max(retryAfterSec, 1) }
    }

    this.mutationEpoch += 1
    this.cachedState = {
      count: state.count + 1,
      windowStart: state.windowStart,
      windowEnd,
    }
    this.scheduleFlush()
    return { allowed: true }
  }
}

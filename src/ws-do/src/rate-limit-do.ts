import { DurableObject } from "cloudflare:workers"
import { AUTOMATION_PERMISSION_LIMITS, type RateLimitResult } from "@alook/shared"
import {
  isPositiveFiniteNumber,
  isShardedFixedWindow,
  ShardedFixedWindowStore,
} from "./rate-limit-sharding"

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
  //
  // Concurrency invariants:
  // - `mutationEpoch` increments synchronously BEFORE any `await` on every
  //   `/check` state change and `/check-automation` entry.
  // - `activeAutomationOps` tracks in-flight `/check-automation` transactions.
  // - `alarmInvalidationEpoch` increments whenever `alarm()` invalidates the
  //   cached `scheduledAlarmMs` (at alarm fire or `deleteAlarm()`).
  // - Storage transactions are pure with respect to `this.*`; in-memory commit
  //   effects apply only after `ctx.storage.transaction(...)` resolves.
  private stateLoaded = false
  private hydratePromise: Promise<void> | null = null
  private cachedState: WindowState | null = null
  private dirtyState = false
  private flushPromise: Promise<void> | null = null
  private scheduledAlarmMs: number | null = null
  private mutationEpoch = 0
  private alarmInvalidationEpoch = 0
  private activeAutomationOps = 0
  private lastAutomationExpiryMs: number | null = null
  private readonly shardedStore = new ShardedFixedWindowStore()

  private hasPendingFixedFlush(): boolean {
    return this.dirtyState || this.flushPromise !== null
  }

  private async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded) return
    if (!this.hydratePromise) {
      const hydrateAlarmEpoch = this.alarmInvalidationEpoch
      this.hydratePromise = (async () => {
        const [state, alarm] = await Promise.all([
          this.ctx.storage.get<WindowState>(STATE_KEY),
          this.ctx.storage.getAlarm(),
        ])
        if (!this.stateLoaded) {
          this.cachedState = state ?? null
          this.stateLoaded = true
        }
        if (this.alarmInvalidationEpoch === hydrateAlarmEpoch && alarm !== null) {
          this.scheduledAlarmMs = this.scheduledAlarmMs === null
            ? alarm
            : Math.max(this.scheduledAlarmMs, alarm)
        }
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
            const alarmEpoch = this.alarmInvalidationEpoch
            await this.ctx.storage.setAlarm(snapshot.windowEnd)
            if (this.alarmInvalidationEpoch === alarmEpoch) {
              this.scheduledAlarmMs = this.scheduledAlarmMs === null
                ? snapshot.windowEnd
                : Math.max(this.scheduledAlarmMs, snapshot.windowEnd)
            }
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

  private async scheduleCleanupAlarmInStorage(
    storage: DurableObjectStorage | DurableObjectTransaction,
    expiresAtMs: number,
  ): Promise<number> {
    const currentAlarm = await storage.getAlarm()
    if (currentAlarm === null || currentAlarm < expiresAtMs) {
      await storage.setAlarm(expiresAtMs)
      return expiresAtMs
    }
    return currentAlarm
  }

  private recordCommittedAlarm(alarmMs: number, alarmEpoch: number): void {
    if (this.alarmInvalidationEpoch !== alarmEpoch) return
    this.scheduledAlarmMs = this.scheduledAlarmMs === null
      ? alarmMs
      : Math.max(this.scheduledAlarmMs, alarmMs)
  }

  async alarm(): Promise<void> {
    while (this.hydratePromise || this.flushPromise) {
      if (this.hydratePromise) await this.hydratePromise
      if (this.flushPromise) await this.flushPromise
    }

    // Cloudflare clears the stored alarm when firing `alarm()`.
    this.alarmInvalidationEpoch += 1
    this.scheduledAlarmMs = null
    const startEpoch = this.mutationEpoch
    const startAlarmEpoch = this.alarmInvalidationEpoch
    const now = Date.now()

    type AlarmTxOutcome = {
      shouldDeleteAll: boolean
      stateAction:
        | { kind: "expired" }
        | { kind: "flushed"; flushedState: WindowState }
        | { kind: "loaded"; loadedState: WindowState | null }
      automationAction:
        | { kind: "none" }
        | { kind: "cleared" }
        | { kind: "active"; latestExpiry: number }
      scheduledAlarmMs: number | null
    }

    const txOutcome = await this.ctx.storage.transaction<AlarmTxOutcome>(async (transaction) => {
      const pendingFlush = this.hasPendingFixedFlush()
      const state = pendingFlush
        ? this.cachedState
        : ((await transaction.get<WindowState>(STATE_KEY)) ?? null)
      const timestamps = (await transaction.get<number[]>(AUTOMATION_KEY)) ?? null

      let nextExpiry: number | null = null
      let stateActive = false
      let stateAction: AlarmTxOutcome["stateAction"] = { kind: "loaded", loadedState: null }

      if (state) {
        if (state.windowEnd !== undefined && now >= state.windowEnd) {
          await transaction.delete(STATE_KEY)
          stateAction = { kind: "expired" }
        } else {
          stateActive = true
          if (pendingFlush && this.dirtyState && this.cachedState === state) {
            await transaction.put<WindowState>(STATE_KEY, state)
            stateAction = { kind: "flushed", flushedState: state }
          } else {
            stateAction = { kind: "loaded", loadedState: state }
          }
          if (state.windowEnd !== undefined) {
            nextExpiry = state.windowEnd
          }
        }
      }

      let automationActive = false
      let automationAction: AlarmTxOutcome["automationAction"] = { kind: "none" }
      if (timestamps !== null) {
        const recentDay = timestamps.filter((time) => time > now - AUTOMATION_DAY_MS)
        if (recentDay.length === 0) {
          await transaction.delete(AUTOMATION_KEY)
          automationAction = { kind: "cleared" }
        } else {
          automationActive = true
          if (recentDay.length !== timestamps.length) {
            await transaction.put(AUTOMATION_KEY, recentDay)
          }
          const latestExpiry = recentDay[recentDay.length - 1]! + AUTOMATION_DAY_MS
          automationAction = { kind: "active", latestExpiry }
          nextExpiry = nextExpiry === null ? latestExpiry : Math.max(nextExpiry, latestExpiry)
        }
      }

      if (!stateActive && !automationActive) {
        return { shouldDeleteAll: true, stateAction, automationAction, scheduledAlarmMs: null }
      }

      if (nextExpiry !== null) {
        await transaction.setAlarm(nextExpiry)
      }
      return { shouldDeleteAll: false, stateAction, automationAction, scheduledAlarmMs: nextExpiry }
    })

    // Apply in-memory effects strictly AFTER transaction commit.
    if (txOutcome.stateAction.kind === "expired") {
      if (this.mutationEpoch === startEpoch && this.flushPromise === null) {
        this.cachedState = null
        this.dirtyState = false
      }
    } else if (txOutcome.stateAction.kind === "flushed") {
      if (this.cachedState === txOutcome.stateAction.flushedState) {
        this.dirtyState = false
      }
    } else if (this.mutationEpoch === startEpoch && !this.hasPendingFixedFlush()) {
      this.cachedState = txOutcome.stateAction.loadedState
    }

    if (txOutcome.automationAction.kind === "cleared") {
      if (this.mutationEpoch === startEpoch && this.activeAutomationOps === 0) {
        this.lastAutomationExpiryMs = null
      }
    } else if (txOutcome.automationAction.kind === "active") {
      const latest = txOutcome.automationAction.latestExpiry
      this.lastAutomationExpiryMs = this.lastAutomationExpiryMs === null
        ? latest
        : Math.max(this.lastAutomationExpiryMs, latest)
    }

    if (txOutcome.scheduledAlarmMs !== null) {
      this.recordCommittedAlarm(txOutcome.scheduledAlarmMs, startAlarmEpoch)
    }

    const canSafelyDeleteAll = () =>
      this.mutationEpoch === startEpoch
      && this.activeAutomationOps === 0
      && this.hydratePromise === null
      && !this.hasPendingFixedFlush()
      && this.cachedState === null

    // Re-check all concurrency guards BEFORE deleteAlarm() AND AGAIN immediately
    // BEFORE deleteAll() so a concurrent `/check`, `/check-automation`, or cold
    // hydration can never have its state or alarm wiped.
    if (txOutcome.shouldDeleteAll && canSafelyDeleteAll()) {
      await this.ctx.storage.deleteAlarm()
      this.alarmInvalidationEpoch += 1
      this.scheduledAlarmMs = null
      if (canSafelyDeleteAll()) {
        await this.ctx.storage.deleteAll()
        if (this.mutationEpoch === startEpoch && this.hydratePromise === null) {
          this.scheduledAlarmMs = null
          this.stateLoaded = true
        }
      } else {
        // A concurrent request arrived while deleteAlarm() was suspended:
        // abort deleteAll() and restore any cleanup alarm deleteAlarm() cleared.
        const restoreAlarmEpoch = this.alarmInvalidationEpoch
        if (this.cachedState !== null) {
          this.scheduleFlush()
          if (this.cachedState.windowEnd !== undefined) {
            const committed = await this.scheduleCleanupAlarmInStorage(
              this.ctx.storage,
              this.cachedState.windowEnd,
            )
            this.recordCommittedAlarm(committed, restoreAlarmEpoch)
          }
        }
        if (this.lastAutomationExpiryMs !== null && this.lastAutomationExpiryMs > Date.now()) {
          const committed = await this.scheduleCleanupAlarmInStorage(
            this.ctx.storage,
            this.lastAutomationExpiryMs,
          )
          this.recordCommittedAlarm(committed, restoreAlarmEpoch)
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

    if (url.pathname === "/check-sharded" && request.method === "POST") {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return new Response("invalid json", { status: 400 })
      }
      const { scope, key, windowMs, max } = (body ?? {}) as {
        scope?: unknown
        key?: unknown
        windowMs?: unknown
        max?: unknown
      }
      if (
        typeof scope !== "string" || scope.length === 0 ||
        typeof key !== "string" || key.length === 0 ||
        !isPositiveFiniteNumber(windowMs) || !isShardedFixedWindow(windowMs, scope) ||
        !isPositiveFiniteNumber(max)
      ) {
        return new Response("invalid sharded rate limit request", { status: 400 })
      }
      return Response.json(this.shardedStore.check(scope, key, windowMs, max))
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
      const alarmEpoch = this.alarmInvalidationEpoch
      const outcome = await this.ctx.storage.transaction(async (transaction) => {
        const now = Date.now()
        const timestamps = (await transaction.get<number[]>(AUTOMATION_KEY)) ?? []
        const day = timestamps.filter((time) => time > now - AUTOMATION_DAY_MS)
        const recentHour = day.filter((time) => time > now - AUTOMATION_HOUR_MS)
        const configured = period === "hour" ? recentHour : day
        let retryMs = 0
        if (recentHour.length >= AUTOMATION_PERMISSION_LIMITS.hour) retryMs = recentHour[recentHour.length - AUTOMATION_PERMISSION_LIMITS.hour]! + AUTOMATION_HOUR_MS - now
        if (configured.length >= max) retryMs = Math.max(retryMs, configured[configured.length - max]! + (period === "hour" ? AUTOMATION_HOUR_MS : AUTOMATION_DAY_MS) - now)
        if (retryMs > 0) {
          return {
            result: { allowed: false, retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)) } as RateLimitResult,
            committedAlarmMs: null as number | null,
            expiresAtMs: null as number | null,
          }
        }
        day.push(now)
        const expiresAtMs = now + AUTOMATION_DAY_MS
        await transaction.put(AUTOMATION_KEY, day)
        const committedAlarmMs = await this.scheduleCleanupAlarmInStorage(transaction, expiresAtMs)
        return {
          result: { allowed: true } as RateLimitResult,
          committedAlarmMs,
          expiresAtMs,
        }
      })

      // Apply in-memory cache updates strictly AFTER transaction commit.
      if (outcome.expiresAtMs !== null) {
        this.mutationEpoch += 1
        this.lastAutomationExpiryMs = this.lastAutomationExpiryMs === null
          ? outcome.expiresAtMs
          : Math.max(this.lastAutomationExpiryMs, outcome.expiresAtMs)
        if (this.alarmInvalidationEpoch !== alarmEpoch) {
          // A concurrent alarm() invalidated/deleted the storage alarm while
          // this transaction was open; best-effort restore the 24h cleanup
          // alarm while activeAutomationOps >= 1 prevents any new deleteAll()
          // without turning an already-committed quota admission into a 500.
          const restoreEpoch = this.alarmInvalidationEpoch
          try {
            const restored = await this.scheduleCleanupAlarmInStorage(
              this.ctx.storage,
              outcome.expiresAtMs,
            )
            this.recordCommittedAlarm(restored, restoreEpoch)
          } catch {
            // Quota admission is already durable; next check/alarm will reschedule.
          }
        } else if (outcome.committedAlarmMs !== null) {
          this.recordCommittedAlarm(outcome.committedAlarmMs, alarmEpoch)
        }
      }
      return outcome.result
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
      } else if (this.dirtyState && !this.flushPromise) {
        // Retry persistence after a prior transient storage.put failure.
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

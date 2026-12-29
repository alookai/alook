import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  BOT_WAKE_GATE_GUARD_RULES,
  BOT_WAKE_SITE_ALLOWLIST,
  scanBotWakeContracts,
} from "./bot-wake-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("Bot Wake, TYPING_START & Private-Inbox AST contract", () => {
  it("audits every live Bot wake, TYPING_START, and private-inbox call site with required guards", () => {
    const result = scanBotWakeContracts(REPO_ROOT)
    expect(result.violations).toEqual([])
    const expectedTotalSites = Object.values(BOT_WAKE_SITE_ALLOWLIST).reduce(
      (sum, entry) => sum + entry.count,
      0,
    )
    expect(result.observedSites.length).toBe(expectedTotalSites)
    expect(BOT_WAKE_GATE_GUARD_RULES.length).toBeGreaterThanOrEqual(16)
  })

  it("catches direct, aliased, destructured, bracket, var-bound, and string-URL fetch wake bypasses", () => {
    const result = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/channels/rogue-wake.ts",
        source: `
          import { Hono } from "hono"
          import { WS_EVENTS as W } from "@alook/shared"
          import { pushBotEventToMachine as sneakyPush, postMachinePath } from "../../services/bot-push"
          export const r = new Hono()
            .post("/:id/rogue", async (c: any, db: any, deps: any) => {
              const p = sneakyPush
              const { enqueuePrivateInboxEvent: enq } = queries.communityBotPrivateInbox
              const tasks = [{ kind: "bot-wake", messageId: "m1", botUserId: "b1" }]
              const evType = W["TYPING_START"]
              await p(c.env, "m1", { type: "agent:event" })
              await deps["pushBotEventToMachine"](c.env, "m1", { type: "agent:event" })
              await enq(db, {})
              await enqueueQueueTasks(c.env, tasks)
              await postMachinePath(c.env, "m1", "push", "agent:event", {})
              await wsDoFetch(c.env, "/community-machine/by-id/m1/forward-agent-wake", { method: "POST" })
              await stub.fetch("http://internal/room/typing", { method: "POST" })
              const typing = { type: evType, channelId: "c1", userId: "b1" }
              return c.json({ ok: true, typing })
            })
        `,
      },
      allowlist: {},
      gateRules: [],
    })
    expect(result.violations.map((v) => `${v.kind}:${v.key}`)).toEqual([
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#pushBotEventToMachine",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#pushBotEventToMachine",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#enqueuePrivateInboxEvent",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#enqueueQueueTasks:bot-wake",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#postMachinePath:push",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#direct-forward-agent-wake",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#room-typing-fetch",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#typing-start-emit",
    ])
  })

  it("fails RED on stale allowlist entries and extra unaudited calls inside an allowlisted scope", () => {
    const result = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/pages-interactive.ts",
        source: `
          import { Hono } from "hono"
          export const r = new Hono().post("/:id/send", requireHumanAuth(), async (c: any, db: any) => {
            await checkRateLimit(c.env, "k", "u1")
            const res = await resolveInteractivePage(c, db, { kind: "human", userId: "u1" })
            const bot = await resolvePageCreatorBot(db, res.access, "u1")
            await queries.communityBotPrivateInbox.enqueuePrivateInboxEvent(db, { botUserId: bot.id })
            await queries.communityBotPrivateInbox.enqueuePrivateInboxEvent(db, { botUserId: bot.id })
            return c.json({ ok: true })
          })
        `,
      },
      gateRules: [],
    })
    expect(result.violations.map((v) => `${v.kind}:${v.key}`)).toEqual(
      expect.arrayContaining([
        "extra-wake-site-in-scope:src/api/src/routes/pages-interactive.ts#POST /:id/send#enqueuePrivateInboxEvent",
        "stale-allowlist-entry:src/api/src/routes/pages-interactive.ts#POST /:id/send#dispatchBotWebhookDelivery",
      ]),
    )
  })

  it("scopes pathname branch guards independently and rejects stripped auth/attempt guards", () => {
    const strippedRoute = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/pages-interactive.ts",
        source: `
          import { Hono } from "hono"
          export const r = new Hono().post("/:id/send", async (c: any, db: any) => {
            const ev = await queries.communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {})
            await dispatchBotWebhookDelivery(db, c.env, ev.event)
            return c.json({ ok: true })
          })
        `,
      },
      gateRules: [],
    })
    expect(strippedRoute.violations.map((v) => v.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"call:requireHumanAuth"'),
        expect.stringContaining('"call:resolveInteractivePage"'),
        expect.stringContaining('"call:resolvePageCreatorBot"'),
      ]),
    )

    const branchLeak = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/ws-do/src/ws-durable/machine-control.ts",
        source: `
          export async function handleMachineControlFetch(context: any, request: Request, url: URL) {
            if (url.pathname === "/forward-agent-wake") {
              await broadcastWakeTyping(context)
            }
            if (url.pathname === "/forward-agent-wake-batch") {
              const attempted = 1
              if (attempted > 0) await broadcastWakeTyping(context)
            }
            return null
          }
        `,
      },
      gateRules: [],
    })
    expect(branchLeak.violations.map((v) => v.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"pos:attempted"'),
        expect.stringContaining('"call:readBoundedJsonRequest"'),
        expect.stringContaining('"call:parseAgentWakeBatchBody"'),
      ]),
    )

    const wakeTypingLeak = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/ws-do/src/ws-durable/machine-wake-typing.ts",
        source: `
          async function deliverWakeTyping(context: any) {
            const event = { type: "community:typing.start", channelId: "c1", userId: "b1" }
            await context.env.WS_DO.fetch("http://internal/room/typing", {
              method: "POST",
              body: JSON.stringify(event),
            })
          }
          async function emitStop(context: any) {
            await deliverWakeTyping(context)
          }
          export async function broadcastWakeTyping(context: any) {
            await deliverWakeTyping(context)
          }
          export async function rogueDirectDeliver(context: any) {
            await deliverWakeTyping(context)
          }
        `,
      },
    })
    expect(wakeTypingLeak.violations.map((v) => `${v.kind}:${v.key}`)).toEqual(
      expect.arrayContaining([
        "missing-wake-guard:src/ws-do/src/ws-durable/machine-wake-typing.ts#broadcastWakeTyping#deliverWakeTyping",
        "missing-wake-guard:src/ws-do/src/ws-durable/machine-wake-typing.ts#emitStop#deliverWakeTyping",
        "missing-wake-guard:src/ws-do/src/ws-durable/machine-wake-typing.ts#broadcastWakeTyping",
        "missing-wake-guard:src/ws-do/src/ws-durable/machine-wake-typing.ts#emitStop",
        "unaudited-wake-site:src/ws-do/src/ws-durable/machine-wake-typing.ts#rogueDirectDeliver#deliverWakeTyping",
      ]),
    )
    expect(
      wakeTypingLeak.violations.filter((v) => v.detail.includes('"call:resolveWakeTypingTargets"')),
    ).toHaveLength(2)
    expect(
      wakeTypingLeak.violations.filter((v) => v.detail.includes('"call:isTracked"')),
    ).toHaveLength(1)
    expect(
      wakeTypingLeak.violations.filter((v) => v.detail.includes('"arg:deliverWakeTyping:stop"')),
    ).toHaveLength(2)
  })

  it("rejects non-conditional guard reads (e.g. console.log) and missing options in PR #2952 gate functions", () => {
    const fakeCond = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/shared/src/community/bot-private-inbox-dispatch.ts",
        source: `
          function evaluateSurfaceAuthRow(row: any, botUserId: string, notifLookup: any) {
            const auth = evaluateResolvedAuthRow(row, botUserId, { includeCommunicationChecks: false })
            console.log(auth.resolved.canWrite, auth.resolved.channel.archived)
            const level = resolveEffectiveNotificationLevel(notifLookup, auth.resolved.channel)
            return level
          }
          async function canDispatchPagePrivateInboxEvent() {
            return true
          }
          export async function resyncBotPrivateInboxForBots(db: any, push: any) {
            await listPendingPrivateInboxEventsForBots(db, [])
            return dispatchBotPrivateInboxEventsBatch(db, push, [])
          }
        `,
      },
    })
    expect(fakeCond.violations.map((v) => v.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"opt:evaluateResolvedAuthRow:includeCommunicationChecks=true"'),
        expect.stringContaining('"cond:canWrite"'),
        expect.stringContaining('"cond:archived"'),
        expect.stringContaining('"call:notificationLevelAllowsMentions"'),
        expect.stringContaining('"call:resolvePageInteractiveAccess"'),
        expect.stringContaining('"call:resolvePageCreatorBot"'),
      ]),
    )

    const missingGate = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/ws-do/src/ws-durable/ws-actor-egress.ts",
        source: `export function unrelated() { return [] }`,
      },
    })
    expect(missingGate.violations).toEqual([
      expect.objectContaining({
        kind: "missing-gate-function",
        key: "src/ws-do/src/ws-durable/ws-actor-egress.ts#resolveWakeTypingTargets",
      }),
    ])
  })

  it("rejects falsy wildcard opt:*, non-conditional object/call returns, and indirect transport bypasses", () => {
    const falsyWildcard = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/schedule.ts",
        source: `
          async function resolveScheduleSourceMessageRef(db: any, row: any) {
            await resolveMessageTarget(db, "b1", { ref: "r" }, "bot", "communicate")
            return { a: row.archived }
          }
          async function requireScheduleEventCreator(row: any) {
            const access = evaluateKernelMessageSurfaceAccess(row, "b1", {
              checkCommunication: true,
              enforcePostingPolicy: false,
            })
            const noop = true ? access.value.channel.archived : null
            if (access.value.writeBlockedReason === "server_read_only") return noop
            return null
          }
        `,
      },
      allowlist: {},
    })
    expect(falsyWildcard.violations.map((v) => `${v.key}:${v.detail}`)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('resolveScheduleSourceMessageRef:Gate function "resolveScheduleSourceMessageRef"'),
        expect.stringContaining('"cond:archived"'),
        expect.stringContaining('"opt:evaluateKernelMessageSurfaceAccess:enforcePostingPolicy=*"'),
      ]),
    )
    expect(falsyWildcard.violations.filter((v) => v.detail.includes('"cond:archived"'))).toHaveLength(2)

    const indirectBypasses = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/channels/indirect-bypass.ts",
        source: `
          import { Hono } from "hono"
          import { postMachinePath, pushMachineManageCommand } from "../../services/bot-push"
          export const r = new Hono().post("/:id/bypass", async (c: any, client: any, stub: any) => {
            const pm = postMachinePath
            const suffix = "push"
            const { wsDoFetch: wf } = client
            const eq = enqueueQueueTasks
            const kind = "bot-wake"
            const type = WS_EVENTS.TYPING_START
            const req = new Request("http://internal/room/typing?x=1", { method: "POST" })
            await pm(c.env, "m1", suffix, "agent:event", {})
            await pushMachineManageCommand(c.env, "m1", "push?v=1", "agent:event", {})
            await wf(c.env, "/community-machine/by-id/m1/push?x=1", { method: "POST" })
            await eq(c.env, [{ kind }])
            await stub.fetch(req)
            return c.json({ type })
          })
        `,
      },
      allowlist: {},
      gateRules: [],
    })
    expect(indirectBypasses.violations.map((v) => `${v.kind}:${v.key}`)).toEqual([
      "unaudited-wake-site:src/api/src/routes/channels/indirect-bypass.ts#POST /:id/bypass#postMachinePath:push",
      "unaudited-wake-site:src/api/src/routes/channels/indirect-bypass.ts#POST /:id/bypass#postMachinePath:push",
      "unaudited-wake-site:src/api/src/routes/channels/indirect-bypass.ts#POST /:id/bypass#direct-machine-push",
      "unaudited-wake-site:src/api/src/routes/channels/indirect-bypass.ts#POST /:id/bypass#enqueueQueueTasks:bot-wake",
      "unaudited-wake-site:src/api/src/routes/channels/indirect-bypass.ts#POST /:id/bypass#room-typing-fetch",
      "unaudited-wake-site:src/api/src/routes/channels/indirect-bypass.ts#POST /:id/bypass#typing-start-emit",
    ])
  })

  it("blocks chained Hono route bleed-through, Boolean() non-cond, else-branch leak, and URL/queue bypasses", () => {
    const chainedBleed = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/pages-interactive.ts",
        source: `
          import { Hono } from "hono"
          export const r = new Hono()
            .get("/:id/state", requireHumanAuth(), async (c: any, db: any) => {
              await checkRateLimit(c.env, "k", "u1")
              const res = await resolveInteractivePage(c, db, { kind: "human", userId: "u1" })
              await resolvePageCreatorBot(db, res.access, "u1")
              return c.json({ ok: true })
            })
            .post("/:id/send", async (c: any, db: any) => {
              const ev = await queries.communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {})
              await dispatchBotWebhookDelivery(db, c.env, ev.event)
              return c.json({ ok: true })
            })
        `,
      },
      gateRules: [],
    })
    expect(chainedBleed.violations.map((v) => v.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"call:requireHumanAuth"'),
        expect.stringContaining('"call:checkRateLimit"'),
        expect.stringContaining('"call:resolveInteractivePage"'),
        expect.stringContaining('"call:resolvePageCreatorBot"'),
      ]),
    )

    const booleanAndElse = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/schedule.ts",
        source: `
          async function resolveScheduleSourceMessageRef(db: any, row: any) {
            await resolveMessageTarget(db, "b1", { ref: "r" }, "bot", "communicate")
            console.log(Boolean(row.archived))
            const noop = Boolean(row.archived)
            return noop
          }
        `,
      },
      allowlist: {},
      gateRules: [
        {
          file: "src/api/src/routes/schedule.ts",
          fnName: "resolveScheduleSourceMessageRef",
          requiredGuards: ["arg:resolveMessageTarget:communicate", "cond:archived"],
        },
      ],
    })
    expect(booleanAndElse.violations.map((v) => v.detail)).toEqual([
      expect.stringContaining('"cond:archived"'),
    ])

    const elseBranch = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/ws-do/src/ws-durable/machine-control.ts",
        source: `
          export async function handleMachineControlFetch(context: any, url: URL) {
            if (url.pathname === "/forward-agent-wake") {
              return null
            } else {
              await broadcastWakeTyping(context, [])
            }
            return null
          }
        `,
      },
      allowlist: {},
      gateRules: [],
    })
    expect(elseBranch.violations.map((v) => `${v.kind}:${v.key}`)).toEqual([
      "unaudited-wake-site:src/ws-do/src/ws-durable/machine-control.ts#handleMachineControlFetch#broadcastWakeTyping",
    ])

    const p2Bypasses = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/channels/p2-bypass.ts",
        source: `
          import { Hono } from "hono"
          export const r = new Hono().post("/:id/p2", async (c: any, stub: any) => {
            const { fetch: doFetch } = stub
            const u = new URL("http://internal/room/typing?x=1")
            await doFetch(new Request(u, { method: "POST" }))
            await stub["fetch"](new URL("http://internal/push?y=2"))
            await c.env.TASK_QUEUE.send({ kind: "bot-wake", messageId: "m1", botUserId: "b1" })
            await c.env.TASK_QUEUE.sendBatch([{ body: { kind: "bot-wake", messageId: "m2", botUserId: "b2" } }])
            const ev = { type: "community:" + "typing.start", channelId: "c1" }
            return c.json(ev)
          })
        `,
      },
      allowlist: {},
      gateRules: [],
    })
    expect(p2Bypasses.violations.map((v) => `${v.kind}:${v.key}`)).toEqual([
      "unaudited-wake-site:src/api/src/routes/channels/p2-bypass.ts#POST /:id/p2#room-typing-fetch",
      "unaudited-wake-site:src/api/src/routes/channels/p2-bypass.ts#POST /:id/p2#direct-machine-push",
      "unaudited-wake-site:src/api/src/routes/channels/p2-bypass.ts#POST /:id/p2#enqueueQueueTasks:bot-wake",
      "unaudited-wake-site:src/api/src/routes/channels/p2-bypass.ts#POST /:id/p2#enqueueQueueTasks:bot-wake",
      "unaudited-wake-site:src/api/src/routes/channels/p2-bypass.ts#POST /:id/p2#typing-start-emit",
    ])
  })

  it("enforces private-inbox/schedule/dispatcher linkage and blocks wrapper + 2-arg URL bypasses", () => {
    const strippedPrivateInbox = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/shared/src/community/bot-private-inbox-dispatch.ts",
        source: `
          function evaluateSurfaceAuthRow(row: any, botUserId: string, notifLookup: any) {
            const auth = evaluateResolvedAuthRow(row, botUserId, { includeCommunicationChecks: true })
            if (!auth.ok || !auth.resolved.canWrite || auth.resolved.channel.archived) return null
            const lvl = resolveEffectiveNotificationLevel(notifLookup, auth.resolved.channel)
            if (!notificationLevelAllowsMentions(lvl)) return null
            return { canRead: true }
          }
          async function canDispatchPagePrivateInboxEvent(db: any, ev: any) {
            const access = await resolvePageInteractiveAccess(db, ev.sourceId, { kind: "human", userId: "u1" })
            return Boolean(await resolvePageCreatorBot(db, access, "u1"))
          }
          async function fetchSurfacesBatch() { return new Map() }
          async function dispatchPrivateInboxCore() { return [] }
        `,
      },
      allowlist: {},
    })
    expect(strippedPrivateInbox.violations.map((v) => `${v.kind}:${v.key}:${v.detail}`)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("missing-wake-guard:src/shared/src/community/bot-private-inbox-dispatch.ts#"
          + 'fetchSurfacesBatch:Gate function "fetchSurfacesBatch"'),
        expect.stringContaining('"call:loadNotificationSettingLookupsForUsers"'),
        expect.stringContaining('"call:evaluateSurfaceAuthRow"'),
        expect.stringContaining("missing-wake-guard:src/shared/src/community/bot-private-inbox-dispatch.ts#"
          + 'dispatchPrivateInboxCore:Gate function "dispatchPrivateInboxCore"'),
        expect.stringContaining('"call:loadBotWakeContexts"'),
        expect.stringContaining('"call:fetchSurfacesBatch"'),
        expect.stringContaining('"call:canDispatchPagePrivateInboxEvent"'),
        expect.stringContaining('"cmp:state=ready"'),
        expect.stringContaining('"cond:canRead"'),
      ]),
    )

    const wrapperAndTwoArgUrl = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/ws-do/src/routes/rogue-machine-push.ts",
        source: `
          import {
            dispatchMachineCommandRoute,
            fanOutStrictGatedMachineCommand,
            forwardMachineCommand,
          } from "./machine-command-forwarding"
          export async function handleRogue(ctx: any, stub: any) {
            await forwardMachineCommand(ctx.env, "m1", "/push", "{}")
            await dispatchMachineCommandRoute(ctx, { destination: "/push", parseFrame: () => ({}) })
            await fanOutStrictGatedMachineCommand(ctx.env, ["d1"], "/push-batch", {})
            await stub.fetch(new URL("/push", "http://internal"))
            return null
          }
        `,
      },
      allowlist: {},
      gateRules: [],
    })
    expect(wrapperAndTwoArgUrl.violations.map((v) => `${v.kind}:${v.key}`)).toEqual([
      "unaudited-wake-site:src/ws-do/src/routes/rogue-machine-push.ts#handleRogue#direct-machine-push",
      "unaudited-wake-site:src/ws-do/src/routes/rogue-machine-push.ts#handleRogue#direct-machine-push",
      "unaudited-wake-site:src/ws-do/src/routes/rogue-machine-push.ts#handleRogue#direct-machine-push",
      "unaudited-wake-site:src/ws-do/src/routes/rogue-machine-push.ts#handleRogue#direct-machine-push",
    ])

    const strippedScheduleRoutes = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/schedule.ts",
        source: `
          import { Hono } from "hono"
          export const scheduleRoutes = new Hono()
            .post("/events", async (c: any, db: any) => {
              await queries.communitySchedule.createScheduleEvent(db, {})
              return c.json({ ok: true })
            })
            .patch("/events/:id", async (c: any, db: any) => {
              await queries.communitySchedule.updateScheduleEvent(db, "o1", "e1", {})
              return c.json({ ok: true })
            })
        `,
      },
      gateRules: [],
    })
    expect(strippedScheduleRoutes.violations.map((v) => `${v.kind}:${v.key}:${v.detail}`)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('missing-wake-guard:src/api/src/routes/schedule.ts#POST /events#createScheduleEvent:'),
        expect.stringContaining('"call:requireCommunityActor"'),
        expect.stringContaining('"call:resolveScheduleSourceMessageRef"'),
        expect.stringContaining(
          'missing-wake-guard:src/api/src/routes/schedule.ts#PATCH /events/:id#updateScheduleEvent:',
        ),
        expect.stringContaining('"call:requireScheduleEventCreator"'),
      ]),
    )

    const strippedHandle = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/services/message-dispatcher.ts",
        source: `
          function createCommittedMessageDispatchHandle() { return {} }
        `,
      },
      allowlist: {},
      gateRules: BOT_WAKE_GATE_GUARD_RULES.filter((r) => r.fnName === "createCommittedMessageDispatchHandle"),
    })
    expect(strippedHandle.violations.map((v) => `${v.kind}:${v.key}:${v.detail}`)).toEqual([
      expect.stringContaining(
        'missing-wake-guard:src/api/src/services/message-dispatcher.ts#createCommittedMessageDispatchHandle:',
      ),
    ])
  })
})

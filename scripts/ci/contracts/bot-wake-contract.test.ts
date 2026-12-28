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
    expect(BOT_WAKE_GATE_GUARD_RULES.length).toBeGreaterThanOrEqual(5)
  })

  it("fails RED when an unaudited Bot wake, TYPING_START, private-inbox, or direct forward call is introduced", () => {
    const result = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/api/src/routes/channels/rogue-wake.ts",
        source: `
          import { Hono } from "hono"
          import { pushBotEventToMachine as sneakyPush } from "../../services/bot-push"
          import { dispatchBotWebhookDelivery } from "../../services/bot-webhook-crypto"
          export const r = new Hono()
            .post("/:id/rogue", async (c: any, db: any) => {
              await sneakyPush(c.env, "m1", { type: "agent:event" })
              await queries.communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {})
              await dispatchBotWebhookDelivery(db, c.env, {})
              await enqueueQueueTasks(c.env, [{ kind: "bot-wake", messageId: "m1", botUserId: "b1" }])
              await wsDoFetch(c.env, "/community-machine/by-id/m1/forward-agent-wake", { method: "POST" })
              const typing = { type: WS_EVENTS.TYPING_START, channelId: "c1", userId: "b1" }
              await stub.fetch(
                new Request("http://internal/room/typing", { method: "POST", body: JSON.stringify(typing) }),
              )
              return c.json({ ok: true })
            })
        `,
      },
      allowlist: {},
      gateRules: [],
    })
    expect(result.violations.map((v) => `${v.kind}:${v.key}`)).toEqual([
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#pushBotEventToMachine",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#enqueuePrivateInboxEvent",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#dispatchBotWebhookDelivery",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#enqueueQueueTasks:bot-wake",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#direct-forward-agent-wake",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#typing-start-emit",
      "unaudited-wake-site:src/api/src/routes/channels/rogue-wake.ts#POST /:id/rogue#room-typing-fetch",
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

  it("fails RED when a required auth, readiness, or positive-attempt guard is stripped from a wake site", () => {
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
    expect(strippedRoute.violations.filter((v) => v.kind === "missing-wake-guard").length).toBeGreaterThanOrEqual(4)
    expect(strippedRoute.violations.map((v) => v.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("call requireHumanAuth()"),
        expect.stringContaining("call resolveInteractivePage()"),
        expect.stringContaining("call resolvePageCreatorBot()"),
      ]),
    )

    const strippedAttemptGuard = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/ws-do/src/ws-durable/machine-control.ts",
        source: `
          export async function broadcastWakeTyping(context: any, commands: any[]) {
            const event = { type: "community:typing.start", channelId: "c1", userId: "b1" }
            await context.env.WS_DO.fetch(
              new Request("http://internal/room/typing", { method: "POST", body: JSON.stringify(event) }),
            )
          }
          export async function handleMachineControlFetch(context: any, request: Request, url: URL) {
            if (url.pathname === "/forward-agent-wake") {
              await broadcastWakeTyping(context, [])
            }
            if (url.pathname === "/forward-agent-wake-batch") {
              await broadcastWakeTyping(context, [])
            }
            return null
          }
        `,
      },
      gateRules: [],
    })
    expect(strippedAttemptGuard.violations.map((v) => v.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("call resolveWakeTypingTargets()"),
        expect.stringContaining("guard if (attempted > 0)"),
        expect.stringContaining("call parseAgentWakeBatchBody()"),
      ]),
    )
  })

  it("fails RED when a critical gate function drops a mute/write/hidden-bot guard or disappears", () => {
    const strippedGate = scanBotWakeContracts(REPO_ROOT, {
      singleFileOverride: {
        file: "src/ws-do/src/ws-durable/typing-fanout.ts",
        source: `
          async function authorizeTypingSender(context: any, senderUserId: string, channelId: string) {
            return true
          }
          async function fanOutClientTyping(context: any, senderUserId: string, channelId: string, event: unknown) {
            const normalized = normalizeBrowserPayload(context, event)
            if (!normalized.ok) return
            if (!await authorizeTypingSender(context, senderUserId, channelId)) return
            await stub.fetch(new Request("http://internal/room/typing", { method: "POST" }))
          }
          export function handleClientTypingStart(context: any, state: any) {
            const event = { type: WS_EVENTS.TYPING_START, channelId: "c1", userId: state.userId }
            return serializeTypingFanOut(context, state.userId, "c1", "start", () =>
              fanOutClientTyping(context, state.userId, "c1", event),
            )
          }
        `,
      },
    })
    expect(strippedGate.violations.map((v) => v.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("call resolveAndAuthorize()"),
        expect.stringContaining("read .canWrite"),
        expect.stringContaining("call isThreadParticipant()"),
        expect.stringContaining("read .dmAreFriends"),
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
})

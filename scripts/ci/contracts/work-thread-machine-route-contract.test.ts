import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  PROXY_ROUTE_TABLE,
  type ProxyRouteSpec,
} from "../../../src/daemon/src/credentials/route-policy"
import {
  APPROVED_WORK_THREAD_POST_ROUTES,
  crossCheckApiAndRoutePolicy,
  scanAllWorkThreadApiRoutes,
  validateAuthMiddlewareAst,
  validateBotWebhookMutationsAst,
  validateUsersNotificationsAst,
} from "./work-thread-machine-route-contract"

const ROOT = resolve(import.meta.dirname, "../../..")

describe("work_thread_machine route security contract", () => {
  it("enforces fail-closed requireCommunityActor and complete isAgentActor classification in auth.ts", () => {
    const authSource = readFileSync(resolve(ROOT, "src/api/src/middleware/auth.ts"), "utf8")
    expect(validateAuthMiddlewareAst(authSource)).toEqual([])
  })

  it("enforces defense-in-depth guards in bot-webhook-mutations.ts and users/notifications.ts", () => {
    const webhookMutationsSource = readFileSync(
      resolve(ROOT, "src/api/src/services/bot-webhook-mutations.ts"),
      "utf8",
    )
    const notificationsSource = readFileSync(
      resolve(ROOT, "src/api/src/routes/users/notifications.ts"),
      "utf8",
    )
    expect(validateBotWebhookMutationsAst(webhookMutationsSource)).toEqual([])
    expect(validateUsersNotificationsAst(notificationsSource)).toEqual([])
  })

  it("forbids sensitive routes and enforces exact bidirectional parity between API allowWorkThreadMachine routes and daemon route-policy.ts", () => {
    const apiRoutes = scanAllWorkThreadApiRoutes(ROOT)
    const report = crossCheckApiAndRoutePolicy(apiRoutes, PROXY_ROUTE_TABLE)
    expect(report.violations).toEqual([])
    expect(report.pairs.length).toBeGreaterThanOrEqual(27)
    expect(
      report.pairs
        .filter((pair) => pair.apiKey.startsWith("POST "))
        .map((pair) => pair.apiKey)
        .sort(),
    ).toEqual(Object.keys(APPROVED_WORK_THREAD_POST_ROUTES).sort())
  })

  it("self-test (a): catches blanket GET method bypasses or removed guards in auth.ts", () => {
    const blanketGetBypass = `
      export function isAgentActor(actor: { kind: string }) {
        return actor.kind === "bot" || actor.kind === "work_thread_machine"
      }
      export function requireCommunityActor(options: { allowWorkThreadMachine?: boolean } = {}) {
        return async (c: any, next: any) => {
          if (isMachineKeyBearer(c.req.raw.headers.get("Authorization"))) {
            if (!options.allowWorkThreadMachine && c.req.method !== "GET") {
              return Response.json({ error: "forbidden" }, { status: 403 })
            }
            await next()
          }
        }
      }
    `
    const blanketViolations = validateAuthMiddlewareAst(blanketGetBypass, "synthetic/auth-blanket-get.ts")
    expect(blanketViolations.some((v) => v.includes("must not inspect HTTP .method"))).toBe(true)
    expect(blanketViolations.some((v) => v.includes("fail-closed guard condition must be strictly"))).toBe(true)

    const hoistedMethodBypass = `
      export function isAgentActor(actor: { kind: string }) {
        return actor.kind === "bot" || actor.kind === "work_thread_machine"
      }
      export function requireCommunityActor(options: { allowWorkThreadMachine?: boolean } = {}) {
        return async (c: any, next: any) => {
          const request = c.req.raw
          const isRead = request["method"] === "GET"
          if (isMachineKeyBearer(request.headers.get("Authorization"))) {
            if (!options.allowWorkThreadMachine && !isRead) {
              return Response.json({ error: "forbidden" }, { status: 403 })
            }
            await next()
          }
        }
      }
    `
    const hoistedViolations = validateAuthMiddlewareAst(hoistedMethodBypass, "synthetic/auth-hoisted.ts")
    expect(hoistedViolations.some((v) => v.includes('must not inspect HTTP ["method"]'))).toBe(true)
    expect(hoistedViolations.some((v) => v.includes("fail-closed guard condition must be strictly"))).toBe(true)

    const missingGuard = `
      export function isAgentActor(actor: { kind: string }) {
        return actor.kind === "bot"
      }
      export function requireCommunityActor(options: { allowWorkThreadMachine?: boolean } = {}) {
        return async (c: any, next: any) => {
          if (isMachineKeyBearer(c.req.raw.headers.get("Authorization"))) {
            await resolveWorkThreadMachineActor(c.env.DB)
            await next()
          }
        }
      }
    `
    const missingViolations = validateAuthMiddlewareAst(missingGuard, "synthetic/auth-missing.ts")
    expect(missingViolations.some((v) => v.includes("must start with an explicit fail-closed"))).toBe(true)
    expect(missingViolations.some((v) => v.includes("isAgentActor must classify both"))).toBe(true)
  })

  it("self-test (b): catches allowWorkThreadMachine in bots/webhooks.ts, router .use(), aliased mutations, and dropped defense-in-depth guards", () => {
    const poisonedWebhooks = `
      import { Hono } from "hono"
      import { requireCommunityActor as requireActor } from "../../middleware/auth"
      export const botsWebhookRoutes = new Hono()
      botsWebhookRoutes.get("/:id/webhooks", requireActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
    `
    const poisonedCoreUse = `
      import { Hono } from "hono"
      import * as auth from "../../middleware/auth"
      export const botsCoreRoutes = new Hono()
        .use("*", auth.requireCommunityActor({ allowWorkThreadMachine: true }))
        .delete("/:id", auth.requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
    `
    const routes = scanAllWorkThreadApiRoutes(ROOT, {
      "src/api/src/routes/bots/webhooks.ts": poisonedWebhooks,
      "src/api/src/routes/bots/core.ts": poisonedCoreUse,
    })
    const report = crossCheckApiAndRoutePolicy(routes, PROXY_ROUTE_TABLE)
    expect(
      report.violations.some((v) => v.includes("src/api/src/routes/bots/webhooks.ts: sensitive denylisted route file")),
    ).toBe(true)
    expect(report.violations.some((v) => v.includes("src/api/src/routes/bots/core.ts: router-level .use"))).toBe(true)
    expect(
      report.violations.some((v) =>
        v.includes('non-GET route "DELETE /api/community/bots/:id" is not in APPROVED_WORK_THREAD_POST_ROUTES'),
      ),
    ).toBe(true)

    const droppedTriggerGuard = `
      export async function resolveBotTriggerTarget(db: any, actor: any, rawBotId: string) {
        const bot = await queries.communityBot.getBotOwnedBy(db, rawBotId, actor.userId)
        return bot ? { ok: true, ownerUserId: actor.userId, botId: rawBotId, bot } : { ok: false, status: 404, error: "not found" }
      }
    `
    expect(validateBotWebhookMutationsAst(droppedTriggerGuard)).toEqual([
      'src/api/src/services/bot-webhook-mutations.ts: resolveBotTriggerTarget must explicitly reject actor.kind === "work_thread_machine" with status 403',
    ])

    const droppedNotificationsGuard = `
      import { Hono } from "hono"
      export const usersNotificationsRoutes = new Hono()
        .get("/me/notifications", requireCommunityActor(), async (c: any) => {
          const settings = await queries.communityNotificationSetting.getSettings(c.env.DB, "u1")
          return c.json(settings, 200)
        })
    `
    expect(validateUsersNotificationsAst(droppedNotificationsGuard)).toEqual([
      "src/api/src/routes/users/notifications.ts: GET /me/notifications must gate unscoped settings listing with isAgentActor(...) returning 403",
    ])
  })

  it("self-test (c): catches bidirectional drift between API allowWorkThreadMachine routes and daemon route-policy.ts", () => {
    const extraApiRoute = `
      import { Hono } from "hono"
      import { requireCommunityActor } from "../middleware/auth"
      export const pagesRoutes = new Hono()
        .get("/", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
        .get("/:id/doc", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
        .get("/:id/share", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
    `
    const extraReport = crossCheckApiAndRoutePolicy(
      scanAllWorkThreadApiRoutes(ROOT, { "src/api/src/routes/pages.ts": extraApiRoute }),
      PROXY_ROUTE_TABLE,
    )
    expect(
      extraReport.violations.some((v) =>
        v.includes('API allowlist -> route-policy mismatch: "GET /api/community/pages/:id/share"'),
      ),
    ).toBe(true)

    const poisonedPolicyTable: readonly ProxyRouteSpec[] = [
      ...PROXY_ROUTE_TABLE,
      {
        id: "synthetic.unmapped.read",
        methods: ["GET"],
        pattern: /^\/api\/community\/synthetic-unmapped$/,
        capability: "read",
        auditOperation: null,
        cloneReadAllowed: true,
        locality: { kind: "cloud_only" },
      },
    ]
    const missingApiReport = crossCheckApiAndRoutePolicy(scanAllWorkThreadApiRoutes(ROOT), poisonedPolicyTable)
    expect(
      missingApiReport.violations.some((v) =>
        v.includes('route-policy -> API allowlist mismatch: GET "synthetic.unmapped.read"'),
      ),
    ).toBe(true)
  })
})

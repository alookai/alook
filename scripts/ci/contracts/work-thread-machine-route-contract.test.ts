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
    const webhookMutationsSource = readFileSync(resolve(ROOT, "src/api/src/services/bot-webhook-mutations.ts"), "utf8")
    const notificationsSource = readFileSync(resolve(ROOT, "src/api/src/routes/users/notifications.ts"), "utf8")
    expect(validateBotWebhookMutationsAst(webhookMutationsSource)).toEqual([])
    expect(validateUsersNotificationsAst(notificationsSource)).toEqual([])
  })

  it("forbids sensitive routes and enforces exact bidirectional parity between API allowWorkThreadMachine routes and daemon route-policy.ts", () => {
    const apiRoutes = scanAllWorkThreadApiRoutes(ROOT)
    const report = crossCheckApiAndRoutePolicy(apiRoutes, PROXY_ROUTE_TABLE)
    expect(report.violations).toEqual([])
    expect(report.pairs.length).toBe(41)
    expect(
      report.pairs.filter((pair) => !pair.apiKey.startsWith("GET ")).map((pair) => pair.apiKey).sort(),
    ).toEqual(Object.keys(APPROVED_WORK_THREAD_POST_ROUTES).sort())
  })

  it("self-test (a): catches method bypasses, destructuring, default-arg flips, conditional 403s, and else-branch leaks in auth.ts", () => {
    const validIsAgent = `export function isAgentActor(a: { kind: string }) { return a.kind === "bot" || a.kind === "work_thread_machine" }`

    const blanketViolations = validateAuthMiddlewareAst(`
      ${validIsAgent}
      export function requireCommunityActor(options: { allowWorkThreadMachine?: boolean } = {}) {
        return async (c: any, next: any) => {
          if (isMachineKeyBearer(c.req.raw.headers.get("Authorization"))) {
            if (!options.allowWorkThreadMachine && c.req.method !== "GET") return Response.json({ error: "forbidden" }, { status: 403 })
            await next()
          }
        }
      }
    `, "synthetic/auth-blanket.ts")
    expect(blanketViolations.some((v) => v.includes("must not inspect HTTP .method"))).toBe(true)
    expect(blanketViolations.some((v) => v.includes("fail-closed guard condition must be strictly"))).toBe(true)

    const hoistedAndNestedViolations = validateAuthMiddlewareAst(`
      ${validIsAgent}
      export function requireCommunityActor(options: { allowWorkThreadMachine?: boolean } = { allowWorkThreadMachine: true }) {
        return async (c: any, next: any) => {
          const { method: reqMethod } = c.req.raw
          const m = c.req.raw["method"]
          if (isMachineKeyBearer(c.req.raw.headers.get("Authorization"))) {
            if (!options.allowWorkThreadMachine) {
              if (reqMethod !== "POST" && m !== "POST") return Response.json({ error: "forbidden" }, { status: 403 })
            }
            await next()
          } else {
            c.set("actor", { kind: "work_thread_machine" })
          }
        }
      }
    `, "synthetic/auth-subtle.ts")
    expect(hoistedAndNestedViolations.some((v) => v.includes("default options must not enable allowWorkThreadMachine"))).toBe(true)
    expect(hoistedAndNestedViolations.some((v) => v.includes('must not destructure HTTP "method"'))).toBe(true)
    expect(hoistedAndNestedViolations.some((v) => v.includes('must not inspect HTTP ["method"]'))).toBe(true)
    expect(hoistedAndNestedViolations.some((v) => v.includes("must unconditionally return HTTP 403"))).toBe(true)
    expect(hoistedAndNestedViolations.some((v) => v.includes('must only be constructed inside the guarded isMachineKeyBearer branch'))).toBe(true)

    const missingViolations = validateAuthMiddlewareAst(`
      export function isAgentActor(a: { kind: string }) { return a.kind === "bot" }
      export function requireCommunityActor(options: { allowWorkThreadMachine?: boolean } = {}) {
        return async (c: any, next: any) => {
          if (isMachineKeyBearer(c.req.raw.headers.get("Authorization"))) { await resolveWorkThreadMachineActor(c.env.DB); await next() }
        }
      }
    `, "synthetic/auth-missing.ts")
    expect(missingViolations.some((v) => v.includes("must start with an explicit fail-closed"))).toBe(true)
    expect(missingViolations.some((v) => v.includes("isAgentActor must classify both"))).toBe(true)
  })

  it("self-test (b): catches sensitive routes, app.ts .use(), spread .on(), computed/getter options, and weakened defense-in-depth guards", () => {
    const appSource = readFileSync(resolve(ROOT, "src/api/src/app.ts"), "utf8")
    const poisonedApp = appSource.replace(
      'import { communityResponseMiddleware } from "./middleware/community-contract"',
      'import { requireCommunityActor } from "./middleware/auth"\nimport { communityResponseMiddleware } from "./middleware/community-contract"',
    ).replace(
      '.use("/community/*", communityResponseMiddleware)',
      '.use("/community/*", communityResponseMiddleware)\n  .use("/community/*", requireCommunityActor({ allowWorkThreadMachine: true }))',
    )
    const poisonedWebhooks = `
      import { Hono } from "hono"
      import { requireCommunityActor as requireActor } from "../../middleware/auth"
      export const botsWebhookRoutes = new Hono()
      botsWebhookRoutes.get("/:id/webhooks", requireActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
    `
    const poisonedCore = `
      import { Hono } from "hono"
      import * as auth from "../../middleware/auth"
      const extraMethods = ["POST"]
      export const botsCoreRoutes = new Hono()
        .use("*", auth.requireCommunityActor({ ["allowWorkThreadMachine"]: true }))
        .delete("/:id", auth.requireCommunityActor({ get allowWorkThreadMachine() { return true } }), async (c: any) => c.json({}, 200))
        .on([...extraMethods], "/spread", auth.requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
    `
    const report = crossCheckApiAndRoutePolicy(
      scanAllWorkThreadApiRoutes(ROOT, {
        "src/api/src/app.ts": poisonedApp,
        "src/api/src/routes/bots/webhooks.ts": poisonedWebhooks,
        "src/api/src/routes/bots/core.ts": poisonedCore,
      }),
      PROXY_ROUTE_TABLE,
    )
    expect(report.violations.some((v) => v.includes('src/api/src/app.ts: router-level .use("/community/*"'))).toBe(true)
    expect(report.violations.some((v) => v.includes("src/api/src/routes/bots/webhooks.ts: sensitive denylisted route file"))).toBe(true)
    expect(report.violations.some((v) => v.includes('src/api/src/routes/bots/core.ts: router-level .use("*"'))).toBe(true)
    expect(report.violations.some((v) => v.includes("accessor/method property in requireCommunityActor options"))).toBe(true)
    expect(report.violations.some((v) => v.includes('non-GET route "DELETE /api/community/bots/:id" is not in APPROVED_WORK_THREAD_POST_ROUTES'))).toBe(true)
    expect(report.violations.some((v) => v.includes("src/api/src/routes/bots/core.ts: STRAY <UNMOUNTED><UNATTACHED>"))).toBe(true)

    const computedKeyRoutes = scanAllWorkThreadApiRoutes(ROOT, {
      "src/api/src/routes/pages.ts": `
        import { Hono } from "hono"
        import { requireCommunityActor } from "../middleware/auth"
        export const pagesRoutes = new Hono()
          .get("/", requireCommunityActor({ ["allowWorkThreadMachine"]: true }), async (c: any) => c.json({}, 200))
          .get("/:id/doc", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
      `,
    })
    const computedReport = crossCheckApiAndRoutePolicy(computedKeyRoutes, PROXY_ROUTE_TABLE)
    expect(computedReport.violations.some((v) => v.includes("computed property name in requireCommunityActor options"))).toBe(true)

    const weakenedTriggerGuard = `
      export async function resolveBotTriggerTarget(db: any, actor: any, rawBotId: string) {
        if (actor.kind === "work_thread_machine" && rawBotId !== "me") return { ok: false, status: 403, error: "forbidden" }
        const bot = await queries.communityBot.getBotOwnedBy(db, rawBotId, actor.userId)
        return bot ? { ok: true, ownerUserId: actor.userId, botId: rawBotId, bot } : { ok: false, status: 404, error: "not found" }
      }
    `
    expect(validateBotWebhookMutationsAst(weakenedTriggerGuard)).toEqual([
      'src/api/src/services/bot-webhook-mutations.ts: resolveBotTriggerTarget must explicitly reject actor.kind === "work_thread_machine" with status 403',
    ])

    const nestedNotificationsGuard = `
      import { Hono } from "hono"
      export const usersNotificationsRoutes = new Hono()
        .get("/me/notifications", requireCommunityActor(), async (c: any) => {
          if (isAgentActor(actor) && c.req.query("strict") === "1") return c.json({ error: "forbidden" }, 403)
          if (isAgentActor(actor)) { if (c.req.query("strict")) return c.json({ error: "forbidden" }, 403) }
          return c.json(await queries.communityNotificationSetting.getSettings(c.env.DB, "u1"), 200)
        })
    `
    expect(validateUsersNotificationsAst(nestedNotificationsGuard)).toEqual([
      "src/api/src/routes/users/notifications.ts: GET /me/notifications must gate unscoped settings listing with isAgentActor(...) returning 403",
    ])
  })

  it("self-test (c): catches bidirectional drift and 1:1 / multi-route cardinality mismatches with route-policy.ts", () => {
    const extraApiReport = crossCheckApiAndRoutePolicy(
      scanAllWorkThreadApiRoutes(ROOT, {
        "src/api/src/routes/pages.ts": `
          import { Hono } from "hono"
          import { requireCommunityActor } from "../middleware/auth"
          export const pagesRoutes = new Hono()
            .get("/", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
            .get("/:id/doc", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
            .get("/:id/share", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
        `,
      }),
      PROXY_ROUTE_TABLE,
    )
    expect(extraApiReport.violations.some((v) => v.includes('API allowlist -> route-policy mismatch: "GET /api/community/pages/:id/share"'))).toBe(true)

    const piggybackReport = crossCheckApiAndRoutePolicy(
      scanAllWorkThreadApiRoutes(ROOT, {
        "src/api/src/routes/machines/core.ts": `
          import { Hono } from "hono"
          import { requireCommunityActor } from "../../middleware/auth"
          export const machineCoreRoutes = new Hono()
            .get("/", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
            .get("/:id", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
            .get("/credentials", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
            .get("/:id/models", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
            .post("/:id/discover-models", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
        `,
      }),
      PROXY_ROUTE_TABLE,
    )
    expect(piggybackReport.violations.some((v) => v.includes('route-policy cardinality mismatch for GET "machines.info": expected 1 API route(s), found 2'))).toBe(true)

    const droppedFriendBranchReport = crossCheckApiAndRoutePolicy(
      scanAllWorkThreadApiRoutes(ROOT, {
        "src/api/src/routes/friends/reads.ts": `
          import { Hono } from "hono"
          import { requireCommunityActor } from "../../middleware/auth"
          export const friendsReadRoutes = new Hono()
            .get("/accepted", requireCommunityActor({ allowWorkThreadMachine: true }), async (c: any) => c.json({}, 200))
        `,
      }),
      PROXY_ROUTE_TABLE,
    )
    expect(droppedFriendBranchReport.violations.some((v) => v.includes('route-policy cardinality mismatch for GET "friends.list": expected 2 API route(s), found 1'))).toBe(true)

    const poisonedPolicyTable: readonly ProxyRouteSpec[] = [
      ...PROXY_ROUTE_TABLE,
      {
        id: "synthetic.legacy.flags",
        methods: ["GET"],
        pattern: /^\/api\/community\/synthetic-unmapped$/,
        requiredCapability: "chat:read",
        auditOperation: null,
        locality: { kind: "cloud_only" },
        ...({ cloneReadAllowed: true, workThreadAllowed: true } as Record<string, unknown>),
      } as ProxyRouteSpec,
    ]
    const legacyFlagReport = crossCheckApiAndRoutePolicy(scanAllWorkThreadApiRoutes(ROOT), poisonedPolicyTable)
    expect(legacyFlagReport.violations.some((v) => v.includes('route-policy "synthetic.legacy.flags": legacy cloneReadAllowed'))).toBe(true)
    expect(legacyFlagReport.violations.some((v) => v.includes('route-policy "synthetic.legacy.flags": legacy workThreadAllowed'))).toBe(true)
  })
})

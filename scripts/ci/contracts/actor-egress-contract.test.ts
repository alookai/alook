import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { scanActorEgressContracts } from "./actor-egress-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("Actor Egress Privacy Gateway AST contract", () => {
  it("enforces zero low-level masking imports, zero disallowed owner_self scopes, and zero raw bot-identity egress in live production sources", () => {
    expect(scanActorEgressContracts(REPO_ROOT)).toEqual([])
  })

  it("rejects importing or calling low-level masking helpers outside actor-egress gateways", () => {
    const violations = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/servers/example.ts",
      source: `
        import { pickMaskedBotStatus, isHiddenServerBotRow } from "@alook/shared"
        export async function handler(db: any, row: any) {
          const hidden = await queries.communityUserProfile.resolveHiddenBotIdsForViewer(db, "u1", [row])
          return isHiddenServerBotRow(row) ? pickMaskedBotStatus(row.id) : hidden
        }
      `,
    })
    expect(violations.map((v) => `${v.kind}:${v.symbol}`)).toEqual(
      expect.arrayContaining([
        "low-level-masking-helper:pickMaskedBotStatus",
        "low-level-masking-helper:isHiddenServerBotRow",
        "low-level-masking-helper:resolveHiddenBotIdsForViewer",
      ]),
    )
  })

  it("rejects any 'owner_self' literal (direct, shorthand, variable, computed key, template) outside exact allowlist", () => {
    const blocked = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/users/example.ts",
      source: `
        export async function handler(db: any, userId: string) {
          const kind = "owner_self"
          const indirect = "owner_self"
          const tpl = \`owner_self\`
          return [
            queries.communityUserProfile.getResourceProfiles(db, ["bot_1"], { kind, ownerUserId: userId }),
            queries.communityUserProfile.getResourceProfiles(db, ["bot_1"], { kind: indirect, ownerUserId: userId }),
            queries.communityUserProfile.getResourceProfiles(db, ["bot_1"], { ["kind"]: "owner_self", ownerUserId: userId }),
            tpl,
          ]
        }
      `,
    })
    expect(blocked).toHaveLength(4)
    expect(blocked.every((v) => v.kind === "disallowed-owner-self-scope")).toBe(true)

    // Non-allowlisted routes under src/api/src/routes/bots/ (including avatar.ts) MUST be rejected.
    const blockedBotRoute = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/bots/example.ts",
      source: `export const s = { kind: "owner_self", ownerUserId: "u1" }`,
    })
    expect(blockedBotRoute).toHaveLength(1)
    expect(blockedBotRoute[0]?.kind).toBe("disallowed-owner-self-scope")

    const blockedAvatarOwnerSelf = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/bots/avatar.ts",
      source: `export const s = { kind: "owner_self", ownerUserId: "u1" }`,
    })
    expect(blockedAvatarOwnerSelf).toHaveLength(1)
    expect(blockedAvatarOwnerSelf[0]?.kind).toBe("disallowed-owner-self-scope")

    // Exact allowlisted file passes.
    const allowed = scanActorEgressContracts(REPO_ROOT, {
      file: "src/ws-do/src/ws-durable/bot-error-alert.ts",
      source: `
        export async function handler(db: any, userId: string) {
          return queries.communityUserProfile.getResourceProfiles(db, ["bot_1"], {
            kind: "owner_self",
            ownerUserId: userId,
          })
        }
      `,
    })
    expect(allowed).toEqual([])
  })

  it("rejects raw bot-identity serialization (including bots/avatar.ts and shadowed local vars) in HTTP and WS egress sinks", () => {
    const apiViolations = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/channels/example.ts",
      source: `
        export function handler(c: any, row: any) {
          return c.json({
            user: {
              id: row.id,
              isBot: row.isBot,
              ownerUserId: row.ownerUserId,
              cliType: row.cliType,
              botRuntime: row.runtime,
              kind: "bot" as const,
            },
          })
        }
      `,
    })
    expect(apiViolations.map((v) => `${v.kind}:${v.symbol}`)).toEqual(
      expect.arrayContaining([
        "raw-bot-identity-egress:isBot",
        "raw-bot-identity-egress:ownerUserId",
        "raw-bot-identity-egress:cliType",
        "raw-bot-identity-egress:botRuntime",
        'raw-bot-identity-egress:kind: "bot"',
      ]),
    )

    // Cross-user src/api/src/routes/bots/avatar.ts MUST be scanned for raw bot-identity egress.
    const avatarRawViolations = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/bots/avatar.ts",
      source: `
        export function handler(c: any, row: any) {
          return c.json({ id: row.id, isBot: row.isBot })
        }
      `,
    })
    expect(avatarRawViolations).toHaveLength(1)
    expect(avatarRawViolations[0]?.symbol).toBe("isBot")

    // Shadowed variable names across multiple handlers MUST NOT overwrite earlier leaking initializers.
    const shadowedViolations = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/channels/shadowed.ts",
      source: `
        export function handler1(c: any, row: any) {
          const payload = { id: row.id, isBot: row.isBot }
          return c.json(payload)
        }
        export function handler2(c: any) {
          const payload = { ok: true }
          return c.json(payload)
        }
      `,
    })
    expect(shadowedViolations).toHaveLength(1)
    expect(shadowedViolations[0]?.symbol).toBe("isBot")

    const wsViolations = scanActorEgressContracts(REPO_ROOT, {
      file: "src/ws-do/src/ws-durable/example-egress.ts",
      source: `
        export function push(context: any, userId: string) {
          return broadcastToAudience(context, userId, {
            type: "community:status.update",
            userId,
            isBot: true,
          })
        }
      `,
    })
    expect(wsViolations).toHaveLength(1)
    expect(wsViolations[0]?.kind).toBe("raw-bot-identity-egress")
    expect(wsViolations[0]?.symbol).toBe("isBot")

    // Cross-user bots/tasks.ts and bots/telemetry-and-notifications.ts MUST be scanned for raw bot-identity egress.
    for (const crossUserBotRoute of [
      "src/api/src/routes/bots/tasks.ts",
      "src/api/src/routes/bots/telemetry-and-notifications.ts",
    ]) {
      const routeViolations = scanActorEgressContracts(REPO_ROOT, {
        file: crossUserBotRoute,
        source: `
          export function handler(c: any, row: any) {
            return c.json({ peer: { id: row.id, isBot: row.isBot } })
          }
        `,
      })
      expect(routeViolations, crossUserBotRoute).toHaveLength(1)
      expect(routeViolations[0]?.symbol).toBe("isBot")
    }
  })

  it("restricts global handle lookup helpers (including destructuring, re-export, and bracket access) to verified scoped gateways", () => {
    const blocked = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/messages/properties.ts",
      source: `
        import { getUsersByHandlesInternal } from "@alook/shared"
        export { getUserByNameCaseInsensitive as lookupByName } from "@alook/shared"
        export async function handler(db: any, handles: any) {
          const alias = queries.user.getUserByNameAndDiscriminator
          const { getUsersByHandlesInternal: fn } = queries.user
          const bracket = queries.user["getUsersByHandlesInternal"]
          return [
            await getUsersByHandlesInternal(db, handles),
            await queries.user.getUsersByHandlesInternal(db, handles),
            alias,
            fn,
            bracket,
          ]
        }
      `,
    })
    expect(blocked.map((v) => `${v.kind}:${v.symbol}`)).toEqual([
      "unscoped-handle-lookup:getUsersByHandlesInternal",
      "unscoped-handle-lookup:getUserByNameCaseInsensitive",
      "unscoped-handle-lookup:getUserByNameAndDiscriminator",
      "unscoped-handle-lookup:getUsersByHandlesInternal",
      "unscoped-handle-lookup:getUsersByHandlesInternal",
      "unscoped-handle-lookup:getUsersByHandlesInternal",
      "unscoped-handle-lookup:getUsersByHandlesInternal",
    ])

    const allowed = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/messages/mark-blocked-by.ts",
      source: `
        export async function resolveScoped(db: any, handles: any) {
          return queries.user.getUsersByHandlesInternal(db, handles)
        }
      `,
    })
    expect(allowed).toEqual([])
  })

  it("locks requireCommunityActor delegated opt-ins to the 3 audited routes and forbids indirect options", () => {
    const blocked = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/servers/core.ts",
      source: `
        const allowDelegatedHuman = true
        const opts: any = {}
        opts.allowDelegatedHuman = true
        export const r = new Hono()
          .get("/:id/members", requireCommunityActor({ allowDelegatedHuman: true }), (c: any) => c.json({}))
          .post("/a", requireCommunityActor({ allowDelegatedHuman }), (c: any) => c.json({}))
          .post("/b", requireCommunityActor(opts), (c: any) => c.json({}))
          .post("/c", requireCommunityActor({ ...opts }), (c: any) => c.json({}))
          .post("/d", requireCommunityActor({ ["allowDelegatedHuman"]: true }), (c: any) => c.json({}))
          .post("/e", requireCommunityActor({ get allowDelegatedHuman() { return true } }), (c: any) => c.json({}))
      `,
    })
    expect(blocked.map((v) => `${v.kind}:${v.symbol}`)).toEqual([
      "disallowed-delegated-human-route:src/api/src/routes/servers/core.ts:GET /:id/members",
      "disallowed-delegated-human-route:src/api/src/routes/servers/core.ts:POST /a",
      "disallowed-delegated-human-route:src/api/src/routes/servers/core.ts:<non-literal-options>",
      "disallowed-delegated-human-route:src/api/src/routes/servers/core.ts:<non-literal-options>",
      "disallowed-delegated-human-route:src/api/src/routes/servers/core.ts:<computed-key>",
      "disallowed-delegated-human-route:src/api/src/routes/servers/core.ts:<non-literal-options>",
    ])

    expect(
      scanActorEgressContracts(REPO_ROOT, {
        file: "src/api/src/routes/servers/core.ts",
        source: `
          export const r = new Hono()
            .get("/channels", requireCommunityActor({ allowInactiveBot: true, allowDelegatedHuman: true }), (c: any) => c.json({}))
            .post("/:id/leave", requireCommunityActor({ allowDelegatedHuman: true }), (c: any) => c.json({}))
            .get("/other", requireCommunityActor({ allowDelegatedHuman: false }), (c: any) => c.json({}))
        `,
      }),
    ).toEqual([])
    expect(
      scanActorEgressContracts(REPO_ROOT, {
        file: "src/api/src/routes/channels/members.ts",
        source: `
          export const r = new Hono().delete(
            "/:id/members/:userId",
            requireCommunityActor({ allowInactiveBot: true, allowDelegatedHuman: true }),
            (c: any) => c.json({}),
          )
        `,
      }),
    ).toEqual([])
  })

  it("blocks cross-user bot error oracles across target_is_bot, bypasses, and alternate sinks", () => {
    const blocked = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/servers/core.ts",
      source: `
        export const r = new Hono()
          .post("/transfer", async (c: any) => {
            switch (res.reason) {
              case "target_is_bot": return c.json({ error: "cannot transfer to a bot" }, 400)
            }
          })
          .patch("/bypasses", async (c: any, actor: any, target: any, cond: boolean) => {
            if (cond && await getActorEgress(c, db, "u1").isBotHidden({ kind: "server", serverId: "s1" }, target)) {}
            await getActorEgress(c, db, "u1").isBotHidden({ kind: "server", serverId: "s1" }, target)
            if (await getActorEgress(c, db, "u1").isBotHidden({ kind: "server", serverId: "s1" }, target)) { console.log("noop") }
            if (!(actor.kind === "bot") && target["isBot"]) return c.json({ error: "negated bot oracle" }, 400)
            if (actor.kind === "bot") {
              if (target.isBot) return c.json({ error: "nested bot oracle" }, 400)
            }
            let msg = "ok"
            msg = "reassigned bot oracle"
            const spread = { error: "spread bot oracle" }
            if (target.isBot) return c.json({ ...spread }, 400)
            if (target.isBot) return new Response(JSON.stringify({ error: msg }), { status: 400 })
            if (target.isBot) throw new HTTPException(400, { message: \`http-exc \${"bot"} oracle\` })
            const isHidden = await getActorEgress(c, db, "u1").isBotHidden({ kind: "server", serverId: "s1" }, target)
            if (isHidden) return c.json({ error: "inverted if bot oracle" }, 400)
            if (isHidden || !isHidden) return c.json({ error: "tautology bot oracle" }, 400)
            if (target.isBot) return c.json({ error: isHidden ? "inverted ternary bot oracle" : "generic" }, 400)
            if (target.isBot) return c.json({ error: cond && isHidden ? "generic" : "demorgan bot oracle" }, 400)
            if (!(cond && isHidden)) return c.json({ error: "demorgan if bot oracle" }, 400)
            if (actor.kind === "bot") return c.json({ error: target.isBot ? "inline caller-self bot oracle" : "ok" }, 400)
            if (actor.kind === "bot") return target.isBot ? c.json({ error: "nested ternary bot oracle" }, 400) : c.json({})
            return c.json(target?.isBot ? { error: "payload ternary bot oracle" } : { ok: true })
          })
      `,
    })
    expect(blocked.map((v) => `${v.kind}:${v.symbol}`)).toEqual([
      "hidden-bot-error-oracle:cannot transfer to a bot",
      "hidden-bot-error-oracle:negated bot oracle",
      "hidden-bot-error-oracle:nested bot oracle",
      "hidden-bot-error-oracle:spread bot oracle",
      "hidden-bot-error-oracle:reassigned bot oracle",
      "hidden-bot-error-oracle:bot",
      "hidden-bot-error-oracle:inverted if bot oracle",
      "hidden-bot-error-oracle:tautology bot oracle",
      "hidden-bot-error-oracle:inverted ternary bot oracle",
      "hidden-bot-error-oracle:demorgan bot oracle",
      "hidden-bot-error-oracle:demorgan if bot oracle",
      "hidden-bot-error-oracle:inline caller-self bot oracle",
      "hidden-bot-error-oracle:nested ternary bot oracle",
      "hidden-bot-error-oracle:payload ternary bot oracle",
    ])

    const conciseArrow = scanActorEgressContracts(REPO_ROOT, {
      file: "src/api/src/routes/servers/members-and-bans.ts",
      source: `export const f = (c: any, t: any) => (t.isBot ? c.json({ error: "not " + "a bot" }, 400) : c.json({}))`,
    })
    expect(conciseArrow.map((v) => `${v.kind}:${v.symbol}`)).toEqual([
      "hidden-bot-error-oracle:a bot",
    ])

    expect(
      scanActorEgressContracts(REPO_ROOT, {
        file: "src/api/src/routes/servers/members-and-bans.ts",
        source: `
          export const r = new Hono().patch("/:id/members/:memberId", async (c: any) => {
            const actor = c.get("actor")
            if (actor.kind === "bot") return c.json({ error: "forbidden: bots cannot manage roles" }, 403)
            const targetUser = await getTarget()
            if (targetUser?.isBot) {
              const isHidden = await getActorEgress(c, db, actor.userId).isBotHidden(
                { kind: "server", serverId: "s1", viewerId: actor.userId },
                targetUser,
              )
              if (!isHidden) return c.json({ error: "cannot promote a bot to admin" }, 400)
              return c.json({ error: isHidden ? "cannot promote this member" : "cannot promote a bot" }, 400)
            }
            return c.json({ ok: true })
          })
        `,
      }),
    ).toEqual([])
  })
})

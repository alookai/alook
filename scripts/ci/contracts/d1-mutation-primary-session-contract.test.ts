import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  READ_ONLY_BROADCAST_SERVER_HELPERS,
  scanGetPrimarySessionSites,
  scanMutationReadSessionSites,
} from "./d1-mutation-primary-session-contract"

const root = resolve(import.meta.dirname, "../../..")

// Verified zero-D1-write POST routes that intentionally keep `getDb()`
// (`first-unconstrained`) so hot batch reads and WS-only control commands do
// not add primary D1 load. Any D1-writing POST/PUT/PATCH/DELETE must use
// `getPrimaryDb()`.
const NON_D1_WRITE_MUTATION_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/api/src/routes/bots/session.ts:POST:/:id/reset-session":
    "Reads bot wake context and dispatches WS agent:reset (zero D1 writes)",
  "src/api/src/routes/bots/session.ts:POST:/me/nap":
    "Reads bot wake context and dispatches WS agent:nap (zero D1 writes)",
  "src/api/src/routes/channels/participants-batch.ts:POST:/participants/batch":
    "Hot UI pure-read batch lookup for thread participants",
  "src/api/src/routes/machines/control.ts:POST:/:id/refresh":
    "Reads machine status and dispatches WS machine:refresh (zero D1 writes)",
  "src/api/src/routes/machines/control.ts:POST:/:id/reset-agents":
    "Reads machine/bots and dispatches WS batch reset (zero D1 writes)",
  "src/api/src/routes/machines/control.ts:POST:/:id/runtimes/:runtimeId/update":
    "Reads machine ownership/status and dispatches WS machine:update_runtime (zero D1 writes)",
  "src/api/src/routes/machines/control.ts:POST:/:id/stop":
    "Reads machine status and dispatches WS machine:stop (zero D1 writes)",
  "src/api/src/routes/machines/control.ts:POST:/:id/update":
    "Reads machine status and dispatches WS machine:update (zero D1 writes)",
  "src/api/src/routes/messages/batch.ts:POST:/batch":
    "Hot UI pure-read batch lookup for messages and thread openers",
  "src/api/src/routes/messages/batch.ts:POST:/tags/batch":
    "Hot UI pure-read batch lookup for forum message tags",
  "src/api/src/routes/pages.ts:POST:/:id/viewer-token":
    "Zero-write direct-open read uses getDb(); legacy ticket fallback writes via explicit writeDb: getPrimaryDb()",
  "src/api/src/routes/pages.ts:POST:/public-resolve":
    "Service-key pure-read lookup of public share metadata for alook-page-host edge cache backfill (zero D1 writes)",
  "src/web/src/app/api/community/bots/[id]/reset-session/route.ts:POST":
    "Reads bot wake context and dispatches WS agent:reset (zero D1 writes)",
  "src/web/src/app/api/community/bots/me/nap/route.ts:POST":
    "Reads bot wake context and dispatches WS agent:nap (zero D1 writes)",
  "src/web/src/app/api/community/channels/participants/batch/route.ts:POST":
    "Hot UI pure-read batch lookup for thread participants",
  "src/web/src/app/api/community/machines/[id]/refresh/route.ts:POST":
    "Reads machine status and dispatches WS machine:refresh (zero D1 writes)",
  "src/web/src/app/api/community/machines/[id]/reset-agents/route.ts:POST":
    "Reads machine/bots and dispatches WS batch reset (zero D1 writes)",
  "src/web/src/app/api/community/machines/[id]/runtimes/[runtimeId]/update/route.ts:POST":
    "Reads machine ownership/status and dispatches WS machine:update_runtime (zero D1 writes)",
  "src/web/src/app/api/community/machines/[id]/stop/route.ts:POST":
    "Reads machine status and dispatches WS machine:stop (zero D1 writes)",
  "src/web/src/app/api/community/machines/[id]/update/route.ts:POST":
    "Reads machine status and dispatches WS machine:update (zero D1 writes)",
  "src/web/src/app/api/community/messages/batch/route.ts:POST":
    "Hot UI pure-read batch lookup for messages and thread openers",
  "src/web/src/app/api/community/messages/tags/batch/route.ts:POST":
    "Hot UI pure-read batch lookup for forum message tags",
  "src/web/src/app/api/community/pages/[id]/viewer-token/route.ts:POST":
    "Zero-write direct-open read uses getDb(); legacy ticket fallback writes via explicit writeDb: getPrimaryDb()",
  "src/web/src/app/api/community/pages/public-resolve/route.ts:POST":
    "Service-key pure-read lookup of public share metadata for alook-page-host edge cache backfill (zero D1 writes)",
}

describe("D1 mutation primary-session contract", () => {
  it("requires every D1-writing mutation route handler to use getPrimaryDb() with an exact zero-write allowlist", () => {
    const sites = scanMutationReadSessionSites(root)
    const actual = sites.map((site) => site.key)
    const expected = Object.keys(NON_D1_WRITE_MUTATION_ALLOWLIST).sort()
    expect(actual).toEqual(expected)
  })

  it("keeps read-only broadcast server helper exemptions strictly read-only", () => {
    expect([...READ_ONLY_BROADCAST_SERVER_HELPERS]).toEqual([
      "src/web/src/lib/community/server/fanout.server.ts",
    ])
    const fanoutSource = readFileSync(
      resolve(root, "src/web/src/lib/community/server/fanout.server.ts"),
      "utf8",
    )
    const queryCalls = [...fanoutSource.matchAll(/\bqueries\.([A-Za-z0-9_]+\.[A-Za-z0-9_]+)\s*\(/g)]
      .map((match) => match[1])
      .sort()
    expect(queryCalls).toEqual([
      "communityChannel.listChannelMemberUserIds",
      "communityDm.getDM",
      "communityDm.listDmPeerUserIds",
      "communityDm.listGroupDmPeerUserIds",
      "communityFriendship.getFriendUserIds",
      "communityMember.getCoMemberUserIds",
      "communityMember.listMemberUserIds",
      "communityMembersResolver.resolveChannelContentRecipientUserIds",
    ])
    expect(fanoutSource).not.toMatch(/\b(insert|update|delete|batch|exec|prepare)\s*\(/)
  })

  it("flags direct getDb(), aliased imports, namespace imports, and raw first-unconstrained sessions in mutation handlers", () => {
    const sites = scanMutationReadSessionSites(root, {
      "src/web/src/app/api/test/direct/route.ts": `
        import { getDb } from "@/lib/db"
        export const POST = async (ctx: any) => { const db = getDb(ctx.env.DB); return db }
      `,
      "src/web/src/app/api/test/aliased/route.ts": `
        import { getDb as readDb } from "@/lib/db"
        export async function PATCH(ctx: any) { return readDb(ctx.env.DB) }
      `,
      "src/web/src/app/api/test/namespace/route.ts": `
        import * as dbLib from "@/lib/db"
        export const PUT = async (ctx: any) => dbLib.getDb(ctx.env.DB)
      `,
      "src/web/src/app/api/test/raw-session/route.ts": `
        export const DELETE = async (ctx: any) => ctx.env.DB.withSession("first-unconstrained")
      `,
    })

    expect(sites.map((site) => site.key)).toEqual([
      "src/web/src/app/api/test/aliased/route.ts:PATCH",
      "src/web/src/app/api/test/direct/route.ts:POST",
      "src/web/src/app/api/test/namespace/route.ts:PUT",
      "src/web/src/app/api/test/raw-session/route.ts:DELETE",
    ])
  })

  it("traces same-file helpers, re-exported handlers, and imported *.server.ts helpers", () => {
    const sites = scanMutationReadSessionSites(root, {
      "src/web/src/app/api/test/local-helper/route.ts": `
        import { getDb } from "@/lib/db"
        function authorize(env: any) { return getDb(env.DB) }
        async function handleDelete(ctx: any) { return authorize(ctx.env) }
        export { handleDelete as DELETE }
      `,
      "src/web/src/lib/community/server/fake-create.server.ts": `
        import { getDb } from "@/lib/db"
        export async function createThing(ctx: any) { return getDb(ctx.env.DB) }
      `,
      "src/web/src/app/api/test/server-helper/route.ts": `
        import { createThing } from "@/lib/community/server/fake-create.server"
        export const POST = async (ctx: any) => createThing(ctx)
      `,
    })

    expect(sites.map((site) => ({ key: site.key, sourceFile: site.sourceFile }))).toEqual([
      {
        key: "src/web/src/app/api/test/local-helper/route.ts:DELETE",
        sourceFile: "src/web/src/app/api/test/local-helper/route.ts",
      },
      {
        key: "src/web/src/app/api/test/server-helper/route.ts:POST",
        sourceFile: "src/web/src/lib/community/server/fake-create.server.ts",
      },
    ])
  })

  it("flags zero-arg withSession(), hoisted export declarations, and cross-module named re-exports", () => {
    const sites = scanMutationReadSessionSites(root, {
      "src/web/src/app/api/test/default-session/route.ts": `
        export const POST = async (ctx: any) => ctx.env.DB.withSession()
      `,
      "src/web/src/app/api/test/hoisted-export/route.ts": `
        import { getDb } from "@/lib/db"
        export { handleDelete as DELETE }
        async function handleDelete(ctx: any) { return getDb(ctx.env.DB) }
      `,
      "src/web/src/lib/reexported-handler.ts": `
        import { getDb } from "@/lib/db"
        export const mutateViaReexport = async (ctx: any) => getDb(ctx.env.DB)
      `,
      "src/web/src/app/api/test/reexport/route.ts": `
        export { mutateViaReexport as POST } from "@/lib/reexported-handler"
      `,
    })

    expect(sites.map((site) => ({ key: site.key, sourceFile: site.sourceFile }))).toEqual([
      {
        key: "src/web/src/app/api/test/default-session/route.ts:POST",
        sourceFile: "src/web/src/app/api/test/default-session/route.ts",
      },
      {
        key: "src/web/src/app/api/test/hoisted-export/route.ts:DELETE",
        sourceFile: "src/web/src/app/api/test/hoisted-export/route.ts",
      },
      {
        key: "src/web/src/app/api/test/reexport/route.ts:POST",
        sourceFile: "src/web/src/lib/reexported-handler.ts",
      },
    ])
  })

  it("allows GET handlers to keep getDb() alongside getPrimaryDb() mutations and ignores type-only typeof getDb", () => {
    const sites = scanMutationReadSessionSites(root, {
      "src/web/src/lib/community/server/fake-read.server.ts": `
        import { getDb } from "@/lib/db"
        export async function readThing(ctx: any) { return getDb(ctx.env.DB) }
      `,
      "src/web/src/app/api/test/mixed/route.ts": `
        import { getDb, getPrimaryDb } from "@/lib/db"
        import { readThing } from "@/lib/community/server/fake-read.server"
        async function authorize(db: ReturnType<typeof getDb>) { return db }
        export const GET = async (ctx: any) => {
          await authorize(getDb(ctx.env.DB))
          return readThing(ctx)
        }
        export const PUT = async (ctx: any) => authorize(getPrimaryDb(ctx.env.DB))
        export const DELETE = async (ctx: any) => authorize(getPrimaryDb(ctx.env.DB))
      `,
    })

    expect(sites).toEqual([])
  })

  it("flags Hono mutation routes using getDb(), aliases, namespaces, raw sessions, .on(), .all(), createHandlers/defineHandler, and imported api services", () => {
    const sites = scanMutationReadSessionSites(root, {
      "src/api/src/services/db.ts": `
        export function getDb(d1: any) { return d1 }
        export function getPrimaryDb(d1: any) { return d1 }
      `,
      "src/api/src/services/item-mutation.ts": `
        import { getDb } from "./db"
        export async function mutateItem(env: any) { return getDb(env.DB) }
      `,
      "src/api/src/routes/items.ts": `
        import { Hono } from "hono"
        import { getDb, getDb as readDb, getPrimaryDb } from "../services/db"
        import * as dbMod from "../services/db"
        import { mutateItem } from "../services/item-mutation"
        import { apiFactory } from "../factory"

        const deleteHandlers = apiFactory.createHandlers(async (c: any) => mutateItem(c.env))
        const badDefinedHandler = apiFactory.defineHandler(async (c: any) => getDb(c.env.DB))
        const safeDefinedHandler = apiFactory.defineHandler(async (c: any) => getPrimaryDb(c.env.DB))

        export const itemRoutes = new Hono()
          .get("/", async (c: any) => getDb(c.env.DB))
          .post("/direct", async (c: any) => getDb(c.env.DB))
          .patch("/aliased", async (c: any) => readDb(c.env.DB))
          .put("/namespace", async (c: any) => dbMod.getDb(c.env.DB))
          .delete("/service", ...deleteHandlers)
          .post("/defined-bad", badDefinedHandler)
          .post("/defined-safe", safeDefinedHandler)
          .all("/catch-all", async (c: any) => getDb(c.env.DB))
          .on(["GET", "POST"], "/raw", async (c: any) => c.env.DB.withSession("first-unconstrained"))
          .post("/safe", async (c: any) => getPrimaryDb(c.env.DB))
      `,
    })

    expect(sites.map((site) => ({ key: site.key, sourceFile: site.sourceFile }))).toEqual([
      {
        key: "src/api/src/routes/items.ts:ALL:/catch-all",
        sourceFile: "src/api/src/routes/items.ts",
      },
      {
        key: "src/api/src/routes/items.ts:DELETE:/service",
        sourceFile: "src/api/src/services/item-mutation.ts",
      },
      {
        key: "src/api/src/routes/items.ts:PATCH:/aliased",
        sourceFile: "src/api/src/routes/items.ts",
      },
      {
        key: "src/api/src/routes/items.ts:POST:/defined-bad",
        sourceFile: "src/api/src/routes/items.ts",
      },
      {
        key: "src/api/src/routes/items.ts:POST:/direct",
        sourceFile: "src/api/src/routes/items.ts",
      },
      {
        key: "src/api/src/routes/items.ts:POST:/raw",
        sourceFile: "src/api/src/routes/items.ts",
      },
      {
        key: "src/api/src/routes/items.ts:PUT:/namespace",
        sourceFile: "src/api/src/routes/items.ts",
      },
    ])
  })
})

// Verified GET route handlers that intentionally require `getPrimaryDb()`
// (`first-primary`): D1 writes inside GET, conditional primary miss-fallbacks,
// live privilege/credential authorization, or stateless read-after-write
// snapshots without bookmark propagation. Every other GET route MUST use
// `getDb()` (`first-unconstrained`).
const INTENTIONAL_PRIMARY_GET_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/api/src/routes/attachments.ts:GET:/:id/attachments/:attachmentId":
    "Live primary attachment authorization + immediate post-upload download",
  "src/api/src/routes/attachments.ts:GET:/:id/attachments/:attachmentId/thumbnail":
    "Live primary attachment authorization + immediate post-upload thumbnail download",
  "src/api/src/routes/automation/access-codes.ts:GET:/access-codes":
    "Primary-authoritative security credential listing after access-code create/revoke",
  "src/api/src/routes/billing.ts:GET:/":
    "Calls getBillingSummary -> reconcileBilling(), which writes reconciled Stripe state to D1",
  "src/api/src/routes/daemon/lifecycle.ts:GET:/bots":
    "Uses getDb() on normal polls; switches to getPrimaryDb() only when ?includeInactive=true",
  "src/api/src/routes/daemon/lifecycle.ts:GET:/follow":
    "Daemon follow-state reconciliation immediately after follow/unfollow writes requires primary",
  "src/api/src/routes/pages.ts:GET:/:id/cover":
    "Reads getDb() first and uses getPrimaryDb() only as a conditional miss-fallback for newly published covers",
  "src/api/src/routes/pages.ts:GET:/:id/doc":
    "Reads getDb() first and uses getPrimaryDb() only as a conditional miss-fallback inside resolveDocAccess",
  "src/api/src/routes/pages.ts:GET:/:id/share":
    "Owner-only bearer share-token credential read must use primary so revoked shareUrl is never returned",
  "src/api/src/routes/servers/channels-and-categories.ts:GET:/:id/channels/admin":
    "Live primary requireServerAdmin authorization for privileged private-channel directory",
  "src/api/src/routes/servers/core.ts:GET:/":
    "Primary-authoritative stateless server list + unread/mention badges immediately after writes",
  "src/api/src/routes/users.ts:GET:/me/read-state":
    "Monotonic sinceRevision read-state delta sync requires primary to prevent unread regression",
  "src/api/src/routes/users/dms.ts:GET:/me/dms":
    "Primary-authoritative stateless DM/Group-DM unread & block state immediately after writes",
  "src/api/src/routes/users/inbox.ts:GET:/me/attention":
    "Primary-authoritative stateless unread/attention snapshot after PUT /read and POST /inbox/ack",
  "src/api/src/routes/work/projects.ts:GET:/":
    "Immediate post-create/delete work project sidebar snapshot requires primary to avoid replica-lag omission",
  "src/api/src/routes/work/threads.ts:GET:/":
    "Immediate post-create/send work threads list requires primary so replica lag never triggers useWorkThreadDeletedSync eviction",
  "src/api/src/routes/work/threads.ts:GET:/:id/live":
    "Immediate post-create/send live work-turn poll requires primary so replica lag never 404s or skips running turn recovery",
  "src/web/src/app/api/community/automation/access-codes/route.ts:GET":
    "Primary-authoritative security credential listing after access-code create/revoke",
  "src/web/src/app/api/community/billing/route.ts:GET":
    "Calls getBillingSummary -> reconcileBilling(), which writes reconciled Stripe state to D1",
  "src/web/src/app/api/community/channels/[id]/attachments/[attachmentId]/route.ts:GET":
    "Live primary attachment authorization + immediate post-upload download",
  "src/web/src/app/api/community/channels/[id]/attachments/[attachmentId]/thumbnail/route.ts:GET":
    "Live primary attachment authorization + immediate post-upload thumbnail download",
  "src/web/src/app/api/community/daemon/bots/route.ts:GET":
    "Uses getDb() on normal polls; switches to getPrimaryDb() only when ?includeInactive=true",
  "src/web/src/app/api/community/daemon/follow/route.ts:GET":
    "Daemon follow-state reconciliation immediately after follow/unfollow writes requires primary",
  "src/web/src/app/api/community/pages/[id]/cover/route.ts:GET":
    "Reads getDb() first and uses getPrimaryDb() only as a conditional miss-fallback for newly published covers",
  "src/web/src/app/api/community/pages/[id]/doc/route.ts:GET":
    "Reads getDb() first and uses getPrimaryDb() only as a conditional miss-fallback inside resolveDocAccess",
  "src/web/src/app/api/community/pages/[id]/share/route.ts:GET":
    "Owner-only bearer share-token credential read must use primary so revoked shareUrl is never returned",
  "src/web/src/app/api/community/servers/[id]/channels/admin/route.ts:GET":
    "Live primary requireServerAdmin authorization for privileged private-channel directory",
  "src/web/src/app/api/community/servers/route.ts:GET":
    "Primary-authoritative stateless server list + unread/mention badges immediately after writes",
  "src/web/src/app/api/community/users/me/attention/route.ts:GET":
    "Primary-authoritative stateless unread/attention snapshot after PUT /read and POST /inbox/ack",
  "src/web/src/app/api/community/users/me/dms/route.ts:GET":
    "Primary-authoritative stateless DM/Group-DM unread & block state immediately after writes",
  "src/web/src/app/api/community/users/me/read-state/route.ts:GET":
    "Monotonic sinceRevision read-state delta sync requires primary to prevent unread regression",
  "src/web/src/app/api/work/projects/route.ts:GET":
    "Immediate post-create/delete work project sidebar snapshot requires primary to avoid replica-lag omission",
  "src/web/src/app/api/work/threads/[id]/live/route.ts:GET":
    "Immediate post-create/send live work-turn poll requires primary so replica lag never 404s or skips running turn recovery",
  "src/web/src/app/api/work/threads/route.ts:GET":
    "Immediate post-create/send work threads list requires primary so replica lag never triggers useWorkThreadDeletedSync eviction",
}

describe("D1 read-only GET session contract", () => {
  it("requires pure-read GET handlers to use getDb() with an exact intentional primary allowlist", () => {
    const sites = scanGetPrimarySessionSites(root)
    const actual = sites.map((site) => site.key)
    const expected = Object.keys(INTENTIONAL_PRIMARY_GET_ALLOWLIST).sort()
    expect(actual).toEqual(expected)
  })

  it("flags direct, aliased, namespace, raw first-primary, helper, and Hono GET handlers", () => {
    const sites = scanGetPrimarySessionSites(root, {
      "src/web/src/app/api/test/direct/route.ts": `
        import { getPrimaryDb } from "@/lib/db"
        export const GET = async (ctx: any) => getPrimaryDb(ctx.env.DB)
      `,
      "src/web/src/app/api/test/aliased/route.ts": `
        import { getPrimaryDb as primary } from "@/lib/db"
        export async function GET(ctx: any) { return primary(ctx.env.DB) }
      `,
      "src/web/src/app/api/test/namespace/route.ts": `
        import * as dbLib from "@/lib/db"
        export const GET = async (ctx: any) => dbLib.getPrimaryDb(ctx.env.DB)
      `,
      "src/web/src/app/api/test/raw-session/route.ts": `
        export const GET = async (ctx: any) => ctx.env.DB.withSession("first-primary")
      `,
      "src/web/src/lib/community/server/fake-read.server.ts": `
        import { getPrimaryDb } from "@/lib/db"
        export async function readThing(ctx: any) { return getPrimaryDb(ctx.env.DB) }
      `,
      "src/web/src/app/api/test/server-helper/route.ts": `
        import { readThing } from "@/lib/community/server/fake-read.server"
        export const GET = async (ctx: any) => readThing(ctx)
      `,
      "src/web/src/app/api/test/safe-get-and-primary-post/route.ts": `
        import { getDb, getPrimaryDb } from "@/lib/db"
        export const GET = async (ctx: any) => getDb(ctx.env.DB)
        export const POST = async (ctx: any) => getPrimaryDb(ctx.env.DB)
      `,
      "src/api/src/routes/items.ts": `
        import { getDb, getPrimaryDb } from "../services/db"
        export const itemsRoutes = app
          .get("/bad", async (c: any) => getPrimaryDb(c.env.DB))
          .on(["GET", "POST"], "/raw", async (c: any) => c.env.DB.withSession("first-primary"))
          .post("/r2-not-a-get-route", async (c: any) => {
            const m = new Map<string, unknown>()
            m.get("/ignored-single-arg")
            return c.env.BUCKET.get(getPrimaryDb(c.env.DB), { range: {} })
          })
          .get("/safe", async (c: any) => getDb(c.env.DB))
      `,
    })

    expect(sites.map((site) => ({ key: site.key, sourceFile: site.sourceFile }))).toEqual([
      {
        key: "src/api/src/routes/items.ts:GET:/bad",
        sourceFile: "src/api/src/routes/items.ts",
      },
      {
        key: "src/api/src/routes/items.ts:GET:/raw",
        sourceFile: "src/api/src/routes/items.ts",
      },
      {
        key: "src/web/src/app/api/test/aliased/route.ts:GET",
        sourceFile: "src/web/src/app/api/test/aliased/route.ts",
      },
      {
        key: "src/web/src/app/api/test/direct/route.ts:GET",
        sourceFile: "src/web/src/app/api/test/direct/route.ts",
      },
      {
        key: "src/web/src/app/api/test/namespace/route.ts:GET",
        sourceFile: "src/web/src/app/api/test/namespace/route.ts",
      },
      {
        key: "src/web/src/app/api/test/raw-session/route.ts:GET",
        sourceFile: "src/web/src/app/api/test/raw-session/route.ts",
      },
      {
        key: "src/web/src/app/api/test/server-helper/route.ts:GET",
        sourceFile: "src/web/src/lib/community/server/fake-read.server.ts",
      },
    ])
  })
})

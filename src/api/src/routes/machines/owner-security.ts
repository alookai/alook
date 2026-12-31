import { mapWithConcurrency } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { OwnerSecurityInventoryPutSchema } from "@alook/shared/owner-auth"
import { Hono } from "hono"
import { requireCookieHumanAuth, requireHumanAuth } from "../../middleware/auth"
import { pushOwnerRevocationListToMachine } from "../../services/bot-push"
import { getPrimaryDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import { wsDoFetch } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"
import { parseJsonBody } from "../route-helpers"

export async function fetchUserOwnerSecurity<T>(
  env: AppEnv["Bindings"],
  userId: string,
  kind: "inventory" | "revocations",
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  const err = kind === "inventory"
    ? { error: "owner security inventory unavailable", code: "OWNER_INVENTORY_UNAVAILABLE" }
    : { error: "owner revocations temporarily unavailable", code: "OWNER_REVOCATION_UNAVAILABLE" }
  const res = await wsDoFetch(
    env,
    `/user/${encodeURIComponent(userId)}/owner-security/${kind}`,
    { method: "GET", signal: AbortSignal.timeout(4_000) },
  ).catch(() => null)
  if (!res || !res.ok) {
    if (res) await res.body?.cancel().catch(() => undefined)
    return { ok: false, response: Response.json(err, { status: 503 }) }
  }
  const data = (await res.json().catch(() => null)) as T | null
  return data ? { ok: true, data } : { ok: false, response: Response.json(err, { status: 503 }) }
}

export const ownerSecurityRoutes = new Hono<AppEnv>()
  .get("/inventory", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const fetched = await fetchUserOwnerSecurity<{ inventory?: unknown; revocationList?: unknown }>(
      c.env,
      authUser.userId,
      "inventory",
    )
    if (!fetched.ok) return fetched.response
    return c.json({
      inventory: fetched.data.inventory ?? { revocationRev: 0, trustedDevices: [] },
      revocationList: fetched.data.revocationList ?? null,
    })
  })
  .put("/inventory", requireCookieHumanAuth({ methods: ["PUT"] }), async (c) => {
    const authUser = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "community:ownerSecurityWrite", authUser.userId)
    if (!rate.allowed) {
      return c.json(
        { error: "Too many security updates, please try again shortly" },
        429,
        rate.retryAfterSec ? { "Retry-After": String(rate.retryAfterSec) } : undefined,
      )
    }
    const [raw, err] = await parseJsonBody<unknown>(c.req.raw)
    if (err) return err
    const parsed = OwnerSecurityInventoryPutSchema.safeParse(raw)
    if (!parsed.success) return c.json({ error: "invalid owner security inventory" }, 400)
    const { revocationList, ownerAuth } = parsed.data
    if (
      (revocationList && revocationList.ownerUserId !== authUser.userId)
      || (ownerAuth && ownerAuth.ownerUserId !== authUser.userId)
    ) {
      return c.json({ error: "ownerUserId mismatch", code: "OWNER_USER_MISMATCH" }, 403)
    }
    const doRes = await wsDoFetch(
      c.env,
      `/user/${encodeURIComponent(authUser.userId)}/owner-security/inventory`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.timeout(4_000),
      },
    )
    const data = (await doRes.json().catch(() => ({ error: "inventory update failed" }))) as Record<string, unknown>
    const status: 200 | 400 | 403 | 409 | 500 =
      doRes.status === 200 || doRes.status === 400 || doRes.status === 403 || doRes.status === 409
        ? doRes.status
        : 500
    if (status === 200 && data.revocationAdvanced === true && revocationList) {
      const machines = await queries.communityMachine.listMachinesForUser(getPrimaryDb(c.env.DB), authUser.userId)
      const eligible = machines.filter((m) => m.status === "online" && m.ownerSecurity?.ownerSig === true)
      let pushedMachines = 0
      await mapWithConcurrency(eligible, 4, async (machine) => {
        const { sent } = await pushOwnerRevocationListToMachine(c.env, machine.id, revocationList)
        if (sent > 0) pushedMachines += 1
      })
      return c.json({ ...data, pushedMachines }, 200)
    }
    return c.json(data, status)
  })

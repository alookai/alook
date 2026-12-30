import { mapWithConcurrency } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { OwnerSecurityInventoryPutSchema } from "@alook/shared/owner-auth"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { pushBotEventToMachine } from "../../services/bot-push"
import { getDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import { wsDoFetch } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"
import { parseJsonBody } from "../route-helpers"

export const ownerSecurityRoutes = new Hono<AppEnv>()
  .get("/inventory", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const doRes = await wsDoFetch(
      c.env,
      `/user/${encodeURIComponent(authUser.userId)}/owner-security/inventory`,
      { method: "GET", signal: AbortSignal.timeout(4_000) },
    ).catch(() => null)
    if (!doRes || !doRes.ok) {
      if (doRes) await doRes.body?.cancel().catch(() => undefined)
      return c.json(
        { error: "owner security inventory unavailable", code: "OWNER_INVENTORY_UNAVAILABLE" },
        503,
      )
    }
    const doData = (await doRes.json().catch(() => null)) as {
      inventory?: unknown
      revocationList?: unknown
    } | null
    if (!doData) {
      return c.json(
        { error: "owner security inventory unavailable", code: "OWNER_INVENTORY_UNAVAILABLE" },
        503,
      )
    }
    return c.json({
      inventory: doData.inventory ?? { revocationRev: 0, trustedDevices: [] },
      revocationList: doData.revocationList ?? null,
    })
  })
  .put("/inventory", requireHumanAuth(), async (c) => {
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
      const machines = await queries.communityMachine.listMachinesForUser(getDb(c.env.DB), authUser.userId)
      const eligible = machines.filter((m) => m.status === "online" && m.ownerSecurity?.ownerSig === true)
      let pushedMachines = 0
      await mapWithConcurrency(eligible, 4, async (machine) => {
        const { sent } = await pushBotEventToMachine(c.env, machine.id, {
          type: "owner:revocation_list",
          revocationList,
        })
        if (sent > 0) pushedMachines += 1
      })
      return c.json({ ...data, pushedMachines }, 200)
    }
    return c.json(data, status)
  })

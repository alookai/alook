import { isLivePreviewId, isValidLocalMachineId, safeRedirectPath } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { fetchPageHost, pageHostOrigin } from "@alook/shared/page-viewer"
import { Hono, type Context } from "hono"
import { optionalHumanAuth } from "../../middleware/auth"
import { getDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import type { AppEnv } from "../../types"

const PRIVATE_NO_STORE = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } as const
const REDIRECT_HEADERS = { ...PRIVATE_NO_STORE, Vary: "Cookie, Authorization" } as const
const CONFIRM_PAGE_HEADERS = { ...PRIVATE_NO_STORE, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" } as const
const errJson = (error: string, status: number) => Response.json({ error }, { status, headers: PRIVATE_NO_STORE })
const acceptsHtml = (c: Context<AppEnv>) => c.req.header("accept")?.toLowerCase().includes("text/html") ?? false

function parseOpenRef(c: Context<AppEnv>): { machineId: string; previewId: string; safeOpenPath: string } | null {
  const machineId = c.req.param("id")?.trim() ?? ""
  const previewId = c.req.param("previewId")?.trim() ?? ""
  if (!isValidLocalMachineId(machineId) || !isLivePreviewId(previewId)) return null
  return {
    machineId,
    previewId,
    safeOpenPath: safeRedirectPath(`/api/community/machines/${encodeURIComponent(machineId)}/live-previews/${encodeURIComponent(previewId)}/open`, "/c/me"),
  }
}

export const machineLivePreviewRoutes = new Hono<AppEnv>().get(
  "/:id/live-previews/:previewId/open",
  async (c, next) => {
    if (/^bearer\s+cmk_/i.test(c.req.header("authorization")?.trim() ?? "")) {
      return errJson("forbidden: not available to work threads", 403)
    }
    const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase()
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      if (!acceptsHtml(c)) return errJson("Cross-site Live Preview open forbidden", 403)
      const ref = parseOpenRef(c)
      if (!ref) return errJson("Invalid Live Preview reference", 400)
      return new Response(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Open Live Preview</title></head><body><p><a href="${ref.safeOpenPath}">Open Live Preview</a></p></body></html>`,
        { status: 200, headers: CONFIRM_PAGE_HEADERS },
      )
    }
    await next()
  },
  optionalHumanAuth(),
  async (c) => {
    const ref = parseOpenRef(c)
    const human = c.get("humanAuth")
    if (!human) {
      if (!c.req.header("authorization") && acceptsHtml(c)) {
        return new Response(null, { status: 302, headers: { ...REDIRECT_HEADERS, Location: `/sign-in?redirect=${encodeURIComponent(ref?.safeOpenPath ?? "/c/me")}` } })
      }
      return errJson("unauthorized", 401)
    }
    if (!ref) return errJson("Invalid Live Preview reference", 400)
    const rate = await checkRateLimit(c.env, "community:pageOpen", human.userId)
    if (!rate.allowed) {
      return Response.json({ error: "Too many Page opens" }, { status: 429, headers: { ...PRIVATE_NO_STORE, "Retry-After": String(rate.retryAfterSec) } })
    }
    if (!(await queries.communityMachine.getMachineByIdForUser(getDb(c.env.DB), human.userId, ref.machineId))) return errJson("Machine not found", 404)
    const origin = pageHostOrigin(c.env.ALOOK_PAGE_ORIGIN)
    const serviceKey = c.env.ALOOK_PAGE_SERVICE_KEY
    if (!origin || !serviceKey || Buffer.byteLength(serviceKey) < 32) return errJson("Live Preview host unavailable", 503)
    try {
      const res = await fetchPageHost(c.env.ALOOK_PAGE_HOST, origin, "/alook/live-preview/ticket", {
        method: "POST",
        headers: { authorization: `Bearer ${serviceKey}`, "content-type": "application/json" },
        body: JSON.stringify({ previewId: ref.previewId, machineId: ref.machineId, ownerUserId: human.userId }),
        signal: AbortSignal.timeout(5_000),
      }, c.env.NODE_ENV)
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
      if (!res.ok) return errJson(typeof body?.error === "string" ? body.error : "Live Preview unavailable", res.status)
      if (typeof body?.authUrl !== "string" || typeof body?.contentOrigin !== "string") return errJson("Invalid Live Preview ticket response", 503)
      return new Response(null, { status: 302, headers: { ...REDIRECT_HEADERS, Location: body.authUrl } })
    } catch {
      return errJson("Live Preview host unavailable", 503)
    }
  },
)

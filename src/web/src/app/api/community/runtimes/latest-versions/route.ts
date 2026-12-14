import { NextResponse, type NextRequest } from "next/server"
import { getRuntimeLatestVersions } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"

const BEARER_TOKEN_RE = /^\s*Bearer\s+(\S+)/i

const humanOnlyRuntimeReadPolicy = {
  ...humanAuthPolicy,
  preflight(req: NextRequest) {
    const authHeader = req.headers.get("Authorization")
    const token = authHeader ? BEARER_TOKEN_RE.exec(authHeader)?.[1] : null
    if (token && (token.startsWith("cmk_") || token.startsWith("crk_"))) {
      return NextResponse.json({ error: "forbidden: human session required" }, { status: 403 })
    }
    return humanAuthPolicy.preflight?.(req) ?? null
  },
}

export const GET = withAuth(humanOnlyRuntimeReadPolicy, async (_request, ctx) => {
  if (ctx.user?.isBot) {
    return writeError("forbidden: bots cannot access human runtime metadata", 403)
  }
  const payload = await getRuntimeLatestVersions({ kv: ctx.env.CACHE_KV })
  return writeJSON(payload)
})

import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"

export function handleHealth(request: Request, url: URL): Response | null {
  if (url.pathname === "/health" && request.method === "GET") {
    return Response.json({ status: "ok" })
  }
  return null
}

export function handleInternalReady(request: Request, env: Env, url: URL): Response | null {
  if (url.pathname !== "/internal/ready") return null
  const method = request.method.toUpperCase()
  if (method !== "GET" && method !== "HEAD") return null

  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  }
  if (method === "HEAD") {
    return new Response(null, { status: 200, headers })
  }

  return Response.json(
    {
      ok: true,
      service: "alook-ws-do",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      versionId: env.CF_VERSION_METADATA?.id ?? null,
      versionTimestamp: env.CF_VERSION_METADATA?.timestamp ?? null,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  )
}

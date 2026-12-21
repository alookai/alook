import { wsDoFetch, type WsDoEnv } from "@alook/shared/ws-do-client"

export {
  fetchViaBindingOrDevFallback,
  wsDoFetch,
  type FetcherLike as ApiFetcherLike,
  type WsDoEnv as ApiWsDoEnv,
} from "@alook/shared/ws-do-client"

export function parseDevWsPort(rawUrl: string | undefined): number | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    return parsed.port ? Number(parsed.port) : undefined
  } catch {
    return undefined
  }
}

export async function revokeUserSessionsInWsDo(
  env: WsDoEnv,
  userId: string,
  sessionId?: string,
): Promise<void> {
  if (!userId) return
  try {
    const res = await wsDoFetch(env, `/user/${encodeURIComponent(userId)}/revoke-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sessionId ? { sessionId } : {}),
      signal: AbortSignal.timeout(3_000),
    })
    await res.body?.cancel().catch(() => undefined)
  } catch {
    // Best-effort revocation; N-1 ws-do 404 or transient errors never block logout/deletion.
  }
}

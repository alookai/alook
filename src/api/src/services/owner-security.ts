import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

export async function fetchUserOwnerSecurity<T>(
  env: ApiWsDoEnv,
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

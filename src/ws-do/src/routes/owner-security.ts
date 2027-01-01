import { decodePathSegment, type RouterContext } from "../router-context"

export async function handleOwnerSecurity({ request, env, url }: RouterContext): Promise<Response | null> {
  const userMatch = url.pathname.match(
    /^\/user\/([^/]+)\/owner-security\/(inventory|revocations|blocks\/clear|qr-cert)$/,
  )
  if (!userMatch) return null
  const userId = decodePathSegment(userMatch[1])
  if (!userId) return Response.json({ error: "invalid userId" }, { status: 400 })
  const action = userMatch[2]!
  const stub = env.WS_DO.get(env.WS_DO.idFromName(`user:${userId}`))
  const hasBody = request.method !== "GET" && request.method !== "HEAD"
  const body = hasBody ? await request.text() : undefined
  return stub.fetch(
    new Request(`http://internal/internal/owner-security/${action}`, {
      method: request.method,
      headers: {
        "x-alook-owner-user-id": userId,
        ...(hasBody ? { "content-type": "application/json" } : {}),
      },
      ...(hasBody ? { body } : {}),
    }),
  )
}

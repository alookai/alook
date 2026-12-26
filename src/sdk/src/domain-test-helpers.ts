import { expect, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import { createAlookClient } from "./client"

const okHeaders = { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) }
const ORIGIN = "https://alook.test"

export type RecordedCall = {
  sig: string
  headers: Headers
  init?: RequestInit
}

export function createRecordedClient(token: string | undefined = "aac_test", bypassReadDecoder = false) {
  const calls: RecordedCall[] = []
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const m = (init?.method ?? "GET").toUpperCase()
    calls.push({
      sig: `${m} ${String(input).replace(`${ORIGIN}/api/community`, "")}`,
      headers: new Headers(init?.headers),
      init,
    })
    return Response.json({ ok: true }, { headers: okHeaders })
  })
  const client = createAlookClient({
    baseUrl: ORIGIN,
    ...(token !== undefined ? { token } : {}),
    fetch: fetchMock as never,
    ...(bypassReadDecoder ? { hooks: { getCommunityReadDecoder: () => (_p, _m, _r, v) => v } } : {}),
  })
  return { client, calls }
}

export async function expectRoutes(
  pairs: Array<[Promise<unknown>, string]>,
  calls: RecordedCall[],
) {
  await Promise.all(pairs.map(([p]) => p))
  expect(calls.map((c) => c.sig)).toEqual(pairs.map(([, sig]) => sig))
}

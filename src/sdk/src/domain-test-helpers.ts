import { expect, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import { createAlookClient } from "./client"
import type { AlookStreamSocketLike } from "./stream"

export class FakeSocket implements AlookStreamSocketLike {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static instances: FakeSocket[] = []
  readyState = FakeSocket.CONNECTING
  sent: string[] = []
  closeCalls: Array<{ code?: number; reason?: string }> = []
  throwOnSend = false
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null

  constructor(public readonly url: string) {
    FakeSocket.instances.push(this)
  }

  send(data: string) {
    if (this.throwOnSend) throw new Error("send boom")
    this.sent.push(data)
  }

  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
  }

  emitOpen() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.({})
  }

  emitMessage(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) })
  }

  emitEvent(frame: Record<string, unknown>) {
    const needsVer = typeof frame.type === "string"
      && frame.type.startsWith("community:")
      && !frame.type.startsWith("community:events.batch")
      && frame.schemaVersion === undefined
    this.emitMessage(needsVer ? { ...frame, schemaVersion: COMMUNITY_CONTRACT_VERSION } : frame)
  }

  emitAuthOk(contract: number = COMMUNITY_CONTRACT_VERSION) {
    this.emitOpen()
    this.emitMessage({ type: "auth.ok", communityContract: contract })
  }

  emitClose(code = 1006, reason = "") {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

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

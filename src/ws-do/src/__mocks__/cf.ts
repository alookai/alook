import { vi, type Mock } from "vitest"

// --- DurableObjectState context mock ---

export function createMockCtx() {
  const webSockets: MockWebSocket[] = []

  const acceptWebSocket = vi.fn((ws: MockWebSocket) => {
    webSockets.push(ws)
  })
  const getWebSockets = vi.fn(() => webSockets)
  const setWebSocketAutoResponse = vi.fn()

  // In-memory KV — matches the ctx.storage.{get,put,delete,setAlarm,getAlarm}
  // surface ws-durable.ts uses. Any additional method can be stubbed inline.
  const store = new Map<string, unknown>()
  let alarm: number | null = null
  const storage = {
    get: vi.fn(async (key: string) => {
      if (Array.isArray(key)) {
        const out = new Map<string, unknown>()
        for (const k of key as string[]) {
          if (store.has(k)) out.set(k, store.get(k))
        }
        return out
      }
      return store.get(key)
    }),
    put: vi.fn(async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === "string") {
        store.set(keyOrEntries, value)
      } else {
        for (const [k, v] of Object.entries(keyOrEntries)) store.set(k, v)
      }
    }),
    delete: vi.fn(async (keyOrKeys: string | string[]) => {
      if (Array.isArray(keyOrKeys)) {
        let deleted = 0
        for (const k of keyOrKeys) {
          if (store.delete(k)) deleted += 1
        }
        return deleted
      }
      return store.delete(keyOrKeys)
    }),
    list: vi.fn(async (opts?: { prefix?: string }) => {
      const prefix = opts?.prefix ?? ""
      const out = new Map<string, unknown>()
      for (const [k, v] of store.entries()) {
        if (!prefix || k.startsWith(prefix)) out.set(k, v)
      }
      return out
    }),
    setAlarm: vi.fn(async (t: number) => { alarm = t }),
    deleteAlarm: vi.fn(async () => { alarm = null }),
    getAlarm: vi.fn(async () => alarm),
  }

  return {
    ctx: {
      acceptWebSocket,
      getWebSockets,
      setWebSocketAutoResponse,
      storage,
    } as unknown as DurableObjectState,
    acceptWebSocket,
    getWebSockets,
    setWebSocketAutoResponse,
    webSockets,
    storage,
    store,
  }
}

// --- WebSocket mock ---

export interface MockWebSocket {
  readyState: number
  send: Mock<(data: unknown) => void>
  close: Mock<(code?: number, reason?: string) => void>
  serializeAttachment: Mock<(val: unknown) => void>
  deserializeAttachment: Mock<() => unknown>
  _attachment: unknown
}

export function createMockWebSocket(readyState = WebSocket.OPEN): MockWebSocket {
  let attachment: unknown = null
  const ws: MockWebSocket = {
    readyState,
    send: vi.fn<(data: unknown) => void>(),
    close: vi.fn<(code?: number, reason?: string) => void>(),
    serializeAttachment: vi.fn<(val: unknown) => void>((val: unknown) => { attachment = val }),
    deserializeAttachment: vi.fn<() => unknown>(() => attachment),
    _attachment: null,
  }
  // Keep _attachment as a getter for test inspection
  Object.defineProperty(ws, "_attachment", { get: () => attachment })
  return ws
}

export function createUserSocket(overrides: Record<string, unknown> = {}): MockWebSocket {
  const ws = createMockWebSocket()
  ws.serializeAttachment({
    type: "user",
    authenticated: true,
    ...overrides,
  })
  return ws
}

// --- DurableObjectNamespace / Stub mock ---

export function createMockDONamespace() {
  const stubFetch = vi.fn().mockResolvedValue(new Response("ok"))
  const stub = { fetch: stubFetch } as unknown as DurableObjectStub
  const get = vi.fn().mockReturnValue(stub)
  const idFromName = vi.fn().mockReturnValue("mock-do-id")

  return {
    namespace: { idFromName, get } as unknown as DurableObjectNamespace,
    idFromName,
    get,
    stub,
    stubFetch,
  }
}

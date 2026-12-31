import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { vi } from "vitest"
import type { ApiEnv } from "../types"

export function makeFakeR2Bucket(
  initialEntries: Record<string, { bytes: Uint8Array; contentType?: string | null; etag?: string }> = {},
) {
  const objects = new Map<
    string,
    { bytes: Uint8Array; contentType?: string | null; etag: string; customMetadata?: Record<string, string> }
  >(
    Object.entries(initialEntries).map(([key, entry]) => [
      key,
      {
        bytes: entry.bytes,
        contentType: entry.contentType,
        etag: entry.etag ?? `"etag-${key}"`,
      },
    ]),
  )
  const cancel = vi.fn(async () => undefined)
  const put = vi.fn(
    async (
      key: string,
      value: File | ArrayBuffer | Uint8Array | string,
      opts?: {
        httpMetadata?: { contentType?: string }
        customMetadata?: Record<string, string>
        onlyIf?: { etagMatches?: string }
      },
    ) => {
      if (opts?.onlyIf?.etagMatches) {
        const existing = objects.get(key)
        if (!existing || existing.etag !== opts.onlyIf.etagMatches) return null
      }
      const bytes =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(await value.arrayBuffer())
      const etag = `etag_${key}_${bytes.byteLength}`
      const httpEtag = `"${etag}"`
      objects.set(key, {
        bytes,
        contentType: opts?.httpMetadata?.contentType ?? "application/octet-stream",
        etag,
        customMetadata: opts?.customMetadata,
      })
      return { key, etag, httpEtag, size: bytes.byteLength }
    },
  )
  const head = vi.fn(async (key: string) => {
    const entry = objects.get(key)
    if (!entry) return null
    const httpEtag = entry.etag.startsWith('"') ? entry.etag : `"${entry.etag}"`
    return {
      key,
      etag: entry.etag,
      httpEtag,
      size: entry.bytes.byteLength,
      httpMetadata: entry.contentType === null ? {} : { contentType: entry.contentType ?? "image/png" },
      customMetadata: entry.customMetadata,
    }
  })
  const get = vi.fn(async (key: string, opts?: { onlyIf?: Headers | { etagDoesNotMatch?: string } }) => {
    const entry = objects.get(key)
    if (!entry) return null
    const httpEtag = entry.etag.startsWith('"') ? entry.etag : `"${entry.etag}"`
    const httpMetadata = entry.contentType === null ? {} : { contentType: entry.contentType ?? "image/png" }
    const onlyIf = opts?.onlyIf
    const inm =
      onlyIf instanceof Headers
        ? onlyIf.get("if-none-match")
        : onlyIf && typeof onlyIf === "object" && "etagDoesNotMatch" in onlyIf
          ? onlyIf.etagDoesNotMatch?.replace(/^W\//, "")
          : null
    if (inm && inm === httpEtag) {
      return { key, etag: entry.etag, httpEtag, size: entry.bytes.byteLength, httpMetadata }
    }
    return {
      key,
      etag: entry.etag,
      httpEtag,
      size: entry.bytes.byteLength,
      httpMetadata,
      customMetadata: entry.customMetadata,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(entry.bytes)
          controller.close()
        },
        cancel,
      }),
      text: async () => new TextDecoder().decode(entry.bytes),
      arrayBuffer: async () =>
        entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength),
    }
  })
  const del = vi.fn(async (key: string | string[]) => {
    for (const k of Array.isArray(key) ? key : [key]) objects.delete(k)
  })
  const list = vi.fn(async (opts?: { prefix?: string }) => {
    const prefix = opts?.prefix ?? ""
    return { objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }
  })
  return {
    objects,
    cancel,
    get,
    put,
    head,
    delete: del,
    list,
    bucket: { get, put, head, delete: del, list } as unknown as R2Bucket,
  }
}

export function makeSampleOwnerAuth(overrides: Record<string, unknown> = {}) {
  return {
    v: 1 as const,
    alg: "ed25519" as const,
    keyId: "B".repeat(22),
    pubKey: "A".repeat(43),
    ownerUserId: "owner-1",
    machineId: "mach-1",
    scope: "pii:manage" as const,
    nonce: "N".repeat(24),
    iat: 1_700_000_000_000,
    exp: 1_700_000_060_000,
    payloadHash: "a".repeat(64),
    sig: "C".repeat(86),
    ...overrides,
  }
}

export function makeSignedSessionCookie(
  secret: string,
  token = "tok_test",
  secure = true,
): string {
  const sig = createHmac("sha256", secret).update(token).digest("base64")
  const name = secure ? "__Secure-better-auth.session_token" : "better-auth.session_token"
  return `${name}=${encodeURIComponent(`${token}.${sig}`)}`
}

export function makeHumanHeaders(
  secret: string,
  token = "tok_test",
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    Cookie: makeSignedSessionCookie(secret, token),
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  }
}

export function makeApiEnv(
  secret: string,
  options: {
    wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
    overrides?: Partial<ApiEnv>
  } = {},
): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { delete: vi.fn(async () => undefined) } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch:
        options.wsFetch
        ?? vi.fn(async (input: string | URL | Request) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          return url.includes("/rate-limit/check")
            ? Response.json({ allowed: true })
            : Response.json({ sent: 1 })
        }),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: secret,
    ...options.overrides,
  } as ApiEnv
}

export function makeExecutionCtx() {
  const pending: Promise<unknown>[] = []
  return {
    ctx: {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise)
      },
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext,
    flush: async () => {
      await Promise.all(pending)
    },
  }
}

export function makeHumanSession(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "sess_1",
    userId: "human_1",
    email: "human@example.test",
    expiresAt: "2099-01-01T00:00:00.000Z",
    isBot: false,
    deletedAt: null,
    ...overrides,
  }
}

export function makeRunnerKeyAuth(overrides: Record<string, unknown> = {}) {
  const machineId = typeof overrides.machineId === "string" ? overrides.machineId : "m_1"
  return {
    userId: "owner_1",
    machineId,
    agentId: "bot_1",
    botUser: { isBot: true, deletedAt: null },
    binding: { machineId, isActive: true },
    ...overrides,
  }
}

export function makeChannelSurfaceContext(overrides: Record<string, unknown> = {}) {
  return {
    channel: {
      id: "ch_1",
      serverId: "srv_1",
      name: "general",
      type: "text",
      topic: "",
      position: 0,
      categoryId: null,
      creatorId: "human_1",
      parentChannelId: null,
      parentMessageId: null,
      archived: false,
      lastMessageAt: null,
      messageCount: 0,
      botDefaultPermission: "write",
      postingPolicy: "everyone",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    hasAnchorAccess: true,
    anchorCategoryPrivate: false,
    parentExists: false,
    parentServerId: null,
    parentCreatorId: null,
    parentPostingPolicy: null,
    parentBotDefaultPermission: null,
    serverMemberId: "human_1",
    serverMemberRole: "member",
    isBot: false,
    permissionOverride: null,
    isAllowedPoster: false,
    dmOtherUserId: null,
    dmBlocked: false,
    dmAreFriends: false,
    ...overrides,
  }
}

type AppLike = {
  request: (
    input: string | URL | Request,
    requestInit?: RequestInit,
    Env?: ApiEnv,
    executionCtx?: ExecutionContext,
  ) => Response | Promise<Response>
}

export function makeMockDbServices(extra: Record<string, unknown> = {}) {
  return {
    getDb: vi.fn(() => ({ kind: "read-db", ...extra })),
    getPrimaryDb: vi.fn(() => ({ kind: "primary-db", ...extra })),
  }
}

export async function mockSharedDbQueries(
  overrides: Record<string, Record<string, unknown>>,
  opts: { preserveD1Retry?: boolean } = {},
) {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  const queries = { ...actual.queries } as Record<string, Record<string, unknown>>
  for (const [group, fns] of Object.entries(overrides)) {
    queries[group] = { ...queries[group], ...fns }
  }
  return {
    ...actual,
    ...(opts.preserveD1Retry ? {} : { withD1Retry: (op: () => unknown) => op() }),
    queries,
  }
}

export function createRouteRequester(
  app: AppLike,
  secret: string,
  opts: { token?: string; makeEnv?: () => ApiEnv } = {},
) {
  const defaultToken = opts.token ?? "tok_test"
  const buildEnv = opts.makeEnv ?? (() => makeApiEnv(secret))
  const toUrl = (path: string) => (path.startsWith("http") ? path : `https://alook.ai${path}`)

  const send = (
    method: string,
    path: string,
    options: {
      headers?: Record<string, string>
      body?: unknown
      rawBody?: BodyInit
      env?: ApiEnv
      execCtx?: ExecutionContext
    } = {},
  ) => {
    const headers: Record<string, string> = { ...options.headers }
    let body = options.rawBody
    if (options.body !== undefined) {
      headers["Content-Type"] ??= "application/json"
      body = JSON.stringify(options.body)
    }
    const init: RequestInit = { method, headers, ...(body !== undefined ? { body } : {}) }
    return app.request(toUrl(path), init, options.env ?? buildEnv(), options.execCtx)
  }

  return {
    human: (
      method: string,
      path: string,
      options: {
        body?: unknown
        rawBody?: BodyInit
        headers?: Record<string, string>
        token?: string
        env?: ApiEnv
        execCtx?: ExecutionContext
      } = {},
    ) =>
      send(method, path, {
        ...options,
        headers: makeHumanHeaders(secret, options.token ?? defaultToken, options.headers),
      }),
    bot: (
      method: string,
      path: string,
      options: {
        body?: unknown
        rawBody?: BodyInit
        headers?: Record<string, string>
        bearer?: string
        env?: ApiEnv
        execCtx?: ExecutionContext
      } = {},
    ) =>
      send(method, path, {
        ...options,
        headers: { Authorization: `Bearer ${options.bearer ?? "crk_bot"}`, ...options.headers },
      }),
    raw: send,
  }
}

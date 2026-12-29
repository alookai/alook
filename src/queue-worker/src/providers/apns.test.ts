import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createApnsProviderTokenProvider,
  PushProviderError,
  sendApnsDismissNotification,
  sendApnsNotification,
} from "./apns"

const payload = {
  notificationId: "4cb8126e-4842-5c26-8d3f-02031c3d014b",
  title: "Studio · #announcements · Release notes",
  body: "Alice: Hello",
  route: {
    notificationId: "4cb8126e-4842-5c26-8d3f-02031c3d014b",
    messageId: "message-1",
    targetId: "channel-1",
    viewerUserId: "user-1",
  },
}

function input(environment: "sandbox" | "production" = "production") {
  return {
    providerToken: "provider-token",
    providerEnvironment: environment,
    payload,
    config: {
      teamId: "test-team",
      keyId: "test-key",
      privateKey: "-----BEGIN PRIVATE KEY-----\ndGVzdC1wcml2YXRlLWtleQ==\n-----END PRIVATE KEY-----",
      topic: "app.test",
    },
  }
}

async function createEcPrivateKeyPem(): Promise<string> {
  const keyPair = await crypto.subtle.generateKey({
    name: "ECDSA",
    namedCurve: "P-256",
  }, true, ["sign", "verify"]) as CryptoKeyPair
  const privateKey = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)
  const encoded = Buffer.from(privateKey).toString("base64")
  const lines = encoded.match(/.{1,64}/gu) ?? []
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----`
}

describe("APNs adapter", () => {
  afterEach(() => vi.restoreAllMocks())

  it("signs a real provider JWT and uses the default send dependencies", async () => {
    const originalFetch = globalThis.fetch
    const fetchMock = vi.fn(function (this: unknown, _input: RequestInfo | URL, _init?: RequestInit) {
      return Promise.resolve(new Response(null, { status: 200 }))
    })
    globalThis.fetch = fetchMock as typeof fetch
    vi.resetModules()

    try {
      const { sendApnsNotification: sendWithFreshDefaults } = await import("./apns")
      await expect(sendWithFreshDefaults({
        ...input(),
        config: { ...input().config, privateKey: await createEcPrivateKeyPem() },
      })).resolves.toEqual({ outcome: "sent" })

      const [, init] = fetchMock.mock.calls[0]!
      const authorization = (init?.headers as Record<string, string>).authorization
      const [headerPart, claimsPart, signaturePart] = authorization.slice("bearer ".length).split(".")
      expect(JSON.parse(Buffer.from(headerPart!, "base64url").toString())).toEqual({
        alg: "ES256",
        kid: "test-key",
      })
      expect(JSON.parse(Buffer.from(claimsPart!, "base64url").toString())).toMatchObject({
        iss: "test-team",
        iat: expect.any(Number),
      })
      expect(signaturePart).not.toBe("")
      expect(fetchMock.mock.contexts[0]).toBeUndefined()
    } finally {
      globalThis.fetch = originalFetch
      vi.resetModules()
    }
  })

  it("sends the minimal alert with deterministic replace/group identifiers", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
      new Response(null, { status: 200 })
    ))

    await expect(sendApnsNotification(input("sandbox"), {
      fetch: fetchMock as typeof fetch,
      getProviderToken: vi.fn(async () => "signed-token"),
    })).resolves.toEqual({ outcome: "sent" })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe("https://api.sandbox.push.apple.com/3/device/provider-token")
    expect(init?.headers).toMatchObject({
      authorization: "bearer signed-token",
      "apns-topic": "app.test",
      "apns-push-type": "alert",
      "apns-id": payload.notificationId,
      "apns-collapse-id": payload.notificationId,
    })
    expect(JSON.parse(init?.body as string)).toEqual({
      aps: {
        alert: {
          title: "Studio · #announcements · Release notes",
          body: "Alice: Hello",
        },
        sound: "default",
        "thread-id": "channel-1",
      },
      ...payload.route,
    })
  })

  it("forwards optional serverId and numeric seq in APNs userInfo", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
      new Response(null, { status: 200 })
    ))
    const serverPayload = {
      ...payload,
      route: { ...payload.route, serverId: "server-1", seq: 42 },
    }
    await expect(sendApnsNotification({ ...input("sandbox"), payload: serverPayload }, {
      fetch: fetchMock as typeof fetch,
      getProviderToken: vi.fn(async () => "signed-token"),
    })).resolves.toEqual({ outcome: "sent" })

    const [, init] = fetchMock.mock.calls[0]!
    expect(JSON.parse(init?.body as string)).toMatchObject({
      serverId: "server-1",
      seq: 42,
    })
  })

  it.each(["BadDeviceToken", "BadPath", "DeviceTokenNotForTopic", "Unregistered"])(
    "classifies %s as an invalid device token",
    async (reason) => {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
        Response.json({ reason }, { status: 400 })
      ))
      await expect(sendApnsNotification(input(), {
        fetch: fetchMock as typeof fetch,
        getProviderToken: vi.fn(async () => "signed-token"),
      })).resolves.toEqual({ outcome: "invalid-token" })
    },
  )

  it.each([410, 414])("classifies HTTP %s as an invalid device token without throwing", async (status) => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
      new Response(null, { status })
    ))
    await expect(sendApnsNotification(input(), {
      fetch: fetchMock as typeof fetch,
      getProviderToken: vi.fn(async () => "signed-token"),
    })).resolves.toEqual({ outcome: "invalid-token" })
  })

  it("throws a token-free provider error for other failures", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
      Response.json({ reason: "TooManyRequests" }, { status: 429 })
    ))
    const result = sendApnsNotification(input(), {
      fetch: fetchMock as typeof fetch,
      getProviderToken: vi.fn(async () => "signed-token"),
    })
    await expect(result).rejects.toEqual(expect.objectContaining<Partial<PushProviderError>>({
      provider: "apns",
      stage: "provider_send",
      status: 429,
      reason: "TooManyRequests",
    }))
    await expect(result).rejects.not.toThrow(/provider-token|Hello/)
  })

  it("classifies credential fingerprint failures without retaining the raw error", async () => {
    const getProviderToken = createApnsProviderTokenProvider()
    const result = sendApnsNotification({
      ...input(),
      config: { ...input().config, privateKey: "sensitive-invalid-***" },
    }, {
      fetch: vi.fn() as typeof fetch,
      getProviderToken,
    })

    await expect(result).rejects.toMatchObject({
      provider: "apns",
      stage: "credential_fingerprint",
    })
    await expect(result).rejects.not.toThrow(/sensitive-invalid/)
  })

  it("classifies provider key import failures", async () => {
    const getProviderToken = createApnsProviderTokenProvider()
    const result = sendApnsNotification(input(), {
      fetch: vi.fn() as typeof fetch,
      getProviderToken,
    })

    await expect(result).rejects.toMatchObject({
      provider: "apns",
      stage: "key_import",
    })
  })

  it("classifies provider signing failures", async () => {
    const privateKey = await createEcPrivateKeyPem()
    vi.spyOn(crypto.subtle, "sign").mockRejectedValueOnce(new TypeError("sensitive-sign"))
    const getProviderToken = createApnsProviderTokenProvider()
    const result = sendApnsNotification({
      ...input(),
      config: { ...input().config, privateKey },
    }, {
      fetch: vi.fn() as typeof fetch,
      getProviderToken,
    })

    await expect(result).rejects.toMatchObject({
      provider: "apns",
      stage: "sign",
      errorName: "TypeError",
    })
    await expect(result).rejects.not.toThrow(/sensitive-sign/)
  })

  it("classifies provider transport failures", async () => {
    const result = sendApnsNotification(input(), {
      fetch: vi.fn(async () => { throw new TypeError("sensitive-send") }) as typeof fetch,
      getProviderToken: vi.fn(async () => "signed-token"),
    })

    await expect(result).rejects.toMatchObject({
      provider: "apns",
      stage: "provider_send",
      errorName: "TypeError",
    })
    await expect(result).rejects.not.toThrow(/sensitive-send/)
  })

  it("reuses one provider token across device/topic/environment sends until refresh", async () => {
    let now = 1_700_000_000_000
    const createProviderToken = vi.fn(async (_config, issuedAt = 0) => (
      `signed-${issuedAt}`
    ))
    const getProviderToken = createApnsProviderTokenProvider({
      createProviderToken,
      now: () => now,
    })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
      new Response(null, { status: 200 })
    ))
    const dependencies = { fetch: fetchMock as typeof fetch, getProviderToken }

    await sendApnsNotification(input(), dependencies)
    now += 20 * 60 * 1000
    await sendApnsNotification({
      ...input("sandbox"),
      providerToken: "provider-token-2",
      config: { ...input().config, topic: "app.other" },
    }, dependencies)
    now += 29 * 60 * 1000
    await sendApnsNotification({ ...input(), providerToken: "provider-token-3" }, dependencies)
    expect(createProviderToken).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls.map(([, init]) => (
      (init?.headers as Record<string, string>).authorization
    ))).toEqual([
      "bearer signed-1700000000000",
      "bearer signed-1700000000000",
      "bearer signed-1700000000000",
    ])

    now += 60 * 1000
    await sendApnsNotification(input(), dependencies)
    expect(createProviderToken).toHaveBeenCalledTimes(2)
    expect((fetchMock.mock.calls[3]![1]?.headers as Record<string, string>).authorization)
      .toBe("bearer signed-1700003000000")
  })

  it("single-flights concurrent device sends through one provider-token signature", async () => {
    let releaseSignature: ((token: string) => void) | undefined
    const createProviderToken = vi.fn(() => new Promise<string>((resolve) => {
      releaseSignature = resolve
    }))
    const getProviderToken = createApnsProviderTokenProvider({
      createProviderToken,
      now: () => 1_700_000_000_000,
    })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
      new Response(null, { status: 200 })
    ))
    const dependencies = { fetch: fetchMock as typeof fetch, getProviderToken }

    const sends = Promise.all([
      sendApnsNotification(input(), dependencies),
      sendApnsNotification({ ...input(), providerToken: "provider-token-2" }, dependencies),
      sendApnsNotification({ ...input(), providerToken: "provider-token-3" }, dependencies),
    ])
    await vi.waitFor(() => expect(createProviderToken).toHaveBeenCalledTimes(1))
    expect(fetchMock).not.toHaveBeenCalled()
    releaseSignature?.("shared-token")
    await expect(sends).resolves.toEqual([
      { outcome: "sent" },
      { outcome: "sent" },
      { outcome: "sent" },
    ])
    expect(createProviderToken).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls.map(([, init]) => (
      (init?.headers as Record<string, string>).authorization
    ))).toEqual([
      "bearer shared-token",
      "bearer shared-token",
      "bearer shared-token",
    ])
  })

  it("falls back after refresh failure only while the prior APNs token is under 60 minutes", async () => {
    const issuedAt = 1_700_000_000_000
    let now = issuedAt
    const createProviderToken = vi.fn()
      .mockResolvedValueOnce("initial-token")
      .mockRejectedValueOnce(new Error("refresh failed before expiry"))
      .mockRejectedValueOnce(new Error("refresh failed at expiry"))
    const getProviderToken = createApnsProviderTokenProvider({
      createFingerprint: async (config) => config.keyId,
      createProviderToken,
      now: () => now,
    })

    await expect(getProviderToken(input().config)).resolves.toBe("initial-token")
    now = issuedAt + (60 * 60 * 1000) - 1
    await expect(Promise.all([
      getProviderToken(input().config),
      getProviderToken(input().config),
    ])).resolves.toEqual(["initial-token", "initial-token"])

    now += 1
    await expect(getProviderToken(input().config)).rejects.toThrow("refresh failed at expiry")
    expect(createProviderToken).toHaveBeenCalledTimes(3)
  })

  it("keys authority by credentials but not by topic", async () => {
    const createProviderToken = vi.fn(async (config) => (
      `token-${config.teamId}-${config.keyId}-${config.privateKey}`
    ))
    const getProviderToken = createApnsProviderTokenProvider({ createProviderToken })
    const base = input().config
    const differentTopic = { ...base, topic: "app.other" }
    const escapedNewlines = { ...base, privateKey: base.privateKey.replace(/\n/gu, "\\n") }
    const differentPrivateKey = {
      ...base,
      privateKey: "-----BEGIN PRIVATE KEY-----\nb3RoZXI=\n-----END PRIVATE KEY-----",
    }

    const tokens = await Promise.all([
      getProviderToken(base),
      getProviderToken(differentTopic),
      getProviderToken(escapedNewlines),
      getProviderToken({ ...base, teamId: "team-other" }),
      getProviderToken({ ...base, keyId: "key-other" }),
      getProviderToken(differentPrivateKey),
    ])

    expect(tokens[0]).toBe(tokens[1])
    expect(tokens[0]).toBe(tokens[2])
    expect(new Set(tokens).size).toBe(4)
    expect(createProviderToken).toHaveBeenCalledTimes(4)
  })

  it("sends zero-PII background silent dismiss pushes with priority 5 and collapse id", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
      new Response(null, { status: 200 })
    ))
    await expect(sendApnsDismissNotification({
      providerToken: "provider-token",
      providerEnvironment: "sandbox",
      collapseId: "dismiss-0123456789abcdef0123456789abcdef",
      payload: {
        viewerUserId: "user-1",
        targetId: "channel-1",
        readThroughSeq: 42,
        issuedAtMs: 1_700_000_000_000,
      },
      config: input().config,
    }, {
      fetch: fetchMock as typeof fetch,
      getProviderToken: vi.fn(async () => "signed-token"),
    })).resolves.toEqual({ outcome: "sent" })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe("https://api.sandbox.push.apple.com/3/device/provider-token")
    expect(init?.headers).toMatchObject({
      "apns-push-type": "background",
      "apns-priority": "5",
      "apns-collapse-id": "dismiss-0123456789abcdef0123456789abcdef",
      "apns-topic": "app.test",
    })
    const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
    expect(parsed).toEqual({
      aps: { "content-available": 1 },
      kind: "dismiss",
      viewerUserId: "user-1",
      targetId: "channel-1",
      readThroughSeq: 42,
      issuedAtMs: 1_700_000_000_000,
    })

    const invalidFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
      Response.json({ reason: "Unregistered" }, { status: 410 })
    ))
    await expect(sendApnsDismissNotification({
      providerToken: "stale-token",
      providerEnvironment: "production",
      collapseId: "dismiss-0123456789abcdef0123456789abcdef",
      payload: { viewerUserId: "user-1", scope: "dm", issuedAtMs: 1_700_000_000_001 },
      config: input().config,
    }, {
      fetch: invalidFetch as typeof fetch,
      getProviderToken: vi.fn(async () => "signed-token"),
    })).resolves.toEqual({ outcome: "invalid-token" })
    const [, scopeInit] = invalidFetch.mock.calls[0]!
    expect(JSON.parse(String(scopeInit?.body))).toEqual({
      aps: { "content-available": 1 },
      kind: "dismiss",
      viewerUserId: "user-1",
      scope: "dm",
      issuedAtMs: 1_700_000_000_001,
    })
  })
})

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearReleaseHostGitHubOidcJwksCache,
  RELEASE_HOST_GITHUB_OIDC_AUDIENCE,
  RELEASE_HOST_GITHUB_OIDC_ISSUER,
  RELEASE_HOST_GITHUB_OIDC_JWKS_URL,
  RELEASE_HOST_GITHUB_OIDC_REF,
  RELEASE_HOST_GITHUB_OIDC_REPOSITORY,
  RELEASE_HOST_GITHUB_OIDC_REPOSITORY_OWNER,
  RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF,
  verifyReleaseHostGitHubOidcToken,
} from "./github-oidc"
import { RELEASE_HOST_MAX_BYTES } from "./routes"
import type { ReleaseHostFetchFn } from "./upstream"

interface TestKeyMaterial {
  kid: string
  privateKey: CryptoKey
  publicJwk: Record<string, unknown>
}

function toBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

async function generateTestKey(kid: string): Promise<TestKeyMaterial> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      kty: jwk.kty,
      n: jwk.n,
      e: jwk.e,
      kid,
      use: "sig",
      alg: "RS256",
    },
  }
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const encodedHeader = toBase64Url(JSON.stringify(header))
  const encodedPayload = toBase64Url(JSON.stringify(payload))
  const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`)
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, privateKey, signingInput),
  )
  return `${encodedHeader}.${encodedPayload}.${toBase64Url(signature)}`
}

const FIXED_NOW_MS = Date.parse("2026-12-24T05:00:00Z")
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000)

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: RELEASE_HOST_GITHUB_OIDC_ISSUER,
    aud: RELEASE_HOST_GITHUB_OIDC_AUDIENCE,
    repository: RELEASE_HOST_GITHUB_OIDC_REPOSITORY,
    repository_owner: RELEASE_HOST_GITHUB_OIDC_REPOSITORY_OWNER,
    ref: RELEASE_HOST_GITHUB_OIDC_REF,
    event_name: "push",
    job_workflow_ref: RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF,
    workflow_ref: RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF,
    iat: FIXED_NOW_SEC - 10,
    nbf: FIXED_NOW_SEC - 10,
    exp: FIXED_NOW_SEC + 300,
    ...overrides,
  }
}

describe("verifyReleaseHostGitHubOidcToken", () => {
  beforeEach(() => {
    clearReleaseHostGitHubOidcJwksCache()
  })

  it.each(["push", "workflow_dispatch"] as const)(
    "verifies valid RS256 GitHub OIDC token for %s and enforces redirect: manual on JWKS fetch",
    async (eventName) => {
      const key = await generateTestKey("rh-key-1")
      const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input, init) => {
        expect(String(input)).toBe(RELEASE_HOST_GITHUB_OIDC_JWKS_URL)
        expect(init?.redirect).toBe("manual")
        return new Response(JSON.stringify({ keys: [key.publicJwk] }), {
          status: 200,
          headers: { "Content-Encoding": "gzip", "Content-Length": "42" },
        })
      })
      const token = await signJwt(
        key.privateKey,
        { alg: "RS256", typ: "JWT", kid: key.kid },
        validClaims({ event_name: eventName }),
      )

      const result = await verifyReleaseHostGitHubOidcToken(token, { fetchFn, nowMs: FIXED_NOW_MS })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.claims.event_name).toBe(eventName)
        expect(result.claims.aud).toBe(RELEASE_HOST_GITHUB_OIDC_AUDIENCE)
      }
      expect(fetchFn).toHaveBeenCalledTimes(1)
    },
  )

  it("caches JWKS in-isolate, enforces 60s unknown-kid cooldown, and refreshes after cooldown", async () => {
    const key1 = await generateTestKey("rh-key-1")
    const key2 = await generateTestKey("rh-key-2")
    const fetchFn = vi
      .fn<ReleaseHostFetchFn>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ keys: [key1.publicJwk] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ keys: [key2.publicJwk] }), { status: 200 }))

    const token1 = await signJwt(key1.privateKey, { alg: "RS256", kid: key1.kid }, validClaims())
    const token2 = await signJwt(key2.privateKey, { alg: "RS256", kid: key2.kid }, validClaims())

    expect((await verifyReleaseHostGitHubOidcToken(token1, { fetchFn, nowMs: FIXED_NOW_MS })).ok).toBe(true)
    expect((await verifyReleaseHostGitHubOidcToken(token1, { fetchFn, nowMs: FIXED_NOW_MS + 1_000 })).ok).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // Within 60s cooldown unknown kid fails without refetching JWKS.
    expect(await verifyReleaseHostGitHubOidcToken(token2, { fetchFn, nowMs: FIXED_NOW_MS + 5_000 })).toMatchObject({
      ok: false,
      status: 401,
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // After 60s cooldown unknown kid triggers one JWKS refresh and succeeds.
    expect((await verifyReleaseHostGitHubOidcToken(token2, { fetchFn, nowMs: FIXED_NOW_MS + 61_000 })).ok).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it("rejects malformed JWTs, bad signatures, wrong alg, and expired/future timestamps with 401", async () => {
    const key1 = await generateTestKey("rh-key-1")
    const key2 = await generateTestKey("rh-key-2")
    const fetchFn = vi.fn<ReleaseHostFetchFn>(async () =>
      new Response(JSON.stringify({ keys: [key1.publicJwk] }), { status: 200 }),
    )

    expect(await verifyReleaseHostGitHubOidcToken("bad-jwt", { fetchFn, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 401,
    })

    const wrongKey = await signJwt(key2.privateKey, { alg: "RS256", kid: key1.kid }, validClaims())
    expect(await verifyReleaseHostGitHubOidcToken(wrongKey, { fetchFn, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 401,
    })

    const hs256 = await signJwt(key1.privateKey, { alg: "HS256", kid: key1.kid }, validClaims())
    expect(await verifyReleaseHostGitHubOidcToken(hs256, { fetchFn, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 401,
    })

    const withinSkew = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: key1.kid },
      validClaims({ exp: FIXED_NOW_SEC - 30 }),
    )
    expect((await verifyReleaseHostGitHubOidcToken(withinSkew, { fetchFn, nowMs: FIXED_NOW_MS })).ok).toBe(true)

    const expired = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: key1.kid },
      validClaims({ exp: FIXED_NOW_SEC - 61 }),
    )
    expect(await verifyReleaseHostGitHubOidcToken(expired, { fetchFn, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 401,
    })

    const futureNbf = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: key1.kid },
      validClaims({ nbf: FIXED_NOW_SEC + 61 }),
    )
    expect(await verifyReleaseHostGitHubOidcToken(futureNbf, { fetchFn, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 401,
    })

    const futureIat = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: key1.kid },
      validClaims({ iat: FIXED_NOW_SEC + 61 }),
    )
    expect(await verifyReleaseHostGitHubOidcToken(futureIat, { fetchFn, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 401,
    })
  })

  it.each([
    ["wrong iss", { iss: "https://evil.example.com" }],
    ["wrong aud", { aud: "https://alook.ai" }],
    ["wrong repository", { repository: "evil/alook" }],
    ["wrong repository_owner", { repository_owner: "evil" }],
    ["non-main ref", { ref: "refs/heads/dev" }],
    ["pull_request event", { event_name: "pull_request" }],
    ["wrong job_workflow_ref", { job_workflow_ref: "alookai/alook/.github/workflows/ci.yml@refs/heads/main" }],
    ["wrong workflow_ref", { workflow_ref: "alookai/alook/.github/workflows/sync-releases.yml@refs/heads/main" }],
  ])("rejects unauthorized claim (%s) with 403", async (_label, badClaim) => {
    const key = await generateTestKey("rh-claims")
    const fetchFn = vi.fn<ReleaseHostFetchFn>(async () =>
      new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
    )
    const token = await signJwt(key.privateKey, { alg: "RS256", kid: key.kid }, validClaims(badClaim))
    expect(await verifyReleaseHostGitHubOidcToken(token, { fetchFn, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 403,
    })
  })

  it("returns 503 when JWKS fetch fails, redirects, or exceeds byte cap", async () => {
    const key = await generateTestKey("rh-jwks-err")
    const token = await signJwt(key.privateKey, { alg: "RS256", kid: key.kid }, validClaims())

    const fetch502 = vi.fn<ReleaseHostFetchFn>(async () => new Response("bad gateway", { status: 502 }))
    expect(await verifyReleaseHostGitHubOidcToken(token, { fetchFn: fetch502, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 503,
    })

    const fetch302 = vi.fn<ReleaseHostFetchFn>(
      async () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/jwks" } }),
    )
    expect(await verifyReleaseHostGitHubOidcToken(token, { fetchFn: fetch302, nowMs: FIXED_NOW_MS })).toMatchObject({
      ok: false,
      status: 503,
    })

    const fetchOversize = vi.fn<ReleaseHostFetchFn>(async () =>
      new Response("x".repeat(RELEASE_HOST_MAX_BYTES.oidcJwks + 10), { status: 200 }),
    )
    expect(
      await verifyReleaseHostGitHubOidcToken(token, { fetchFn: fetchOversize, nowMs: FIXED_NOW_MS }),
    ).toMatchObject({
      ok: false,
      status: 503,
    })
  })
})

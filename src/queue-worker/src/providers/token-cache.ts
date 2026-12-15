import { runPushProviderStage } from "./diagnostics"
import { base64Url, pemToBytes } from "./token-encoding"

export type CachedTokenGrant = {
  token: string
  refreshIntervalMs: number
  expirationIntervalMs: number
}

type CachedToken = CachedTokenGrant & {
  issuedAtEpochMs: number
}

type TokenFlight = {
  promise: Promise<CachedToken>
  startedAtEpochMs: number
}

type TokenEntry = {
  cached?: CachedToken
  inFlight?: TokenFlight
}

function tokenAge(now: number, issuedAtEpochMs: number): number {
  return Math.max(0, now - issuedAtEpochMs)
}

const MAX_PEM_FINGERPRINT_CACHE_SIZE = 8
const pemFingerprintCache = new Map<string, string>()

export async function createPemCredentialFingerprint(
  provider: "apns" | "fcm",
  parts: readonly string[],
  privateKey: string,
): Promise<string> {
  const cacheKey = JSON.stringify([provider, parts, privateKey])
  const cached = pemFingerprintCache.get(cacheKey)
  if (cached !== undefined) return cached
  const fingerprint = await runPushProviderStage(provider, "credential_fingerprint", async () => {
    const encoded = new TextEncoder().encode(JSON.stringify([
      ...parts,
      base64Url(pemToBytes(privateKey)),
    ]))
    return base64Url(await crypto.subtle.digest("SHA-256", encoded))
  })
  if (pemFingerprintCache.size >= MAX_PEM_FINGERPRINT_CACHE_SIZE) {
    const oldestKey = pemFingerprintCache.keys().next().value
    if (oldestKey !== undefined) pemFingerprintCache.delete(oldestKey)
  }
  pemFingerprintCache.set(cacheKey, fingerprint)
  return fingerprint
}

export function createSingleFlightTokenCache<TConfig, TResult>(options: {
  createToken: (config: TConfig, issuedAtEpochMs: number) => Promise<TResult>
  createFingerprint: (config: TConfig) => Promise<string>
  resolveGrant: (result: TResult) => CachedTokenGrant
  now?: () => number
}): (config: TConfig) => Promise<string> {
  const nowFn = options.now ?? Date.now
  const entryByCredential = new Map<string, TokenEntry>()

  function pruneExpiredEntries(now: number): void {
    for (const [credentialFingerprint, entry] of entryByCredential) {
      if (entry.inFlight) continue
      if (
        !entry.cached
        || tokenAge(now, entry.cached.issuedAtEpochMs) >= entry.cached.expirationIntervalMs
      ) {
        entryByCredential.delete(credentialFingerprint)
      }
    }
  }

  async function settleFlight(
    credentialFingerprint: string,
    entry: TokenEntry,
    flight: TokenFlight,
  ): Promise<string> {
    try {
      const granted = await flight.promise
      if (entryByCredential.get(credentialFingerprint) === entry && entry.inFlight === flight) {
        entry.cached = granted
        entry.inFlight = undefined
      }
      return granted.token
    } catch (error) {
      if (entryByCredential.get(credentialFingerprint) === entry && entry.inFlight === flight) {
        entry.inFlight = undefined
      }
      const entryIsCurrent = entryByCredential.get(credentialFingerprint) === entry
      const fallback = entryIsCurrent ? entry.cached : undefined
      if (
        fallback
        && tokenAge(nowFn(), fallback.issuedAtEpochMs) < fallback.expirationIntervalMs
      ) {
        return fallback.token
      }
      if (entryIsCurrent && !entry.inFlight) {
        entry.cached = undefined
        entryByCredential.delete(credentialFingerprint)
      }
      throw error
    }
  }

  return async (config) => {
    const credentialFingerprint = await options.createFingerprint(config)
    const now = nowFn()
    pruneExpiredEntries(now)
    let entry = entryByCredential.get(credentialFingerprint)
    if (!entry) {
      entry = {}
      entryByCredential.set(credentialFingerprint, entry)
    }
    const cached = entry.cached
    if (entry.inFlight) {
      return settleFlight(credentialFingerprint, entry, entry.inFlight)
    }
    if (cached && tokenAge(now, cached.issuedAtEpochMs) < cached.refreshIntervalMs) {
      return cached.token
    }

    const issuedAtEpochMs = Math.floor(now / 1000) * 1000
    const flight: TokenFlight = {
      promise: Promise.resolve()
        .then(() => options.createToken(config, issuedAtEpochMs))
        .then((result) => ({
          issuedAtEpochMs,
          ...options.resolveGrant(result),
        })),
      startedAtEpochMs: now,
    }
    entry.inFlight = flight
    return settleFlight(credentialFingerprint, entry, flight)
  }
}

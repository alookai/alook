import {
  extractNormalizedEmailDomain,
  getDisposableDomainSet,
  isAllowlistedEmailDomain,
  matchesDomainSet,
  normalizeEmailDomain,
} from "./disposable-email"

const CLOUDFLARE_DOH_URL = "https://cloudflare-dns.com/dns-query"
const DEFAULT_DOH_TIMEOUT_MS = 1_500
const DEFAULT_MAX_CACHE_ENTRIES = 1_024
const ALLOW_TTL_MS = 10 * 60 * 1_000
const DISPOSABLE_MX_TTL_MS = 15 * 60 * 1_000
const NO_MX_TTL_MS = 5 * 60 * 1_000
const DNS_TYPE_MX = 15
const DNS_STATUS_NOERROR = 0
const DNS_STATUS_NXDOMAIN = 3
const MX_DATA_PATTERN = /^\s*(\d+)\s+(\S+)\s*$/u
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/u

export const MAINSTREAM_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "privaterelay.appleid.com",
  "yahoo.com",
  "ymail.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "fastmail.com",
  "fastmail.fm",
  "zoho.com",
  "zohomail.com",
  "gmx.com",
  "gmx.de",
  "web.de",
  "hey.com",
  "duck.com",
  "tuta.com",
  "tuta.io",
  "tutanota.com",
  "yandex.com",
  "yandex.ru",
  "mail.ru",
  "naver.com",
  "daum.net",
  "hanmail.net",
  "docomo.ne.jp",
  "ezweb.ne.jp",
  "softbank.ne.jp",
  "qq.com",
  "foxmail.com",
  "163.com",
  "126.com",
  "yeah.net",
  "sina.com",
  "sina.cn",
  "sohu.com",
  "aliyun.com",
  "139.com",
  "189.cn",
])

export const TRUSTED_MX_ALLOWLIST: ReadonlySet<string> = new Set([
  "google.com",
  "googlemail.com",
  "outlook.com",
  "protection.outlook.com",
  "icloud.com",
  "mail.icloud.com",
  "cloudflare.net",
  "mx.cloudflare.net",
  "improvmx.com",
  "forwardemail.net",
  "protonmail.ch",
  "proton.me",
  "messagingengine.com",
  "fastmail.com",
  "amazonses.com",
  "amazonaws.com",
  "awsapps.com",
  "mailgun.org",
  "sendgrid.net",
  "postmarkapp.com",
  "qq.com",
  "netease.com",
  "mxmail.netease.com",
  "163.com",
  "mxhichina.com",
  "aliyun.com",
  "feishu.cn",
  "larksuite.com",
  "zoho.com",
  "zoho.eu",
  "zoho.in",
  "zohomail.com",
  "mimecast.com",
  "pphosted.com",
  "proofpoint.com",
  "migadu.com",
  "purelymail.com",
  "privateemail.com",
  "porkbun.com",
  "secureserver.net",
  "yandex.net",
  "mail.ru",
  "yahoodns.net",
  "hover.com",
  "titan.email",
  "runbox.com",
  "tutanota.de",
  "tuta.io",
  "mxroute.com",
])

export const DISPOSABLE_MX_HOSTS: ReadonlySet<string> = new Set([
  "smtp.is",
  "mailinator.com",
  "guerrillamail.com",
  "sharklasers.com",
  "yopmail.com",
  "temp-mail.org",
  "tmpmail.org",
  "10minutemail.com",
  "trashmail.com",
  "trashmail.net",
  "maildrop.cc",
  "mailnesia.com",
  "dispostable.com",
  "getnada.com",
  "mohmal.com",
  "emailondeck.com",
  "generator.email",
])

export type ApiEmailMxVerdict =
  | { kind: "allow" }
  | { kind: "no_mx" }
  | { kind: "disposable_mx" }

export interface ApiEmailMxCheckerOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxEntries?: number
  now?: () => number
}

export interface ApiEmailMxCheckCallOptions {
  allowEmails?: ReadonlySet<string>
  fetchImpl?: typeof fetch
}

interface MxCacheEntry {
  verdict: ApiEmailMxVerdict
  expiresAt: number
}

interface DohJsonAnswer {
  type?: unknown
  data?: unknown
}

interface DohJsonResponse {
  Status?: unknown
  TC?: unknown
  Answer?: unknown
}

function ttlForVerdict(verdict: ApiEmailMxVerdict): number {
  if (verdict.kind === "disposable_mx") return DISPOSABLE_MX_TTL_MS
  if (verdict.kind === "no_mx") return NO_MX_TTL_MS
  return ALLOW_TTL_MS
}

function isDisposableMxHost(normalizedHost: string): boolean {
  if (matchesDomainSet(normalizedHost, TRUSTED_MX_ALLOWLIST)) return false
  if (matchesDomainSet(normalizedHost, DISPOSABLE_MX_HOSTS)) return true
  return matchesDomainSet(normalizedHost, getDisposableDomainSet())
}

/**
 * Evaluates a Cloudflare DoH JSON response for MX records.
 *
 * Specification note (RFC 5321 §5.1 implicit-A trade-off): rejecting Status=0
 * responses with zero usable MX records without falling back to an A/AAAA lookup
 * is intentional. Modern legitimate custom/company/edu mail domains publish MX
 * records for deliverability/SPF/DMARC, whereas falling back to A would double
 * DoH subrequests and allow parked throwaway domains with web A records.
 */
function evaluateDohMxResponse(
  payload: unknown,
): { verdict: ApiEmailMxVerdict; cacheable: boolean } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { verdict: { kind: "allow" }, cacheable: false }
  }
  const data = payload as DohJsonResponse
  if (typeof data.Status !== "number" || !Number.isInteger(data.Status)) {
    return { verdict: { kind: "allow" }, cacheable: false }
  }
  if (data.TC === true) {
    return { verdict: { kind: "allow" }, cacheable: false }
  }
  if (data.Status === DNS_STATUS_NXDOMAIN) {
    return { verdict: { kind: "no_mx" }, cacheable: true }
  }
  if (data.Status !== DNS_STATUS_NOERROR) {
    return { verdict: { kind: "allow" }, cacheable: false }
  }

  const answers = Array.isArray(data.Answer) ? (data.Answer as DohJsonAnswer[]) : []
  const validExchanges: string[] = []
  for (const answer of answers) {
    if (!answer || typeof answer !== "object") continue
    if (answer.type !== DNS_TYPE_MX || typeof answer.data !== "string") continue
    const match = MX_DATA_PATTERN.exec(answer.data)
    if (!match) continue
    const rawExchange = match[2]!
    if (rawExchange === ".") {
      return { verdict: { kind: "no_mx" }, cacheable: true }
    }
    const normalizedExchange = normalizeEmailDomain(rawExchange)
    if (!normalizedExchange || IPV4_PATTERN.test(normalizedExchange)) continue
    validExchanges.push(normalizedExchange)
  }

  if (validExchanges.length === 0) {
    return { verdict: { kind: "no_mx" }, cacheable: true }
  }
  for (const exchange of validExchanges) {
    if (isDisposableMxHost(exchange)) {
      return { verdict: { kind: "disposable_mx" }, cacheable: true }
    }
  }
  return { verdict: { kind: "allow" }, cacheable: true }
}

export function shouldSkipEmailMxCheck(
  rawEmail: string,
  options?: { allowEmails?: ReadonlySet<string> },
): boolean {
  const normalizedEmail = rawEmail.trim().toLowerCase()
  if (options?.allowEmails?.has(normalizedEmail)) return true

  const domain = extractNormalizedEmailDomain(rawEmail)
  if (!domain) return true
  if (isAllowlistedEmailDomain(domain)) return true
  return MAINSTREAM_EMAIL_DOMAINS.has(domain)
}

export function createEmailDomainMxChecker(options: ApiEmailMxCheckerOptions = {}) {
  const defaultFetch = options.fetchImpl
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOH_TIMEOUT_MS
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES
  const now = options.now ?? (() => Date.now())

  const cache = new Map<string, MxCacheEntry>()
  const inFlight = new Map<string, Promise<ApiEmailMxVerdict>>()

  function readCache(domain: string): ApiEmailMxVerdict | null {
    const entry = cache.get(domain)
    if (!entry) return null
    if (now() >= entry.expiresAt) {
      cache.delete(domain)
      return null
    }
    return entry.verdict
  }

  function writeCache(domain: string, verdict: ApiEmailMxVerdict): void {
    if (maxEntries <= 0) return
    const currentNow = now()
    if (cache.size >= maxEntries && !cache.has(domain)) {
      for (const [key, entry] of cache) {
        if (currentNow >= entry.expiresAt) {
          cache.delete(key)
        }
      }
      while (cache.size >= maxEntries) {
        const oldestKey = cache.keys().next().value
        if (oldestKey === undefined) break
        cache.delete(oldestKey)
      }
    }
    cache.set(domain, {
      verdict,
      expiresAt: currentNow + ttlForVerdict(verdict),
    })
  }

  async function queryDoh(
    domain: string,
    fetchImpl: typeof fetch,
  ): Promise<ApiEmailMxVerdict> {
    const url = `${CLOUDFLARE_DOH_URL}?name=${encodeURIComponent(domain)}&type=MX`
    let response: Response
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/dns-json" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      return { kind: "allow" }
    }

    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined)
      return { kind: "allow" }
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      return { kind: "allow" }
    }

    const evaluated = evaluateDohMxResponse(payload)
    if (evaluated.cacheable) {
      writeCache(domain, evaluated.verdict)
    }
    return evaluated.verdict
  }

  async function checkEmailMx(
    rawEmail: string,
    callOptions?: ApiEmailMxCheckCallOptions,
  ): Promise<ApiEmailMxVerdict> {
    if (shouldSkipEmailMxCheck(rawEmail, { allowEmails: callOptions?.allowEmails })) {
      return { kind: "allow" }
    }
    const domain = extractNormalizedEmailDomain(rawEmail)
    if (!domain) return { kind: "allow" }

    const cached = readCache(domain)
    if (cached) return cached

    const existingPromise = inFlight.get(domain)
    if (existingPromise) return existingPromise

    const fetchImpl = callOptions?.fetchImpl ?? defaultFetch ?? globalThis.fetch.bind(globalThis)
    const pending = queryDoh(domain, fetchImpl).finally(() => {
      if (inFlight.get(domain) === pending) {
        inFlight.delete(domain)
      }
    })
    inFlight.set(domain, pending)
    return pending
  }

  return {
    checkEmailMx,
    clearCache() {
      cache.clear()
    },
    cacheSize() {
      return cache.size
    },
  }
}

const defaultMxChecker = createEmailDomainMxChecker()

export async function checkEmailDomainMx(
  rawEmail: string,
  options?: ApiEmailMxCheckCallOptions,
): Promise<ApiEmailMxVerdict> {
  return defaultMxChecker.checkEmailMx(rawEmail, options)
}

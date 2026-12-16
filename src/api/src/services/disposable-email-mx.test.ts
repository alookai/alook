import { describe, expect, it, vi } from "vitest"
import { getDisposableDomainSet, matchesDomainSet } from "./disposable-email"
import {
  createEmailDomainMxChecker,
  DISPOSABLE_MX_HOSTS,
  MAINSTREAM_EMAIL_DOMAINS,
  shouldSkipEmailMxCheck,
  TRUSTED_MX_ALLOWLIST,
} from "./disposable-email-mx"

function dohJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/dns-json" },
  })
}

describe("Layer 2 DoH MX fingerprint and valid-MX checker", () => {
  it("maintains zero overlap between TRUSTED_MX_ALLOWLIST and disposable MX or Layer 1 sets", () => {
    const layer1 = getDisposableDomainSet()
    const overlaps: string[] = []
    for (const trusted of TRUSTED_MX_ALLOWLIST) {
      if (matchesDomainSet(trusted, DISPOSABLE_MX_HOSTS) || matchesDomainSet(trusted, layer1)) {
        overlaps.push(trusted)
      }
    }
    expect(overlaps).toEqual([])
  })

  it("skips DoH completely for mainstream providers, allowlisted test/dev domains, and allowEmails", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const checker = createEmailDomainMxChecker({ fetchImpl })

    const skipped = [
      "alice@gmail.com",
      "alice@googlemail.com",
      "alice@qq.com",
      "alice@163.com",
      "alice@126.com",
      "alice@foxmail.com",
      "alice@outlook.com",
      "alice@hotmail.com",
      "alice@live.com",
      "alice@icloud.com",
      "alice@privaterelay.appleid.com",
      "alice@proton.me",
      "alice@yahoo.com",
      "alice@alook.test",
      "alice@staging.alook.invalid",
      "alice@example.com",
      "alice@alook.ai",
      "alice@test.local",
    ]

    for (const email of skipped) {
      expect(shouldSkipEmailMxCheck(email), email).toBe(true)
      await expect(checker.checkEmailMx(email)).resolves.toEqual({ kind: "allow" })
    }
    expect(MAINSTREAM_EMAIL_DOMAINS.has("gmail.com")).toBe(true)
    expect(
      await checker.checkEmailMx("reviewer@custom-review-org.org", {
        allowEmails: new Set(["reviewer@custom-review-org.org"]),
      }),
    ).toEqual({ kind: "allow" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("rejects rotated domains pointing to smtp.is, disposable MX subdomains, or Layer 1 MX hosts", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input))
      const name = url.searchParams.get("name")
      if (name === "rotated-a.org") {
        return dohJsonResponse({
          Status: 0,
          Answer: [{ type: 15, data: "10 mx.smtp.is." }],
        })
      }
      if (name === "rotated-b.org") {
        return dohJsonResponse({
          Status: 0,
          Answer: [{ type: 15, data: "5 sub.mail.smtp.is." }],
        })
      }
      if (name === "rotated-c.org") {
        return dohJsonResponse({
          Status: 0,
          Answer: [
            { type: 5, data: "alias.rotated-c.org." },
            { type: 15, data: "10 mx.mailinator.com." },
          ],
        })
      }
      return dohJsonResponse({ Status: 0, Answer: [{ type: 15, data: "10 aspmx.l.google.com." }] })
    })

    const checker = createEmailDomainMxChecker({ fetchImpl })
    await expect(checker.checkEmailMx("a@rotated-a.org")).resolves.toEqual({ kind: "disposable_mx" })
    await expect(checker.checkEmailMx("b@rotated-b.org")).resolves.toEqual({ kind: "disposable_mx" })
    await expect(checker.checkEmailMx("c@rotated-c.org")).resolves.toEqual({ kind: "disposable_mx" })
    await expect(checker.checkEmailMx("d@legit-company.org")).resolves.toEqual({ kind: "allow" })

    const firstCall = fetchImpl.mock.calls[0]!
    expect(String(firstCall[0])).toBe("https://cloudflare-dns.com/dns-query?name=rotated-a.org&type=MX")
    expect(firstCall[1]).toMatchObject({
      method: "GET",
      redirect: "manual",
      headers: { Accept: "application/dns-json" },
    })
  })

  it("rejects NXDOMAIN, RFC 7505 Null MX (even with extra records), empty MX, and unroutable/IP exchanges", async () => {
    const responses: Record<string, unknown> = {
      "nxdomain.org": { Status: 3 },
      "nullmx.org": {
        Status: 0,
        Answer: [
          { type: 15, data: "0 ." },
          { type: 15, data: "10 aspmx.l.google.com." },
        ],
      },
      "nomx.org": {
        Status: 0,
        Answer: [{ type: 1, data: "203.0.113.10" }],
      },
      "empty.org": { Status: 0 },
      "ipmx.org": {
        Status: 0,
        Answer: [
          { type: 15, data: "10 203.0.113.10" },
          { type: 15, data: "20 localhost." },
          { type: 15, data: "30 com." },
        ],
      },
    }
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const name = new URL(String(input)).searchParams.get("name")!
      return dohJsonResponse(responses[name])
    })

    const checker = createEmailDomainMxChecker({ fetchImpl })
    for (const domain of Object.keys(responses)) {
      await expect(checker.checkEmailMx(`user@${domain}`), domain).resolves.toEqual({ kind: "no_mx" })
    }
  })

  it("allows custom/edu/company domains using trusted shared or private MX hosts", async () => {
    const trustedExchanges = [
      "aspmx.l.google.com.",
      "corp-org.mail.protection.outlook.com.",
      "route1.mx.cloudflare.net.",
      "in1-smtp.messagingengine.com.",
      "mail.protonmail.ch.",
      "mx1.improvmx.com.",
      "mx1.forwardemail.net.",
      "mxn.mxhichina.com.",
      "mxbiz1.qq.com.",
      "aspmx.feishu.cn.",
      "mail.stanford.edu.",
    ]
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const idx = Number(new URL(String(input)).searchParams.get("name")!.split(".")[0]!.slice(1))
      return dohJsonResponse({
        Status: 0,
        Answer: [{ type: 15, data: `10 ${trustedExchanges[idx]}` }],
      })
    })
    const checker = createEmailDomainMxChecker({ fetchImpl })
    for (let i = 0; i < trustedExchanges.length; i += 1) {
      await expect(checker.checkEmailMx(`user@d${i}.company.org`)).resolves.toEqual({ kind: "allow" })
    }
  })

  it("fails open without caching on transient network, timeout, HTTP, redirect, SERVFAIL, REFUSED, TC, or JSON errors", async () => {
    const cancelSpy = vi.fn(async () => undefined)
    let call = 0
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      call += 1
      if (call === 1) throw new DOMException("Timed out", "TimeoutError")
      if (call === 2) {
        const res = new Response("upstream error", { status: 503 })
        vi.spyOn(res.body!, "cancel").mockImplementation(cancelSpy)
        return res
      }
      if (call === 3) return new Response(null, { status: 302, headers: { Location: "https://other.invalid" } })
      if (call === 4) return dohJsonResponse({ Status: 2 }) // SERVFAIL
      if (call === 5) return dohJsonResponse({ Status: 5 }) // REFUSED
      if (call === 6) return dohJsonResponse({ Status: 0, TC: true }) // Truncated
      if (call === 7) return new Response("not-json", { status: 200 })
      if (call === 8) return dohJsonResponse({ Status: "bad" })
      return dohJsonResponse({ Status: 0, Answer: [{ type: 15, data: "10 mx.smtp.is." }] })
    })

    const checker = createEmailDomainMxChecker({ fetchImpl })
    for (let i = 0; i < 8; i += 1) {
      await expect(checker.checkEmailMx("user@transient.org")).resolves.toEqual({ kind: "allow" })
      expect(checker.cacheSize()).toBe(0)
    }
    expect(cancelSpy).toHaveBeenCalledOnce()

    // 9th call runs fresh (nothing was cached on transient errors) and catches disposable MX
    await expect(checker.checkEmailMx("user@transient.org")).resolves.toEqual({ kind: "disposable_mx" })
    expect(checker.cacheSize()).toBe(1)
  })

  it("caches positive/negative verdicts by TTL, enforces maxEntries eviction, and coalesces concurrent inFlight lookups", async () => {
    let clock = 1_000
    let resolveDeferred!: (res: Response) => void
    const deferred = new Promise<Response>((resolve) => {
      resolveDeferred = resolve
    })
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const name = new URL(String(input)).searchParams.get("name")!
      if (name === "coalesce.org") return deferred
      if (name === "nomx.org") return dohJsonResponse({ Status: 3 })
      return dohJsonResponse({ Status: 0, Answer: [{ type: 15, data: "10 mx.acme.org." }] })
    })

    const checker = createEmailDomainMxChecker({
      fetchImpl,
      maxEntries: 2,
      now: () => clock,
    })

    // Concurrent calls for the same uncached domain share one DoH fetch
    const p1 = checker.checkEmailMx("a@coalesce.org")
    const p2 = checker.checkEmailMx("b@coalesce.org")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    resolveDeferred(dohJsonResponse({ Status: 0, Answer: [{ type: 15, data: "10 mx.smtp.is." }] }))
    await expect(Promise.all([p1, p2])).resolves.toEqual([
      { kind: "disposable_mx" },
      { kind: "disposable_mx" },
    ])

    // Cached hit does not fetch again before 15m expiry
    await expect(checker.checkEmailMx("c@coalesce.org")).resolves.toEqual({ kind: "disposable_mx" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    // Fill cache to maxEntries = 2, then 3rd distinct domain evicts oldest
    await expect(checker.checkEmailMx("u@nomx.org")).resolves.toEqual({ kind: "no_mx" })
    expect(checker.cacheSize()).toBe(2)
    await expect(checker.checkEmailMx("u@acme.org")).resolves.toEqual({ kind: "allow" })
    expect(checker.cacheSize()).toBe(2)

    // Advance past 5m no_mx TTL so nomx.org re-fetches
    clock += 6 * 60 * 1_000
    await expect(checker.checkEmailMx("u@nomx.org")).resolves.toEqual({ kind: "no_mx" })
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })
})

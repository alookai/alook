import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  loadWebLegacyFetchAllowlist,
  MIGRATED_COMMUNITY_DOMAIN_RE,
  validateWebSdkTransportContract,
  type WebLegacyFetchAllowlist,
} from "./web-sdk-transport-contract"

const root = resolve(import.meta.dirname, "../../..")
const allowlist = loadWebLegacyFetchAllowlist(root)

const emptyAllowlist: WebLegacyFetchAllowlist = {
  schemaVersion: 1,
  policy: "test",
  allowedCountsByFile: {},
}

describe("Web @alook/sdk transport no-raw-fetch AST contract", () => {
  it("forbids new hand-written community fetch/apiFetch calls, keeps migrated domains at 0, and enforces shrinking allowlist", { timeout: 60_000 }, () => {
    const report = validateWebSdkTransportContract(root, allowlist)
    expect(report.scannedFileCount).toBeGreaterThan(1000)
    expect(report.violations).toEqual([])
    expect(Object.keys(report.countsByFile).sort()).toEqual(
      Object.keys(allowlist.allowedCountsByFile).sort(),
    )
    const allSites = Object.values(report.sitesByFile).flat()
    expect(allSites.filter((site) => site.migratedDomain)).toEqual([])
    expect(allSites.filter((site) => MIGRATED_COMMUNITY_DOMAIN_RE.test(site.urlSample))).toEqual([])
  })

  it("rejects new raw fetch, apiFetch, aliased imports, template literals, const indirection, and local helper wrappers", () => {
    const report = validateWebSdkTransportContract(root, emptyAllowlist, {
      "src/web/src/hooks/community/new-raw-fetch.ts": `
        import { apiFetch as customFetch } from "@/lib/api/client"
        const BASE = "/api/community/servers"
        function helper(url: string) {
          return customFetch(url)
        }
        export async function bad(id: string) {
          await fetch("/api/community/channels/1")
          await customFetch(\`\${BASE}/\${id}\`)
          await helper(\`/api/community/friends/\${id}\`)
        }
      `,
    })
    expect(report.countsByFile).toEqual({
      "src/web/src/hooks/community/new-raw-fetch.ts": 3,
    })
    expect(report.violations).toEqual([
      'New hand-written community fetch in "src/web/src/hooks/community/new-raw-fetch.ts" (3 site(s), first at line 8: fetch) — route through @alook/sdk instead of adding to web-legacy-fetch-allowlist.json.',
    ])
  })

  it("strictly forbids any fetch/apiFetch to migrated domains (users/me, bots, machines, schedule) even if allowlisted", () => {
    const fixtureAllowlist: WebLegacyFetchAllowlist = {
      schemaVersion: 1,
      policy: "test",
      allowedCountsByFile: {
        "src/web/src/hooks/community/migrated-leak.ts": 4,
      },
    }
    const report = validateWebSdkTransportContract(root, fixtureAllowlist, {
      "src/web/src/hooks/community/migrated-leak.ts": `
        import { apiFetch } from "@/lib/api/client"
        export async function leaks(id: string) {
          await fetch("/api/community/users/me/profile")
          await apiFetch(\`/api/community/bots/\${id}\`)
          await apiFetch("/api/community/machines/pair", { method: "POST" })
          await apiFetch("/api/community/schedule/events?from=1&to=2")
        }
      `,
    })
    expect(report.violations).toHaveLength(4)
    for (const violation of report.violations) {
      expect(violation).toContain("Migrated domain raw fetch forbidden")
    }
  })

  it("rejects growth above allowlist, stale/shrunk allowlist entries, unsorted keys, and invalid caps", () => {
    const fixtureAllowlist: WebLegacyFetchAllowlist = {
      schemaVersion: 1,
      policy: "test",
      allowedCountsByFile: {
        "src/web/src/hooks/z-stale.ts": 1,
        "src/web/src/hooks/a-grew.ts": 1,
        "src/web/src/hooks/b-shrunk.ts": 3,
        "src/web/src/hooks/c-invalid.ts": 0,
      },
    }
    const report = validateWebSdkTransportContract(root, fixtureAllowlist, {
      "src/web/src/hooks/a-grew.ts": `
        import { apiFetch } from "@/lib/api/client"
        export async function grew() {
          await apiFetch("/api/community/servers")
          await apiFetch("/api/community/friends")
        }
      `,
      "src/web/src/hooks/b-shrunk.ts": `
        import { apiFetch } from "@/lib/api/client"
        export async function shrunk() {
          await apiFetch("/api/community/servers")
        }
      `,
      "src/web/src/hooks/z-stale.ts": `
        import { webSdk } from "@/lib/alook-sdk"
        export const clean = () => webSdk.me.getProfile()
      `,
    })
    expect(report.violations).toContain(
      "web-legacy-fetch-allowlist.json keys must remain sorted lexicographically.",
    )
    expect(report.violations).toContain(
      'Legacy community fetch count grew in "src/web/src/hooks/a-grew.ts": actual=2, allowed=1. Route new calls through @alook/sdk.',
    )
    expect(report.violations).toContain(
      'Allowlist count for "src/web/src/hooks/b-shrunk.ts" can be tightened: actual=1, allowed=3; lower its cap in web-legacy-fetch-allowlist.json.',
    )
    expect(report.violations).toContain(
      'Invalid allowlist count for "src/web/src/hooks/c-invalid.ts": expected positive integer, received 0.',
    )
    expect(report.violations).toContain(
      'Stale allowlist entry "src/web/src/hooks/z-stale.ts": 0 legacy community fetch sites remain; remove it from web-legacy-fetch-allowlist.json.',
    )
  })

  it("exempts src/web/src/lib/alook-sdk.ts, src/web/src/lib/api/client.ts, Next API routes, and non-community fetches", () => {
    const report = validateWebSdkTransportContract(root, emptyAllowlist, {
      "src/web/src/lib/alook-sdk.ts": `export const ok = () => fetch("/api/community/users/me/profile")`,
      "src/web/src/lib/api/client.ts": `export const ok = () => fetch("/api/community/bots")`,
      "src/web/src/app/api/community/proxy/route.ts": `export const GET = () => fetch("/api/community/bots")`,
      "src/web/src/lib/other.ts": `
        export async function ok() {
          await fetch("/api/daemon/latest-version")
          await fetch("/api/ws/token")
        }
      `,
    })
    expect(report.violations).toEqual([])
    expect(report.countsByFile).toEqual({})
  })
})

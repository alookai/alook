import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  loadWebLegacyFetchAllowlist, MIGRATED_COMMUNITY_DOMAIN_RE, validateWebSdkTransportContract, WEB_SDK_EXEMPT_FILES,
} from "./web-sdk-transport-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("web-sdk-transport-contract", () => {
  it("forbids new raw community fetches and locks legacy allowlist counts in src/web/src", () => {
    const allowlist = loadWebLegacyFetchAllowlist(REPO_ROOT)
    const report = validateWebSdkTransportContract(REPO_ROOT, allowlist)
    expect(report.scannedFileCount).toBeGreaterThan(200)
    expect(report.violations).toEqual([])
    expect([...WEB_SDK_EXEMPT_FILES].sort()).toEqual(["src/web/src/lib/alook-sdk.ts", "src/web/src/lib/api/client.ts"])
  })

  it("rejects new fetch/apiFetch calls, template literals, migrated domains, and stale/loose caps", () => {
    const bad = validateWebSdkTransportContract(REPO_ROOT, {
      schemaVersion: 1,
      policy: "test",
      allowedCountsByFile: {
        "src/web/src/lib/migrated.ts": 1,
        "src/web/src/lib/stale.ts": 1,
        "src/web/src/lib/tighten.ts": 2,
      },
    }, {
      "src/web/src/lib/new-raw.ts": 'export const f = () => fetch("/api/community/servers")',
      "src/web/src/lib/new-tpl.ts": "export const g = (id: string) => apiFetch(`/api/community/channels/${id}`)",
      "src/web/src/lib/tighten.ts": 'export const h = () => apiFetch("/api/community/servers")',
      "src/web/src/lib/migrated.ts": 'export const m = () => apiFetch("/api/community/bots")',
      "src/web/src/lib/alook-sdk.ts": 'export const ok = () => fetch("/api/community/bots")',
      "src/web/src/lib/api/client.ts": 'export const ok = () => fetch("/api/community/users/me/profile")',
    })
    expect(bad.violations.some((v) => v.includes("new-raw.ts"))).toBe(true)
    expect(bad.violations.some((v) => v.includes("new-tpl.ts"))).toBe(true)
    expect(bad.violations.some((v) => v.includes("Stale allowlist entry"))).toBe(true)
    expect(bad.violations.some((v) => v.includes("can be tightened"))).toBe(true)
    expect(bad.violations.some((v) => v.includes("Migrated domain raw fetch forbidden"))).toBe(true)
    expect(bad.violations.some((v) => v.includes("alook-sdk.ts") || v.includes("client.ts"))).toBe(false)
    expect(MIGRATED_COMMUNITY_DOMAIN_RE.test("/api/community/users/me/profile")).toBe(true)
    expect(MIGRATED_COMMUNITY_DOMAIN_RE.test("/api/community/servers/s1")).toBe(false)
  })
})

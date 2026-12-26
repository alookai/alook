import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  loadWebLegacyFetchAllowlist,
  MIGRATED_COMMUNITY_DOMAIN_RE,
  validateWebSdkTransportContract,
  WEB_SDK_EXEMPT_FILES,
} from "./web-sdk-transport-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const has = (list: string[], needle: string) => list.some((v) => v.includes(needle))

describe("web-sdk-transport-contract", () => {
  it("forbids new raw community fetches and locks legacy allowlist counts in src/web/src", () => {
    const report = validateWebSdkTransportContract(REPO_ROOT, loadWebLegacyFetchAllowlist(REPO_ROOT))
    expect(report.scannedFileCount).toBeGreaterThan(200)
    expect(report.violations).toEqual([])
    expect([...WEB_SDK_EXEMPT_FILES].sort()).toEqual([
      "src/web/src/lib/alook-sdk.ts",
      "src/web/src/lib/api/client.ts",
    ])
  })

  it("rejects raw fetches, templates, migrated domains, and stale/loose caps", () => {
    const { violations } = validateWebSdkTransportContract(REPO_ROOT, {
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
    for (const msg of ["new-raw.ts", "new-tpl.ts", "Stale allowlist", "can be tightened", "Migrated domain"]) {
      expect(has(violations, msg), msg).toBe(true)
    }
    expect(has(violations, "alook-sdk.ts") || has(violations, "client.ts")).toBe(false)
    expect(MIGRATED_COMMUNITY_DOMAIN_RE.test("/api/community/users/me/profile")).toBe(true)
    expect(MIGRATED_COMMUNITY_DOMAIN_RE.test("/api/community/runtimes/latest-versions")).toBe(true)
    expect(MIGRATED_COMMUNITY_DOMAIN_RE.test("/api/community/diagnostics/dbr_1")).toBe(true)
    expect(MIGRATED_COMMUNITY_DOMAIN_RE.test("/api/community/servers/s1")).toBe(false)
  })

  it("blocks concise arrows, transport escapes, aliases, destructuring, namespace, and Request/URL", () => {
    const empty = { schemaVersion: 1, policy: "test", allowedCountsByFile: {} }
    const { violations } = validateWebSdkTransportContract(REPO_ROOT, empty, {
      "src/web/src/lib/b1.ts": [
        "const raw = (u: string) => apiFetch(u)",
        'export const x = () => raw("/api/community/bots")',
      ].join("\n"),
      "src/web/src/lib/b2.ts": 'export const x = () => webSdk.transport.get("/api/community/diagnostics/dbr_1")',
      "src/web/src/lib/b3.ts": 'const f = fetch; export const x = () => f(new Request("/api/community/servers"))',
      "src/web/src/lib/b4.ts": [
        "export const x = (fn = fetch) =>",
        '  fn(new URL("/api/community/runtimes/latest-versions", "https://a.test"))',
      ].join("\n"),
      "src/web/src/lib/b5.ts": [
        "export const x = (o: { request: (t: number, u: string) => void }) =>",
        '  o.request(1, "/api/community/servers")',
      ].join("\n"),
      "src/web/src/lib/b6.ts": 'export const x = () => globalThis["fetch"]("/api/community/servers")',
      "src/web/src/lib/b7.ts": [
        "const g = webSdk.transport.get",
        "const h = g",
        "const r = webSdk.transport.request",
        "export const x = (d = webSdk.transport.get) => [",
        '  h("/api/community/bots"), r("/api/community/servers"), d("/api/community/bots"),',
        "]",
      ].join("\n"),
      "src/web/src/lib/b8.ts": [
        "const { fetch: f } = globalThis",
        "const { get } = webSdk.transport",
        "export const x = ({ fetchImpl = fetch } = {}) => [",
        '  f("/api/community/servers"), get("/api/community/bots"), fetchImpl("/api/community/servers"),',
        "]",
      ].join("\n"),
      "src/web/src/lib/b9.ts": [
        'import * as client from "@/lib/api/client"',
        'export const x = () => client.apiFetch("/api/community/bots")',
      ].join("\n"),
    })
    for (const name of ["b1.ts", "b2.ts", "b3.ts", "b4.ts", "b5.ts", "b6.ts", "b7.ts", "b8.ts", "b9.ts"]) {
      expect(has(violations, name), name).toBe(true)
    }
    for (const name of ["b1.ts", "b2.ts", "b4.ts", "b7.ts", "b8.ts", "b9.ts"]) {
      expect(violations.some((v) => v.includes("Migrated domain") && v.includes(name)), name).toBe(true)
    }
  })
})

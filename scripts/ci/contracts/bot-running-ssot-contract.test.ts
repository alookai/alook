import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { compareCodePoint } from "./ast-scan-helpers"
import {
  BOT_RUNNING_SSOT_ALLOWLIST,
  validateBotRunningSsotContract,
} from "./bot-running-ssot-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const has = (list: readonly string[], needle: string) => list.some((v) => v.includes(needle))

describe("bot-running-ssot-contract", () => {
  it("enforces deriveBotRuntimeState SSOT across src/web/src with exact minimal allowlist", () => {
    const report = validateBotRunningSsotContract(REPO_ROOT)
    expect(report.scannedFileCount).toBeGreaterThan(200)
    expect(report.violations).toEqual([])
    const expectedAllowlist = [
      {
        file: "src/web/src/lib/community/bots/bot-activity-status.ts",
        fn: "deriveBotRuntimeState",
        maxCount: 1,
      },
      {
        file: "src/web/src/lib/community/bots/bot-activity-status.ts",
        fn: "runtimeSuppressesBotActivity",
        maxCount: 1,
      },
      {
        file: "src/web/src/lib/community/rail/active-sessions-model.ts",
        fn: "buildActiveSessionsSnapshot",
        maxCount: 1,
      },
      {
        file: "src/web/src/components/community/social/profile-card.tsx",
        fn: "ProfileCardContent",
        maxCount: 1,
      },
    ]
    expect(
      BOT_RUNNING_SSOT_ALLOWLIST.map(({ file, fn, maxCount }) => ({ file, fn, maxCount })),
    ).toEqual(expectedAllowlist)
    expect(report.observedAllowlisted).toEqual(
      expectedAllowlist
        .map(({ file, fn, maxCount }) => ({ file, fn, count: maxCount }))
        .sort((a, b) => compareCodePoint(`${a.file}::${a.fn}`, `${b.file}::${b.fn}`)),
    )
  })

  it("rejects direct, aliased, reassigned, nested, and callback-destructured 'working' checks", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/hooks/community/b-eq.ts":
        'export const f = (ownedRuntime: { state: string }) => ownedRuntime.state === "working"',
      "src/web/src/hooks/community/b-neq.ts":
        'export const f = (entry?: { state: string }) => entry?.state !== "working"',
      "src/web/src/hooks/community/b-rev.ts":
        'export const f = (runtime: { state: string }) => "working" === runtime["state"]',
      "src/web/src/hooks/community/b-loose.ts":
        'export const f = (runtime: { state: string }) => runtime.state == "working"',
      "src/web/src/hooks/community/b-nullish.ts": [
        "export function f(rt?: { state: string }) {",
        '  const s = rt?.state ?? "idle"',
        '  return s === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-ternary.ts": [
        "export function f(rt?: { state: string }) {",
        '  const s = rt ? rt.state : "offline"',
        '  return s === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-reassign.ts": [
        "export function f(rt: { state: string }) {",
        '  let s = "idle"',
        "  s = rt.state",
        '  return s === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-twohop.ts": [
        "export function f(rt: { state: string }) {",
        "  const s1 = rt.state",
        "  const s2 = s1",
        '  return s2 === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-nested.ts": [
        "export function f(wrap: { rt: { state: string } }) {",
        "  const { rt: { state } } = wrap",
        '  return state === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-cb-untyped.ts": [
        "export function f(bots: Array<{ state: string }>) {",
        '  return bots.some(({ state }) => state === "working")',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-cb-inline-type.ts":
        'export const f = ({ state }: { state: string }) => state === "working"',
    })
    for (const file of [
      "b-eq.ts",
      "b-neq.ts",
      "b-rev.ts",
      "b-loose.ts",
      "b-nullish.ts",
      "b-ternary.ts",
      "b-reassign.ts",
      "b-twohop.ts",
      "b-nested.ts",
      "b-cb-untyped.ts",
      "b-cb-inline-type.ts",
    ]) {
      expect(has(violations, file), file).toBe(true)
    }
  })

  it("rejects hoisted constants, Set/Array collections, switch, RegExp.test, and Object.is bypasses", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/hooks/community/b-hoisted-set.ts": [
        'const ACTIVE = new Set(["working"])',
        "export const f = (rt: { state: string }) => ACTIVE.has(rt.state)",
      ].join("\n"),
      "src/web/src/hooks/community/b-hoisted-arr.ts": [
        'const ACTIVE = ["working"] as const',
        "export const f = (rt: { state: string }) => ACTIVE.includes(rt.state)",
      ].join("\n"),
      "src/web/src/hooks/community/b-hoisted-str.ts": [
        'const WORKING = "working"',
        "export const f = (rt: { state: string }) => rt.state === WORKING",
      ].join("\n"),
      "src/web/src/hooks/community/b-regex-lit.ts":
        "export const f = (rt: { state: string }) => /^working$/.test(rt.state)",
      "src/web/src/hooks/community/b-regex-const.ts": [
        'const RE = new RegExp("^working$")',
        "export const f = (rt: { state: string }) => RE.test(rt.state)",
      ].join("\n"),
      "src/web/src/hooks/community/b-object-is.ts":
        'export const f = (rt: { state: string }) => Object.is(rt.state, "working")',
      "src/web/src/hooks/community/b-switch.ts": [
        "export function f(rt: { state: string }) {",
        "  switch (rt.state) {",
        '    case "working": return true',
        "    default: return false",
        "  }",
        "}",
      ].join("\n"),
    })
    for (const file of [
      "b-hoisted-set.ts",
      "b-hoisted-arr.ts",
      "b-hoisted-str.ts",
      "b-regex-lit.ts",
      "b-regex-const.ts",
      "b-object-is.ts",
      "b-switch.ts",
    ]) {
      expect(has(violations, file), file).toBe(true)
    }
  })

  it("tracks OwnedBotRuntimeEntry/State provenance across selectors, hooks, and Map iteration for idle checks", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/hooks/community/p-single-sel.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const rt = useCommunityWsSelector(ws, (s) => s.botRuntimeById.get(id))",
        '  return rt?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-tuple-idx1.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const [hydrated, rt] = useCommunityWsSelector(",
        "    ws, (s) => [s.botRuntimeHydrated, s.botRuntimeById.get(id)] as const,",
        "  )",
        '  return hydrated && rt?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-hook-container.ts": [
        "export function f(id: string) {",
        "  const owned = useCanonicalOwnedBotRuntime(id)",
        '  return owned.entry?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-for-of.ts": [
        "export function f(botRuntimeById: ReadonlyMap<string, { state: string }>) {",
        "  for (const rt of botRuntimeById.values()) {",
        '    if (rt.state !== "idle") return true',
        "  }",
        "  return false",
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-for-each.ts": [
        "export function f(botRuntimeById: ReadonlyMap<string, { state: string }>) {",
        "  let busy = false",
        '  botRuntimeById.forEach((rt) => { if (rt.state !== "idle") busy = true })',
        "  return busy",
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-map-alias.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const map = useCommunityWsSelector(ws, (s) => s.botRuntimeById)",
        '  return map.get(id)?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-state-type.ts": [
        'import type { OwnedBotRuntimeState } from "@alook/shared"',
        'export const f = (state: OwnedBotRuntimeState) => state !== "idle"',
      ].join("\n"),
      "src/web/src/hooks/community/p-owned-switch.ts": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        "export function f(entry: OwnedBotRuntimeEntry) {",
        "  switch (entry.state) {",
        '    case "idle": return false',
        "    default: return true",
        "  }",
        "}",
      ].join("\n"),
    })
    for (const file of [
      "p-single-sel.ts",
      "p-tuple-idx1.ts",
      "p-hook-container.ts",
      "p-for-of.ts",
      "p-for-each.ts",
      "p-map-alias.ts",
      "p-state-type.ts",
      "p-owned-switch.ts",
    ]) {
      expect(has(violations, file), file).toBe(true)
    }
  })

  it("rejects extra bypasses added inside an allowlisted file or function", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/components/community/social/profile-card.tsx": [
        "export function ProfileCardContent(ownedBotRuntime: { state: string }) {",
        '  const mainIdle = ownedBotRuntime.state !== "working"',
        '  const extraBypass = ownedBotRuntime.state === "working"',
        "  return { mainIdle, extraBypass }",
        "}",
        "export function helperBypass(runtime: { state: string }) {",
        '  return runtime.state === "working"',
        "}",
      ].join("\n"),
    })
    expect(violations).toHaveLength(2)
    expect(has(violations, "allowlisted count exceeded")).toBe(true)
    expect(has(violations, "(helperBypass)")).toBe(true)
  })

  it("preserves per-function lexical scope and allows clone status, SSOT calls, and unrelated idle checks", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/hooks/community/ok-lexical-isolation.ts": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        'import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"',
        "export function readOnlyRuntime(rt: OwnedBotRuntimeEntry) {",
        "  const { state } = rt",
        "  return state",
        "}",
        "export function unrelatedFetchStatus(q: { fetchStatus: string }) {",
        "  const state = q.fetchStatus",
        '  return state === "idle"',
        "}",
        'export const cloneBusy = (task: { status: string }) => task.status === "working"',
        'export const fixture = { online: true, state: "working", clones: [] }',
        'export const uploadIdle = (upload: { state: string }) => upload.state === "idle"',
        "export const ssot = (profile: null, rt: never) => deriveBotRuntimeState(profile, true, rt).isWorking",
      ].join("\n"),
      "src/web/src/hooks/community/ignored.test.ts":
        'export const testOnly = (runtime: { state: string }) => runtime.state === "working"',
      "src/web/src/components/community/ignored.stories.tsx":
        'export const storyOnly = (runtime: { state: string }) => runtime.state === "working"',
    })
    expect(violations).toEqual([])
  })
})

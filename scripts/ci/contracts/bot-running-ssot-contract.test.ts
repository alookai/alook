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
      {
        file: "src/web/src/lib/community/ws/presence-machine-events.ts",
        fn: "syncOwnedBotRuntimeSideEffects",
        maxCount: 2,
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
      "src/web/src/hooks/community/b-regex-alt.ts":
        "export const f = (rt: { state: string }) => /working|running/.test(rt.state)",
      "src/web/src/hooks/community/b-regex-partial.ts":
        "export const f = (rt: { state: string }) => /work/i.test(rt.state)",
      "src/web/src/hooks/community/b-regex-const.ts": [
        'const RE = new RegExp("^working$")',
        "export const f = (rt: { state: string }) => RE.test(rt.state)",
      ].join("\n"),
      "src/web/src/hooks/community/b-regex-call.ts":
        'export const f = (rt: { state: string }) => RegExp("^working$").test(rt.state)',
      "src/web/src/hooks/community/b-regex-owned-neg.ts": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        "export const f = (entry: OwnedBotRuntimeEntry) => /^(?!idle$)/.test(entry.state)",
      ].join("\n"),
      "src/web/src/hooks/community/b-shorthand-const.ts": [
        'const WORKING = "working"',
        "const STATES = { WORKING }",
        "export const f = (rt: { state: string }) => rt.state === STATES.WORKING",
      ].join("\n"),
      "src/web/src/hooks/community/b-spread-arr.ts": [
        'const BASE = ["working"] as const',
        "const ACTIVE = [...BASE]",
        "export const f = (rt: { state: string }) => ACTIVE.includes(rt.state)",
      ].join("\n"),
      "src/web/src/hooks/community/b-unicode-escape.ts":
        'export const f = (rt: { state: string }) => rt["st\\u0061te"] === "\\u0077orking"',
      "src/web/src/hooks/community/b-hex-test-escape.ts":
        'export const f = (rt: { state: string }) => /^working$/["\\x74est"](rt.state)',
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
      "b-regex-alt.ts",
      "b-regex-partial.ts",
      "b-regex-const.ts",
      "b-regex-call.ts",
      "b-regex-owned-neg.ts",
      "b-shorthand-const.ts",
      "b-spread-arr.ts",
      "b-unicode-escape.ts",
      "b-hex-test-escape.ts",
      "b-object-is.ts",
      "b-switch.ts",
    ]) {
      expect(has(violations, file), file).toBe(true)
    }
  })

  it("tracks direct and tuple .state selector returns and array-destructured state checks", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/hooks/community/s-direct-work.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const botState = useCommunityWsSelector(ws, (s) => s.botRuntimeById.get(id)?.state)",
        '  return botState === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/s-direct-idle.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const botState = useCommunityWsSelector(ws, (s) => s.botRuntimeById.get(id)?.state)",
        '  return botState !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/s-tuple-work.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const [hydrated, botState] = useCommunityWsSelector(",
        "    ws, (s) => [s.botRuntimeHydrated, s.botRuntimeById.get(id)?.state] as const,",
        "  )",
        '  return hydrated && botState === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/s-tuple-idle.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const [hydrated, botState] = useCommunityWsSelector(",
        "    ws, (s) => [s.botRuntimeHydrated, s.botRuntimeById.get(id)?.state] as const,",
        "  )",
        '  return hydrated && botState !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/s-nullish-sel.ts": [
        "export function f(ws: unknown, id: string) {",
        '  const botState = useCommunityWsSelector(ws, (s) => s.botRuntimeById.get(id)?.state ?? "offline")',
        '  return botState === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/s-inline-sel.ts": [
        "export function f(ws: unknown, id: string) {",
        '  return useCommunityWsSelector(ws, (s) => s.botRuntimeById.get(id)?.state) === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/s-arr-destruct.ts": [
        "export function f(entry: { state: string }) {",
        "  const [s] = [entry.state]",
        '  return s === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/s-tuple-obj-destr.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const [hydrated, { state }] = useCommunityWsSelector(",
        "    ws, (s) => [s.botRuntimeHydrated, s.botRuntimeById.get(id)] as const,",
        "  )",
        '  return hydrated && state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/s-tuple-block-var.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const [hydrated, rt] = useCommunityWsSelector(ws, (s) => {",
        "    const t = [s.botRuntimeHydrated, s.botRuntimeById.get(id)] as const",
        "    return t",
        "  })",
        '  return hydrated && rt?.state !== "idle"',
        "}",
      ].join("\n"),
    })
    for (const file of [
      "s-direct-work.ts",
      "s-direct-idle.ts",
      "s-tuple-work.ts",
      "s-tuple-idle.ts",
      "s-nullish-sel.ts",
      "s-inline-sel.ts",
      "s-arr-destruct.ts",
      "s-tuple-obj-destr.ts",
      "s-tuple-block-var.ts",
    ]) {
      expect(has(violations, file), file).toBe(true)
    }
  })

  it("tracks OwnedBotRuntimeEntry/State provenance across selectors, props, hooks, and Map iteration", () => {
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
      "src/web/src/hooks/community/p-obj-sel-destr.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const { runtime } = useCommunityWsSelector(ws, (s) => ({ runtime: s.botRuntimeById.get(id) }))",
        '  return runtime?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-obj-sel-member.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const sel = useCommunityWsSelector(ws, (s) => ({ runtime: s.botRuntimeById.get(id) }))",
        '  return sel.runtime?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-obj-sel-shorthand.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const { entry } = useCommunityWsSelector(ws, (s) => {",
        "    const entry = s.botRuntimeById.get(id)",
        "    return { entry }",
        "  })",
        '  return entry?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-obj-sel-state.ts": [
        "export function f(ws: unknown, id: string) {",
        "  const { botState } = useCommunityWsSelector(ws, (s) => ({ botState: s.botRuntimeById.get(id)?.state }))",
        '  return botState !== "idle"',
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
      "src/web/src/hooks/community/p-for-of-entry-rt.ts": [
        "export function f(botRuntimeById: ReadonlyMap<string, { state: string }>) {",
        "  for (const [, rt] of botRuntimeById) {",
        '    if (rt.state !== "idle") return true',
        "  }",
        "  return false",
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-for-of-array.ts": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        "export function f(bots: readonly OwnedBotRuntimeEntry[]) {",
        "  for (const entry of bots) {",
        '    if (entry.state === "idle") return false',
        "  }",
        "  return true",
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-for-of-entry-state.ts": [
        "export function f(botRuntimeById: ReadonlyMap<string, { state: string }>) {",
        "  for (const [, { state }] of botRuntimeById) {",
        '    if (state === "working") return true',
        "  }",
        "  return false",
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-for-of-entries-idle.ts": [
        "export function f(botRuntimeById: ReadonlyMap<string, { state: string }>) {",
        "  for (const [, { state }] of botRuntimeById.entries()) {",
        '    if (state !== "idle") return true',
        "  }",
        "  return false",
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-entries-some.ts": [
        "export function f(botRuntimeById: ReadonlyMap<string, { state: string }>) {",
        '  return Array.from(botRuntimeById).some(([, rt]) => rt.state !== "idle")',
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
      "src/web/src/hooks/community/p-map-destr-rename.ts": [
        "export function f(ws: { get(): { botRuntimeById: Map<string, { state: string }> } }, id: string) {",
        "  const { botRuntimeById: map } = ws.get()",
        '  return map.get(id)?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/p-map-param-rename.ts": [
        "export function f({ botRuntimeById: map }: { botRuntimeById: Map<string, { state: string }> }, id: string) {",
        '  return map.get(id)?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/components/community/p-props-inline.tsx": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        "export function BotBadge({ ownedRuntime }: { ownedRuntime?: OwnedBotRuntimeEntry }) {",
        '  return ownedRuntime?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/components/community/p-props-alias.tsx": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        "type BadgeProps = { ownedRuntime?: OwnedBotRuntimeEntry }",
        "export function BotBadge({ ownedRuntime }: BadgeProps) {",
        '  return ownedRuntime?.state !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/components/community/p-props-state-iface.tsx": [
        'import type { OwnedBotRuntimeState } from "@alook/shared"',
        "interface BadgeProps { botState?: OwnedBotRuntimeState }",
        "export function BotBadge({ botState }: Readonly<BadgeProps>) {",
        '  return botState !== "idle"',
        "}",
      ].join("\n"),
      "src/web/src/components/community/p-props-member.tsx": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        "export function BotBadge(props: { ownedRuntime?: OwnedBotRuntimeEntry }) {",
        '  return props.ownedRuntime?.state !== "idle"',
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
      "p-obj-sel-destr.ts",
      "p-obj-sel-member.ts",
      "p-obj-sel-shorthand.ts",
      "p-obj-sel-state.ts",
      "p-hook-container.ts",
      "p-for-of.ts",
      "p-for-of-entry-rt.ts",
      "p-for-of-array.ts",
      "p-for-of-entry-state.ts",
      "p-for-of-entries-idle.ts",
      "p-entries-some.ts",
      "p-for-each.ts",
      "p-map-alias.ts",
      "p-map-destr-rename.ts",
      "p-map-param-rename.ts",
      "p-props-inline.tsx",
      "p-props-alias.tsx",
      "p-props-state-iface.tsx",
      "p-props-member.tsx",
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

  it("preserves lexical scope and allows clone status, SSOT calls, broad regexes, and unrelated idle checks", () => {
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
        "export function unrelatedMapEntries(entries: ReadonlyMap<string, { state: string }>) {",
        "  for (const [, { state }] of entries) {",
        '    if (state === "idle") return true',
        "  }",
        "  return false",
        "}",
        "export function mapKeyNotRuntime(botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>) {",
        "  for (const [key] of botRuntimeById) {",
        '    if (key === "idle") return true',
        "  }",
        "  return false",
        "}",
        "export function PanelInlineDestr(",
        '  { state, ownedRuntime }: { state: "idle" | "editing"; ownedRuntime?: OwnedBotRuntimeEntry },',
        ") {",
        '  return ownedRuntime ? state === "idle" : false',
        "}",
        "export function PanelInlineProps(",
        '  props: { state: "idle" | "editing"; ownedRuntime?: OwnedBotRuntimeEntry },',
        ") {",
        '  return props.state === "idle"',
        "}",
        "export function PanelCallbackProp(",
        '  props: { state: "idle" | "editing"; onRuntime: (rt: OwnedBotRuntimeEntry) => void },',
        ") {",
        '  return props.state === "idle"',
        "}",
        "export function PanelMapSiblingMethod(",
        "  props: { botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>; get(k: string): { state: string } },",
        ") {",
        '  return props.get("x").state === "idle"',
        "}",
        "export const isValidOAuthState = (oauth: { state: string }) => /^[a-z0-9_-]+$/i.test(oauth.state)",
        "export const isWordState = (oauth: { state: string }) => /^\\w+$/.test(oauth.state)",
        "export const isNonEmptyState = (oauth: { state: string }) => /\\S+/.test(oauth.state)",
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

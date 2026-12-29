import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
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
    expect(
      BOT_RUNNING_SSOT_ALLOWLIST.map(({ file, fn, maxCount }) => ({ file, fn, maxCount })),
    ).toEqual([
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
    ])
    expect(report.observedAllowlisted).toEqual([
      {
        file: "src/web/src/components/community/social/profile-card.tsx",
        fn: "ProfileCardContent",
        count: 1,
      },
      {
        file: "src/web/src/lib/community/bots/bot-activity-status.ts",
        fn: "deriveBotRuntimeState",
        count: 1,
      },
      {
        file: "src/web/src/lib/community/bots/bot-activity-status.ts",
        fn: "runtimeSuppressesBotActivity",
        count: 1,
      },
      {
        file: "src/web/src/lib/community/rail/active-sessions-model.ts",
        fn: "buildActiveSessionsSnapshot",
        count: 1,
      },
    ])
  })

  it("rejects direct .state ===/!== 'working' checks in non-allowlisted files", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/hooks/community/bypass-eq.ts":
        'export const isWorking = (ownedRuntime: { state: string }) => ownedRuntime.state === "working"',
      "src/web/src/hooks/community/bypass-neq.ts":
        'export const isIdle = (entry?: { state: string }) => entry?.state !== "working"',
      "src/web/src/hooks/community/bypass-rev.ts":
        'export const rev = (runtime: { state: string }) => "working" === runtime["state"]',
      "src/web/src/hooks/community/bypass-loose.ts":
        'export const loose = (runtime: { state: string }) => runtime.state == "working"',
    })
    for (const file of [
      "bypass-eq.ts",
      "bypass-neq.ts",
      "bypass-rev.ts",
      "bypass-loose.ts",
    ]) {
      expect(has(violations, file), file).toBe(true)
    }
  })

  it("rejects destructured, aliased, switch, Set/Array, and OwnedBotRuntimeEntry idle bypasses", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/hooks/community/b-destructure.ts": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        "export function check(runtime: OwnedBotRuntimeEntry) {",
        "  const { state } = runtime",
        '  return state === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-param-destructure.ts": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        'export const check = ({ state }: OwnedBotRuntimeEntry) => state !== "working"',
      ].join("\n"),
      "src/web/src/hooks/community/b-alias.ts": [
        "export function check(botRuntimeById: ReadonlyMap<string, { state: string }>, id: string) {",
        "  const entry = botRuntimeById.get(id)",
        "  const s = entry?.state",
        '  return s === "working"',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-switch.ts": [
        "export function check(runtime: { state: string }) {",
        "  switch (runtime.state) {",
        '    case "working": return true',
        "    default: return false",
        "  }",
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-includes.ts": [
        "export function check(runtime: { state: string }) {",
        '  return ["working"].includes(runtime.state)',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-set.ts": [
        "export function check(entry: { state: string }) {",
        '  return new Set(["working"]).has(entry.state)',
        "}",
      ].join("\n"),
      "src/web/src/hooks/community/b-owned-idle.ts": [
        'import type { OwnedBotRuntimeEntry } from "@alook/shared"',
        'export const check = (entry: OwnedBotRuntimeEntry) => entry.state !== "idle"',
      ].join("\n"),
      "src/web/src/hooks/community/b-map-idle.ts": [
        "export function check(state: { botRuntimeById: ReadonlyMap<string, { state: string }> }, id: string) {",
        "  const rt = state.botRuntimeById.get(id)",
        '  return Boolean(rt && rt.state !== "idle")',
        "}",
      ].join("\n"),
    })
    for (const file of [
      "b-destructure.ts",
      "b-param-destructure.ts",
      "b-alias.ts",
      "b-switch.ts",
      "b-includes.ts",
      "b-set.ts",
      "b-owned-idle.ts",
      "b-map-idle.ts",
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

  it("allows clone-level task.status checks, SSOT calls, demo literals, and unrelated state machines", () => {
    const { violations } = validateBotRunningSsotContract(REPO_ROOT, {
      "src/web/src/hooks/community/ok-consumer.ts": [
        'import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"',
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

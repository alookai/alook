import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import {
  COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
  COMMUNITY_FOCUS_SET_EVENT,
  WS_EVENTS,
} from "@alook/shared"
import { OWNER_DEVICE_WS_TYPES } from "@alook/shared/owner-auth"
import { USER_WS_CLIENT_ACTIVITY_EVENT, USER_WS_DESKTOP_ROLE_EVENT } from "@alook/shared/user-ws-validation"
import { assertRawTransportAllowed } from "@/lib/alook-sdk"
import { SRC_ROOT, parseTs, readSource, unwrapTsExpression, walkProductionTs } from "@/test/architecture/ts-scan-utils"
import {
  OWNER_ACCOUNT_PROTECTION_HINT_PREFIX,
  OWNER_DEVICE_CERT_HINT_PREFIX,
  OwnerEgressDeniedError,
  USER_WS_EGRESS_POLICY,
  dispatchIncomingOwnerDeviceFrame,
  dispatchIncomingOwnerSecurityChangedFrame,
  gateUserWsOutboundFrame,
  getAccountProtectionEnabled,
  getDesktopRole,
  getPersistedAccountProtectionHint,
  hasAuthorizedDeviceCertHint,
  needsLazyOwnerSigning,
  onOwnerSecurityChanged,
  registerIncomingOwnerDeviceDispatcher,
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  sendUserWsFrame,
  setAccountProtectionEnabled,
  setDesktopRole,
  setDeviceCertHint,
  syncCrossTabDeviceCertHint,
  withOwnerSign,
  wrapUserWsSender,
} from "./egress-stub"

function getStringLiteralValue(node: ts.Expression | undefined): string | null {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return null
}

function staticImportsOf(relPath: string): string[] {
  const sf = parseTs(relPath)
  const out: string[] = []
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt)
      && stmt.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword
      && ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      out.push(stmt.moduleSpecifier.text)
    }
  }
  return out
}

const ALLOWED_RAW_WS_SEND = new Set(["hooks/use-user-ws.ts", "lib/desktop-ws-activity.ts"])
const ALLOWED_NON_WS_SEND_RECEIVERS = new Set(["options", "command", "webSdk.messages", "webSdk.pages"])

describe("Owner Egress V2 Static & Boot-Bundle Contracts", () => {
  it("enforces zero @alook/shared root-barrel and zero heavy owner-auth static imports on boot paths", () => {
    const bootFiles = [
      "lib/api/client.ts",
      "lib/alook-sdk.ts",
      "hooks/use-user-ws.ts",
      "lib/desktop-ws-activity.ts",
      "app/c/query-provider.tsx",
      "lib/community/notifications/desktop-local-bridge.ts",
      "lib/owner-auth/sign-context.ts",
      "lib/owner-auth/egress-stub.ts",
      "hooks/community/use-desktop-local-daemon.ts",
      "hooks/community/use-desktop-machine-pair.ts",
      "hooks/community/use-owner-auth-host-gate.ts",
      "lib/community/desktop-local-daemon-lifecycle.ts",
    ]
    const forbidden = new Set([
      "@alook/shared",
      "zod",
      "@/lib/owner-auth",
      "@/lib/owner-auth/owner-signer",
      "@/lib/owner-auth/device-auth",
      "./owner-signer",
      "./device-auth",
    ])
    for (const rel of bootFiles) {
      for (const spec of staticImportsOf(rel)) {
        if ((rel === "lib/desktop-ws-activity.ts" || rel === "hooks/community/use-desktop-local-daemon.ts")
          && spec === "@alook/shared") continue
        expect(forbidden.has(spec), `${rel} statically imports forbidden boot dep "${spec}"`).toBe(false)
      }
    }
    expect(staticImportsOf("lib/owner-auth/sign-context.ts")).toEqual([])
    expect(staticImportsOf("lib/owner-auth/egress-stub.ts").sort()).toEqual([
      "./sign-context",
      "@/lib/account-storage-reset",
    ])
    expect(staticImportsOf("lib/api/client.ts")).not.toContain("@/lib/owner-auth/egress-stub")
    expect(staticImportsOf("lib/alook-sdk.ts")).not.toContain("@/lib/owner-auth/egress-stub")
    expect(fs.existsSync(path.join(SRC_ROOT, "lib/owner-auth/index.ts"))).toBe(false)
    expect(OWNER_DEVICE_CERT_HINT_PREFIX).toBe("alook:owner-device-cert-present:")
  })

  it("forbids direct owner_auth_* Tauri calls and raw WebSocket .send() bypasses outside allowed files", () => {
    const directInvokeViolations: string[] = []
    const wsBypassViolations: string[] = []

    for (const rel of walkProductionTs(SRC_ROOT)) {
      const inOwnerAuth = rel.startsWith("lib/owner-auth/")
      const sf = parseTs(rel)
      const walk = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression
          const fnName = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee) ? callee.name.text : null

          if (!inOwnerAuth && (fnName === "tauriInvoke" || fnName === "invoke")) {
            const cmd = getStringLiteralValue(node.arguments[0])
            if (cmd?.startsWith("owner_auth_")) directInvokeViolations.push(`${rel}: ${cmd}`)
          }
          if (!inOwnerAuth && ts.isPropertyAccessExpression(callee)) {
            const prop = callee.name.text
            const recv = callee.expression.getText(sf)
            if ((prop === "send" || prop === "sendRaw") && !ALLOWED_RAW_WS_SEND.has(rel)
              && !ALLOWED_NON_WS_SEND_RECEIVERS.has(recv)
              && /(?:^|\.)(?:ws|socket|stream|webSocket|websocket)$/i.test(recv)) {
              wsBypassViolations.push(`${rel}: ${recv}.${prop}(...)`)
            }
          }
        }
        ts.forEachChild(node, walk)
      }
      walk(sf)
    }

    expect(directInvokeViolations).toEqual([])
    expect(wsBypassViolations).toEqual([])
  })

  it("verifies transport, WS, query-provider, and sign-out security wiring", () => {
    const wsSrc = readSource("hooks/use-user-ws.ts")
    expect(wsSrc).toContain("wrapUserWsSender")
    expect(wsSrc).toContain("setActiveOwnerWsSender")
    expect(wsSrc).toContain("dispatchIncomingOwnerDeviceFrame")
    expect(wsSrc).toContain("dispatchIncomingOwnerSecurityChangedFrame")

    const clientSrc = readSource("lib/api/client.ts")
    expect(clientSrc).toContain('import("@/lib/owner-auth/owner-signer")')
    expect(clientSrc).toContain("prepareSignedHttpRequest")
    expect(clientSrc).toContain("needsLazyOwnerSigning")
    expect(clientSrc).not.toContain("observeDesktopOwnerAuthResponse")
    expect(clientSrc).not.toContain("cacheAttachmentDigest")

    expect(readSource("lib/alook-sdk.ts")).toContain("assertRawTransportAllowed")

    const qpSrc = readSource("app/c/query-provider.tsx")
    expect(qpSrc).toContain("registerAccountCacheResetHook(clearDesktopOwnerAuthCaches)")
    expect(qpSrc).toContain("rememberActiveOwnerUserId(userId)")

    const authSrc = readSource("lib/auth-client.ts")
    expect(authSrc).toContain("clearDesktopOwnerAuthCaches()")
    expect(authSrc).toContain("clearAllStoredDeviceAuth(signOutEpoch)")

    const runtimeUpdSrc = readSource("lib/community/bots/runtime-updates.ts")
    expect(runtimeUpdSrc).toContain("withOwnerSign")
    expect(runtimeUpdSrc).toContain('"machine:update_runtime"')
  })

  it("enforces exhaustive User WS policy (all canonical client frames + 6 owner_device:* frames) and fail-closed raw transport", () => {
    const canonicalClientWsTypes = [
      "auth",
      "connection.ping",
      "connection.pong",
      USER_WS_CLIENT_ACTIVITY_EVENT,
      USER_WS_DESKTOP_ROLE_EVENT,
      COMMUNITY_FOCUS_SET_EVENT,
      WS_EVENTS.TYPING_START,
      WS_EVENTS.TYPING_STOP,
      COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
      "agent:interrupt",
      ...OWNER_DEVICE_WS_TYPES,
    ].sort()
    expect(Object.keys(USER_WS_EGRESS_POLICY).sort()).toEqual(canonicalClientWsTypes)
    for (const t of OWNER_DEVICE_WS_TYPES) {
      expect(USER_WS_EGRESS_POLICY[t]).toBe("device_pairing_ws")
    }

    // V16 Track B P2-1: AST-scan every outbound User WS send call site in src/web/src so new frame types cannot drift
    const knownWsConstValues: Record<string, string> = {
      COMMUNITY_FOCUS_SET_EVENT,
      COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
      USER_WS_CLIENT_ACTIVITY_EVENT,
      USER_WS_DESKTOP_ROLE_EVENT,
      "WS_EVENTS.TYPING_START": WS_EVENTS.TYPING_START,
      "WS_EVENTS.TYPING_STOP": WS_EVENTS.TYPING_STOP,
    }
    const discoveredWsTypes = new Set<string>()
    const unclassifiedCalls: string[] = []
    for (const rel of walkProductionTs(SRC_ROOT)) {
      const sf = parseTs(rel)
      const walkWs = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const calleeText = node.expression.getText(sf)
          const isWsSendCall =
            /(?:^|\.)(?:transport\.send|sendRef\.current|sendUserWsFrame|sendWs|sendResponderFrame)$/.test(calleeText)
            || (rel === "hooks/community/use-community-ws.ts" && calleeText === "send")
          if (isWsSendCall) {
            const rawArg = calleeText.endsWith("sendUserWsFrame") ? node.arguments[1] : node.arguments[0]
            const frameArg = rawArg ? unwrapTsExpression(rawArg) : undefined
            if (frameArg && ts.isObjectLiteralExpression(frameArg)) {
              for (const prop of frameArg.properties) {
                if (
                  ts.isPropertyAssignment(prop)
                  && ((ts.isIdentifier(prop.name) && prop.name.text === "type")
                    || (ts.isStringLiteral(prop.name) && prop.name.text === "type"))
                ) {
                  const val = getStringLiteralValue(prop.initializer)
                    ?? knownWsConstValues[prop.initializer.getText(sf)]
                    ?? null
                  if (!val) {
                    unclassifiedCalls.push(`${rel}: dynamic type ${prop.initializer.getText(sf)}`)
                  } else {
                    discoveredWsTypes.add(val)
                    if (!Object.prototype.hasOwnProperty.call(USER_WS_EGRESS_POLICY, val)) {
                      unclassifiedCalls.push(`${rel}: ${val}`)
                    }
                  }
                }
              }
            }
          }
        }
        ts.forEachChild(node, walkWs)
      }
      walkWs(sf)
    }
    expect(unclassifiedCalls).toEqual([])
    expect(discoveredWsTypes.size).toBeGreaterThanOrEqual(11)

    const rawSend = vi.fn()
    const send = wrapUserWsSender(rawSend)
    send({ type: "connection.ping", ts: 1 })
    send({ type: COMMUNITY_FOCUS_SET_EVENT, schemaVersion: 1, serverId: null, channelIds: [] })
    send({ type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT, schemaVersion: 1 })
    send({
      type: "owner_device:submit", requestId: "req_1",
      devicePubKey: "B".repeat(43), deviceKeyId: "D".repeat(22),
      deviceLabel: "iPhone", pakeB: "P".repeat(87), confirmB: "C".repeat(43),
    })
    expect(rawSend).toHaveBeenCalledTimes(4)

    expect(gateUserWsOutboundFrame({ type: "evil:frame" })).toMatchObject({ ok: false, code: "UNCLASSIFIED_WS_FRAME" })
    expect(gateUserWsOutboundFrame({ noType: 1 })).toMatchObject({ ok: false, code: "UNCLASSIFIED_WS_FRAME" })
    expect(() => sendUserWsFrame(rawSend, { type: "owner_device:reject" })).toThrow(OwnerEgressDeniedError)

    // Egress-stub cert hint, lazy check, storage failure fallback, and incoming dispatcher
    resetOwnerStubForTest()
    setDeviceCertHint("u-1", true)
    expect(hasAuthorizedDeviceCertHint("u-1")).toBe(true)
    setDeviceCertHint("u-1", false)
    expect(hasAuthorizedDeviceCertHint("u-1")).toBe(false)
    setAccountProtectionEnabled("u-1", false)
    expect(needsLazyOwnerSigning(
      "POST",
      "/api/community/bots",
      withOwnerSign({}, { kind: "control", scope: "bot:bind", payload: { type: "bot:added", botId: "b1" } }),
      "u-1",
    )).toBe(false)
    const origStorage = globalThis.localStorage
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("storage blocked") } })
    expect(hasAuthorizedDeviceCertHint("u-2")).toBe(false)
    vi.stubGlobal("localStorage", origStorage)
    const seen: unknown[] = []
    registerIncomingOwnerDeviceDispatcher((m) => seen.push(m))
    expect(dispatchIncomingOwnerDeviceFrame({ type: "owner_device:status" })).toBe(true)
    expect(seen).toHaveLength(1)
    expect(dispatchIncomingOwnerDeviceFrame({ type: "other:frame" })).toBe(false)

    // #6 security_changed dispatcher + #11 persisted account protection hint + desktopRole reset + cross-tab sync
    const memStore = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      get length() { return memStore.size },
      key: (i: number) => [...memStore.keys()][i] ?? null,
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => { memStore.set(k, v) },
      removeItem: (k: string) => { memStore.delete(k) },
    })
    try {
      rememberActiveOwnerUserId("u-sec")
      const changedEvents: Array<{ rootKeyId: string | null; protectionEnabled: boolean; updatedAt: number }> = []
      const unsubSec = onOwnerSecurityChanged((ev) => changedEvents.push(ev))
      expect(dispatchIncomingOwnerSecurityChangedFrame({ type: "other:frame" })).toBe(false)
      expect(dispatchIncomingOwnerSecurityChangedFrame({
        type: "community:owner.security_changed", rootKeyId: 123, protectionEnabled: true, updatedAt: 1,
      })).toBe(true)
      expect(changedEvents).toHaveLength(0)
      expect(dispatchIncomingOwnerSecurityChangedFrame({
        type: "community:owner.security_changed", rootKeyId: "R".repeat(22), protectionEnabled: true, updatedAt: 1000,
      })).toBe(true)
      expect(changedEvents).toEqual([{ rootKeyId: "R".repeat(22), protectionEnabled: true, updatedAt: 1000 }])
      expect(getAccountProtectionEnabled("u-sec")).toBe(true)
      expect(localStorage.getItem(`${OWNER_ACCOUNT_PROTECTION_HINT_PREFIX}u-sec`)).toBe("1")
      // P1-2a: stale out-of-order frame (updatedAt < 1000) is dropped without regressing protection
      expect(dispatchIncomingOwnerSecurityChangedFrame({
        type: "community:owner.security_changed", rootKeyId: null, protectionEnabled: false, updatedAt: 500,
      })).toBe(true)
      expect(getAccountProtectionEnabled("u-sec")).toBe(true)
      expect(changedEvents).toHaveLength(1)
      // P1-2b: frame scoped to a different expectedOwnerUserId is dropped while active owner is u-sec
      expect(dispatchIncomingOwnerSecurityChangedFrame({
        type: "community:owner.security_changed", rootKeyId: null, protectionEnabled: false, updatedAt: 3000,
      }, "u-other")).toBe(true)
      expect(getAccountProtectionEnabled("u-sec")).toBe(true)
      expect(changedEvents).toHaveLength(1)
      expect(dispatchIncomingOwnerSecurityChangedFrame({
        type: "community:owner.security_changed", rootKeyId: null, protectionEnabled: false, updatedAt: 2000,
      })).toBe(true)
      expect(getAccountProtectionEnabled("u-sec")).toBe(false)
      // P1-1: disabling protection removes persisted hint (never writes fail-open "0")
      expect(localStorage.getItem(`${OWNER_ACCOUNT_PROTECTION_HINT_PREFIX}u-sec`)).toBeNull()
      unsubSec()

      localStorage.setItem(`${OWNER_ACCOUNT_PROTECTION_HINT_PREFIX}u-cold`, "1")
      expect(getPersistedAccountProtectionHint("u-cold")).toBe(true)
      // P1-1: stale legacy "0" in localStorage is never trusted as fail-open false
      localStorage.setItem(`${OWNER_ACCOUNT_PROTECTION_HINT_PREFIX}u-cold`, "0")
      expect(getPersistedAccountProtectionHint("u-cold")).toBeUndefined()
      expect(needsLazyOwnerSigning(
        "POST",
        "/api/community/bots",
        withOwnerSign({}, { kind: "control", scope: "bot:bind", payload: { type: "bot:added", botId: "b1" } }),
        "u-cold",
      )).toBe(true)
      expect(getPersistedAccountProtectionHint(null)).toBeUndefined()

      setDesktopRole("u-sec", "main_computer")
      expect(getDesktopRole("u-sec")).toBe("main_computer")
      setDesktopRole("u-sec", null)
      expect(getDesktopRole("u-sec")).toBeUndefined()
      setDesktopRole("u-sec", null)
      syncCrossTabDeviceCertHint("u-sec")
      syncCrossTabDeviceCertHint(null)
      resetOwnerStubForTest()
    } finally {
      vi.unstubAllGlobals()
    }

    for (const [method, url] of [
      ["POST", "/api/community/channels/ch_1/messages"],
      ["PUT", "/api/community/owner-security/inventory"],
      ["POST", "/api/community/bots/bot_1/pii"],
      ["DELETE", "/api/community/machines/cm_1"],
      ["POST", "/api/community/machines/cm_1/runtimes/claude/update"],
    ] as const) {
      expect(() => assertRawTransportAllowed(method, url)).toThrow(OwnerEgressDeniedError)
    }
    expect(() => assertRawTransportAllowed("POST", "/api/community/notifications/devices")).not.toThrow()
    expect(() => assertRawTransportAllowed("GET", "/api/community/channels/ch_1/messages")).not.toThrow()
  })
})

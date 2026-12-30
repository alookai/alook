import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import {
  COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
  COMMUNITY_FOCUS_SET_EVENT,
  WS_EVENTS,
} from "@alook/shared"
import { OWNER_DEVICE_WS_TYPES } from "@alook/shared/owner-auth"
import { USER_WS_CLIENT_ACTIVITY_EVENT } from "@alook/shared/user-ws-validation"
import { assertRawTransportAllowed } from "@/lib/alook-sdk"
import {
  OWNER_DEVICE_CERT_HINT_PREFIX,
  OwnerEgressDeniedError,
  USER_WS_EGRESS_POLICY,
  gateUserWsOutboundFrame,
  sendUserWsFrame,
  wrapUserWsSender,
} from "./egress-stub"

const WEB_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function collectProdTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "__tests__" || entry.name === "node_modules") continue
      out.push(...collectProdTsFiles(full))
      continue
    }
    if (!/\.(?:ts|tsx)$/.test(entry.name)) continue
    if (/\.(?:test|spec|dom\.test)\.(?:ts|tsx)$/.test(entry.name)) continue
    out.push(full)
  }
  return out
}

function getStringLiteralValue(node: ts.Expression | undefined): string | null {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return null
}

function staticImportsOf(relPath: string): string[] {
  const src = fs.readFileSync(path.join(WEB_SRC_DIR, relPath), "utf8")
  const sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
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
      const imports = staticImportsOf(rel)
      for (const spec of imports) {
        if ((rel === "lib/desktop-ws-activity.ts" || rel === "hooks/community/use-desktop-local-daemon.ts")
          && spec === "@alook/shared") continue
        expect(forbidden.has(spec), `${rel} statically imports forbidden boot dep "${spec}"`).toBe(false)
      }
    }
    expect(staticImportsOf("lib/owner-auth/sign-context.ts")).toEqual([])
    expect(staticImportsOf("lib/api/client.ts")).not.toContain("@/lib/owner-auth/egress-stub")
    expect(staticImportsOf("lib/alook-sdk.ts")).not.toContain("@/lib/owner-auth/egress-stub")
    expect(staticImportsOf("lib/owner-auth/egress-stub.ts")).not.toContain("@alook/shared/owner-auth")
    expect(fs.existsSync(path.join(WEB_SRC_DIR, "lib/owner-auth/index.ts"))).toBe(false)
    expect(OWNER_DEVICE_CERT_HINT_PREFIX).toBe("alook:owner-device-cert-present:")
  })

  it("forbids direct owner_auth_* Tauri calls and raw WebSocket .send() bypasses outside allowed files", () => {
    const files = collectProdTsFiles(WEB_SRC_DIR)
    const directInvokeViolations: string[] = []
    const wsBypassViolations: string[] = []

    for (const full of files) {
      const rel = path.relative(WEB_SRC_DIR, full).replace(/\\/g, "/")
      const src = fs.readFileSync(full, "utf8")
      const inOwnerAuth = rel.startsWith("lib/owner-auth/")
      const sf = ts.createSourceFile(
        full, src, ts.ScriptTarget.Latest, true, full.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      )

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
    const wsSrc = fs.readFileSync(path.join(WEB_SRC_DIR, "hooks/use-user-ws.ts"), "utf8")
    expect(wsSrc).toContain("wrapUserWsSender")
    expect(wsSrc).toContain("setActiveOwnerWsSender")
    expect(wsSrc).toContain("dispatchIncomingOwnerDeviceFrame")

    const clientSrc = fs.readFileSync(path.join(WEB_SRC_DIR, "lib/api/client.ts"), "utf8")
    expect(clientSrc).toContain('import("@/lib/owner-auth/owner-signer")')
    expect(clientSrc).toContain("prepareSignedHttpRequest")
    expect(clientSrc).toContain("needsLazyOwnerSigning")
    expect(clientSrc).not.toContain("observeDesktopOwnerAuthResponse")
    expect(clientSrc).not.toContain("cacheAttachmentDigest")

    const sdkSrc = fs.readFileSync(path.join(WEB_SRC_DIR, "lib/alook-sdk.ts"), "utf8")
    expect(sdkSrc).toContain("assertRawTransportAllowed")

    const qpSrc = fs.readFileSync(path.join(WEB_SRC_DIR, "app/c/query-provider.tsx"), "utf8")
    expect(qpSrc).toContain("registerAccountCacheResetHook(clearDesktopOwnerAuthCaches)")
    expect(qpSrc).toContain("rememberActiveOwnerUserId(userId)")

    const authSrc = fs.readFileSync(path.join(WEB_SRC_DIR, "lib/auth-client.ts"), "utf8")
    expect(authSrc).toContain("clearDesktopOwnerAuthCaches()")
    expect(authSrc).toContain("clearAllStoredDeviceAuth(signOutEpoch)")

    const runtimeUpdSrc = fs.readFileSync(path.join(WEB_SRC_DIR, "lib/community/bots/runtime-updates.ts"), "utf8")
    expect(runtimeUpdSrc).toContain("withOwnerSign")
    expect(runtimeUpdSrc).toContain('"machine:update_runtime"')
  })

  it("enforces exhaustive User WS policy (all canonical client frames + 6 owner_device:* frames) and fail-closed raw transport", () => {
    const canonicalClientWsTypes = [
      "auth",
      "connection.ping",
      "connection.pong",
      USER_WS_CLIENT_ACTIVITY_EVENT,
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
      "WS_EVENTS.TYPING_START": WS_EVENTS.TYPING_START,
      "WS_EVENTS.TYPING_STOP": WS_EVENTS.TYPING_STOP,
    }
    const discoveredWsTypes = new Set<string>()
    const unclassifiedCalls: string[] = []
    for (const full of collectProdTsFiles(WEB_SRC_DIR)) {
      const rel = path.relative(WEB_SRC_DIR, full).replace(/\\/g, "/")
      const src = fs.readFileSync(full, "utf8")
      const sf = ts.createSourceFile(
        full, src, ts.ScriptTarget.Latest, true, full.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      )
      const walkWs = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const calleeText = node.expression.getText(sf)
          const isWsSendCall =
            /(?:^|\.)(?:transport\.send|sendRef\.current|sendUserWsFrame|sendWs|sendResponderFrame)$/.test(calleeText)
            || (rel === "hooks/community/use-community-ws.ts" && calleeText === "send")
          if (isWsSendCall) {
            const rawArg = calleeText.endsWith("sendUserWsFrame") ? node.arguments[1] : node.arguments[0]
            let frameArg = rawArg
            while (frameArg && (ts.isSatisfiesExpression(frameArg) || ts.isAsExpression(frameArg))) {
              frameArg = frameArg.expression
            }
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
    expect(() => sendUserWsFrame(rawSend, { type: "owner_device:reject" })).toThrow(OwnerEgressDeniedError)

    expect(() => assertRawTransportAllowed("POST", "/api/community/channels/ch_1/messages"))
      .toThrow(OwnerEgressDeniedError)
    expect(() => assertRawTransportAllowed("PUT", "/api/community/owner-security/inventory"))
      .toThrow(OwnerEgressDeniedError)
    expect(() => assertRawTransportAllowed("POST", "/api/community/bots/bot_1/pii"))
      .toThrow(OwnerEgressDeniedError)
    expect(() => assertRawTransportAllowed("DELETE", "/api/community/machines/cm_1"))
      .toThrow(OwnerEgressDeniedError)
    expect(() => assertRawTransportAllowed("POST", "/api/community/machines/cm_1/runtimes/claude/update"))
      .toThrow(OwnerEgressDeniedError)
    expect(() => assertRawTransportAllowed("POST", "/api/community/notifications/devices")).not.toThrow()
    expect(() => assertRawTransportAllowed("GET", "/api/community/channels/ch_1/messages")).not.toThrow()
  })
})

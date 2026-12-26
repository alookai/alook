import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { validateWebSdkTransportContract, WEB_SDK_EXEMPT_FILES } from "./web-sdk-transport-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const has = (list: string[], needle: string) => list.some((v) => v.includes(needle))

describe("web-sdk-transport-contract", () => {
  it("forbids all raw community fetches across src/web/src with zero allowlist exceptions", () => {
    const report = validateWebSdkTransportContract(REPO_ROOT)
    expect(report.scannedFileCount).toBeGreaterThan(200)
    expect(report.violations).toEqual([])
    expect([...WEB_SDK_EXEMPT_FILES].sort()).toEqual([
      "src/web/src/lib/alook-sdk-keepalive.ts",
      "src/web/src/lib/alook-sdk.ts",
      "src/web/src/lib/api/client.ts",
    ])
  })

  it("rejects raw fetches and template literals while exempting the two SDK transport adapters", () => {
    const { violations } = validateWebSdkTransportContract(REPO_ROOT, {
      "src/web/src/lib/new-raw.ts": 'export const f = () => fetch("/api/community/servers")',
      "src/web/src/lib/new-tpl.ts": "export const g = (id: string) => apiFetch(`/api/community/channels/${id}`)",
      "src/web/src/lib/new-bot.ts": 'export const m = () => apiFetch("/api/community/bots")',
      "src/web/src/lib/alook-sdk.ts": 'export const ok = () => fetch("/api/community/bots")',
      "src/web/src/lib/api/client.ts": 'export const ok = () => fetch("/api/community/users/me/profile")',
    })
    for (const name of ["new-raw.ts", "new-tpl.ts", "new-bot.ts"]) expect(has(violations, name), name).toBe(true)
    expect(has(violations, "alook-sdk.ts") || has(violations, "client.ts")).toBe(false)
  })

  it("blocks concise arrows, transport escapes, aliases, destructuring, namespace, and Request/URL", () => {
    const { violations } = validateWebSdkTransportContract(REPO_ROOT, {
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
  })

  it("blocks template conditionals, call/apply/bind, sendBeacon/XHR, object URLs, and split strings", () => {
    const { violations } = validateWebSdkTransportContract(REPO_ROOT, {
      "src/web/src/lib/b10.ts":
        'export const x = (c: boolean) => apiFetch(`${c ? "/api/health" : "/api/community/servers"}`)',
      "src/web/src/lib/b11.ts": [
        'const b = fetch.bind(globalThis)',
        'export const x = () => [',
        '  fetch.call(globalThis, "/api/community/servers"),',
        '  apiFetch.apply(null, ["/api/community/bots"]),',
        '  b("/api/community/channels"),',
        '  fetch.bind(globalThis)("/api/community/friends"),',
        "]",
      ].join("\n"),
      "src/web/src/lib/b12.ts": [
        'export const x = (xhr: XMLHttpRequest) => {',
        '  navigator.sendBeacon("/api/community/analytics/attribution")',
        '  xhr.open("GET", "/api/community/servers")',
        "}",
      ].join("\n"),
      "src/web/src/lib/b13.ts": [
        'const u = { a: "/api/community/servers" }',
        "export const x = () => apiFetch(u.a)",
      ].join("\n"),
      "src/web/src/lib/b14.ts": 'export const x = () => fetch("/api/" + "community" + "/servers")',
      "src/web/src/lib/b15.ts": [
        "const { transport: { get } } = webSdk",
        'export const x = () => get("/api/community/servers")',
      ].join("\n"),
      "src/web/src/lib/b16.ts": [
        'const path = "/api/community/servers"',
        "const u = { path }",
        "export const x = () => apiFetch(u.path)",
      ].join("\n"),
      "src/web/src/lib/b17.ts": [
        "const a = (u: string) => b(u)",
        "const b = (u: string) => apiFetch(u)",
        'export const x = () => a("/api/community/servers")',
      ].join("\n"),
      "src/web/src/lib/b18.ts": 'export const x = () => Reflect.apply(fetch, globalThis, ["/api/community/servers"])',
    })
    for (const name of ["b10.ts", "b11.ts", "b12.ts", "b13.ts", "b14.ts", "b15.ts", "b16.ts", "b17.ts", "b18.ts"]) {
      expect(has(violations, name), name).toBe(true)
    }
    expect(violations.filter((v) => v.includes("b11.ts"))).toHaveLength(4)
    expect(violations.filter((v) => v.includes("b12.ts"))).toHaveLength(2)
  })

  it("blocks raw /api/ws/token fetches and raw WebSocket construction across src/web/src", () => {
    const { violations } = validateWebSdkTransportContract(REPO_ROOT, {
      "src/web/src/hooks/ws1.ts": 'export const f = () => fetch("/api/ws/token?refresh=1")',
      "src/web/src/hooks/ws2.ts": 'export const f = () => apiFetch("/api/" + "ws/token")',
      "src/web/src/hooks/ws3.ts": 'export const f = () => new WebSocket("wss://alook.test/api/ws/user")',
      "src/web/src/hooks/ws4.ts": [
        'const W1 = globalThis.WebSocket',
        'const W2 = W1',
        'export const f = () => [new W2("wss://a.test"), new window["WebSocket"]("wss://a.test")]',
      ].join("\n"),
      "src/web/src/hooks/ws5.ts": [
        "const { WebSocket: WS } = globalThis",
        'export const f = ({ Ctor = WebSocket } = {}) => [new WS("wss://a.test"), new Ctor("wss://a.test")]',
      ].join("\n"),
      "src/web/src/hooks/ws6.ts": [
        "const WS = WebSocket",
        'export const f = () => Reflect.construct(WS, ["wss://a.test"])',
      ].join("\n"),
    })
    for (const name of ["ws1.ts", "ws2.ts", "ws3.ts", "ws4.ts", "ws5.ts", "ws6.ts"]) {
      expect(has(violations, name), name).toBe(true)
    }
    expect(violations.filter((v) => v.includes("ws4.ts"))).toHaveLength(2)
    expect(violations.filter((v) => v.includes("ws5.ts"))).toHaveLength(2)
  })

  it("blocks imported WebSocket aliases, WebSocket.bind, class extends, and globalThis.Reflect.construct", () => {
    const { violations } = validateWebSdkTransportContract(REPO_ROOT, {
      "src/web/src/hooks/ws7.ts": [
        'import { WebSocket as WS } from "ws"',
        'export const f = () => new WS("wss://a.test")',
      ].join("\n"),
      "src/web/src/hooks/ws8.ts": [
        "const Bound = WebSocket.bind(globalThis)",
        'export const f = () => [new Bound("wss://a.test"), new (WebSocket.bind(null))("wss://a.test")]',
      ].join("\n"),
      "src/web/src/hooks/ws9.ts": [
        "export class CustomWs extends WebSocket {}",
        "export const Anon = class extends globalThis.WebSocket {}",
      ].join("\n"),
      "src/web/src/hooks/ws10.ts": [
        'export const f = () => [',
        '  globalThis.Reflect.construct(WebSocket, ["wss://a.test"]),',
        '  window["Reflect"]["construct"](WebSocket, ["wss://a.test"]),',
        "]",
      ].join("\n"),
    })
    for (const name of ["ws7.ts", "ws8.ts", "ws9.ts", "ws10.ts"]) {
      expect(has(violations, name), name).toBe(true)
    }
    expect(violations.filter((v) => v.includes("ws8.ts"))).toHaveLength(2)
    expect(violations.filter((v) => v.includes("ws9.ts"))).toHaveLength(2)
    expect(violations.filter((v) => v.includes("ws10.ts"))).toHaveLength(2)
  })
})

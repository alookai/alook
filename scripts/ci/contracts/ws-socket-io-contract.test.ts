import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  WS_SOCKET_IO_HELPER_FILE,
  isWsDoProductionSourcePath,
  scanRepoForRawWsSocketIo,
  scanSourceForRawWsSocketIo,
} from "./ws-socket-io-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("ws-do socket I/O safety contract", () => {
  it("forbids raw .send and .close across all src/ws-do/src production files outside internal.ts helpers", () => {
    const violations = scanRepoForRawWsSocketIo(REPO_ROOT)
    expect(violations).toEqual([])
  })

  it("excludes test files, test-harness files, mocks, and src/ws-do/src/test helpers", () => {
    expect(isWsDoProductionSourcePath("src/ws-do/src/ws-durable/user-auth.ts")).toBe(true)
    expect(isWsDoProductionSourcePath("src/ws-do/src/ws-durable.ts")).toBe(true)
    expect(isWsDoProductionSourcePath("src/ws-do/src/ws-durable/user-auth.test.ts")).toBe(false)
    expect(isWsDoProductionSourcePath("src/ws-do/src/ws-durable/hide-my-bots-visibility.property.test.ts")).toBe(false)
    expect(isWsDoProductionSourcePath("src/ws-do/src/ws-durable/test-harness.ts")).toBe(false)
    expect(isWsDoProductionSourcePath("src/ws-do/src/routes/test-harness.ts")).toBe(false)
    expect(isWsDoProductionSourcePath("src/ws-do/src/__mocks__/cf.ts")).toBe(false)
    expect(isWsDoProductionSourcePath("src/ws-do/src/test/ws-frame-validator.ts")).toBe(false)
  })

  it("flags direct, optional-chaining, computed, prototype, Reflect, and detached .send/.close evasions", () => {
    const sample = `
      export function bad(ws: WebSocket) {
        ws.send("a")
        ws?.send("b")
        ws["send"]("c")
        ws[\`close\`](1000, "ok")
        ws.close(1008, "bad")
        ws?.close(1011)
        WebSocket.prototype.send.call(ws, "d")
        WebSocket.prototype["close"].apply(ws, [1000])
        const fn = ws.send
        fn("e")
        const { send } = ws
        const { close: end } = ws
        Reflect.get(ws, "send")
        Reflect.get(ws, "close")
        return end
      }
    `
    const violations = scanSourceForRawWsSocketIo("src/ws-do/src/ws-durable/user-auth.ts", sample)
    expect(violations.map((v) => `${v.line}:${v.method}:${v.kind}`)).toEqual([
      "3:send:member-access",
      "4:send:member-access",
      "5:send:member-access",
      "6:close:member-access",
      "7:close:member-access",
      "8:close:member-access",
      "9:send:member-access",
      "10:close:member-access",
      "11:send:member-access",
      "13:send:destructured-binding",
      "14:close:destructured-binding",
      "15:send:reflect-get",
      "16:close:reflect-get",
    ])
  })

  it("allows raw .send/.close only inside their dedicated helpers in internal.ts and rejects stray calls there", () => {
    const helperSource = `
      export function safeSendWebSocket(ws: WebSocket, data: string): boolean {
        ws.send(data)
        return true
      }
      export function safeCloseWebSocket(ws: WebSocket, code?: number, reason?: string): boolean {
        ws.close(code, reason)
        return true
      }
      export function strayInInternal(ws: WebSocket): void {
        ws.send("leaked")
        ws.close(1000, "leaked")
      }
      export function crossMethodInHelper(ws: WebSocket): void {
        ws.close(1000)
      }
    `
    const violations = scanSourceForRawWsSocketIo(WS_SOCKET_IO_HELPER_FILE, helperSource)
    expect(violations.map((v) => `${v.line}:${v.method}`)).toEqual([
      "11:send",
      "12:close",
      "15:close",
    ])
  })

  it("does not false-positive on options callback parameter destructuring or type annotations", () => {
    const benign = `
      export interface SenderOptions {
        send: (item: string) => Promise<void>
        close?: () => void
      }
      export type SendFn = WebSocket["send"]
      export async function run({ send }: SenderOptions, item: string): Promise<void> {
        await send(item)
      }
    `
    expect(scanSourceForRawWsSocketIo("src/ws-do/src/routes/broadcast.ts", benign)).toEqual([])
  })
})

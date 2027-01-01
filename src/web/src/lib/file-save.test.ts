import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  downloadUrl,
  saveFile,
  fileSaveMessage,
  fileSaveName,
  FILE_SAVE_CHUNK_BYTES,
  FILE_SAVE_MAX_CHUNK_BYTES,
  FILE_SAVE_MAX_BYTES,
} from "./file-save"
import { UnauthorizedError } from "./errors"
import { SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER } from "./session-account"
const bridge = vi.hoisted(() => ({ native: false, invoke: vi.fn() }))
vi.mock("@alook/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared")>(),
  isTauri: () => bridge.native,
  tauriInvoke: bridge.invoke,
}))
const id = "00000000-0000-4000-8000-000000000001"
function browser() {
  const anchor = { href: "", download: "", hidden: false, click: vi.fn(), remove: vi.fn() }
  vi.stubGlobal("document", { createElement: vi.fn(() => anchor), body: { appendChild: vi.fn() } })
  vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:save"), revokeObjectURL: vi.fn() })
  return anchor
}
function native() {
  bridge.native = true
  let bytes = 0
  let name = ""
  let mime = ""
  bridge.invoke.mockImplementation(async (command, { payload } = {}) => {
    if (command === "file_save_begin") { name = payload.name; mime = payload.mime; return { attemptId: id } }
    if (command === "file_save_write_chunk") { bytes += atob(payload.data).length; return { attemptId: id, bytes, sequence: payload.sequence + 1 } }
    if (command === "file_save_commit") return { attemptId: id, bytes, name, mime, sha256: "a".repeat(64), destination: "desktop", status: "saved" }
  })
}
beforeEach(() => { bridge.native = false; bridge.invoke.mockReset(); vi.stubGlobal("crypto", { randomUUID: () => id }); vi.useFakeTimers() })
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe("product file save", () => {
  it("uses authenticated fetch and reports browser started, retaining the URL while download begins", async () => {
    const anchor = browser()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("abc", { headers: { "content-length": "3" } })))
    expect(await downloadUrl("/private/file", "report-€.txt")).toEqual({ status: "started" })
    expect(fetch).toHaveBeenCalledWith("/private/file", { credentials: "same-origin", signal: undefined })
    expect(anchor.download).toBe("report-€.txt"); expect(anchor.click).toHaveBeenCalledOnce()
    expect(anchor.remove).toHaveBeenCalledOnce(); expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    vi.advanceTimersByTime(60_000); expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:save")
  })
  it("streams sequential bounded native chunks and validates the final receipt", async () => {
    native()
    const data = new Uint8Array(FILE_SAVE_CHUNK_BYTES * 2 + 1).fill(127)
    expect(await saveFile(new Blob([data]), "a.bin")).toEqual(expect.objectContaining({ status: "saved", bytes: data.length }))
    const chunks = bridge.invoke.mock.calls.filter(([command]) => command === "file_save_write_chunk").map(([, args]) => args.payload)
    expect(chunks.map(c => c.sequence)).toEqual([0, 1, 2])
    expect(chunks.map(c => c.offset)).toEqual([0, FILE_SAVE_CHUNK_BYTES, FILE_SAVE_CHUNK_BYTES * 2])
    expect(chunks.map(c => atob(c.data).length)).toEqual([FILE_SAVE_CHUNK_BYTES, FILE_SAVE_CHUNK_BYTES, 1])
    expect(bridge.invoke).not.toHaveBeenCalledWith("file_save_cancel", expect.anything())
  })
  it.each(["name", "mime", "bytes", "sha256", "attemptId", "destination", "status"])("rejects invalid native %s without browser fallback", async field => {
    browser(); native()
    const original = bridge.invoke.getMockImplementation()!
    bridge.invoke.mockImplementation(async (...args) => {
      const result = await original(...args)
      return args[0] === "file_save_commit" ? { ...result, [field]: "invalid" } : result
    })
    expect((await saveFile(new Blob(["a"]), "a.txt")).status).toBe("error")
    expect(bridge.invoke).toHaveBeenCalledWith("file_save_cancel", { attemptId: id })
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
  it("reports native share handoff without claiming a save or cancelling the shared file", async () => {
    native()
    const original = bridge.invoke.getMockImplementation()!
    bridge.invoke.mockImplementation(async (...args) => {
      const result = await original(...args)
      return args[0] === "file_save_commit" ? { ...result, status: "started", destination: "share" } : result
    })
    const result = await saveFile(new Blob(["attachment"]), "report.txt")
    expect(result).toEqual({ status: "started", destination: "share" })
    expect(fileSaveMessage(result)).toBe("Share sheet opened")
    expect(bridge.invoke).not.toHaveBeenCalledWith("file_save_cancel", expect.anything())
  })
  it.each([
    { status: "started", destination: "desktop" },
    { status: "saved", destination: "share" },
    { status: "started", destination: "share", bytes: 999 },
    { status: "started", destination: "share", sha256: "bad" },
  ])("rejects an inconsistent share receipt %j", async receipt => {
    native()
    const original = bridge.invoke.getMockImplementation()!
    bridge.invoke.mockImplementation(async (...args) => {
      const result = await original(...args)
      return args[0] === "file_save_commit" ? { ...result, ...receipt } : result
    })
    expect((await saveFile(new Blob(["a"]), "a.txt")).status).toBe("error")
  })
  it("cleans up native staging on a wrong chunk ack", async () => {
    native(); bridge.invoke.mockResolvedValue({ attemptId: id, bytes: 99, sequence: 1 })
    expect((await saveFile(new Blob(["a"]), "a")).status).toBe("error")
    expect(bridge.invoke).toHaveBeenCalledWith("file_save_cancel", { attemptId: id })
  })
  it("keeps picker cancellation neutral", async () => {
    native(); const original = bridge.invoke.getMockImplementation()!
    bridge.invoke.mockImplementation(async (...args) => args[0] === "file_save_commit" ? { attemptId: id, status: "cancelled" } : original(...args))
    expect(await saveFile(new Blob([]), "empty")).toEqual({ status: "cancelled" })
  })
  it("cancels a reader and native attempt on abort during streaming", async () => {
    native(); const controller = new AbortController()
    const original = bridge.invoke.getMockImplementation()!
    bridge.invoke.mockImplementation(async (...args) => { const value = await original(...args); if (args[0] === "file_save_write_chunk") controller.abort(); return value })
    expect(await saveFile(new Blob(["a"]), "a", { signal: controller.signal })).toEqual({ status: "cancelled" })
    expect(bridge.invoke).toHaveBeenCalledWith("file_save_cancel", { attemptId: id })
    expect(bridge.invoke.mock.calls.some(([c]) => c === "file_save_commit")).toBe(false)
  })
  it.each(["http", "missing-body", "short-body", "stream-error"])("does not report success on %s", async kind => {
    const anchor = browser()
    const response = kind === "http" ? new Response("no", { status: 403 })
      : kind === "missing-body" ? new Response(null)
        : kind === "short-body" ? new Response("a", { headers: { "content-length": "2" } })
          : new Response(new ReadableStream({ start(c) { c.error(new Error("read failed")) } }))
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))
    expect((await downloadUrl("/file", "a")).status).toBe("error"); expect(anchor.click).not.toHaveBeenCalled()
  })
  it("ignores compressed transfer length and accepts unknown length and empty files", async () => {
    native(); vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("abc", { headers: { "content-length": "1", "content-encoding": "gzip" } })))
    expect((await downloadUrl("/file", "a")).status).toBe("saved")
    expect(bridge.invoke).toHaveBeenCalledWith("file_save_begin", { payload: expect.objectContaining({ size: null }) })
    native(); expect((await saveFile(new Blob([]), "empty")).status).toBe("saved")
  })
  it("cleans browser resources when the click fails", async () => {
    const anchor = browser(); anchor.click.mockImplementation(() => { throw new Error("blocked") })
    expect((await saveFile(new Blob(["x"]), "a")).status).toBe("error")
    expect(anchor.remove).toHaveBeenCalled(); vi.advanceTimersByTime(60_000); expect(URL.revokeObjectURL).toHaveBeenCalled()
  })
  it("normalizes a coded native cancellation and cleans the attempt without fallback", async () => {
    const anchor = browser()
    native()
    const original = bridge.invoke.getMockImplementation()!
    bridge.invoke.mockImplementation(async (...args) => {
      if (args[0] === "file_save_commit") throw { code: "cancelled" }
      return original(...args)
    })
    expect(await saveFile(new Blob(["a"]), "a.txt")).toEqual({ status: "cancelled" })
    expect(bridge.invoke).toHaveBeenCalledWith("file_save_cancel", { attemptId: id })
    expect(anchor.click).not.toHaveBeenCalled()
  })
  it("returns a retryable error when the source cannot construct its stream", async () => {
    const anchor = browser()
    const blob = new Blob(["a"])
    vi.spyOn(blob, "stream").mockImplementation(() => { throw new Error("source unavailable") })
    expect(await saveFile(blob, "a.txt")).toEqual({ status: "error", message: "Couldn’t save this file" })
    expect(anchor.click).not.toHaveBeenCalled()
    expect(bridge.invoke).not.toHaveBeenCalled()
  })
  it("sanitizes paths, controls, reserved names and UTF-8 length", () => {
    expect(fileSaveName("../CON.txt")).toBe("_CON.txt")
    expect(fileSaveName("a\\b\0:c?.txt  ")).toBe("b_c_.txt")
    expect(fileSaveName("...")).toBe("download")
    expect(new TextEncoder().encode(fileSaveName("€".repeat(100))).length).toBeLessThanOrEqual(180)
  })
  it("surfaces native busy rejections distinctly from generic save errors", async () => {
    native()
    bridge.invoke.mockRejectedValueOnce("busy")
    const fromRust = await saveFile(new Blob(["a"]), "a.txt")
    expect(fromRust).toEqual({ status: "error", code: "busy", message: "Another file is already saving" })
    expect(fileSaveMessage(fromRust)).toBe("Another file is already saving")

    bridge.invoke.mockRejectedValueOnce({ code: "busy" })
    const fromPlugin = await saveFile(new Blob(["a"]), "a.txt")
    expect(fromPlugin).toEqual({ status: "error", code: "busy", message: "Another file is already saving" })
    expect(fileSaveMessage(fromPlugin)).toBe("Another file is already saving")
  })
  it("accepts decompressed responses whose body exceeds a stripped compressed content-length", async () => {
    const anchor = browser()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("decompressed payload", { headers: { "content-length": "4" } })))
    expect(await downloadUrl("/file", "doc.txt")).toEqual({ status: "started" })
    expect(anchor.click).toHaveBeenCalledOnce()

    native()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("decompressed payload", { headers: { "content-length": "4" } })))
    expect((await downloadUrl("/file", "doc.txt")).status).toBe("saved")
    expect(bridge.invoke).toHaveBeenCalledWith("file_save_begin", { payload: expect.objectContaining({ size: null }) })
  })
  it("rejects files larger than the practical save cap before invoking native staging", async () => {
    native()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("x", {
      headers: { "content-length": String(FILE_SAVE_MAX_BYTES + 1) },
    })))
    expect((await downloadUrl("/file", "huge.bin")).status).toBe("error")
    expect(bridge.invoke).not.toHaveBeenCalled()
  })
  it("fences authenticated attachment fetches with account header, 409 abort, and 401 invalidation", async () => {
    const RealURL = globalThis.URL
    browser()
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    expect(await downloadUrl("/attachments/a1", "a.txt", { authenticationAccount: "user-a" })).toEqual({ status: "started" })
    expect(fetchMock).toHaveBeenCalledWith("/attachments/a1", {
      credentials: "same-origin",
      signal: undefined,
      headers: { [SESSION_ACCOUNT_HEADER]: "user-a" },
    })

    fetchMock.mockResolvedValueOnce(new Response("mismatch", {
      status: 409,
      headers: { [SESSION_ACCOUNT_MISMATCH_HEADER]: "1" },
    }))
    await expect(downloadUrl("/attachments/a1", "a.txt", { authenticationAccount: "user-a" })).rejects.toMatchObject({ name: "AbortError" })

    const assign = vi.fn()
    vi.stubGlobal("URL", RealURL)
    vi.stubGlobal("window", { location: { origin: "https://alook.test", assign } })
    const onUnauthorized = vi.fn().mockResolvedValue(true)
    fetchMock.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
    await expect(downloadUrl("/attachments/a1", "a.txt", {
      authenticationAccount: "user-a",
      onUnauthorized,
    })).rejects.toBeInstanceOf(UnauthorizedError)
    expect(onUnauthorized).toHaveBeenCalledOnce()
    expect(assign).toHaveBeenCalledWith(new RealURL("/sign-in", "https://alook.test"))
  })

  it("never leaks X-Alook-Account-Id or triggers forced sign-out on cross-origin attachment fetches", async () => {
    const RealURL = globalThis.URL
    const assign = vi.fn()
    vi.stubGlobal("URL", RealURL)
    vi.stubGlobal("window", { location: { origin: "https://alook.test", href: "https://alook.test/c/me", assign } })
    const onUnauthorized = vi.fn().mockResolvedValue(true)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      .mockResolvedValueOnce(new Response("mismatch", {
        status: 409,
        headers: { [SESSION_ACCOUNT_MISMATCH_HEADER]: "1" },
      }))
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
    vi.stubGlobal("fetch", fetchMock)

    const res401 = await downloadUrl("https://cdn.evil.example/img.png", "img.png", {
      authenticationAccount: "user-secret-id",
      onUnauthorized,
    })
    expect(res401.status).toBe("error")
    expect(fetchMock).toHaveBeenNthCalledWith(1, "https://cdn.evil.example/img.png", {
      credentials: "same-origin",
      signal: undefined,
    })

    const res409 = await downloadUrl("//cdn.evil.example/img.png", "img.png", {
      authenticationAccount: "user-secret-id",
      onUnauthorized,
    })
    expect(res409.status).toBe("error")
    expect(fetchMock).toHaveBeenNthCalledWith(2, "//cdn.evil.example/img.png", {
      credentials: "same-origin",
      signal: undefined,
    })

    const resBackslash = await downloadUrl("/\\cdn.evil.example/img.png", "img.png", {
      authenticationAccount: "user-secret-id",
      onUnauthorized,
    })
    expect(resBackslash.status).toBe("error")
    expect(fetchMock).toHaveBeenNthCalledWith(3, "/\\cdn.evil.example/img.png", {
      credentials: "same-origin",
      signal: undefined,
    })

    // Same-origin request redirected to a cross-origin R2 URL returning 401 must not trigger forced sign-out
    const redirected401 = new Response("expired presigned url", { status: 401 })
    Object.defineProperty(redirected401, "url", { value: "https://r2-bucket.example.com/object.png" })
    fetchMock.mockResolvedValueOnce(redirected401)
    const resRedirected = await downloadUrl("/api/community/attachments/a1", "img.png", {
      authenticationAccount: "user-secret-id",
      onUnauthorized,
    })
    expect(resRedirected.status).toBe("error")

    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it("treats relative paths as same-origin and absolute URLs as cross-origin under opaque 'null' origin (about:blank)", async () => {
    const RealURL = globalThis.URL
    const anchor = browser()
    const assign = vi.fn()
    vi.stubGlobal("URL", Object.assign(RealURL, {
      createObjectURL: vi.fn(() => "blob:opaque"),
      revokeObjectURL: vi.fn(),
    }))
    vi.stubGlobal("window", { location: { origin: "null", href: "about:blank", assign } })
    const onUnauthorized = vi.fn().mockResolvedValue(true)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
    vi.stubGlobal("fetch", fetchMock)

    expect(await downloadUrl("/attachments/a1", "a.txt", {
      authenticationAccount: "user-a",
      onUnauthorized,
    })).toEqual({ status: "started" })
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/attachments/a1", {
      credentials: "same-origin",
      signal: undefined,
      headers: { [SESSION_ACCOUNT_HEADER]: "user-a" },
    })
    expect(anchor.click).toHaveBeenCalledOnce()

    const crossOrigin = await downloadUrl("https://evil.example/x", "x.txt", {
      authenticationAccount: "user-a",
      onUnauthorized,
    })
    expect(crossOrigin.status).toBe("error")
    expect(fetchMock).toHaveBeenNthCalledWith(2, "https://evil.example/x", {
      credentials: "same-origin",
      signal: undefined,
    })

    // Control-char bypasses like "/\t/evil.example/img.png" and "/\r\n/evil.example/img.png" are rejected as cross-origin
    fetchMock
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
    expect((await downloadUrl("/\t/evil.example/img.png", "img.png", {
      authenticationAccount: "user-a",
      onUnauthorized,
    })).status).toBe("error")
    expect(fetchMock).toHaveBeenNthCalledWith(3, "/\t/evil.example/img.png", {
      credentials: "same-origin",
      signal: undefined,
    })
    expect((await downloadUrl("/\r\n/evil.example/img.png", "img.png", {
      authenticationAccount: "user-a",
      onUnauthorized,
    })).status).toBe("error")
    expect(fetchMock).toHaveBeenNthCalledWith(4, "/\r\n/evil.example/img.png", {
      credentials: "same-origin",
      signal: undefined,
    })

    // Stubbed non-constructor URL global still allows clean root-relative "/attachments/a1"
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:stub"), revokeObjectURL: vi.fn() })
    vi.stubGlobal("window", { location: { origin: "https://alook.test", href: "https://alook.test/c/me", assign } })
    expect(await downloadUrl("/attachments/a1", "a.txt", {
      authenticationAccount: "user-a",
      onUnauthorized,
    })).toEqual({ status: "started" })
    expect(fetchMock).toHaveBeenNthCalledWith(5, "/attachments/a1", {
      credentials: "same-origin",
      signal: undefined,
      headers: { [SESSION_ACCOUNT_HEADER]: "user-a" },
    })

    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it("reconciles legacy .gif/.webp download filenames with actual response Content-Type", async () => {
    const anchor = browser()
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("webp-bytes", { status: 200, headers: { "content-type": "image/webp" } }))
      .mockResolvedValueOnce(new Response("gif-bytes", { status: 200, headers: { "content-type": "image/gif" } })))

    expect(await downloadUrl("/api/community/memes/builtin/alook-cooking?v=2", "alook-cooking.gif")).toEqual({ status: "started" })
    expect(anchor.download).toBe("alook-cooking.webp")

    expect(await downloadUrl("/api/community/memes/builtin/alook-cooking?v=2", "alook-cooking.webp")).toEqual({ status: "started" })
    expect(anchor.download).toBe("alook-cooking.gif")
  })

  it("maps mobile error codes, fallback MIME inference, and mobileAction destinations", async () => {
    native()
    const baseImpl = bridge.invoke.getMockImplementation()!
    for (const [errCode, expectedMsg] of [
      ["permission_denied", "Allow Photos access in Settings"],
      ["unsupported_media", "Can’t save this file type to Photos"],
      ["unavailable", "Couldn’t save — retry"],
      ["invalid_request", "Couldn’t save — retry"],
    ] as const) {
      bridge.invoke.mockRejectedValueOnce(errCode)
      const res = await saveFile(new Blob(["x"]), "a.png", { mobileAction: "save_to_photos" })
      expect(res.status).toBe("error")
      expect(fileSaveMessage(res)).toBe(expectedMsg)
    }

    let chunkBytes = 0
    bridge.invoke.mockImplementation(async (command, args) => {
      if (command === "file_save_begin") {
        chunkBytes = 0
        return { attemptId: id }
      }
      if (command === "file_save_write_chunk") {
        chunkBytes += atob(args.payload.data).length
        return { attemptId: id, bytes: chunkBytes, sequence: args.payload.sequence + 1 }
      }
      if (command === "file_save_commit_action") {
        const p = args.payload as { attemptId: string; bytes: number; action: string }
        const dest = p.action === "save_to_files" ? "files" : "downloads"
        return {
          attemptId: p.attemptId,
          status: "saved",
          name: p.action === "save_to_files" ? "clip.mp4" : "pic.png",
          mime: p.action === "save_to_files" ? "video/mp4" : "image/png",
          bytes: p.bytes,
          sha256: "b".repeat(64),
          destination: dest,
        }
      }
      return baseImpl(command, args)
    })

    const savedVideo = await saveFile(
      new Blob(["v"], { type: "application/octet-stream" }),
      "clip.mp4",
      { mobileAction: "save_to_files", fallbackMime: "video/mp4" },
    )
    expect(savedVideo.status).toBe("saved")

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("img", {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    })))
    const downloaded = await downloadUrl("/api/pic", "pic.png", { mobileAction: "share_out" })
    expect(downloaded.status).toBe("saved")
  })

  it("coalesces stream chunks up to negotiated 512 KiB maxChunkBytes serially with exact binary fidelity", async () => {
    bridge.native = true
    let bytes = 0
    let inFlight = 0
    let maxConcurrent = 0
    const decodedChunks: Uint8Array[] = []
    bridge.invoke.mockImplementation(async (command, { payload } = {}) => {
      if (command === "file_save_begin") {
        return { attemptId: id, bytes: 0, sequence: 0, maxChunkBytes: FILE_SAVE_MAX_CHUNK_BYTES }
      }
      if (command === "file_save_write_chunk") {
        inFlight += 1
        maxConcurrent = Math.max(maxConcurrent, inFlight)
        await Promise.resolve()
        const raw = Uint8Array.from(atob(payload.data), (ch) => ch.charCodeAt(0))
        decodedChunks.push(raw)
        bytes += raw.byteLength
        inFlight -= 1
        return { attemptId: id, bytes, sequence: payload.sequence + 1 }
      }
      if (command === "file_save_commit") {
        return {
          attemptId: id,
          bytes,
          name: "card.png",
          mime: "image/png",
          sha256: "a".repeat(64),
          destination: "desktop",
          status: "saved",
        }
      }
    })

    const totalSize = 750 * 1024
    const expected = new Uint8Array(totalSize)
    for (let i = 0; i < totalSize; i += 1) expected[i] = i % 251
    const chunkedResponse = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < expected.byteLength; offset += 65_536) {
          controller.enqueue(expected.subarray(offset, offset + 65_536))
        }
        controller.close()
      },
    }), { status: 200, headers: { "content-type": "image/png", "content-length": String(totalSize) } })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(chunkedResponse))

    const result = await downloadUrl("/api/card.png", "card.png")
    expect(result).toEqual(expect.objectContaining({ status: "saved", bytes: totalSize }))
    expect(maxConcurrent).toBe(1)
    expect(decodedChunks.map((part) => part.byteLength)).toEqual([
      FILE_SAVE_MAX_CHUNK_BYTES,
      totalSize - FILE_SAVE_MAX_CHUNK_BYTES,
    ])
    const reassembled = new Uint8Array(totalSize)
    let cursor = 0
    for (const part of decodedChunks) {
      reassembled.set(part, cursor)
      cursor += part.byteLength
    }
    expect(reassembled).toEqual(expected)
  })

  it("clamps oversized maxChunkBytes to 512 KiB and falls back to 64 KiB for invalid receipts", async () => {
    const runWithBeginMax = async (maxChunkBytes: unknown, size: number) => {
      bridge.native = true
      bridge.invoke.mockReset()
      let bytes = 0
      const sizes: number[] = []
      bridge.invoke.mockImplementation(async (command, { payload } = {}) => {
        if (command === "file_save_begin") {
          return maxChunkBytes === undefined ? { attemptId: id } : { attemptId: id, maxChunkBytes }
        }
        if (command === "file_save_write_chunk") {
          const len = atob(payload.data).length
          sizes.push(len)
          bytes += len
          return { attemptId: id, bytes, sequence: payload.sequence + 1 }
        }
        if (command === "file_save_commit") {
          return {
            attemptId: id,
            bytes,
            name: "sample.bin",
            mime: "application/octet-stream",
            sha256: "a".repeat(64),
            destination: "desktop",
            status: "saved",
          }
        }
      })
      const payload = new Uint8Array(size).fill(42)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload)
          controller.close()
        },
      })
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(stream, {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": String(size) },
      })))
      const res = await downloadUrl("/api/sample.bin", "sample.bin")
      expect(res.status).toBe("saved")
      return sizes
    }

    expect(await runWithBeginMax(1_048_576, FILE_SAVE_MAX_CHUNK_BYTES + 128)).toEqual([
      FILE_SAVE_MAX_CHUNK_BYTES,
      128,
    ])
    expect(await runWithBeginMax(0, FILE_SAVE_CHUNK_BYTES + 10)).toEqual([FILE_SAVE_CHUNK_BYTES, 10])
    expect(await runWithBeginMax(-16, FILE_SAVE_CHUNK_BYTES + 10)).toEqual([FILE_SAVE_CHUNK_BYTES, 10])
    expect(await runWithBeginMax(Number.NaN, FILE_SAVE_CHUNK_BYTES + 10)).toEqual([FILE_SAVE_CHUNK_BYTES, 10])
    expect(await runWithBeginMax("524288", FILE_SAVE_CHUNK_BYTES + 10)).toEqual([FILE_SAVE_CHUNK_BYTES, 10])
  })

  it("normalizes structured TauriCommandError, JSON-encoded strings, and N-1 legacy strings", async () => {
    native()
    bridge.invoke.mockRejectedValueOnce({
      code: "permission_denied",
      message: "Photos permission denied",
      params: { platform: "ios" },
    })
    expect(await saveFile(new Blob(["a"]), "a.png")).toEqual({
      status: "error",
      code: "permission_denied",
      message: "Allow Photos access in Settings",
    })

    bridge.invoke.mockRejectedValueOnce(
      JSON.stringify({ code: "unsupported_media", message: "Unsupported format" }),
    )
    expect(await saveFile(new Blob(["a"]), "a.bin")).toEqual({
      status: "error",
      code: "unsupported_media",
      message: "Can’t save this file type to Photos",
    })

    bridge.invoke.mockRejectedValueOnce(
      new Error(JSON.stringify({ code: "cancelled", message: "User cancelled" })),
    )
    expect(await saveFile(new Blob(["a"]), "a.txt")).toEqual({ status: "cancelled" })

    bridge.invoke.mockRejectedValueOnce("Save cancelled")
    expect(await saveFile(new Blob(["a"]), "a.txt")).toEqual({ status: "cancelled" })

    bridge.invoke.mockRejectedValueOnce({ code: "invalid_request", message: "Bad path" })
    expect(await saveFile(new Blob(["a"]), "a.txt")).toEqual({
      status: "error",
      code: "invalid_request",
      message: "Couldn’t save this file",
    })

    bridge.invoke.mockRejectedValueOnce(null)
    expect(await saveFile(new Blob(["a"]), "a.txt")).toEqual({
      status: "error",
      message: "Couldn’t save this file",
    })

    bridge.invoke.mockRejectedValueOnce({ code: "file_too_large", message: "File too large" })
    expect(await saveFile(new Blob(["a"]), "a.bin")).toEqual({
      status: "error",
      message: "This file exceeds the maximum save size.",
    })
  })
})

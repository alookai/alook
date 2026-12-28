import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_SIZE_BYTES } from "@alook/shared"
import {
  ackMobileShareIn,
  composeShareInDraftText,
  discardAllMobileShareIn,
  discardMobileShareIn,
  listenMobileShareIn,
  parseShareInBatch,
  parseShareInChunk,
  peekMobileShareIn,
  readMobileShareInChunk,
  readMobileShareInFile,
  SHARE_IN_CHUNK_BYTES,
  type ShareInFileMeta,
} from "./mobile-share-in"
import {
  armPushActivationLock,
  armShareInLock,
  isDocumentCleanForAutoUpdate,
  registerAutoReloadCleanlinessProbe,
  releasePushActivationLock,
  releaseShareInLock,
} from "@/lib/service-worker/auto-reload-guard"

const VALID_UUID = "123E4567-E89B-42D3-A456-426614174000"
const VALID_UUID_LOWER = VALID_UUID.toLowerCase()

function encodeBase64(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function installMobileTauri(invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const channels: Array<{ onmessage?: (value: unknown) => void }> = []
  class MockChannel {
    onmessage?: (value: unknown) => void
    constructor() {
      channels.push(this)
    }
  }
  const win = {
    __ALOOK_NATIVE_RUNTIME__: { formFactor: "mobile" },
    __TAURI__: { core: { invoke, Channel: MockChannel } },
  }
  vi.stubGlobal("window", win)
  return { channels, win }
}

beforeEach(() => {
  vi.restoreAllMocks()
  releasePushActivationLock()
  releaseShareInLock()
})

afterEach(() => {
  vi.unstubAllGlobals()
  releasePushActivationLock()
  releaseShareInLock()
})

describe("parseShareInBatch", () => {
  it("parses valid text, url, files, and truncatedFileCount with strict normalization", () => {
    const parsed = parseShareInBatch({
      batchId: VALID_UUID,
      receivedAtMs: 1_766_900_000_000,
      text: "  Hello world  ",
      url: "https://alook.ai/docs?a=1",
      files: [
        {
          fileId: "item_0",
          name: "../evil/photo.jpg",
          mime: "IMAGE/JPEG; charset=utf-8",
          bytes: 1024,
          width: 800,
          height: 600,
        },
        {
          fileId: "item-1",
          name: "archive.bin",
          mime: "",
          bytes: 2048,
        },
      ],
      truncatedFileCount: 2,
    })

    expect(parsed).toEqual({
      batchId: VALID_UUID_LOWER,
      receivedAtMs: 1_766_900_000_000,
      text: "Hello world",
      url: "https://alook.ai/docs?a=1",
      files: [
        {
          fileId: "item_0",
          name: "photo.jpg",
          mime: "image/jpeg",
          bytes: 1024,
          width: 800,
          height: 600,
        },
        {
          fileId: "item-1",
          name: "archive.bin",
          mime: "application/octet-stream",
          bytes: 2048,
        },
      ],
      truncatedFileCount: 2,
    })
  })

  it("rejects unknown keys, empty batches, unsafe schemes, oversized payloads, and bad IDs", () => {
    const base = {
      batchId: VALID_UUID,
      receivedAtMs: 1_766_900_000_000,
      text: "hi",
      files: [],
    }
    expect(parseShareInBatch(null)).toBeNull()
    expect(parseShareInBatch([])).toBeNull()
    expect(parseShareInBatch({ ...base, extra: true })).toBeNull()
    expect(parseShareInBatch({ ...base, batchId: "not-a-uuid" })).toBeNull()
    expect(parseShareInBatch({ ...base, receivedAtMs: 0 })).toBeNull()
    expect(parseShareInBatch({ ...base, text: "   " })).toBeNull()
    expect(parseShareInBatch({ ...base, text: "bad\u0000text" })).toBeNull()
    expect(parseShareInBatch({ ...base, text: "a".repeat(33 * 1024) })).toBeNull()
    expect(parseShareInBatch({ ...base, text: 123 })).toBeNull()
    expect(parseShareInBatch({ ...base, url: "javascript:alert(1)" })).toBeNull()
    expect(parseShareInBatch({ ...base, url: "file:///etc/passwd" })).toBeNull()
    expect(parseShareInBatch({ ...base, url: "not a url" })).toBeNull()
    expect(parseShareInBatch({ ...base, url: `https://a.test/${"x".repeat(4100)}` })).toBeNull()
    expect(parseShareInBatch({ ...base, url: 42 })).toBeNull()
    expect(parseShareInBatch({ ...base, truncatedFileCount: 0 })).toBeNull()

    const tooManyFiles = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, i) => ({
      fileId: `f-${i}`,
      name: `a-${i}.png`,
      mime: "image/png",
      bytes: 10,
    }))
    expect(parseShareInBatch({ ...base, files: tooManyFiles })).toBeNull()

    expect(
      parseShareInBatch({
        ...base,
        files: [{ fileId: "../bad", name: "a.png", mime: "image/png", bytes: 10 }],
      }),
    ).toBeNull()
    expect(
      parseShareInBatch({
        ...base,
        files: [{ fileId: "ok", name: "   ", mime: "image/png", bytes: 10 }],
      }),
    ).toBeNull()
    expect(
      parseShareInBatch({
        ...base,
        files: [{ fileId: "ok", name: "a.png", mime: "bad mime", bytes: 10 }],
      }),
    ).toBeNull()
    expect(
      parseShareInBatch({
        ...base,
        files: [{ fileId: "ok", name: "a.png", mime: "image/png", bytes: MAX_ATTACHMENT_SIZE_BYTES + 1 }],
      }),
    ).toBeNull()
    expect(
      parseShareInBatch({
        ...base,
        files: [{ fileId: "ok", name: "a.png", mime: "image/png", bytes: 10, width: -1 }],
      }),
    ).toBeNull()
    expect(
      parseShareInBatch({
        ...base,
        files: [{ fileId: "ok", name: "a.png", mime: "image/png", bytes: 10, path: "/tmp/x" }],
      }),
    ).toBeNull()
    expect(
      parseShareInBatch({
        ...base,
        files: [
          { fileId: "dup", name: "a.png", mime: "image/png", bytes: 10 },
          { fileId: "dup", name: "b.png", mime: "image/png", bytes: 10 },
        ],
      }),
    ).toBeNull()
  })
})

describe("parseShareInChunk and composeShareInDraftText", () => {
  it("validates chunk keys, offset, base64 payload, and max bytes", () => {
    const raw = new Uint8Array([1, 2, 3, 4])
    const ok = parseShareInChunk({ offset: 0, data: encodeBase64(raw), eof: true }, 0, 16)
    expect(ok?.offset).toBe(0)
    expect(Array.from(ok?.data ?? [])).toEqual([1, 2, 3, 4])
    expect(ok?.eof).toBe(true)

    expect(parseShareInChunk({ offset: 0, data: "", eof: true }, 0, 16)?.data.byteLength).toBe(0)
    expect(parseShareInChunk({ offset: 4, data: encodeBase64(raw), eof: true }, 0, 16)).toBeNull()
    expect(parseShareInChunk({ offset: 0, data: encodeBase64(raw), eof: true }, 0, 2)).toBeNull()
    expect(parseShareInChunk({ offset: 0, data: "%%%bad%%%", eof: true }, 0, 16)).toBeNull()
    expect(parseShareInChunk({ offset: 0, data: "", eof: true, extra: 1 }, 0, 16)).toBeNull()
    expect(parseShareInChunk({ offset: 0, data: 123, eof: true }, 0, 16)).toBeNull()
  })

  it("composes text and url without duplicating an embedded url", () => {
    expect(composeShareInDraftText({ text: "Check this", url: "https://alook.ai" })).toBe(
      "Check this\nhttps://alook.ai",
    )
    expect(
      composeShareInDraftText({ text: "Check https://alook.ai now", url: "https://alook.ai" }),
    ).toBe("Check https://alook.ai now")
    expect(composeShareInDraftText({ url: "https://alook.ai" })).toBe("https://alook.ai")
    expect(composeShareInDraftText({})).toBe("")
  })
})

describe("mobile share-in IPC wrappers", () => {
  it("no-ops safely outside mobile Tauri and on missing native commands", async () => {
    expect(await peekMobileShareIn()).toBeNull()
    const stop = await listenMobileShareIn(vi.fn())
    expect(() => stop()).not.toThrow()
    await expect(ackMobileShareIn(VALID_UUID)).resolves.toBeUndefined()
    await expect(discardMobileShareIn(VALID_UUID)).resolves.toBeUndefined()
    await expect(discardAllMobileShareIn()).resolves.toBeUndefined()
    await expect(readMobileShareInChunk(VALID_UUID, "f1", 0)).rejects.toThrow("native_bridge_unavailable")

    const invoke = vi.fn().mockRejectedValue(new Error("Command mobile_share_in_peek not found"))
    installMobileTauri(invoke)
    expect(await peekMobileShareIn()).toBeNull()
    const legacyStop = await listenMobileShareIn(vi.fn())
    legacyStop()
    await expect(ackMobileShareIn(VALID_UUID)).resolves.toBeUndefined()
    await expect(discardMobileShareIn(VALID_UUID)).resolves.toBeUndefined()
    await expect(discardAllMobileShareIn()).resolves.toBeUndefined()
  })

  it("listens, peeks, streams multi-chunk files, acks, discards, and rejects malformed responses", async () => {
    const fileBytes = new Uint8Array(SHARE_IN_CHUNK_BYTES + 12)
    fileBytes.fill(65)
    fileBytes[fileBytes.length - 1] = 90

    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_share_in_listen") return 7
      if (cmd === "mobile_share_in_unlisten") return undefined
      if (cmd === "mobile_share_in_peek") {
        return {
          batchId: VALID_UUID,
          receivedAtMs: 1_766_900_000_000,
          text: "Shared note",
          files: [{ fileId: "f_0", name: "photo.png", mime: "image/png", bytes: fileBytes.byteLength }],
        }
      }
      if (cmd === "mobile_share_in_read_chunk") {
        const offset = Number(args?.offset ?? 0)
        const length = Number(args?.length ?? 0)
        const slice = fileBytes.subarray(offset, offset + length)
        return {
          offset,
          data: encodeBase64(slice),
          eof: offset + slice.byteLength >= fileBytes.byteLength,
        }
      }
      if (cmd === "mobile_share_in_ack" || cmd === "mobile_share_in_discard" || cmd === "mobile_share_in_discard_all") {
        return undefined
      }
      throw new Error(`unexpected ${cmd}`)
    })
    const { channels } = installMobileTauri(invoke)

    const onSignal = vi.fn()
    const unlisten = await listenMobileShareIn(onSignal)
    channels[0]?.onmessage?.(undefined)
    expect(onSignal).toHaveBeenCalledTimes(1)

    const batch = await peekMobileShareIn()
    expect(batch?.batchId).toBe(VALID_UUID_LOWER)

    const file = await readMobileShareInFile(VALID_UUID, batch!.files[0]!)
    expect(file.name).toBe("photo.png")
    expect(file.type).toBe("image/png")
    expect(file.size).toBe(fileBytes.byteLength)
    const readBack = new Uint8Array(await file.arrayBuffer())
    expect(readBack[readBack.length - 1]).toBe(90)

    await ackMobileShareIn(VALID_UUID)
    await discardMobileShareIn(VALID_UUID)
    await discardAllMobileShareIn()
    unlisten()

    expect(invoke).toHaveBeenCalledWith("mobile_share_in_ack", { batchId: VALID_UUID_LOWER })
    expect(invoke).toHaveBeenCalledWith("mobile_share_in_discard", { batchId: VALID_UUID_LOWER })
    expect(invoke).toHaveBeenCalledWith("mobile_share_in_discard_all", undefined)
    expect(invoke).toHaveBeenCalledWith("mobile_share_in_unlisten", { registrationId: 7 })
  })

  it("enforces abort, unexpected EOF, invalid args, and non-missing errors", async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "mobile_share_in_read_chunk") return { offset: 0, data: "", eof: true }
      if (cmd === "mobile_share_in_peek") return { invalid: true }
      if (cmd === "mobile_share_in_listen") return -1
      throw new Error("boom")
    })
    installMobileTauri(invoke)

    const meta: ShareInFileMeta = { fileId: "f_0", name: "a.bin", mime: "application/octet-stream", bytes: 10 }
    await expect(readMobileShareInFile(VALID_UUID, meta)).rejects.toThrow("unexpected_eof")

    const aborted = new AbortController()
    aborted.abort()
    await expect(readMobileShareInFile(VALID_UUID, meta, aborted.signal)).rejects.toThrow("Aborted share-in read")

    await expect(readMobileShareInFile("bad", meta)).rejects.toThrow("invalid_batch_id")
    await expect(readMobileShareInFile(VALID_UUID, { ...meta, fileId: "../x" })).rejects.toThrow("invalid_file_id")
    await expect(readMobileShareInFile(VALID_UUID, { ...meta, bytes: 0 })).rejects.toThrow("invalid_file_size")
    await expect(readMobileShareInChunk(VALID_UUID, "f_0", -1)).rejects.toThrow("invalid_chunk_offset")
    await expect(peekMobileShareIn()).rejects.toThrow("invalid_native_response")
    await expect(listenMobileShareIn(vi.fn())).rejects.toThrow("invalid_native_response")
    await expect(ackMobileShareIn("bad")).rejects.toThrow("invalid_batch_id")
    await expect(discardMobileShareIn("bad")).rejects.toThrow("invalid_batch_id")
    await expect(ackMobileShareIn(VALID_UUID)).rejects.toThrow("boom")
    await expect(discardMobileShareIn(VALID_UUID)).rejects.toThrow("boom")
    await expect(discardAllMobileShareIn()).rejects.toThrow("boom")

    const partialInvoke = vi.fn(async () => ({
      offset: 0,
      data: encodeBase64(new Uint8Array([1, 2])),
      eof: true,
    }))
    installMobileTauri(partialInvoke)
    await expect(readMobileShareInFile(VALID_UUID, meta)).rejects.toThrow("unexpected_eof")
  })
})

describe("independent SW auto-reload share-in lock", () => {
  it("stays armed when releasePushActivationLock fires and releases cleanly on releaseShareInLock", () => {
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      armPushActivationLock(5_000)
      armShareInLock(5_000)
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      releasePushActivationLock()
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      releaseShareInLock()
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      unregisterProbe()
    }
  })
})

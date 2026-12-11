import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import {
  materializeMessageStream,
  type CanonicalMessage,
  type MessageStreamScope,
} from "@/lib/community/messages/message-stream"
import { createMessageStreamStore } from "@/stores/community/message-stream"
import type { Attachment, RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { MessageEmbedList } from "../message-embed-list"

function setImageMetrics(
  image: HTMLImageElement,
  decode: () => Promise<void> = () => Promise.resolve(),
  naturalWidth = 640,
  naturalHeight = 480,
) {
  Object.defineProperties(image, {
    decode: { configurable: true, value: decode },
    naturalWidth: { configurable: true, value: naturalWidth },
    naturalHeight: { configurable: true, value: naturalHeight },
  })
}

function makeFile(name: string): File {
  return new File(["img"], name, { type: "image/webp" })
}

function makeRemoteAttachment(index: number): Extract<Attachment, { kind: "image" }> {
  return {
    id: `att-${index}`,
    kind: "image",
    name: `photo-${index}.webp`,
    url: `/api/community/channels/ch-1/attachments/att-${index}`,
    thumbnailUrl: `/api/community/channels/ch-1/attachments/att-${index}?thumb=1`,
    contentType: "image/webp",
    width: 640,
    height: 480,
  }
}

function makeCanonicalMessage(
  id: string,
  nonce: string,
  count: number,
): CanonicalMessage {
  return {
    id,
    seq: 42,
    type: "chat",
    channelId: "ch-1",
    replyToId: null,
    authorId: "u1",
    authorName: "Alice",
    authorAvatar: "A",
    authorAvatarVersion: 0,
    content: "",
    createdAt: "2026-12-11T12:00:00.000Z",
    clientNonce: nonce,
    attachments: Array.from({ length: count }, (_, index) => ({
      id: `att-${index}`,
      name: `photo-${index}.webp`,
      url: `/api/community/channels/ch-1/attachments/att-${index}`,
      thumbnailUrl: `/api/community/channels/ch-1/attachments/att-${index}?thumb=1`,
      contentType: "image/webp",
      sizeBytes: 12_000,
      width: 640,
      height: 480,
    })),
  }
}

function assertEveryFrameHasVisibleImage(container: HTMLElement, expectedFrames: number) {
  expect(container.querySelector("[data-remote-image-placeholder]")).toBeNull()
  const frames = [...container.querySelectorAll<HTMLElement>("[data-remote-image-frame]")]
  expect(frames).toHaveLength(expectedFrames)
  for (const frame of frames) {
    const imgs = [...frame.querySelectorAll<HTMLImageElement>("img")]
    const visibleImg = imgs.find((img) => img.className.split(/\s+/).includes("opacity-100"))
    expect(visibleImg).toBeDefined()
  }
}

describe("sent-image 3-stage flicker elimination (submit -> uploadSettled -> postAck/wsMessage)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(["postAck", "wsMessage"] as const)(
    "keeps a single image mounted with zero skeleton or opacity-0 flash through %s and defers revokeObjectURL until decode",
    async (confirmKind) => {
      const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
      const canonical = new Map<string, CanonicalMessage>()
      const store = createMessageStreamStore(() => canonical)
      const scope: MessageStreamScope = { kind: "channel", id: "ch-1", serverId: "s-1" }
      const nonce = "nonce-single-1"
      const blobUrl = "blob:https://alook.test/single-1"

      const currentMessage = (): RenderMsg => {
        const overlay = store.get().entries.get("channel:ch-1")!.state
        const [msg] = materializeMessageStream([], overlay, canonical)
        return { ...msg!, grouped: false }
      }

      const renderCurrent = () => {
        const message = currentMessage()
        const visibleAttachments = (message.attachments ?? []).map((attachment, index) => ({ attachment, index }))
        return <MessageEmbedList message={message} visibleAttachments={visibleAttachments} />
      }

      // Stage 1: submit (optimistic local blob)
      store.actions.accept(scope, {
        nonce,
        tempId: "temp_single_1",
        message: {
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          authorAvatar: "A",
          content: "",
          createdAt: "2026-12-11T12:00:00.000Z",
        },
        localUploads: [{ file: makeFile("photo-0.webp"), previewObjectUrl: blobUrl, width: 640, height: 480 }],
      })

      const view = renderCommunity(renderCurrent())
      const frame = view.container.querySelector<HTMLElement>("[data-remote-image-frame]")!
      assertEveryFrameHasVisibleImage(view.container, 1)
      expect(view.getByTestId(tid.messageImage("temp_single_1", 0))).toHaveAttribute("src", blobUrl)
      expect(revoke).not.toHaveBeenCalled()

      // Stage 2: uploadSettled (blob -> server URL)
      store.actions.dispatch(scope, {
        type: "uploadSettled",
        nonce,
        attachments: [makeRemoteAttachment(0)],
      })
      view.rerender(renderCurrent())

      expect(view.container.querySelector<HTMLElement>("[data-remote-image-frame]")).toBe(frame)
      expect(frame.isConnected).toBe(true)
      assertEveryFrameHasVisibleImage(view.container, 1)
      expect(view.container.querySelector("[data-remote-image-retained]")).toHaveAttribute("src", blobUrl)
      const replacementImg = view.getByTestId(tid.messageImage("temp_single_1", 0)) as HTMLImageElement
      expect(replacementImg).toHaveAttribute("src", "/api/community/channels/ch-1/attachments/att-0?thumb=1")

      // Stage 3: postAck / wsMessage (tempId -> serverId) before replacement decode finishes
      let finishDecode!: () => void
      const decodeGate = new Promise<void>((resolve) => { finishDecode = resolve })
      setImageMetrics(replacementImg, () => decodeGate)
      fireEvent.load(replacementImg)

      const confirmed = makeCanonicalMessage("msg_server_1", nonce, 1)
      canonical.set(confirmed.id, confirmed)
      if (confirmKind === "postAck") {
        store.actions.dispatch(scope, { type: "postAck", nonce, message: confirmed })
      } else {
        store.actions.dispatch(scope, { type: "wsMessage", message: confirmed })
      }
      view.rerender(renderCurrent())

      expect(view.container.querySelector<HTMLElement>("[data-remote-image-frame]")).toBe(frame)
      expect(frame.isConnected).toBe(true)
      expect(view.getByTestId(tid.messageImage("msg_server_1", 0))).toBe(replacementImg)
      assertEveryFrameHasVisibleImage(view.container, 1)
      expect(view.container.querySelector("[data-remote-image-retained]")).toHaveAttribute("src", blobUrl)
      expect(revoke).not.toHaveBeenCalled()

      // Handoff completes when replacement finishes decoding
      await act(async () => { finishDecode(); await decodeGate })

      expect(view.container.querySelector<HTMLElement>("[data-remote-image-frame]")).toBe(frame)
      expect(view.container.querySelector("[data-remote-image-retained]")).toBeNull()
      assertEveryFrameHasVisibleImage(view.container, 1)
      expect(replacementImg).toHaveAttribute("data-remote-image-state", "ready")
      expect(replacementImg.className).toContain("opacity-100")
      expect(replacementImg.className).toContain("transition-none")
      expect(revoke).toHaveBeenCalledTimes(1)
      expect(revoke).toHaveBeenCalledWith(blobUrl)
      view.unmount()
    },
  )

  it.each(["postAck", "wsMessage"] as const)(
    "keeps a 3-image stack and every card mounted with zero skeleton or opacity-0 flash through %s",
    async (confirmKind) => {
      const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
      const canonical = new Map<string, CanonicalMessage>()
      const store = createMessageStreamStore(() => canonical)
      const scope: MessageStreamScope = { kind: "channel", id: "ch-1", serverId: "s-1" }
      const nonce = "nonce-stack-1"
      const blobUrls = [
        "blob:https://alook.test/stack-0",
        "blob:https://alook.test/stack-1",
        "blob:https://alook.test/stack-2",
      ]

      const currentMessage = (): RenderMsg => {
        const overlay = store.get().entries.get("channel:ch-1")!.state
        const [msg] = materializeMessageStream([], overlay, canonical)
        return { ...msg!, grouped: false }
      }

      const renderCurrent = () => {
        const message = currentMessage()
        const visibleAttachments = (message.attachments ?? []).map((attachment, index) => ({ attachment, index }))
        return <MessageEmbedList message={message} visibleAttachments={visibleAttachments} />
      }

      // Stage 1: submit 3 local images
      store.actions.accept(scope, {
        nonce,
        tempId: "temp_stack_1",
        message: {
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          authorAvatar: "A",
          content: "",
          createdAt: "2026-12-11T12:00:00.000Z",
        },
        localUploads: blobUrls.map((previewObjectUrl, index) => ({
          file: makeFile(`photo-${index}.webp`),
          previewObjectUrl,
          width: 640,
          height: 480,
        })),
      })

      const view = renderCommunity(renderCurrent())
      const stackRoot = view.getByTestId(tid.messageImageStack("temp_stack_1", 0))
      const initialFrames = [...view.container.querySelectorAll<HTMLElement>("[data-remote-image-frame]")]
      expect(initialFrames).toHaveLength(3)
      assertEveryFrameHasVisibleImage(view.container, 3)

      // Stage 2: uploadSettled
      store.actions.dispatch(scope, {
        type: "uploadSettled",
        nonce,
        attachments: [0, 1, 2].map(makeRemoteAttachment),
      })
      view.rerender(renderCurrent())

      expect(view.getByTestId(tid.messageImageStack("temp_stack_1", 0))).toBe(stackRoot)
      expect([...view.container.querySelectorAll<HTMLElement>("[data-remote-image-frame]")]).toEqual(initialFrames)
      assertEveryFrameHasVisibleImage(view.container, 3)

      const decodeResolvers: Array<() => void> = []
      const decodePromises: Array<Promise<void>> = []
      const replacementImgs = [0, 1, 2].map((index) => {
        const img = view.getByTestId(tid.messageImage("temp_stack_1", index)) as HTMLImageElement
        let resolve!: () => void
        const promise = new Promise<void>((res) => { resolve = res })
        decodeResolvers.push(resolve)
        decodePromises.push(promise)
        setImageMetrics(img, () => promise)
        fireEvent.load(img)
        return img
      })

      // Stage 3: postAck / wsMessage (tempId -> serverId)
      const confirmed = makeCanonicalMessage("msg_server_stack_1", nonce, 3)
      canonical.set(confirmed.id, confirmed)
      if (confirmKind === "postAck") {
        store.actions.dispatch(scope, { type: "postAck", nonce, message: confirmed })
      } else {
        store.actions.dispatch(scope, { type: "wsMessage", message: confirmed })
      }
      view.rerender(renderCurrent())

      expect(view.getByTestId(tid.messageImageStack("msg_server_stack_1", 0))).toBe(stackRoot)
      expect(stackRoot.isConnected).toBe(true)
      expect([...view.container.querySelectorAll<HTMLElement>("[data-remote-image-frame]")]).toEqual(initialFrames)
      for (const [index, img] of replacementImgs.entries()) {
        expect(view.getByTestId(tid.messageImage("msg_server_stack_1", index))).toBe(img)
      }
      assertEveryFrameHasVisibleImage(view.container, 3)
      expect(revoke).not.toHaveBeenCalled()

      // Finish decode card 0 first -> only blobUrls[0] revokes
      await act(async () => { decodeResolvers[0]!(); await decodePromises[0] })
      expect(revoke).toHaveBeenCalledTimes(1)
      expect(revoke).toHaveBeenCalledWith(blobUrls[0])
      assertEveryFrameHasVisibleImage(view.container, 3)

      // Finish decode cards 1 & 2 -> remaining blobs revoke
      await act(async () => {
        decodeResolvers[1]!()
        decodeResolvers[2]!()
        await Promise.all([decodePromises[1], decodePromises[2]])
      })
      expect(revoke).toHaveBeenCalledTimes(3)
      expect(revoke).toHaveBeenCalledWith(blobUrls[1])
      expect(revoke).toHaveBeenCalledWith(blobUrls[2])
      expect(view.container.querySelector("[data-remote-image-retained]")).toBeNull()
      assertEveryFrameHasVisibleImage(view.container, 3)
      for (const img of replacementImgs) {
        expect(img).toHaveAttribute("data-remote-image-state", "ready")
        expect(img.className).toContain("opacity-100")
      }
      view.unmount()
    },
  )
})

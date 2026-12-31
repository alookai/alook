import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createStore } from "@tanstack/store"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_MESSAGE_CONTENT_LENGTH } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  uploadMutateAsync: vi.fn(),
  sendMessageMutateAsync: vi.fn(),
  sendDmMutateAsync: vi.fn(),
  prepareImage: vi.fn(),
  prepareVideo: vi.fn(),
  pickerData: null as unknown,
  registry: null as null | {
    authenticationBindings: ReturnType<typeof createStore<boolean>>
    isOnlineAccount: () => boolean
  },
  businessPhase: "current" as "current" | "updating",
  listenMock: vi.fn(),
  peekMock: vi.fn(),
  readFileMock: vi.fn(),
  ackMock: vi.fn(),
  discardMock: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))

vi.mock("@/hooks/community/mutations/uploads", () => ({
  useUploadFile: () => ({ mutateAsync: mocks.uploadMutateAsync }),
}))

vi.mock("@/hooks/community/mutations/messages", () => ({
  useSendMessage: () => ({ mutateAsync: mocks.sendMessageMutateAsync }),
  useSendDmMessage: () => ({ mutateAsync: mocks.sendDmMutateAsync }),
}))

vi.mock("@/lib/image-thumbnail", () => ({
  prepareCommunityImage: (...args: unknown[]) => mocks.prepareImage(...args),
}))

vi.mock("@/lib/community/media/video-upload-prep", () => ({
  isVideoUploadFile: (file: Pick<File, "name" | "type">) => file.type.startsWith("video/"),
  prepareCommunityVideo: (...args: unknown[]) => mocks.prepareVideo(...args),
}))

vi.mock("@/hooks/community/use-forward-picker", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/community/use-forward-picker")>(
    "@/hooks/community/use-forward-picker",
  )
  return {
    ...actual,
    useForwardPicker: ({ query, activeScope }: { open: boolean; query: string; activeScope: string }) => {
      const data = mocks.pickerData as {
        dmTargets: import("@/hooks/community/use-forward-picker").ForwardTarget[]
        channelTargets: import("@/hooks/community/use-forward-picker").ForwardTarget[]
        servers: import("@/hooks/community/use-forward-picker").ForwardServerOption[]
        loading?: boolean
      }
      const q = query.trim().toLowerCase()
      const all = [...data.dmTargets, ...data.channelTargets]
      const searchResults = q ? all.filter((t) => t.label.toLowerCase().includes(q)) : []
      const isServer = activeScope !== "dms"
      return {
        loading: Boolean(data.loading),
        quickPickTargets: [data.dmTargets[0]!, data.channelTargets[0]!].filter(Boolean),
        dmTargets: data.dmTargets,
        servers: data.servers,
        activeServer: isServer ? data.servers.find((s) => s.id === activeScope) : undefined,
        activeChannels: isServer ? data.channelTargets : [],
        activeChannelGroups: isServer ? actual.buildForwardChannelGroups(data.channelTargets) : [],
        searchResults,
        isSearching: q.length > 0,
      }
    },
  }
})

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => mocks.registry,
}))

vi.mock("@/lib/business-schema-lifecycle", async () => {
  const actual = await vi.importActual<typeof import("@/lib/business-schema-lifecycle")>(
    "@/lib/business-schema-lifecycle",
  )
  return {
    ...actual,
    businessSchemaLifecycle: {
      get: () => ({ phase: mocks.businessPhase }),
    },
  }
})

vi.mock("@/lib/community/share-in/mobile-share-in", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/share-in/mobile-share-in")>(
    "@/lib/community/share-in/mobile-share-in",
  )
  return {
    ...actual,
    listenMobileShareIn: (...args: unknown[]) => mocks.listenMock(...args),
    peekMobileShareIn: (...args: unknown[]) => mocks.peekMock(...args),
    readMobileShareInFile: (...args: unknown[]) => mocks.readFileMock(...args),
    ackMobileShareIn: (...args: unknown[]) => mocks.ackMock(...args),
    discardMobileShareIn: (...args: unknown[]) => mocks.discardMock(...args),
  }
})

import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import {
  composeShareInMessageContent,
  formatShareInFileSize,
} from "@/hooks/community/use-mobile-share-in"
import { useMobileShareInGate } from "@/hooks/community/use-mobile-share-in-gate"
import { ShareInTargetPickerDialog } from "@/components/community/shell/share-in-target-picker-dialog"
import type { ShareInBatch } from "@/lib/community/share-in/mobile-share-in"
import { tid } from "@/lib/community/testids"
import {
  armShareInLock,
  isDocumentCleanForAutoUpdate,
  registerAutoReloadCleanlinessProbe,
  releaseShareInLock,
} from "@/lib/service-worker/auto-reload-guard"
import {
  resetTransferCapabilitiesForTest,
  setTransferCapabilitiesOverrideForTest,
} from "@/lib/transfer/capabilities"

const BATCH_ID = "123e4567-e89b-42d3-a456-426614174000"
const AUTHOR = { id: "viewer-1", name: "Alex", avatar: "A" }

const SAMPLE_SERVERS: ForwardServerOption[] = [
  { id: "srv-1", name: "Acme HQ", initial: "A", icon: null, writableCount: 2 },
]

const SAMPLE_DMS: ForwardTarget[] = [
  {
    id: "dm-1",
    kind: "dm",
    label: "Claire",
    subtitle: "@claire#1042",
    href: "/c/me/dm-1",
    canWrite: true,
    userId: "user-claire",
    avatar: "C",
    activityAt: "2026-12-28T14:00:00.000Z",
  },
  {
    id: "grp-1",
    kind: "group_dm",
    label: "Launch Crew",
    subtitle: "3 members",
    href: "/c/me/grp-1",
    canWrite: true,
    memberCount: 3,
    memberPreviews: [
      { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0 },
      { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0 },
    ],
    activityAt: "2026-12-28T13:40:00.000Z",
  },
]

const SAMPLE_CHANNELS: ForwardTarget[] = [
  {
    id: "ch-1",
    kind: "channel",
    label: "general",
    subtitle: "Acme HQ",
    href: "/c/channels/srv-1/ch-1",
    serverId: "srv-1",
    serverName: "Acme HQ",
    serverInitial: "A",
    categoryId: "cat-1",
    categoryName: "Public",
    categoryPosition: 0,
    position: 0,
    canWrite: true,
    activityAt: "2026-12-28T13:50:00.000Z",
  },
  {
    id: "ch-ro",
    kind: "channel",
    label: "announcements",
    subtitle: "Acme HQ",
    href: "/c/channels/srv-1/ch-ro",
    serverId: "srv-1",
    serverName: "Acme HQ",
    serverInitial: "A",
    categoryId: "cat-1",
    categoryName: "Public",
    categoryPosition: 0,
    position: 1,
    canWrite: false,
    readOnlyReason: "Read-only",
    activityAt: "2026-12-28T13:20:00.000Z",
  },
  {
    id: "th-1",
    kind: "thread",
    label: "Release thread",
    subtitle: "Acme HQ · /general",
    href: "/c/channels/srv-1/th-1",
    serverId: "srv-1",
    serverName: "Acme HQ",
    parentChannelId: "ch-1",
    parentChannelName: "general",
    parentChannelType: "forum",
    canWrite: true,
    activityAt: "2026-12-28T13:30:00.000Z",
  },
]

const createdObjectUrls: string[] = []
const revokedObjectUrls: string[] = []
let objectUrlCounter = 0

beforeEach(() => {
  vi.clearAllMocks()
  resetTransferCapabilitiesForTest()
  releaseShareInLock()
  createdObjectUrls.length = 0
  revokedObjectUrls.length = 0
  objectUrlCounter = 0
  mocks.businessPhase = "current"
  mocks.pickerData = {
    dmTargets: SAMPLE_DMS,
    channelTargets: SAMPLE_CHANNELS,
    servers: SAMPLE_SERVERS,
    loading: false,
  }
  mocks.registry = {
    authenticationBindings: createStore(true),
    isOnlineAccount: () => true,
  }
  mocks.listenMock.mockResolvedValue(() => undefined)
  mocks.peekMock.mockResolvedValue(null)
  mocks.ackMock.mockResolvedValue(undefined)
  mocks.discardMock.mockResolvedValue(undefined)
  mocks.prepareImage.mockResolvedValue({ blob: new Blob(["thumb"], { type: "image/jpeg" }), width: 400, height: 300 })
  mocks.prepareVideo.mockResolvedValue({
    file: new File(["vid"], "clip.mp4", { type: "video/mp4" }),
    blob: new Blob(["poster"], { type: "image/jpeg" }),
    width: 640,
    height: 360,
  })
  mocks.uploadMutateAsync.mockImplementation(
    async ({ target, file }: { target: Record<string, string>; file: File }) => ({
      id: `att-${Object.values(target)[0]}-${file.name}`,
      filename: file.name,
      contentType: file.type,
      size: file.size,
    }),
  )
  mocks.sendMessageMutateAsync.mockResolvedValue({ message: { id: "m1" } })
  mocks.sendDmMutateAsync.mockResolvedValue({ message: { id: "m2" } })

  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    objectUrlCounter += 1
    const url = `blob:share-in-${objectUrlCounter}`
    createdObjectUrls.push(url)
    return url
  })
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
    revokedObjectUrls.push(String(url))
  })
})

afterEach(() => {
  cleanup()
  resetTransferCapabilitiesForTest()
  releaseShareInLock()
  delete (window as { __TAURI__?: unknown }).__TAURI__
  delete (window as { __ALOOK_NATIVE_RUNTIME__?: unknown }).__ALOOK_NATIVE_RUNTIME__
  vi.restoreAllMocks()
})

function installMobileEnv(shareIn = true) {
  ;(window as { __ALOOK_NATIVE_RUNTIME__?: unknown }).__ALOOK_NATIVE_RUNTIME__ = { formFactor: "mobile" }
  ;(window as { __TAURI__?: unknown }).__TAURI__ = {
    core: {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === "mobile_transfer_capabilities") {
          return {
            saveToPhotos: true,
            saveVideoToPhotos: true,
            saveToFiles: true,
            shareOut: true,
            shareIn,
            copyImage: true,
          }
        }
        throw new Error(`Command ${cmd} not found`)
      }),
    },
  }
  setTransferCapabilitiesOverrideForTest({
    copyText: true,
    copyImage: true,
    saveImageToPhotos: true,
    saveVideoToPhotos: true,
    saveToFiles: true,
    shareText: true,
    shareFile: true,
    shareIn,
    maxFileBytes: 100 * 1024 * 1024,
    maxCopyImageBytes: 10 * 1024 * 1024,
    nativeMobileTransfer: true,
  })
}

describe("share-in message formatting helpers", () => {
  it("combines optional message and shared content cleanly and formats file sizes", () => {
    expect(composeShareInMessageContent({ url: "https://alook.ai" }, "Look")).toBe("Look\nhttps://alook.ai")
    expect(composeShareInMessageContent({ text: "Shared" }, "   ")).toBe("Shared")
    expect(composeShareInMessageContent({}, "Only note")).toBe("Only note")
    expect(formatShareInFileSize(512)).toBe("512 B")
    expect(formatShareInFileSize(2_048)).toBe("2.0 KB")
    expect(formatShareInFileSize(48 * 1024)).toBe("48 KB")
    expect(formatShareInFileSize(2_500_000)).toBe("2.4 MB")
  })
})

describe("useMobileShareInGate", () => {
  function GateHarness({ accountId }: { accountId: string }) {
    const gate = useMobileShareInGate(accountId)
    const activeId = gate.pendingBatch?.batchId ?? BATCH_ID
    return (
      <div>
        <span data-testid="batch-id">{gate.pendingBatch?.batchId ?? "none"}</span>
        <button type="button" onClick={() => void gate.completeBatch(activeId)}>complete</button>
        <button type="button" onClick={() => void gate.discardBatch(activeId)}>discard</button>
      </div>
    )
  }

  it("releases share-in lock immediately on web/desktop or legacy mobile without shareIn", async () => {
    const unregister = registerAutoReloadCleanlinessProbe(() => true)
    try {
      armShareInLock(10_000)
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      render(<GateHarness accountId="acct-1" />)
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))
      expect(mocks.listenMock).not.toHaveBeenCalled()

      cleanup()
      installMobileEnv(false)
      armShareInLock(10_000)
      render(<GateHarness accountId="acct-1" />)
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))
      expect(mocks.listenMock).not.toHaveBeenCalled()
    } finally {
      unregister()
    }
  })

  it("peeks cold-launch share, always acks, and drains queued batches after ack and discard", async () => {
    const unregister = registerAutoReloadCleanlinessProbe(() => true)
    let triggerSignal: (() => void) | undefined
    mocks.listenMock.mockImplementation(async (cb: () => void) => {
      triggerSignal = cb
      return () => undefined
    })
    const batch1: ShareInBatch = { batchId: BATCH_ID, receivedAtMs: 1_766_900_000_000, text: "First", files: [] }
    const batch2Id = "223e4567-e89b-42d3-a456-426614174000"
    const batch2: ShareInBatch = { batchId: batch2Id, receivedAtMs: 1_766_900_001_000, text: "Second", files: [] }
    const batch3Id = "323e4567-e89b-42d3-a456-426614174000"
    const batch3: ShareInBatch = { batchId: batch3Id, receivedAtMs: 1_766_900_002_000, text: "Third", files: [] }
    mocks.peekMock.mockResolvedValueOnce(batch1)
    installMobileEnv(true)

    try {
      render(<GateHarness accountId="acct-1" />)
      await waitFor(() => expect(screen.getByTestId("batch-id").textContent).toBe(BATCH_ID))
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      // Even if schema phase is updating, completeBatch still acks and auto-drains the 2nd queued batch
      mocks.businessPhase = "updating"
      mocks.peekMock.mockResolvedValueOnce(batch2)
      fireEvent.click(screen.getByText("complete"))
      await waitFor(() => expect(mocks.ackMock).toHaveBeenCalledWith(BATCH_ID))
      await waitFor(() => expect(screen.getByTestId("batch-id").textContent).toBe(batch2Id))

      // Discarding the 2nd batch automatically drains the 3rd queued batch
      mocks.businessPhase = "current"
      mocks.peekMock.mockResolvedValueOnce(batch3)
      fireEvent.click(screen.getByText("discard"))
      await waitFor(() => expect(mocks.discardMock).toHaveBeenCalledWith(batch2Id))
      await waitFor(() => expect(screen.getByTestId("batch-id").textContent).toBe(batch3Id))

      // Completing the 3rd batch when queue is empty clears pendingBatch
      mocks.peekMock.mockResolvedValueOnce(null)
      fireEvent.click(screen.getByText("complete"))
      await waitFor(() => expect(mocks.ackMock).toHaveBeenCalledWith(batch3Id))
      await waitFor(() => expect(screen.getByTestId("batch-id").textContent).toBe("none"))

      // Visibility change re-peeks cleanly for a fresh queued batch
      const batch4Id = "423e4567-e89b-42d3-a456-426614174000"
      const batch4: ShareInBatch = { batchId: batch4Id, receivedAtMs: 1_766_900_003_000, text: "Fourth", files: [] }
      mocks.peekMock.mockResolvedValueOnce(batch4)
      await act(async () => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await waitFor(() => expect(screen.getByTestId("batch-id").textContent).toBe(batch4Id))

      // Re-entrant peek queues rerun and null peek clears active batch
      let resolveFirstPeek!: (value: ShareInBatch | null) => void
      mocks.peekMock
        .mockImplementationOnce(() => new Promise<ShareInBatch | null>((resolve) => {
          resolveFirstPeek = resolve
        }))
        .mockResolvedValueOnce(null)
      await act(async () => {
        triggerSignal?.()
        triggerSignal?.()
      })
      await act(async () => {
        resolveFirstPeek(batch4)
      })
      await waitFor(() => expect(screen.getByTestId("batch-id").textContent).toBe("none"))
    } finally {
      unregister()
    }
  })

  it("never re-opens a batch when concurrent re-peek resolves during in-flight ack or discard", async () => {
    let triggerSignal: (() => void) | undefined
    mocks.listenMock.mockImplementation(async (cb: () => void) => {
      triggerSignal = cb
      return () => undefined
    })
    const batch1: ShareInBatch = { batchId: BATCH_ID, receivedAtMs: 1_766_900_000_000, text: "First", files: [] }
    const batch2Id = "223e4567-e89b-42d3-a456-426614174000"
    const batch2: ShareInBatch = { batchId: batch2Id, receivedAtMs: 1_766_900_001_000, text: "Second", files: [] }

    let resolveAck!: () => void
    mocks.ackMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveAck = resolve
    }))
    let resolveDiscard!: () => void
    mocks.discardMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveDiscard = resolve
    }))

    mocks.peekMock.mockResolvedValueOnce(batch1)
    installMobileEnv(true)

    render(<GateHarness accountId="acct-1" />)
    await waitFor(() => expect(screen.getByTestId("batch-id").textContent).toBe(BATCH_ID))

    // Start completing batch1; before ack resolves, both visibilitychange and signal re-peek batch1.
    mocks.peekMock.mockResolvedValue(batch1)
    fireEvent.click(screen.getByText("complete"))
    expect(screen.getByTestId("batch-id").textContent).toBe("none")

    await act(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      document.dispatchEvent(new Event("visibilitychange"))
      triggerSignal?.()
    })
    expect(screen.getByTestId("batch-id").textContent).toBe("none")

    // Once ack finishes and the next distinct batch is peeked, batch2 opens cleanly.
    mocks.peekMock.mockResolvedValueOnce(batch2)
    await act(async () => {
      resolveAck()
    })
    await waitFor(() => expect(screen.getByTestId("batch-id").textContent).toBe(batch2Id))

    // Same guard during in-flight discard: stale re-peek of batch2 stays suppressed.
    mocks.peekMock.mockResolvedValue(batch2)
    fireEvent.click(screen.getByText("discard"))
    expect(screen.getByTestId("batch-id").textContent).toBe("none")

    await act(async () => {
      triggerSignal?.()
    })
    expect(screen.getByTestId("batch-id").textContent).toBe("none")

    mocks.peekMock.mockResolvedValueOnce(null)
    await act(async () => {
      resolveDiscard()
    })
    await waitFor(() => expect(mocks.discardMock).toHaveBeenCalledWith(batch2Id))
    expect(screen.getByTestId("batch-id").textContent).toBe("none")
  })

  it("handles late listen resolution after unmount and listen rejection cleanly", async () => {
    installMobileEnv(true)
    const stopSpy = vi.fn()
    let resolveListen!: (stop: () => void) => void
    mocks.listenMock.mockImplementationOnce(() => new Promise<() => void>((resolve) => {
      resolveListen = resolve
    }))

    const first = render(<GateHarness accountId="acct-1" />)
    first.unmount()
    await act(async () => {
      resolveListen(stopSpy)
    })
    expect(stopSpy).toHaveBeenCalledOnce()

    mocks.listenMock.mockRejectedValueOnce(new Error("listen failed"))
    const unregister = registerAutoReloadCleanlinessProbe(() => true)
    try {
      armShareInLock(10_000)
      render(<GateHarness accountId="acct-2" />)
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))
    } finally {
      unregister()
    }
  })
})

const makeBatch = (overrides: Partial<ShareInBatch> = {}): ShareInBatch => ({
  batchId: BATCH_ID,
  receivedAtMs: 1_766_900_000_000,
  files: [],
  ...overrides,
})

function renderShareDialog(
  batch: ShareInBatch,
  opts: Partial<React.ComponentProps<typeof ShareInTargetPickerDialog>> = {},
) {
  const onComplete = opts.onComplete ?? vi.fn().mockResolvedValue(undefined)
  const onDiscard = opts.onDiscard ?? vi.fn().mockResolvedValue(undefined)
  const element = (
    <ShareInTargetPickerDialog
      open
      batch={batch}
      author={AUTHOR}
      onComplete={onComplete}
      onDiscard={onDiscard}
      {...opts}
    />
  )
  return { view: render(element), onComplete, onDiscard }
}

describe("ShareInTargetPickerDialog single-select shell & send flow", () => {
  it("loads image/video/file/link previews, enforces strict single-select across DM/channel/thread tabs, revokes blob URLs, and acks", async () => {
    const batch = makeBatch({
      url: "https://alook.ai/changelog",
      files: [
        { fileId: "img-1", name: "photo.jpg", mime: "image/jpeg", bytes: 4_096 },
        { fileId: "vid-1", name: "clip.mp4", mime: "video/mp4", bytes: 8_192 },
        { fileId: "doc-1", name: "notes.pdf", mime: "application/pdf", bytes: 2_048 },
        { fileId: "sheet-1", name: "metrics.csv", mime: "text/csv", bytes: 1_024 },
        { fileId: "raw-1", name: "README", mime: "application/octet-stream", bytes: 512 },
      ],
    })
    mocks.readFileMock.mockImplementation(async (_batchId: string, meta: { name: string; mime: string }) => (
      new File(["bytes"], meta.name, { type: meta.mime })
    ))
    const { onComplete } = renderShareDialog(batch)

    const dialog = screen.getByTestId(tid.shareInDialog)
    expect(screen.getByText("Share to")).toBeTruthy()
    expect(dialog.querySelector('[data-slot="separator"]')).toBeNull()
    expect(dialog.querySelector('[data-slot="picker-row-checkbox"]')).toBeNull()
    expect(screen.getByText("Select a DM or channel")).toBeTruthy()

    // Direct Messages rows stay clean single-line with no noisy 2nd subtitle or member count pill
    expect(screen.getByTestId(tid.shareInTarget("dm-1")).textContent).toBe("Claire")
    expect(screen.getByTestId(tid.shareInTarget("grp-1")).textContent).toBe("Launch Crew")
    expect(screen.queryByText("@claire#1042")).toBeNull()
    expect(screen.queryByText("3 members")).toBeNull()

    await waitFor(() => {
      expect(screen.getByAltText("photo.jpg").getAttribute("src")).toBe("blob:share-in-1")
      expect(screen.getByAltText("clip.mp4").getAttribute("src")).toBe("blob:share-in-2")
    })
    expect(screen.getByText("notes.pdf")).toBeTruthy()
    expect(screen.getByText("PDF · 2.0 KB")).toBeTruthy()
    expect(screen.getByText("metrics.csv")).toBeTruthy()
    expect(screen.getByText("SHEET · 1.0 KB")).toBeTruthy()
    expect(screen.getByText("README")).toBeTruthy()
    expect(screen.getByText("512 B")).toBeTruthy()
    expect(screen.getByText("alook.ai")).toBeTruthy()
    expect(screen.getByText("/changelog")).toBeTruthy()

    const sendBtn = screen.getByTestId(tid.shareInSend) as HTMLButtonElement
    expect(sendBtn.disabled).toBe(true)

    // Strict single-select: picking a 2nd target replaces the 1st; re-clicking deselects
    const dmRow = screen.getByTestId(tid.shareInTarget("dm-1"))
    expect(dmRow.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(dmRow)
    expect(dmRow.getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("share-in-quick-pick-dm-1").getAttribute("aria-pressed")).toBe("true")
    expect(sendBtn.disabled).toBe(false)

    fireEvent.click(screen.getByTestId("share-in-rail-server-srv-1"))
    expect(dialog.querySelector(".border-b")).toBeNull()
    expect((screen.getByTestId(tid.shareInTarget("ch-ro")) as HTMLButtonElement).disabled).toBe(true)

    const chRow = screen.getByTestId(tid.shareInTarget("ch-1"))
    expect(chRow.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(chRow)
    expect(chRow.getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("share-in-quick-pick-dm-1").getAttribute("aria-pressed")).toBe("false")
    expect(screen.getByTestId("share-in-quick-pick-ch-1").getAttribute("aria-pressed")).toBe("true")
    expect(screen.queryByText("2 selected")).toBeNull()

    // Clicking the already-selected channel toggles it off
    fireEvent.click(chRow)
    expect(chRow.getAttribute("aria-pressed")).toBe("false")
    expect(sendBtn.disabled).toBe(true)
    expect(screen.getByText("Select a DM or channel")).toBeTruthy()

    // Select forum thread and send
    const threadRow = screen.getByTestId(tid.shareInTarget("th-1"))
    expect(threadRow.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(threadRow)
    expect(threadRow.getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByText("· Acme HQ · /general", { exact: false })).toBeTruthy()

    fireEvent.change(screen.getByTestId(tid.shareInMessageInput), { target: { value: "Check this" } })
    fireEvent.click(sendBtn)
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(BATCH_ID))

    expect(mocks.uploadMutateAsync).toHaveBeenCalledTimes(5)
    expect(mocks.sendMessageMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "srv-1",
        channelId: "th-1",
        forumParentChannelId: "ch-1",
        content: "Check this\nhttps://alook.ai/changelog",
        author: AUTHOR,
      }),
    )
    expect(mocks.sendDmMutateAsync).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Sent")
    expect(revokedObjectUrls).toEqual(createdObjectUrls)
  })

  it("sends cleanly to a DM target and preserves nonce across retry on failure", async () => {
    mocks.sendDmMutateAsync.mockRejectedValueOnce(new Error("network"))
    const { onComplete } = renderShareDialog(makeBatch({ text: "Status update" }))

    fireEvent.click(screen.getByTestId("share-in-quick-pick-dm-1"))
    fireEvent.click(screen.getByTestId(tid.shareInSend))

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith("Failed to send")
    })
    expect(onComplete).not.toHaveBeenCalled()
    expect(screen.getByTestId("share-in-quick-pick-dm-1").getAttribute("aria-pressed")).toBe("true")

    const failedNonce = mocks.sendDmMutateAsync.mock.calls[0]?.[0]?.nonce
    fireEvent.click(screen.getByTestId(tid.shareInSend))
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(BATCH_ID))
    expect(mocks.sendDmMutateAsync.mock.calls[1]?.[0]?.nonce).toBe(failedNonce)
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Sent")
  })

  it("routes file uploads to dmId vs channelId and allocates a fresh nonce when switching targets after failure", async () => {
    mocks.readFileMock.mockResolvedValue(new File(["pdf-bytes"], "brief.pdf", { type: "application/pdf" }))
    mocks.sendDmMutateAsync.mockRejectedValueOnce(new Error("dm-down"))
    const { onComplete } = renderShareDialog(makeBatch({
      files: [{ fileId: "doc-1", name: "brief.pdf", mime: "application/pdf", bytes: 2_048 }],
    }))

    await waitFor(() => expect(screen.getByText("brief.pdf")).toBeTruthy())

    // 1. Send to DM target -> uploads with { dmId: "dm-1" }, fails send
    fireEvent.click(screen.getByTestId(tid.shareInTarget("dm-1")))
    fireEvent.click(screen.getByTestId(tid.shareInSend))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Failed to send"))
    expect(mocks.uploadMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ target: { dmId: "dm-1" } }),
    )
    const dmFailedNonce = mocks.sendDmMutateAsync.mock.calls[0]?.[0]?.nonce
    expect(dmFailedNonce).toBeTruthy()

    // 2. Switch to channel target -> uploads with { channelId: "ch-1" } and uses a fresh nonce
    fireEvent.click(screen.getByTestId("share-in-quick-pick-ch-1"))
    fireEvent.click(screen.getByTestId(tid.shareInSend))
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(BATCH_ID))
    expect(mocks.uploadMutateAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: { channelId: "ch-1" } }),
    )
    const channelNonce = mocks.sendMessageMutateAsync.mock.calls[0]?.[0]?.nonce
    expect(channelNonce).toBeTruthy()
    expect(channelNonce).not.toBe(dmFailedNonce)
  })

  it("renders failed file chip, disables Send when file preparation fails, and discards cleanly on Cancel", async () => {
    mocks.readFileMock.mockRejectedValueOnce(new Error("unreadable"))
    const { onDiscard } = renderShareDialog(makeBatch({
      text: "With broken photo",
      files: [{ fileId: "img-1", name: "broken.png", mime: "image/png", bytes: 512 }],
    }))

    await waitFor(() => expect(screen.getByText("Couldn’t prepare shared files")).toBeTruthy())
    expect(screen.getByText("broken.png")).toBeTruthy()
    expect(screen.getByText("Couldn't load")).toBeTruthy()
    fireEvent.click(screen.getByTestId(tid.shareInTarget("dm-1")))
    expect((screen.getByTestId(tid.shareInSend) as HTMLButtonElement).disabled).toBe(true)
    expect(mocks.sendDmMutateAsync).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(onDiscard).toHaveBeenCalledWith(BATCH_ID))
  })

  it("rejects >4,000-char combined messages and supports search + single-select preview mode + URL fallback", async () => {
    const { view, onComplete, onDiscard } = renderShareDialog(makeBatch({
      text: "x".repeat(MAX_MESSAGE_CONTENT_LENGTH - 5),
    }))

    const search = screen.getByTestId(tid.shareInSearchInput)
    fireEvent.change(search, { target: { value: "general" } })
    expect(screen.getByTestId(tid.shareInTarget("ch-1"))).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
    expect(screen.getByTestId(tid.shareInTarget("dm-1"))).toBeTruthy()

    fireEvent.click(screen.getByTestId(tid.shareInTarget("dm-1")))
    fireEvent.change(screen.getByTestId(tid.shareInMessageInput), { target: { value: "0123456789" } })
    fireEvent.keyDown(screen.getByTestId(tid.shareInMessageInput), { key: "Enter" })

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(
        `Message exceeds ${MAX_MESSAGE_CONTENT_LENGTH} character limit`,
      )
    })
    expect(onComplete).not.toHaveBeenCalled()
    view.unmount()

    const previewSend = vi.fn()
    const { view: previewView } = renderShareDialog(makeBatch({ url: "https://alook.ai/" }), {
      onComplete,
      onDiscard,
      preview: {
        quickPickTargets: [SAMPLE_DMS[0]!, SAMPLE_CHANNELS[0]!],
        dmTargets: SAMPLE_DMS,
        servers: SAMPLE_SERVERS,
        channelsByServer: { "srv-1": SAMPLE_CHANNELS },
        initialSelectedId: "dm-1",
        onSend: previewSend,
      },
    })
    expect(screen.getByText("alook.ai")).toBeTruthy()
    expect(screen.getByText("https://alook.ai/")).toBeTruthy()

    // Clicking ch-1 replaces dm-1 (strict single-select)
    fireEvent.click(screen.getByTestId("share-in-quick-pick-ch-1"))
    expect(screen.getByTestId("share-in-quick-pick-dm-1").getAttribute("aria-pressed")).toBe("false")
    expect(screen.getByTestId("share-in-quick-pick-ch-1").getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId(tid.shareInSend))
    expect(previewSend).toHaveBeenCalledWith(SAMPLE_CHANNELS[0], "")

    // Preview search, server tab switch, and Cancel discard
    fireEvent.change(screen.getByTestId(tid.shareInSearchInput), { target: { value: "acme" } })
    expect(screen.getByTestId(tid.shareInTarget("ch-1"))).toBeTruthy()
    fireEvent.change(screen.getByTestId(tid.shareInSearchInput), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("share-in-rail-server-srv-1"))
    expect(screen.getByTestId(tid.shareInTarget("ch-1"))).toBeTruthy()
    fireEvent.click(screen.getByTestId("share-in-rail-dms"))
    expect(screen.getByTestId(tid.shareInTarget("dm-1"))).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(onDiscard).toHaveBeenCalledWith(BATCH_ID))
    previewView.unmount()

    // Malformed URL fallback in ShareInPreviewStrip
    renderShareDialog(makeBatch({ url: "not a url" }), {
      onComplete,
      onDiscard,
      preview: {
        quickPickTargets: [SAMPLE_DMS[0]!],
        dmTargets: SAMPLE_DMS,
        servers: SAMPLE_SERVERS,
        channelsByServer: { "srv-1": SAMPLE_CHANNELS },
      },
    })
    expect(screen.getByText("Link")).toBeTruthy()
    expect(screen.getByText("not a url")).toBeTruthy()
  })

  it("renders empty states, loading state, private category/forum nodes, Escape cancel, and total failure toast", async () => {
    mocks.pickerData = { dmTargets: [], channelTargets: [], servers: SAMPLE_SERVERS, loading: true }
    const batch = makeBatch({ text: "Hello" })
    const { view, onComplete, onDiscard } = renderShareDialog(batch)
    expect(screen.getByText("No direct messages")).toBeTruthy()
    fireEvent.change(screen.getByTestId(tid.shareInSearchInput), { target: { value: "zzz" } })
    expect(screen.getByText("No matching chats")).toBeTruthy()
    fireEvent.change(screen.getByTestId(tid.shareInSearchInput), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("share-in-rail-server-srv-1"))
    expect(screen.getByText("Loading channels…")).toBeTruthy()

    mocks.pickerData = { dmTargets: [], channelTargets: [], servers: SAMPLE_SERVERS, loading: false }
    view.rerender(
      <ShareInTargetPickerDialog
        open
        batch={{ ...batch, text: "Hello 2" }}
        author={AUTHOR}
        onComplete={onComplete}
        onDiscard={onDiscard}
      />,
    )
    expect(screen.getByText("No channels")).toBeTruthy()

    mocks.pickerData = {
      dmTargets: SAMPLE_DMS,
      channelTargets: [
        {
          id: "ch-priv",
          kind: "channel",
          label: "secret",
          subtitle: "Acme HQ",
          href: "/c/channels/srv-1/ch-priv",
          serverId: "srv-1",
          serverName: "Acme HQ",
          categoryId: "cat-priv",
          categoryName: "Private",
          categoryPosition: 0,
          position: 0,
          isPrivate: true,
          canWrite: true,
          activityAt: "2026-12-28T13:50:00.000Z",
        },
        {
          id: "th-forum",
          kind: "thread",
          label: "Forum post",
          subtitle: "Acme HQ · /ideas",
          href: "/c/channels/srv-1/th-forum",
          serverId: "srv-1",
          serverName: "Acme HQ",
          categoryId: "cat-priv",
          categoryName: "Private",
          categoryPosition: 0,
          position: 1,
          isPrivate: true,
          parentChannelId: "forum-1",
          parentChannelName: "ideas",
          parentChannelType: "forum",
          canWrite: true,
          activityAt: "2026-12-28T13:45:00.000Z",
        },
      ],
      servers: SAMPLE_SERVERS,
      loading: false,
    }
    view.rerender(
      <ShareInTargetPickerDialog
        open
        batch={{ ...batch, text: "Hello 3" }}
        author={AUTHOR}
        onComplete={onComplete}
        onDiscard={onDiscard}
      />,
    )
    expect(screen.getByText("Private")).toBeTruthy()
    expect(screen.getByText("ideas")).toBeTruthy()

    mocks.sendMessageMutateAsync.mockRejectedValueOnce(new Error("down"))
    fireEvent.click(screen.getByTestId(tid.shareInTarget("ch-priv")))
    fireEvent.click(screen.getByTestId(tid.shareInSend))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Failed to send"))

    fireEvent.keyDown(screen.getByTestId(tid.shareInDialog), { key: "Escape" })
    await waitFor(() => expect(onDiscard).toHaveBeenCalledWith(BATCH_ID))
    view.unmount()

    const { view: tooManyView } = renderShareDialog(makeBatch({
      batchId: "223e4567-e89b-42d3-a456-426614174000",
      files: Array.from({ length: 11 }, (_, i) => ({
        fileId: `f-${i}`,
        name: `img-${i}.png`,
        mime: "image/png",
        bytes: 128,
      })),
    }), { onComplete, onDiscard })
    expect(screen.getByText("You can share up to 10 files")).toBeTruthy()
    tooManyView.unmount()

    renderShareDialog(makeBatch({
      batchId: "323e4567-e89b-42d3-a456-426614174000",
      files: [{ fileId: "big-1", name: "huge.bin", mime: "application/octet-stream", bytes: 26 * 1024 * 1024 }],
    }), { onComplete, onDiscard })
    await waitFor(() => expect(screen.getByText("Couldn’t prepare shared files")).toBeTruthy())
  })
})

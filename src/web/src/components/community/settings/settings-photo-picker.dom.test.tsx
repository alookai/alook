import type { ReactElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { serverDirectoryFixture, serverRailResponseFixture } from "@/test/community-resource-fixtures"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { normalizeCommunityHref, type CommunityCommittedFrame } from "@/lib/community/navigation/community-route"
import { communityKeys } from "@/lib/query-keys"
import { captureCommunityLiveSnapshotToken, publishCommunityLiveSnapshot } from "@/lib/community-db/sync"
import { createOwnerServerDeleteRouteToken } from "@/lib/community/channels/eject-server"
import { serversProjectedQueryFn } from "@/hooks/community/use-servers"
import { useCommunityNavigationController } from "../shell/use-community-navigation-controller"
import { ServerSidebarSlot } from "../shell/server-sidebar-slot"
import { UserSettings } from "./user-settings"
import { ServerSettings } from "./server-settings"
import { CreateServerDialog } from "./create-server-dialog"
import { BotAvatarPickerDialog } from "@/components/avatar/bot-avatar-picker-dialog"
import * as imageCropLazy from "../image-crop-dialog-lazy"

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  toastApiError: vi.fn(),
  reportClientError: vi.fn(),
  uploadServerIcon: vi.fn(),
  cropProps: null as null | {
    imageSrc: string
    originalFileName: string
    maskShape: "circle" | "square"
    onCropped: (file: File) => void
    onCancel: () => void
  },
  loadApi: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: Object.assign(mocks.toast, { error: mocks.toast, success: mocks.toast }),
}))
vi.mock("next/link", async () => ({
  default: (await import("@/test/community-link-mock")).CommunityLinkMock,
}))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/c/channels/srv-icon",
  useSearchParams: () => new URLSearchParams("settings=1"),
}))
vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/client")>()),
  apiFetch: mocks.loadApi,
  toastApiError: mocks.toastApiError,
}))
vi.mock("@/lib/client-errors", () => ({
  reportClientError: mocks.reportClientError,
}))
vi.mock("@/hooks/community/mutations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/community/mutations")>()),
  useUploadServerIcon: () => ({ mutate: mocks.uploadServerIcon }),
}))
vi.mock("@/components/avatar", () => ({ SeededBackdrop: () => null }))
vi.mock("@/components/avatar/generated-avatar", () => ({ GeneratedAvatar: () => <span /> }))
vi.mock("../image-crop-dialog", async () => {
  const { Dialog: CropDialog, DialogContent: CropDialogContent, DialogTitle: CropDialogTitle } =
    await vi.importActual<typeof import("@/components/ui/dialog")>("@/components/ui/dialog")
  return {
    ImageCropDialog: (props: NonNullable<typeof mocks.cropProps>) => {
      mocks.cropProps = props
      return (
        <CropDialog open onOpenChange={(open) => { if (!open) props.onCancel() }}>
          <CropDialogContent>
            <CropDialogTitle>Crop image</CropDialogTitle>
            <div data-testid="mock-image-crop-dialog" data-mask={props.maskShape} data-src={props.imageSrc}>
              <button
                type="button"
                onClick={() => props.onCropped(new File(["cropped"], "cropped.webp", { type: "image/webp" }))}
              >
                Confirm crop
              </button>
              <button type="button" onClick={props.onCancel}>Cancel crop</button>
            </div>
          </CropDialogContent>
        </CropDialog>
      )
    },
  }
})

function createMockEditor() {
  return {
    name: "Studio",
    desc: "",
    setName: vi.fn(),
    setDesc: vi.fn(),
    dirty: false,
    pending: false,
    cancel: vi.fn(),
    save: vi.fn(async () => true),
  }
}

describe("settings & dialog photo pickers", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.cropProps = null
    mocks.loadApi.mockImplementation(() => new Promise(() => {}))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("mounts a DOM file input inside UserSettings, preloads cropper on click, and resets value on change", async () => {
    const { client, registry } = await createCommunityQueryOwner("self")
    registry.bindAuthentication(() => "self", async () => {})
    const onUploadAvatar = vi.fn()
    const preloadSpy = vi.spyOn(imageCropLazy.imageCropDialogLazy, "preload").mockResolvedValue(
      (() => null) as never,
    )
    const createElementSpy = vi.spyOn(document, "createElement")

    const view = render(
      <CommunityTestProvider client={client} registry={registry} userId="self" retainOwner>
        <UserSettings
          billingEnabled={false}
          computerUseEnabled={false}
          onClose={vi.fn()}
          userId="self"
          userName="Gus"
          userEmail="gus@example.com"
          aboutMe=""
          avatar=""
          statusEmoji={null}
          statusText={null}
          onSave={vi.fn()}
          onAccountDeleted={vi.fn(async () => {})}
          onUploadAvatar={onUploadAvatar}
        />
      </CommunityTestProvider>,
    )

    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')
    expect(input).not.toBeNull()
    expect(input).toHaveAttribute("accept", "image/png,image/jpeg,image/webp")
    const inputClickSpy = vi.spyOn(input!, "click").mockImplementation(() => {})
    createElementSpy.mockClear()

    fireEvent.click(screen.getByRole("button", { name: "Change photo" }))
    expect(preloadSpy).toHaveBeenCalledOnce()
    expect(inputClickSpy).toHaveBeenCalledOnce()
    expect(createElementSpy).not.toHaveBeenCalledWith("input")

    const photo = new File(["img"], "portrait.png", { type: "image/png" })
    Object.defineProperty(input!, "value", { value: "C:\\fakepath\\portrait.png", writable: true, configurable: true })
    fireEvent.change(input!, { target: { files: [photo] } })
    expect(onUploadAvatar).toHaveBeenCalledExactlyOnceWith(photo)
    expect(input!.value).toBe("")

    // Re-selecting the same file still invokes the callback
    fireEvent.change(input!, { target: { files: [photo] } })
    expect(onUploadAvatar).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it("mounts a DOM file input inside ServerSettings, preloads cropper on click, and resets value on change", async () => {
    const { client, registry } = await createCommunityQueryOwner("self")
    registry.bindAuthentication(() => "self", async () => {})
    const onUploadIcon = vi.fn()
    const preloadSpy = vi.spyOn(imageCropLazy.imageCropDialogLazy, "preload").mockResolvedValue(
      (() => null) as never,
    )
    const createElementSpy = vi.spyOn(document, "createElement")

    const view = render(
      <CommunityTestProvider client={client} registry={registry} userId="self" retainOwner>
        <ServerSettings
          isAdmin
          isOwner
          myRole="owner"
          currentUserId="self"
          section="overview"
          setSection={vi.fn()}
          onClose={vi.fn()}
          serverId="srv-1"
          serverName="Studio"
          serverIcon={null}
          members={[]}
          editor={createMockEditor()}
          captureSaveFeedback={() => () => {}}
          onUploadIcon={onUploadIcon}
        />
      </CommunityTestProvider>,
    )

    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')
    expect(input).not.toBeNull()
    expect(input).toHaveAttribute("accept", "image/png,image/jpeg,image/webp")
    const inputClickSpy = vi.spyOn(input!, "click").mockImplementation(() => {})
    createElementSpy.mockClear()

    fireEvent.click(screen.getByRole("button", { name: "Change icon" }))
    expect(preloadSpy).toHaveBeenCalledOnce()
    expect(inputClickSpy).toHaveBeenCalledOnce()
    expect(createElementSpy).not.toHaveBeenCalledWith("input")

    const icon = new File(["img"], "icon.jpg", { type: "image/jpeg" })
    Object.defineProperty(input!, "value", { value: "C:\\fakepath\\icon.jpg", writable: true, configurable: true })
    fireEvent.change(input!, { target: { files: [icon] } })
    expect(onUploadIcon).toHaveBeenCalledExactlyOnceWith(icon)
    expect(input!.value).toBe("")

    fireEvent.change(input!, { target: { files: [icon] } })
    expect(onUploadIcon).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it("preloads ImageCropDialog when clicking pickers in CreateServerDialog and BotAvatarPickerDialog", async () => {
    const preloadSpy = vi.spyOn(imageCropLazy.imageCropDialogLazy, "preload").mockResolvedValue(
      (() => null) as never,
    )
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:create-server")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})

    const createView = render(<CreateServerDialog onClose={vi.fn()} onCreateServer={vi.fn()} />)
    const createInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const createClickSpy = vi.spyOn(createInput, "click").mockImplementation(() => {})
    fireEvent.click(screen.getByRole("button", { name: "Upload server icon" }))
    expect(preloadSpy).toHaveBeenCalledTimes(1)
    expect(createClickSpy).toHaveBeenCalledOnce()

    const iconFile = new File(["img"], "srv.png", { type: "image/png" })
    fireEvent.change(createInput, { target: { files: [iconFile] } })
    expect(createObjectURL).toHaveBeenCalledOnce()
    await waitFor(() => {
      expect(screen.getByTestId("mock-image-crop-dialog")).toHaveAttribute("data-mask", "square")
    })
    createView.unmount()

    const botView = render(<BotAvatarPickerDialog image={null} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: "Choose bot avatar" }))
    fireEvent.click(screen.getByRole("tab", { name: "Photo" }))
    const botInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const botClickSpy = vi.spyOn(botInput, "click").mockImplementation(() => {})
    fireEvent.click(screen.getByRole("button", { name: "Upload Photo" }))
    expect(preloadSpy).toHaveBeenCalledTimes(2)
    expect(botClickSpy).toHaveBeenCalledOnce()
    botView.unmount()
  })

  it("uploads server icon across WS reconnect ticks and aborts safely on account switch", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    registry.bindAuthentication(() => "viewer", async () => {})
    const server = {
      id: "srv-icon",
      name: "Icon Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
    }
    const proof = { kind: "structural" as const, token: captureCommunityLiveSnapshotToken(client), signal: undefined }
    mocks.loadApi.mockResolvedValueOnce(serverRailResponseFixture({
      servers: [{ ...server, role: "owner", isOwner: true, memberId: "m-1" }],
    }))
    await client.query({ queryKey: communityKeys.servers(), queryFn: serversProjectedQueryFn(client) })
    mocks.loadApi.mockImplementation(() => new Promise(() => {}))
    await publishCommunityLiveSnapshot(client, {
      snapshot: {
        kind: "server-detail",
        data: serverDirectoryFixture({
          ...server,
          categories: [{
            id: "cat-1",
            name: "",
            private: false,
            channels: [{ id: "ch-1", name: "general", active: false, unread: false, muted: false, type: "text" }],
          }],
        }),
      },
      proof,
    })
    client.setQueryData(communityKeys.forumSidebarThreads(server.id), {
      threads: [],
      verifiedEpoch: 0,
      serverNow: new Date().toISOString(),
      serverClockOffsetMs: 0,
      window: {
        version: BUSINESS_SCHEMA_VERSION,
        accountId: registry.accountId,
        serverId: server.id,
        parents: ["ch-1"],
        base: [],
        retained: null,
      },
    })

    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:server-icon")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const routeToken = createOwnerServerDeleteRouteToken(client)

    function Harness() {
      const frame: CommunityCommittedFrame = { ...normalizeCommunityHref("/c/channels/srv-icon"), revision: 0 }
      const navigation = useCommunityNavigationController(frame)
      return (
        <CommunityRouteContext value={{
          breakpoint: "desktop",
          frame,
          navigation,
          ownerDeleteRouteScope: { serverId: server.id, token: routeToken },
        }}>
          <ServerSidebarSlot serverId={server.id} href="/c/channels/srv-icon" routeCommitted />
        </CommunityRouteContext>
      )
    }

    const view = render(
      <CommunityTestProvider client={client} registry={registry} userId="viewer" retainOwner>
        <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
          <Harness />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    const fileInput = await waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('input[type="file"]')
      expect(el).not.toBeNull()
      return el!
    })

    // Invalid file shows toast without opening cropper
    const badFile = new File(["nope"], "notes.txt", { type: "text/plain" })
    fireEvent.change(fileInput, { target: { files: [badFile] } })
    expect(mocks.toast).toHaveBeenLastCalledWith("Image must be PNG, JPEG, or WebP")
    expect(createObjectURL).not.toHaveBeenCalled()

    // Valid file opens cropper even after WS ticks before & during crop
    registry.runtime.ws.actions.revokeServerAccess("other-server")
    const goodFile = new File(["img"], "icon.png", { type: "image/png" })
    fireEvent.change(fileInput, { target: { files: [goodFile] } })
    await waitFor(() => {
      expect(screen.getByTestId("mock-image-crop-dialog")).toHaveAttribute("data-mask", "square")
    })

    registry.runtime.ws.actions.revokeServerAccess("other-server-2")
    registry.runtime.ws.actions.revokeChannelAccess(server.id, "ch-1")
    expect(revokeObjectURL).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Confirm crop" }))
    expect(mocks.uploadServerIcon).toHaveBeenCalledOnce()
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:server-icon")
    const uploadCallbacks = mocks.uploadServerIcon.mock.calls[0]![1]
    uploadCallbacks.onSuccess()
    expect(mocks.toast).toHaveBeenLastCalledWith("Server icon updated")
    const uploadErr = new Error("icon upload failed")
    uploadCallbacks.onError(uploadErr)
    expect(mocks.toastApiError).toHaveBeenLastCalledWith(
      uploadErr,
      "Failed to upload icon",
      expect.any(Function),
    )

    // Stale crop completion after selecting a newer icon is ignored safely
    mocks.uploadServerIcon.mockClear()
    createObjectURL.mockReturnValue("blob:server-icon-stale")
    fireEvent.change(fileInput, { target: { files: [goodFile] } })
    await waitFor(() => {
      expect(screen.getByTestId("mock-image-crop-dialog")).toHaveAttribute("data-src", "blob:server-icon-stale")
    })
    const staleCrop = mocks.cropProps!
    createObjectURL.mockReturnValue("blob:server-icon-2")
    fireEvent.change(fileInput, { target: { files: [goodFile] } })
    await waitFor(() => {
      expect(screen.getByTestId("mock-image-crop-dialog")).toHaveAttribute("data-src", "blob:server-icon-2")
    })
    staleCrop.onCropped(new File(["old"], "old.webp", { type: "image/webp" }))
    expect(mocks.uploadServerIcon).not.toHaveBeenCalled()

    // Account switch while cropping aborts upload safely
    registry.runtime.ws.actions.activateProfileAccount("different-user")
    fireEvent.click(screen.getByRole("button", { name: "Confirm crop" }))
    expect(mocks.uploadServerIcon).not.toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:server-icon-2")
    view.unmount()
  })

  it("renders a lightweight loading fallback in LazyImageCropDialog while chunk is pending", async () => {
    vi.resetModules()
    let resolveChunk!: (mod: { ImageCropDialog: () => ReactElement }) => void
    const pendingChunk = new Promise<{ ImageCropDialog: () => ReactElement }>((resolve) => {
      resolveChunk = resolve
    })
    vi.doMock("../image-crop-dialog", () => pendingChunk)
    const { LazyImageCropDialog } = await import("../image-crop-dialog-lazy")
    const onCancel = vi.fn()

    const view = render(
      <LazyImageCropDialog
        imageSrc="blob:pending"
        originalFileName="pending.png"
        maskShape="circle"
        onCancel={onCancel}
        onCropped={vi.fn()}
      />,
    )

    expect(screen.getByRole("dialog", { name: "Loading image cropper" })).toBeVisible()
    expect(screen.getByRole("status", { name: "Loading image cropper" })).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onCancel).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveChunk({ ImageCropDialog: () => <div data-testid="loaded-cropper">Loaded</div> })
      await pendingChunk
    })
    await waitFor(() => {
      expect(screen.getByTestId("loaded-cropper")).toBeVisible()
    })
    view.unmount()

    // Preload failures report to client error telemetry rather than silently swallowing
    const preloadError = new Error("chunk fetch failed")
    vi.spyOn(imageCropLazy.imageCropDialogLazy, "preload").mockRejectedValueOnce(preloadError)
    imageCropLazy.preloadImageCropDialog()
    await waitFor(() => {
      expect(mocks.reportClientError).toHaveBeenCalledWith(preloadError, {
        kind: "chunk_load",
        boundary: "image_crop_dialog_preload",
      })
    })
  })
})

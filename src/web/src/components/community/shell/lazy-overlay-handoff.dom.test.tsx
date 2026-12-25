import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { SettingsDialogSkeleton } from "../settings/settings-dialog-skeleton"
import { RemoteContentImage } from "@/components/remote-image/remote-image"

describe("lazy overlay handoff", () => {
  afterEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("keeps SettingsDialogSkeleton titleId and close button mounted immediately while delaying shimmer bars via CSS", () => {
    const onClose = vi.fn()
    const view = render(
      <SettingsDialogSkeleton
        onClose={onClose}
        titleId="settings-dialog-title"
        label="User settings"
      />,
    )

    const status = screen.getByRole("status", { name: "User settings" })
    expect(status).toBeInTheDocument()
    expect(view.container.querySelector("#settings-dialog-title")).toHaveTextContent("User settings")

    const closeBtn = screen.getByTestId(tid.settingsClose)
    expect(closeBtn).toBeVisible()
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledOnce()

    const delayedNodes = view.container.querySelectorAll(".motion-reduce\\:animate-none.motion-reduce\\:opacity-100")
    expect(delayedNodes.length).toBeGreaterThan(0)
    expect(closeBtn.closest(".motion-reduce\\:animate-none")).toBeNull()
    expect(view.container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0)
  })

  it("gates UserSettings, ServerSettings, and Media intent preloads on navigator.connection.saveData", async () => {
    const userLoad = vi.fn(() => ({ UserSettings: () => null }))
    const serverLoad = vi.fn(() => ({ ServerSettings: () => null }))
    const mediaLoad = vi.fn(() => ({
      ImageLightbox: () => null,
      AttachmentPreviewSheet: () => null,
      ForwardedMessagesSheet: () => null,
    }))

    vi.doMock("../settings/user-settings", () => userLoad())
    vi.doMock("../settings/server-settings", () => serverLoad())
    vi.doMock("./media-overlays-bundle", () => mediaLoad())

    const [
      { preloadUserSettings },
      { preloadServerSettings },
      { preloadMediaOverlays },
    ] = await Promise.all([
      import("../settings/user-settings-lazy"),
      import("../settings/server-settings-lazy"),
      import("./media-overlays-lazy"),
    ])

    vi.stubGlobal("navigator", { connection: { saveData: true } })
    preloadUserSettings()
    preloadServerSettings()
    preloadMediaOverlays()
    expect(userLoad).not.toHaveBeenCalled()
    expect(serverLoad).not.toHaveBeenCalled()
    expect(mediaLoad).not.toHaveBeenCalled()

    vi.stubGlobal("navigator", { connection: { saveData: false } })
    preloadUserSettings()
    preloadServerSettings()
    preloadMediaOverlays()
    await waitFor(() => {
      expect(userLoad).toHaveBeenCalledTimes(1)
      expect(serverLoad).toHaveBeenCalledTimes(1)
      expect(mediaLoad).toHaveBeenCalledTimes(1)
    })
  })

  it("wires RemoteContentImage onActivateIntent onto pointerEnter, focus, and touchStart without firing on mount", () => {
    const onActivate = vi.fn()
    const onActivateIntent = vi.fn()
    render(
      <RemoteContentImage
        src="/photo.png"
        alt="Sample photo"
        onActivate={onActivate}
        onActivateIntent={onActivateIntent}
      />,
    )

    expect(onActivateIntent).not.toHaveBeenCalled()
    const button = screen.getByRole("button", { name: "Open Sample photo" })
    fireEvent.pointerEnter(button)
    fireEvent.focus(button)
    fireEvent.touchStart(button)
    expect(onActivateIntent).toHaveBeenCalledTimes(3)
    expect(onActivate).not.toHaveBeenCalled()
  })

  it("keeps shell-overlays-bundle scoped to CRUD/sheet dialogs after splitting Settings, Media, and ImageCropDialog out", async () => {
    const raw = (await import("./shell-overlays-bundle.ts?raw")).default
    for (const splitOut of [
      "UserSettings",
      "ServerSettings",
      "ImageLightbox",
      "AttachmentPreviewSheet",
      "ForwardedMessagesSheet",
      "ImageCropDialog",
    ]) {
      expect(raw).not.toContain(splitOut)
    }
    for (const retained of [
      "CreateServerDialog",
      "CreateChannelDialog",
      "InviteDialog",
      "MessageContextSheet",
      "TaskDetailSheet",
    ]) {
      expect(raw).toContain(retained)
    }
  })
})

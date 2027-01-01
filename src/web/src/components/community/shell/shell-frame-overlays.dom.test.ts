import staticContractInput0 from "./shell-frame-overlays.tsx?raw"
import { createElement } from "react"
import { resolve } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { desktopOnboardingCompletedKey } from "@/lib/community/desktop-onboarding"
import { dismissWebDesktopDownloadPrompt } from "@/lib/community/web-desktop-download-prompt"
import { writeNavigationMemory } from "@/lib/community/navigation/navigation-memory"
import { ShellFrameOverlays } from "./shell-frame-overlays"

const gateEnv = vi.hoisted(() => ({
  registry: null as Record<string, unknown> | null,
  tauri: false,
  desktop: false,
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: () => gateEnv.tauri,
  isDesktop: () => gateEnv.desktop,
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/community-db/projections")>()),
  useOptionalCommunityDbRegistry: () => gateEnv.registry,
}))
vi.mock("./shell-overlays-bundle", () => ({
  ShareInTargetPickerDialog: host("share-in-dialog"),
  DesktopOnboardingPrompt: host("desktop-onboarding-prompt"),
}))
vi.mock("./web-desktop-download-prompt-gate", () => ({
  WebDesktopDownloadPrompt: host("web-desktop-download-prompt"),
}))

const hostProps = new Map<string, Record<string, unknown>>()
function host(name: string) {
  const Host = ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => {
    if (name !== "dialog-content" || props["data-alook"] === "settings-dialog") hostProps.set(name, props)
    return createElement(name, { "data-host": name }, children)
  }
  Host.displayName = `Host(${name})`
  return Host
}

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => {
    if (props.onOpenChange === controllerData.onUserSettingsOpenChange) hostProps.set("dialog-root", props)
    return createElement("dialog-root", null, children)
  },
  DialogContent: host("dialog-content"),
  DialogTitle: host("dialog-title"),
}))
vi.mock("../settings/user-settings", () => ({
  UserSettings: host("user-settings"),
}))
vi.mock("./media-overlays-bundle", () => ({
  ImageLightbox: host("image-lightbox"),
  AttachmentPreviewSheet: host("attachment-sheet"),
  ForwardedMessagesSheet: host("forwarded-messages-sheet"),
}))
vi.mock("../image-crop-dialog", () => ({
  ImageCropDialog: host("crop-dialog"),
}))
vi.mock("../social/profile-card", () => ({
  ProfileCard: host("profile-card"),
}))
vi.mock("../messages/media/open-artifact-sheet", () => ({
  OpenArtifactSheet: host("open-artifact-sheet"),
}))
vi.mock("./quick-switcher-dialog", () => ({
  QuickSwitcherDialog: host("quick-switcher-dialog"),
}))

type OverlayController = React.ComponentProps<typeof ShellFrameOverlays>["controller"]

const controllerData = {
  currentUser: { id: "self" },
  profile: {
    data: { userId: "remote", name: "Remote" },
    x: 12,
    y: 34,
  },
  closeProfile: vi.fn(),
  profileMessage: vi.fn(),
  canMessage: true,
  updateOwnStatus: vi.fn(),
  openOwnerProfile: vi.fn(),
  profileHiddenScope: "group" as const,
  profileMaskedStatus: { emoji: "🦥", text: "Chillin'" },
  preview: { url: "/image.png", alt: "image" },
  closePreview: vi.fn(),
  attachmentPreview: { id: "a1", filename: "notes.txt" },
  onAttachmentPreviewOpenChange: vi.fn(),
  forwardedPreview: {
    card: {
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#general",
      items: [{ authorName: "Alice", content: "Hello", createdAt: "2026-12-09T12:00:00.000Z" }],
    },
  },
  onForwardedPreviewOpenChange: vi.fn(),
  activePage: { kind: "alook_page", id: "pg_1", type: "doc", title: "Launch Plan" },
  onActivePageOpenChange: vi.fn(),
  editingProfile: true,
  onUserSettingsOpenChange: vi.fn(),
  userSettingsProps: { onClose: vi.fn(), userId: "self", userName: "Self" },
  pendingAvatarCrop: {
    imageSrc: "blob:avatar",
    originalFileName: "avatar.png",
    onCropped: vi.fn(),
    onCancel: vi.fn(),
  },
}

function makeController(overrides: Record<string, unknown> = {}): OverlayController {
  return { ...controllerData, ...overrides } as unknown as OverlayController
}

const controller = makeController()

describe("ShellFrameOverlays", () => {
  beforeEach(() => {
    gateEnv.registry = null
    gateEnv.tauri = false
    gateEnv.desktop = false
    hostProps.clear()
    for (const value of Object.values(controllerData)) {
      if (typeof value === "function" && "mockClear" in value) {
        (value as ReturnType<typeof vi.fn>).mockClear()
      }
    }
  })

  it("renders each overlay once in the preserved order", async () => {
    const renderer = render(createElement(ShellFrameOverlays, {
      controller,
      breakpoint: "desktop",
      extraDialogs: createElement("extra-dialog"),
    }))

    await waitFor(() => {
      expect(renderer.container.querySelectorAll("profile-card")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("image-lightbox")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("attachment-sheet")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("forwarded-messages-sheet")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("open-artifact-sheet")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("user-settings")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("crop-dialog")).toHaveLength(1)
    })

    const types = Array.from(renderer.container.querySelectorAll("*"))
      .map((node) => node.localName)
    expect(types.filter((type) => type === "profile-card")).toHaveLength(1)
    expect(types.filter((type) => type === "image-lightbox")).toHaveLength(1)
    expect(types.filter((type) => type === "attachment-sheet")).toHaveLength(1)
    expect(types.filter((type) => type === "forwarded-messages-sheet")).toHaveLength(1)
    expect(types.filter((type) => type === "open-artifact-sheet")).toHaveLength(1)
    expect(types.filter((type) => type === "user-settings")).toHaveLength(1)
    expect(types.filter((type) => type === "crop-dialog")).toHaveLength(1)
    expect(types.filter((type) => type === "extra-dialog")).toHaveLength(1)
    expect(types.filter((type) => type === "quick-switcher-dialog")).toHaveLength(1)
    expect(types.indexOf("profile-card")).toBeLessThan(types.indexOf("image-lightbox"))
    expect(types.indexOf("image-lightbox")).toBeLessThan(types.indexOf("attachment-sheet"))
    expect(types.indexOf("attachment-sheet")).toBeLessThan(types.indexOf("forwarded-messages-sheet"))
    expect(types.indexOf("forwarded-messages-sheet")).toBeLessThan(types.indexOf("open-artifact-sheet"))
    expect(types.indexOf("open-artifact-sheet")).toBeLessThan(types.indexOf("dialog-root"))
    expect(types.indexOf("dialog-root")).toBeLessThan(types.indexOf("crop-dialog"))
    expect(types.indexOf("crop-dialog")).toBeLessThan(types.indexOf("extra-dialog"))
    expect(types.indexOf("extra-dialog")).toBeLessThan(types.indexOf("quick-switcher-dialog"))

    const profileCard = hostProps.get("profile-card")!
    expect("initialStatusEmoji" in profileCard).toBe(false)
    expect("initialStatusText" in profileCard).toBe(false)
    expect(profileCard.onOpenOwnerProfile).toBe(controllerData.openOwnerProfile)
    expect(profileCard.canMessage).toBe(true)
    expect(hostProps.get("crop-dialog")?.maskShape).toBe("circle")
    expect(hostProps.get("dialog-content")?.["aria-labelledby"]).toBeTruthy()
    expect(hostProps.get("dialog-content")?.["aria-labelledby"]).toBe(hostProps.get("user-settings")?.titleId)

    ;(hostProps.get("attachment-sheet")?.onOpenChange as (open: boolean) => void)(false)
    expect(controllerData.onAttachmentPreviewOpenChange).toHaveBeenCalledWith(false)
    ;(hostProps.get("forwarded-messages-sheet")?.onOpenChange as (open: boolean) => void)(false)
    expect(controllerData.onForwardedPreviewOpenChange).not.toHaveBeenCalled()
    ;(hostProps.get("dialog-root")?.onOpenChange as (open: boolean) => void)(false)
    expect(controllerData.onUserSettingsOpenChange).toHaveBeenCalledWith(false)
    ;(hostProps.get("user-settings")?.onClose as () => void)()
    expect(controllerData.userSettingsProps.onClose).toHaveBeenCalledTimes(1)

    renderer.rerender(createElement(ShellFrameOverlays, {
      controller: makeController({
        activePage: null,
        attachmentPreview: null,
        preview: null,
      }),
      breakpoint: "desktop",
      extraDialogs: createElement("extra-dialog"),
    }))
    ;(hostProps.get("forwarded-messages-sheet")?.onOpenChange as (open: boolean) => void)(false)
    expect(controllerData.onForwardedPreviewOpenChange).toHaveBeenCalledWith(false)
  })

  it("omits status seed props when the mobile caller omits them", () => {
    render(createElement(ShellFrameOverlays, {
      controller,
      breakpoint: "mobile",
    }))
    const profileCard = hostProps.get("profile-card")!
    expect("initialStatusEmoji" in profileCard).toBe(false)
    expect("initialStatusText" in profileCard).toBe(false)
    expect("activityStatusEmoji" in profileCard).toBe(false)
    expect("activityStatusText" in profileCard).toBe(false)
  })

  it.each(["desktop", "mobile"] as const)("forwards a withdrawn relationship without changing the target or sender on %s", (breakpoint) => {
    const view = render(createElement(ShellFrameOverlays, { controller, breakpoint }))
    expect(hostProps.get("profile-card")?.canMessage).toBe(true)
    view.rerender(createElement(ShellFrameOverlays, {
      controller: makeController({ canMessage: false }),
      breakpoint,
    }))
    expect(hostProps.get("profile-card")).toMatchObject({
      canMessage: false,
      data: controllerData.profile.data,
      onMessage: controllerData.profileMessage,
    })
  })

  it("omits nullable overlays until first opened and preserves closed sheet/settings wiring after closing", async () => {
    const emptyController = makeController({
      profile: null,
      preview: null,
      attachmentPreview: null,
      forwardedPreview: null,
      activePage: null,
      editingProfile: false,
      pendingAvatarCrop: null,
    })
    const renderer = render(createElement(ShellFrameOverlays, {
      controller: emptyController,
      breakpoint: "desktop",
    }))

    // Cold boot: closed overlays stay unmounted so their lazy chunks do not load.
    expect(renderer.container.querySelectorAll("profile-card")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("image-lightbox")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("crop-dialog")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("attachment-sheet")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("forwarded-messages-sheet")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("open-artifact-sheet")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("user-settings")).toHaveLength(0)
    expect(hostProps.get("dialog-root")?.open).toBe(false)

    // After opening and closing, sheets/lightbox/settings remain mounted closed for exit animations.
    renderer.rerender(createElement(ShellFrameOverlays, { controller, breakpoint: "desktop" }))
    await waitFor(() => {
      expect(renderer.container.querySelectorAll("image-lightbox")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("attachment-sheet")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("forwarded-messages-sheet")).toHaveLength(1)
      expect(renderer.container.querySelectorAll("user-settings")).toHaveLength(1)
    })
    renderer.rerender(createElement(ShellFrameOverlays, { controller: emptyController, breakpoint: "desktop" }))
    expect(renderer.container.querySelectorAll("profile-card")).toHaveLength(0)
    expect(hostProps.get("image-lightbox")).toMatchObject({ image: null })
    expect(renderer.container.querySelectorAll("crop-dialog")).toHaveLength(0)
    expect(hostProps.get("attachment-sheet")).toMatchObject({
      attachment: null,
      open: false,
    })
    expect(hostProps.get("forwarded-messages-sheet")).toMatchObject({
      target: null,
      open: false,
    })
    expect(hostProps.get("dialog-root")?.open).toBe(false)
  })

  it("suppresses only the profile shell when its content is in the User Bar extension", () => {
    const renderer = render(createElement(ShellFrameOverlays, {
      controller,
      breakpoint: "desktop",
      suppressProfileCard: true,
    }))

    expect(renderer.container.querySelectorAll("profile-card")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("image-lightbox")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("attachment-sheet")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("user-settings")).toHaveLength(1)
  })

  it("forwards profileHiddenScope and profileMaskedStatus to ProfileCard", async () => {
    const renderer = render(createElement(ShellFrameOverlays, {
      controller,
      breakpoint: "desktop",
    }))
    await waitFor(() => {
      expect(hostProps.get("profile-card")).toMatchObject({
        hiddenScope: "group",
        maskedStatus: { emoji: "🦥", text: "Chillin'" },
      })
    })
    renderer.unmount()
  })

  it("stays a render-only boundary", () => {
    const source = staticContractInput0
    expect(source).toContain(
      'key={`${profile.data.userId ?? profile.data.name}:${profile.x}:${profile.y}`}',
    )
    for (const forbidden of [
      "/api/",
      "@/lib/query-keys",
      "@/stores/",
      "@/hooks/community/mutations",
      "@/lib/auth-client",
      "@/lib/query-persister",
    ]) {
      expect(source).not.toContain(forbidden)
    }
  })

  it("lazily gates DesktopOnboardingPrompt on desktop eligibility without touching web boot bundle", async () => {
    gateEnv.registry = {
      accountId: "u-gate",
      isOnlineAccount: () => true,
      authenticationBindings: { subscribe: () => ({ unsubscribe: () => {} }) },
    }
    const gateController = makeController({ currentUser: { id: "u-gate", name: "Gate", avatar: "G" } })

    // Web -> never mounts lazy DesktopOnboardingPrompt chunk, and defers WebDesktopDownloadPrompt off initial boot
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] })
    let webView: ReturnType<typeof render> | null = null
    try {
      webView = render(createElement(ShellFrameOverlays, {
        controller: gateController,
        breakpoint: "desktop",
      }))
      expect(webView.container.querySelectorAll("web-desktop-download-prompt")).toHaveLength(0)
      expect(webView.container.querySelectorAll("desktop-onboarding-prompt")).toHaveLength(0)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_200)
      })
      expect(webView.container.querySelectorAll("web-desktop-download-prompt")).toHaveLength(1)
      expect(webView.container.querySelectorAll("desktop-onboarding-prompt")).toHaveLength(0)

      // P0-1: Dismissing (e.g. clicking "Use terminal" -> PairMachineSheet or closing) must keep
      // the mounted prompt alive for the same accountId so pairing & exit transitions work.
      act(() => { dismissWebDesktopDownloadPrompt("u-gate") })
      expect(webView.container.querySelectorAll("web-desktop-download-prompt")).toHaveLength(1)

      // Switching to a different already-dismissed accountId must NOT mount the prompt.
      act(() => { dismissWebDesktopDownloadPrompt("u-gate-dismissed") })
      webView.rerender(createElement(ShellFrameOverlays, {
        controller: makeController({
          currentUser: { id: "u-gate-dismissed", name: "Dismissed", avatar: "D" },
        }),
        breakpoint: "desktop",
      }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_200)
      })
      expect(webView.container.querySelectorAll("web-desktop-download-prompt")).toHaveLength(0)
    } finally {
      webView?.unmount()
      vi.useRealTimers()
    }

    // Tauri desktop completed -> skips DesktopOnboardingPrompt; uncompleted -> mounts it lazily
    gateEnv.tauri = true
    gateEnv.desktop = true
    writeNavigationMemory(desktopOnboardingCompletedKey("u-desk-done"), "1")
    const doneDeskView = render(createElement(ShellFrameOverlays, {
      controller: makeController({ currentUser: { id: "u-desk-done", name: "Done", avatar: "D" } }),
      breakpoint: "desktop",
    }))
    expect(doneDeskView.container.querySelectorAll("desktop-onboarding-prompt")).toHaveLength(0)
    doneDeskView.unmount()

    const newDeskView = render(createElement(ShellFrameOverlays, {
      controller: makeController({ currentUser: { id: "u-desk-new", name: "Desk", avatar: "D" } }),
      breakpoint: "desktop",
    }))
    await waitFor(() => {
      expect(newDeskView.container.querySelectorAll("desktop-onboarding-prompt")).toHaveLength(1)
    })

    // Switching A -> B (completed) -> A (now completed) clears desktopActivatedFor cleanly
    newDeskView.rerender(createElement(ShellFrameOverlays, {
      controller: makeController({ currentUser: { id: "u-desk-done", name: "Done", avatar: "D" } }),
      breakpoint: "desktop",
    }))
    expect(newDeskView.container.querySelectorAll("desktop-onboarding-prompt")).toHaveLength(0)

    writeNavigationMemory(desktopOnboardingCompletedKey("u-desk-new"), "1")
    newDeskView.rerender(createElement(ShellFrameOverlays, {
      controller: makeController({ currentUser: { id: "u-desk-new", name: "Desk", avatar: "D" } }),
      breakpoint: "desktop",
    }))
    expect(newDeskView.container.querySelectorAll("desktop-onboarding-prompt")).toHaveLength(0)
    newDeskView.unmount()
  })

  it("silently suppresses inline fallback UI when DesktopOnboardingPrompt chunk load fails", async () => {
    vi.resetModules()
    vi.doMock("./shell-overlays-bundle", () => Promise.reject(new Error("chunk failed")))
    gateEnv.registry = {
      accountId: "u-desk-fail",
      isOnlineAccount: () => true,
      authenticationBindings: { subscribe: () => ({ unsubscribe: () => {} }) },
    }
    gateEnv.tauri = true
    gateEnv.desktop = true

    const { ShellFrameOverlays: FailingShellFrameOverlays } = await import("./shell-frame-overlays")
    const view = render(createElement(FailingShellFrameOverlays, {
      controller: makeController({
        currentUser: { id: "u-desk-fail", name: "Fail", avatar: "F" },
        profile: null,
        preview: null,
        attachmentPreview: null,
        forwardedPreview: null,
        activePage: null,
        editingProfile: false,
        pendingAvatarCrop: null,
      }),
      breakpoint: "desktop",
    }))

    await act(async () => {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20))
    })
    expect(view.container.querySelector('[role="alert"]')).toBeNull()
    expect(view.container.querySelector("button")).toBeNull()
    expect(view.container.textContent).toBe("")
    view.unmount()
    vi.doUnmock("./shell-overlays-bundle")
  })

  it("uses trap-focus modal mode for User Settings on desktop/unknown and full modal on mobile", () => {
    const view = render(createElement(ShellFrameOverlays, { controller, breakpoint: "desktop" }))
    expect(hostProps.get("dialog-root")?.modal).toBe("trap-focus")

    view.rerender(createElement(ShellFrameOverlays, { controller, breakpoint: "unknown" }))
    expect(hostProps.get("dialog-root")?.modal).toBe("trap-focus")

    view.rerender(createElement(ShellFrameOverlays, { controller, breakpoint: "mobile" }))
    expect(hostProps.get("dialog-root")?.modal).toBe(true)
    view.unmount()
  })

  it("skips re-render on same controller ref while propagating billingReturn and callback updates", () => {
    const initialSave = vi.fn()
    const nextSave = vi.fn()
    const firstController = makeController({
      userSettingsProps: {
        ...controllerData.userSettingsProps,
        billingReturn: null,
        onSave: initialSave,
      },
    })
    const view = render(createElement(ShellFrameOverlays, {
      controller: firstController,
      breakpoint: "desktop",
    }))
    expect(hostProps.get("user-settings")?.billingReturn).toBeNull()
    expect(hostProps.get("user-settings")?.onSave).toBe(initialSave)

    // Same memoized controller reference bails out cleanly via plain React.memo.
    hostProps.delete("user-settings")
    view.rerender(createElement(ShellFrameOverlays, {
      controller: firstController,
      breakpoint: "desktop",
    }))
    expect(hostProps.has("user-settings")).toBe(false)

    // Updated billingReturn and refreshed source-bound onSave callback propagate immediately.
    const nextController = makeController({
      userSettingsProps: {
        ...controllerData.userSettingsProps,
        billingReturn: { status: "success" },
        onSave: nextSave,
      },
    })
    view.rerender(createElement(ShellFrameOverlays, {
      controller: nextController,
      breakpoint: "desktop",
    }))
    expect(hostProps.get("user-settings")?.billingReturn).toEqual({ status: "success" })
    expect(hostProps.get("user-settings")?.onSave).toBe(nextSave)
    view.unmount()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import {
  refreshLocalBridgeStatus,
  resetDesktopLocalBridgeForTest,
} from "@/lib/community/notifications/desktop-local-bridge"
import { resetDesktopLocalWorkBridgeForTest } from "@/lib/community/notifications/desktop-local-work-bridge"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { AddWorkProjectDialog } from "./add-work-project-dialog"

const runtime = vi.hoisted(() => ({
  tauri: false,
  desktop: false,
  tauriInvoke: vi.fn(),
  createProject: vi.fn(),
  checkCwd: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/mode")>()
  return {
    ...actual,
    isTauri: () => runtime.tauri,
    isDesktop: () => runtime.desktop,
    tauriInvoke: runtime.tauriInvoke,
  }
})

vi.mock("@/hooks/community/use-work-threads", () => ({
  useCreateWorkProject: () => ({ isPending: false, mutateAsync: runtime.createProject }),
  checkWorkProjectCwd: (...args: unknown[]) => runtime.checkCwd(...args),
}))

const MACHINES: MachineSummary[] = [
  {
    id: "m_local",
    displayName: "mac-local",
    hostname: "mac-local.local",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.0.0",
    daemonVersion: "0.1.92",
    status: "online",
    availableRuntimes: [{ id: "codex", status: "healthy" }],
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
  },
  {
    id: "m_remote",
    displayName: "gpu-remote",
    hostname: "gpu-remote.local",
    platform: "linux",
    arch: "x64",
    osRelease: "6.8.0",
    daemonVersion: "0.1.92",
    status: "online",
    availableRuntimes: [{ id: "claude", status: "healthy" }],
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
  },
]

describe("AddWorkProjectDialog Browse directory picker", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    runtime.tauri = false
    runtime.desktop = false
    resetDesktopLocalBridgeForTest()
    resetDesktopLocalWorkBridgeForTest()
  })

  afterEach(() => {
    resetDesktopLocalBridgeForTest()
    resetDesktopLocalWorkBridgeForTest()
  })

  it("hides Browse on browser and when selected machine does not match local bridge", async () => {
    const view = render(
      <AddWorkProjectDialog
        open
        onOpenChange={vi.fn()}
        machines={MACHINES}
        currentUserId="u_owner"
      />,
    )
    expect(view.queryByTestId("work-browse-directory-button")).toBeNull()
    view.unmount()

    runtime.tauri = true
    runtime.desktop = true
    runtime.tauriInvoke.mockResolvedValueOnce({
      available: true,
      machineId: "m_other",
      ownerUserId: "u_owner",
    })
    await refreshLocalBridgeStatus()

    const mismatchView = render(
      <AddWorkProjectDialog
        open
        onOpenChange={vi.fn()}
        machines={MACHINES}
        currentUserId="u_owner"
      />,
    )
    expect(mismatchView.queryByTestId("work-browse-directory-button")).toBeNull()
  })

  it("shows Browse on Tauri desktop for the local bridge machine, fills cwd, clears stale error, and hides on outdated native error", async () => {
    runtime.tauri = true
    runtime.desktop = true
    runtime.tauriInvoke.mockResolvedValueOnce({
      available: true,
      machineId: "m_local",
      ownerUserId: "u_owner",
    })
    await refreshLocalBridgeStatus()

    runtime.checkCwd.mockResolvedValueOnce({
      ok: true,
      exists: false,
      isGitRepo: false,
      error: "Directory does not exist on the target machine.",
    })

    const view = render(
      <AddWorkProjectDialog
        open
        onOpenChange={vi.fn()}
        machines={MACHINES}
        currentUserId="u_owner"
      />,
    )

    const browseBtn = view.getByTestId("work-browse-directory-button")
    expect(browseBtn).toBeInTheDocument()

    // Trigger a stale CWD error first
    const cwdInput = view.getByLabelText("Directory path") as HTMLInputElement
    fireEvent.change(cwdInput, { target: { value: "/missing/path" } })
    await act(async () => {
      fireEvent.submit(cwdInput.closest("form")!)
    })
    expect(view.getByRole("alert")).toHaveTextContent("Directory does not exist on the target machine.")

    // Clicking Browse passes current defaultPath, fills selected directory, and clears stale error
    runtime.tauriInvoke.mockResolvedValueOnce("/Users/dev/alook-repo")
    await act(async () => {
      fireEvent.click(browseBtn)
    })
    expect(runtime.tauriInvoke).toHaveBeenLastCalledWith("pick_work_directory", {
      defaultPath: "/missing/path",
      title: "Select project directory",
    })
    expect(cwdInput.value).toBe("/Users/dev/alook-repo")
    expect(view.queryByRole("alert")).toBeNull()

    // Cancel returns null without wiping existing cwd
    runtime.tauriInvoke.mockResolvedValueOnce(null)
    await act(async () => {
      fireEvent.click(browseBtn)
    })
    expect(cwdInput.value).toBe("/Users/dev/alook-repo")

    // Outdated native command silently hides Browse button
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("Command pick_work_directory not found"))
    await act(async () => {
      fireEvent.click(browseBtn)
    })
    expect(view.queryByTestId("work-browse-directory-button")).toBeNull()
    expect(view.queryByRole("alert")).toBeNull()
  })
})

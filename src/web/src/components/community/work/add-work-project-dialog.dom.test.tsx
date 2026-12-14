import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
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
  apiFetch: vi.fn().mockResolvedValue({ ok: true, baseDir: "~", entries: [] }),
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => runtime.apiFetch(...args),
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
  let testQueryClient: QueryClient

  const renderWithQueryClient = (ui: React.ReactElement) => {
    const view = render(
      <QueryClientProvider client={testQueryClient}>{ui}</QueryClientProvider>,
    )
    return {
      ...view,
      rerender: (nextUi: React.ReactElement) =>
        view.rerender(<QueryClientProvider client={testQueryClient}>{nextUi}</QueryClientProvider>),
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    runtime.apiFetch.mockResolvedValue({ ok: true, baseDir: "~", entries: [] })
    testQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    runtime.tauri = false
    runtime.desktop = false
    resetDesktopLocalBridgeForTest()
    resetDesktopLocalWorkBridgeForTest()
  })

  afterEach(() => {
    testQueryClient.clear()
    resetDesktopLocalBridgeForTest()
    resetDesktopLocalWorkBridgeForTest()
  })

  it("hides Browse on browser and when selected machine does not match local bridge", async () => {
    const view = renderWithQueryClient(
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

    const mismatchView = renderWithQueryClient(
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

    const view = renderWithQueryClient(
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
      title: "Select folder",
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

  it("disables machine select & submit while picking and discards stale pick results on machine switch, dialog close, and unmount", async () => {
    runtime.tauri = true
    runtime.desktop = true
    runtime.tauriInvoke.mockResolvedValueOnce({
      available: true,
      machineId: "m_local",
      ownerUserId: "u_owner",
    })
    await refreshLocalBridgeStatus()

    let resolvePick1!: (value: string | null) => void
    runtime.tauriInvoke.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { resolvePick1 = resolve }),
    )

    const onOpenChange = vi.fn()
    const view = renderWithQueryClient(
      <AddWorkProjectDialog
        open
        onOpenChange={onOpenChange}
        machines={MACHINES}
        currentUserId="u_owner"
      />,
    )

    const cwdInput = view.getByLabelText("Directory path") as HTMLInputElement
    fireEvent.change(cwdInput, { target: { value: "/initial/path" } })

    const browseBtn = view.getByTestId("work-browse-directory-button")
    const submitBtn = view.getByRole("button", { name: "Add folder" })
    const machineTrigger = document.getElementById("work-project-machine") as HTMLButtonElement

    // Start in-flight directory pick -> duplicate click ignored, machine select & submit disabled
    fireEvent.click(browseBtn)
    fireEvent.click(browseBtn)
    expect(runtime.tauriInvoke).toHaveBeenCalledTimes(2) // 1 bridge status + 1 pick_work_directory
    expect(browseBtn).toBeDisabled()
    expect(submitBtn).toBeDisabled()
    expect(machineTrigger).toBeDisabled()

    // Form submit while picking must be blocked
    await act(async () => {
      fireEvent.submit(cwdInput.closest("form")!)
    })
    expect(runtime.createProject).not.toHaveBeenCalled()

    // 1. Machine switches (e.g. local machine drops out, leaving only m_remote) while pick is in-flight
    view.rerender(
      <AddWorkProjectDialog
        open
        onOpenChange={onOpenChange}
        machines={[MACHINES[1]!]}
        currentUserId="u_owner"
      />,
    )
    await act(async () => {
      resolvePick1("/stale/local/path")
      await Promise.resolve()
    })
    // Stale pick result must NOT overwrite cwd for the newly selected machine
    expect(cwdInput.value).toBe("/initial/path")

    // Restore both machines for dialog close race test
    view.rerender(
      <AddWorkProjectDialog
        open
        onOpenChange={onOpenChange}
        machines={MACHINES}
        currentUserId="u_owner"
      />,
    )

    let resolvePick2!: (value: string | null) => void
    runtime.tauriInvoke.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { resolvePick2 = resolve }),
    )
    fireEvent.click(view.getByTestId("work-browse-directory-button"))

    // 2. Dialog closes mid-pick (via Cancel -> open=false) -> stale result ignored on reopen
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    view.rerender(
      <AddWorkProjectDialog
        open={false}
        onOpenChange={onOpenChange}
        machines={MACHINES}
        currentUserId="u_owner"
      />,
    )
    await act(async () => {
      resolvePick2("/stale/after/close")
      await Promise.resolve()
    })
    view.rerender(
      <AddWorkProjectDialog
        open
        onOpenChange={onOpenChange}
        machines={MACHINES}
        currentUserId="u_owner"
      />,
    )
    expect((view.getByLabelText("Directory path") as HTMLInputElement).value).toBe("/initial/path")

    // 3. Unmount mid-pick resolves cleanly without overwriting or throwing
    let resolvePick3!: (value: string | null) => void
    runtime.tauriInvoke.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { resolvePick3 = resolve }),
    )
    fireEvent.click(view.getByTestId("work-browse-directory-button"))
    view.unmount()
    await act(async () => {
      resolvePick3("/stale/after/unmount")
      await Promise.resolve()
    })
  })

  it("creates a project on happy path, infers POSIX/Windows/home names, and resolves userId from QueryClientContext", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(queryClient, "u_ctx_owner")

    try {
      runtime.tauri = true
      runtime.desktop = true
      runtime.tauriInvoke.mockResolvedValueOnce({
        available: true,
        machineId: "m_local",
        ownerUserId: "u_ctx_owner",
      })
      await refreshLocalBridgeStatus()

      runtime.checkCwd.mockResolvedValueOnce({
        ok: true,
        exists: true,
        isGitRepo: true,
        gitBranch: "feat/work-threads",
      })
      const createdProject = {
        id: "proj_new",
        machineId: "m_local",
        name: "alook-repo",
        cwd: "/Users/dev/alook-repo/",
        gitBranch: "feat/work-threads",
        defaultRuntime: null,
        defaultModel: null,
        defaultEffort: null,
        createdAt: "2026-12-12T08:00:00.000Z",
        updatedAt: "2026-12-12T08:00:00.000Z",
      }
      runtime.createProject.mockResolvedValueOnce({ project: createdProject })

      const onOpenChange = vi.fn()
      const onCreated = vi.fn()
      // Omit currentUserId prop to verify QueryClientContext -> registry.accountId fallback
      const view = render(
        <QueryClientProvider client={queryClient}>
          <AddWorkProjectDialog
            open
            onOpenChange={onOpenChange}
            machines={MACHINES}
            onCreated={onCreated}
          />
        </QueryClientProvider>,
      )

      // Browse button appears because resolvedUserId matched local bridge ownerUserId ("u_ctx_owner")
      expect(view.getByTestId("work-browse-directory-button")).toBeInTheDocument()

      const cwdInput = view.getByLabelText("Directory path") as HTMLInputElement
      const nameInput = view.getByLabelText("Display name (optional)") as HTMLInputElement

      // Verify inferProjectName placeholder for Windows, home (~), and POSIX trailing-slash paths
      fireEvent.change(cwdInput, { target: { value: "C:\\Users\\dev\\win-repo\\" } })
      expect(nameInput.placeholder).toBe("win-repo")

      fireEvent.change(cwdInput, { target: { value: "~" } })
      expect(nameInput.placeholder).toBe("workspace")

      fireEvent.change(cwdInput, { target: { value: "/Users/dev/alook-repo/" } })
      expect(nameInput.placeholder).toBe("alook-repo")

      await act(async () => {
        fireEvent.submit(cwdInput.closest("form")!)
      })

      expect(runtime.checkCwd).toHaveBeenCalledWith("m_local", "/Users/dev/alook-repo/", "u_ctx_owner")
      expect(runtime.createProject).toHaveBeenCalledWith({
        machineId: "m_local",
        cwd: "/Users/dev/alook-repo/",
        name: "alook-repo",
        gitBranch: "feat/work-threads",
      })
      expect(onCreated).toHaveBeenCalledWith(createdProject)
      expect(onOpenChange).toHaveBeenCalledWith(false)
    } finally {
      await registry.cleanup()
      queryClient.clear()
    }
  })

  it("closes freshly opened dialog on first Escape, while dismissing an opened autocomplete dropdown on first Escape and dialog on second", async () => {
    runtime.apiFetch.mockResolvedValue({
      ok: true,
      baseDir: "~",
      entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
    })
    const onOpenChange = vi.fn()
    const view = renderWithQueryClient(
      <AddWorkProjectDialog
        open
        onOpenChange={onOpenChange}
        machines={MACHINES}
        currentUserId="u_owner"
      />,
    )

    const cwdInput = view.getByLabelText("Directory path") as HTMLInputElement
    // Freshly opened dialog must NOT force the suggestion panel open or swallow Escape.
    expect(view.queryByTestId("work-project-cwd-candidates")).toBeNull()
    await act(async () => {
      fireEvent.keyDown(cwdInput, { key: "Escape" })
    })
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    onOpenChange.mockClear()

    // Pressing ArrowDown opens the autocomplete dropdown; first Escape dismisses only the dropdown (dialog stays open).
    await act(async () => {
      fireEvent.keyDown(cwdInput, { key: "ArrowDown" })
      await Promise.resolve()
    })
    expect(view.getByTestId("work-project-cwd-candidates")).toBeInTheDocument()

    await act(async () => {
      fireEvent.keyDown(cwdInput, { key: "Escape" })
    })
    expect(view.queryByTestId("work-project-cwd-candidates")).toBeNull()
    expect(onOpenChange).not.toHaveBeenCalled()

    // Second Escape closes the dialog.
    await act(async () => {
      fireEvent.keyDown(cwdInput, { key: "Escape" })
    })
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })
})

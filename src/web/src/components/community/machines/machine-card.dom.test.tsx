import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { describe, expect, it, vi } from "vitest"
import { act, render, fireEvent } from "@/test/react-dom-harness"
import {
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
} from "@/lib/owner-auth/egress-stub"
import { MachineCard, buildOwnerRebindCommand } from "./machine-card"
import type { MachineSummary } from "@/hooks/community/use-machines"

const analyticsMocks = vi.hoisted(() => ({ trackAnalyticsEvent: vi.fn() }))
vi.mock("@/lib/analytics-foundation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/analytics-foundation")>(),
  trackAnalyticsEvent: (...args: unknown[]) => analyticsMocks.trackAnalyticsEvent(...args),
}))

const stable: MachineSummary = { id: "machine", hostname: "host", displayName: "Computer", platform: "darwin", arch: "arm64", osRelease: "24", daemonVersion: "1", createdAt: "created", updatedAt: "updated" }
describe("restored machine observations", () => {
  it("offers Refresh separately from Update and Stop", async () => {
    const onRefresh = vi.fn()
    const onUpdate = vi.fn()
    const onStop = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onRefresh={onRefresh} onUpdate={onUpdate} onStop={onStop} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    fireEvent.click(await view.findByRole("menuitem", { name: "Restart" }))
    expect(onRefresh).toHaveBeenCalledOnce()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onStop).not.toHaveBeenCalled()
  })

  it.each(["online", "offline"] as const)("blocks competing commands during refresh delivery while %s", async status => {
    const action = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status }} onDelete={action} onReconnect={action} onRefresh={action} onUpdate={action} onStop={action} refreshing />)
    expect(view.queryByRole("status")).toBeNull()
    expect(view.queryByRole("button", { name: "Reconnect" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    const items = await view.findAllByRole("menuitem")
    for (const item of items) {
      expect(item).toHaveAttribute("aria-disabled", "true")
      fireEvent.click(item)
    }
    expect(action).not.toHaveBeenCalled()
  })

  it.each(["online", "offline"] as const)("blocks all competing commands and hides Reconnect CTA while updating (%s)", async (status) => {
    const action = vi.fn()
    const view = render(
      <MachineCard
        machine={{ ...stable, status }}
        onDelete={action}
        onReconnect={action}
        onRefresh={action}
        onUpdate={action}
        onStop={action}
        updating
      />,
    )
    expect(view.queryByRole("button", { name: "Reconnect" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    expect(await view.findByRole("menuitem", { name: "Updating…" })).toHaveAttribute("aria-disabled", "true")
    const items = await view.findAllByRole("menuitem")
    for (const item of items) {
      expect(item).toHaveAttribute("aria-disabled", "true")
      fireEvent.click(item)
    }
    expect(action).not.toHaveBeenCalled()
  })

  it("shows Stop only online (without Reconnect) and disables it during dispatch", async () => {
    const onStop = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onStop={onStop} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    expect(view.queryByRole("menuitem", { name: "Reconnect" })).toBeNull()
    fireEvent.click(await view.findByRole("menuitem", { name: "Disconnect…" }))
    expect(onStop).toHaveBeenCalledOnce()
    view.rerender(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onStop={onStop} stopping />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    expect(await view.findByRole("menuitem", { name: "Disconnecting…" })).toHaveAttribute("aria-disabled", "true")
    expect(view.queryByRole("menuitem", { name: "Reconnect" })).toBeNull()
    view.unmount()
  })

  it.each(["offline", undefined] as const)("omits Stop and Restart when status is %s and shows Reconnect", async status => {
    const view = render(<MachineCard machine={{ ...stable, status }} onDelete={() => {}} onReconnect={() => {}} onStop={() => {}} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    await view.findByRole("menuitem", { name: "Reconnect" })
    expect(view.queryByRole("menuitem", { name: "Disconnect…" })).toBeNull()
    expect(view.queryByRole("menuitem", { name: "Restart" })).toBeNull()
  })

  it("shows the stable card and unknown observations until live data arrives", () => {
    const view = render(<MachineCard machine={stable} onDelete={() => {}} onReconnect={() => {}} />)
    expect(view.getByText("Computer")).toBeInTheDocument()
    expect(view.getByText("Checking…")).toBeInTheDocument()
    expect(view.getByText("Checking…")).toHaveAttribute("data-presence", "unknown")
    expect(view.getByText("Checking last seen…")).toBeInTheDocument()
    expect(view.queryByText("Offline")).toBeNull()
    expect(view.queryByText("Not connected yet")).toBeNull()
    view.rerender(<MachineCard machine={{ ...stable, status: "online", lastSeenAt: null }} onDelete={() => {}} onReconnect={() => {}} />)
    expect(view.getByText("Online")).toBeInTheDocument()
    expect(view.getByText("Online")).toHaveAttribute("data-presence", "online")
    expect(view.getByText("Not connected yet")).toBeInTheDocument()
  })

  it("shows a Copy fix prompt button on a runtime error banner", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const view = render(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          lastRuntimeError: {
            requested: "claude",
            available: [],
            at: "2026-11-30T10:00:00Z",
          },
          availableRuntimes: [{ id: "claude", status: "unhealthy", lastError: "claude CLI exited with status 1" }],
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )

    expect(view.getByText("AI agent not ready")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Copy fix prompt" }))
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const copied = writeText.mock.calls[0]?.[0] as string
    expect(copied).toContain("Help me fix Claude (claude) on Computer")
    expect(copied).toContain("https://alook.ai/agent.md")
    expect(copied).toContain("daemon probe --backend claude")
    expect(copied).toContain("Reported error: Needed Claude, found: none")
  })

  it("omits --backend when lastRuntimeError.requested is empty", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const view = render(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          lastRuntimeError: {
            requested: "",
            available: [],
            at: "2026-11-30T10:00:00Z",
          },
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: "Copy fix prompt" }))
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const copied = writeText.mock.calls[0]?.[0] as string
    expect(copied).toContain("Help me fix your AI agent on Computer so Alook can use it.")
    expect(copied).toContain("run `npx --yes @alook/daemon@latest daemon probe`")
    expect(copied).not.toContain("--backend")
  })

  it("shows a prominent card-level Update agents button for outdated supported runtimes and hides it for manual-only machines", async () => {
    let finish!: () => void
    const onTriggerMachineRuntimeUpdates = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const latest = { claude: "1.0.5", "codex-cli": "0.130.0", opencode: "1.3.1", pi: "2.5.0" }

    const view = render(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          availableRuntimes: [
            { id: "claude", version: "1.0.2", status: "healthy", installMethod: "native", updateCapability: "supported" },
            { id: "codex-cli", version: "0.126.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
            { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
          ],
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
        latestRuntimeVersions={latest}
        onTriggerMachineRuntimeUpdates={onTriggerMachineRuntimeUpdates}
      />,
    )

    const btn = view.getByRole("button", { name: "Update 2 agents" })
    fireEvent.click(btn)
    expect(onTriggerMachineRuntimeUpdates).toHaveBeenCalledExactlyOnceWith("machine", ["claude", "codex-cli"])
    expect(view.getByRole("button", { name: "Updating…" })).toBeDisabled()
    await act(async () => {
      finish()
      await Promise.resolve()
    })
    expect(view.getByRole("button", { name: "Update 2 agents" })).not.toBeDisabled()

    view.rerender(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          availableRuntimes: [
            { id: "claude", version: "1.0.2", status: "healthy", installMethod: "native", updateCapability: "supported" },
          ],
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
        latestRuntimeVersions={latest}
        onTriggerMachineRuntimeUpdates={onTriggerMachineRuntimeUpdates}
      />,
    )
    expect(view.getByRole("button", { name: "Update agent" })).toBeInTheDocument()

    view.rerender(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          availableRuntimes: [
            { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
            { id: "pi", version: "2.4.0", status: "healthy", installMethod: "npm", updateCapability: "manual" },
          ],
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
        latestRuntimeVersions={latest}
        onTriggerMachineRuntimeUpdates={onTriggerMachineRuntimeUpdates}
      />,
    )
    expect(view.queryByRole("button", { name: /Update .*agent/ })).toBeNull()
  })

  it("renders inline Reconnecting… state on the Reconnect button without opening a modal", () => {
    const onReconnect = vi.fn()
    const view = render(
      <MachineCard
        machine={{ ...stable, status: "offline" }}
        onDelete={() => {}}
        onReconnect={onReconnect}
        reconnecting
      />,
    )

    const btn = view.getByRole("button", { name: "Reconnecting…" })
    expect(btn).toBeDisabled()
    expect(btn).toHaveAttribute("data-reconnecting", "true")
    fireEvent.click(btn)
    expect(onReconnect).not.toHaveBeenCalled()
  })

  it("renders a calm Alert for lastRuntimeError and copies fix prompt inline", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const view = render(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          lastRuntimeError: {
            requested: "claude",
            available: [],
            at: "2026-12-28T00:00:00.000Z",
          },
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )

    const alert = view.getByRole("alert")
    expect(alert).toHaveAttribute("data-slot", "alert")
    expect(alert).toHaveClass("bg-muted/30")
    expect(alert).toHaveTextContent("AI agent not ready")

    fireEvent.click(view.getByRole("button", { name: "Copy fix prompt" }))
    expect(await view.findByRole("button", { name: "Copied" })).toBeInTheDocument()
    expect(writeText).toHaveBeenCalledOnce()

    view.rerender(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          lastRuntimeError: {
            requested: "",
            available: ["codex"],
            at: "2026-12-28T00:00:00.000Z",
          },
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(view.getByRole("alert")).toHaveTextContent("Needed an AI agent, found: Codex")
  })

  it("suppresses the duplicate per-card no-agent notice when suppressEmptyRuntimeNotice is set", () => {
    const view = render(
      <MachineCard
        machine={{ ...stable, status: "online", availableRuntimes: [] }}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(view.getByText(/No AI agents found on this machine/i)).toBeInTheDocument()

    view.rerender(
      <MachineCard
        machine={{ ...stable, status: "online", availableRuntimes: [] }}
        onDelete={() => {}}
        onReconnect={() => {}}
        suppressEmptyRuntimeNotice
      />,
    )
    expect(view.queryByText(/No AI agents found on this machine/i)).toBeNull()
  })

  it("reactively renders Not protected badge when account protection state resolves", () => {
    resetOwnerStubForTest()
    rememberActiveOwnerUserId("u-card-reactive")
    const view = render(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          ownerSecurity: { ownerSig: true, ownerSigEnforced: false, ownerMsgSig: true },
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(view.queryByText("Not protected")).toBeNull()
    act(() => { setAccountProtectionEnabled("u-card-reactive", true) })
    expect(view.getByText("Not protected")).toBeInTheDocument()
    act(() => { setAccountProtectionEnabled("u-card-reactive", false) })
    expect(view.queryByText("Not protected")).toBeNull()
    resetOwnerStubForTest()
  })

  it("localizes Intel/x64 platform label and handles fix-prompt copy rejection", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"))
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    try {
      setLocale("zh-CN", { reload: false })
      const view = render(
        <MachineCard
          machine={{
            ...stable,
            platform: "linux",
            arch: "x64",
            status: "online",
            lastRuntimeError: {
              requested: "claude",
              available: [],
              at: "2026-12-28T00:00:00.000Z",
            },
          }}
          onDelete={() => {}}
          onReconnect={() => {}}
        />,
      )
      expect(view.container.textContent).toContain(m.community_machines_platform_intel_x64())
      fireEvent.click(view.getByRole("button", { name: m.community_machines_card_copy_fix_prompt() }))
      await act(async () => { await Promise.resolve() })
      expect(writeText).toHaveBeenCalledOnce()

      view.rerender(
        <MachineCard
          machine={{ ...stable, platform: "linux", arch: "arm64", status: "online" }}
          onDelete={() => {}}
          onReconnect={() => {}}
        />,
      )
      expect(view.container.textContent).toContain("Linux · arm64")
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("#12 builds safe rebind commands and renders 1-click rebind alert on mismatch", async () => {
    const pubKey = "-".concat("A".repeat(42))
    const oldRootKeyId = "OLDROOTKEYID1234567890"
    const newRootKeyId = "NEWROOTKEYID0987654321"
    expect(buildOwnerRebindCommand("cm_linux_1", pubKey)).toBe(
      `npx --yes @alook/daemon@latest daemon trust-owner --id cm_linux_1 -- ${pubKey}`,
    )
    expect(buildOwnerRebindCommand("cm;rm -rf /", pubKey)).toBeNull()
    expect(buildOwnerRebindCommand("--base-dir", pubKey)).toBeNull()
    expect(buildOwnerRebindCommand("cm_linux_1", "not-a-valid-key")).toBeNull()

    const origClip = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"))
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    analyticsMocks.trackAnalyticsEvent.mockClear()
    try {
      // P2-1: while protection is unknown (cold start) or active and verifiedOwnerRoot is still loading (null),
      // do NOT flash the green Protected shield.
      resetOwnerStubForTest()
      const coldView = render(
        <MachineCard
          machine={{
            ...stable,
            id: "cm_linux_1",
            status: "online",
            ownerSecurity: {
              ownerSig: true,
              ownerSigEnforced: true,
              ownerMsgSig: true,
              pinnedRootKeyId: oldRootKeyId,
            },
          }}
          verifiedOwnerRoot={null}
          onDelete={() => {}}
          onReconnect={() => {}}
        />,
      )
      expect(coldView.queryByRole("button", { name: m.community_machines_protection_badge_ok_aria() })).toBeNull()
      coldView.unmount()

      rememberActiveOwnerUserId("u-card-shield")
      setAccountProtectionEnabled("u-card-shield", true)
      const loadingView = render(
        <MachineCard
          machine={{
            ...stable,
            id: "cm_linux_1",
            status: "online",
            ownerSecurity: {
              ownerSig: true,
              ownerSigEnforced: true,
              ownerMsgSig: true,
              pinnedRootKeyId: oldRootKeyId,
            },
          }}
          verifiedOwnerRoot={null}
          onDelete={() => {}}
          onReconnect={() => {}}
        />,
      )
      expect(loadingView.queryByRole("button", { name: m.community_machines_protection_badge_ok_aria() })).toBeNull()
      expect(loadingView.queryByText(m.community_machines_rebind_title())).toBeNull()
      loadingView.unmount()

      // Mismatched root: suppresses misleading green Protected badge, shows warning alert + Copy command
      const view = render(
        <MachineCard
          machine={{
            ...stable,
            id: "cm_linux_1",
            status: "online",
            ownerSecurity: {
              ownerSig: true,
              ownerSigEnforced: true,
              ownerMsgSig: true,
              pinnedRootKeyId: oldRootKeyId,
            },
          }}
          verifiedOwnerRoot={{ rootKeyId: newRootKeyId, rootPubKey: pubKey }}
          onDelete={() => {}}
          onReconnect={() => {}}
        />,
      )
      expect(view.queryByRole("button", { name: m.community_machines_protection_badge_ok_aria() })).toBeNull()
      expect(view.getByText(m.community_machines_rebind_title())).toBeInTheDocument()
      expect(view.getByText(m.community_machines_rebind_desc())).toBeInTheDocument()

      fireEvent.click(view.getByRole("button", { name: m.community_machines_pair_copy_command_tooltip() }))
      await act(async () => { await Promise.resolve() })
      expect(writeText).toHaveBeenCalledWith(
        `npx --yes @alook/daemon@latest daemon trust-owner --id cm_linux_1 -- ${pubKey}`,
      )
      expect(view.getByRole("button", { name: m.common_state_copied() })).toBeInTheDocument()
      const okEvent = analyticsMocks.trackAnalyticsEvent.mock.calls.at(-1)?.[0]
      expect(okEvent).toEqual({
        kind: "interaction",
        name: "owner_security.machine_rebind_copy",
        surface: "machines",
        outcome: "ok",
      })
      expect(parseAnalyticsEvent(okEvent)).not.toBeNull()

      // Clipboard rejection tracks error outcome cleanly and passes WAE schema contract
      fireEvent.click(view.getByRole("button", { name: m.common_state_copied() }))
      await act(async () => { await Promise.resolve() })
      const errEvent = analyticsMocks.trackAnalyticsEvent.mock.calls.at(-1)?.[0]
      expect(errEvent).toEqual({
        kind: "interaction",
        name: "owner_security.machine_rebind_copy",
        surface: "machines",
        outcome: "error",
        errorCode: "copy_failed",
      })
      expect(parseAnalyticsEvent(errEvent)).not.toBeNull()

      // Matched root: hides rebind alert and restores green Protected shield
      view.rerender(
        <MachineCard
          machine={{
            ...stable,
            id: "cm_linux_1",
            status: "online",
            ownerSecurity: {
              ownerSig: true,
              ownerSigEnforced: true,
              ownerMsgSig: true,
              pinnedRootKeyId: newRootKeyId,
            },
          }}
          verifiedOwnerRoot={{ rootKeyId: newRootKeyId, rootPubKey: pubKey }}
          onDelete={() => {}}
          onReconnect={() => {}}
        />,
      )
      expect(view.queryByText(m.community_machines_rebind_title())).toBeNull()
      expect(view.getByRole("button", { name: m.community_machines_protection_badge_ok_aria() })).toBeInTheDocument()
    } finally {
      resetOwnerStubForTest()
      if (origClip) Object.defineProperty(navigator, "clipboard", origClip)
      else Reflect.deleteProperty(navigator, "clipboard")
    }
  })
})

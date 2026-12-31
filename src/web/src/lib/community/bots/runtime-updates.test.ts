import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { RUNTIME_UPDATE_CAPABILITY } from "@alook/shared"
import {
  canShowManualRuntimeUpdate,
  canTriggerOneClickRuntimeUpdate,
  formatInstallMethodLabel,
  formatRuntimeVersion,
  getManualRuntimeUpdateCommand,
  getUpgradableRuntimeIds,
  hasOnlineMachineWithRuntimes,
  type MachineWithOptionalCapabilities,
} from "./runtime-updates"

function makeMachine(
  overrides: Partial<MachineWithOptionalCapabilities> & { id: string },
): MachineWithOptionalCapabilities {
  return {
    hostname: `${overrides.id}.local`,
    displayName: overrides.displayName ?? overrides.id,
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.2.0",
    daemonVersion: "0.1.95",
    status: "online",
    lastSeenAt: "2026-12-14T10:00:00.000Z",
    availableRuntimes: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-14T10:00:00.000Z",
    ...overrides,
  }
}

describe("runtime-updates selectors & formatters", () => {
  it("formats versions, install labels, and manual update commands cleanly", () => {
    expect(formatRuntimeVersion("1.0.5")).toBe("v1.0.5")
    expect(formatRuntimeVersion("v2.1.0-beta.1")).toBe("v2.1.0-beta.1")
    expect(formatRuntimeVersion(null)).toBeNull()
    expect(formatInstallMethodLabel("npm")).toBe("Installed via npm")
    expect(formatInstallMethodLabel("pnpm")).toBe("Installed via pnpm")
    expect(formatInstallMethodLabel("brew")).toBe("Installed via Homebrew")
    expect(formatInstallMethodLabel("native")).toBe("Installed natively")
    expect(formatInstallMethodLabel("app_managed")).toBe("Managed by its desktop app")
    expect(formatInstallMethodLabel("unknown")).toBeNull()
    expect(formatInstallMethodLabel(null)).toBeNull()

    setLocale("zh-CN", { reload: false })
    expect(formatInstallMethodLabel("npm")).toBe(m.community_bots_runtime_install_npm())
    expect(formatInstallMethodLabel("pnpm")).toBe(m.community_bots_runtime_install_pnpm())
    expect(formatInstallMethodLabel("brew")).toBe(m.community_bots_runtime_install_brew())
    expect(formatInstallMethodLabel("native")).toBe(m.community_bots_runtime_install_native())
    expect(formatInstallMethodLabel("app_managed")).toBe(m.community_machines_runtime_app_managed())
    setLocale("en", { reload: false })
    expect(getManualRuntimeUpdateCommand("claude", "brew")).toBe("brew upgrade --cask claude-code")
    expect(getManualRuntimeUpdateCommand("codex-cli", "brew")).toBe("brew upgrade codex")
    expect(getManualRuntimeUpdateCommand("devin", "brew")).toBe("brew upgrade --cask devin-cli")
    expect(getManualRuntimeUpdateCommand("opencode", "brew")).toBe("brew upgrade opencode")
    expect(getManualRuntimeUpdateCommand("claude", "npm")).toBe("npm install -g @anthropic-ai/claude-code@latest")
    expect(getManualRuntimeUpdateCommand("codex-cli", "unknown")).toBe("npm install -g @openai/codex@latest")
    expect(getManualRuntimeUpdateCommand("opencode", "npm")).toBe("npm install -g opencode-ai@latest")
    expect(getManualRuntimeUpdateCommand("pi", "npm")).toBe("npm install -g @earendil-works/pi-coding-agent@latest")
    expect(getManualRuntimeUpdateCommand("grok", "npm")).toBe("npm install -g @xai-official/grok@latest")
    expect(getManualRuntimeUpdateCommand("agy", "unknown")).toBe("agy update")
    expect(getManualRuntimeUpdateCommand("cursor", "unknown")).toBe("cursor-agent update")
    expect(getManualRuntimeUpdateCommand("devin", "unknown")).toBe("devin update")
    expect(getManualRuntimeUpdateCommand("devin", "app_managed")).toBeNull()
    expect(getManualRuntimeUpdateCommand("cursor", "app_managed")).toBeNull()
    expect(getManualRuntimeUpdateCommand("agy", "app_managed")).toBeNull()
    expect(getManualRuntimeUpdateCommand("qoder", "unknown")).toBeNull()
  })

  it("enables latest-versions fetch for online machines with supported or manual updatable runtimes only", () => {
    const supported = makeMachine({
      id: "m1",
      capabilities: [RUNTIME_UPDATE_CAPABILITY],
      availableRuntimes: [
        { id: "claude", version: "1.0.2", status: "healthy", installMethod: "native", updateCapability: "supported" },
      ],
    })
    const manualBrewOnly = makeMachine({
      id: "m-brew",
      capabilities: [],
      availableRuntimes: [
        { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
      ],
    })
    const manualPiOnly = makeMachine({
      id: "m-pi",
      availableRuntimes: [
        { id: "pi", version: "2.4.0", status: "healthy", installMethod: "npm", updateCapability: "manual" },
      ],
    })
    const offline = makeMachine({
      id: "m-off",
      status: "offline",
      availableRuntimes: [
        { id: "claude", version: "1.0.0", status: "healthy", installMethod: "native", updateCapability: "supported" },
        { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
      ],
    })
    const oldDaemon = makeMachine({
      id: "m-old",
      capabilities: [],
      availableRuntimes: [
        { id: "claude", version: "1.0.0", status: "healthy", installMethod: "native", updateCapability: "supported" },
      ],
    })
    const appManagedOnly = makeMachine({
      id: "m-app",
      availableRuntimes: [
        { id: "cursor", version: "0.49.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
      ],
    })
    const unknownManualNoCmd = makeMachine({
      id: "m-qoder",
      availableRuntimes: [
        { id: "qoder", version: "1.0.0", status: "healthy", installMethod: "unknown", updateCapability: "manual" },
      ],
    })

    expect(canTriggerOneClickRuntimeUpdate(supported.availableRuntimes![0]!, { machineOnline: true, capabilities: [RUNTIME_UPDATE_CAPABILITY] })).toBe(true)
    expect(canTriggerOneClickRuntimeUpdate(supported.availableRuntimes![0]!, { machineOnline: true, capabilities: [] })).toBe(false)
    expect(canShowManualRuntimeUpdate(manualBrewOnly.availableRuntimes![0]!, { machineOnline: true })).toBe(true)
    expect(canShowManualRuntimeUpdate(manualBrewOnly.availableRuntimes![0]!, { machineOnline: false })).toBe(false)
    expect(canShowManualRuntimeUpdate(unknownManualNoCmd.availableRuntimes![0]!, { machineOnline: true })).toBe(false)

    expect(hasOnlineMachineWithRuntimes([supported])).toBe(true)
    expect(hasOnlineMachineWithRuntimes([manualBrewOnly])).toBe(true)
    expect(hasOnlineMachineWithRuntimes([manualPiOnly])).toBe(true)
    expect(hasOnlineMachineWithRuntimes([offline, oldDaemon, appManagedOnly, unknownManualNoCmd])).toBe(false)
  })

  it("returns only online, healthy, supported, outdated runtime IDs in getUpgradableRuntimeIds", () => {
    const latest = { claude: "1.0.5", "codex-cli": "0.130.0", opencode: "1.3.1", pi: "2.5.0", cursor: "0.50.0" }
    const mixed = makeMachine({
      id: "m-mixed",
      capabilities: [RUNTIME_UPDATE_CAPABILITY],
      availableRuntimes: [
        { id: "claude", version: "1.0.2", status: "healthy", installMethod: "native", updateCapability: "supported" },
        { id: "codex-cli", version: "0.130.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
        { id: "pi", version: "2.4.0", status: "healthy", installMethod: "npm", updateCapability: "manual" },
        { id: "cursor", version: "0.49.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
      ],
    })
    const twoOutdated = makeMachine({
      id: "m-two",
      availableRuntimes: [
        { id: "claude", version: "1.0.2", status: "healthy", installMethod: "native", updateCapability: "supported" },
        { id: "codex-cli", version: "0.126.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        { id: "opencode", version: "1.1.0", status: "unhealthy", installMethod: "native", updateCapability: "supported" },
      ],
    })

    expect(getUpgradableRuntimeIds(mixed, latest)).toEqual(["claude"])
    expect(getUpgradableRuntimeIds(twoOutdated, latest)).toEqual(["claude", "codex-cli"])
    expect(getUpgradableRuntimeIds({ ...twoOutdated, status: "offline" }, latest)).toEqual([])
    expect(getUpgradableRuntimeIds({ ...twoOutdated, capabilities: [] }, latest)).toEqual([])
    expect(getUpgradableRuntimeIds(twoOutdated, undefined)).toEqual([])
  })
})

afterEach(() => {
  setLocale("en", { reload: false })
})

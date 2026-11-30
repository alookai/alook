import { describe, expect, it } from "vitest"
import {
  buildPairMachineAgentPrompt,
  buildRuntimeFixPrompt,
} from "./fix-prompt"

describe("buildRuntimeFixPrompt", () => {
  it("includes runtime details, agent.md guide, daemon probe verification, and reported error", () => {
    const prompt = buildRuntimeFixPrompt({
      runtimeLabel: "Cursor",
      runtimeId: "cursor",
      machineName: "Gus's MacBook",
      error: "  cursor CLI not found on PATH  ",
    })

    expect(prompt).toContain("Help me fix Cursor (cursor) on Gus's MacBook so Alook can use it.")
    expect(prompt).toContain("Alook agent guide: https://alook.ai/agent.md")
    expect(prompt).toContain("npx --yes @alook/daemon@latest daemon probe --backend cursor")
    expect(prompt).toContain("npx --yes @alook/daemon@latest daemon list")
    expect(prompt).toContain("Reported error: cursor CLI not found on PATH")
  })

  it("falls back to 'this computer' and omits reported error when blank", () => {
    const prompt = buildRuntimeFixPrompt({
      runtimeLabel: "Claude Code",
      runtimeId: "claude",
      machineName: null,
      error: "   ",
    })

    expect(prompt).toContain("Help me fix Claude Code (claude) on this computer so Alook can use it.")
    expect(prompt).not.toContain("Reported error:")
  })

  it("omits runtimeId parenthetical and --backend flag when runtimeId is empty or null", () => {
    const prompt = buildRuntimeFixPrompt({
      runtimeLabel: "your AI agent",
      runtimeId: null,
      machineName: "Computer",
      error: "Needed an AI agent, found: none",
    })

    expect(prompt).toContain("Help me fix your AI agent on Computer so Alook can use it.")
    expect(prompt).toContain("run `npx --yes @alook/daemon@latest daemon probe` and confirm status")
    expect(prompt).not.toContain("--backend")
    expect(prompt).toContain("Reported error: Needed an AI agent, found: none")
  })
})

describe("buildPairMachineAgentPrompt", () => {
  const command = "npx --yes @alook/daemon@latest daemon start --machine-key cmt_123"

  it("formats a connect prompt with agent.md guide and privacy reminder", () => {
    const prompt = buildPairMachineAgentPrompt(command, false)

    expect(prompt).toContain("connect it to Alook:")
    expect(prompt).toContain(command)
    expect(prompt).toContain("Alook agent guide: https://alook.ai/agent.md")
    expect(prompt).toContain("Keep the pairing key private.")
  })

  it("formats a reconnect prompt when isReconnect is true", () => {
    const prompt = buildPairMachineAgentPrompt(command, true)

    expect(prompt).toContain("reconnect it to Alook:")
    expect(prompt).toContain(command)
    expect(prompt).toContain("Alook agent guide: https://alook.ai/agent.md")
  })
})

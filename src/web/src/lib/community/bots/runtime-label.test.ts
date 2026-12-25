import { describe, expect, it } from "vitest"
import {
  compactRuntimeLabel,
  runtimeLabel,
  visibleRuntimes,
} from "./runtime-label"

describe("Codex source choices", () => {
  const runtimes = [{ id: "codex" }, { id: "codex-app" }, { id: "codex-cli" }, { id: "claude" }]
  it("shows only explicit choices on new daemons and labels them distinctly", () => {
    expect(visibleRuntimes(runtimes).map(({ id }) => runtimeLabel(id))).toEqual(["Codex App", "Codex CLI", "Claude"])
  })
  it("never offers the legacy alias for new bots, including older daemon reports", () => {
    expect(visibleRuntimes([{ id: "codex" }, { id: "antigravity" }])).toEqual([])
    expect(visibleRuntimes(runtimes, "codex")).toEqual(runtimes)
    expect(visibleRuntimes([{ id: "antigravity" }, { id: "agy" }], "antigravity")).toEqual([{ id: "antigravity" }, { id: "agy" }])
    expect(runtimeLabel("codex")).toBe("Codex (automatic)")
  })
  it("normalizes known backend display names with consistent capitalization", () => {
    expect(runtimeLabel("claude")).toBe("Claude")
    expect(runtimeLabel("cursor")).toBe("Cursor")
    expect(runtimeLabel("devin")).toBe("Devin")
    expect(runtimeLabel("grok")).toBe("Grok")
    expect(runtimeLabel("opencode")).toBe("OpenCode")
    expect(runtimeLabel("pi")).toBe("Pi")
    expect(runtimeLabel("antigravity")).toBe("Antigravity")
    expect(runtimeLabel("agy")).toBe("Antigravity CLI")
  })
  it("provides compactRuntimeLabel for space-constrained UI without altering runtimeLabel pickers", () => {
    expect(compactRuntimeLabel("codex")).toBe("Codex")
    expect(compactRuntimeLabel("claude")).toBe("Claude")
    expect(compactRuntimeLabel("gemini")).toBe("Gemini")
    expect(compactRuntimeLabel("opencode")).toBe("OpenCode")
    expect(compactRuntimeLabel("codex-app")).toBe("Codex")
    expect(compactRuntimeLabel("custom-backend")).toBe("custom-backend")
    expect(runtimeLabel("codex")).toBe("Codex (automatic)")
  })
})

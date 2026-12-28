const backendLabels = new Map([
  ["claude", "Claude"],
  ["codex", "Codex (automatic)"],
  ["codex-app", "Codex App"],
  ["codex-cli", "Codex CLI"],
  ["cursor", "Cursor"],
  ["cursor-sdk", "Cursor (Built-in)"],
  ["devin", "Devin"],
  ["grok", "Grok"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["pi-durable", "Pi (Background)"],
  ["antigravity", "Antigravity"],
  ["agy", "Antigravity CLI"],
  ["qoder", "Qoder"],
  ["copilot", "GitHub Copilot"],
])

const compactBackendLabels = new Map([
  ["codex", "Codex"],
  ["codex-app", "Codex"],
  ["claude", "Claude"],
  ["gemini", "Gemini"],
  ["opencode", "OpenCode"],
])

export function runtimeLabel(runtime: string): string {
  return backendLabels.get(runtime) ?? runtime
}

export function compactRuntimeLabel(runtime: string): string {
  return compactBackendLabels.get(runtime) ?? runtimeLabel(runtime)
}

export { visibleRuntimes } from "@alook/shared/machine-options"

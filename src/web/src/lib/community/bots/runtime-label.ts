import { community_bots_runtime_codex_auto } from "#paraglide/messages/community_bots_runtime_codex_auto"
import { community_bots_runtime_cursor_builtin } from "#paraglide/messages/community_bots_runtime_cursor_builtin"
import { community_bots_runtime_pi_background } from "#paraglide/messages/community_bots_runtime_pi_background"

const backendLabels = new Map<string, string | (() => string)>([
  ["claude", "Claude"],
  ["codex", community_bots_runtime_codex_auto],
  ["codex-app", "Codex App"],
  ["codex-cli", "Codex CLI"],
  ["cursor", "Cursor"],
  ["cursor-sdk", community_bots_runtime_cursor_builtin],
  ["devin", "Devin"],
  ["grok", "Grok"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["pi-durable", community_bots_runtime_pi_background],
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
  const entry = backendLabels.get(runtime)
  if (typeof entry === "function") return entry()
  return entry ?? runtime
}

export function compactRuntimeLabel(runtime: string): string {
  return compactBackendLabels.get(runtime) ?? runtimeLabel(runtime)
}

export { visibleRuntimes } from "@alook/shared/machine-options"

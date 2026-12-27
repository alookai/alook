import type { DownloadPlatform } from "@/lib/download-platforms"

export type DesktopOnboardingInstallPlatform = "macos" | "windows" | "linux"

export interface DesktopAgentInstallGuide {
  readonly id: "claude" | "codex" | "opencode" | "cursor"
  readonly name: string
  readonly summary: string
  readonly docsUrl: string
  readonly commands: {
    readonly unix: string
    readonly windows: string
  }
}

export const DESKTOP_AGENT_INSTALL_GUIDES: readonly DesktopAgentInstallGuide[] = [
  {
    id: "claude",
    name: "Claude Code",
    summary: "Anthropic's coding agent",
    docsUrl: "https://support.claude.com/en/articles/14552382-your-first-day-in-claude-code",
    commands: {
      unix: "curl -fsSL https://claude.ai/install.sh | bash",
      windows: "irm https://claude.ai/install.ps1 | iex",
    },
  },
  {
    id: "codex",
    name: "Codex",
    summary: "OpenAI's coding agent",
    docsUrl: "https://learn.chatgpt.com/docs/cli",
    commands: {
      unix: "npm install -g @openai/codex",
      windows: "npm install -g @openai/codex",
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    summary: "Open-source multi-provider CLI",
    docsUrl: "https://opencode.ai/docs/",
    commands: {
      unix: "curl -fsSL https://opencode.ai/install | bash",
      windows: "npm install -g opencode-ai",
    },
  },
  {
    id: "cursor",
    name: "Cursor",
    summary: "Cursor terminal agent",
    docsUrl: "https://cursor.com/docs/cli/overview",
    commands: {
      unix: "curl https://cursor.com/install -fsS | bash",
      windows: "irm 'https://cursor.com/install?win32=true' | iex",
    },
  },
] as const

export function resolveDesktopInstallPlatform(
  platform: DownloadPlatform,
): DesktopOnboardingInstallPlatform {
  if (platform === "windows") return "windows"
  if (platform === "linux") return "linux"
  return "macos"
}

export function getDesktopAgentInstallCommand(
  guide: DesktopAgentInstallGuide,
  platform: DesktopOnboardingInstallPlatform,
): string {
  return platform === "windows" ? guide.commands.windows : guide.commands.unix
}

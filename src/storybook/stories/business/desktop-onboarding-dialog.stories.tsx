import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { DesktopOnboardingDialog } from "../../../web/src/components/community/shell/desktop-onboarding-dialog"
import type {
  DesktopOnboardingAgent,
  DesktopOnboardingViewState,
} from "../../../web/src/lib/community/desktop-onboarding"
import type { DesktopOnboardingInstallPlatform } from "../../../web/src/lib/community/desktop-onboarding-agents"
import { EmptyAccountOnboardingShell } from "./empty-account-shell"

const STORY_USER = {
  id: "demo-new-desktop",
  email: "new-desktop@example.com",
  name: "Maya",
  discriminator: "4208",
  avatar: "/landing/people/lin.webp",
}

const FOUR_AGENTS: DesktopOnboardingAgent[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex-app", label: "Codex" },
  { id: "opencode", label: "OpenCode" },
  { id: "cursor", label: "Cursor" },
]

function DesktopOnboardingShell({
  state,
  platform,
  themeMode = "light",
}: {
  state: DesktopOnboardingViewState
  platform?: DesktopOnboardingInstallPlatform
  themeMode?: "light" | "dark"
}) {
  const [startingAgentId, setStartingAgentId] = useState<string | null>(
    state.kind === "pick-agent" ? (state.startingAgentId ?? null) : null,
  )

  const resolvedState: DesktopOnboardingViewState =
    state.kind === "pick-agent"
      ? { ...state, startingAgentId }
      : state

  return (
    <EmptyAccountOnboardingShell
      user={STORY_USER}
      scopeId={`storybook-desktop-onboarding-${themeMode}`}
      themeMode={themeMode}
      overlays={(
        <DesktopOnboardingDialog
          open
          state={resolvedState}
          platform={platform}
          onPickAgent={(agent) => setStartingAgentId(agent.id)}
          onRefresh={fn()}
          onRetry={fn()}
          onSkip={fn()}
        />
      )}
    />
  )
}

const meta = {
  title: "Web/Business/Desktop Onboarding",
  component: DesktopOnboardingShell,
  parameters: {
    layout: "fullscreen",
  },
  render: (args, context) => (
    <DesktopOnboardingShell
      {...args}
      themeMode={context.globals.theme === "dark" ? "dark" : "light"}
    />
  ),
} satisfies Meta<typeof DesktopOnboardingShell>

export default meta
type Story = StoryObj<typeof meta>

export const PickAgent: Story = {
  args: {
    state: {
      kind: "pick-agent",
      agents: FOUR_AGENTS,
    },
  },
}

export const Connecting: Story = {
  args: {
    state: {
      kind: "connecting",
      progress: 0.22,
      stage: "initial",
    },
  },
}

export const Connecting20s: Story = {
  args: {
    state: {
      kind: "connecting",
      progress: 0.72,
      stage: "patient",
    },
  },
}

export const Connecting30sSkip: Story = {
  args: {
    state: {
      kind: "connecting",
      progress: 0.8,
      stage: "skip-ready",
    },
  },
}

export const NoAgents: Story = {
  args: {
    platform: "macos",
    state: {
      kind: "no-agents",
    },
  },
}

export const NoAgentsWindows: Story = {
  args: {
    platform: "windows",
    state: {
      kind: "no-agents",
    },
  },
}

export const NoAgentsWindowsDetectedFailed: Story = {
  args: {
    platform: "windows",
    state: {
      kind: "no-agents",
      detectedFailedAgents: ["OpenCode"],
      refreshFeedback: "none-found",
    },
  },
}

export const ConnectionError: Story = {
  args: {
    state: {
      kind: "error",
      message: "Node.js 22.12+ and npm 10+ are required to connect this computer.",
    },
  },
}

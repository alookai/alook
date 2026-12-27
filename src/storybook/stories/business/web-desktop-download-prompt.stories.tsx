import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { communityJson } from "../../preview/community-response"
import {
  WebDesktopDownloadDialog,
  WebMobileWelcomeDialog,
} from "../../../web/src/components/community/shell/web-desktop-download-dialog"
import { PairMachineSheet } from "../../../web/src/components/community/machines/pair-machine-sheet"
import { Button } from "../../../web/src/components/ui/button"
import type { DownloadEnvironment, DownloadInstaller } from "../../../web/src/lib/download-platforms"
import {
  EmptyAccountMachinesSurface,
  EmptyAccountOnboardingShell,
} from "./empty-account-shell"

const STORY_USER = {
  id: "demo-new-account",
  email: "new-user@example.com",
  name: "Maya",
  discriminator: "4208",
  avatar: "/landing/people/lin.webp",
}

const SAMPLE_INSTALLERS: DownloadInstaller[] = [
  {
    id: "mac-arm",
    version: "0.1.95",
    url: "https://github.com/alookai/alook/releases/download/v0.1.95/Alook_0.1.95_aarch64.dmg",
    bytes: 18_400_000,
  },
  {
    id: "mac-intel",
    version: "0.1.95",
    url: "https://github.com/alookai/alook/releases/download/v0.1.95/Alook_0.1.95_x64.dmg",
    bytes: 19_200_000,
  },
  {
    id: "windows-exe",
    version: "0.1.95",
    url: "https://github.com/alookai/alook/releases/download/v0.1.95/Alook_0.1.95_x64-setup.exe",
    bytes: 14_600_000,
  },
  {
    id: "linux-appimage",
    version: "0.1.95",
    url: "https://github.com/alookai/alook/releases/download/v0.1.95/Alook_0.1.95_amd64.AppImage",
    bytes: 17_800_000,
  },
]

function NewAccountShell({
  showModal = true,
  themeMode = "light",
  environment = { platform: "macos", architecture: "arm64" },
  installers = SAMPLE_INSTALLERS,
}: {
  showModal?: boolean
  themeMode?: "light" | "dark"
  environment?: DownloadEnvironment
  installers?: DownloadInstaller[]
}) {
  const [open, setOpen] = useState(showModal)

  return (
    <EmptyAccountOnboardingShell
      user={STORY_USER}
      scopeId={`storybook-web-desktop-prompt-${themeMode}`}
      themeMode={themeMode}
      mainExtra={showModal && !open ? (
        <div className="fixed right-6 bottom-6 z-20">
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            Reopen Desktop prompt
          </Button>
        </div>
      ) : null}
      overlays={showModal ? (
        <WebDesktopDownloadDialog
          open={open}
          onDismiss={() => setOpen(false)}
          onUseTerminal={() => setOpen(false)}
          environment={environment}
          installers={installers}
        />
      ) : null}
    />
  )
}

function MobileWebWelcomeSurface({ themeMode = "light" }: { themeMode?: "light" | "dark" }) {
  const [open, setOpen] = useState(true)
  return (
    <EmptyAccountOnboardingShell
      user={STORY_USER}
      scopeId={`storybook-web-mobile-welcome-${themeMode}`}
      themeMode={themeMode}
      breakpoint="mobile"
      machinesActive={false}
      overlays={(
        <WebMobileWelcomeDialog
          open={open}
          onWantBots={() => setOpen(false)}
          onJustChat={() => setOpen(false)}
        />
      )}
    />
  )
}

function MobileWebMachinesEmptySurface() {
  return <EmptyAccountMachinesSurface user={STORY_USER} />
}

function MobilePairSheetPreview({ themeMode = "light" }: { themeMode?: "light" | "dark" }) {
  const [tokenId, setTokenId] = useState<string | null>("cmt_preview_pair_demo_123")
  return (
    <EmptyAccountOnboardingShell
      user={STORY_USER}
      scopeId={`storybook-mobile-pair-sheet-${themeMode}`}
      themeMode={themeMode}
      breakpoint="mobile"
      overlays={(
        <PairMachineSheet
          open
          onOpenChange={() => {}}
          pendingTokenId={tokenId}
          setPendingTokenId={setTokenId}
          connectedHostname={null}
          daemonVersion="0.1.125"
        />
      )}
    />
  )
}

const meta = {
  title: "Web/Business/Web Desktop Download Prompt",
  component: NewAccountShell,
  parameters: {
    layout: "fullscreen",
  },
  render: (args, context) => (
    <NewAccountShell
      {...args}
      themeMode={context.globals.theme === "dark" ? "dark" : "light"}
    />
  ),
} satisfies Meta<typeof NewAccountShell>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopPromptMacOS: Story = {
  args: {
    showModal: true,
    environment: { platform: "macos", architecture: "arm64" },
    installers: SAMPLE_INSTALLERS,
  },
}

export const DesktopPromptWindows: Story = {
  args: {
    showModal: true,
    environment: { platform: "windows", architecture: "x64" },
    installers: SAMPLE_INSTALLERS,
  },
}

export const DesktopPromptFallback: Story = {
  args: {
    showModal: true,
    environment: { platform: "unknown", architecture: "unknown" },
    installers: [],
  },
}

export const WebMachinesEmptyDesktop: Story = {
  args: {
    showModal: false,
  },
}

export const WebMachinesEmptyMobile: Story = {
  render: () => <MobileWebMachinesEmptySurface />,
}

export const WebMobileWelcome: Story = {
  render: (_args, context) => (
    <MobileWebWelcomeSurface
      themeMode={context.globals.theme === "dark" ? "dark" : "light"}
    />
  ),
}

export const MobilePairSheet: Story = {
  parameters: {
    msw: {
      handlers: [
        http.post("*/api/community/machines/pair", () =>
          communityJson({
            tokenId: "cmt_preview_pair_demo_123",
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
        ),
      ],
    },
  },
  render: (_args, context) => (
    <MobilePairSheetPreview
      themeMode={context.globals.theme === "dark" ? "dark" : "light"}
    />
  ),
}

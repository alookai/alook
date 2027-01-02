import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { MachineCard } from "../../../web/src/components/community/machines/machine-card"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import type { RemoteBotApprovalState } from "../../../web/src/hooks/community/use-remote-bot-approval"
import type { MachineWithOptionalCapabilities } from "../../../web/src/lib/community/bots/runtime-updates"
import {
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
  setDesktopRole,
} from "../../../web/src/lib/owner-auth/egress-stub"

const ROOT_KEY_ID = "Rk91a2B3c4D5e6F7g8H9j0"
const OLD_ROOT_KEY_ID = "OldKeyId1234567890abcd"
const ROOT_PUB_KEY = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg"
const VERIFIED_ROOT = { rootKeyId: ROOT_KEY_ID, rootPubKey: ROOT_PUB_KEY } as const
const RECENT_SEEN_AT = new Date(Date.now() - 45_000).toISOString()
const VALID_BOT_CERT_EXPIRES_AT = Date.now() + 12 * 86_400_000

const BASE_RUNTIMES = [
  { id: "claude", version: "2.1.14", status: "healthy" as const },
  { id: "codex-cli", version: "0.42.0", status: "healthy" as const },
]

const AUTHORIZED_MACHINE: MachineWithOptionalCapabilities = {
  id: "cm_macbook_main_01",
  hostname: "MacBook-Pro.local",
  displayName: "MacBook Pro",
  platform: "darwin",
  arch: "arm64",
  osRelease: "24.3.0",
  daemonVersion: "27.1.101",
  status: "online",
  lastSeenAt: RECENT_SEEN_AT,
  createdAt: RECENT_SEEN_AT,
  updatedAt: RECENT_SEEN_AT,
  availableRuntimes: BASE_RUNTIMES,
  ownerSecurity: {
    ownerSig: true,
    ownerSigEnforced: true,
    ownerMsgSig: true,
    ownerBotCert: true,
    pinnedRootKeyId: ROOT_KEY_ID,
    machineBotKeyId: "Mk11a2B3c4D5e6F7g8H9j0",
    machineBotCertExpiresAt: VALID_BOT_CERT_EXPIRES_AT,
  },
}

const REMOTE_UNAPPROVED_MACHINE: MachineWithOptionalCapabilities = {
  id: "cm_srv_build_01",
  hostname: "build-linux-01",
  displayName: "build-linux-01",
  platform: "linux",
  arch: "x64",
  osRelease: "6.8.0",
  daemonVersion: "27.1.101",
  status: "online",
  lastSeenAt: RECENT_SEEN_AT,
  createdAt: RECENT_SEEN_AT,
  updatedAt: RECENT_SEEN_AT,
  availableRuntimes: BASE_RUNTIMES,
  ownerSecurity: {
    ownerSig: true,
    ownerSigEnforced: true,
    ownerMsgSig: true,
    ownerBotCert: true,
    pinnedRootKeyId: ROOT_KEY_ID,
  },
}

const MISMATCHED_MACHINE: MachineWithOptionalCapabilities = {
  id: "cm_gpu_node_02",
  hostname: "gpu-node-02",
  displayName: "gpu-node-02",
  platform: "linux",
  arch: "x64",
  osRelease: "6.8.0",
  daemonVersion: "27.1.101",
  status: "online",
  lastSeenAt: RECENT_SEEN_AT,
  createdAt: RECENT_SEEN_AT,
  updatedAt: RECENT_SEEN_AT,
  availableRuntimes: [{ id: "claude", version: "2.1.14", status: "healthy" as const }],
  ownerSecurity: {
    ownerSig: true,
    ownerSigEnforced: true,
    ownerMsgSig: true,
    ownerBotCert: true,
    pinnedRootKeyId: OLD_ROOT_KEY_ID,
  },
}

const OUTDATED_REMOTE_MACHINE: MachineWithOptionalCapabilities = {
  id: "cm_staging_ub_03",
  hostname: "staging-ubuntu",
  displayName: "staging-ubuntu",
  platform: "linux",
  arch: "x64",
  osRelease: "6.5.0",
  daemonVersion: "26.11.101",
  status: "online",
  lastSeenAt: RECENT_SEEN_AT,
  createdAt: RECENT_SEEN_AT,
  updatedAt: RECENT_SEEN_AT,
  availableRuntimes: [{ id: "codex-cli", version: "0.42.0", status: "healthy" as const }],
  ownerSecurity: {
    ownerSig: true,
    ownerSigEnforced: true,
    ownerMsgSig: false,
    pinnedRootKeyId: ROOT_KEY_ID,
  },
}

const OFFLINE_ERROR_REMOTE_MACHINE: MachineWithOptionalCapabilities = {
  id: "cm_lab_deb_04",
  hostname: "lab-debian-03",
  displayName: "lab-debian-03",
  platform: "linux",
  arch: "x64",
  osRelease: "6.6.0",
  daemonVersion: "27.1.101",
  status: "offline",
  lastSeenAt: RECENT_SEEN_AT,
  createdAt: RECENT_SEEN_AT,
  updatedAt: RECENT_SEEN_AT,
  availableRuntimes: [{ id: "claude", version: "2.1.14", status: "healthy" as const }],
  ownerSecurity: {
    ownerSig: true,
    ownerSigEnforced: true,
    ownerMsgSig: true,
    ownerBotCert: true,
    pinnedRootKeyId: ROOT_KEY_ID,
  },
}

const SAMPLE_COMMAND = "npx --yes @alook/daemon@latest daemon pair-bots --code 482913 --id cm_srv_build_01"
const WAITING_STATE: RemoteBotApprovalState = {
  phase: "waiting",
  command: SAMPLE_COMMAND,
  expiresAt: Date.now() + 174_000,
}
const WRONG_CODE_WAITING_STATE: RemoteBotApprovalState = {
  phase: "waiting",
  command: SAMPLE_COMMAND,
  expiresAt: Date.now() + 148_000,
  wrongCode: true,
}

function SectionLabel({ children }: { children: string }) {
  return (
    <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
      {children}
    </span>
  )
}

function DesktopStatesShowcase() {
  return (
    <CommunityPreviewNavigation value={true}>
      <div
        data-alook="remote-bot-approval-desktop"
        className="min-h-screen w-full bg-background px-6 py-6 text-foreground"
      >
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-5">
          <header className="flex flex-col gap-1">
            <h1 className="font-heading text-xl font-semibold tracking-tight text-foreground">
              Machines
            </h1>
            <p className="text-xs text-muted-foreground">
              Remote bot reply approval — in-place states on MachineCard
            </p>
          </header>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>1. Authorized machine (zero extra UI)</SectionLabel>
            <MachineCard
              machine={AUTHORIZED_MACHINE}
              verifiedOwnerRoot={VERIFIED_ROOT}
              canApproveRemoteBot
              onDelete={fn()}
              onReconnect={fn()}
              onRefresh={fn()}
              onStop={fn()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>2. Unapproved online remote machine (idle)</SectionLabel>
            <MachineCard
              machine={REMOTE_UNAPPROVED_MACHINE}
              verifiedOwnerRoot={VERIFIED_ROOT}
              canApproveRemoteBot
              onDelete={fn()}
              onReconnect={fn()}
              onRefresh={fn()}
              onStop={fn()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>3. Same remote machine — in-place command state</SectionLabel>
            <MachineCard
              machine={{ ...REMOTE_UNAPPROVED_MACHINE, id: "cm_srv_build_01_waiting" }}
              verifiedOwnerRoot={VERIFIED_ROOT}
              canApproveRemoteBot
              initialRemoteBotApproval={WAITING_STATE}
              onDelete={fn()}
              onReconnect={fn()}
              onRefresh={fn()}
              onStop={fn()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>4. #12 root mismatch (mutually exclusive — no double alert)</SectionLabel>
            <MachineCard
              machine={MISMATCHED_MACHINE}
              verifiedOwnerRoot={VERIFIED_ROOT}
              canApproveRemoteBot
              onDelete={fn()}
              onReconnect={fn()}
              onRefresh={fn()}
              onStop={fn()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>5. Friendly errors — outdated Alook &amp; offline</SectionLabel>
            <div className="flex flex-col gap-3">
              <MachineCard
                machine={OUTDATED_REMOTE_MACHINE}
                verifiedOwnerRoot={VERIFIED_ROOT}
                canApproveRemoteBot
                initialRemoteBotApproval={{ phase: "error", kind: "machine_unsupported" }}
                onDelete={fn()}
                onReconnect={fn()}
                onRefresh={fn()}
                onStop={fn()}
              />
              <MachineCard
                machine={OFFLINE_ERROR_REMOTE_MACHINE}
                verifiedOwnerRoot={VERIFIED_ROOT}
                canApproveRemoteBot
                initialRemoteBotApproval={{ phase: "error", kind: "machine_offline" }}
                onDelete={fn()}
                onReconnect={fn()}
                onRefresh={fn()}
                onStop={fn()}
              />
            </div>
          </div>
        </div>
      </div>
    </CommunityPreviewNavigation>
  )
}

function MobileStatesShowcase() {
  return (
    <CommunityPreviewNavigation value={true}>
      <div
        data-alook="remote-bot-approval-mobile"
        className="min-h-screen w-full bg-background px-4 py-5 text-foreground"
      >
        <div className="flex w-full flex-col gap-4">
          <header className="flex flex-col gap-0.5">
            <h1 className="font-heading text-lg font-semibold tracking-tight text-foreground">
              Machines
            </h1>
            <p className="text-xs text-muted-foreground">Mobile 390px in-place states</p>
          </header>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>Idle</SectionLabel>
            <MachineCard
              machine={REMOTE_UNAPPROVED_MACHINE}
              verifiedOwnerRoot={VERIFIED_ROOT}
              canApproveRemoteBot
              onDelete={fn()}
              onReconnect={fn()}
              onRefresh={fn()}
              onStop={fn()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>Expanded command</SectionLabel>
            <MachineCard
              machine={{ ...REMOTE_UNAPPROVED_MACHINE, id: "cm_srv_build_01_m_wait" }}
              verifiedOwnerRoot={VERIFIED_ROOT}
              canApproveRemoteBot
              initialRemoteBotApproval={WAITING_STATE}
              onDelete={fn()}
              onReconnect={fn()}
              onRefresh={fn()}
              onStop={fn()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>Wrong code feedback</SectionLabel>
            <MachineCard
              machine={{ ...REMOTE_UNAPPROVED_MACHINE, id: "cm_srv_build_01_m_wrong" }}
              verifiedOwnerRoot={VERIFIED_ROOT}
              canApproveRemoteBot
              initialRemoteBotApproval={WRONG_CODE_WAITING_STATE}
              onDelete={fn()}
              onReconnect={fn()}
              onRefresh={fn()}
              onStop={fn()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>Outdated &amp; offline errors</SectionLabel>
            <div className="flex flex-col gap-3">
              <MachineCard
                machine={OUTDATED_REMOTE_MACHINE}
                verifiedOwnerRoot={VERIFIED_ROOT}
                canApproveRemoteBot
                initialRemoteBotApproval={{ phase: "error", kind: "machine_unsupported" }}
                onDelete={fn()}
                onReconnect={fn()}
                onRefresh={fn()}
                onStop={fn()}
              />
              <MachineCard
                machine={OFFLINE_ERROR_REMOTE_MACHINE}
                verifiedOwnerRoot={VERIFIED_ROOT}
                canApproveRemoteBot
                initialRemoteBotApproval={{ phase: "error", kind: "machine_offline" }}
                onDelete={fn()}
                onReconnect={fn()}
                onRefresh={fn()}
                onStop={fn()}
              />
            </div>
          </div>
        </div>
      </div>
    </CommunityPreviewNavigation>
  )
}

const meta: Meta = {
  title: "Web/Business/Remote Bot Approval",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
  beforeEach: () => {
    rememberActiveOwnerUserId("story-owner")
    setAccountProtectionEnabled("story-owner", true)
    setDesktopRole("story-owner", "main_computer")
    return () => {
      resetOwnerStubForTest()
    }
  },
}

export default meta
type Story = StoryObj

export const DesktopStatesLight: Story = {
  globals: { theme: "light" },
  render: () => <DesktopStatesShowcase />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      const cards = [...canvasElement.querySelectorAll('[data-shell="jewel-case"]')]
      await expect(cards.length).toBe(6)
      await expect(cards[0]!.querySelectorAll('[data-slot="alert"]').length).toBe(0)
      await expect(cards[3]!.querySelectorAll('[data-slot="alert"]').length).toBe(1)
      await expect(canvasElement.querySelectorAll('[data-remote-bot-approval] hr').length).toBe(0)
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
    })
  },
}

export const DesktopStatesDark: Story = {
  globals: { theme: "dark" },
  render: () => <DesktopStatesShowcase />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
      await expect(canvasElement.querySelectorAll('[data-remote-bot-approval]').length).toBe(4)
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
    })
  },
}

export const MobileStatesLight: Story = {
  globals: { theme: "light", viewport: { value: "mobile1" } },
  render: () => <MobileStatesShowcase />,
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await waitFor(async () => {
      await expect(canvasElement.querySelectorAll('[data-remote-bot-approval]').length).toBe(5)
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
    })
  },
}

export const MobileStatesDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile1" } },
  render: () => <MobileStatesShowcase />,
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
      await expect(canvasElement.querySelectorAll('[data-remote-bot-approval]').length).toBe(5)
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
    })
  },
}

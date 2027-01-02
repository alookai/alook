import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState, type ComponentProps } from "react"
import { expect, userEvent, waitFor } from "storybook/test"
import { AppSurface } from "@/components/ui/app-surface"
import { Button } from "@/components/ui/button"
import { TooltipProvider } from "@/components/ui/tooltip"
import { MachineCard } from "@/components/community/machines/machine-card"
import {
  DesktopApprovalPrompt,
  DeviceApprovalRequestDialog,
  DeviceProtectionHelpDialog,
} from "@/components/community/machines/trusted-devices-dialogs"
import { TrustedDevicesSection } from "@/components/community/machines/trusted-devices-section"
import { MainComputerSetupBannerView } from "@/components/community/shell/user-bar/main-computer-setup-banner"
import type {
  TrustedDeviceItem,
  TrustedDevicesViewerRole,
  VerifiedOwnerRoot,
} from "@/hooks/community/use-owner-security-inventory"
import type { MachineWithOptionalCapabilities } from "@/lib/community/bots/runtime-updates"

const meta: Meta = {
  title: "Web/Business/Trusted Devices",
  parameters: { layout: "fullscreen" },
}
export default meta

type Story = StoryObj

const SAMPLE_DEVICES: readonly TrustedDeviceItem[] = [
  {
    deviceKeyId: "k-iphone-01",
    deviceLabel: "Safari on iPhone",
    kind: "phone",
    lastUsedLabel: "Last used 2h ago",
  },
  {
    deviceKeyId: "k-ipad-02",
    deviceLabel: "Chrome on iPad",
    kind: "browser",
    lastUsedLabel: "Last used 3d ago",
    needsUpdate: true,
  },
]

function TrustedDevicesDemo({ viewerRole }: { viewerRole: TrustedDevicesViewerRole }) {
  const [devices, setDevices] = useState(SAMPLE_DEVICES)
  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-6">
      <TrustedDevicesSection
        primaryDevice={{ deviceLabel: "MacBook Pro", current: viewerRole === "main_computer" }}
        trustedDevices={devices}
        viewerRole={viewerRole}
        onRemoveDevice={(id) => setDevices((prev) => prev.filter((d) => d.deviceKeyId !== id))}
        onSwitchToThisComputer={() => {}}
      />
    </div>
  )
}

type OptInProps = {
  deviceLabel: string
  current: boolean
  viewerRole: TrustedDevicesViewerRole
  onEnableProtection?: () => void
}

function renderOptIn({ deviceLabel, current, viewerRole, onEnableProtection }: OptInProps) {
  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-6">
      <TrustedDevicesSection
        protectionEnabled={false}
        primaryDevice={{ deviceLabel, current }}
        trustedDevices={[]}
        viewerRole={viewerRole}
        onEnableProtection={onEnableProtection}
      />
    </div>
  )
}

type ApprovalOverrides = Partial<ComponentProps<typeof DeviceApprovalRequestDialog>> &
  Pick<ComponentProps<typeof DeviceApprovalRequestDialog>, "phase">

function renderApprovalDialog(overrides: ApprovalOverrides) {
  return (
    <DeviceApprovalRequestDialog
      open
      deviceName="Safari on iPhone"
      deviceKind="phone"
      mainComputerName="MacBook Pro"
      onSignOut={() => {}}
      {...overrides}
    />
  )
}

export const TrustedDevicesOptInDesktop: Story = {
  render: () => renderOptIn({
    deviceLabel: "MacBook Pro",
    current: true,
    viewerRole: "main_computer",
    onEnableProtection: () => {},
  }),
}

export const TrustedDevicesOptInMobile: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => renderOptIn({
    deviceLabel: "Your main computer",
    current: false,
    viewerRole: "mobile_or_web",
  }),
}

export const TrustedDevicesMainComputer: Story = {
  render: () => <TrustedDevicesDemo viewerRole="main_computer" />,
}

export const TrustedDevicesSecondaryDesktop: Story = {
  render: () => <TrustedDevicesDemo viewerRole="secondary_desktop" />,
}

export const TrustedDevicesMobile: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => <TrustedDevicesDemo viewerRole="mobile_or_web" />,
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    const prevFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = "125%"
    try {
      await waitFor(async () => {
        const badges = [...canvasElement.querySelectorAll<HTMLElement>('[data-slot="badge"][data-variant="ghost"]')]
        await expect(badges.length).toBeGreaterThanOrEqual(1)
        for (const badge of badges) {
          await expect(badge.scrollHeight).toBeLessThanOrEqual(badge.clientHeight)
        }
        const highlightedName = canvasElement.querySelector<HTMLElement>("p .font-medium.text-foreground")
        await expect(highlightedName).not.toBeNull()
        await expect(highlightedName!.textContent).toBe("MacBook Pro")
      })
    } finally {
      document.documentElement.style.fontSize = prevFontSize
    }
  },
}

export const TrustedDevicesMobileJa: Story = {
  globals: { viewport: { value: "mobile1" } },
  beforeEach: () => {
    const target = globalThis as { __ALOOK_LOCALE__?: string }
    const previous = target.__ALOOK_LOCALE__
    target.__ALOOK_LOCALE__ = "ja"
    return () => {
      if (previous === undefined) delete target.__ALOOK_LOCALE__
      else target.__ALOOK_LOCALE__ = previous
    }
  },
  render: () => <TrustedDevicesDemo viewerRole="main_computer" />,
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    const prevFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = "125%"
    try {
      await waitFor(async () => {
        await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
          document.documentElement.clientWidth,
        )
        const card = canvasElement.querySelector<HTMLElement>('[data-shell="jewel-case"]')
        await expect(card).not.toBeNull()
        const primaryRow = card!.querySelector<HTMLElement>(".rounded-xl")
        await expect(primaryRow).not.toBeNull()
        const subtitle = primaryRow!.querySelector<HTMLElement>("div.text-muted-foreground > span.truncate")
        await expect(subtitle).not.toBeNull()
        await expect(getComputedStyle(subtitle!).display).toBe("block")
        await expect(card!.scrollWidth).toBeLessThanOrEqual(card!.clientWidth)
        await expect(primaryRow!.scrollWidth).toBeLessThanOrEqual(primaryRow!.clientWidth)
        const subtitleParent = subtitle!.parentElement
        await expect(subtitleParent).not.toBeNull()
        await expect(subtitleParent!.scrollWidth).toBeLessThanOrEqual(subtitleParent!.clientWidth)
        await expect(subtitle!.getBoundingClientRect().right).toBeLessThanOrEqual(
          primaryRow!.getBoundingClientRect().right + 1,
        )
        const title = [...primaryRow!.querySelectorAll<HTMLElement>("span")]
          .find((el) => el.childElementCount === 0 && el.textContent?.trim() === "MacBook Pro")
        await expect(title).not.toBeUndefined()
        await expect(title!.getBoundingClientRect().width).toBeGreaterThanOrEqual(60)
      })
    } finally {
      document.documentElement.style.fontSize = prevFontSize
    }
  },
}

export const MobileWaiting: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => renderApprovalDialog({ phase: "waiting" }),
}

export const MobileEnterCode: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => renderApprovalDialog({ phase: "enter_code", onSubmitCode: () => {} }),
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    const prevFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = "125%"
    try {
      await waitFor(async () => {
        const dlg = document.querySelector<HTMLElement>('[data-testid="device-verification-blocking-dialog"]')
        await expect(dlg).not.toBeNull()
        await expect(dlg!.scrollWidth - dlg!.clientWidth).toBeLessThanOrEqual(0)
        const footerBtns = [...dlg!.querySelectorAll<HTMLElement>('[data-slot="dialog-footer"] button')]
        await expect(footerBtns.length).toBeGreaterThanOrEqual(3)
        const b1 = footerBtns[footerBtns.length - 2]!.getBoundingClientRect()
        const b2 = footerBtns[footerBtns.length - 1]!.getBoundingClientRect()
        await expect(Math.abs((b1.top + b1.height / 2) - (b2.top + b2.height / 2))).toBeLessThan(12)
      })
    } finally {
      document.documentElement.style.fontSize = prevFontSize
    }
  },
}

export const MobileEnterCodeError: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => renderApprovalDialog({
    phase: "enter_code",
    codeError: "Incorrect code. 2 tries left.",
    onSubmitCode: () => {},
  }),
}

export const MobileCodeFailed: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => renderApprovalDialog({
    phase: "code_failed",
    failureReason: "too_many_attempts",
    onRetry: () => {},
  }),
}

export const DesktopShowCode: Story = {
  render: () => (
    <DesktopApprovalPrompt
      open
      deviceLabel="Safari on iPhone"
      code="482917"
      onCancel={() => {}}
    />
  ),
}

export const MobileDesktopOffline: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => renderApprovalDialog({ phase: "desktop_offline", onRetry: () => {} }),
}

export const DesktopSecondaryBlocking: Story = {
  render: () => renderApprovalDialog({
    phase: "confirm",
    deviceName: "Mac",
    deviceKind: "computer",
    onRequestApproval: () => {},
    onSwitchToThisComputer: () => {},
  }),
}

export const DesktopReplaceMainComputerConfirm: Story = {
  render: () => renderApprovalDialog({
    phase: "confirm",
    deviceName: "Mac",
    deviceKind: "computer",
    defaultConfirmingReplace: true,
    onRequestApproval: () => {},
    onSwitchToThisComputer: () => {},
  }),
}

export const MobileLostMainComputer: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => renderApprovalDialog({
    phase: "confirm",
    defaultConfirmingReplace: true,
    onRequestApproval: () => {},
  }),
}

function HelpDialogPreview() {
  const [open, setOpen] = useState(true)
  return (
    <div className="p-6">
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        How device protection works
      </Button>
      <DeviceProtectionHelpDialog open={open} onOpenChange={setOpen} />
    </div>
  )
}

export const HelpDialog: Story = {
  render: () => <HelpDialogPreview />,
}

export const SidebarSetupMainComputerWarning: Story = {
  render: () => (
    <TooltipProvider>
      <div className="flex w-16 flex-col items-center bg-sidebar py-4">
        <MainComputerSetupBannerView onOpenTrustedDevices={() => {}} />
      </div>
    </TooltipProvider>
  ),
}

const MISMATCHED_MACHINE: MachineWithOptionalCapabilities = {
  id: "cm_studio_linux_01",
  displayName: "Studio Linux Box",
  hostname: "studio-linux.local",
  platform: "linux",
  arch: "x64",
  osRelease: "6.8.0",
  daemonVersion: "27.1.101",
  status: "online",
  lastSeenAt: new Date(Date.now() - 60_000).toISOString(),
  availableRuntimes: [
    { id: "claude", version: "1.0.5", status: "healthy", installMethod: "native", updateCapability: "supported" },
    { id: "codex-cli", version: "0.130.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
  ],
  ownerSecurity: {
    ownerSig: true,
    ownerSigEnforced: true,
    ownerMsgSig: true,
    pinnedRootKeyId: "OLDROOTKEYID1234567890",
  },
  createdAt: new Date(Date.now() - 14 * 86_400_000).toISOString(),
  updatedAt: new Date(Date.now() - 60_000).toISOString(),
}

const CURRENT_VERIFIED_ROOT: VerifiedOwnerRoot = {
  rootKeyId: "NEWROOTKEYID0987654321",
  rootPubKey: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk012345",
}

function MachineRebindPreview({ verifiedOwnerRoot }: { verifiedOwnerRoot: VerifiedOwnerRoot | null }) {
  return (
    <TooltipProvider>
      <AppSurface className="min-h-screen w-full p-4 sm:p-6">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-3">
          <MachineCard
            machine={MISMATCHED_MACHINE}
            verifiedOwnerRoot={verifiedOwnerRoot}
            onDelete={() => {}}
            onReconnect={() => {}}
            onRefresh={() => {}}
            onStop={() => {}}
          />
        </div>
      </AppSurface>
    </TooltipProvider>
  )
}

export const MachineRootMismatchBefore: Story = {
  render: () => <MachineRebindPreview verifiedOwnerRoot={null} />,
}

export const MachineRootMismatchAfter: Story = {
  render: () => <MachineRebindPreview verifiedOwnerRoot={CURRENT_VERIFIED_ROOT} />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      const alert = canvasElement.querySelector<HTMLElement>('[data-slot="alert"]')
      await expect(alert).not.toBeNull()
      await expect(alert!.textContent).toContain("Bots here can't reply yet")
    })
    const btn = canvasElement.querySelector<HTMLButtonElement>('[data-slot="alert"] button')
    await expect(btn).not.toBeNull()
    const origClip = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => {} },
    })
    try {
      await userEvent.click(btn!)
      await waitFor(async () => {
        await expect(btn!.textContent).toContain("Copied")
      })
    } finally {
      if (origClip) Object.defineProperty(navigator, "clipboard", origClip)
      else Reflect.deleteProperty(navigator, "clipboard")
    }
  },
}

export const MobileMachineRootMismatchAfter: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => <MachineRebindPreview verifiedOwnerRoot={CURRENT_VERIFIED_ROOT} />,
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await waitFor(async () => {
      const card = canvasElement.querySelector<HTMLElement>('[data-shell="jewel-case"]')
      const alert = canvasElement.querySelector<HTMLElement>('[data-slot="alert"]')
      await expect(card).not.toBeNull()
      await expect(alert).not.toBeNull()
      await expect(card!.scrollWidth - card!.clientWidth).toBeLessThanOrEqual(0)
      await expect(alert!.scrollWidth - alert!.clientWidth).toBeLessThanOrEqual(0)
    })
  },
}

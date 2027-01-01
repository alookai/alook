import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState, type ComponentProps } from "react"
import { expect, waitFor } from "storybook/test"
import { Button } from "@/components/ui/button"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  DesktopApprovalPrompt,
  DeviceApprovalRequestDialog,
  DeviceProtectionHelpDialog,
} from "@/components/community/machines/trusted-devices-dialogs"
import { TrustedDevicesSection } from "@/components/community/machines/trusted-devices-section"
import { MainComputerSetupBannerView } from "@/components/community/shell/user-bar/main-computer-setup-banner"
import type { TrustedDeviceItem, TrustedDevicesViewerRole } from "@/hooks/community/use-owner-security-inventory"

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

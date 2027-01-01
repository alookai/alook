"use client"

import {
  DesktopApprovalPrompt,
  DeviceApprovalRequestDialog,
} from "@/components/community/machines/trusted-devices-dialogs"
import { useOwnerDeviceAuthHost } from "@/hooks/community/use-owner-device-auth-host"
import { detectDeviceLabel } from "@/hooks/community/use-owner-security-inventory"
import type { OwnerAuthRequiredEvent } from "@/lib/owner-auth/egress-stub"
import { ThemeScopeProvider, useShellThemeScope } from "@/lib/theme/theme-scope"

export function OwnerDeviceAuthHost({
  viewerId,
  initialAuthEvent,
  onlineAccount = true,
}: {
  viewerId: string | null | undefined
  initialAuthEvent?: OwnerAuthRequiredEvent | null
  onlineAccount?: boolean
}) {
  const shellScope = useShellThemeScope()
  const host = useOwnerDeviceAuthHost(viewerId, initialAuthEvent, onlineAccount)
  if (!host.requester && !host.desktopPrompt) return null

  return (
    <ThemeScopeProvider scope={shellScope} mountPortalHost>
      {host.requester ? (
        <DeviceApprovalRequestDialog
          open
          phase={host.requester.phase}
          deviceName={detectDeviceLabel()}
          mainComputerName={host.requester.mainComputerName}
          codeError={host.requester.codeError}
          failureReason={host.requester.failureReason}
          connecting={!host.canRequestApproval}
          submittingCode={host.requester.submittingCode}
          signingOut={host.signingOut}
          switchingComputer={host.switchingComputer}
          onRequestApproval={() => host.startApprovalRequest(false)}
          onSubmitCode={host.submitPairingCode}
          onRetry={() => host.startApprovalRequest(true)}
          onUpdateApp={host.handleUpdateApp}
          onSignOut={host.handleSignOut}
          onSwitchToThisComputer={host.handleSwitchToThisComputer}
        />
      ) : null}
      {host.desktopPrompt ? (
        <DesktopApprovalPrompt
          open
          deviceLabel={host.desktopPrompt.deviceLabel}
          code={host.desktopPrompt.code}
          onCancel={host.handleDesktopCancel}
        />
      ) : null}
    </ThemeScopeProvider>
  )
}

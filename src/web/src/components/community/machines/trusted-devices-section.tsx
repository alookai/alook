"use client"

import { useState } from "react"
import * as m from "#paraglide/messages"
import { HelpCircle, RefreshCw, Shield } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import {
  useOwnerSecurityInventory,
  type TrustedDeviceItem,
  type TrustedDevicesViewerRole,
} from "@/hooks/community/use-owner-security-inventory"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { emitOwnerAuthRequired } from "@/lib/owner-auth/egress-stub"
import {
  clearOwnerSecurityBlocks,
  navigateToOwnerSecurityBlockTarget,
  useOwnerSecurityBlocks,
  useOwnerSecurityBlocksSync,
} from "@/lib/owner-auth/security-blocks"
import { cn } from "@/lib/utils"
import { useCommunityWsStore } from "@/stores/community/ws"
import {
  DeviceProtectionHelpDialog,
  DeviceRow,
  renderHighlightedEntity,
} from "./trusted-devices-dialogs"
import {
  RecentSecurityBlocksSection,
  SecurityBlockDetailsDialog,
  type OwnerSecurityBlockItem,
} from "./owner-security-block-alerts"

const ICON_TONES = {
  online: "bg-status-online/14 text-approval-pass dark:text-status-online",
  secondary: "bg-secondary text-muted-foreground",
} as const

export function TrustedDevicesTab({ enabled }: { enabled: boolean }) {
  const viewerId = useCommunityWsStore((state) => state.profileViewerId)
  const ownerSecurity = useOwnerSecurityInventory({ enabled, viewerId })
  const securityBlocks = useOwnerSecurityBlocks()
  const registry = useOptionalCommunityDbRegistry()
  const [detailItem, setDetailItem] = useState<OwnerSecurityBlockItem | null>(null)

  useOwnerSecurityBlocksSync({ enabled, viewerId })

  const triggerReapproval = () => {
    setDetailItem(null)
    emitOwnerAuthRequired({
      kind: "control",
      scope: "security_block_reapproval",
      pathname: "/api/community/owner-security/blocks/clear",
    })
  }

  const approveAction = ownerSecurity.viewerRole === "main_computer" ? undefined : triggerReapproval

  return (
    <>
      <TrustedDevicesSection
        {...ownerSecurity}
        securityBlocks={securityBlocks}
        onClearSecurityBlocks={() => { void clearOwnerSecurityBlocks() }}
        onJumpToSecurityBlock={(item) => {
          const uiHandlers = registry?.runtime.ui.get().uiHandlers ?? {}
          void navigateToOwnerSecurityBlockTarget({ item, registry, uiHandlers, viewerId })
        }}
        onApproveSecurityBlockDevice={approveAction}
        onViewSecurityBlockDetails={setDetailItem}
        onOpenHowItWorks={() =>
          trackAnalyticsEvent({
            kind: "interaction",
            name: "owner_security.help_open",
            surface: "privacy",
          })
        }
      />
      <SecurityBlockDetailsDialog
        open={Boolean(detailItem)}
        onOpenChange={(open) => { if (!open) setDetailItem(null) }}
        item={detailItem}
        onApproveDevice={approveAction}
      />
    </>
  )
}

export function TrustedDevicesSection({
  primaryDevice,
  trustedDevices,
  viewerRole = "main_computer",
  protectionEnabled = true,
  loading = false,
  error = null,
  onRetry,
  enabling = false,
  removing = false,
  switchingComputer = false,
  onEnableProtection,
  onRemoveDevice,
  onSwitchToThisComputer,
  onOpenHowItWorks,
  securityBlocks,
  defaultExpandedSecurityBlockId,
  onClearSecurityBlocks,
  onJumpToSecurityBlock,
  onApproveSecurityBlockDevice,
  onViewSecurityBlockDetails,
}: {
  primaryDevice: { readonly deviceLabel: string; readonly current?: boolean }
  trustedDevices: readonly TrustedDeviceItem[]
  viewerRole?: TrustedDevicesViewerRole
  protectionEnabled?: boolean
  loading?: boolean
  error?: string | null
  onRetry?: () => void
  enabling?: boolean
  removing?: boolean
  switchingComputer?: boolean
  onEnableProtection?: () => void
  onRemoveDevice?: (id: string) => void
  onSwitchToThisComputer?: () => void
  onOpenHowItWorks?: () => void
  securityBlocks?: readonly OwnerSecurityBlockItem[]
  defaultExpandedSecurityBlockId?: string
  onClearSecurityBlocks?: () => void
  onJumpToSecurityBlock?: (item: OwnerSecurityBlockItem) => void
  onApproveSecurityBlockDevice?: (item: OwnerSecurityBlockItem) => void
  onViewSecurityBlockDetails?: (item: OwnerSecurityBlockItem) => void
}) {
  const [helpOpen, setHelpOpen] = useState(false)
  const isMain = viewerRole === "main_computer"
  const primarySubtitle =
    isMain || primaryDevice.current
      ? m.community_machines_trusted_primary_this()
      : m.community_machines_trusted_primary_sub()

  const section = (
    <section aria-labelledby="trusted-devices-heading" className="flex flex-col gap-3">
      <header className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-2">
          <h2 id="trusted-devices-heading" className="text-base font-medium text-foreground">
            {m.community_machines_tab_trusted()}
          </h2>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip={m.community_machines_protection_help_aria()}
            aria-label={m.community_machines_protection_help_aria()}
            className="text-muted-foreground hover:text-foreground"
            onClick={() => {
              onOpenHowItWorks?.()
              setHelpOpen(true)
            }}
          >
            <HelpCircle className="size-4" />
          </IconButton>
        </div>
        <p className="text-sm text-muted-foreground">{m.community_machines_trusted_desc()}</p>
      </header>

      <Card data-shell="jewel-case" className="@container flex flex-col gap-3 p-4">
        {loading ? (
          <div
            key="loading"
            role="status"
            aria-label={m.community_machines_trusted_loading_aria()}
            className="flex flex-col gap-2"
          >
            <Skeleton className="h-15 w-full rounded-xl" />
            <Skeleton className="h-14 w-full rounded-xl" />
          </div>
        ) : error ? (
          <div key="error" role="alert" className="flex flex-col items-center gap-3 py-6 text-center">
            <p className="text-sm text-muted-foreground">{error}</p>
            {onRetry ? (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={onRetry}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>{m.common_action_try_again()}</span>
              </Button>
            ) : null}
          </div>
        ) : !protectionEnabled ? (
          <div key="protection-off" className="flex flex-col gap-4 px-1 py-1">
            <DeviceRow
              wrap
              iconTone={ICON_TONES.secondary}
              icon={<Shield className="size-4.5" aria-hidden="true" />}
              bold
              title={m.community_machines_trusted_off_title()}
              subtitle={
                onEnableProtection
                  ? m.community_machines_trusted_off_desc_desktop()
                  : m.community_machines_trusted_off_desc_web()
              }
            />
            {onEnableProtection ? (
              <div className="flex justify-start sm:pl-12">
                <Button
                  type="button"
                  loading={enabling}
                  loadingText={m.community_machines_trusted_enable_busy()}
                  className="w-full sm:w-auto"
                  onClick={onEnableProtection}
                >
                  {m.community_machines_trusted_enable_action()}
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <DeviceRow
                className="rounded-xl bg-muted/40 px-3.5 py-3"
                iconTone={ICON_TONES.online}
                kind="computer"
                title={primaryDevice.deviceLabel}
                subtitle={<span className="truncate">{primarySubtitle}</span>}
                badges={
                  <Badge
                    variant="ghost"
                    className="bg-status-online/14 text-approval-pass dark:text-status-online"
                  >
                    <Shield aria-hidden="true" />
                    {m.community_machines_trusted_badge_main()}
                  </Badge>
                }
              />

              {trustedDevices.length > 0 ? (
                <ul className="flex flex-col gap-1" aria-label={m.community_machines_trusted_approved_aria()}>
                  {trustedDevices.map((device) => (
                    <li key={device.deviceKeyId}>
                      <DeviceRow
                        className="rounded-xl px-3.5 py-2.5 transition-colors hover:bg-muted/35"
                        iconTone={ICON_TONES.secondary}
                        kind={device.kind}
                        title={device.deviceLabel}
                        badges={
                          device.current ? (
                            <Badge variant="secondary" className="text-muted-foreground">
                              {m.community_machines_trusted_badge_this()}
                            </Badge>
                          ) : null
                        }
                        subtitle={
                          <div className={cn(
                            "flex min-w-0 flex-col items-start gap-1",
                            "@sm:flex-row @sm:items-center @sm:gap-2",
                          )}>
                            <span className="whitespace-nowrap tabular-nums">{device.lastUsedLabel}</span>
                            {device.needsUpdate ? (
                              <Badge variant="ghost" className="bg-warning/14 text-warning">
                                {m.community_machines_trusted_badge_update()}
                              </Badge>
                            ) : null}
                          </div>
                        }
                        trailing={
                          isMain ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={removing}
                              onClick={() => onRemoveDevice?.(device.deviceKeyId)}
                              className="h-9 shrink-0 px-3 text-muted-foreground hover:text-destructive @sm:h-8"
                            >
                              {m.common_action_remove()}
                            </Button>
                          ) : null
                        }
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-3.5 py-2 text-xs text-muted-foreground">
                  {m.community_machines_trusted_empty()}
                </p>
              )}
            </div>

            {!isMain ? (
              <p className="min-w-0 wrap-break-word px-3.5 pt-1 text-xs leading-relaxed text-muted-foreground">
                {renderHighlightedEntity(
                  m.community_machines_trusted_managed_on({ computer: "\u0000" }),
                  primaryDevice.deviceLabel,
                )}
              </p>
            ) : null}

            {viewerRole === "secondary_desktop" ? (
              <div className={cn(
                "flex flex-col gap-3 rounded-xl bg-muted/35 px-3.5 py-3",
                "@sm:flex-row @sm:items-center @sm:justify-between @sm:gap-4",
              )}>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm font-medium text-foreground">
                    {m.community_machines_trusted_switch_title()}
                  </span>
                  <p className="min-w-0 wrap-break-word text-xs leading-relaxed text-muted-foreground">
                    {renderHighlightedEntity(
                      m.community_machines_trusted_switch_desc({ computer: "\u0000" }),
                      primaryDevice.deviceLabel,
                    )}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  loading={switchingComputer}
                  loadingText={m.community_machines_trusted_switch_busy()}
                  className="w-full shrink-0 text-muted-foreground hover:text-destructive @sm:w-auto"
                  onClick={() => onSwitchToThisComputer?.()}
                >
                  {m.community_machines_trusted_switch_action()}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </Card>

      <DeviceProtectionHelpDialog open={helpOpen} onOpenChange={setHelpOpen} />
    </section>
  )

  if (!securityBlocks?.length) return section

  return (
    <div className="flex flex-col gap-8">
      {section}
      <RecentSecurityBlocksSection
        blocks={securityBlocks}
        defaultExpandedEventId={defaultExpandedSecurityBlockId}
        onClear={onClearSecurityBlocks}
        onJump={onJumpToSecurityBlock}
        onApproveDevice={onApproveSecurityBlockDevice}
        onViewDetails={onViewSecurityBlockDetails}
      />
    </div>
  )
}

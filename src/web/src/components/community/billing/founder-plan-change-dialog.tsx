"use client"

import type { BillingSummary } from "@alook/shared"
import { common_state_opening } from "#paraglide/messages/common_state_opening"
import {
  community_billing_continue_checkout,
} from "#paraglide/messages/community_billing_continue_checkout"
import { community_billing_founder_keep } from "#paraglide/messages/community_billing_founder_keep"
import { community_billing_founder_leave_desc } from "#paraglide/messages/community_billing_founder_leave_desc"
import { community_billing_founder_leave_title } from "#paraglide/messages/community_billing_founder_leave_title"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"

export function FounderPlanChangeDialog({ offer, busy, confirmDisabled = false, onCancel, onConfirm }: {
  offer: BillingSummary["offers"][number] | null
  busy: boolean
  confirmDisabled?: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <ConfirmDialog
      open={offer !== null}
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
      title={community_billing_founder_leave_title({ plan: offer?.plan.displayName ?? "" })}
      description={community_billing_founder_leave_desc()}
      cancelLabel={community_billing_founder_keep()}
      confirmLabel={community_billing_continue_checkout()}
      loadingLabel={common_state_opening()}
      confirmVariant="default"
      loading={busy}
      confirmDisabled={confirmDisabled}
      showLoadingSpinner={false}
      onConfirm={onConfirm}
    />
  )
}

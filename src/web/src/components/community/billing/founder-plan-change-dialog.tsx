"use client"

import type { BillingSummary } from "@alook/shared"
import { common_state_opening } from "#paraglide/messages/common_state_opening"
import {
  community_billing_continue_checkout,
} from "#paraglide/messages/community_billing_continue_checkout"
import { community_billing_founder_keep } from "#paraglide/messages/community_billing_founder_keep"
import { community_billing_founder_leave_desc } from "#paraglide/messages/community_billing_founder_leave_desc"
import { community_billing_founder_leave_title } from "#paraglide/messages/community_billing_founder_leave_title"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"

export function FounderPlanChangeDialog({ offer, busy, confirmDisabled = false, onCancel, onConfirm }: {
  offer: BillingSummary["offers"][number] | null
  busy: boolean
  confirmDisabled?: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return <Dialog open={offer !== null} onOpenChange={(open) => { if (!open && !busy) onCancel() }}>
    <DialogContent className="sm:max-w-md" showCloseButton={!busy}>
      <DialogHeader>
        <DialogTitle>
          {community_billing_founder_leave_title({ plan: offer?.plan.displayName ?? "" })}
        </DialogTitle>
        <DialogDescription>{community_billing_founder_leave_desc()}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onCancel}>
          {community_billing_founder_keep()}
        </Button>
        <Button disabled={busy || confirmDisabled} onClick={onConfirm}>
          <span>{busy ? common_state_opening() : community_billing_continue_checkout()}</span>
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

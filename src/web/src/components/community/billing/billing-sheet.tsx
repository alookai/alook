"use client"


import { community_billing_active_bots_suffix } from "#paraglide/messages/community_billing_active_bots_suffix"
import { community_billing_available_plans_aria } from "#paraglide/messages/community_billing_available_plans_aria"
import { community_billing_cancel_at_notice } from "#paraglide/messages/community_billing_cancel_at_notice"
import { community_billing_contact_aria } from "#paraglide/messages/community_billing_contact_aria"
import { community_billing_current_badge } from "#paraglide/messages/community_billing_current_badge"
import { community_billing_current_period_ends } from "#paraglide/messages/community_billing_current_period_ends"
import { community_billing_keep_current_plan } from "#paraglide/messages/community_billing_keep_current_plan"
import { community_billing_loading_aria } from "#paraglide/messages/community_billing_loading_aria"
import { community_billing_loading_plans } from "#paraglide/messages/community_billing_loading_plans"
import { community_billing_loading_plans_aria } from "#paraglide/messages/community_billing_loading_plans_aria"
import { community_billing_manage } from "#paraglide/messages/community_billing_manage"
import { community_billing_offer_stub_bots } from "#paraglide/messages/community_billing_offer_stub_bots"
import { community_billing_past_due_notice } from "#paraglide/messages/community_billing_past_due_notice"
import { community_billing_permanent_access } from "#paraglide/messages/community_billing_permanent_access"
import { community_billing_plans_unavailable } from "#paraglide/messages/community_billing_plans_unavailable"
import { community_billing_questions_prompt } from "#paraglide/messages/community_billing_questions_prompt"
import { community_billing_scheduled_change } from "#paraglide/messages/community_billing_scheduled_change"
import { pricing_action_current_plan } from "#paraglide/messages/pricing_action_current_plan"
import { pricing_contact_link } from "#paraglide/messages/pricing_contact_link"
import { pricing_limit_prefix } from "#paraglide/messages/pricing_limit_prefix"
import { captureAnalyticsOwner } from "@/lib/analytics-owner"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { FounderPlanChangeDialog } from "./founder-plan-change-dialog"
import { ExternalLink, RefreshCw } from "@/components/icons/lucide"
import { Alert } from "@/components/ui/alert"
import { getErrorMessage } from "@/lib/api/client"
import type { BillingSummary } from "@alook/shared"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { buildCapacityLimitCopy, CapacityLimitFooterActions, PlanUpgradeTierList, type CapacityLimitDialogProps } from "./plan-upgrade-prompts"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import type { BillingController } from "@/hooks/community/use-billing"
import { PlanBotDots } from "@/components/pricing/plan-bot-dots"
import styles from "./billing-plan.module.css"
import { tid } from "@/lib/community/testids"
import { toAnalyticsCurrentPlan, toAnalyticsPlanId, trackPricingCtaClick } from "@/lib/analytics"
import { trackPaywallUpgradeClick, useTrackPaywallHit } from "@/hooks/community/use-analytics-timer"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"

function formatOffer(offer: BillingSummary["offers"][number]) {
  const currency = offer.currency.toUpperCase()
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
  const amount = new Intl.NumberFormat(undefined, { style: "currency", currency }).format(offer.unitAmount / 10 ** digits)
  const period = offer.intervalCount === 1 ? offer.interval : `${offer.intervalCount} ${offer.interval}s`
  return `${amount} ${currency} / ${period}`
}

function dateLabel(value: string) {
  return new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" }).format(new Date(value))
}

export function BillingContent({ billing }: { billing: BillingController }) {
  const registry = useOptionalCommunityDbRegistry()
  const [founderOfferId, setFounderOfferId] = useAtom(useCreateAtom<string | null>(null))
  const setFounderOffer = (offer: BillingSummary["offers"][number] | null) => setFounderOfferId(offer?.priceId ?? null)
  const summary = billing.data
  const currentRead = billing.isCurrentRead()
  const founderOffer = summary?.offers.find((offer) => offer.priceId === founderOfferId) ?? null
  const subscription = summary?.isFounder ? null : summary?.subscription
  const currentOffer = summary?.offers.find((offer) => offer.plan.id === summary.plan.id)
  const checkoutPending = billing.returnFrom === "checkout" && (summary?.isFounder || !subscription || subscription.plan.id !== summary?.plan.id)
  const errorMessage = billing.actionError
    ?? (billing.isError ? getErrorMessage(billing.error, "Couldn't refresh your plan.") : null)
  const chooseOffer = (offer: BillingSummary["offers"][number]) => {
    if (!summary || !billing.isCurrentRead()) return
    const planId = toAnalyticsPlanId(offer.plan.id)
    if (planId && planId !== "free") {
      const params = {
        plan_id: planId,
        cta_action: "choose_plan",
        auth_state: "signed_in",
        current_plan: toAnalyticsCurrentPlan(summary.plan.id, summary.isFounder),
        entry_point: "billing_sheet",
      } as const
      if (registry) void trackPricingCtaClick(params, captureAnalyticsOwner(registry.runtime.lifecycle))
      else void trackPricingCtaClick(params)
    }
    if (summary.isFounder) setFounderOffer(offer)
    else void (subscription ? billing.portal(offer.priceId) : billing.checkout(offer.priceId, false, "billing_sheet"))
  }

  return <div className={styles.content} data-testid={tid.billingSheet}>
    <section className="pb-2" aria-label={pricing_action_current_plan()}>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          {billing.isPending && (
            <Skeleton className="h-14 w-36" aria-label={community_billing_loading_aria()} />
          )}
          {summary && <div className="flex flex-wrap items-start gap-2">
            <h2 className={styles.currentName}>{summary.isFounder ? "Founder" : summary.plan.displayName}</h2>
            <Badge variant="secondary" className="mt-1 rounded-md text-muted-foreground">
              {community_billing_current_badge()}
            </Badge>
          </div>}
        </div>
        <IconButton variant="ghost" size="icon-sm" className="size-11 shrink-0 text-muted-foreground sm:size-8" onClick={billing.refresh} disabled={billing.isFetching} tooltip="Refresh status" data-testid={tid.billingRefresh}>
          <RefreshCw className={`size-4 ${billing.isFetching ? "animate-spin motion-reduce:animate-none" : ""}`} />
        </IconButton>
      </div>
      {summary && <>
        {(summary.isFounder || currentOffer || subscription) && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            {summary.isFounder ? (
              <p className="text-sm text-muted-foreground">
                {community_billing_permanent_access({ plan: summary.plan.displayName })}
              </p>
            ) : currentOffer && (
              <p className="text-sm text-muted-foreground">{formatOffer(currentOffer)}</p>
            )}
            {subscription && !summary.isFounder && (
              <Button
                variant="outline"
                onClick={() => void billing.portal()}
                disabled={billing.isBusy || !currentRead}
                data-testid={tid.billingPortal}
              >
                {community_billing_manage()}
                <ExternalLink className="size-3.5" />
              </Button>
            )}
          </div>
        )}
        {(subscription?.scheduledChange
          || subscription?.cancelAt
          || subscription?.currentPeriodEnd
          || subscription?.status === "past_due") && (
          <div className="mt-5 flex flex-col gap-3 rounded-xl bg-muted/35 p-3.5 text-sm">
          {subscription?.scheduledChange && <div className="flex flex-wrap items-center justify-between gap-3">
            <p>
              {community_billing_scheduled_change({
                plan: subscription.scheduledChange.plan.displayName,
                date: dateLabel(subscription.scheduledChange.effectiveAt),
              })}
            </p>
            {!summary.isFounder && (
              <Button
                variant="outline"
                size="sm"
                loading={billing.isCancelingChange}
                loadingText="Keeping current plan…"
                onClick={() => void billing.cancelChange()}
                disabled={billing.isBusy || !currentRead}
                data-testid={tid.billingCancelChange}
              >
                <span>{community_billing_keep_current_plan()}</span>
              </Button>
            )}
          </div>}
          {subscription?.cancelAt && (
            <p>{community_billing_cancel_at_notice({ date: dateLabel(subscription.cancelAt) })}</p>
          )}
          {subscription && !subscription.cancelAt && !subscription.scheduledChange && subscription.currentPeriodEnd && (
            <p className="text-muted-foreground">
              {community_billing_current_period_ends({ date: dateLabel(subscription.currentPeriodEnd) })}
            </p>
          )}
          {subscription?.status === "past_due" && <p>{community_billing_past_due_notice()}</p>}
        </div>
        )}
      </>}
      <p className="mt-4 text-sm text-muted-foreground">
        {community_billing_questions_prompt()}{" "}
        <a
          href="/contact"
          target="_blank"
          rel="noopener noreferrer"
          aria-label={community_billing_contact_aria()}
          onClick={(event) => { void handleMessageExternalLinkClick(event, event.currentTarget.href) }}
          className={
            "inline-flex min-h-11 items-center gap-1 rounded-sm text-foreground "
            + "underline underline-offset-4 focus-visible:outline-2 "
            + "focus-visible:outline-offset-4 focus-visible:outline-ring"
          }
        >
          {pricing_contact_link()}
          <ExternalLink className="size-3.5" aria-hidden="true" />
        </a>
      </p>
    </section>
    {errorMessage && (
      <Alert
        variant="error"
        action={billing.isError ? (
          <Button
            variant="outline"
            size="sm"
            loading={billing.isFetching}
            loadingText="Retrying…"
            onClick={billing.refresh}
          >
            <span>Try again</span>
          </Button>
        ) : undefined}
      >
        {errorMessage}
      </Alert>
    )}
    {billing.returnFrom && <p role="status" className="text-sm text-muted-foreground">
      {billing.returnFrom === "cancel" ? "Checkout closed. Your current plan is shown above." : checkoutPending ? billing.polling ? "Waiting for payment confirmation. Your current access stays in place." : "Payment confirmation hasn't arrived yet. Refresh status to check again." : billing.polling ? "Refreshing your plan and billing status…" : "Your current plan is shown above. Refresh status to check for further changes."}
    </p>}
    {billing.isPending && !summary && (
      <SkeletonGroup
        role="status"
        aria-busy="true"
        aria-label={community_billing_loading_plans_aria()}
        data-slot="billing-plans-skeleton"
        className="flex flex-col gap-4"
      >
        <span className="sr-only">{community_billing_loading_plans()}</span>
        <Skeleton className="h-6 w-28" />
        <div className={styles.offers}>
          {[0, 1].map((idx) => (
            <div
              key={idx}
              className="flex flex-col gap-5 rounded-xl border bg-muted/30 px-6 pt-8 pb-5"
            >
              <div className="flex flex-col gap-2">
                <Skeleton className="h-9 w-28" />
                <Skeleton className="h-5 w-36" />
              </div>
              <div className="flex flex-col gap-2">
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-4 w-40" />
              </div>
              <Skeleton className="mt-auto h-11 w-full rounded-lg" />
              <div className="flex items-center justify-between gap-2 pt-3">
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-6 w-20" />
              </div>
            </div>
          ))}
        </div>
      </SkeletonGroup>
    )}
    {summary && <section className="flex flex-col gap-4" aria-label={community_billing_available_plans_aria()}>
      <h2 className="text-base font-medium">{subscription ? "Change plan" : "Choose a plan"}</h2>
      {summary.offers.length === 0 && (
        <p className="text-sm text-muted-foreground">{community_billing_plans_unavailable()}</p>
      )}
      <div className={styles.offers}>
        {summary.offers.map((offer) => {
          const isCurrent = Boolean(subscription && offer.plan.id === summary.plan.id)
          const isScheduled = subscription?.scheduledChange?.plan.id === offer.plan.id
          return <div key={offer.priceId} className={`${styles.offerSlot} stagger-fade`}>
            <article className={`${styles.offer} ${offer.plan.id === "house" ? styles.house : styles.studio}`}>
              <div className="flex flex-col gap-2">
                <h3 className={styles.name}>{offer.plan.displayName}</h3>
                <p className={styles.price}>{formatOffer(offer)}</p>
              </div>
              <div className="flex flex-col gap-2">
                <p className={styles.limit}>
                  {pricing_limit_prefix()}
                  <strong>{offer.botLimit}</strong>{" "}
                  {community_billing_active_bots_suffix()}
                </p>
                <p className={styles.limit}>
                  {pricing_limit_prefix()}
                  <strong>{offer.machineLimit}</strong> {offer.machineLimit === 1 ? "machine" : "machines"}
                </p>
              </div>
              <Button className={styles.action} variant={isCurrent || isScheduled ? "outline" : "default"} onClick={() => chooseOffer(offer)} disabled={billing.isBusy || !currentRead || Boolean(checkoutPending) || isCurrent || isScheduled} data-testid={subscription ? tid.billingChangePlan : tid.billingCheckout} data-price-id={offer.priceId}>
                {billing.isBusy && !billing.isCancelingChange ? "Opening…" : isScheduled ? "Scheduled" : isCurrent ? "Current plan" : `Choose ${offer.plan.displayName}`}
              </Button>
              <div className={styles.stub}>
                <span>{community_billing_offer_stub_bots({ count: offer.botLimit })}</span>
                <PlanBotDots count={offer.botLimit} className={styles.botDots} />
              </div>
            </article>
          </div>
        })}
      </div>
      <p className="text-xs text-muted-foreground">{subscription ? "Review changes and any payment on Stripe." : "Continue to Stripe to review and pay."}</p>
    </section>}
    <FounderPlanChangeDialog offer={founderOffer} busy={billing.isBusy} confirmDisabled={!currentRead} onCancel={() => setFounderOffer(null)} onConfirm={() => { if (!founderOffer || !billing.isCurrentRead()) return; const priceId = founderOffer.priceId; setFounderOffer(null); void billing.checkout(priceId, true, "billing_sheet") }} />
  </div>
}

export function BillingSheet({ open, onOpenChange, onViewPlan, ...copyProps }: CapacityLimitDialogProps) {
  useTrackPaywallHit(open, "bot_limit")
  const { tiers, upgradeable, title, description } = buildCapacityLimitCopy({ ...copyProps, kind: "bot" })
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="upgrade-plan-modal">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <PlanUpgradeTierList kind="bot" tiers={tiers} />
        <DialogFooter>
          <CapacityLimitFooterActions upgradeable={upgradeable} onClose={() => onOpenChange(false)} onViewPlan={() => { trackPaywallUpgradeClick("bot_limit"); onViewPlan() }} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

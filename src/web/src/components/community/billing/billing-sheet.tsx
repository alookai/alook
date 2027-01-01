"use client"


import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { common_state_opening } from "#paraglide/messages/common_state_opening"
import { common_state_retrying } from "#paraglide/messages/common_state_retrying"
import { community_billing_limit_bots_one } from "#paraglide/messages/community_billing_limit_bots_one"
import { community_billing_limit_bots_other } from "#paraglide/messages/community_billing_limit_bots_other"
import { community_billing_limit_machines_one } from "#paraglide/messages/community_billing_limit_machines_one"
import { community_billing_limit_machines_other } from "#paraglide/messages/community_billing_limit_machines_other"
import { community_billing_available_plans_aria } from "#paraglide/messages/community_billing_available_plans_aria"
import { community_billing_cancel_at_notice } from "#paraglide/messages/community_billing_cancel_at_notice"
import { community_billing_change_plan } from "#paraglide/messages/community_billing_change_plan"
import { community_billing_choose_plan } from "#paraglide/messages/community_billing_choose_plan"
import { community_billing_contact_aria } from "#paraglide/messages/community_billing_contact_aria"
import { community_billing_current_badge } from "#paraglide/messages/community_billing_current_badge"
import { community_billing_current_period_ends } from "#paraglide/messages/community_billing_current_period_ends"
import { community_billing_founder_name } from "#paraglide/messages/community_billing_founder_name"
import { community_billing_keep_current_plan } from "#paraglide/messages/community_billing_keep_current_plan"
import { community_billing_keeping_plan } from "#paraglide/messages/community_billing_keeping_plan"
import { community_billing_loading_aria } from "#paraglide/messages/community_billing_loading_aria"
import { community_billing_loading_plans } from "#paraglide/messages/community_billing_loading_plans"
import { community_billing_manage } from "#paraglide/messages/community_billing_manage"
import { community_billing_offer_price } from "#paraglide/messages/community_billing_offer_price"
import { community_billing_offer_stub_bots } from "#paraglide/messages/community_billing_offer_stub_bots"
import { community_billing_past_due_notice } from "#paraglide/messages/community_billing_past_due_notice"
import { community_billing_period_month_one } from "#paraglide/messages/community_billing_period_month_one"
import { community_billing_period_month_other } from "#paraglide/messages/community_billing_period_month_other"
import { community_billing_period_year_one } from "#paraglide/messages/community_billing_period_year_one"
import { community_billing_period_year_other } from "#paraglide/messages/community_billing_period_year_other"
import { community_billing_permanent_access } from "#paraglide/messages/community_billing_permanent_access"
import { community_billing_plans_unavailable } from "#paraglide/messages/community_billing_plans_unavailable"
import { community_billing_questions_prompt } from "#paraglide/messages/community_billing_questions_prompt"
import { community_billing_refresh_error } from "#paraglide/messages/community_billing_refresh_error"
import { community_billing_return_cancel } from "#paraglide/messages/community_billing_return_cancel"
import { community_billing_return_default } from "#paraglide/messages/community_billing_return_default"
import { community_billing_return_pending } from "#paraglide/messages/community_billing_return_pending"
import { community_billing_return_polling } from "#paraglide/messages/community_billing_return_polling"
import { community_billing_return_refreshing } from "#paraglide/messages/community_billing_return_refreshing"
import { community_billing_scheduled_change } from "#paraglide/messages/community_billing_scheduled_change"
import {
  community_billing_stripe_change_note,
} from "#paraglide/messages/community_billing_stripe_change_note"
import { community_billing_stripe_new_note } from "#paraglide/messages/community_billing_stripe_new_note"
import {
  community_settings_computer_use_refresh,
} from "#paraglide/messages/community_settings_computer_use_refresh"
import {
  pricing_action_choose_plan_named,
} from "#paraglide/messages/pricing_action_choose_plan_named"
import { pricing_action_current_plan } from "#paraglide/messages/pricing_action_current_plan"
import { pricing_action_scheduled } from "#paraglide/messages/pricing_action_scheduled"
import { pricing_contact_link } from "#paraglide/messages/pricing_contact_link"
import { getLocale } from "#paraglide/runtime"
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
import { BILLING_ERROR_MAP } from "@/hooks/billing/use-billing-core"
import type { BillingController } from "@/hooks/community/use-billing"
import { PlanBotDots } from "@/components/pricing/plan-bot-dots"
import styles from "./billing-plan.module.css"
import { tid } from "@/lib/community/testids"
import { toAnalyticsCurrentPlan, toAnalyticsPlanId, trackPricingCtaClick } from "@/lib/analytics"
import { trackPaywallUpgradeClick, useTrackPaywallHit } from "@/hooks/community/use-analytics-timer"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"

const billingDateFmtCache = new Map<string, Intl.DateTimeFormat>()

function formatOfferPeriod(interval: string, count: number): string {
  if (interval === "month") {
    return count === 1
      ? community_billing_period_month_one()
      : community_billing_period_month_other({ count })
  }
  if (interval === "year") {
    return count === 1
      ? community_billing_period_year_one()
      : community_billing_period_year_other({ count })
  }
  return count === 1 ? interval : `${count} ${interval}s`
}

function formatOffer(offer: BillingSummary["offers"][number]) {
  const currency = offer.currency.toUpperCase()
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
  const amount = new Intl.NumberFormat(getLocale(), { style: "currency", currency })
    .format(offer.unitAmount / 10 ** digits)
  const period = formatOfferPeriod(offer.interval, offer.intervalCount)
  return community_billing_offer_price({ amount, currency, period })
}

function dateLabel(value: string) {
  const locale = getLocale()
  let fmt = billingDateFmtCache.get(locale)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" })
    billingDateFmtCache.set(locale, fmt)
  }
  return fmt.format(new Date(value))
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
    ?? (billing.isError
      ? getErrorMessage(billing.error, community_billing_refresh_error(), BILLING_ERROR_MAP)
      : null)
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
    <section className="@container pb-2" aria-label={pricing_action_current_plan()}>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          {billing.isPending && (
            <Skeleton className="h-14 w-36" aria-label={community_billing_loading_aria()} />
          )}
          {summary && <div className="flex flex-wrap items-start gap-2">
            <h2 className={styles.currentName}>
              <span>
                {summary.isFounder ? community_billing_founder_name() : summary.plan.displayName}
              </span>
            </h2>
            <Badge variant="secondary" className="mt-1 rounded-md text-muted-foreground">
              {community_billing_current_badge()}
            </Badge>
          </div>}
        </div>
        <IconButton
          variant="ghost"
          size="icon-sm"
          className="size-11 shrink-0 text-muted-foreground sm:size-8"
          onClick={billing.refresh}
          disabled={billing.isFetching}
          tooltip={community_settings_computer_use_refresh()}
          data-testid={tid.billingRefresh}
        >
          <RefreshCw className={`size-4 ${billing.isFetching ? "animate-spin motion-reduce:animate-none" : ""}`} />
        </IconButton>
      </div>
      {summary && <>
        {(summary.isFounder || currentOffer || subscription) && (
          <div className="mt-3 flex flex-col items-start gap-2.5 @sm:flex-row @sm:items-center @sm:justify-between @sm:gap-3">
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
          {subscription?.scheduledChange && <div className="flex flex-col items-start gap-2.5 @sm:flex-row @sm:items-center @sm:justify-between @sm:gap-3">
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
                loadingText={community_billing_keeping_plan()}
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
            loadingText={common_state_retrying()}
            onClick={billing.refresh}
          >
            <span>{common_action_try_again()}</span>
          </Button>
        ) : undefined}
      >
        {errorMessage}
      </Alert>
    )}
    {billing.returnFrom && (
      <p role="status" className="text-sm text-muted-foreground">
        <span>
          {billing.returnFrom === "cancel"
            ? community_billing_return_cancel()
            : checkoutPending
              ? billing.polling
                ? community_billing_return_polling()
                : community_billing_return_pending()
              : billing.polling
                ? community_billing_return_refreshing()
                : community_billing_return_default()}
        </span>
      </p>
    )}
    {billing.isPending && !summary && (
      <SkeletonGroup
        role="status"
        aria-busy="true"
        aria-label={community_billing_loading_plans()}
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
      <h2 className="text-base font-medium">
        <span>{subscription ? community_billing_change_plan() : community_billing_choose_plan()}</span>
      </h2>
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
                {(
                  [
                    [
                      offer.botLimit === 1
                        ? community_billing_limit_bots_one({ count: "\u0000" })
                        : community_billing_limit_bots_other({ count: "\u0000" }),
                      offer.botLimit,
                    ],
                    [
                      offer.machineLimit === 1
                        ? community_billing_limit_machines_one({ count: "\u0000" })
                        : community_billing_limit_machines_other({ count: "\u0000" }),
                      offer.machineLimit,
                    ],
                  ] as const
                ).map(([tpl, count], idx) => {
                  const [before, after = ""] = tpl.split("\u0000")
                  return (
                    <p key={idx} className={styles.limit}>
                      {before}
                      <strong>{count}</strong>
                      {after}
                    </p>
                  )
                })}
              </div>
              <Button
                className={styles.action}
                variant={isCurrent || isScheduled ? "outline" : "default"}
                onClick={() => chooseOffer(offer)}
                disabled={
                  billing.isBusy || !currentRead || Boolean(checkoutPending) || isCurrent || isScheduled
                }
                data-testid={subscription ? tid.billingChangePlan : tid.billingCheckout}
                data-price-id={offer.priceId}
              >
                <span>
                  {billing.isBusy && !billing.isCancelingChange
                    ? common_state_opening()
                    : isScheduled
                      ? pricing_action_scheduled()
                      : isCurrent
                        ? pricing_action_current_plan()
                        : pricing_action_choose_plan_named({ planName: offer.plan.displayName })}
                </span>
              </Button>
              <div className={styles.stub}>
                <span>{community_billing_offer_stub_bots({ count: offer.botLimit })}</span>
                <PlanBotDots count={offer.botLimit} className={styles.botDots} />
              </div>
            </article>
          </div>
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        <span>
          {subscription
            ? community_billing_stripe_change_note()
            : community_billing_stripe_new_note()}
        </span>
      </p>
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

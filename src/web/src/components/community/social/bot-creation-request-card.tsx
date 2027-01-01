"use client"

import { community_channels_dm_mention_creating } from "#paraglide/messages/community_channels_dm_mention_creating"
import {
  community_social_bot_creation_agent_title,
} from "#paraglide/messages/community_social_bot_creation_agent_title"
import {
  community_social_bot_creation_create_many,
} from "#paraglide/messages/community_social_bot_creation_create_many"
import { community_bots_create_submit } from "#paraglide/messages/community_bots_create_submit"
import {
  community_social_bot_creation_effort_title,
} from "#paraglide/messages/community_social_bot_creation_effort_title"
import {
  community_social_bot_creation_machine_title,
} from "#paraglide/messages/community_social_bot_creation_machine_title"
import {
  community_social_bot_creation_model_title,
} from "#paraglide/messages/community_social_bot_creation_model_title"
import { community_social_email_status_declined } from "#paraglide/messages/community_social_email_status_declined"
import { community_social_request_approved } from "#paraglide/messages/community_social_request_approved"
import { community_social_request_decline } from "#paraglide/messages/community_social_request_decline"
import { community_social_request_declining } from "#paraglide/messages/community_social_request_declining"
import { community_social_stamp_approved } from "#paraglide/messages/community_social_stamp_approved"
import { community_social_stamp_declined } from "#paraglide/messages/community_social_stamp_declined"
import {
  community_social_bot_creation_approving_many,
} from "#paraglide/messages/community_social_bot_creation_approving_many"
import { community_social_bot_creation_approving_one } from "#paraglide/messages/community_social_bot_creation_approving_one"
import { community_social_bot_creation_proposed_aria } from "#paraglide/messages/community_social_bot_creation_proposed_aria"
import { community_social_bot_creation_request_aria } from "#paraglide/messages/community_social_bot_creation_request_aria"
import {
  community_social_bot_creation_config_aria,
} from "#paraglide/messages/community_social_bot_creation_config_aria"
import {
  community_social_bot_trigger_reason_aria,
} from "#paraglide/messages/community_social_bot_trigger_reason_aria"
import {
  community_social_waiting_bot_owner_approval,
} from "#paraglide/messages/community_social_waiting_bot_owner_approval"
import { home_demo_field_description } from "#paraglide/messages/home_demo_field_description"
import { formatApprovalSafeText } from "@alook/shared/approval-safe-text"
import { Monitor, Box, Gauge } from "@/components/icons/lucide";
import { ScrollArea } from "@base-ui/react/scroll-area"
import type { BotCreationItem, BotCreationPayload } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import { Badge } from "@/components/ui/badge"
import { RubberStamp } from "@/components/ui/rubber-stamp"
import { ScrollArea as OverlayScrollArea } from "@/components/ui/scroll-area"
import { ProfileAvatar, SeededBackdrop } from "@/components/avatar"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { useBotCreationDecision } from "@/hooks/community/mutations/bot-creation"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { getReasoningEffortLabel } from "@/lib/community/bots/reasoning-effort-copy"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { isAbortError } from "@/lib/errors"
import { isOwnerSignCancelled } from "@/lib/owner-auth/egress-stub"
import { tid } from "@/lib/community/testids"
import {
  ApprovalHiddenCharsNotice,
  createApprovalTextFormatter,
} from "./approval-hidden-chars-notice"
import type { OpenProfile } from "./profile-types"

export function BotCreationRequestCard({ request, messageId, viewerUserId, onOpenProfile }: {
  request: BotCreationPayload
  messageId: string
  viewerUserId?: string
  onOpenProfile?: OpenProfile
}) {
  const decide = useBotCreationDecision()
  const count = request.bots.length
  const pending = request.status === "pending"
  const actionable = pending && viewerUserId === request.ownerUserId
  const error = actionable && !isAbortError(decide.error) && !isOwnerSignCancelled(decide.error)
    ? decide.error
    : null
  const safe = createApprovalTextFormatter()
  const hiddenDescriptions: Array<{ itemId: string; botName: string; text: string }> = []
  for (const bot of request.bots) {
    const safeBotName = safe.format(bot.createdBot?.name ?? bot.name)
    safe.inspect(bot.name)
    safe.inspect(bot.reason)
    safe.inspect(bot.machineName)
    safe.inspect(bot.model)
    safe.inspect(runtimeLabel(bot.backendId))
    if (bot.reasoningEffort) {
      safe.inspect(getReasoningEffortLabel(bot.reasoningEffort))
    }
    const safeDesc = formatApprovalSafeText(bot.description)
    if (safeDesc.hasHiddenChars) {
      safe.inspect(bot.description)
      hiddenDescriptions.push({
        itemId: bot.itemId,
        botName: safeBotName,
        text: safeDesc.text,
      })
    }
  }
  const submit = (decision: "approve" | "decline") => {
    if (decide.isPending) return
    const bots = decision === "approve" && request.bots.length > 0
      ? request.bots.map((bot) => ({
        botId: bot.itemId,
        machineId: bot.machineId,
        name: bot.name,
        ...(bot.description.trim() ? { description: bot.description.trim() } : {}),
      }))
      : undefined
    decide.mutate(
      { requestId: request.requestId, messageId, decision, ...(bots ? { bots } : {}) },
      {
        onSuccess: () => {
          triggerMobileHaptic(decision === "approve" ? "success" : "warning")
        },
      },
    )
  }

  return (
    <section
      className={`flex w-full min-w-0 flex-col ${count > 1 ? "max-w-2xl" : "max-w-80"}`}
      aria-label={community_social_bot_creation_request_aria()}
      data-testid={tid.botCreationRequestCard}
      data-request-status={request.status}
      data-message-interactive-surface=""
    >
      <ScrollArea.Root className={count > 1 ? "-ml-2 min-w-0 pb-4" : "-ml-2 min-w-0"} data-swipe-ignore="">
        <ScrollArea.Viewport role="group" aria-label={community_social_bot_creation_proposed_aria()} tabIndex={0}
          className="min-w-0 snap-x snap-mandatory scroll-px-2 overscroll-x-contain rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <ScrollArea.Content className="flex gap-4 p-2">
            {request.bots.map((bot) => <BotProposal key={bot.itemId} bot={bot} status={request.status} onOpenProfile={onOpenProfile} />)}
          </ScrollArea.Content>
        </ScrollArea.Viewport>
        <ScrollArea.Scrollbar orientation="horizontal" className="mx-2 flex h-6 items-center px-1">
          <ScrollArea.Thumb className="relative h-full after:pointer-events-none after:absolute after:inset-x-0 after:top-1/2 after:h-1 after:-translate-y-1/2 after:rounded-full after:bg-border hover:after:bg-muted-foreground active:after:bg-muted-foreground" />
        </ScrollArea.Scrollbar>
      </ScrollArea.Root>
      {safe.hasHiddenChars ? (
        <div className="mb-2 flex flex-col gap-2">
          <ApprovalHiddenCharsNotice visible />
          {hiddenDescriptions.length > 0 ? (
            <div className="space-y-1 rounded-lg border bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground">
              {hiddenDescriptions.map((entry) => (
                <p key={entry.itemId} className="wrap-anywhere whitespace-pre-wrap leading-5">
                  <span className="font-medium text-foreground">
                    {count > 1
                      ? `${entry.botName} · ${home_demo_field_description()}`
                      : home_demo_field_description()}
                  </span>
                  <span>{`: ${entry.text}`}</span>
                </p>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {actionable ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            {count === 1
              ? community_social_bot_creation_approving_one()
              : community_social_bot_creation_approving_many({ count: String(count) })}
          </p>
          {error && <p role="alert" className="wrap-anywhere text-sm text-destructive">{error.message}</p>}
          <div className="flex justify-start gap-2" aria-busy={decide.isPending}>
            <Button size="default" disabled={decide.isPending}
              data-testid={tid.botCreationApprove} onClick={() => submit("approve")}>
              {decide.isPending && decide.variables?.decision === "approve"
                ? community_channels_dm_mention_creating()
                : count === 1
                  ? community_bots_create_submit()
                  : community_social_bot_creation_create_many({ count })}
            </Button>
            <Button size="default" variant="ghost" disabled={decide.isPending}
              data-testid={tid.botCreationDecline} onClick={() => submit("decline")}>
              {decide.isPending && decide.variables?.decision === "decline"
                ? community_social_request_declining()
                : community_social_request_decline()}
            </Button>
          </div>
        </div>
      ) : !pending ? null : <p role="status" className="text-xs font-medium text-muted-foreground">
        {community_social_waiting_bot_owner_approval()}
      </p>}
    </section>
  )
}

function BotProposal({ bot, status, onOpenProfile }: { bot: BotCreationItem; status: BotCreationPayload["status"]; onOpenProfile?: OpenProfile }) {
  const identity = bot.createdBot
  const canonical = useCanonicalCommunityProfile(identity?.id)
  const name = canonical?.name ?? identity?.name ?? bot.name
  const safeName = formatApprovalSafeText(name).text
  const safeProposedName = formatApprovalSafeText(bot.name).text
  const safeReason = formatApprovalSafeText(bot.reason).text
  const safeAgent = formatApprovalSafeText(runtimeLabel(bot.backendId)).text
  const safeMachine = formatApprovalSafeText(bot.machineName).text
  const safeModel = bot.model ? formatApprovalSafeText(bot.model).text : null
  const safeEffort = bot.reasoningEffort
    ? formatApprovalSafeText(getReasoningEffortLabel(bot.reasoningEffort)).text
    : null
  const discriminator = canonical?.discriminator ?? identity?.discriminator
  const seed = identity?.id ?? bot.itemId
  const avatar = canonical ? canonical.avatar : identity?.image
  const heading = (
    <>
      <span className="min-w-0 truncate">{safeName}</span>
      {identity && (
        <span className="ml-1.5 shrink-0 text-sm font-normal tracking-wide text-muted-foreground">
          #{discriminator}
        </span>
      )}
    </>
  )
  const badgeClass = "min-w-0 max-w-full shrink-0 whitespace-nowrap text-left"

  return (
    <article
      className={
        "alook-bot-creation-card relative flex h-60 w-66 min-w-0 shrink-0 snap-start " +
        "flex-col overflow-hidden rounded-xl border border-border bg-popover p-2"
      }
      aria-label={safeProposedName}
    >
    {status !== "pending" && (
      <RubberStamp
        label={
          status === "approved"
            ? community_social_stamp_approved()
            : community_social_stamp_declined()
        }
        ariaLabel={
          status === "approved"
            ? community_social_request_approved()
            : community_social_email_status_declined()
        }
        tone={status === "approved" ? "pass" : "destructive"}
        className="absolute right-3 top-3 z-10"
      />
    )}
    <div className="relative -m-2 mb-0 h-10 shrink-0 overflow-hidden rounded-t-lg">
      <SeededBackdrop seed={seed} />
    </div>
    <div className="relative -mt-6 mb-1.5 flex shrink-0 items-end px-2">
      <div className="shrink-0 rounded-full ring-4 ring-popover">
        <ProfileAvatar label={safeName} seed={seed} src={avatar} size={48} />
      </div>
    </div>
    <div className="mx-1 mb-1 flex min-h-0 flex-1 flex-col rounded-lg bg-card p-2.5">
      {identity && onOpenProfile ? (
        <button
          type="button"
          aria-label={`${safeName}#${discriminator}`}
          title={`${safeName}#${discriminator}`}
          className={
            "flex min-h-11 min-w-0 shrink-0 items-baseline text-left text-sm font-semibold " +
            "leading-snug tracking-tight underline-offset-4 hover:underline " +
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-6"
          }
          onClick={(event) => onOpenProfile(name, event, discriminator, identity.id)}
        >
          {heading}
        </button>
      ) : (
        <p
          title={safeName}
          className="flex min-w-0 shrink-0 items-baseline text-sm font-semibold leading-snug tracking-tight"
        >
          {heading}
        </p>
      )}
      <OverlayScrollArea
        className="mt-1 flex min-h-0 flex-1 flex-col"
        viewportProps={{
          tabIndex: 0,
          "aria-label": community_social_bot_trigger_reason_aria({ name: safeName }),
        }}
        viewportClassName="min-h-0 flex-1 overscroll-y-contain rounded-sm pr-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <p className="wrap-anywhere whitespace-pre-wrap text-xs leading-5 text-muted-foreground">
          {safeReason}
        </p>
      </OverlayScrollArea>
      <OverlayScrollArea
        className="mt-2 shrink-0"
        viewportProps={{
          tabIndex: 0,
          "aria-label": community_social_bot_creation_config_aria({ name: safeName }),
        }}
        viewportClassName={
          "max-h-12 overscroll-y-contain rounded-sm outline-none" +
          " focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        }
        contentClassName="flex flex-wrap items-start gap-1"
      >
        <Badge
          variant="secondary"
          className={badgeClass}
          title={community_social_bot_creation_agent_title({
            agent: safeAgent,
          })}
        >
          <ProviderLogo provider={bot.backendId} className="size-3.5 shrink-0" />
          <span className="truncate">{safeAgent}</span>
        </Badge>
        <Badge
          variant="secondary"
          className={badgeClass}
          title={community_social_bot_creation_machine_title({ machine: safeMachine })}
        >
          <Monitor aria-hidden className="shrink-0" />
          <span className="truncate">{safeMachine}</span>
        </Badge>
        {safeModel && (
          <Badge
            variant="secondary"
            className={badgeClass}
            title={community_social_bot_creation_model_title({ model: safeModel })}
          >
            <Box aria-hidden className="shrink-0" />
            <span className="truncate">{safeModel}</span>
          </Badge>
        )}
        {safeEffort && (
          <Badge
            variant="secondary"
            className={badgeClass}
            title={community_social_bot_creation_effort_title({
              effort: safeEffort,
            })}
          >
            <Gauge aria-hidden className="shrink-0" />
            <span className="truncate">{safeEffort}</span>
          </Badge>
        )}
      </OverlayScrollArea>
    </div>
    </article>
  )
}

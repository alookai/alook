"use client"

import { MessageSquareLock } from "@/components/icons/lucide"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { tid } from "@/lib/community/testids"
import {
  useServerMyPreferences,
  useServerPrivacyMutation,
} from "@/hooks/community/use-server-preferences"

export function ServerBotPrivacyView({
  hideMyBots,
  allowWithoutOwner,
  disabled = false,
  onToggleHideMyBots,
  onToggleAllowWithoutOwner,
}: {
  hideMyBots: boolean
  allowWithoutOwner: boolean
  disabled?: boolean
  onToggleHideMyBots: (checked: boolean) => void
  onToggleAllowWithoutOwner: (checked: boolean) => void
}) {
  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-medium text-foreground">
            Hide my bots
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Show your bots as normal members to others here, hiding their Bot badge and setup details. You still see
            full details yourself.
          </p>
        </div>
        <Switch
          data-testid={tid.serverHideMyBotsSwitch}
          aria-label="Hide my bots"
          checked={hideMyBots}
          disabled={disabled}
          onCheckedChange={onToggleHideMyBots}
          className="mt-0.5 shrink-0"
        />
      </div>

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-medium text-foreground">
            Let others add my bots to private channels I&apos;m not in
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Allow teammates to add your bots to private channels you aren&apos;t in. Turn off to keep your bots only in
            private channels you belong to.
          </p>
        </div>
        <Switch
          data-testid={tid.serverBotPrivacySwitch}
          aria-label="Let others add my bots to private channels I'm not in"
          checked={allowWithoutOwner}
          disabled={disabled}
          onCheckedChange={onToggleAllowWithoutOwner}
          className="mt-0.5 shrink-0"
        />
      </div>

      <div className={`flex items-start gap-2.5 ${SURFACE_TONAL_CLASS} px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground`}>
        <MessageSquareLock className="mt-0.5 size-3.5 shrink-0" />
        <span>
          {allowWithoutOwner
            ? "Others in this server can invite your bots into private channels even if you are not a member."
            : "Your bots only join private channels you belong to in this server."}
        </span>
      </div>
    </div>
  )
}

export function ServerBotPrivacyPanel({ serverId }: { serverId: string }) {
  const prefsQuery = useServerMyPreferences(serverId, true)
  const { updateServerPrivacy, isServerPending } = useServerPrivacyMutation()

  const hideMyBots = prefsQuery.data?.hideMyBots ?? true
  const allowWithoutOwner = prefsQuery.data?.allowBotInPrivateWithoutOwner ?? false

  if (prefsQuery.isLoading && !prefsQuery.data) {
    return (
      <div className="space-y-3 py-1">
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-14 w-full rounded-xl" />
      </div>
    )
  }

  if (prefsQuery.isError && !prefsQuery.data) {
    return (
      <ConversationResolutionErrorFrame
        as="div"
        title="Could not load bot privacy settings."
        source="server_bot_privacy"
        error={prefsQuery.error}
        retrying={prefsQuery.isFetching}
        onRetry={() => { void prefsQuery.refetch() }}
      />
    )
  }

  return (
    <ServerBotPrivacyView
      hideMyBots={hideMyBots}
      allowWithoutOwner={allowWithoutOwner}
      disabled={isServerPending(serverId)}
      onToggleHideMyBots={(checked) => {
        void updateServerPrivacy({ serverId, hideMyBots: checked })
      }}
      onToggleAllowWithoutOwner={(checked) => {
        void updateServerPrivacy({ serverId, allowBotInPrivateWithoutOwner: checked })
      }}
    />
  )
}

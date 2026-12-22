"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { toast } from "sonner"
import { MessageSquareLock } from "@/components/icons/lucide"
import { Card, CardContent } from "@/components/ui/card"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { toastApiError } from "@/lib/api/client"
import { tid } from "@/lib/community/testids"
import {
  useServerMyPreferences,
  useUpdateServerMyPreferences,
} from "@/hooks/community/use-server-preferences"

export function ServerBotPrivacyView({
  hideMyBots,
  allowWithoutOwner,
  unattendedChannelCount = 0,
  disabled = false,
  onToggleHideMyBots,
  onToggleAllowWithoutOwner,
}: {
  hideMyBots: boolean
  allowWithoutOwner: boolean
  unattendedChannelCount?: number
  disabled?: boolean
  onToggleHideMyBots: (checked: boolean) => void
  onToggleAllowWithoutOwner: (checked: boolean) => void
}) {
  return (
    <div className="space-y-4">
      <Card size="sm">
        <CardContent className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-medium text-foreground">
              Hide my bots
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              On by default. Your bots appear like regular members in this server. You still see their details on their profile.
            </p>
          </div>
          <Switch
            data-testid={tid.serverHideMyBotsSwitch}
            aria-label="Hide my bots"
            checked={hideMyBots}
            disabled={disabled}
            onCheckedChange={onToggleHideMyBots}
            className="mt-0.5"
          />
        </CardContent>
      </Card>

      <Card size="sm">
        <CardContent className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-medium text-foreground">
              Let others add my bots to private channels I&apos;m not in
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Off by default. When off, someone can only invite your bots into a private channel after you are already in it, and leaving removes your bots too.
            </p>
          </div>
          <Switch
            data-testid={tid.serverBotPrivacySwitch}
            aria-label="Let others add my bots to private channels I'm not in"
            checked={allowWithoutOwner}
            disabled={disabled}
            onCheckedChange={onToggleAllowWithoutOwner}
            className="mt-0.5"
          />
        </CardContent>
      </Card>

      <Card size="sm" className="bg-muted/35">
        <CardContent className="flex items-start gap-2.5 text-xs leading-relaxed text-muted-foreground">
          <MessageSquareLock className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {allowWithoutOwner
              ? unattendedChannelCount > 0
                ? `Your bots are currently in ${unattendedChannelCount} private ${unattendedChannelCount === 1 ? "channel" : "channels"} without you. Turning this off will add you to those channels.`
                : "Others in this server can invite your bots into private channels even if you are not a member."
              : "Your bots only join private channels you belong to in this server."}
          </span>
        </CardContent>
      </Card>
    </div>
  )
}

export function ServerBotPrivacyPanel({ serverId }: { serverId: string }) {
  const prefsQuery = useServerMyPreferences(serverId, true)
  const updatePrefs = useUpdateServerMyPreferences()
  const [confirmAutoJoinOpen, setConfirmAutoJoinOpen] = useAtom(useCreateAtom(false))

  const hideMyBots = prefsQuery.data?.hideMyBots ?? true
  const allowWithoutOwner = prefsQuery.data?.allowBotInPrivateWithoutOwner ?? false
  const unattendedChannels = prefsQuery.data?.unattendedPrivateChannels ?? []

  const commitHideMyBotsToggle = (nextValue: boolean) => {
    updatePrefs.mutate(
      { serverId, hideMyBots: nextValue },
      {
        onSuccess: () => {
          toast("Bot privacy updated")
        },
        onError: (error) => toastApiError(error, "Failed to update bot privacy"),
      },
    )
  }

  const commitAllowWithoutOwnerToggle = (nextValue: boolean) => {
    updatePrefs.mutate(
      { serverId, allowBotInPrivateWithoutOwner: nextValue },
      {
        onSuccess: (res) => {
          if (!nextValue && res.joinedChannels.length > 0) {
            toast(`Bot privacy updated — you joined ${res.joinedChannels.length} private ${res.joinedChannels.length === 1 ? "channel" : "channels"}.`)
          } else {
            toast("Bot privacy updated")
          }
        },
        onError: (error) => toastApiError(error, "Failed to update bot privacy"),
      },
    )
  }

  const handleAllowWithoutOwnerToggle = (checked: boolean) => {
    if (!checked && unattendedChannels.length > 0) {
      setConfirmAutoJoinOpen(true)
      return
    }
    commitAllowWithoutOwnerToggle(checked)
  }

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
    <>
      <ServerBotPrivacyView
        hideMyBots={hideMyBots}
        allowWithoutOwner={allowWithoutOwner}
        unattendedChannelCount={unattendedChannels.length}
        disabled={updatePrefs.isPending}
        onToggleHideMyBots={commitHideMyBotsToggle}
        onToggleAllowWithoutOwner={handleAllowWithoutOwnerToggle}
      />

      <ConfirmDialog
        open={confirmAutoJoinOpen}
        onOpenChange={setConfirmAutoJoinOpen}
        title="Join private channels with your bots?"
        description={
          `Turning this off will add you to ${unattendedChannels.length} private ${unattendedChannels.length === 1 ? "channel" : "channels"} where your bots are already present: ${unattendedChannels.map((c) => `#${c.channelName} (${c.bots.map((b) => b.name).join(", ")})`).join(", ")}.`
        }
        confirmLabel="Turn off & join channels"
        onConfirm={() => {
          setConfirmAutoJoinOpen(false)
          commitAllowWithoutOwnerToggle(false)
        }}
      />
    </>
  )
}

"use client"

import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import {
  community_bots_local_triggers_delete_action,
} from "#paraglide/messages/community_bots_local_triggers_delete_action"
import {
  community_bots_local_triggers_delete_title,
} from "#paraglide/messages/community_bots_local_triggers_delete_title"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { community_machines_delete_blocked_desc } from "#paraglide/messages/community_machines_delete_blocked_desc"
import { community_machines_delete_blocked_title } from "#paraglide/messages/community_machines_delete_blocked_title"
import { community_machines_delete_desc } from "#paraglide/messages/community_machines_delete_desc"
import { community_machines_manage_bots_action } from "#paraglide/messages/community_machines_manage_bots_action"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { avatarInitial } from "@/lib/community/media/avatar"
import { Avatar } from "../community-avatar"

export interface BlockedMachineBot {
  id: string
  name: string
  avatar?: string | null
}

export function MachineDeleteDialog({
  open,
  hostname,
  blockedBots,
  onOpenChange,
  onManageBots,
  onDelete,
}: {
  open: boolean
  hostname: string
  blockedBots: readonly BlockedMachineBot[]
  onOpenChange: (open: boolean) => void
  onManageBots: () => void
  onDelete: () => void
}) {
  const isBlocked = blockedBots.length > 0
  return (
    <ConfirmDialog
      alert
      open={open}
      onOpenChange={onOpenChange}
      title={isBlocked
        ? community_machines_delete_blocked_title({ name: hostname })
        : community_bots_local_triggers_delete_title({ name: hostname })}
      description={isBlocked
        ? community_machines_delete_blocked_desc()
        : community_machines_delete_desc()}
      cancelLabel={isBlocked ? community_bots_tasks_close_tooltip() : common_action_cancel()}
      confirmLabel={isBlocked
        ? community_machines_manage_bots_action()
        : community_bots_local_triggers_delete_action()}
      confirmVariant={isBlocked ? "default" : "destructive"}
      onConfirm={isBlocked ? onManageBots : onDelete}
    >
      {isBlocked ? (
        <ul data-slot="machine-delete-blocked-bots" className="flex flex-col gap-1.5">
          {blockedBots.map((bot) => (
            <li
              key={bot.id}
              className="flex items-center gap-2.5 rounded-lg bg-muted/50 px-3 py-2 dark:bg-white/5"
            >
              <Avatar label={bot.avatar || avatarInitial(bot.name)} seed={bot.id} size={24} />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {bot.name}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </ConfirmDialog>
  )
}

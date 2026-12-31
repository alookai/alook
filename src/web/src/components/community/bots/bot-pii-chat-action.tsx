"use client"

import { useCallback } from "react"
import {
  community_bots_local_triggers_starting_chat,
} from "#paraglide/messages/community_bots_local_triggers_starting_chat"
import { community_bots_pii_add_with_bot } from "#paraglide/messages/community_bots_pii_add_with_bot"
import { community_bots_pii_default_prompt } from "#paraglide/messages/community_bots_pii_default_prompt"
import { community_bots_pii_start_chat_error } from "#paraglide/messages/community_bots_pii_start_chat_error"
import { Plus } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useStartBotChat } from "@/hooks/community/use-start-bot-chat"

export function useBotPiiChatStarter(botId: string) {
  const source = useCommunityViewSource(`pii-chat:${botId}`)
  const { start, pending } = useStartBotChat(source)
  const startPrompt = useCallback(
    (prompt: string = community_bots_pii_default_prompt()) => {
      void start({
        botId,
        content: prompt,
        errorMessage: community_bots_pii_start_chat_error(),
      })
    },
    [botId, start],
  )
  return { startPrompt, pending }
}

export function BotPiiChatAction({ botId }: { botId: string }) {
  const { startPrompt, pending } = useBotPiiChatStarter(botId)

  return (
    <Button
      type="button"
      onClick={() => startPrompt()}
      disabled={pending}
      aria-busy={pending}
      data-testid="pii-ask-bot"
      className="max-w-full gap-2 whitespace-normal px-4"
    >
      <Plus aria-hidden="true" className="size-4" />
      <span>{pending ? community_bots_local_triggers_starting_chat() : community_bots_pii_add_with_bot()}</span>
    </Button>
  )
}

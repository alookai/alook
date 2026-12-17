"use client"

import { useCallback } from "react"
import { Plus } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useStartBotChat } from "@/hooks/community/use-start-bot-chat"

const DEFAULT_PII_PROMPT =
  "Help me set up a privacy filter to block sensitive info (like phone numbers, emails, or passwords) before anything leaves my computer. First ask me what information I want you to protect."

export function useBotPiiChatStarter(botId: string) {
  const source = useCommunityViewSource(`pii-chat:${botId}`)
  const { start, pending } = useStartBotChat(source)
  const startPrompt = useCallback(
    (prompt: string = DEFAULT_PII_PROMPT) => {
      void start({
        botId,
        content: prompt,
        errorMessage: "Couldn’t start the filter chat. Try again.",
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
      {pending ? "Starting chat…" : "Add filter with bot"}
    </Button>
  )
}

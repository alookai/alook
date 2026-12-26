"use client"

import { useQuery } from "@tanstack/react-query"
import { loadBotDirectory } from "@/lib/community/bots/bot-directory-read"
import { webSdk } from "@/lib/alook-sdk"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import type { Marked } from "@/lib/community/models/inbox"

type BotMarksResponse = { marked: Marked[] }

export function useBotMarks(botId: string | null | undefined) {
  const enabled = Boolean(botId)

  const query = useQuery<BotMarksResponse>({
    enabled,
    queryKey: botId ? communityKeys.botMarks(botId) : ["disabled-bot-marks"],
    queryFn: (context) =>
      loadBotDirectory<BotMarksResponse>(
        context,
        (options) => webSdk.bots.getMarks<BotMarksResponse>(botId!, options),
      ),
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status === 404) && failureCount < 1,
    refetchOnMount: "always",
  })

  return {
    marks: query.data?.marked ?? [],
    isLoading: query.isLoading,
    isError: query.isError,
    isNotFound: query.error instanceof ApiError && query.error.status === 404,
    hasData: query.data !== undefined,
    isFetching: query.isFetching,
    refetch: query.refetch,
  }
}

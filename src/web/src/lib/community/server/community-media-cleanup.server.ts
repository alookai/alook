import { createLogger } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"

const log = createLogger({ service: "community-media-cleanup" })

export const COMMUNITY_MEDIA_DELETE_BATCH_SIZE = 1000

export type CommunityMediaCleanupErrorCategory = "Error" | "TypeError" | "NonError"

export type CommunityMediaCleanupWarning = {
  event: string
  fields: Record<string, string | number>
}

export function communityMediaCleanupErrorCategory(
  error: unknown,
): CommunityMediaCleanupErrorCategory {
  if (error instanceof TypeError) return "TypeError"
  if (error instanceof Error) return "Error"
  return "NonError"
}

function normalizeCommunityMediaKeys(keys: string[]): string[] {
  return [...new Set(keys.filter((key) => key.length > 0))]
}

export async function deleteCommunityMediaObjects(
  bucket: Pick<R2Bucket, "delete">,
  keys: string[],
): Promise<void> {
  const normalized = normalizeCommunityMediaKeys(keys)
  for (let offset = 0; offset < normalized.length; offset += COMMUNITY_MEDIA_DELETE_BATCH_SIZE) {
    await bucket.delete(normalized.slice(offset, offset + COMMUNITY_MEDIA_DELETE_BATCH_SIZE))
  }
}

export function scheduleCommunityMediaCleanup(
  bucket: Pick<R2Bucket, "delete">,
  executionContext: Pick<ExecutionContext, "waitUntil">,
  input: { keys: string[]; warning: CommunityMediaCleanupWarning; db?: Database },
): void {
  const keys = normalizeCommunityMediaKeys(input.keys)
  if (keys.length === 0) return

  let warned = false
  const warnOnce = (error: unknown) => {
    const errorCategory = communityMediaCleanupErrorCategory(error)
    if (!warned) {
      warned = true
      log.warn(input.warning.event, {
        ...input.warning.fields,
        keyCount: keys.length,
        errorCategory,
      })
    }
    return errorCategory
  }

  const cleanup = deleteCommunityMediaObjects(bucket, keys).catch(async (error) => {
    const errorCategory = warnOnce(error)
    if (!input.db) return
    try {
      await queries.reliability.enqueuePendingMediaCleanupKeys(input.db, keys, {
        lastError: errorCategory,
      })
    } catch (enqueueError) {
      log.warn("community_media_cleanup_enqueue_failed", {
        ...input.warning.fields,
        keyCount: keys.length,
        errorCategory: communityMediaCleanupErrorCategory(enqueueError),
      })
    }
  })

  try {
    executionContext.waitUntil(cleanup)
  } catch (error) {
    warnOnce(error)
  }
}

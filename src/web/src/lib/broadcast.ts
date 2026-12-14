import { getCloudflareContext } from "@opennextjs/cloudflare"
import type { CommunityWsEvent } from "@alook/shared"
import {
  broadcastCommunityDeliveries as sharedBroadcastCommunityDeliveries,
  broadcastToUser as sharedBroadcastToUser,
  broadcastToUsers as sharedBroadcastToUsers,
  type CommunityUserDelivery,
  type ExecutionContextLike,
} from "@alook/shared/broadcast"
import { wsDoFetch as sharedWsDoFetch } from "@alook/shared/ws-do-client"

export type { CommunityUserDelivery }

export async function wsDoFetch(
  env: Env,
  path: string,
  init: RequestInit,
  opts?: { label?: string; type?: string },
): Promise<Response> {
  return sharedWsDoFetch(env, path, init, opts)
}

function tryGetExecutionCtx(): ExecutionContextLike | undefined {
  try {
    return getCloudflareContext().ctx
  } catch {
    return undefined
  }
}

function getWebBroadcastDeps() {
  return {
    env: () => getCloudflareContext().env as Env,
    executionCtx: tryGetExecutionCtx,
  }
}

export function broadcastToUser(userId: string, message: CommunityWsEvent): Promise<void> {
  return sharedBroadcastToUser(getWebBroadcastDeps(), userId, message)
}

export function broadcastCommunityDeliveries(
  deliveries: readonly CommunityUserDelivery[],
): Promise<void> {
  return sharedBroadcastCommunityDeliveries(getWebBroadcastDeps(), deliveries)
}

export function broadcastToUsers(
  userIds: string[],
  message: CommunityWsEvent,
  excludeUserId?: string,
): Promise<void> {
  return sharedBroadcastToUsers(getWebBroadcastDeps(), userIds, message, excludeUserId)
}

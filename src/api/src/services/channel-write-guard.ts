import {
  isDm,
  isMessageBearingSurface,
  isThread,
  isUniqueConstraintError,
  isWorkThread,
  supportsMessageProperty,
  type CreationTrait,
} from "@alook/shared"

export type ApiWriteGuardResult = { ok: true } | { ok: false; status: 400; error: string }

const PASS: ApiWriteGuardResult = { ok: true }

function rejectDmOnGenericChannelRoute(
  channelType: string | null | undefined,
): ApiWriteGuardResult {
  if (!isDm(channelType)) return PASS
  return {
    ok: false,
    status: 400,
    error:
      "this is a direct message — address it through the canonical channel door (/api/community/channels/[id]/*), which dispatches DM block checks by surface trait.",
  }
}

export function requireMessageBearingSurface(
  channelType: string | null | undefined,
): ApiWriteGuardResult {
  const dmGuard = rejectDmOnGenericChannelRoute(channelType)
  if (!dmGuard.ok) return dmGuard
  if (isMessageBearingSurface(channelType)) return PASS
  return { ok: false, status: 400, error: "cannot post a message here" }
}

export function requireReactableSurface(
  channelType: string | null | undefined,
): ApiWriteGuardResult {
  if (supportsMessageProperty(channelType, "emoji")) return PASS
  return {
    ok: false,
    status: 400,
    error: "emoji reactions are not supported on this message surface",
  }
}

export function requireChildSurface(
  channelType: string | null | undefined,
): ApiWriteGuardResult {
  if (isThread(channelType)) return PASS
  return { ok: false, status: 400, error: "not a thread" }
}

export function requirePinnableSurface(
  channelType: string | null | undefined,
): ApiWriteGuardResult {
  if (isDm(channelType) || isWorkThread(channelType)) {
    return { ok: false, status: 400, error: "this surface does not support pinning" }
  }
  if (!isMessageBearingSurface(channelType)) {
    return { ok: false, status: 400, error: "nothing to pin here" }
  }
  return PASS
}

export type ApiCollisionOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 409; error: string }

export async function createWithCollisionPolicy<T>(
  creation: CreationTrait,
  handlers: {
    attempt: () => Promise<T>
    refetchWinner?: () => Promise<T | null>
    onReject?: () => { status: 400 | 409; error: string }
  },
): Promise<ApiCollisionOutcome<T>> {
  switch (creation) {
    case "get-or-create": {
      try {
        return { ok: true, value: await handlers.attempt() }
      } catch (err) {
        if (isUniqueConstraintError(err) && handlers.refetchWinner) {
          const winner = await handlers.refetchWinner()
          if (winner !== null) return { ok: true, value: winner }
        }
        throw err
      }
    }
    case "reject-on-collision": {
      try {
        return { ok: true, value: await handlers.attempt() }
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          return {
            ok: false,
            ...(handlers.onReject?.() ?? {
              status: 409,
              error: "a channel with this name already exists",
            }),
          }
        }
        throw err
      }
    }
    default: {
      const unreachable: never = creation
      return unreachable
    }
  }
}

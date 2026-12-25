import {
  normalizeCommunityHref,
  resolveCommunityModulePlan,
} from "./community-route"

export const MAX_MOBILE_RETURN_STACK_DEPTH = 20

export type MobileReturnStackEntry = {
  leafKey: string
  returnHref: string
}

const EMPTY_MOBILE_RETURN_STACK: readonly MobileReturnStackEntry[] = []

function isReturnableCommunityRoute(pathname: string): boolean {
  const plan = resolveCommunityModulePlan(pathname)
  return plan.rail === "community" && plan.surface !== "neutral" && plan.route !== "message-resolution"
}

export function pushMobileReturnEntry(
  stack: readonly MobileReturnStackEntry[],
  { fromHref, toHref }: { fromHref: string; toHref: string },
): readonly MobileReturnStackEntry[] {
  const from = normalizeCommunityHref(fromHref)
  const to = normalizeCommunityHref(toHref)
  const toPlan = resolveCommunityModulePlan(to.pathname)
  if (toPlan.rail !== "community") return stack
  if (toPlan.surface === "list") return stack.length === 0 ? stack : EMPTY_MOBILE_RETURN_STACK
  if (toPlan.surface === "neutral") return stack
  if (from.leafKey === to.leafKey) return stack
  if (!isReturnableCommunityRoute(from.pathname)) return stack

  let base: MobileReturnStackEntry[]
  if (from.surface === "list") {
    base = []
  } else {
    const fromIndex = stack.findLastIndex((entry) => entry.leafKey === from.leafKey)
    base = fromIndex >= 0 ? stack.slice(0, fromIndex + 1) : [...stack]
  }

  const nextEntry: MobileReturnStackEntry = {
    leafKey: to.leafKey,
    returnHref: from.pathname,
  }
  if (base.at(-1)?.leafKey === nextEntry.leafKey) {
    base[base.length - 1] = nextEntry
  } else {
    base.push(nextEntry)
  }

  return base.length > MAX_MOBILE_RETURN_STACK_DEPTH
    ? base.slice(-MAX_MOBILE_RETURN_STACK_DEPTH)
    : base
}

export function rewindMobileReturnStack(
  stack: readonly MobileReturnStackEntry[],
  toHref: string,
  options?: { fromHref?: string },
): readonly MobileReturnStackEntry[] {
  const to = normalizeCommunityHref(toHref)
  const toPlan = resolveCommunityModulePlan(to.pathname)
  if (toPlan.surface === "list") return stack.length === 0 ? stack : EMPTY_MOBILE_RETURN_STACK
  if (stack.length === 0) return stack
  const top = stack.at(-1)!
  if (top.leafKey === to.leafKey) return stack

  if (options?.fromHref) {
    const from = normalizeCommunityHref(options.fromHref)
    const fromPlan = resolveCommunityModulePlan(from.pathname)
    if (
      fromPlan.route === "message-resolution"
      && top.leafKey === from.leafKey
      && toPlan.rail === "community"
      && toPlan.surface === "detail"
    ) {
      return [...stack.slice(0, -1), { leafKey: to.leafKey, returnHref: top.returnHref }]
    }
  }

  const matchIndex = stack.findLastIndex((entry) => entry.leafKey === to.leafKey)
  if (matchIndex >= 0) return stack.slice(0, matchIndex + 1)
  if (top.returnHref === to.leafKey) return stack.slice(0, -1)
  return EMPTY_MOBILE_RETURN_STACK
}

export function readMobileReturnHref(
  stack: readonly MobileReturnStackEntry[],
  activeHref: string,
): string | null {
  if (stack.length === 0) return null
  const active = normalizeCommunityHref(activeHref)
  if (active.surface === "list") return null
  const top = stack.at(-1)
  return top && top.leafKey === active.leafKey ? top.returnHref : null
}

export function resolveMobileThreadBackTarget({
  returnHref,
  fallbackParentPath,
}: {
  returnHref: string | null | undefined
  fallbackParentPath: string
}): string {
  return returnHref || fallbackParentPath
}

export function resolveSameServerBackgroundChannelId(
  backTarget: string,
  serverId: string,
  currentChannelId: string,
): string | null {
  const plan = resolveCommunityModulePlan(backTarget)
  if (
    plan.main.kind === "server-conversation"
    && plan.main.serverId === serverId
    && plan.main.leafId !== currentChannelId
  ) {
    return plan.main.leafId
  }
  return null
}

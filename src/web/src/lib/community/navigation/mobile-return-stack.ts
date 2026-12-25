import { normalizeCommunityHref, resolveCommunityModulePlan } from "./community-route"

export const MAX_MOBILE_RETURN_STACK_DEPTH = 20

export type MobileReturnStackEntry = { leafKey: string; returnHref: string }

const EMPTY_STACK: readonly MobileReturnStackEntry[] = []

function isReturnableRoute(pathname: string): boolean {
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
  if (toPlan.rail !== "community" || toPlan.surface === "neutral") return stack
  if (toPlan.surface === "list") return stack.length === 0 ? stack : EMPTY_STACK
  if (from.leafKey === to.leafKey || !isReturnableRoute(from.pathname)) return stack

  const fromIdx = from.surface === "list" ? -1 : stack.findLastIndex((e) => e.leafKey === from.leafKey)
  const base = from.surface === "list" ? [] : fromIdx >= 0 ? stack.slice(0, fromIdx + 1) : [...stack]
  const entry: MobileReturnStackEntry = { leafKey: to.leafKey, returnHref: from.pathname }
  if (base.at(-1)?.leafKey === entry.leafKey) base[base.length - 1] = entry
  else base.push(entry)
  return base.length > MAX_MOBILE_RETURN_STACK_DEPTH ? base.slice(-MAX_MOBILE_RETURN_STACK_DEPTH) : base
}

export function rewindMobileReturnStack(
  stack: readonly MobileReturnStackEntry[],
  toHref: string,
  options?: { fromHref?: string },
): readonly MobileReturnStackEntry[] {
  const to = normalizeCommunityHref(toHref)
  const toPlan = resolveCommunityModulePlan(to.pathname)
  if (toPlan.surface === "list") return stack.length === 0 ? stack : EMPTY_STACK
  if (stack.length === 0) return stack
  const top = stack.at(-1)!
  if (top.leafKey === to.leafKey) return stack

  if (options?.fromHref) {
    const from = normalizeCommunityHref(options.fromHref)
    if (
      resolveCommunityModulePlan(from.pathname).route === "message-resolution"
      && top.leafKey === from.leafKey
      && toPlan.rail === "community" && toPlan.surface === "detail"
    ) {
      const prior = stack.slice(0, -1)
      if (normalizeCommunityHref(top.returnHref).leafKey === to.leafKey) return prior
      const existing = prior.findLastIndex((entry) => entry.leafKey === to.leafKey)
      return existing >= 0 ? prior.slice(0, existing + 1) : [...prior, { leafKey: to.leafKey, returnHref: top.returnHref }]
    }
  }

  const matchIndex = stack.findLastIndex((entry) => entry.leafKey === to.leafKey)
  if (matchIndex >= 0) return stack.slice(0, matchIndex + 1)
  return top.returnHref === to.leafKey ? stack.slice(0, -1) : EMPTY_STACK
}

export function readMobileReturnHref(stack: readonly MobileReturnStackEntry[], activeHref: string): string | null {
  if (stack.length === 0) return null
  const active = normalizeCommunityHref(activeHref)
  if (active.surface === "list") return null
  const top = stack.at(-1)
  return top && top.leafKey === active.leafKey ? top.returnHref : null
}

export function resolveMobileThreadBackTarget({ returnHref, fallbackParentPath, currentHref }: {
  returnHref: string | null | undefined
  fallbackParentPath: string
  currentHref?: string | null
}): string {
  if (!returnHref) return fallbackParentPath
  if (currentHref && normalizeCommunityHref(returnHref).leafKey === normalizeCommunityHref(currentHref).leafKey) {
    return fallbackParentPath
  }
  return returnHref
}

export function resolveSameServerBackgroundChannelId(
  backTarget: string,
  serverId: string,
  currentChannelId: string,
): string | null {
  const plan = resolveCommunityModulePlan(backTarget)
  return plan.main.kind === "server-conversation" && plan.main.serverId === serverId && plan.main.leafId !== currentChannelId
    ? plan.main.leafId
    : null
}

import {
  BUILTIN_SERVER_THEME_PACK_IDS,
  SERVER_THEME_PACK_ID_RE,
} from "./server-theme"

export const THEME_PACK_KINDS = ["base", "seasonal", "dynamic"] as const
export type ThemePackKind = (typeof THEME_PACK_KINDS)[number]

export const BASE_SERVER_THEME_PACK_IDS = [
  "technostalgia",
  "studio",
  "forest",
  "terminal",
  "nordic",
  "terracotta",
] as const

export const SEASONAL_SERVER_THEME_PACK_IDS = ["festive-lights"] as const

const BASE_PACK_SET: ReadonlySet<string> = new Set(BASE_SERVER_THEME_PACK_IDS)
const SEASONAL_PACK_SET: ReadonlySet<string> = new Set(SEASONAL_SERVER_THEME_PACK_IDS)
const BUILTIN_PACK_SET: ReadonlySet<string> = new Set(BUILTIN_SERVER_THEME_PACK_IDS)

export type ThemePackLifecycleStatus = "draft" | "active" | "archived"

export interface DynamicThemePackPolicySubject {
  readonly id: string
  readonly status: ThemePackLifecycleStatus
  readonly eligibleServerIds: readonly string[] | null
}

export function classifyThemePackKind(packId: string): ThemePackKind {
  if (BASE_PACK_SET.has(packId)) return "base"
  if (SEASONAL_PACK_SET.has(packId)) return "seasonal"
  return "dynamic"
}

export function isBuiltinServerThemePackId(packId: string): boolean {
  return BUILTIN_PACK_SET.has(packId)
}

export function canListPartnerThemePackInCatalog(
  pack: DynamicThemePackPolicySubject,
  context: {
    readonly serverId?: string | null
    readonly activePackId?: string | null
  } = {},
): boolean {
  if (pack.status === "draft") return false

  const serverId = context.serverId ?? null
  if (serverId === null) {
    return pack.status === "active" && pack.eligibleServerIds === null
  }

  const eligibleForServer =
    pack.eligibleServerIds === null || pack.eligibleServerIds.includes(serverId)
  if (!eligibleForServer) return false

  if (pack.status === "active") return true
  return context.activePackId === pack.id
}

export function filterSelectablePartnerThemePacks<T extends DynamicThemePackPolicySubject>(
  packs: readonly T[],
  context: {
    readonly serverId?: string | null
    readonly activePackId?: string | null
  } = {},
): T[] {
  return packs.filter((pack) => canListPartnerThemePackInCatalog(pack, context))
}

export function canRenderServerThemePack(params: {
  readonly packId: string
  readonly dynamicPack?: DynamicThemePackPolicySubject | null
}): boolean {
  if (params.packId === "default" || isBuiltinServerThemePackId(params.packId)) {
    return true
  }
  const pack = params.dynamicPack ?? null
  return pack !== null && pack.id === params.packId && pack.status !== "draft"
}

export type ThemePackSelectionDenialCode =
  | "invalid_pack_id"
  | "pack_not_found"
  | "pack_draft"
  | "pack_archived_not_current"
  | "server_not_eligible"

export type ThemePackSelectionDecision =
  | {
      readonly allowed: true
      readonly reason: "default" | "builtin" | "active" | "retained-archived"
    }
  | {
      readonly allowed: false
      readonly code: ThemePackSelectionDenialCode
      readonly message: string
    }

export function canSelectServerThemePack(params: {
  readonly packId: string | null
  readonly serverId: string
  readonly currentServerPackId: string | null
  readonly dynamicPack?: DynamicThemePackPolicySubject | null
}): ThemePackSelectionDecision {
  if (params.packId === null || params.packId === "default") {
    return { allowed: true, reason: "default" }
  }
  if (!SERVER_THEME_PACK_ID_RE.test(params.packId)) {
    return {
      allowed: false,
      code: "invalid_pack_id",
      message: "Invalid theme pack identifier",
    }
  }
  if (isBuiltinServerThemePackId(params.packId)) {
    return { allowed: true, reason: "builtin" }
  }
  const pack = params.dynamicPack ?? null
  if (!pack || pack.id !== params.packId) {
    return {
      allowed: false,
      code: "pack_not_found",
      message: "Theme pack not found",
    }
  }
  if (pack.status === "draft") {
    return {
      allowed: false,
      code: "pack_draft",
      message: "Draft theme packs cannot be assigned to servers",
    }
  }
  if (pack.eligibleServerIds !== null && !pack.eligibleServerIds.includes(params.serverId)) {
    return {
      allowed: false,
      code: "server_not_eligible",
      message: "Server is not eligible for this theme pack",
    }
  }
  if (pack.status === "archived") {
    if (params.currentServerPackId === params.packId) {
      return { allowed: true, reason: "retained-archived" }
    }
    return {
      allowed: false,
      code: "pack_archived_not_current",
      message: "Archived theme packs cannot be newly assigned",
    }
  }
  return { allowed: true, reason: "active" }
}

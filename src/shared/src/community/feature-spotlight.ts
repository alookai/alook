import {
  APP_ACTION_DIALOG_IDS, APP_ACTION_INTERNAL_PATHS, APP_ACTION_PANEL_IDS,
  APP_ACTION_SERVER_SETTINGS_TABS, APP_ACTION_USER_SETTINGS_TABS,
  hasForbiddenAppActionKey, isValidAppActionInternalPath, isValidAppActionPanelId,
  validateAppAction, validateAppActionInto,
  type AppAction, type AppActionDialogId, type AppActionInternalPath, type AppActionPanelId,
  type AppActionServerSettingsTab, type AppActionUserSettingsTab, type AppActionValidationIssue,
} from "./app-action"
import { verifyRasterAssetMagicBytes, type PartnerThemeRasterExtension } from "./partner-theme-pack"
import {
  buildSpotlightSceneSrcDoc, MAX_SPOTLIGHT_PACK_SCENE_BYTES, MAX_SPOTLIGHT_SCENE_BYTES,
  MAX_SPOTLIGHT_SCENE_DEPTH, MAX_SPOTLIGHT_SCENE_ELEMENTS, SPOTLIGHT_SCENE_ASSET_CACHE_CONTROL,
  SPOTLIGHT_SCENE_ASSET_CONTENT_TYPE, SPOTLIGHT_SCENE_SRCDOC_CSP, validateSpotlightSceneBundle,
  type SpotlightSceneValidationResult,
} from "./spotlight-scene-bundle"

export {
  APP_ACTION_DIALOG_IDS, APP_ACTION_INTERNAL_PATHS, APP_ACTION_PANEL_IDS,
  APP_ACTION_SERVER_SETTINGS_TABS, APP_ACTION_USER_SETTINGS_TABS,
  buildSpotlightSceneSrcDoc, isValidAppActionInternalPath, isValidAppActionPanelId,
  MAX_SPOTLIGHT_PACK_SCENE_BYTES, MAX_SPOTLIGHT_SCENE_BYTES, MAX_SPOTLIGHT_SCENE_DEPTH,
  MAX_SPOTLIGHT_SCENE_ELEMENTS, SPOTLIGHT_SCENE_ASSET_CACHE_CONTROL, SPOTLIGHT_SCENE_ASSET_CONTENT_TYPE,
  SPOTLIGHT_SCENE_SRCDOC_CSP, validateAppAction, validateSpotlightSceneBundle, verifyRasterAssetMagicBytes,
  type AppAction, type AppActionDialogId, type AppActionInternalPath, type AppActionPanelId,
  type AppActionServerSettingsTab, type AppActionUserSettingsTab, type SpotlightSceneValidationResult,
}

export const SPOTLIGHT_USER_SETTINGS_TABS = APP_ACTION_USER_SETTINGS_TABS
export const SPOTLIGHT_SERVER_SETTINGS_TABS = APP_ACTION_SERVER_SETTINGS_TABS
export const SPOTLIGHT_DIALOG_IDS = APP_ACTION_DIALOG_IDS
export const SPOTLIGHT_PANEL_IDS = APP_ACTION_PANEL_IDS
export const SPOTLIGHT_INTERNAL_PATHS = APP_ACTION_INTERNAL_PATHS
export const isValidSpotlightInternalPath = isValidAppActionInternalPath

export const MAX_FEATURE_SPOTLIGHT_PAYLOAD_BYTES = 16_384
export const MAX_FEATURE_SPOTLIGHT_SLIDES = 4
export const MAX_FEATURE_SPOTLIGHT_ASSET_BYTES = 256 * 1024
export const MAX_FEATURE_SPOTLIGHT_LOCALES = 20
export const DEFAULT_FEATURE_SPOTLIGHT_MIN_AGE_HOURS = 24
export const MAX_FEATURE_SPOTLIGHT_MIN_AGE_HOURS = 720
export const MAX_FEATURE_SPOTLIGHT_PRIORITY = 10_000

export const FEATURE_SPOTLIGHT_ID_RE = /^(?=[a-z0-9_-]{1,48}$)(?=.*[a-z_-])[a-z0-9][a-z0-9_-]*$/
export const FEATURE_SPOTLIGHT_VERSION_RE = /^[0-9]{2,4}\.[0-9]{1,2}(?:\.[0-9]{1,3})?(?:-[a-z0-9.-]{1,16})?$/
export const SPOTLIGHT_ASSET_FILENAME_RE = /^[a-f0-9]{16}\.(webp|png|avif|html)$/
export const SPOTLIGHT_ASSET_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}\/[a-f0-9]{16}\.(?:webp|png|avif)$/
export const SPOTLIGHT_SCENE_BUNDLE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}\/[a-f0-9]{16}\.html$/
export const SPOTLIGHT_LOCALE_TAG_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const ISO_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/

export const FEATURE_SPOTLIGHT_STATUSES = ["draft", "active", "archived"] as const
export type FeatureSpotlightStatus = (typeof FEATURE_SPOTLIGHT_STATUSES)[number]
export const FEATURE_SPOTLIGHT_DISMISS_ACTIONS = ["dismissed", "completed", "cta_clicked"] as const
export type FeatureSpotlightDismissAction = (typeof FEATURE_SPOTLIGHT_DISMISS_ACTIONS)[number]
export const FEATURE_SPOTLIGHT_PLATFORMS = ["web", "desktop", "mobile", "ios", "android"] as const
export type FeatureSpotlightPlatform = (typeof FEATURE_SPOTLIGHT_PLATFORMS)[number]
export type SpotlightRasterFormat = PartnerThemeRasterExtension
export type SpotlightAssetExtension = SpotlightRasterFormat | "html"

export type SpotlightLocalizedText = { readonly en: string } & Readonly<Record<string, string | undefined>>
export type SpotlightVisual =
  | { readonly kind: "scene_bundle"; readonly assetKey: string; readonly alt: SpotlightLocalizedText }
  | {
      readonly kind: "media"; readonly format: SpotlightRasterFormat
      readonly assetKeyLight: string; readonly assetKeyDark?: string; readonly alt: SpotlightLocalizedText
    }
export type SpotlightCta =
  | { readonly type: "none" }
  | (Exclude<AppAction, { readonly type: "none" }> & { readonly label: SpotlightLocalizedText })

export interface FeatureSpotlightSlide {
  readonly headline: SpotlightLocalizedText; readonly summary: SpotlightLocalizedText
  readonly visual: SpotlightVisual; readonly cta: SpotlightCta
}
export interface FeatureSpotlightPayloadV1 {
  readonly schemaVersion: 1; readonly platforms: readonly FeatureSpotlightPlatform[]
  readonly minAccountAgeHours: number; readonly allowIfSentMessage: boolean
  readonly slides: readonly FeatureSpotlightSlide[]
}
export interface FeatureSpotlightCatalogEntry {
  readonly id: string; readonly releaseVersion: string; readonly status: FeatureSpotlightStatus
  readonly priority: number; readonly schemaVersion: 1; readonly publishedAt: string
  readonly expiresAt: string; readonly version: number; readonly updatedAt: string
  readonly payload: FeatureSpotlightPayloadV1
}
export type FeatureSpotlightValidationIssue = AppActionValidationIssue
export type FeatureSpotlightValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error: string; readonly issues: readonly FeatureSpotlightValidationIssue[] }

export interface FeatureSpotlightEligibilityContext {
  readonly nowMs: number; readonly platform: FeatureSpotlightPlatform
  readonly accountAgeMs: number | null; readonly hasSentMessage: boolean
  readonly dismissedIds: ReadonlySet<string>; readonly isOnboardingOpen: boolean
  readonly isComposerFocused: boolean; readonly hasOpenDialogOrSheet: boolean
  readonly hasPendingInviteModal: boolean; readonly isDocumentVisible: boolean
}

const STATUS_SET: ReadonlySet<string> = new Set(FEATURE_SPOTLIGHT_STATUSES)
const DISMISS_ACTION_SET: ReadonlySet<string> = new Set(FEATURE_SPOTLIGHT_DISMISS_ACTIONS)
const PLATFORM_SET: ReadonlySet<string> = new Set(FEATURE_SPOTLIGHT_PLATFORMS)
const FORMAT_SET: ReadonlySet<string> = new Set(["webp", "png", "avif"])
const PAYLOAD_KEYS = new Set(["schemaVersion", "platforms", "minAccountAgeHours", "allowIfSentMessage", "slides"])
const SLIDE_KEYS = new Set(["headline", "summary", "visual", "cta"])
const VISUAL_SCENE_BUNDLE_KEYS = new Set(["kind", "assetKey", "alt"])
const VISUAL_MEDIA_KEYS = new Set(["kind", "format", "assetKeyLight", "assetKeyDark", "alt"])
const CTA_EXTRA_KEYS: ReadonlySet<string> = new Set(["label"])
const TRADITIONAL_ZH_TAGS = ["zh-hant-tw", "zh-hant", "zh-tw", "zh-hk", "zh-mo"] as const
const SIMPLIFIED_ZH_TAGS = ["zh-hans-cn", "zh-hans", "zh-cn", "zh-sg", "zh"] as const
const textEncoder = new TextEncoder()

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const isIntInRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
const fail = <T>(issues: FeatureSpotlightValidationIssue[]): FeatureSpotlightValidationResult<T> =>
  ({ success: false, error: issues[0]?.message ?? "Invalid feature spotlight payload", issues })

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: FeatureSpotlightValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      issues.push({ path: prefix ? `${prefix}.${key}` : key, code: "unknown_key", message: `Unexpected key "${key}"` })
    }
  }
}

export const isFeatureSpotlightStatus = (v: unknown): v is FeatureSpotlightStatus =>
  typeof v === "string" && STATUS_SET.has(v)
export const isFeatureSpotlightDismissAction = (v: unknown): v is FeatureSpotlightDismissAction =>
  typeof v === "string" && DISMISS_ACTION_SET.has(v)
export const isIsoTimestampString = (v: unknown): v is string =>
  typeof v === "string" && ISO_UTC_TIMESTAMP_RE.test(v) && Number.isFinite(Date.parse(v))

export function buildSpotlightAssetPublicUrl(assetKey: string): string {
  const slashIdx = assetKey.indexOf("/")
  if (slashIdx <= 0) return ""
  const spotlightId = assetKey.slice(0, slashIdx)
  const filename = assetKey.slice(slashIdx + 1)
  return `/api/public/spotlights/assets/${encodeURIComponent(spotlightId)}/${encodeURIComponent(filename)}`
}

function validateTextField(
  raw: unknown, path: string, maxLen: number, issues: FeatureSpotlightValidationIssue[],
): string | null {
  if (typeof raw !== "string" || CONTROL_CHAR_RE.test(raw)) {
    issues.push({ path, code: "invalid_text", message: `${path} must be a clean string` })
    return null
  }
  const trimmed = raw.trim()
  if (trimmed.length < 1 || trimmed.length > maxLen) {
    issues.push({ path, code: "text_out_of_range", message: `${path} must be 1..${maxLen} characters` })
    return null
  }
  return trimmed
}

function isTraditionalChineseLocaleTag(normalizedLower: string): boolean {
  return (
    normalizedLower === "zh-tw"
    || normalizedLower === "zh-hk"
    || normalizedLower === "zh-mo"
    || normalizedLower === "zh-cht"
    || normalizedLower === "zh-hant"
    || normalizedLower.startsWith("zh-hant-")
  )
}

function isSimplifiedChineseLocaleTag(normalizedLower: string): boolean {
  return (
    normalizedLower === "zh"
    || normalizedLower === "zh-cn"
    || normalizedLower === "zh-sg"
    || normalizedLower === "zh-chs"
    || normalizedLower === "zh-hans"
    || normalizedLower.startsWith("zh-hans-")
  )
}

export function resolveSpotlightLocalizedText(text: SpotlightLocalizedText, requestedLocale: string): string {
  const normalized = requestedLocale.trim().replaceAll("_", "-").toLowerCase()
  if (!normalized) return text.en
  const byLower = new Map<string, string>()
  for (const key of Object.keys(text)) {
    const val = Object.prototype.hasOwnProperty.call(text, key) ? text[key] : undefined
    if (typeof val === "string" && val.length > 0) byLower.set(key.toLowerCase(), val)
  }
  const exact = byLower.get(normalized)
  if (exact) return exact
  if (isTraditionalChineseLocaleTag(normalized)) {
    for (const candidate of TRADITIONAL_ZH_TAGS) {
      const hit = byLower.get(candidate)
      if (hit) return hit
    }
    return text.en
  }
  if (isSimplifiedChineseLocaleTag(normalized)) {
    for (const candidate of SIMPLIFIED_ZH_TAGS) {
      const hit = byLower.get(candidate)
      if (hit) return hit
    }
    return text.en
  }
  let base = normalized
  while (base.includes("-")) {
    base = base.slice(0, base.lastIndexOf("-"))
    const hit = byLower.get(base)
    if (hit) return hit
  }
  return text.en
}

function validateLocalizedText(
  raw: unknown, path: string, maxLen: number, issues: FeatureSpotlightValidationIssue[],
): SpotlightLocalizedText | null {
  if (!isPlainObject(raw)) {
    issues.push({ path, code: "invalid_type", message: `${path} must be a localized text object` })
    return null
  }
  const keys = Object.keys(raw)
  if (keys.length > MAX_FEATURE_SPOTLIGHT_LOCALES) {
    issues.push({
      path, code: "too_many_locales", message: `${path} supports at most ${MAX_FEATURE_SPOTLIGHT_LOCALES} locales`,
    })
    return null
  }
  const before = issues.length
  const seenLower = new Set<string>()
  const result: Record<string, string> = {}
  const en = validateTextField(raw.en, `${path}.en`, maxLen, issues)
  if (en) {
    result.en = en
    seenLower.add("en")
  }
  for (const key of keys) {
    if (key === "en") continue
    if (!SPOTLIGHT_LOCALE_TAG_RE.test(key)) {
      issues.push({ path: `${path}.${key}`, code: "invalid_locale_tag", message: `Invalid BCP-47 locale "${key}"` })
      continue
    }
    const lower = key.toLowerCase()
    if (seenLower.has(lower)) {
      issues.push({ path: `${path}.${key}`, code: "duplicate_locale", message: `Duplicate locale "${key}"` })
      continue
    }
    seenLower.add(lower)
    const val = validateTextField(raw[key], `${path}.${key}`, maxLen, issues)
    if (val) result[key] = val
  }
  return issues.length === before && en ? (result as SpotlightLocalizedText) : null
}

function validateMediaKey(
  raw: unknown,
  format: SpotlightRasterFormat,
  expectedId: string | undefined,
  path: string,
  issues: FeatureSpotlightValidationIssue[],
): string | null {
  if (typeof raw !== "string" || !SPOTLIGHT_ASSET_KEY_RE.test(raw)) {
    issues.push({ path, code: "invalid_asset_key", message: `${path} must match <id>/<16-hex>.webp|png|avif` })
    return null
  }
  if (!raw.endsWith(`.${format}`)) {
    issues.push({ path, code: "asset_format_mismatch", message: `${path} extension must match format ${format}` })
    return null
  }
  if (expectedId && !raw.startsWith(`${expectedId}/`)) {
    issues.push({ path, code: "asset_owner_mismatch", message: `${path} must belong to spotlight "${expectedId}"` })
    return null
  }
  return raw
}

function validateSceneBundleKey(
  raw: unknown, expectedId: string | undefined, path: string, issues: FeatureSpotlightValidationIssue[],
): string | null {
  if (typeof raw !== "string" || !SPOTLIGHT_SCENE_BUNDLE_KEY_RE.test(raw)) {
    issues.push({ path, code: "invalid_asset_key", message: `${path} must match <id>/<16-hex>.html` })
    return null
  }
  if (expectedId && !raw.startsWith(`${expectedId}/`)) {
    issues.push({ path, code: "asset_owner_mismatch", message: `${path} must belong to spotlight "${expectedId}"` })
    return null
  }
  return raw
}

function validateVisual(
  raw: unknown, expectedId: string | undefined, path: string, issues: FeatureSpotlightValidationIssue[],
): SpotlightVisual | null {
  if (!isPlainObject(raw) || typeof raw.kind !== "string") {
    issues.push({ path, code: "invalid_type", message: `${path} must be a visual object` })
    return null
  }
  const before = issues.length
  if (raw.kind === "scene_bundle") {
    checkUnknownKeys(raw, VISUAL_SCENE_BUNDLE_KEYS, path, issues)
    const assetKey = validateSceneBundleKey(raw.assetKey, expectedId, `${path}.assetKey`, issues)
    const alt = validateLocalizedText(raw.alt, `${path}.alt`, 160, issues)
    return issues.length === before && assetKey && alt ? { kind: "scene_bundle", assetKey, alt } : null
  }
  if (raw.kind === "media") {
    checkUnknownKeys(raw, VISUAL_MEDIA_KEYS, path, issues)
    if (typeof raw.format !== "string" || !FORMAT_SET.has(raw.format)) {
      issues.push({ path: `${path}.format`, code: "invalid_format", message: "format must be webp, png, or avif" })
      return null
    }
    const format = raw.format as SpotlightRasterFormat
    const assetKeyLight = validateMediaKey(raw.assetKeyLight, format, expectedId, `${path}.assetKeyLight`, issues)
    const assetKeyDark = raw.assetKeyDark !== undefined
      ? (validateMediaKey(raw.assetKeyDark, format, expectedId, `${path}.assetKeyDark`, issues) ?? undefined)
      : undefined
    const alt = validateLocalizedText(raw.alt, `${path}.alt`, 160, issues)
    if (issues.length > before || !assetKeyLight || !alt) return null
    return { kind: "media", format, assetKeyLight, ...(assetKeyDark !== undefined ? { assetKeyDark } : {}), alt }
  }
  issues.push({ path: `${path}.kind`, code: "invalid_visual_kind", message: `Unsupported visual kind "${raw.kind}"` })
  return null
}

function validateSlide(
  raw: unknown, expectedId: string | undefined, path: string, issues: FeatureSpotlightValidationIssue[],
): FeatureSpotlightSlide | null {
  if (!isPlainObject(raw)) {
    issues.push({ path, code: "invalid_type", message: `${path} must be an object` })
    return null
  }
  const before = issues.length
  checkUnknownKeys(raw, SLIDE_KEYS, path, issues)
  const headline = validateLocalizedText(raw.headline, `${path}.headline`, 120, issues)
  const summary = validateLocalizedText(raw.summary, `${path}.summary`, 240, issues)
  const visual = validateVisual(raw.visual, expectedId, `${path}.visual`, issues)
  const action = validateAppActionInto(raw.cta, `${path}.cta`, issues, CTA_EXTRA_KEYS)
  let cta: SpotlightCta | null = null
  if (action) {
    if (action.type === "none") cta = action
    else {
      const label = validateLocalizedText((raw.cta as Record<string, unknown>).label, `${path}.cta.label`, 28, issues)
      if (label) cta = { ...action, label }
    }
  }
  return issues.length === before && headline && summary && visual && cta
    ? { headline, summary, visual, cta }
    : null
}

export function validateFeatureSpotlightPayload(
  value: unknown,
  expectedSpotlightId?: string,
): FeatureSpotlightValidationResult<FeatureSpotlightPayloadV1> {
  if (hasForbiddenAppActionKey(value)) {
    return fail([{ path: "payload", code: "forbidden_key", message: "Forbidden object key" }])
  }
  if (!isPlainObject(value)) {
    return fail([{ path: "payload", code: "invalid_type", message: "Payload must be an object" }])
  }
  const issues: FeatureSpotlightValidationIssue[] = []
  checkUnknownKeys(value, PAYLOAD_KEYS, "", issues)
  if (value.schemaVersion !== 1) {
    issues.push({ path: "schemaVersion", code: "invalid_schema_version", message: "schemaVersion must be 1" })
  }
  const platforms: FeatureSpotlightPlatform[] = []
  if (!Array.isArray(value.platforms) || value.platforms.length < 1) {
    issues.push({ path: "platforms", code: "invalid_platforms", message: "platforms must be a non-empty array" })
  } else {
    const seen = new Set<string>()
    for (let i = 0; i < value.platforms.length; i += 1) {
      const item = value.platforms[i]
      if (typeof item !== "string" || !PLATFORM_SET.has(item)) {
        issues.push({ path: `platforms[${i}]`, code: "invalid_platform", message: "Unsupported platform" })
      } else if (!seen.has(item)) {
        seen.add(item)
        platforms.push(item as FeatureSpotlightPlatform)
      }
    }
  }
  const minAge = value.minAccountAgeHours ?? DEFAULT_FEATURE_SPOTLIGHT_MIN_AGE_HOURS
  if (!isIntInRange(minAge, 0, MAX_FEATURE_SPOTLIGHT_MIN_AGE_HOURS)) {
    issues.push({ path: "minAccountAgeHours", code: "out_of_range", message: "minAccountAgeHours must be 0..720" })
  }
  const allowIfSentMessage = value.allowIfSentMessage ?? true
  if (typeof allowIfSentMessage !== "boolean") {
    issues.push({ path: "allowIfSentMessage", code: "invalid_type", message: "allowIfSentMessage must be boolean" })
  }
  const slides: FeatureSpotlightSlide[] = []
  if (!Array.isArray(value.slides) || value.slides.length < 1 || value.slides.length > MAX_FEATURE_SPOTLIGHT_SLIDES) {
    issues.push({
      path: "slides", code: "invalid_slides", message: `slides must contain 1..${MAX_FEATURE_SPOTLIGHT_SLIDES} items`,
    })
  } else {
    for (let i = 0; i < value.slides.length; i += 1) {
      const slide = validateSlide(value.slides[i], expectedSpotlightId, `slides[${i}]`, issues)
      if (slide) slides.push(slide)
    }
  }
  if (issues.length > 0) return fail(issues)
  return {
    success: true,
    data: {
      schemaVersion: 1,
      platforms,
      minAccountAgeHours: minAge as number,
      allowIfSentMessage: allowIfSentMessage as boolean,
      slides,
    },
  }
}

export function parseFeatureSpotlightPayload(
  rawJson: string,
  expectedSpotlightId?: string,
): FeatureSpotlightValidationResult<FeatureSpotlightPayloadV1> {
  const bytes = textEncoder.encode(rawJson).length
  if (bytes < 2 || bytes > MAX_FEATURE_SPOTLIGHT_PAYLOAD_BYTES) {
    return fail([{
      path: "payload",
      code: "payload_size_out_of_range",
      message: `Spotlight payload must be 2..${MAX_FEATURE_SPOTLIGHT_PAYLOAD_BYTES} UTF-8 bytes`,
    }])
  }
  try {
    return validateFeatureSpotlightPayload(JSON.parse(rawJson) as unknown, expectedSpotlightId)
  } catch {
    return fail([{ path: "payload", code: "invalid_json", message: "Spotlight payload invalid JSON" }])
  }
}

export function collectSpotlightAssetKeys(payload: FeatureSpotlightPayloadV1): string[] {
  const keys = new Set<string>()
  for (const slide of payload.slides) {
    if (slide.visual.kind === "scene_bundle") {
      keys.add(slide.visual.assetKey)
    } else if (slide.visual.kind === "media") {
      keys.add(slide.visual.assetKeyLight)
      if (slide.visual.assetKeyDark) keys.add(slide.visual.assetKeyDark)
    }
  }
  return [...keys]
}

export function selectEligibleFeatureSpotlight(
  catalog: readonly FeatureSpotlightCatalogEntry[],
  ctx: FeatureSpotlightEligibilityContext,
): FeatureSpotlightCatalogEntry | null {
  if (
    ctx.isOnboardingOpen || ctx.isComposerFocused || ctx.hasOpenDialogOrSheet
    || ctx.hasPendingInviteModal || !ctx.isDocumentVisible
  ) {
    return null
  }
  const candidates = catalog.filter((entry) => {
    if (entry.status !== "active" || ctx.dismissedIds.has(entry.id)) return false
    if (!entry.payload.platforms.includes(ctx.platform)) return false
    const publishedMs = Date.parse(entry.publishedAt)
    const expiresMs = Date.parse(entry.expiresAt)
    if (!Number.isFinite(publishedMs) || !Number.isFinite(expiresMs)) return false
    if (ctx.nowMs < publishedMs || ctx.nowMs >= expiresMs) return false
    const meetsAge = ctx.accountAgeMs !== null && ctx.accountAgeMs >= entry.payload.minAccountAgeHours * 3_600_000
    return meetsAge || (entry.payload.allowIfSentMessage && ctx.hasSentMessage)
  })
  if (candidates.length === 0) return null
  candidates.sort((a, b) =>
    (b.priority - a.priority)
    || (Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    || a.id.localeCompare(b.id),
  )
  return candidates[0]!
}

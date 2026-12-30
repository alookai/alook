import {
  community_settings_appearance_text_size_compact,
} from "#paraglide/messages/community_settings_appearance_text_size_compact"
import {
  community_settings_appearance_text_size_large,
} from "#paraglide/messages/community_settings_appearance_text_size_large"
import {
  community_settings_appearance_text_size_xlarge,
} from "#paraglide/messages/community_settings_appearance_text_size_xlarge"
import {
  community_settings_server_theme_default,
} from "#paraglide/messages/community_settings_server_theme_default"

export const TEXT_SCALE_STORAGE_KEY = "alook-text-scale"
export const TEXT_SCALE_ATTR = "data-alook-text-scale"
export const TEXT_SCALE_CHANGE_EVENT = "alook:text-scale-change"

export type TextScaleId = "compact" | "default" | "large" | "xlarge"

export interface TextScaleOption {
  readonly id: TextScaleId
  readonly label: string
  readonly factor: number
}

export function getTextScaleOptions(): readonly TextScaleOption[] {
  return [
    { id: "compact", label: community_settings_appearance_text_size_compact(), factor: 0.9375 },
    { id: "default", label: community_settings_server_theme_default(), factor: 1 },
    { id: "large", label: community_settings_appearance_text_size_large(), factor: 1.125 },
    { id: "xlarge", label: community_settings_appearance_text_size_xlarge(), factor: 1.25 },
  ]
}

const TEXT_SCALE_FACTORS: Readonly<Record<TextScaleId, number>> = {
  compact: 0.9375,
  default: 1,
  large: 1.125,
  xlarge: 1.25,
}

function isTextScaleId(value: string | null | undefined): value is TextScaleId {
  return value === "compact" || value === "default" || value === "large" || value === "xlarge"
}

export function resolveTextScaleId(value: string | null | undefined): TextScaleId {
  return isTextScaleId(value) ? value : "default"
}

function getTextScaleFactor(id: TextScaleId): number {
  return TEXT_SCALE_FACTORS[id]
}

export function getCurrentTextScaleId(): TextScaleId {
  if (typeof document === "undefined") return "default"
  const attr = document.documentElement.getAttribute(TEXT_SCALE_ATTR)
  return resolveTextScaleId(attr)
}

/**
 * O(1) DOM attribute read of the active text scale multiplier (no getComputedStyle
 * forced reflow). Used by virtualized message height caches to invalidate stale
 * row measurements when the user changes Text Size.
 */
export function getCurrentTextScaleFactor(): number {
  return getTextScaleFactor(getCurrentTextScaleId())
}

export function applyTextScaleToDocument(id: TextScaleId): void {
  if (typeof document === "undefined") return
  if (id === "default") {
    document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
  } else {
    document.documentElement.setAttribute(TEXT_SCALE_ATTR, id)
  }
}

export function setTextScalePreference(next: TextScaleId): void {
  const resolved = resolveTextScaleId(next)
  applyTextScaleToDocument(resolved)
  if (typeof window !== "undefined") {
    try {
      if (resolved === "default") {
        window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
      } else {
        window.localStorage.setItem(TEXT_SCALE_STORAGE_KEY, resolved)
      }
    } catch {}
    window.dispatchEvent(new Event(TEXT_SCALE_CHANGE_EVENT))
  }
}

export const textScaleBootstrapScript = `(function(){try{var s=localStorage.getItem(${JSON.stringify(TEXT_SCALE_STORAGE_KEY)});if(s==="compact"||s==="large"||s==="xlarge"){document.documentElement.setAttribute(${JSON.stringify(TEXT_SCALE_ATTR)},s)}}catch(e){}})();`

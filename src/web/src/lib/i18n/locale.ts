import {
  isLocale as isCompiledLocale,
  locales as configuredLocales,
  type Locale as CompiledLocale,
} from "#paraglide/runtime"
import { toBcp47LangTag } from "./public-routes"

export const BASE_LOCALE = "en" as const
const SUPPORTED_LOCALES = ["en", "zh-CN", "zh-TW", "ja", "ko"] as const
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]
export type LocalePreference = "auto" | SupportedLocale
export type AnalyticsLocaleSlug = "auto" | "en" | "zh-cn" | "zh-tw" | "ja" | "ko"

export const LOCALE_COOKIE_NAME = "alook_locale"
export const LOCALE_STORAGE_KEY = "alook-locale"
export const SSR_LOCALE_ATTR = "data-alook-ssr-locale"
const LOCALE_CHANGE_EVENT = "alook:locale-change"
const LOCALE_RELOAD_GUARD_KEY = "alook:i18n:reload-guard"
const LOCALE_COOKIE_MAX_AGE_SECONDS = 31_536_000

export const LOCALE_ENDONYMS: Readonly<Record<LocalePreference, string>> = {
  auto: "Auto",
  en: "English",
  "zh-CN": "简体中文",
  "zh-TW": "繁體中文",
  ja: "日本語",
  ko: "한국어",
}

type LocaleResolutionSource =
  | "url"
  | "cookie"
  | "local_storage"
  | "accept_language"
  | "navigator"
  | "default"

type LocaleBootOutcome = "ok" | "error"
type LocaleBootErrorCode =
  | "cookie_blocked"
  | "ssr_cookie_drift"
  | "invalid_stored_locale"
  | "dict_load_failed"

export interface LocaleBootRecord {
  locale: SupportedLocale
  desired: SupportedLocale
  source: LocaleResolutionSource
  outcome: LocaleBootOutcome
  errorCode?: LocaleBootErrorCode
}

export interface RequestLocaleResolution {
  locale: SupportedLocale
  source: "cookie" | "accept_language" | "default"
  hasExplicitCookie: boolean
}

const CLIENT_SHELL_PREFIXES = ["/c", "/d"] as const

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return (
    value === "en"
    || value === "zh-CN"
    || value === "zh-TW"
    || value === "ja"
    || value === "ko"
  )
}

export const ACTIVE_LOCALES: readonly SupportedLocale[] =
  configuredLocales.filter(isSupportedLocale)

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === "auto" || isSupportedLocale(value)
}

/**
 * Normalizes a BCP-47 language tag into a supported Alook locale.
 * Simplified Chinese tags (zh, zh-CN, zh-SG, zh-Hans, zh-Hans-*) map to "zh-CN".
 * Traditional Chinese tags (zh-TW, zh-HK, zh-MO, zh-Hant*) map to "zh-TW".
 * Japanese ("ja", "ja-*") and Korean ("ko", "ko-*") map to "ja" and "ko".
 * Callers clamp normalized results against `activeLocales` so inactive locales
 * fall through to the next preferred language and ultimately "en".
 */
export function normalizeLocaleTag(rawTag: unknown): SupportedLocale | null {
  if (typeof rawTag !== "string") return null
  const normalized = rawTag.trim().toLowerCase().replace(/_/g, "-")
  if (!normalized) return null
  if (normalized === "en" || normalized.startsWith("en-")) return "en"
  if (
    normalized === "zh-tw"
    || normalized === "zh-hk"
    || normalized === "zh-mo"
    || normalized === "zh-cht"
    || normalized === "zh-hant"
    || normalized.startsWith("zh-hant-")
  ) {
    return "zh-TW"
  }
  if (
    normalized === "zh"
    || normalized === "zh-cn"
    || normalized === "zh-sg"
    || normalized === "zh-chs"
    || normalized === "zh-hans"
    || normalized.startsWith("zh-hans-")
  ) {
    return "zh-CN"
  }
  if (normalized === "ja" || normalized.startsWith("ja-")) return "ja"
  if (normalized === "ko" || normalized.startsWith("ko-")) return "ko"
  return null
}

export function parseLocaleCookie(cookieHeader: string | null | undefined): SupportedLocale | null {
  if (!cookieHeader) return null
  const parts = cookieHeader.split(";")
  for (const part of parts) {
    const eqIndex = part.indexOf("=")
    if (eqIndex <= 0) continue
    const name = part.slice(0, eqIndex).trim()
    if (name !== LOCALE_COOKIE_NAME) continue
    const rawValue = part.slice(eqIndex + 1).trim()
    let decoded = rawValue
    try {
      decoded = decodeURIComponent(rawValue)
    } catch {
      // Keep raw value when percent-decoding fails.
    }
    return isSupportedLocale(decoded) ? decoded : null
  }
  return null
}

export function resolveLocaleFromAcceptLanguage(
  header: string | null | undefined,
  activeLocales: readonly SupportedLocale[] = ACTIVE_LOCALES,
): SupportedLocale | null {
  if (!header) return null
  const activeSet = new Set<SupportedLocale>(activeLocales)
  const weighted = header
    .split(",")
    .map((entry, index) => {
      const [rawTag = "", ...params] = entry.split(";").map((part) => part.trim())
      let q = 1
      for (const param of params) {
        if (/^q=/i.test(param)) {
          const parsed = Number(param.slice(2).trim())
          q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
        }
      }
      return { rawTag, q, index }
    })
    .filter((item) => item.q > 0 && item.rawTag.length > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)

  for (const item of weighted) {
    const matched = normalizeLocaleTag(item.rawTag)
    if (matched && activeSet.has(matched)) return matched
  }
  return null
}

export function resolveLocaleFromLanguages(
  languages: readonly string[] | null | undefined,
  activeLocales: readonly SupportedLocale[] = ACTIVE_LOCALES,
): SupportedLocale | null {
  if (!languages || languages.length === 0) return null
  const activeSet = new Set<SupportedLocale>(activeLocales)
  for (const lang of languages) {
    const matched = normalizeLocaleTag(lang)
    if (matched && activeSet.has(matched)) return matched
  }
  return null
}

export function resolveRequestLocale(
  headers: Headers,
  activeLocales: readonly SupportedLocale[] = ACTIVE_LOCALES,
): RequestLocaleResolution {
  const activeSet = new Set<SupportedLocale>(activeLocales)
  const cookieLocale = parseLocaleCookie(headers.get("cookie"))
  if (cookieLocale) {
    return {
      locale: activeSet.has(cookieLocale) ? cookieLocale : BASE_LOCALE,
      source: "cookie",
      hasExplicitCookie: true,
    }
  }
  const negotiated = resolveLocaleFromAcceptLanguage(
    headers.get("accept-language"),
    activeLocales,
  )
  if (negotiated) {
    return {
      locale: negotiated,
      source: "accept_language",
      hasExplicitCookie: false,
    }
  }
  return {
    locale: BASE_LOCALE,
    source: "default",
    hasExplicitCookie: false,
  }
}

export function getBuildTimeLocale(): SupportedLocale {
  if (typeof process === "undefined") return BASE_LOCALE
  const candidate = process.env.ALOOK_BUILD_LOCALE
  return isSupportedLocale(candidate) ? candidate : BASE_LOCALE
}

export function isClientShellPath(pathname: string): boolean {
  for (const prefix of CLIENT_SHELL_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return true
  }
  return false
}

export function isAuthNegotiatedPath(pathname: string): boolean {
  return pathname === "/sign-in" || pathname.startsWith("/sign-in/")
}

export function toAnalyticsLocaleSlug(value: LocalePreference): AnalyticsLocaleSlug {
  if (value === "zh-CN") return "zh-cn"
  if (value === "zh-TW") return "zh-tw"
  return value
}

export function buildLocaleCookieHeader(
  locale: SupportedLocale | null,
  secure: boolean,
): string {
  const attrs = locale === null
    ? `${LOCALE_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`
    : `${LOCALE_COOKIE_NAME}=${encodeURIComponent(locale)}; Path=/; `
      + `Max-Age=${LOCALE_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`
  return secure ? `${attrs}; Secure` : attrs
}

export function readStoredLocalePreference(): LocalePreference {
  if (typeof document !== "undefined") {
    try {
      const fromCookie = parseLocaleCookie(document.cookie)
      if (fromCookie) return fromCookie
    } catch {
      // Sandboxed iframe or opaque origin may deny cookie reads.
    }
  }
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY)
      if (isSupportedLocale(raw)) return raw
    } catch {
      // Storage access denied.
    }
  }
  return "auto"
}

export function subscribeLocalePreference(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === LOCALE_STORAGE_KEY) {
      onStoreChange()
    }
  }
  window.addEventListener(LOCALE_CHANGE_EVENT, onStoreChange)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(LOCALE_CHANGE_EVENT, onStoreChange)
    window.removeEventListener("storage", onStorage)
  }
}

export interface ClientBootstrapEnvironment {
  ssrLocale: SupportedLocale
  pathname: string
  activeLocales: readonly SupportedLocale[]
  cookieHeader: string
  writeCookie: (value: string) => void
  readCookie: () => string
  readLocalStorage: () => string | null
  readSessionGuard: () => string | null
  writeSessionGuard: (value: string) => void
  languages: readonly string[]
  isHttps: boolean
  reload: () => void
}

export interface ClientBootstrapResult {
  runtimeLocale: SupportedLocale
  didReload: boolean
  bootRecord: LocaleBootRecord
}

/**
 * Evaluates pre-hydration locale alignment.
 * On prerendered SSR pages, if desired locale differs from the baked SSR HTML:
 * - Only explicit localStorage overrides attempt a single guarded cookie+reload sync.
 * - If cookies are blocked or the reload guard already fired, hydration stays on
 *   `ssrLocale` so React never throws #418/#425 and zero reload loops occur.
 */
export function evaluateClientLocaleBootstrap(
  env: ClientBootstrapEnvironment,
): ClientBootstrapResult {
  const activeSet = new Set<SupportedLocale>(env.activeLocales)
  const clamp = (loc: SupportedLocale | null): SupportedLocale | null =>
    loc && activeSet.has(loc) ? loc : null

  const cookieLocale = clamp(parseLocaleCookie(env.cookieHeader))
  let desired: SupportedLocale = BASE_LOCALE
  let source: LocaleResolutionSource = "default"

  if (cookieLocale) {
    desired = cookieLocale
    source = "cookie"
  } else {
    const storedRaw = env.readLocalStorage()
    const storedLocale = clamp(isSupportedLocale(storedRaw) ? storedRaw : null)
    if (storedLocale) {
      desired = storedLocale
      source = "local_storage"
    } else {
      const navLocale = resolveLocaleFromLanguages(env.languages, env.activeLocales)
      if (navLocale) {
        desired = navLocale
        source = "navigator"
      }
    }
  }

  if (isClientShellPath(env.pathname)) {
    return {
      runtimeLocale: desired,
      didReload: false,
      bootRecord: {
        locale: desired,
        desired,
        source,
        outcome: "ok",
      },
    }
  }

  // Public SEO pages are deterministic per URL: lock runtime locale to ssrLocale
  // so cookie/browser preferences never trigger reload loops or false drift errors.
  if (!isAuthNegotiatedPath(env.pathname)) {
    return {
      runtimeLocale: env.ssrLocale,
      didReload: false,
      bootRecord: {
        locale: env.ssrLocale,
        desired: env.ssrLocale,
        source: "url",
        outcome: "ok",
      },
    }
  }

  if (desired === env.ssrLocale) {
    return {
      runtimeLocale: env.ssrLocale,
      didReload: false,
      bootRecord: {
        locale: env.ssrLocale,
        desired,
        source,
        outcome: "ok",
      },
    }
  }

  let cookieBlocked = false
  if (source === "local_storage") {
    const guardToken = `${env.ssrLocale}->${desired}`
    const alreadyReloaded = env.readSessionGuard() === guardToken
    try {
      env.writeCookie(buildLocaleCookieHeader(desired, env.isHttps))
      const verified = parseLocaleCookie(env.readCookie()) === desired
      if (!verified) {
        cookieBlocked = true
      } else if (!alreadyReloaded) {
        env.writeSessionGuard(guardToken)
        env.reload()
        return {
          runtimeLocale: env.ssrLocale,
          didReload: true,
          bootRecord: {
            locale: env.ssrLocale,
            desired,
            source,
            outcome: "ok",
          },
        }
      }
    } catch {
      cookieBlocked = true
    }
  }

  return {
    runtimeLocale: env.ssrLocale,
    didReload: false,
    bootRecord: {
      locale: env.ssrLocale,
      desired,
      source,
      outcome: "error",
      errorCode: cookieBlocked ? "cookie_blocked" : "ssr_cookie_drift",
    },
  }
}

export function buildLocaleBootstrapScript(
  ssrLocale: SupportedLocale,
  activeLocales: readonly SupportedLocale[] = ACTIVE_LOCALES,
): string {
  const ssr = JSON.stringify(ssrLocale)
  const ssrLang = JSON.stringify(toBcp47LangTag(ssrLocale))
  const ssrAttr = JSON.stringify(SSR_LOCALE_ATTR)
  if (activeLocales.length <= 1) {
    return (
      `(function(){var d=document.documentElement;d.setAttribute(${ssrAttr},${ssr});d.lang=${ssrLang};`
      + `window.__ALOOK_LOCALE__=${ssr};`
      + `window.__ALOOK_LOCALE_BOOT__={locale:${ssr},desired:${ssr},source:"default",outcome:"ok"};})();`
    )
  }
  const act = JSON.stringify(activeLocales)
  const ck = JSON.stringify(LOCALE_COOKIE_NAME)
  const ls = JSON.stringify(LOCALE_STORAGE_KEY)
  const gd = JSON.stringify(LOCALE_RELOAD_GUARD_KEY)
  const ma = String(LOCALE_COOKIE_MAX_AGE_SECONDS)

  return (
    `(()=>{try{let s=${ssr},a=${act},d=document.documentElement,W=window,L=location,`
    + `ok=v=>a.includes(v),bcp=v=>v==="zh-CN"?"zh-Hans":v==="zh-TW"?"zh-Hant":v,`
    + `rc=()=>{try{let m=document.cookie.match(/(?:^|;\\s*)${LOCALE_COOKIE_NAME}=([^;]*)/),`
    + `v=m?decodeURIComponent(m[1]):"";return ok(v)?v:null}catch{return null}},`
    + `sh=/^\\/[cd](?:\\/|$)/.test(L.pathname),au=/^\\/sign-in(?:\\/|$)/.test(L.pathname);`
    + `d.setAttribute(${ssrAttr},s);`
    + `if(!sh&&!au){W.__ALOOK_LOCALE__=s;d.lang=bcp(s);`
    + `W.__ALOOK_LOCALE_BOOT__={locale:s,desired:s,source:"url",outcome:"ok"};return}`
    + `let de="en",sr="default",c=rc(),l,t,n;`
    + `if(c)de=c,sr="cookie";else{try{let r=localStorage.getItem(${ls});if(ok(r))l=r}catch{}`
    + `if(l)de=l,sr="local_storage";else for(let x of navigator.languages||[]){`
    + `t=String(x||"").trim().toLowerCase().replace(/_/g,"-");`
    + `n=/^en(?:-|$)/.test(t)?"en"`
    + `:/^zh-(?:(?:tw|hk|mo|cht)(?:$|-)|hant(?:$|-))/.test(t)?"zh-TW"`
    + `:/^zh(?:$|-(?:cn|sg|chs)(?:$|-)|-hans(?:$|-))/.test(t)?"zh-CN"`
    + `:/^ja(?:-|$)/.test(t)?"ja"`
    + `:/^ko(?:-|$)/.test(t)?"ko":0;`
    + `if(n&&ok(n)){de=n;sr="navigator";break}}}`
    + `let fn=sh?de:s,ou="ok",er;`
    + `if(!sh&&de!==s){let bl=0;if(sr==="local_storage"){`
    + `let tk=s+"->"+de,pv;try{pv=sessionStorage.getItem(${gd})}catch{}`
    + `try{document.cookie=${ck}+"="+encodeURIComponent(de)+"; Path=/; Max-Age=${ma}; SameSite=Lax"`
    + `+(L.protocol==="https:"?"; Secure":"");`
    + `if(rc()!==de)bl=1;else if(pv!==tk){`
    + `try{sessionStorage.setItem(${gd},tk)}catch{}L.reload();return}}catch{bl=1}}`
    + `ou="error";er=bl?"cookie_blocked":"ssr_cookie_drift"}`
    + `W.__ALOOK_LOCALE__=fn;d.lang=bcp(fn);`
    + `W.__ALOOK_LOCALE_BOOT__={locale:fn,desired:de,source:sr,outcome:ou,errorCode:er}`
    + `}catch{window.__ALOOK_LOCALE__=${ssr}}})();`
  )
}

/**
 * Emits a compact inline script for client-shell routes (`/c`, `/d`) that loads
 * the content-hashed locale dictionary when the Service Worker serves the single
 * precached `en` shell to a non-`en` user. Never emitted on public SSR routes.
 */
export function buildClientShellDictBootstrapScript(
  dictUrls: Readonly<Record<string, string>>,
): string {
  const entries = Object.entries(dictUrls).filter(
    ([loc, url]) => loc !== BASE_LOCALE && typeof url === "string" && url.startsWith("/_next/static/i18n/"),
  )
  if (entries.length === 0) return ""
  const mapJson = JSON.stringify(Object.fromEntries(entries))
  return (
    `(()=>{try{let W=window,l=W.__ALOOK_LOCALE__,m=${mapJson},u=l&&l!=="en"?m[l]:0;`
    + `if(!u||W.__ALOOK_LOCALE_DICT_LOCALE__===l)return;`
    + `W.__ALOOK_LOCALE_DICT_READY__=new Promise(r=>{let s=document.createElement("script");`
    + `s.src=u;s.onload=()=>{delete W.__ALOOK_LOCALE_DICT_READY__;r()};`
    + `s.onerror=()=>{let b=W.__ALOOK_LOCALE_BOOT__;if(b){b.outcome="error";`
    + `b.errorCode=b.errorCode||"dict_load_failed"}W.__ALOOK_LOCALE_DICT_FAILED__=1;`
    + `delete W.__ALOOK_LOCALE_DICT_READY__;r()};`
    + `document.head.appendChild(s)})}catch{}})();`
  )
}

export function getDocumentSsrLocale(): SupportedLocale {
  if (typeof document === "undefined") return BASE_LOCALE
  const attr = document.documentElement.getAttribute(SSR_LOCALE_ATTR)
  return isSupportedLocale(attr) ? attr : BASE_LOCALE
}

export function toCompiledLocale(locale: SupportedLocale | undefined): CompiledLocale {
  return locale && isCompiledLocale(locale) ? locale : BASE_LOCALE
}

export interface ApplyLocalePreferenceOptions {
  reload?: boolean
  surface?: string
  now?: () => number
  reloadPage?: () => void
  trackEvent?: (event: {
    kind: "interaction"
    name: "i18n.locale_switch"
    surface: string
    target: AnalyticsLocaleSlug
    outcome: "ok" | "error"
    errorCode?: string
    durationMs: number
  }) => void
}

export interface ApplyLocalePreferenceResult {
  ok: boolean
  preference: LocalePreference | null
  errorCode?: "invalid_locale" | "cookie_write_failed" | "storage_denied"
}

function emitTelemetryFallback(event: {
  kind: "interaction" | "operation"
  name: string
  surface: string
  target: string
  entrySource?: string
  outcome: "ok" | "error"
  errorCode?: string
  durationMs?: number
}): void {
  void import("@/lib/analytics-foundation")
    .then(({ trackAnalyticsEvent }) => {
      trackAnalyticsEvent(event)
    })
    .catch(() => {})
}

export function applyLocalePreference(
  nextPreference: string,
  options: ApplyLocalePreferenceOptions = {},
): ApplyLocalePreferenceResult {
  const now = options.now ?? (() => (
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now()
  ))
  const startedAt = now()
  const surface = options.surface ?? "language_settings"
  const emit = options.trackEvent ?? emitTelemetryFallback

  if (!isLocalePreference(nextPreference)) {
    emit({
      kind: "interaction",
      name: "i18n.locale_switch",
      surface,
      target: "auto",
      outcome: "error",
      errorCode: "invalid_locale",
      durationMs: Math.max(0, Math.round(now() - startedAt)),
    })
    return { ok: false, preference: null, errorCode: "invalid_locale" }
  }

  let cookieError = false
  let storageError = false
  const isHttps = typeof window !== "undefined" && window.location?.protocol === "https:"
  const nextLocale = nextPreference === "auto" ? null : nextPreference

  if (typeof document !== "undefined") {
    try {
      document.cookie = buildLocaleCookieHeader(nextLocale, isHttps)
      const verified = parseLocaleCookie(document.cookie)
      if (nextLocale !== null && verified !== nextLocale) {
        cookieError = true
      }
    } catch {
      cookieError = true
    }
  }

  if (typeof window !== "undefined") {
    try {
      if (nextLocale === null) {
        window.localStorage.removeItem(LOCALE_STORAGE_KEY)
      } else {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, nextLocale)
      }
    } catch {
      storageError = true
    }
    try {
      window.sessionStorage.removeItem(LOCALE_RELOAD_GUARD_KEY)
    } catch {
      // Ignore sessionStorage restrictions.
    }
    window.dispatchEvent(new Event(LOCALE_CHANGE_EVENT))
  }

  const errorCode = cookieError
    ? "cookie_write_failed"
    : storageError
      ? "storage_denied"
      : undefined

  emit({
    kind: "interaction",
    name: "i18n.locale_switch",
    surface,
    target: toAnalyticsLocaleSlug(nextPreference),
    outcome: errorCode ? "error" : "ok",
    ...(errorCode ? { errorCode } : {}),
    durationMs: Math.max(0, Math.round(now() - startedAt)),
  })

  if (options.reload !== false && typeof window !== "undefined") {
    const reloadPage = options.reloadPage ?? (() => window.location.reload())
    reloadPage()
  }

  return {
    ok: !errorCode,
    preference: nextPreference,
    ...(errorCode ? { errorCode } : {}),
  }
}

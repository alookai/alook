/// <reference lib="webworker" />
import type { PrecacheEntry, SerwistGlobalConfig } from "serwist"
import { NavigationRoute, Serwist, Strategy } from "serwist"
import { isPublicAssetResponse, publicFaviconQueryParameter, restrictPublicPrecacheRoutes } from "../lib/service-worker/public-cache"
import { publicWorkerCacheNames, publicWorkerRuntimeCacheNames } from "../lib/service-worker/cache-identity"
import { createPublicRuntimeCaching, warmPublicAssets } from "../lib/service-worker/public-cache-runtime"
import { createPublicWorkerScriptResponsePlugin } from "../lib/service-worker/worker-script-response"

import { clearOutdatedPublicWorkerCaches } from "../lib/service-worker/public-cache-storage"
import { communityShellHash, isCommunityShellAssetRequest, isCommunityShellNavigation, isCommunityShellResponse } from "../lib/service-worker/community-shell"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import {
  BUSINESS_UPDATE_MARKER,
  CURRENT_DOCUMENT_REQUEST,
  WARM_COMMUNITY_ENTRY_ASSETS,
  WORKER_VERSION_PROBE,
  businessUpdateMarker,
  navigateLegacyBusinessWindow,
  parseBusinessUpdateMarker,
} from "../lib/service-worker/business-upgrade"
import { WEB_BUILD_ID } from "../lib/web-build"
import {
  WEB_NOTIFICATION_CLEAR_VIEWER,
  WEB_NOTIFICATION_DISMISS_CONVERSATION,
  WEB_NOTIFICATION_SHOW,
  createWebNotificationDeduper,
  handleWebNotificationClearViewer,
  handleWebNotificationClick,
  handleWebNotificationDismissConversation,
  handleWebNotificationShow,
} from "../lib/service-worker/web-notifications"

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined
    __ALOOK_COMMUNITY_ENTRY_ASSETS?: readonly string[]
    __ALOOK_LOCALE_DICT_URLS?: Readonly<Record<string, string>>
  }
}

declare const self: ServiceWorkerGlobalScope

const entries = self.__SW_MANIFEST ?? []
const communityEntryAssets = Array.isArray(self.__ALOOK_COMMUNITY_ENTRY_ASSETS) ? self.__ALOOK_COMMUNITY_ENTRY_ASSETS : []
const localeDictUrls =
  self.__ALOOK_LOCALE_DICT_URLS && typeof self.__ALOOK_LOCALE_DICT_URLS === "object"
    ? self.__ALOOK_LOCALE_DICT_URLS
    : {}
const shells = entries.map(entry => typeof entry === "string" ? entry : entry.url).filter(url => communityShellHash(url))
if (shells.length !== 1) throw new Error("A complete public community shell is required")
const shellUrl = shells[0]

const runtimeCaching = createPublicRuntimeCaching(self.location.origin, {
  code: { maxEntries: 80, maxAgeSeconds: 30 * 24 * 60 * 60 },
  fonts: { maxEntries: 160, maxAgeSeconds: 30 * 24 * 60 * 60 },
  images: { maxEntries: 128, maxAgeSeconds: 7 * 24 * 60 * 60 },
  assets: { maxEntries: 500, maxAgeSeconds: 30 * 24 * 60 * 60 },
})
const appAssetsCacheName = publicWorkerRuntimeCacheNames().assets
const appAssetsHandler = runtimeCaching.find(
  route => route.handler instanceof Strategy && route.handler.cacheName === appAssetsCacheName,
)?.handler as Strategy | undefined

const serwist = new Serwist({
  precacheEntries: entries,
  cacheId: publicWorkerCacheNames().cacheId,
  clientsClaim: false,
  skipWaiting: true,
  runtimeCaching,
  precacheOptions: {
    cacheName: publicWorkerCacheNames().precache,
    cleanURLs: false,
    directoryIndex: null,
    ignoreURLParametersMatching: [publicFaviconQueryParameter],
    plugins: [createPublicWorkerScriptResponsePlugin(self.location.origin), {
      requestWillFetch: async ({ request }) => new Request(request, { credentials: "omit", redirect: "error" }),
      cacheWillUpdate: async ({ request, response }) => (
        new URL(request.url).pathname === shellUrl
          ? await isCommunityShellResponse(request, response, shellUrl)
          : isPublicAssetResponse(request, response)
      ) ? response : null,
    }],
  },
})

const RELOAD_NAVIGATION_TIMEOUT_MS = 4_000
const UPGRADE_NAVIGATION_TIMEOUT_MS = 8_000
const currentUpdateMarker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
const webNotificationDeduper = createWebNotificationDeduper()

function isUpgradeNavigation(url: URL): boolean {
  const parsed = parseBusinessUpdateMarker(url.searchParams.get(BUSINESS_UPDATE_MARKER))
  if (!parsed) return false
  const colon = parsed.marker.indexOf(":")
  const schemaVersion = Number.parseInt(colon === -1 ? parsed.marker : parsed.marker.slice(0, colon), 10)
  if (schemaVersion < BUSINESS_SCHEMA_VERSION) return false
  if (schemaVersion > BUSINESS_SCHEMA_VERSION) return true
  return colon !== -1 && parsed.marker !== currentUpdateMarker
}

restrictPublicPrecacheRoutes(serwist, self.location.origin)
const shellHandler = serwist.createHandlerBoundToUrl(new URL(shellUrl, self.location.origin).href)
serwist.registerCapture(({ request }) => isCommunityShellAssetRequest(request, self.location.origin, shellUrl), shellHandler)
const navigation = new NavigationRoute(async options => {
  const cacheMode = options.request.cache
  const upgradeNavigation = isUpgradeNavigation(options.url)
  if (!upgradeNavigation && cacheMode !== "reload" && cacheMode !== "no-cache") return shellHandler(options)
  const timeoutMs = upgradeNavigation ? UPGRADE_NAVIGATION_TIMEOUT_MS : RELOAD_NAVIGATION_TIMEOUT_MS
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new DOMException("Navigation timed out", "AbortError"))
    }, timeoutMs)
  })
  try {
    const reloadRequest = new Request(options.request.url, {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "manual",
    })
    const fetchNavigation = async (): Promise<Response> => {
      const response = await fetch(reloadRequest, { signal: controller.signal })
      if (
        upgradeNavigation
        && response.type !== "opaqueredirect"
        && response.status >= 200
        && response.status < 300
        && response.status !== 204
        && response.status !== 205
      ) {
        const onAbort = () => {
          const body = response.body
          if (body && !body.locked && typeof body.cancel === "function") {
            void Promise.resolve(body.cancel()).catch(() => {})
          }
        }
        controller.signal.addEventListener("abort", onAbort, { once: true })
        try {
          const body = await response.arrayBuffer()
          return new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: new Headers(response.headers),
          })
        } finally {
          controller.signal.removeEventListener("abort", onAbort)
        }
      }
      return response
    }
    const response = await Promise.race([fetchNavigation(), timeout])
    if (response.type === "opaqueredirect" || (response.status >= 200 && response.status < 400)) return response
    return await serwist.matchPrecache(shellUrl) ?? response
  } catch (error) {
    const cached = await serwist.matchPrecache(shellUrl)
    if (cached) return cached
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
})
const matchNavigation = navigation.match
navigation.match = options => isCommunityShellNavigation(options.request, self.location.origin) && matchNavigation(options)
serwist.registerRoute(navigation)
serwist.addEventListeners()

self.addEventListener("install", event => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener("activate", event => event.waitUntil((async () => {
  await clearOutdatedPublicWorkerCaches()
  if (!await serwist.matchPrecache(shellUrl)) throw new Error("Current community shell unavailable")
  await self.clients.claim()
})()))

self.addEventListener("message", event => {
  if (event.data?.type === "SKIP_WAITING") {
    event.waitUntil(self.skipWaiting())
    return
  }
  if (event.data?.type === WORKER_VERSION_PROBE) {
    event.ports[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    return
  }
  if (event.data?.type === WARM_COMMUNITY_ENTRY_ASSETS) {
    if (event.data.buildId !== WEB_BUILD_ID || !appAssetsHandler) return
    const locale = typeof event.data.locale === "string" ? event.data.locale : undefined
    const localeDictUrl =
      locale && Object.prototype.hasOwnProperty.call(localeDictUrls, locale)
        ? localeDictUrls[locale]
        : undefined
    const assetsToWarm = localeDictUrl
      ? [...communityEntryAssets, localeDictUrl]
      : communityEntryAssets
    if (assetsToWarm.length === 0) return
    event.waitUntil(warmPublicAssets(self.location.origin, assetsToWarm, appAssetsHandler, event))
    return
  }
  if (event.data?.type === WEB_NOTIFICATION_SHOW) {
    event.waitUntil(handleWebNotificationShow(self, event.data.payload, webNotificationDeduper))
    return
  }
  if (event.data?.type === WEB_NOTIFICATION_DISMISS_CONVERSATION) {
    event.waitUntil(handleWebNotificationDismissConversation(
      self.registration,
      event.data.viewerUserId,
      event.data.targetId,
    ))
    return
  }
  if (event.data?.type === WEB_NOTIFICATION_CLEAR_VIEWER) {
    event.waitUntil(handleWebNotificationClearViewer(self.registration, event.data.viewerUserId))
    return
  }
  if (event.data?.type !== CURRENT_DOCUMENT_REQUEST) return
  event.waitUntil((async () => {
    let navigating = false
    try {
      const source = event.source
      if (source && "id" in source
        && event.data.schemaVersion === BUSINESS_SCHEMA_VERSION
        && (event.data.buildId === undefined || event.data.buildId === WEB_BUILD_ID)
        && await serwist.matchPrecache(shellUrl)) {
        const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
        const client = clients.find(candidate => candidate.id === source.id)
        if (client) {
          navigating = await navigateLegacyBusinessWindow(
            client, self.location.origin, BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID, event.data.explicitRetry === true,
          )
        }
      }
    } catch {
      navigating = false
    }
    event.ports[0]?.postMessage({ navigating })
  })())
})

self.addEventListener("notificationclick", event => {
  event.waitUntil(handleWebNotificationClick(self, event))
})

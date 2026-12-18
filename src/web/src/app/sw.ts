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
import { BUSINESS_UPDATE_MARKER, CURRENT_DOCUMENT_REQUEST, WARM_COMMUNITY_ENTRY_ASSETS, WORKER_VERSION_PROBE, businessUpdateUrl } from "../lib/service-worker/business-upgrade"
import { WEB_BUILD_ID } from "../lib/web-build"

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined
    __ALOOK_COMMUNITY_ENTRY_ASSETS?: readonly string[]
  }
}

declare const self: ServiceWorkerGlobalScope

const entries = self.__SW_MANIFEST ?? []
const communityEntryAssets = Array.isArray(self.__ALOOK_COMMUNITY_ENTRY_ASSETS) ? self.__ALOOK_COMMUNITY_ENTRY_ASSETS : []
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
  skipWaiting: false,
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

restrictPublicPrecacheRoutes(serwist, self.location.origin)
serwist.registerCapture(({ request }) => isCommunityShellAssetRequest(request, self.location.origin, shellUrl), serwist.createHandlerBoundToUrl(shellUrl))
const navigation = new NavigationRoute(serwist.createHandlerBoundToUrl(shellUrl))
const matchNavigation = navigation.match
navigation.match = options => isCommunityShellNavigation(options.request, self.location.origin) && matchNavigation(options)
serwist.registerRoute(navigation)
serwist.addEventListeners()

self.addEventListener("activate", event => event.waitUntil((async () => {
  await clearOutdatedPublicWorkerCaches()
  if (!await serwist.matchPrecache(shellUrl)) throw new Error("Current community shell unavailable")
  await self.clients.claim()
})()))

self.addEventListener("message", event => {
  if (event.data?.type === WORKER_VERSION_PROBE) {
    event.ports[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    return
  }
  if (event.data?.type === WARM_COMMUNITY_ENTRY_ASSETS) {
    if (event.data.buildId !== WEB_BUILD_ID || !appAssetsHandler || communityEntryAssets.length === 0) return
    event.waitUntil(warmPublicAssets(self.location.origin, communityEntryAssets, appAssetsHandler, event))
    return
  }
  if (event.data?.type !== CURRENT_DOCUMENT_REQUEST) return
  event.waitUntil((async () => {
    try {
      const source = event.source
      if (!source || !("id" in source) || event.data.schemaVersion !== BUSINESS_SCHEMA_VERSION
        || (event.data.buildId !== undefined && event.data.buildId !== WEB_BUILD_ID) || !await serwist.matchPrecache(shellUrl)) {
        event.ports[0]?.postMessage({ navigating: false })
        return
      }
      const client = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).find(c => c.id === source.id)
      if (!client || new URL(client.url).origin !== self.location.origin) { event.ports[0]?.postMessage({ navigating: false }); return }
      const url = new URL(client.url)
      if (event.data.explicitRetry === true) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
      const next = businessUpdateUrl(url.href, BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
      event.ports[0]?.postMessage({ navigating: next ? Boolean(await client.navigate(next)) : false })
    } catch {
      event.ports[0]?.postMessage({ navigating: false })
    }
  })())
})

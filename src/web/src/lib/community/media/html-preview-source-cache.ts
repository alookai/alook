import {
  hasForbiddenHtmlPreviewViewportHeight,
  MAX_WORKER_HTML_PREVIEW_BYTES,
} from "@alook/shared/html-preview-rules"
import { isHtmlPreviewSourceCacheKey } from "@/lib/persisted-account-store"
import { createAttachmentChannelPreviewCache } from "./attachment-channel-preview-cache"
import {
  capturePersistedPreviewOwner,
  previewRecordSizeBytes,
} from "./preview-cache-utils"
export { isHtmlPreviewSourceCacheKey }

const MAX_CACHED_HTML_PREVIEW_BYTES = MAX_WORKER_HTML_PREVIEW_BYTES
const MAX_IDB_TOTAL_BYTES = 8 * 1024 * 1024
const textEncoder = new TextEncoder()

export const htmlPreviewSourceSizeBytes = previewRecordSizeBytes

function isValidHtmlPreviewSource(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.trim().length > 0
    && !value.includes("\0")
    && value.length <= MAX_CACHED_HTML_PREVIEW_BYTES
    && textEncoder.encode(value).byteLength <= MAX_CACHED_HTML_PREVIEW_BYTES
    && !hasForbiddenHtmlPreviewViewportHeight(value)
  )
}

const cache = createAttachmentChannelPreviewCache({
  cachePrefix: "alook:html-preview-source:",
  versionPrefix: "alook:html-preview-source:v1:",
  valueField: "source",
  maxMemoryEntries: 32,
  maxIdbEntries: 24,
  maxTotalBytes: { limit: MAX_IDB_TOTAL_BYTES, sizeOf: htmlPreviewSourceSizeBytes },
  isCacheKey: isHtmlPreviewSourceCacheKey,
  isValidValue: isValidHtmlPreviewSource,
})

export const invalidateHtmlPreviewSourceMemoryCache = cache.invalidateMemory
export const captureHtmlPreviewSourceOwner = capturePersistedPreviewOwner
export const readHtmlPreviewMemorySource = cache.readMemory
export const writeHtmlPreviewMemorySource = cache.writeMemory
export const readHtmlPreviewSource = cache.read
export const saveHtmlPreviewSource = cache.save
export const loadHtmlPreviewSource = cache.load
export const warmHtmlPreviewMemorySources = cache.warm
export const clearHtmlPreviewSourceChannels = cache.clearChannels

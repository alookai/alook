import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview"
import { isGenUiSourceCacheKey } from "@/lib/persisted-account-store"
import { createAttachmentChannelPreviewCache } from "./attachment-channel-preview-cache"
import {
  capturePersistedPreviewOwner,
  previewRecordSizeBytes,
} from "./preview-cache-utils"
export { isGenUiSourceCacheKey }

const textEncoder = new TextEncoder()

export const genUiSourceSizeBytes = previewRecordSizeBytes

function isValidGenUiSource(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && textEncoder.encode(value).byteLength <= MAX_GENUI_BYTES
}

const cache = createAttachmentChannelPreviewCache({
  cachePrefix: "alook:genui-source:",
  versionPrefix: "alook:genui-source:v1:",
  valueField: "source",
  maxMemoryEntries: 128,
  maxIdbEntries: 64,
  isCacheKey: isGenUiSourceCacheKey,
  isValidValue: isValidGenUiSource,
})

export const invalidateGenUiSourceMemoryCache = cache.invalidateMemory
export const captureGenUiSourceOwner = capturePersistedPreviewOwner
export const readGenUiMemorySource = cache.readMemory
export const writeGenUiMemorySource = cache.writeMemory
export const readGenUiSource = cache.read
export const saveGenUiSource = cache.save
export const loadGenUiSource = cache.load
export const warmGenUiMemorySources = cache.warm
export const clearGenUiSourceChannels = cache.clearChannels

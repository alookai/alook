import { isDesktop, isMobile, isTauri, tauriInvoke } from "@alook/shared"
import { useSyncExternalStore } from "react"
import { canWriteWebClipboardImage } from "@/lib/clipboard"
import { FILE_SAVE_MAX_BYTES } from "@/lib/file-save"
import { DESKTOP_CLIPBOARD_MAX_BYTES } from "@/lib/community/media/share-image-export"

export type TransferCapabilities = Readonly<{
  copyText: boolean
  copyImage: boolean
  saveImageToPhotos: boolean
  saveVideoToPhotos: boolean
  saveToFiles: boolean
  shareText: boolean
  shareFile: boolean
  shareIn: boolean
  maxFileBytes: number
  maxCopyImageBytes: number
  nativeMobileTransfer: boolean
}>

type NativeMobileCapabilitiesResponse = {
  saveToPhotos?: unknown
  saveVideoToPhotos?: unknown
  saveToFiles?: unknown
  shareOut?: unknown
  shareIn?: unknown
  copyImage?: unknown
  maxFileBytes?: unknown
  maxCopyImageBytes?: unknown
}

const SERVER_CAPABILITIES: TransferCapabilities = Object.freeze({
  copyText: true,
  copyImage: false,
  saveImageToPhotos: false,
  saveVideoToPhotos: false,
  saveToFiles: true,
  shareText: false,
  shareFile: false,
  shareIn: false,
  maxFileBytes: FILE_SAVE_MAX_BYTES,
  maxCopyImageBytes: DESKTOP_CLIPBOARD_MAX_BYTES,
  nativeMobileTransfer: false,
})

const DESKTOP_CAPABILITIES: TransferCapabilities = Object.freeze({
  copyText: true,
  copyImage: true,
  saveImageToPhotos: false,
  saveVideoToPhotos: false,
  saveToFiles: true,
  shareText: false,
  shareFile: false,
  shareIn: false,
  maxFileBytes: FILE_SAVE_MAX_BYTES,
  maxCopyImageBytes: DESKTOP_CLIPBOARD_MAX_BYTES,
  nativeMobileTransfer: false,
})

const LEGACY_MOBILE_BASE: TransferCapabilities = Object.freeze({
  copyText: true,
  copyImage: true,
  saveImageToPhotos: true,
  saveVideoToPhotos: false,
  saveToFiles: true,
  shareText: false,
  shareFile: false,
  shareIn: false,
  maxFileBytes: FILE_SAVE_MAX_BYTES,
  maxCopyImageBytes: DESKTOP_CLIPBOARD_MAX_BYTES,
  nativeMobileTransfer: false,
})

const LEGACY_MOBILE_WITH_WEB_SHARE: TransferCapabilities = Object.freeze({
  ...LEGACY_MOBILE_BASE,
  shareText: true,
})

type CachedProbe = {
  invokeRef: unknown
  resolved: TransferCapabilities | null
  pending: Promise<TransferCapabilities> | null
}

let cachedProbe: CachedProbe | null = null
let cachedWebSnapshot: TransferCapabilities | null = null
let testOverride: TransferCapabilities | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

function getTauriInvokeRef(): unknown {
  if (typeof window === "undefined") return null
  const tauri = (window as { __TAURI__?: { core?: { invoke?: unknown } } }).__TAURI__
  return tauri?.core?.invoke ?? null
}

function canWebShareText(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.share === "function"
}

function canWebShareFile(): boolean {
  if (!canWebShareText() || typeof navigator.canShare !== "function" || typeof File === "undefined") {
    return false
  }
  try {
    return navigator.canShare({ files: [new File([], "probe.png", { type: "image/png" })] })
  } catch {
    return false
  }
}

function computeWebCapabilities(): TransferCapabilities {
  const copyImage = canWriteWebClipboardImage()
  const shareText = canWebShareText()
  const shareFile = canWebShareFile()
  if (
    cachedWebSnapshot
    && cachedWebSnapshot.copyImage === copyImage
    && cachedWebSnapshot.shareText === shareText
    && cachedWebSnapshot.shareFile === shareFile
  ) {
    return cachedWebSnapshot
  }
  cachedWebSnapshot = Object.freeze({
    copyText: true,
    copyImage,
    saveImageToPhotos: false,
    saveVideoToPhotos: false,
    saveToFiles: true,
    shareText,
    shareFile,
    shareIn: false,
    maxFileBytes: FILE_SAVE_MAX_BYTES,
    maxCopyImageBytes: DESKTOP_CLIPBOARD_MAX_BYTES,
    nativeMobileTransfer: false,
  })
  return cachedWebSnapshot
}

function legacyMobileCapabilities(): TransferCapabilities {
  return canWebShareText() ? LEGACY_MOBILE_WITH_WEB_SHARE : LEGACY_MOBILE_BASE
}

function parseNativeMobileCapabilities(raw: unknown): TransferCapabilities | null {
  if (typeof raw !== "object" || raw === null) return null
  const value = raw as NativeMobileCapabilitiesResponse
  if (
    typeof value.saveToPhotos !== "boolean"
    || typeof value.saveVideoToPhotos !== "boolean"
    || typeof value.saveToFiles !== "boolean"
    || typeof value.shareOut !== "boolean"
    || typeof value.copyImage !== "boolean"
  ) {
    return null
  }
  const maxFileBytes =
    typeof value.maxFileBytes === "number" && Number.isFinite(value.maxFileBytes) && value.maxFileBytes > 0
      ? value.maxFileBytes
      : FILE_SAVE_MAX_BYTES
  const maxCopyImageBytes =
    typeof value.maxCopyImageBytes === "number"
    && Number.isFinite(value.maxCopyImageBytes)
    && value.maxCopyImageBytes > 0
      ? value.maxCopyImageBytes
      : DESKTOP_CLIPBOARD_MAX_BYTES
  return Object.freeze({
    copyText: true,
    copyImage: value.copyImage,
    saveImageToPhotos: value.saveToPhotos,
    saveVideoToPhotos: value.saveVideoToPhotos,
    saveToFiles: value.saveToFiles,
    shareText: value.shareOut || canWebShareText(),
    shareFile: value.shareOut,
    shareIn: value.shareIn === true,
    maxFileBytes,
    maxCopyImageBytes,
    nativeMobileTransfer: true,
  })
}

function getServerTransferCapabilities(): TransferCapabilities {
  return testOverride ?? SERVER_CAPABILITIES
}

export function getTransferCapabilities(): TransferCapabilities {
  if (testOverride) return testOverride
  if (typeof window === "undefined") return SERVER_CAPABILITIES
  if (isTauri() && isMobile()) {
    const invokeRef = getTauriInvokeRef()
    if (cachedProbe && cachedProbe.invokeRef === invokeRef && cachedProbe.resolved) {
      return cachedProbe.resolved
    }
    return legacyMobileCapabilities()
  }
  if (isTauri() && isDesktop()) {
    return DESKTOP_CAPABILITIES
  }
  return computeWebCapabilities()
}

export async function probeMobileTransferCapabilities(): Promise<TransferCapabilities> {
  if (testOverride) return testOverride
  if (typeof window === "undefined" || !(isTauri() && isMobile())) {
    return getTransferCapabilities()
  }
  const invokeRef = getTauriInvokeRef()
  if (typeof invokeRef !== "function") {
    return legacyMobileCapabilities()
  }
  if (cachedProbe && cachedProbe.invokeRef === invokeRef) {
    if (cachedProbe.resolved) return cachedProbe.resolved
    if (cachedProbe.pending) return cachedProbe.pending
  }
  const entry: CachedProbe = { invokeRef, resolved: null, pending: null }
  cachedProbe = entry
  const promise = tauriInvoke<NativeMobileCapabilitiesResponse>("mobile_transfer_capabilities")
    .then((raw) => parseNativeMobileCapabilities(raw) ?? legacyMobileCapabilities())
    .catch(() => legacyMobileCapabilities())
    .then((caps) => {
      if (cachedProbe === entry) {
        entry.resolved = caps
        entry.pending = null
        emitChange()
      }
      return caps
    })
  entry.pending = promise
  return promise
}

function subscribeTransferCapabilities(listener: () => void): () => void {
  listeners.add(listener)
  if (!testOverride && typeof window !== "undefined" && isTauri() && isMobile()) {
    void probeMobileTransferCapabilities()
  }
  return () => {
    listeners.delete(listener)
  }
}

export function useTransferCapabilities(): TransferCapabilities {
  return useSyncExternalStore(
    subscribeTransferCapabilities,
    getTransferCapabilities,
    getServerTransferCapabilities,
  )
}

export function resetTransferCapabilitiesForTest(): void {
  cachedProbe = null
  cachedWebSnapshot = null
  testOverride = null
  emitChange()
}

export function setTransferCapabilitiesOverrideForTest(
  caps: (Omit<TransferCapabilities, "shareIn"> & { shareIn?: boolean }) | null,
): void {
  testOverride = caps ? Object.freeze({ ...caps, shareIn: caps.shareIn ?? false }) : null
  emitChange()
}

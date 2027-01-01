const OWNER_SIGN_CONTEXT: unique symbol = Symbol("alook.ownerSignContext")

export type OwnerSignSpec =
  | {
    kind: "control"
    scope: string
    machineId?: string
    payload: Record<string, unknown>
    bodyField?: "ownerAuth" | "remoteTeardownOwnerAuth"
    secondaryControl?: {
      field: "remoteTeardownOwnerAuth"
      scope: string
      machineId?: string
      payload: Record<string, unknown>
    }
    patchBody?: Record<string, unknown>
    enforce?: boolean
  }
  | {
    kind: "multi_bot_bind"
    bots: readonly { botId: string; machineId: string; name: string; description?: string; seedMemoryMd?: string }[]
    enforce?: boolean
  }
  | {
    kind: "message"
    conversationRef: string
    replyToRef?: string | null
    dmRecipientHandle?: string
    enforce?: boolean
  }

export class OwnerEgressDeniedError extends Error {
  readonly code: string
  readonly userFacing: boolean
  constructor(code: string, message: string, opts?: { userFacing?: boolean }) {
    super(message)
    this.name = "OwnerEgressDeniedError"
    this.code = code
    this.userFacing = opts?.userFacing === true
  }
}

export const isOwnerSignCancelled = (err: unknown): boolean =>
  Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === "OWNER_SIGN_CANCELLED")

export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

export const normalizeOwnerAuthPath = (raw: string): string =>
  (raw.trim().replace(/^https?:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0] ?? "").replace(/\/+$/, "") || "/"

export const CHANNEL_MSG_RE = /^\/api\/community\/channels\/([^/]+)\/messages$/
export const FORWARD_MSG_RE = /^\/api\/community\/messages\/forward$/

let signingActiveCheck: ((ownerUserId?: string | null) => boolean) | null = null
let skipLazySigningCheck: ((ownerUserId?: string | null) => boolean) | null = null

export const withOwnerSign = <T extends object | undefined>(options: T, spec: OwnerSignSpec | null): T =>
  (spec ? ({ ...(options ?? {}), [OWNER_SIGN_CONTEXT]: spec } as T) : options)

export const readOwnerSignContext = (options: unknown): OwnerSignSpec | undefined =>
  isPlainRecord(options)
    ? ((options as Record<symbol, unknown>)[OWNER_SIGN_CONTEXT] as OwnerSignSpec | undefined)
    : undefined

export function stripOwnerSignContext<T extends object>(options: T): T {
  if (!(OWNER_SIGN_CONTEXT in options)) return options
  const clone = { ...options } as Record<string | symbol, unknown>
  delete clone[OWNER_SIGN_CONTEXT]
  return clone as T
}

export function needsLazyOwnerSigning(
  method: string,
  pathname: string,
  options: unknown,
  ownerUserId?: string | null,
): boolean {
  if (skipLazySigningCheck?.(ownerUserId)) return false
  if (readOwnerSignContext(options) !== undefined) return true
  return method.toUpperCase() === "POST" && (CHANNEL_MSG_RE.test(pathname) || FORWARD_MSG_RE.test(pathname))
}

export const registerOwnerSigningActiveCheck = (fn: (ownerUserId?: string | null) => boolean): void => {
  signingActiveCheck = fn
}

export const registerSkipLazyOwnerSigningCheck = (fn: (ownerUserId?: string | null) => boolean): void => {
  skipLazySigningCheck = fn
}

export const isOwnerSigningActive = (ownerUserId?: string | null): boolean =>
  signingActiveCheck ? signingActiveCheck(ownerUserId) : false

export function parseDeviceUa(ua = typeof navigator === "undefined" ? "" : navigator.userAgent || ""): {
  browser: string
  os?: string
  desktopOs?: "Mac" | "Windows" | "Linux"
  hasUa: boolean
} {
  const desktopOs = /Mac/.test(ua) ? "Mac" : /Win/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : undefined
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Alook"
  const os = ua
    .match(/iPhone|iPad|Android|Macintosh|Mac OS|Windows|Linux/)?.[0]
    ?.replace(/Macintosh|Mac OS/, "Mac")
  return { browser, ...(os ? { os } : {}), ...(desktopOs ? { desktopOs } : {}), hasUa: Boolean(ua) }
}

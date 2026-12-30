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
  constructor(code: string, message: string) {
    super(message)
    this.name = "OwnerEgressDeniedError"
    this.code = code
  }
}

export const isOwnerSignCancelled = (err: unknown): boolean =>
  Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === "OWNER_SIGN_CANCELLED")

const AUTO_SIGNED_PATTERNS: readonly [string, RegExp][] = [
  ["POST", /^\/api\/community\/channels\/[^/]+\/messages$/],
  ["POST", /^\/api\/community\/messages\/forward$/],
]

let signingActiveCheck: ((ownerUserId?: string | null) => boolean) | null = null
let skipLazySigningCheck: ((ownerUserId?: string | null) => boolean) | null = null

export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

export const normalizeOwnerAuthPath = (raw: string): string =>
  (raw.trim().replace(/^https?:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0] ?? "").replace(/\/+$/, "") || "/"

export const withOwnerSign = <T extends object | undefined>(options: T, spec: OwnerSignSpec | null): T =>
  (spec ? ({ ...(options ?? {}), [OWNER_SIGN_CONTEXT]: spec } as T) : options)

export const readOwnerSignContext = (options: unknown): OwnerSignSpec | undefined => {
  if (!isPlainRecord(options)) return undefined
  return (options as Record<symbol, unknown>)[OWNER_SIGN_CONTEXT] as OwnerSignSpec | undefined
}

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
  const upper = method.toUpperCase()
  return AUTO_SIGNED_PATTERNS.some(([m, re]) => m === upper && re.test(pathname))
}

export const registerOwnerSigningActiveCheck = (fn: (ownerUserId?: string | null) => boolean): void => {
  signingActiveCheck = fn
}

export const registerSkipLazyOwnerSigningCheck = (fn: (ownerUserId?: string | null) => boolean): void => {
  skipLazySigningCheck = fn
}

export const isOwnerSigningActive = (ownerUserId?: string | null): boolean =>
  signingActiveCheck ? signingActiveCheck(ownerUserId) : false

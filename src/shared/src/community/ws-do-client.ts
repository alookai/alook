import { DEV_WS_DO_URL, createLogger, type Logger } from "../index"

const log = createLogger({ service: "broadcast" })

export interface FetcherLike {
  fetch(input: string, init?: RequestInit): Promise<Response>
}

export interface WsDoEnv {
  WS_DO_WORKER?: FetcherLike
  DEV_WS_DO_URL?: string
  ALOOK_INTERNAL_TOKEN?: string
}

function withInternalTokenHeader(init: RequestInit, internalToken?: string): RequestInit {
  const token = internalToken?.trim()
  if (!token) return init
  const headers = new Headers(init.headers)
  if (!headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`)
  }
  return { ...init, headers }
}

export function withInternalTokenFetcher<T extends { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> }>(
  binding: T,
  internalToken?: string,
): T {
  const token = internalToken?.trim()
  if (!token) return binding
  return {
    fetch(input: RequestInfo | URL, init?: RequestInit) {
      if (typeof input === "string" || input instanceof URL) {
        return binding.fetch(input, withInternalTokenHeader(init ?? {}, token))
      }
      const headers = new Headers(input.headers)
      if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value))
      if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`)
      return binding.fetch(new Request(input, { ...init, headers }))
    },
  } as T
}

export async function fetchViaBindingOrDevFallback(
  binding: FetcherLike | undefined,
  fallbackBaseUrl: string,
  path: string,
  init: RequestInit,
  opts: { logPrefix: string; log: Logger; label?: string; type?: string; internalToken?: string },
): Promise<Response> {
  const requestInit = withInternalTokenHeader(init, opts.internalToken)
  if (process.env.NODE_ENV !== "development") {
    if (!binding) {
      throw new Error(`${opts.logPrefix}: service binding is required outside development`)
    }
    return binding.fetch(`http://internal${path}`, requestInit)
  }

  const { logPrefix, log: logger, label, type } = opts
  let bindingAttempted = false

  if (binding) {
    bindingAttempted = true
    try {
      const res = await binding.fetch(`http://internal${path}`, requestInit)
      if (res.ok) return res
      if (res.status >= 400 && res.status < 500) {
        logger.warn(`${logPrefix} service-binding non-ok (client-error)`, {
          label,
          type,
          path,
          status: res.status,
        })
        return res
      }
      logger.warn(`${logPrefix} service-binding non-ok`, {
        label,
        type,
        path,
        status: res.status,
      })
    } catch (err) {
      logger.warn(`${logPrefix} service-binding threw, falling back`, {
        label,
        type,
        path,
        err: String(err),
      })
    }
  }

  try {
    const res = await fetch(`${fallbackBaseUrl}${path}`, requestInit)
    if (!res.ok) {
      logger.error(`${logPrefix} HTTP fallback non-ok`, {
        label,
        type,
        path,
        status: res.status,
        url: fallbackBaseUrl,
      })
    } else if (bindingAttempted) {
      logger.info(`${logPrefix} HTTP fallback recovered`, { label, type, path })
    }
    return res
  } catch (err) {
    logger.error(`${logPrefix} HTTP fallback threw`, {
      label,
      type,
      path,
      url: fallbackBaseUrl,
      err: String(err),
    })
    throw err
  }
}

export async function wsDoFetch(
  env: WsDoEnv,
  path: string,
  init: RequestInit,
  opts?: { label?: string; type?: string },
): Promise<Response> {
  return fetchViaBindingOrDevFallback(
    env.WS_DO_WORKER,
    env.DEV_WS_DO_URL || DEV_WS_DO_URL,
    path,
    init,
    {
      logPrefix: "broadcast",
      log,
      label: opts?.label,
      type: opts?.type,
      internalToken: env.ALOOK_INTERNAL_TOKEN,
    },
  )
}

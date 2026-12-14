import { DEV_WS_DO_URL, createLogger, type Logger } from "@alook/shared"

const log = createLogger({ service: "api-ws-do-client" })

export interface ApiFetcherLike {
  fetch(input: string, init?: RequestInit): Promise<Response>
}

export interface ApiWsDoEnv {
  WS_DO_WORKER?: ApiFetcherLike
  DEV_WS_DO_URL?: string
}

export async function fetchViaBindingOrDevFallback(
  binding: ApiFetcherLike | undefined,
  fallbackBaseUrl: string,
  path: string,
  init: RequestInit,
  opts: { logPrefix: string; log: Logger; label?: string; type?: string },
): Promise<Response> {
  if (process.env.NODE_ENV !== "development") {
    if (!binding) {
      throw new Error(`${opts.logPrefix}: service binding is required outside development`)
    }
    return binding.fetch(`http://internal${path}`, init)
  }

  const { logPrefix, log: logger, label, type } = opts
  let bindingAttempted = false

  if (binding) {
    bindingAttempted = true
    try {
      const res = await binding.fetch(`http://internal${path}`, init)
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
    const res = await fetch(`${fallbackBaseUrl}${path}`, init)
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
  env: ApiWsDoEnv,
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
    },
  )
}

type SignOutLease = {
  drain: (signal?: AbortSignal) => Promise<void>
  fetch: typeof fetch
  release: () => void
}

export const GET_SESSION_TIMEOUT_MS = 15_000

function aborted() {
  return new DOMException("Session transport paused for sign-out", "AbortError")
}

function sessionTimeoutError() {
  return new DOMException("Session request timed out", "TimeoutError")
}

function intercept<T extends object>(target: T, method: keyof T, invoke: (call: () => unknown) => unknown) {
  const original = target[method]
  if (typeof original !== "function" || !Object.isExtensible(target)) return
  if (Object.getOwnPropertyDescriptor(target, method)?.configurable === false) return
  Object.defineProperty(target, method, {
    configurable: true,
    writable: true,
    value(this: unknown, ...args: unknown[]) {
      const call = () => Reflect.apply(original, this, args)
      return this === target ? invoke(call) : call()
    },
  })
}

function watchBody(body: ReadableStream<Uint8Array>, settle: () => void) {
  const getReader = body.getReader.bind(body)
  intercept(body, "getReader", call => {
    const reader = call() as ReadableStreamDefaultReader<Uint8Array>
    const closed = reader.closed
    let released = false
    intercept(reader, "releaseLock", release => {
      const result = release()
      released = true
      return result
    })
    void closed.then(settle, () => {
      if (!released || reader.closed !== closed) settle()
    })
    return reader
  })
  intercept(body, "cancel", call => {
    const locked = body.locked
    const result = call() as Promise<void>
    if (!locked) void result.then(settle, settle)
    return result
  })
  intercept(body, "pipeTo", call => {
    const result = call() as Promise<void>
    void result.then(settle, () => {
      if (body.locked) return
      // Streams Standard, ReadableStreamReaderGenericRelease replaces the closed
      // promise only when the stream is already closed or errored.
      const probe = getReader()
      const closed = probe.closed
      probe.releaseLock()
      if (probe.closed !== closed) settle()
    })
    return result
  })
}

function attachBodyAbortCleanup(response: Response, cleanup: () => void): Response {
  let pending = 0
  function bind(target: Response) {
    pending++
    let settled = false
    function settle() {
      if (settled) return
      settled = true
      if (--pending === 0) cleanup()
    }
    if (!target.body) {
      settle()
      return
    }
    watchBody(target.body, settle)
    for (const method of ["text", "json", "arrayBuffer", "blob", "formData", "bytes"] as const) {
      intercept(target, method, call => {
        const available = !target.bodyUsed && !target.body?.locked
        const result = call() as Promise<unknown>
        if (available && target.bodyUsed) void result.then(settle, settle)
        return result
      })
    }
    intercept(target, "clone", call => {
      const previous = target.body
      const clone = call() as Response
      if (target.body && target.body !== previous) watchBody(target.body, settle)
      bind(clone)
      return clone
    })
  }
  bind(response)
  return response
}

function isAbortableUploadBody(body: BodyInit | null | undefined): boolean {
  if (body == null || typeof body === "string") return false
  return (
    (typeof FormData !== "undefined" && body instanceof FormData)
    || (typeof Blob !== "undefined" && body instanceof Blob)
    || (typeof ReadableStream !== "undefined" && body instanceof ReadableStream)
    || body instanceof ArrayBuffer
    || ArrayBuffer.isView(body)
  )
}

function isTimeoutAbortReason(reason: unknown): boolean {
  return Boolean(
    reason
    && typeof reason === "object"
    && "name" in reason
    && (reason as { name?: unknown }).name === "TimeoutError",
  )
}

function abortErrOrHeadersPath(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  origin: string,
): { isAuthPath: boolean; hasUploadBody: boolean } {
  const url = new URL(input instanceof Request ? input.url : String(input), origin)
  const body = init?.body !== undefined ? init.body : (input instanceof Request ? input.body : undefined)
  return {
    isAuthPath: url.pathname.startsWith("/api/auth/"),
    hasUploadBody: isAbortableUploadBody(body),
  }
}

export function createSessionTransport(nativeFetch: typeof fetch, origin: string) {
  const pending = new Set<Promise<void>>()
  let activeLease: { key: symbol; released: Promise<void>; release: () => void } | undefined
  let identityGeneration = 0
  const identities = new Set<Promise<void>>()

  function carriesSession(input: RequestInfo | URL, init?: RequestInit) {
    const credentials = init?.credentials ?? (input instanceof Request ? input.credentials : undefined)
    if (credentials === "omit") return false
    const url = new URL(input instanceof Request ? input.url : String(input), origin)
    return url.origin === origin && url.pathname.startsWith("/api/")
  }

  async function waitFor(promise: Promise<unknown>, signal: AbortSignal) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) onAbort()
      promise.then(() => resolve(), reject).finally(() => signal.removeEventListener("abort", onAbort))
    })
  }

  function execute(input: RequestInfo | URL, init?: RequestInit, lease?: symbol, finish?: () => void, timeoutMs?: number): Promise<Response> {
    if (!carriesSession(input, init)) return nativeFetch(input, init)
    if (activeLease !== undefined && activeLease.key !== lease) { finish?.(); return Promise.reject(aborted()) }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    if (signal?.aborted) { finish?.(); return Promise.reject(signal.reason) }
    const { isAuthPath, hasUploadBody } = abortErrOrHeadersPath(input, init, origin)
    const wire = new AbortController()
    let receivedHeaders = false
    let rejectCaller: (reason: unknown) => void = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const onAbort = () => {
      clearTimer()
      rejectCaller(signal?.reason)
      if (receivedHeaders || (!isAuthPath && (hasUploadBody || isTimeoutAbortReason(signal?.reason)))) {
        wire.abort(signal?.reason)
      }
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timer = undefined
        const reason = sessionTimeoutError()
        signal?.removeEventListener("abort", onAbort)
        rejectCaller(reason)
        wire.abort(reason)
      }, timeoutMs)
    }
    let transport: Promise<Response>
    try {
      transport = nativeFetch(input, { ...init, signal: wire.signal })
    } catch (error) {
      clearTimer()
      signal?.removeEventListener("abort", onAbort)
      finish?.()
      return Promise.reject(error)
    }
    const completion = transport.then(response => {
      clearTimer()
      receivedHeaders = true
      if (signal?.aborted) {
        wire.abort(signal.reason)
        signal.removeEventListener("abort", onAbort)
        return response
      }
      if (signal) {
        return attachBodyAbortCleanup(response, () => signal.removeEventListener("abort", onAbort))
      }
      return response
    }, error => {
      clearTimer()
      signal?.removeEventListener("abort", onAbort)
      throw error
    })
    const settled = completion.then(() => { pending.delete(settled); finish?.() }, () => { pending.delete(settled); finish?.() })
    pending.add(settled)
    return new Promise((resolve, reject) => {
      rejectCaller = reject
      if (signal?.aborted) reject(signal.reason)
      completion.then(resolve, reject)
    })
  }

  return {
    fetch: (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), origin)
      const method = init?.method ?? (input instanceof Request ? input.method : "GET")
      const identityRequest = carriesSession(input, init) && method.toUpperCase() === "POST"
        && url.pathname.startsWith("/api/auth/") && url.pathname !== "/api/auth/sign-out"
      const originalSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const cancellation = () => {
        const timeout = AbortSignal.timeout(30_000)
        return originalSignal ? AbortSignal.any([originalSignal, timeout]) : timeout
      }
      if (identityRequest) {
        identityGeneration += 1
        const earlierIdentities = [...identities]
        let finish!: () => void
        const identity = new Promise<void>(resolve => { finish = resolve })
        identities.add(identity)
        const finishIdentity = () => { identities.delete(identity); finish() }
        let dispatched = false
        try {
          const signal = cancellation()
          await waitFor(Promise.all(earlierIdentities), signal)
          do {
            if (activeLease) await waitFor(activeLease.released, signal)
            await waitFor(Promise.all([...pending]), signal)
          } while (activeLease)
          if (signal.aborted) throw signal.reason
          dispatched = true
          return await execute(input, init, undefined, finishIdentity)
        } finally { if (!dispatched) finishIdentity() }
      }
      if (carriesSession(input, init) && identities.size) {
        // Never replay a mutation under the account that is about to replace it.
        if (!["GET", "HEAD"].includes(method.toUpperCase())) throw aborted()
        const signal = cancellation()
        do { await waitFor(Promise.all([...identities]), signal) } while (identities.size)
      }
      const getSessionRequest = carriesSession(input, init)
        && ["GET", "HEAD"].includes(method.toUpperCase())
        && url.pathname === "/api/auth/get-session"
      return execute(input, init, undefined, undefined, getSessionRequest ? GET_SESSION_TIMEOUT_MS : undefined)
    }) as typeof fetch,
    identityGeneration: () => identityGeneration,
    beginSignOut(assertActive: () => void): SignOutLease {
      assertActive()
      if (activeLease !== undefined || identities.size) throw aborted()
      const lease = Symbol()
      let release!: () => void
      activeLease = { key: lease, released: new Promise<void>(resolve => { release = resolve }), release }
      const assertLease = () => {
        assertActive()
        if (activeLease?.key !== lease) throw aborted()
      }
      return {
        async drain(signal) {
          assertLease()
          const timeout = AbortSignal.timeout(10_000)
          const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(cancellation.reason)
            cancellation.addEventListener("abort", onAbort, { once: true })
            if (cancellation.aborted) onAbort()
            Promise.all([...pending]).then(() => {
              cancellation.removeEventListener("abort", onAbort)
              resolve()
            }, reject)
          })
          assertLease()
        },
        fetch: (input, init) => {
          assertLease()
          return execute(input, init, lease)
        },
        release() {
          if (activeLease?.key === lease) { activeLease.release(); activeLease = undefined }
        },
      }
    },
  }
}

let browserTransport: ReturnType<typeof createSessionTransport> | undefined

export function installSessionTransport() {
  if (browserTransport || typeof window === "undefined") return
  browserTransport = createSessionTransport(window.fetch.bind(window), window.location.origin)
  window.fetch = browserTransport.fetch
}

export function beginSessionSignOut(assertActive: () => void): SignOutLease {
  if (!browserTransport) {
    if (typeof window !== "undefined") throw new Error("Session transport is not initialized")
    return createSessionTransport(fetch, "http://localhost").beginSignOut(assertActive)
  }
  return browserTransport.beginSignOut(assertActive)
}

export function sessionIdentityGeneration() { return browserTransport?.identityGeneration() ?? 0 }

export function sessionFetch(fallback: typeof fetch): typeof fetch {
  return (input, init) => (browserTransport ? globalThis.fetch : fallback)(input, init)
}

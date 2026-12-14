import { NextRequest } from "next/server"
import { vi } from "vitest"

type AnyFn = (...args: unknown[]) => unknown

export function mockRouteDb(options?: {
  getDb?: AnyFn
  getPrimaryDb?: AnyFn
}) {
  return {
    getDb: options?.getDb ?? vi.fn(() => ({})),
    getPrimaryDb: options?.getPrimaryDb ?? vi.fn(() => ({})),
  }
}

export function mockHumanAuth(options?: {
  userId?: string | (() => string)
  email?: string
  env?: Record<string, unknown>
}) {
  const userId = options?.userId ?? "u1"
  const email = options?.email ?? "u@t.com"
  const env = options?.env ?? { DB: {} }
  return {
    humanAuthPolicy: {
      resolve: async () => ({
        context: {
          env,
          userId: typeof userId === "function" ? userId() : userId,
          email,
        },
      }),
    },
  }
}

export async function mockSharedQueries(
  overrides: Record<string, Record<string, AnyFn>>,
  options?: { replace?: boolean },
) {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  if (options?.replace) {
    return { ...actual, queries: overrides }
  }
  const mergedQueries: Record<string, unknown> = { ...actual.queries }
  for (const [namespace, fns] of Object.entries(overrides)) {
    const existing = mergedQueries[namespace]
    mergedQueries[namespace] = {
      ...(existing && typeof existing === "object" ? existing : {}),
      ...fns,
    }
  }
  return {
    ...actual,
    queries: mergedQueries,
  }
}

export function createJsonRequest(
  path: string,
  method = "GET",
  body?: unknown,
): NextRequest {
  const url = path.startsWith("http") ? path : `http://localhost${path}`
  if (body === undefined) {
    return new NextRequest(url, { method })
  }
  return new NextRequest(url, {
    method,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  })
}

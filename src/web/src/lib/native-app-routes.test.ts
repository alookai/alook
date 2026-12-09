import { describe, expect, it } from "vitest"
import {
  isCommunityRoutePath,
  isNativeAllowedAppPath,
  NATIVE_APP_HOME_PATH,
  resolveErrorHomeHref,
} from "./native-app-routes"
import { safeNativeAppRedirectPath } from "./safe-redirect"

describe("native app route allowlist", () => {
  it("recognizes /c and its subpaths without prefix collisions", () => {
    for (const path of ["/c", "/c/", "/c/me", "/c/channels/s1/c1", "/c/invite/tok"]) {
      expect(isCommunityRoutePath(path), path).toBe(true)
    }
    for (const path of ["/", "/pricing", "/c-fake", "/community", "/sign-in"]) {
      expect(isCommunityRoutePath(path), path).toBe(false)
    }
  })

  it("allows only app and auth paths inside the native WebView", () => {
    for (const path of [
      "/c",
      "/c/me",
      "/c/channels/s1/c1",
      "/c/invite/tok",
      "/c/demo",
      "/c/preview/channels/c1/attachments/a1",
      "/sign-in",
      "/sign-in/callback",
      "/auth",
      "/auth/native/start",
      "/auth/native/callback",
      "/api/auth",
      "/api/auth/callback/github",
    ]) {
      expect(isNativeAllowedAppPath(path), path).toBe(true)
    }

    for (const path of [
      "/",
      "/pricing",
      "/download",
      "/demo",
      "/terms",
      "/privacy",
      "/blog",
      "/blog/post",
      "/agents",
      "/compare",
      "/discord-alternative",
      "/templates",
      "/c-fake",
      "/sign-in-fake",
      "/auth-fake",
      "/api/auth-fake",
      "/api/health",
    ]) {
      expect(isNativeAllowedAppPath(path), path).toBe(false)
    }
  })

  it("restricts native redirects to /c routes and rejects traversal or prefix collisions", () => {
    expect(safeNativeAppRedirectPath("/c")).toBe("/c")
    expect(safeNativeAppRedirectPath("/c/me")).toBe("/c/me")
    expect(safeNativeAppRedirectPath("/c/channels/s1/c1?seq=42")).toBe("/c/channels/s1/c1?seq=42")
    expect(safeNativeAppRedirectPath("/c/me?next=%2Fpricing")).toBe("/c/me?next=%2Fpricing")

    for (const rejected of [
      null,
      undefined,
      "",
      "/",
      "/pricing",
      "/download",
      "/sign-in",
      "/c-fake",
      "/c/../pricing",
      "/c/%2e%2e/pricing",
      "/c/%252e%252e/pricing",
      "//evil.test/c/me",
      "https://evil.test/c/me",
    ]) {
      expect(safeNativeAppRedirectPath(rejected), String(rejected)).toBe(NATIVE_APP_HOME_PATH)
    }
  })

  it("resolves error home links to /c/me in native or /c contexts and / on public Web", () => {
    expect(resolveErrorHomeHref("/c/me", "/pricing", false)).toBe("/c/me")
    expect(resolveErrorHomeHref(undefined, "/pricing", true)).toBe("/c/me")
    expect(resolveErrorHomeHref(undefined, "/c/unknown", false)).toBe("/c/me")
    expect(resolveErrorHomeHref(undefined, "/pricing", false)).toBe("/")
    expect(resolveErrorHomeHref(undefined, null, false)).toBe("/")
  })
})

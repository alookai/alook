import { describe, expect, it } from "vitest"
import {
  classifyWebViewDocumentPolicy,
  shouldLockNativeViewport,
  shouldPreventWebViewGesture,
} from "./native-app-routes"

describe("webview-document-policy", () => {
  it("classifies community, dual-use, preview, auth, and public routes", () => {
    expect(classifyWebViewDocumentPolicy("/c/me")).toBe("community-app")
    expect(classifyWebViewDocumentPolicy("/c/channels/s1/c1")).toBe("community-app")
    expect(classifyWebViewDocumentPolicy("/c/")).toBe("community-app")

    expect(classifyWebViewDocumentPolicy("/sign-in")).toBe("dual-use-native")
    expect(classifyWebViewDocumentPolicy("/sign-in/?redirect=/c/me")).toBe("dual-use-native")
    expect(classifyWebViewDocumentPolicy("/c/invite-shell")).toBe("dual-use-native")
    expect(classifyWebViewDocumentPolicy("/c/invite/tok-123#hash")).toBe("dual-use-native")
    expect(classifyWebViewDocumentPolicy("/c/demo")).toBe("dual-use-native")

    expect(classifyWebViewDocumentPolicy("/c/preview/p1")).toBe("preview")
    expect(classifyWebViewDocumentPolicy("/p/doc-1")).toBe("preview")

    expect(classifyWebViewDocumentPolicy("/auth/native/start")).toBe("auth-transport")
    expect(classifyWebViewDocumentPolicy("/api/auth/callback/github")).toBe("auth-transport")

    expect(classifyWebViewDocumentPolicy("/")).toBe("public-web")
    expect(classifyWebViewDocumentPolicy("/pricing")).toBe("public-web")
    expect(classifyWebViewDocumentPolicy("/download")).toBe("public-web")
    expect(classifyWebViewDocumentPolicy(null)).toBe("public-web")
  })

  it("applies gesture and viewport containment only for trusted native top frames on dual-use routes", () => {
    expect(shouldPreventWebViewGesture("/c/me", false)).toBe(true)
    expect(shouldPreventWebViewGesture("/c/preview/p1", true)).toBe(false)
    expect(shouldPreventWebViewGesture("/sign-in", false)).toBe(false)
    expect(shouldPreventWebViewGesture("/sign-in", true)).toBe(true)
    expect(shouldPreventWebViewGesture("/c/invite/tok-1", false)).toBe(false)
    expect(shouldPreventWebViewGesture("/c/invite/tok-1", true)).toBe(true)
    expect(shouldPreventWebViewGesture("/c/demo", false)).toBe(false)
    expect(shouldPreventWebViewGesture("/c/demo", true)).toBe(true)

    expect(shouldLockNativeViewport("/sign-in", true)).toBe(true)
    expect(shouldLockNativeViewport("/sign-in", false)).toBe(false)
    expect(shouldLockNativeViewport("/c/invite/tok-1", true)).toBe(true)
    expect(shouldLockNativeViewport("/c/demo", true)).toBe(true)
    expect(shouldLockNativeViewport("/c/preview/p1", true)).toBe(false)
    expect(shouldLockNativeViewport("/c/me", true)).toBe(false)
  })
})

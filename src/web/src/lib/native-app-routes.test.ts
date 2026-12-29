import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  isCommunityRoutePath,
  isNativeAllowedAppPath,
  NATIVE_APP_HOME_PATH,
  resolveErrorHomeHref,
} from "./native-app-routes"
import { verifyHtmlPreviewUrl } from "./community/media/html-preview-policy"
import { attachmentUrl } from "./community/storage"
import { safeNativeAppRedirectPath } from "./safe-redirect"

type NativeWebviewIframeContract = {
  inlineHtmlPreview: {
    channelId: string
    attachmentId: string
    appVersion: string
    allowedProduction: string[]
    allowedDevelopment: string[]
    rejectedFirstPartyPreview: string[]
    rejectedLegacyApi: string[]
  }
  onboardingDemo: {
    expectedRelativeUrl: string
    allowedProduction: string[]
    allowedDevelopment: string[]
    rejectedLegacyPublicDemo: string[]
  }
  embeddedAlookPage: {
    allowedProduction: string[]
    allowedDevelopment: string[]
    rejectedProduction: string[]
  }
}

const nativeWebviewIframeContract: NativeWebviewIframeContract = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../desktop/src-tauri/native-webview-iframe-contract.json"),
    "utf8",
  ),
)

type AdversarialUrlFixture = {
  previewBypassPaths: string[]
  apiPreviewBypassPaths: string[]
  publicShareBypassPaths: string[]
  malformedPercentPaths: string[]
  encodedBackslashPaths: string[]
  encodedSlashOpenRedirectPaths: string[]
  rawOpenRedirectPaths: string[]
  decodeLimitBoundary: {
    acceptedAtCap: Array<{ path: string }>
    rejectedAboveCap: Array<{ path: string }>
  }
  validControlPaths: Array<{ path: string }>
}

const adversarialUrlFixture: AdversarialUrlFixture = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../../scripts/ci/fixtures/adversarial-url-paths.json"),
    "utf8",
  ),
)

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
      "/multiplayer-ai",
      "/chatgpt-group-chat",
      "/claude-group-chat",
      "/ai-team-chat",
      "/slack-alternative",
      "/templates",
      "/c-fake",
      "/c/preview",
      "/c/preview/channels/c1/attachments/a1",
      "/sign-in-fake",
      "/auth-fake",
      "/api/auth-fake",
      "/api/health",
    ]) {
      expect(isNativeAllowedAppPath(path), path).toBe(false)
    }
  })

  it("restricts native redirects to /c routes and rejects traversal or prefix collisions", () => {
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
      ...adversarialUrlFixture.previewBypassPaths,
      ...adversarialUrlFixture.apiPreviewBypassPaths,
      ...adversarialUrlFixture.publicShareBypassPaths,
      ...adversarialUrlFixture.malformedPercentPaths,
      ...adversarialUrlFixture.encodedBackslashPaths,
      ...adversarialUrlFixture.encodedSlashOpenRedirectPaths,
      ...adversarialUrlFixture.rawOpenRedirectPaths,
      ...adversarialUrlFixture.decodeLimitBoundary.rejectedAboveCap.map((entry) => entry.path),
      "/c/./preview/channels/c1/attachments/a1?preview=html",
      "/c/foo%3f/%2e%2e/preview/channels/c1/attachments/a1?preview=html",
      "/auth/native/start?attempt=1",
    ]) {
      expect(safeNativeAppRedirectPath(rejected), String(rejected)).toBe(NATIVE_APP_HOME_PATH)
    }

    for (const accepted of [
      ...adversarialUrlFixture.decodeLimitBoundary.acceptedAtCap.map((entry) => entry.path),
      ...adversarialUrlFixture.validControlPaths.map((entry) => entry.path),
    ]) {
      expect(safeNativeAppRedirectPath(accepted), accepted).toBe(accepted)
    }
  })

  it("resolves error home links to /c/me in native or /c contexts and / on public Web", () => {
    expect(resolveErrorHomeHref("/c/me", "/pricing", false)).toBe("/c/me")
    expect(resolveErrorHomeHref(undefined, "/pricing", true)).toBe("/c/me")
    expect(resolveErrorHomeHref(undefined, "/c/unknown", false)).toBe("/c/me")
    expect(resolveErrorHomeHref(undefined, "/pricing", false)).toBe("/")
    expect(resolveErrorHomeHref(undefined, null, false)).toBe("/")
  })

  it("keeps inline HTML preview iframe URLs on isolated preview.alook.page origins and rejects first-party /c/preview and /api/*", () => {
    const {
      channelId,
      attachmentId,
      allowedProduction,
      allowedDevelopment,
      rejectedFirstPartyPreview,
      rejectedLegacyApi,
    } = nativeWebviewIframeContract.inlineHtmlPreview

    const rawAttachmentUrl = attachmentUrl(channelId, attachmentId)
    expect(isNativeAllowedAppPath(new URL(rawAttachmentUrl, "https://alook.ai").pathname)).toBe(false)

    for (const allowed of allowedProduction) {
      expect(verifyHtmlPreviewUrl(allowed, "https://alook.ai")).toEqual({
        ok: true,
        url: allowed,
        origin: "https://preview.alook.page",
      })
      expect(isNativeAllowedAppPath(new URL(allowed).pathname), allowed).toBe(false)
    }

    for (const allowed of allowedDevelopment) {
      expect(verifyHtmlPreviewUrl(allowed, "http://localhost:3000")).toEqual({
        ok: true,
        url: allowed,
        origin: "http://preview.alook.page.localhost:3000",
      })
      expect(verifyHtmlPreviewUrl(allowed, "https://alook.ai")).toEqual({ ok: false })
    }

    for (const rejected of [...rejectedFirstPartyPreview, ...rejectedLegacyApi]) {
      expect(verifyHtmlPreviewUrl(rejected, "https://alook.ai")).toEqual({ ok: false })
      expect(isNativeAllowedAppPath(new URL(rejected).pathname), rejected).toBe(false)
    }
  })

  it("keeps onboarding demo iframe URLs inside the shared native WebView contract and off public /demo", () => {
    const { expectedRelativeUrl, allowedProduction, rejectedLegacyPublicDemo } =
      nativeWebviewIframeContract.onboardingDemo

    const resolvedProd = new URL(expectedRelativeUrl, "https://alook.ai")
    expect(allowedProduction).toContain(resolvedProd.href)
    expect(isNativeAllowedAppPath(resolvedProd.pathname)).toBe(true)

    for (const allowed of allowedProduction) {
      expect(isNativeAllowedAppPath(new URL(allowed).pathname), allowed).toBe(true)
    }

    for (const rejected of rejectedLegacyPublicDemo) {
      expect(isNativeAllowedAppPath(new URL(rejected).pathname), rejected).toBe(false)
    }
  })
})

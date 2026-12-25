import { describe, expect, it } from "vitest"
import {
  isSafeExternalHttpUrl,
  normalizeAllowedOrigin,
  normalizeAllowedOrigins,
  OPEN_ARTIFACT_FRAME_ALLOW,
  OPEN_ARTIFACT_SANDBOX,
  verifyOpenArtifactEmbedUrl,
} from "./open-artifact-policy"

describe("open-artifact-policy", () => {
  it("normalizes exact http/https origins and rejects wildcards, paths, or credentials", () => {
    expect(normalizeAllowedOrigin("https://art-1.alook.page")).toBe("https://art-1.alook.page")
    expect(normalizeAllowedOrigin("http://127.0.0.1:8788/")).toBe("http://127.0.0.1:8788")
    expect(normalizeAllowedOrigin("https://*.alook.page")).toBeNull()
    expect(normalizeAllowedOrigin("*")).toBeNull()
    expect(normalizeAllowedOrigin("https://art-1.alook.page/path")).toBeNull()
    expect(normalizeAllowedOrigin("https://user:pass@art-1.alook.page")).toBeNull()
    expect(normalizeAllowedOrigin("javascript:alert(1)")).toBeNull()
    expect(normalizeAllowedOrigins(["https://art-1.alook.page/", "https://art-1.alook.page", "*"]))
      .toEqual(["https://art-1.alook.page"])
  })

  it("verifies embed URLs strictly against the exact allowlist", () => {
    const allowed = ["https://art-1.alook.page", "http://localhost:8788"]

    expect(verifyOpenArtifactEmbedUrl("https://art-1.alook.page/_p/v1/sig/index.html", allowed)).toEqual({
      ok: true,
      url: "https://art-1.alook.page/_p/v1/sig/index.html",
      origin: "https://art-1.alook.page",
    })
    expect(verifyOpenArtifactEmbedUrl("http://localhost:8788/_p/v1/sig/index.html", allowed)).toEqual({
      ok: true,
      url: "http://localhost:8788/_p/v1/sig/index.html",
      origin: "http://localhost:8788",
    })

    expect(verifyOpenArtifactEmbedUrl("https://evil.example/a/doc_1", allowed)).toEqual({
      ok: false,
      reason: "untrusted-origin",
    })
    expect(verifyOpenArtifactEmbedUrl("https://art-1.alook.page.evil.example/a/doc_1", allowed)).toEqual({
      ok: false,
      reason: "untrusted-origin",
    })
    expect(verifyOpenArtifactEmbedUrl("javascript:alert(1)", allowed)).toEqual({
      ok: false,
      reason: "invalid-url",
    })
    expect(verifyOpenArtifactEmbedUrl("data:text/html,<h1>hi</h1>", allowed)).toEqual({
      ok: false,
      reason: "invalid-url",
    })
    expect(verifyOpenArtifactEmbedUrl("https://user@art-1.alook.page/a/doc_1", allowed)).toEqual({
      ok: false,
      reason: "invalid-url",
    })
    expect(verifyOpenArtifactEmbedUrl("https://art-1.alook.page/a/doc_1", [])).toEqual({
      ok: false,
      reason: "untrusted-origin",
    })
  })

  it("rejects embeds on the same origin as the host app even when present in allowedOrigins", () => {
    expect(
      verifyOpenArtifactEmbedUrl(
        "https://alook.ai/_p/v1/sig/index.html",
        ["https://alook.ai", "https://art-1.alook.page"],
        "https://alook.ai",
      ),
    ).toEqual({
      ok: false,
      reason: "untrusted-origin",
    })
    expect(
      verifyOpenArtifactEmbedUrl(
        "https://art-1.alook.page/_p/v1/sig/index.html",
        ["https://alook.ai", "https://art-1.alook.page"],
        "https://alook.ai",
      ),
    ).toEqual({
      ok: true,
      url: "https://art-1.alook.page/_p/v1/sig/index.html",
      origin: "https://art-1.alook.page",
    })

    const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: { location: { origin: "https://tauri.localhost" } },
    })
    try {
      expect(
        verifyOpenArtifactEmbedUrl(
          "https://tauri.localhost/_p/v1/sig/index.html",
          ["https://tauri.localhost"],
        ),
      ).toEqual({
        ok: false,
        reason: "untrusted-origin",
      })
    } finally {
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, "window", originalWindowDescriptor)
      } else {
        Reflect.deleteProperty(globalThis, "window")
      }
    }
    expect(Object.getOwnPropertyDescriptor(globalThis, "window")).toEqual(originalWindowDescriptor)
  })

  it("validates external http/https links", () => {
    expect(isSafeExternalHttpUrl("https://alook.ai/docs")).toBe("https://alook.ai/docs")
    expect(isSafeExternalHttpUrl("javascript:void(0)")).toBeNull()
  })

  it("hardens artifact iframe sandbox and allow policies against forms and clipboard access while allowing user popups and downloads", () => {
    expect(OPEN_ARTIFACT_SANDBOX).toBe(
      "allow-scripts allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox",
    )
    expect(OPEN_ARTIFACT_SANDBOX).not.toContain("allow-forms")
    expect(OPEN_ARTIFACT_SANDBOX).toContain("allow-downloads")
    expect(OPEN_ARTIFACT_SANDBOX).toContain("allow-popups")
    expect(OPEN_ARTIFACT_SANDBOX).toContain("allow-popups-to-escape-sandbox")
    expect(OPEN_ARTIFACT_FRAME_ALLOW).toBe("fullscreen")
    expect(OPEN_ARTIFACT_FRAME_ALLOW).not.toContain("clipboard-write")
    expect(OPEN_ARTIFACT_FRAME_ALLOW).not.toContain("clipboard-read")
  })
})

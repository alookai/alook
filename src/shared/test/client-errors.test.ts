import { describe, expect, it } from "vitest"
import {
  CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES,
  CLIENT_ERROR_MAX_INDEX_BYTES,
  CLIENT_ERROR_MAX_STACK_FRAMES,
  buildClientErrorEvent,
  computeClientErrorFingerprint,
  extractSafeErrorFields,
  normalizeClientErrorEvent,
  redactClientErrorText,
  resolveClientErrorPlatform,
  sanitizeClientErrorRoute,
  sanitizeClientErrorStack,
  serializeBoundedClientErrorBatch,
  toClientErrorWaeDataPoint,
} from "../src/client-errors/events"

describe("@alook/shared/client-errors", () => {
  it("normalizes routes to fixed low-cardinality templates and strips query/fragments", () => {
    expect(sanitizeClientErrorRoute("/")).toBe("/")
    expect(sanitizeClientErrorRoute("/c")).toBe("/c")
    expect(sanitizeClientErrorRoute("/c/me/bots?tab=all")).toBe("/c/me")
    expect(sanitizeClientErrorRoute("/c/channels/srv_99/ch_42?seq=12#target=https://alook.ai/c/channels/s1/c1")).toBe("/c/channel")
    expect(sanitizeClientErrorRoute("/c/dms/dm_secret_1")).toBe("/c/dm")
    expect(sanitizeClientErrorRoute("/c/work/wt_123")).toBe("/c/work")
    expect(sanitizeClientErrorRoute("/c/invite/inv_secret_tok")).toBe("/c/invite")
    expect(sanitizeClientErrorRoute("/c/invite-shell?code=abc")).toBe("/c/invite")
    expect(sanitizeClientErrorRoute("/c/preview/tok_xyz")).toBe("/c/preview")
    expect(sanitizeClientErrorRoute("/p/Xk9mP2qR7vW4nL8zA3cF6hJ0bN5tY1uE2dG8sK4wM7p")).toBe("/p/:token")
    expect(sanitizeClientErrorRoute("https://alook.ai/blog/introducing-alook?ref=tw#access_token=abc")).toBe("/blog/:slug")
    expect(sanitizeClientErrorRoute("/tutorials/codex")).toBe("/tutorials/:slug")
    expect(sanitizeClientErrorRoute("/usecases/team-review")).toBe("/usecases/:slug")
    expect(sanitizeClientErrorRoute("/sign-in?next=/c")).toBe("/sign-in")
    expect(sanitizeClientErrorRoute("/login")).toBe("/sign-in")
    expect(sanitizeClientErrorRoute("/pricing")).toBe("/pricing")
    expect(sanitizeClientErrorRoute("/download")).toBe("/download")
    expect(sanitizeClientErrorRoute("/something/else/123")).toBe("/other")
  })

  it("redacts queries, fragments, tokens, emails, IPv4, anon_* IDs, JWTs, Bearer headers, alook keys, and OS/container home paths without mangling semver", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfMSJ9.abcDEF1234"
    const dirty = [
      "Failed loading https://alook.ai/c/invite/secretInvite99?next=1#target=https://alook.ai/c/channels/s1/c1",
      "share /p/shareSecretToken123 preview /c/preview/prevTok99",
      "#access_token=tok_secret_123",
      "user alice@example.com",
      `Authorization: Bearer ${jwt}`,
      "key alook_live_secret_key_99 and cmk_daemon_key_1 and anon_session_8f9a12",
      "peer 192.168.1.42 proxy 10.0.0.1:8080 edge 203.0.113.7",
      "release 0.1.110 and v1.2.3",
      "mac /Users/alice/dev/app.ts",
      "linux /home/bob/work/file.ts",
      "win C:\\Users\\charlie\\AppData\\Local\\app.js",
      "ios /var/mobile/Containers/Data/Application/UUID-123/Documents/a.db",
      "android /data/user/0/ai.alook.app/files/last.json",
    ].join(" | ")

    const clean = redactClientErrorText(dirty, 2000)
    expect(clean).not.toContain("secretInvite99")
    expect(clean).not.toContain("shareSecretToken123")
    expect(clean).not.toContain("prevTok99")
    expect(clean).not.toContain("#target=")
    expect(clean).not.toContain("#access_token=")
    expect(clean).not.toContain("tok_secret_123")
    expect(clean).not.toContain("alice@example.com")
    expect(clean).not.toContain(jwt)
    expect(clean).not.toContain("alook_live_secret_key_99")
    expect(clean).not.toContain("cmk_daemon_key_1")
    expect(clean).not.toContain("anon_session_8f9a12")
    expect(clean).not.toContain("anon_")
    expect(clean).not.toContain("192.168.1.42")
    expect(clean).not.toContain("10.0.0.1")
    expect(clean).not.toContain("203.0.113.7")
    expect(clean).toContain("release 0.1.110 and v1.2.3")
    expect(clean).not.toContain("/Users/alice")
    expect(clean).not.toContain("/home/bob")
    expect(clean).not.toContain("charlie")
    expect(clean).not.toContain("UUID-123")
    expect(clean).not.toContain("ai.alook.app")
  })

  it("sanitizes stack frames, caps to 8 frames, strips origins and queries", () => {
    const rawStack = [
      "TypeError: failed for alice@example.com",
      ...Array.from({ length: 12 }, (_, i) =>
        `    at fn${i} (https://alook.ai/_next/static/chunks/app-${i}.js?v=123#access_token=abc:${i + 1}:10)`,
      ),
    ].join("\n")

    const frames = sanitizeClientErrorStack(rawStack)
    expect(frames).toHaveLength(CLIENT_ERROR_MAX_STACK_FRAMES)
    expect(frames[0]).toContain("/_next/static/chunks/app-0.js")
    for (const frame of frames) {
      expect(frame).not.toContain("https://alook.ai")
      expect(frame).not.toContain("?v=123")
      expect(frame).not.toContain("access_token")
    }
  })

  it("reads each exception property at most once inside try/catch and handles throwing or mutating getters", () => {
    let msgReads = 0
    const mutating = {}
    Object.defineProperty(mutating, "name", { get() { throw new Error("getter exploded") } })
    Object.defineProperty(mutating, "message", {
      get() {
        msgReads += 1
        return msgReads === 1 ? "safe for alice@example.com" : "raw-second-read-leak"
      },
    })
    Object.defineProperty(mutating, "stack", { get() { throw new Error("stack boom") } })
    Object.defineProperty(mutating, "code", { get() { return "E_TEST" } })

    const extracted = extractSafeErrorFields(mutating)
    expect(msgReads).toBe(1)
    expect(extracted.name).toBe("Error")
    expect(extracted.message).toBe("safe for [r]")
    expect(extracted.stack).toBe("")
    expect(extracted.code).toBe("e_test")
  })

  it("produces compact WAE datapoints (< 512 B blobs, <= 96 B index) with zero user/actor IDs", () => {
    const normalized = normalizeClientErrorEvent({
      platform: "web",
      kind: "sw_update_failed",
      appVersion: "0.1.110",
      webBuildId: "build-abc-123",
      schemaVersion: 3,
      surface: "/c/channels/srv_1/ch_2?foo=bar",
      boundary: "business_schema_lifecycle",
      name: "Error",
      code: "navigation_stall",
      message: "failed for alice@example.com",
      stack: ["at apply (https://alook.ai/_next/static/chunks/main.js?x=1:10:2)"],
      breadcrumbs: ["route:/c/channel", "sw:navigation_stall"],
      state: {
        swState: "activated",
        online: true,
        visibilityState: "visible",
        recoveryAttempt: 2,
        expectedSchemaVersion: 4,
        availableBuildId: "build-next-456",
        elapsedMs: 15_000,
      },
    })

    const point = toClientErrorWaeDataPoint(normalized)
    expect(point.indexes[0]).toBe("web:0.1.110:sw_update_failed")
    expect(Buffer.byteLength(point.indexes[0], "utf8")).toBeLessThanOrEqual(CLIENT_ERROR_MAX_INDEX_BYTES)
    const blobBytes = point.blobs.reduce((acc, b) => acc + Buffer.byteLength(b, "utf8"), 0)
    expect(blobBytes).toBeLessThan(512)
    expect(point.blobs[4]).toBe("/c/channel")
    expect(point.blobs[7]).toMatch(/^fp_[0-9a-f]{16}$/)
    expect(point.doubles).toEqual([1, 2])
    const serialized = JSON.stringify(point)
    expect(serialized).not.toContain("alice@example.com")
    expect(serialized).not.toContain("anon_")
    expect(serialized).not.toContain("userId")
    expect(serialized).not.toContain("actorId")
  })

  it("clamps oversized client payloads to <= 4 KiB and computes deterministic fingerprints", () => {
    const fp1 = computeClientErrorFingerprint({ kind: "js_error", boundary: "window_error", name: "TypeError", surface: "/c/channel", frame: "at a (app.js:1:1)" })
    const fp2 = computeClientErrorFingerprint({ kind: "js_error", boundary: "window_error", name: "TypeError", surface: "/c/channel", frame: "at a (app.js:1:1)" })
    expect(fp1).toBe(fp2)
    expect(fp1).toMatch(/^fp_[0-9a-f]{16}$/)

    const ev = buildClientErrorEvent(
      Object.assign(new Error("x".repeat(600)), {
        stack: Array.from({ length: 8 }, (_, i) => `at f${i} (/_next/static/chunks/${"a".repeat(120)}-${i}.js:1:1)`).join("\n"),
      }),
      {
        platform: "web",
        appVersion: "0.1.110",
        webBuildId: "build-1",
        schemaVersion: 3,
        pathname: "/c/channels/s1/c1",
        boundary: "window_error",
        breadcrumbs: Array.from({ length: 15 }, (_, i) => `step:${i}:${"b".repeat(55)}`),
      },
    )
    expect(ev).not.toBeNull()
    const body = serializeBoundedClientErrorBatch(ev!)
    expect(body).not.toBeNull()
    expect(Buffer.byteLength(body!, "utf8")).toBeLessThanOrEqual(CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES)
  })

  it("resolves client platforms across web, desktop, and mobile", () => {
    expect(resolveClientErrorPlatform(false, false, "Mozilla/5.0")).toBe("web")
    expect(resolveClientErrorPlatform(true, false, "Mozilla/5.0", "macos")).toBe("desktop_macos")
    expect(resolveClientErrorPlatform(true, false, "Mozilla/5.0", "windows")).toBe("desktop_windows")
    expect(resolveClientErrorPlatform(true, false, "Mozilla/5.0", "linux")).toBe("desktop_linux")
    expect(resolveClientErrorPlatform(true, true, "Mozilla/5.0", "ios")).toBe("ios")
    expect(resolveClientErrorPlatform(true, true, "Mozilla/5.0", "android")).toBe("android")
    expect(resolveClientErrorPlatform(true, true, "Android 15")).toBe("android")
    expect(resolveClientErrorPlatform(true, true, "iPhone")).toBe("ios")
    expect(resolveClientErrorPlatform(true, false, "Win64")).toBe("desktop_windows")
  })

  it("sanitizes long underscore-padded slugs and non-matching email-like runs in linear time", () => {
    const start = performance.now()
    const onlyUnderscores = extractSafeErrorFields({ message: "m", code: "_".repeat(5_000) })
    const paddedValid = extractSafeErrorFields({
      message: "m",
      code: `${"_".repeat(5_000)}E_Test-Code.1${"_".repeat(5_000)}`,
    })
    const longNonEmail = redactClientErrorText(`${"a".repeat(20_000)}!`, 256)
    const elapsedMs = performance.now() - start

    expect(onlyUnderscores.code).toBe("")
    expect(paddedValid.code).toBe("e_test-code.1")
    expect(longNonEmail).toBe("a".repeat(256))
    expect(elapsedMs).toBeLessThan(200)
  })
})

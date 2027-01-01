import { describe, expect, it } from "vitest"
import {
  BOOT_IPC_FAILURE_REASONS,
  CLIENT_ERROR_KINDS,
  CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES,
  CLIENT_ERROR_MAX_INDEX_BYTES,
  CLIENT_ERROR_MAX_STACK_FRAMES,
  LOW_SEVERITY_CLIENT_ERROR_KINDS,
  MOBILE_PUSH_WAKE_OUTCOMES,
  MOBILE_PUSH_WAKE_SOURCES,
  NATIVE_CLIENT_ERROR_KINDS,
  buildClientErrorEvent,
  computeClientErrorFingerprint,
  extractSafeErrorFields,
  isLowSeverityClientErrorKind,
  normalizeClientErrorEvent,
  redactClientErrorText,
  resolveClientErrorPlatform,
  sanitizeClientErrorAssetPath,
  sanitizeClientErrorComponentStack,
  sanitizeClientErrorDigest,
  sanitizeClientErrorEndpoint,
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

  it("sanitizes assetPath, endpoint templates, componentStack, and digest strictly", () => {
    expect(sanitizeClientErrorAssetPath("https://alook.ai/_next/static/chunks/app-a1b2.js?v=1", "https://alook.ai"))
      .toBe("/_next/static/chunks/app-a1b2.js")
    expect(sanitizeClientErrorAssetPath("https://alook.ai/blog-static/_next/static/chunks/post-99.js", "https://alook.ai"))
      .toBe("/blog-static/_next/static/chunks/post-99.js")
    expect(sanitizeClientErrorAssetPath("https://evil.example/_next/static/chunks/app.js", "https://alook.ai")).toBe("")
    expect(sanitizeClientErrorAssetPath("https://alook.ai/_next/static/chunks/../secret.js")).toBe("")
    expect(sanitizeClientErrorAssetPath("ChunkLoadError: Loading chunk https://alook.ai/_next/static/chunks/feed-77.js failed"))
      .toBe("/_next/static/chunks/feed-77.js")

    expect(sanitizeClientErrorEndpoint("/api/community/channels/ch_123/messages?limit=50")).toBe("/api/community/channels/:id/messages")
    expect(sanitizeClientErrorEndpoint("/api/community/users/me/profile")).toBe("/api/community/users/me/profile")
    expect(sanitizeClientErrorEndpoint("/api/community/invites/abcdef")).toBe("/api/community/invites/:id")
    expect(sanitizeClientErrorEndpoint("https://alook.ai/not-api/secret")).toBe("")

    const compStack = sanitizeClientErrorComponentStack(
      Array.from({ length: 10 }, (_, i) => `    at Comp${i} (https://alook.ai/_next/static/chunks/c.js?tok=1:1:1)`).join("\n"),
    )
    expect(compStack).toHaveLength(6)
    expect(compStack[0]).not.toContain("https://alook.ai")
    expect(compStack[0]).not.toContain("tok=1")

    expect(sanitizeClientErrorDigest("NEXT_DIGEST_123")).toBe("NEXT_DIGEST_123")
    expect(sanitizeClientErrorDigest("bad digest!")).toBe("")
  })

  it("extracts cycle-safe depth-2 cause chains, wrapped ApiError metadata, and non-Error rejections (Response, plain objects, DOMException, Event)", () => {
    const inner = Object.assign(new Error("Upstream failed for alice@example.com"), {
      name: "ApiError",
      status: 502,
      code: "temporarily_unavailable",
      endpoint: "/api/community/channels/ch_99/messages",
    })
    const wrapper = new Error("Couldn't load this content.", { cause: inner })
    wrapper.name = "CommunityResourceError"
    const extracted = extractSafeErrorFields(wrapper)
    expect(extracted.name).toBe("CommunityResourceError")
    expect(extracted.httpStatus).toBe(502)
    expect(extracted.code).toBe("temporarily_unavailable")
    expect(extracted.endpoint).toBe("/api/community/channels/:id/messages")
    expect(extracted.cause).toContain("ApiError(502,temporarily_unavailable)")
    expect(extracted.cause).not.toContain("alice@example.com")

    // Cycle-safe
    const cyclic: Record<string, unknown> = { name: "CycleError", message: "loop" }
    cyclic.cause = cyclic
    expect(extractSafeErrorFields(cyclic).cause).toBe("")

    // Non-Error rejections: Response, plain object, Event, AbortError drop
    const respFields = extractSafeErrorFields({ status: 503, statusText: "Service Unavailable", url: "https://alook.ai/api/community/dms/dm_42/messages?x=1" })
    expect(respFields).toMatchObject({ name: "HttpResponse", message: "HTTP 503 Service Unavailable", httpStatus: 503, endpoint: "/api/community/dms/:id/messages" })

    const plainFields = extractSafeErrorFields({ status: 429, error: { code: "rate_limited", message: "Too fast" } })
    expect(plainFields).toMatchObject({ message: "Too fast", httpStatus: 429, code: "rate_limited" })

    const eventFields = extractSafeErrorFields({ type: "error" })
    expect(eventFields).toMatchObject({ name: "Event", message: "Event(error)" })

    const droppedAbort = buildClientErrorEvent(new DOMException("aborted", "AbortError"), {
      platform: "web",
      defaultKind: "unhandled_rejection",
      pathname: "/c",
    })
    expect(droppedAbort).toBeNull()

    // WAE blob10 code precedence: extracted ex.code > http_<status> > defaultCode ("load_failed")
    const withCode = buildClientErrorEvent(wrapper, {
      platform: "web",
      kind: "ui_load_failed",
      boundary: "conversation_resolution_error:message_list",
      defaultCode: "load_failed",
      pathname: "/c/channels/s1/c1",
    })
    expect(withCode?.code).toBe("temporarily_unavailable")

    const withStatusOnly = buildClientErrorEvent({ status: 503, statusText: "Service Unavailable" }, {
      platform: "web",
      kind: "ui_load_failed",
      boundary: "conversation_resolution_error:message_list",
      defaultCode: "load_failed",
      pathname: "/c/channels/s1/c1",
    })
    expect(withStatusOnly?.code).toBe("http_503")

    const withFallbackOnly = buildClientErrorEvent("Generic load error", {
      platform: "web",
      kind: "ui_load_failed",
      boundary: "conversation_resolution_error:message_list",
      defaultCode: "load_failed",
      pathname: "/c/channels/s1/c1",
    })
    expect(withFallbackOnly?.code).toBe("load_failed")
  })

  it("keeps chunk_load fingerprints hash-invariant across deploys, honors noStack/fallbackFrame, and writes blob12/blob13 without leaking diagnostic fields into WAE", () => {
    const chunkA = buildClientErrorEvent("Chunk load (SCRIPT): /_next/static/chunks/app-aaa111.js", {
      platform: "web",
      kind: "chunk_load",
      boundary: "window_error",
      code: "chunk_resource_error",
      pathname: "/c/channels/s1/c1",
      noStack: true,
    })
    const chunkB = buildClientErrorEvent("Chunk load (SCRIPT): /_next/static/chunks/app-bbb222.js", {
      platform: "web",
      kind: "chunk_load",
      boundary: "window_error",
      code: "chunk_resource_error",
      pathname: "/c/channels/s1/c1",
      noStack: true,
    })
    expect(chunkA?.stack).toEqual([])
    expect(chunkA?.state?.assetPath).toBe("/_next/static/chunks/app-aaa111.js")
    expect(chunkB?.state?.assetPath).toBe("/_next/static/chunks/app-bbb222.js")
    expect(chunkA?.fingerprint).toBe(chunkB?.fingerprint)

    const fallbackEv = buildClientErrorEvent("Uncaught boom", {
      platform: "web",
      pathname: "/c",
      boundary: "window_error",
      fallbackFrame: "at https://alook.ai/_next/static/chunks/main.js:12:4",
    })
    expect(fallbackEv?.stack).toEqual(["at /_next/static/chunks/main.js:12:4"])

    const normalized = normalizeClientErrorEvent({
      platform: "web",
      kind: "react_boundary",
      appVersion: "0.1.110",
      webBuildId: "b1",
      schemaVersion: 3,
      surface: "/c/channel",
      boundary: "community_chunk_boundary",
      name: "TypeError",
      code: "render",
      message: "crash",
      componentStack: ["at MessageRow", "at MessageList"],
      state: {
        assetPath: "/_next/static/chunks/app-aaa111.js",
        digest: "NEXT_DIGEST_9",
        cause: "ApiError(502): upstream",
        endpoint: "/api/community/channels/:id/messages",
      },
    }, { browser: "chrome/134", os: "macos" })
    const point = toClientErrorWaeDataPoint(normalized)
    expect(point.blobs).toHaveLength(13)
    expect(point.blobs[11]).toBe("chrome/134")
    expect(point.blobs[12]).toBe("macos")
    const serialized = JSON.stringify(point)
    expect(serialized).not.toContain("app-aaa111.js")
    expect(serialized).not.toContain("MessageRow")
    expect(serialized).not.toContain("NEXT_DIGEST_9")
    expect(serialized).not.toContain("ApiError(502)")
    expect(serialized).not.toContain("/api/community/channels/:id/messages")
  })

  it("classifies empty, primitive, and opaque rejections with 0-PII type-only codes and extracts Event/DOM/numeric/reason diagnostics", () => {
    expect(extractSafeErrorFields(undefined)).toMatchObject({
      name: "Error",
      code: "empty_rejection_undefined",
      message: "Error(undefined)",
    })
    expect(extractSafeErrorFields(null)).toMatchObject({
      name: "Error",
      code: "empty_rejection_null",
      message: "Error(null)",
    })
    expect(extractSafeErrorFields("   ")).toMatchObject({
      name: "Error",
      code: "empty_rejection_string",
      message: "Error(string)",
    })

    // Primitive values must NEVER leak raw numbers, booleans, or symbol descriptions
    const numFields = extractSafeErrorFields(987654321)
    expect(numFields).toMatchObject({ name: "Error", code: "empty_rejection_number", message: "Error(number)" })
    expect(JSON.stringify(numFields)).not.toContain("987654321")

    const boolFields = extractSafeErrorFields(false)
    expect(boolFields).toMatchObject({ name: "Error", code: "empty_rejection_boolean", message: "Error(boolean)" })
    expect(JSON.stringify(boolFields)).not.toContain("false")

    const symFields = extractSafeErrorFields(Symbol("secret_token_xyz"))
    expect(symFields).toMatchObject({ name: "Error", code: "empty_rejection_symbol", message: "Error(symbol)" })
    expect(JSON.stringify(symFields)).not.toContain("secret_token_xyz")

    // Opaque objects emit 0-PII type/constructor only and never leak property values
    const opaqueFields = extractSafeErrorFields({ secret: "alice@example.com", token: "alook_live_999" })
    expect(opaqueFields).toMatchObject({ name: "Error", code: "empty_rejection_object", message: "Error(object)" })
    expect(JSON.stringify(opaqueFields)).not.toContain("alice@example.com")
    expect(JSON.stringify(opaqueFields)).not.toContain("alook_live_999")

    class CustomFailure {}
    expect(extractSafeErrorFields(new CustomFailure())).toMatchObject({
      name: "CustomFailure",
      code: "empty_rejection_object",
      message: "CustomFailure(object)",
    })

    // Event target.constructor.name & target.error (including AbortError drop)
    class IDBRequest {}
    const idbNullErr = { type: "error", target: Object.assign(new IDBRequest(), { error: null }) }
    expect(extractSafeErrorFields(idbNullErr)).toMatchObject({
      name: "Event",
      message: "Event(error:IDBRequest)",
    })

    const idbQuotaErr = {
      type: "error",
      target: Object.assign(new IDBRequest(), {
        error: new DOMException("Storage quota exceeded", "QuotaExceededError"),
      }),
    }
    expect(extractSafeErrorFields(idbQuotaErr)).toMatchObject({
      name: "QuotaExceededError",
      message: "Storage quota exceeded",
      code: "22",
    })

    const idbAbortEv = {
      type: "abort",
      target: Object.assign(new IDBRequest(), {
        error: new DOMException("Transaction aborted", "AbortError"),
      }),
    }
    expect(buildClientErrorEvent(idbAbortEv, {
      platform: "web",
      defaultKind: "unhandled_rejection",
      pathname: "/c",
    })).toBeNull()

    // Numeric CloseEvent/MediaError codes + constructor name
    class CloseEvent {
      type = "close"
      code = 1006
    }
    expect(extractSafeErrorFields(new CloseEvent())).toMatchObject({
      name: "CloseEvent",
      code: "1006",
      message: "Event(close)",
    })

    // .reason fallback (string + AbortError drop)
    expect(extractSafeErrorFields({ reason: "Socket closed for alice@example.com" })).toMatchObject({
      name: "Error",
      message: "Socket closed for [r]",
    })
    expect(buildClientErrorEvent({ reason: new DOMException("aborted", "AbortError") }, {
      platform: "web",
      defaultKind: "unhandled_rejection",
      pathname: "/c",
    })).toBeNull()

    // New codes & foreground breadcrumbs normalize cleanly with 0 API schema changes
    const ev = buildClientErrorEvent(null, {
      platform: "ios",
      defaultKind: "unhandled_rejection",
      boundary: "unhandled_rejection",
      pathname: "/c/channels/s1/c1",
      breadcrumbs: ["vis:hidden", "idb:flush", "vis:visible", "vis:pageshow:bf", "ws:fg:visible", "ws:close:1006", "ws:reconcile", "idb:resume", "idb:err", "sw:vis_update", "notif:dismiss"],
    })
    const normalized = normalizeClientErrorEvent(ev!)
    expect(normalized.code).toBe("empty_rejection_null")
    expect(normalized.breadcrumbs).toEqual(["vis:hidden", "idb:flush", "vis:visible", "vis:pageshow:bf", "ws:fg:visible", "ws:close:1006", "ws:reconcile", "idb:resume", "idb:err", "sw:vis_update", "notif:dismiss"])
    expect(toClientErrorWaeDataPoint(normalized).blobs[9]).toBe("empty_rejection_null")
  })

  it("classifies low-severity telemetry kinds separately while keeping full WAE normalization", () => {
    expect(CLIENT_ERROR_KINDS).toContain("agent_runtime_error")
    expect(CLIENT_ERROR_KINDS).toContain("sync_online_reconciled")
    expect(CLIENT_ERROR_KINDS).toContain("boot_timing")
    expect(CLIENT_ERROR_KINDS).toContain("daemon_lifecycle_event")
    expect(CLIENT_ERROR_KINDS).toContain("daemon_update_outcome")
    expect(CLIENT_ERROR_KINDS).toContain("external_bridge_reused")
    expect(CLIENT_ERROR_KINDS).toContain("notification_pipeline")
    expect(NATIVE_CLIENT_ERROR_KINDS).not.toContain("boot_timing")
    expect(NATIVE_CLIENT_ERROR_KINDS).not.toContain("daemon_update_outcome")
    expect(NATIVE_CLIENT_ERROR_KINDS).not.toContain("external_bridge_reused")
    expect(NATIVE_CLIENT_ERROR_KINDS).toContain("daemon_lifecycle_event")
    expect(NATIVE_CLIENT_ERROR_KINDS).toContain("notification_pipeline")
    expect(LOW_SEVERITY_CLIENT_ERROR_KINDS).toEqual([
      "agent_runtime_error",
      "sync_online_reconciled",
      "boot_timing",
      "daemon_lifecycle_event",
      "daemon_update_outcome",
      "external_bridge_reused",
      "mobile_push_wake",
      "notification_pipeline",
    ])
    expect(isLowSeverityClientErrorKind("agent_runtime_error")).toBe(true)
    expect(isLowSeverityClientErrorKind("sync_online_reconciled")).toBe(true)
    expect(isLowSeverityClientErrorKind("boot_timing")).toBe(true)
    expect(isLowSeverityClientErrorKind("daemon_lifecycle_event")).toBe(true)
    expect(isLowSeverityClientErrorKind("daemon_update_outcome")).toBe(true)
    expect(isLowSeverityClientErrorKind("external_bridge_reused")).toBe(true)
    expect(isLowSeverityClientErrorKind("notification_pipeline")).toBe(true)
    expect(isLowSeverityClientErrorKind("js_error")).toBe(false)
    expect(isLowSeverityClientErrorKind("ui_load_failed")).toBe(false)
    expect(isLowSeverityClientErrorKind("rust_panic")).toBe(false)

    const lifecycle = normalizeClientErrorEvent({
      platform: "desktop_macos",
      kind: "daemon_lifecycle_event",
      appVersion: "0.1.114",
      surface: "/c",
      boundary: "desktop_daemon_lifecycle",
      code: "slot_rolled_back",
      message: "event=slot_rolled_back source=managed from=0.2.0 to=0.1.9",
    })
    expect(toClientErrorWaeDataPoint(lifecycle).indexes[0]).toBe("desktop_macos:0.1.114:daemon_lifecycle_event")
    expect(toClientErrorWaeDataPoint(lifecycle).blobs[5]).toBe("daemon_lifecycle_event")
    expect(toClientErrorWaeDataPoint(lifecycle).blobs[9]).toBe("slot_rolled_back")

    const normalized = normalizeClientErrorEvent({
      platform: "web",
      kind: "agent_runtime_error",
      appVersion: "0.1.114",
      webBuildId: "build-1",
      schemaVersion: 4,
      surface: "/c/work/wt_99",
      boundary: "work_thread_runtime",
      code: "claude",
      message: "Not logged in · Please run /login for alice@example.com at /Users/alice/app.ts",
    })
    expect(normalized.surface).toBe("/c/work")
    expect(normalized.message).not.toContain("alice@example.com")
    expect(normalized.message).not.toContain("/Users/alice")
    const point = toClientErrorWaeDataPoint(normalized)
    expect(point.indexes[0]).toBe("web:0.1.114:agent_runtime_error")
    expect(point.blobs[5]).toBe("agent_runtime_error")
    expect(point.blobs[9]).toBe("claude")

    // Unified boot_timing preserves strictly allowlisted numeric/enum timing fields and drops non-allowlisted strings/paths.
    const timingNormalized = normalizeClientErrorEvent({
      platform: "desktop_windows",
      kind: "boot_timing",
      appVersion: "0.1.114",
      surface: "/c",
      boundary: "desktop_runtime_boot",
      code: "first_pair",
      message: "Desktop boot completed",
      state: {
        bootKind: "first_pair",
        pathRefreshMs: 42,
        pathSource: "reg",
        discoveryTotalMs: 610,
        healthyCount: 2,
        slowestProbeId: "codex-cli",
        slowestProbeMs: 580,
        bootTotalMs: 3250,
      },
    })
    expect(timingNormalized.state).toEqual({
      bootKind: "first_pair",
      pathRefreshMs: 42,
      pathSource: "reg",
      discoveryTotalMs: 610,
      healthyCount: 2,
      slowestProbeId: "codex-cli",
      slowestProbeMs: 580,
      bootTotalMs: 3250,
    })

    const poisonedTiming = normalizeClientErrorEvent({
      platform: "desktop_windows",
      kind: "boot_timing",
      appVersion: "0.1.114",
      surface: "/c",
      boundary: "desktop_runtime_boot",
      code: "first_pair",
      message: "ok",
      state: {
        bootKind: "/Users/alice/secret" as never,
        pathSource: "C:\\Users\\bob\\bin" as never,
        slowestProbeId: "cmk_secret_token" as never,
        pathRefreshMs: -5,
        discoveryTotalMs: Number.NaN,
      },
    })
    expect(poisonedTiming.state).toBeUndefined()
  })

  it("validates shellVersion semver and allowlisted ipcFailureReason without shifting WAE blob or double indices", () => {
    expect(BOOT_IPC_FAILURE_REASONS).toEqual([
      "ipc_acl_denied",
      "ipc_command_not_found",
      "ipc_timeout",
      "ipc_unknown",
    ])

    const valid = normalizeClientErrorEvent({
      platform: "desktop_macos",
      kind: "native_boot_failed",
      appVersion: "0.1.116",
      webBuildId: "build-1",
      schemaVersion: 4,
      surface: "/c",
      boundary: "desktop_runtime_boot",
      code: "ipc_timeout",
      message: "Desktop runtime boot IPC failed",
      state: {
        shellVersion: "0.1.116-beta.1",
        ipcFailureReason: "ipc_timeout",
      },
    })
    expect(valid.state).toEqual({
      shellVersion: "0.1.116-beta.1",
      ipcFailureReason: "ipc_timeout",
    })

    const point = toClientErrorWaeDataPoint(valid)
    expect(point.indexes[0]).toBe("desktop_macos:0.1.116:native_boot_failed")
    expect(point.blobs).toHaveLength(20)
    expect(point.blobs[5]).toBe("native_boot_failed")
    expect(point.blobs[6]).toBe("desktop_runtime_boot")
    expect(point.blobs[9]).toBe("ipc_timeout")
    expect(point.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(point.blobs[19]).toBe("ipc_timeout")
    expect(point.doubles).toEqual([1, 0])

    const poisoned = normalizeClientErrorEvent({
      platform: "desktop_windows",
      kind: "native_boot_failed",
      appVersion: "0.1.116",
      surface: "/c",
      boundary: "desktop_runtime_boot",
      code: "ipc_unknown",
      message: "Desktop runtime boot IPC failed",
      state: {
        shellVersion: "C:\\Users\\alice\\alook.exe",
        ipcFailureReason: "Command secret_path not allowed" as never,
      },
    })
    expect(poisoned.state).toBeUndefined()
  })

  it("normalizes api_request_failed events and boolean state.isJson without shifting WAE indices", () => {
    expect(CLIENT_ERROR_KINDS).toContain("api_request_failed")
    expect(isLowSeverityClientErrorKind("api_request_failed")).toBe(false)

    const nonJson = normalizeClientErrorEvent({
      platform: "web",
      kind: "api_request_failed",
      appVersion: "26.12.2802",
      webBuildId: "build-1",
      schemaVersion: 4,
      surface: "/c",
      boundary: "api_critical_funnel",
      name: "ApiError",
      code: "non_json_403",
      message: "Request was blocked by a network filter. Try again or switch networks.",
      state: {
        httpStatus: 403,
        endpoint: "/api/community/machines/pair",
        isJson: false,
        digest: "8f1234-SJC",
      },
    })
    expect(nonJson.state).toEqual({
      httpStatus: 403,
      endpoint: "/api/community/machines/:id",
      isJson: false,
      digest: "8f1234-SJC",
    })
    const point = toClientErrorWaeDataPoint(nonJson)
    expect(point.indexes[0]).toBe("web:26.12.2802:api_request_failed")
    expect(point.blobs).toHaveLength(13)
    expect(point.blobs[5]).toBe("api_request_failed")
    expect(point.blobs[6]).toBe("api_critical_funnel")
    expect(point.blobs[9]).toBe("non_json_403")
    expect(point.doubles).toEqual([1, 0])

    const jsonTrue = normalizeClientErrorEvent({
      platform: "web",
      kind: "api_request_failed",
      state: { httpStatus: 502, isJson: true },
    })
    expect(jsonTrue.state).toEqual({ httpStatus: 502, isJson: true })

    const invalidIsJson = normalizeClientErrorEvent({
      platform: "web",
      kind: "api_request_failed",
      state: { httpStatus: 502, isJson: "false" as unknown as boolean },
    })
    expect(invalidIsJson.state).toEqual({ httpStatus: 502 })
  })

  it("normalizes mobile_push_wake with globally disjoint WAE tail columns and drops invalid enums", () => {
    expect(CLIENT_ERROR_KINDS).toContain("mobile_push_wake")
    expect(NATIVE_CLIENT_ERROR_KINDS).not.toContain("mobile_push_wake")
    expect(isLowSeverityClientErrorKind("mobile_push_wake")).toBe(true)
    expect(MOBILE_PUSH_WAKE_SOURCES).toEqual(["channel", "resume", "visibility", "mount", "online"])
    expect(MOBILE_PUSH_WAKE_OUTCOMES).toEqual([
      "navigated",
      "viewer_mismatch",
      "aborted",
      "peek_failed",
      "navigate_failed",
      "ack_failed",
    ])

    const valid = normalizeClientErrorEvent({
      platform: "android",
      kind: "mobile_push_wake",
      appVersion: "26.12.2802",
      webBuildId: "build-1",
      schemaVersion: 4,
      surface: "/c/me",
      boundary: "mobile_push_wake",
      code: "navigated",
      message: "Mobile push activation wake",
      state: {
        wakeSource: "resume",
        wakeOutcome: "navigated",
        durationMs: 37,
      },
    })
    expect(valid.state).toEqual({
      wakeSource: "resume",
      wakeOutcome: "navigated",
      durationMs: 37,
    })

    const point = toClientErrorWaeDataPoint(valid)
    expect(point.indexes[0]).toBe("android:26.12.2802:mobile_push_wake")
    expect(point.blobs).toHaveLength(17)
    expect(point.blobs[5]).toBe("mobile_push_wake")
    expect(point.blobs[13]).toBe("")
    expect(point.blobs[14]).toBe("")
    expect(point.blobs[15]).toBe("resume")
    expect(point.blobs[16]).toBe("navigated")
    expect(point.doubles).toEqual([1, 0, 37])

    const emptyWake = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({ platform: "ios", kind: "mobile_push_wake" }),
    )
    expect(emptyWake.blobs).toHaveLength(17)
    expect(emptyWake.blobs.slice(13)).toEqual(["", "", "", ""])
    expect(emptyWake.doubles).toEqual([1, 0, 0])

    const poisoned = normalizeClientErrorEvent({
      platform: "android",
      kind: "mobile_push_wake",
      state: {
        wakeSource: "channel_123" as never,
        wakeOutcome: "/c/me/dm_secret" as never,
      },
    })
    expect(poisoned.state).toBeUndefined()
  })

  it("normalizes notification_pipeline and tail-appends WAE blobs[18..19] + doubles[3] without shifting", () => {
    const valid = normalizeClientErrorEvent({
      platform: "desktop_macos",
      kind: "notification_pipeline",
      appVersion: "26.12.2901",
      surface: "/c",
      boundary: "notification_pipeline",
      code: "present_ok",
      message: "Notification present: ok",
      state: {
        notifStage: "present",
        notifOutcome: "ok",
        durationMs: 42,
      },
    })
    expect(valid.state).toEqual({
      notifStage: "present",
      notifOutcome: "ok",
      durationMs: 42,
    })

    const point = toClientErrorWaeDataPoint(valid)
    expect(point.indexes[0]).toBe("desktop_macos:26.12.2901:notification_pipeline")
    expect(point.blobs).toHaveLength(19)
    expect(point.blobs[5]).toBe("notification_pipeline")
    expect(point.blobs.slice(13, 17)).toEqual(["", "", "", ""])
    expect(point.blobs[17]).toBe("present")
    expect(point.blobs[18]).toBe("ok")
    expect(point.doubles).toEqual([1, 0, 42])

    const emptyNotif = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({ platform: "web", kind: "notification_pipeline" }),
    )
    expect(emptyNotif.blobs).toHaveLength(19)
    expect(emptyNotif.blobs.slice(13)).toEqual(["", "", "", "", "", ""])
    expect(emptyNotif.doubles).toEqual([1, 0, 0])

    const directReply = normalizeClientErrorEvent({
      platform: "android",
      kind: "notification_pipeline",
      appVersion: "27.1.102",
      surface: "/c",
      boundary: "notification_pipeline",
      name: "NotificationPipeline",
      code: "direct_reply_keystore_error",
      message: "Notification direct_reply: keystore_error",
      state: {
        notifStage: "direct_reply",
        notifOutcome: "error",
        durationMs: 18,
      },
    })
    expect(directReply.state).toEqual({
      notifStage: "direct_reply",
      notifOutcome: "error",
      durationMs: 18,
    })
    const directReplyPoint = toClientErrorWaeDataPoint(directReply)
    expect(directReplyPoint.indexes[0]).toBe("android:27.1.102:notification_pipeline")
    expect(directReplyPoint.blobs[9]).toBe("direct_reply_keystore_error")
    expect(directReplyPoint.blobs[17]).toBe("direct_reply")
    expect(directReplyPoint.blobs[18]).toBe("error")
    expect(directReplyPoint.doubles).toEqual([1, 0, 18])

    const poisoned = normalizeClientErrorEvent({
      platform: "ios",
      kind: "notification_pipeline",
      state: {
        notifStage: "raw_channel_123" as never,
        notifOutcome: "secret_body" as never,
      },
    })
    expect(poisoned.state).toBeUndefined()
  })

  it("writes zero-PII boot_detail to WAE blob20 without shifting blobs[0..12] and omits padding when empty", () => {
    const discoveryUnknown = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent(
        {
          platform: "desktop_macos",
          kind: "native_boot_failed",
          appVersion: "26.12.3002",
          webBuildId: "build-3002",
          schemaVersion: 4,
          surface: "/c",
          boundary: "desktop_runtime_boot",
          name: "Error",
          code: "discovery_unknown",
          message: "Desktop local daemon discovery unknown (bridge_unavailable)",
          state: {
            stallStage: "bridge_verify",
            probeReason: "bridge_unavailable",
          },
        },
        { browser: "wkwebview", os: "macos" },
      ),
    )
    expect(discoveryUnknown.blobs).toHaveLength(20)
    expect(discoveryUnknown.blobs.slice(0, 13)).toEqual([
      "desktop_macos",
      "26.12.3002",
      "build-3002",
      "4",
      "/c",
      "native_boot_failed",
      "desktop_runtime_boot",
      expect.stringMatching(/^fp_[0-9a-f]{16}$/),
      "Error",
      "discovery_unknown",
      "",
      "wkwebview",
      "macos",
    ])
    expect(discoveryUnknown.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(discoveryUnknown.blobs[19]).toBe("bridge_verify:bridge_unavailable")
    expect(discoveryUnknown.doubles).toEqual([1, 0])

    const uiRetryProbe = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({
        platform: "desktop_windows",
        kind: "ui_retry",
        appVersion: "26.12.3002",
        surface: "/c",
        boundary: "desktop_runtime_boot",
        code: "ui_retry",
        message: "Desktop runtime boot retry (bridge_unavailable)",
        state: {
          stallStage: "bridge_verify",
          probeReason: "bridge_unavailable",
          ipcFailureReason: "ipc_timeout",
        },
      }),
    )
    expect(uiRetryProbe.blobs).toHaveLength(20)
    expect(uiRetryProbe.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(uiRetryProbe.blobs[19]).toBe("bridge_verify:bridge_unavailable")

    const uiRetryIpc = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({
        platform: "desktop_windows",
        kind: "ui_retry",
        appVersion: "26.12.3002",
        surface: "/c",
        boundary: "desktop_runtime_boot",
        code: "ui_retry",
        message: "Desktop runtime boot retry (ipc_timeout)",
        state: {
          stallStage: "boot_watchdog",
          ipcFailureReason: "ipc_timeout",
        },
      }),
    )
    expect(uiRetryIpc.blobs).toHaveLength(20)
    expect(uiRetryIpc.blobs[19]).toBe("boot_watchdog:ipc_timeout")

    const bootStall = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({
        platform: "desktop_linux",
        kind: "boot_stall",
        appVersion: "26.12.3002",
        surface: "/c",
        boundary: "desktop_runtime_boot",
        code: "boot_stall",
        message: "Desktop boot stalled",
        state: { stallStage: "auto_pair" },
      }),
    )
    expect(bootStall.blobs).toHaveLength(20)
    expect(bootStall.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(bootStall.blobs[19]).toBe("auto_pair")

    for (const kind of ["native_boot_failed", "ui_retry", "boot_stall"] as const) {
      const noBootState = toClientErrorWaeDataPoint(
        normalizeClientErrorEvent({
          platform: "desktop_macos",
          kind,
          appVersion: "26.12.3002",
          surface: "/c",
          boundary: "desktop_runtime_boot",
          code: kind,
          message: "Desktop boot event",
          state: { online: true },
        }),
      )
      expect(noBootState.blobs).toHaveLength(13)
    }

    // Reject paths, ports, emails, and non-enum strings so zero PII ever reaches blob20.
    const poisoned = normalizeClientErrorEvent({
      platform: "desktop_macos",
      kind: "native_boot_failed",
      appVersion: "26.12.3002",
      surface: "/c",
      boundary: "desktop_runtime_boot",
      code: "discovery_unknown",
      message: "Desktop local daemon discovery unknown",
      state: {
        stallStage: "/Users/alice/secret:8080",
        probeReason: "127.0.0.1:4321",
        ipcFailureReason: "C:\\Users\\bob\\alook.exe" as never,
      },
    })
    expect(poisoned.state).toBeUndefined()
    const poisonedWae = toClientErrorWaeDataPoint(poisoned)
    expect(poisonedWae.blobs).toHaveLength(13)
    expect(JSON.stringify(poisonedWae)).not.toContain("alice")
    expect(JSON.stringify(poisonedWae)).not.toContain("127.0.0.1")
    expect(JSON.stringify(poisonedWae)).not.toContain("bob")
  })

  it("projects strictly allowlisted 0-PII native_exception and rust_panic summaries into blob20 without shifting blobs[0..12]", () => {
    const iosCrash = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent(
        {
          platform: "ios",
          kind: "native_exception",
          appVersion: "26.12.3002",
          surface: "/other",
          boundary: "ios_metrickit",
          name: "MXCrashDiagnostic",
          code: "metrickit_crash",
          message: "signal=6 exc=6 code=0 Abort trap for alice@example.com",
          stack: [
            "libsystem_kernel.dylib [550E8400-E29B-41D4-A716-446655440000] +0x1130",
            "libsystem_c.dylib [550E8400-E29B-41D4-A716-446655440000] +0x74a2c",
            "Alook [550E8400-E29B-41D4-A716-446655440000] +0x1a2b3c",
          ],
        },
        { browser: "native_shell", os: "ios/26" },
      ),
    )
    expect(iosCrash.blobs).toHaveLength(20)
    expect(iosCrash.blobs.slice(0, 13)).toEqual([
      "ios",
      "26.12.3002",
      "",
      "0",
      "/other",
      "native_exception",
      "ios_metrickit",
      expect.stringMatching(/^fp_[0-9a-f]{16}$/),
      "MXCrashDiagnostic",
      "metrickit_crash",
      "",
      "native_shell",
      "ios/26",
    ])
    expect(iosCrash.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(iosCrash.blobs[19]).toBe("sig6:exc6:Alook+0x1a2b3c")
    expect(iosCrash.blobs[19]!).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i)
    expect(iosCrash.blobs[19]!).not.toContain("alice")

    // Falls back to first safe system frame when no app binary frame exists, and respects <= 64ch cap.
    const rustPanic = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({
        platform: "desktop_macos",
        kind: "rust_panic",
        appVersion: "26.12.3002",
        surface: "/other",
        boundary: "rust_panic",
        name: "RustPanic",
        code: "panic",
        message: "signal=11 exc=1",
        stack: [
          "VeryLongBinaryName12345678901234 +0xabcdef012345",
        ],
      }),
    )
    expect(rustPanic.blobs).toHaveLength(20)
    expect(rustPanic.blobs[19]).toBe("sig11:exc1:VeryLongBinaryName12345678901234+0xabcdef012345")
    expect(rustPanic.blobs[19]!.length).toBeLessThanOrEqual(64)

    // Preserves +0x<offset> under <= 64ch cap when signal + exception + long extension name exceed 64ch.
    const tightCap = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({
        platform: "ios",
        kind: "native_exception",
        appVersion: "26.12.3002",
        message: "signal=123 exc=456",
        stack: ["AlookNotificationServiceExtension +0x123456789abc"],
      }),
    )
    expect(tightCap.blobs).toHaveLength(20)
    expect(tightCap.blobs[19]!.length).toBeLessThanOrEqual(64)
    expect(tightCap.blobs[19]).toContain("+0x123456789abc")

    // Frame-only without signal/exc still emits safe binary+offset; signal-only omits frame separator.
    const frameOnly = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({
        platform: "ios",
        kind: "native_exception",
        message: "unexpected termination",
        stack: ["AlookLiveActivityExtension [550E8400-E29B-41D4-A716-446655440000] +0x20"],
      }),
    )
    expect(frameOnly.blobs).toHaveLength(20)
    expect(frameOnly.blobs[19]).toBe("AlookLiveActivityExtension+0x20")

    // Never leaks UUIDs, file paths, raw memory addresses, emails, or arbitrary PII into blob20.
    const poisonedCrash = toClientErrorWaeDataPoint(
      normalizeClientErrorEvent({
        platform: "ios",
        kind: "native_exception",
        appVersion: "26.12.3002",
        message: "Crash in /var/mobile/Containers/Data/alice@example.com 550e8400-e29b-41d4-a716-446655440000 0x000000016f2a1000 iPhone-Alice",
        stack: [
          "/var/mobile/Containers/Alook +0x10",
          "0x000000016f2a1000 in alice_fn",
          "bad..binary +0x20",
          "550e8400-e29b-41d4-a716-446655440000",
          "C:\\Windows\\System32\\ntdll.dll +0x30",
        ],
      }),
    )
    expect(poisonedCrash.blobs).toHaveLength(13)
    expect(poisonedCrash.blobs[19]).toBeUndefined()
  })
})

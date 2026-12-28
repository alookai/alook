import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { main, uploadDraft } from "./upload-google-play.mjs"

const bytes = Buffer.from("independent signed bundle bytes")
const hash = createHash("sha256").update(bytes).digest("hex")
const receipt = { package: "ai.alook.android", versionName: "0.1.63", versionCode: 10, bytes: bytes.length, sha256: hash }
const previous = { name: "active", versionCodes: ["9"], status: "completed" }
const oldDraft = { name: "old", versionCodes: ["8"], status: "draft" }
const publishedDraft = { name: "0.1.63 (10)", versionCodes: ["10"], status: "draft" }

function fixture(overrides: Record<number, unknown> = {}, failedAt = -1, failureResponse?: Response | Error) {
  const payloads = [
    { id: "write-edit" }, { bundles: [{ versionCode: 9 }] }, { apks: [{ versionCode: 8 }] },
    { versionCode: 10, sha256: hash }, { track: "internal", releases: [previous, oldDraft] },
    { track: "internal", releases: [previous, publishedDraft] }, { id: "write-edit" }, { id: "read-edit" },
    { track: "internal", releases: [previous, publishedDraft] }, { bundles: [{ versionCode: 10, sha256: hash }] },
  ]
  const calls: { url: string, options: RequestInit }[] = []
  const request = async (url: string, options: RequestInit) => {
    const index = calls.length
    calls.push({ url, options })
    if (index === failedAt) {
      if (failureResponse instanceof Error) throw failureResponse
      return failureResponse ?? new Response("untrusted server error", { status: 403 })
    }
    if (options.method === "DELETE") return new Response(null, { status: 204 })
    return Response.json(Object.hasOwn(overrides, index) ? overrides[index] : payloads[index])
  }
  return { calls, request }
}

async function runUploader(
  mode: string | undefined,
  { request, calls } = fixture(),
  failure?: string,
  overrideBundle?: Buffer,
) {
  const dir = mkdtempSync(join(tmpdir(), "alook-play-mode-"))
  const bundle = join(dir, "bundle.aab"), input = join(dir, "bundle.json"), output = join(dir, "result.json")
  const overridePath = overrideBundle ? join(dir, "downloaded.aab") : undefined
  try {
    if (overridePath && overrideBundle) writeFileSync(overridePath, overrideBundle)
    else writeFileSync(bundle, bytes)
    writeFileSync(input, JSON.stringify({ ...receipt, path: overridePath ? join(dir, "missing.aab") : bundle }))
    vi.stubGlobal("fetch", request)
    vi.stubEnv("GOOGLE_PLAY_ACCESS_TOKEN", "offline-token")
    vi.stubEnv("PLAY_REJECTED_RELEASE", mode)
    const operation = main(overridePath ? [input, output, overridePath] : [input, output])
    if (failure) await expect(operation).rejects.toThrow(failure)
    else await operation
    const raw = readFileSync(output, "utf8")
    expect(raw).not.toMatch(/offline-token|excluded-metadata|Please set|must not be set|PRIVATE_CONTEXT/)
    return { result: JSON.parse(raw), calls }
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
}

const commitUrl = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/ai.alook.android/edits/write-edit:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW"
const recoveryUrl = commitUrl + "&changesNotSentForReview=true"

describe("manual recovery of a rejected Play release", () => {
  it("rejects a string passed directly to the uploader before any request", async () => {
    const { request, calls } = fixture()
    await expect(uploadDraft(receipt, bytes, "offline-token", request, {}, "false" as unknown as boolean))
      .rejects.toThrow("Rejected release mode must be a boolean")
    expect(calls).toHaveLength(0)
  })

  it.each(["", "TRUE", " false", "1", "PRIVATE_CONTEXT"])("rejects invalid input %j before any request", async mode => {
    const { result, calls } = await runUploader(mode, fixture(), "PLAY_REJECTED_RELEASE must be true or false")
    expect(calls).toHaveLength(0)
    expect(result).toEqual({ stage: "input", committed: false, commitState: "not-attempted", readback: false, success: false })
  })

  it("records selection without claiming a commit when the upload hash differs", async () => {
    const { result, calls } = await runUploader("true", fixture({ 3: { versionCode: 10, sha256: "0".repeat(64) } }), "upload version/hash")
    expect(result).toEqual({ stage: "upload-bundle", editId: "write-edit", rejectedReleaseMode: true,
      committed: false, commitState: "not-attempted", readback: false, success: false })
    expect(calls.map(call => call.options.method)).toEqual(["POST", "GET", "GET", "POST", "DELETE"])
    expect(calls.at(-1)?.url).toMatch(/\/write-edit$/)
  })

  const rejected = (message: string, status = "INVALID_ARGUMENT") => Response.json({
    error: { code: 400, status, message, details: [{ metadata: "excluded-metadata" }] },
  }, { status: 400 })
  it.each([
    ["exact retry instruction", rejected("Please set the query parameter changesNotSentForReview to true"), "HTTP 400"],
    ["opposite instruction", rejected("The query parameter changesNotSentForReview must not be set"), "HTTP 400"],
    ["existing review", rejected("PRIVATE_CONTEXT", "FAILED_PRECONDITION"), "FAILED_PRECONDITION"],
    ["redirect", Response.redirect("https://example.invalid/", 307), "HTTP 307"],
    ["timeout", new Error("timeout"), "timeout"],
    ["different edit", undefined, "different committed edit"],
  ] as const)("stops after the protected commit on %s", async (_case, response, failure) => {
    const provider = response ? fixture({}, 6, response) : fixture({ 6: { id: "other" } })
    const { result, calls } = await runUploader("true", provider, failure)
    expect(result).toMatchObject({ rejectedReleaseMode: true, changesNotSentForReviewRequested: true,
      stage: "commit-draft", commitState: "unknown", committed: false, readback: false, success: false })
    expect(result).not.toHaveProperty("retriedWithChangesNotSentForReview")
    if (response instanceof Response) {
      expect(result.httpErrors).toMatchObject([{ stage: "commit-draft", method: "POST", httpStatus: response.status }])
    }
    expect(calls).toHaveLength(7)
    expect(calls.filter(call => call.url.includes(":commit"))).toEqual([calls[6]])
    expect(calls[6]).toMatchObject({ url: recoveryUrl, options: { method: "POST", redirect: "error", body: undefined } })
  })

  it.each([
    ["missing draft", fixture({ 8: { track: "internal", releases: [] } }), "readback"],
    ["different bundle", fixture({ 9: { bundles: [{ versionCode: 10, sha256: "0".repeat(64) }] } }), "readback"],
    ["cleanup", fixture({}, 10), "cleanup failed"],
  ] as const)("retains the confirmed commit on %s failure", async (_case, provider, failure) => {
    const { result, calls } = await runUploader("true", provider, failure)
    expect(result).toMatchObject({ rejectedReleaseMode: true, changesNotSentForReviewRequested: true,
      committed: true, commitState: "confirmed", readback: failure === "cleanup failed", success: false })
    if (failure === "cleanup failed") expect(result.cleanupFailed).toBe(true)
    expect(result).not.toHaveProperty("retriedWithChangesNotSentForReview")
    expect(calls.filter(call => call.url.includes(":commit")).map(call => call.url)).toEqual([recoveryUrl])
    expect(calls.filter(call => call.options.method === "DELETE").map(call => call.url)).toEqual([expect.stringMatching(/\/read-edit$/)])
  })
})

describe("verified bundle to Google Play internal draft", () => {
  it("uploads the bound bytes, preserves active releases and reads the committed draft/hash back", async () => {
    const { calls, request } = fixture()
    const progress: Record<string, unknown> = {}
    const expectedBytes = Buffer.from(bytes)
    const result = await uploadDraft(receipt, bytes, "offline-token", request, progress)
    expect(result).toEqual({ package: "ai.alook.android", track: "internal", status: "draft", versionCode: 10,
      sha256: hash, editId: "write-edit", committed: true, readback: true })
    expect(calls.map(call => [call.options.method, new URL(call.url).pathname])).toEqual([
      ["POST", "/androidpublisher/v3/applications/ai.alook.android/edits"],
      ["GET", "/androidpublisher/v3/applications/ai.alook.android/edits/write-edit/bundles"],
      ["GET", "/androidpublisher/v3/applications/ai.alook.android/edits/write-edit/apks"],
      ["POST", "/upload/androidpublisher/v3/applications/ai.alook.android/edits/write-edit/bundles"],
      ["GET", "/androidpublisher/v3/applications/ai.alook.android/edits/write-edit/tracks/internal"],
      ["PUT", "/androidpublisher/v3/applications/ai.alook.android/edits/write-edit/tracks/internal"],
      ["POST", "/androidpublisher/v3/applications/ai.alook.android/edits/write-edit:commit"],
      ["POST", "/androidpublisher/v3/applications/ai.alook.android/edits"],
      ["GET", "/androidpublisher/v3/applications/ai.alook.android/edits/read-edit/tracks/internal"],
      ["GET", "/androidpublisher/v3/applications/ai.alook.android/edits/read-edit/bundles"],
      ["DELETE", "/androidpublisher/v3/applications/ai.alook.android/edits/read-edit"],
    ])
    expect(calls[3].options.body).toEqual(expectedBytes)
    expect(new URL(calls[3].url).searchParams.get("uploadType")).toBe("media")
    expect(JSON.parse(calls[5].options.body as string)).toEqual({ track: "internal", releases: [previous, publishedDraft] })
    expect(calls[6].options.body).toBeUndefined()
    expect(Object.fromEntries(new URL(calls[6].url).searchParams)).toEqual({
      changesInReviewBehavior: "ERROR_IF_IN_REVIEW",
    })
    expect(JSON.stringify(result)).not.toContain("offline-token")
    expect(progress).toMatchObject({ stage: "confirmed", committed: true, commitState: "confirmed", readback: true })
  })

  it.each([
    { ...receipt, package: "wrong.app" }, { ...receipt, versionCode: 0 },
    { ...receipt, bytes: 1 }, { ...receipt, sha256: "0".repeat(64) },
  ])("refuses an unbound input before any external edit: %j", async altered => {
    const { request, calls } = fixture()
    await expect(uploadDraft(altered, bytes, "offline-token", request)).rejects.toThrow("verified bundle receipt")
    expect(calls).toHaveLength(0)
  })

  it("rejects missing auth without exposing or calling it", async () => {
    const { request, calls } = fixture()
    await expect(uploadDraft(receipt, bytes, "", request)).rejects.toThrow("Missing Google Play access token")
    expect(calls).toHaveLength(0)
  })

  it.each([["bundles", 10], ["bundles", 11], ["apks", 10], ["apks", 11]] as const)("refuses reused or lower version code when Play %s already has %s", async (kind, versionCode) => {
    const { request, calls } = fixture({ [kind === "bundles" ? 1 : 2]: { [kind]: [{ versionCode }] } })
    await expect(uploadDraft(receipt, bytes, "offline-token", request)).rejects.toThrow("start a new workflow run")
    expect(calls.filter(call => call.options.method === "POST")).toHaveLength(1)
    expect(calls.at(-1)?.options.method).toBe("DELETE")
  })

  it.each([
    [3, { versionCode: 10, sha256: "0".repeat(64) }, "upload version/hash"],
    [3, { versionCode: 11, sha256: hash }, "upload version/hash"],
    [4, { track: "production" }, "different track"],
    [8, { track: "internal", releases: [{ status: "completed", versionCodes: ["10"] }] }, "readback"],
    [9, { bundles: [{ versionCode: 10, sha256: "0".repeat(64) }] }, "readback"],
  ] as const)("retains failure at independent response boundary %s", async (index, response, error) => {
    const { request, calls } = fixture({ [index]: response })
    const progress: Record<string, unknown> = {}
    await expect(uploadDraft(receipt, bytes, "offline-token", request, progress)).rejects.toThrow(error)
    if (index < 6) expect(calls.some(call => call.url.includes(":commit"))).toBe(false)
    else expect(progress).toMatchObject({ committed: true, commitState: "confirmed", stage: "readback" })
    expect(JSON.stringify(progress)).not.toContain("offline-token")
  })

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])("propagates HTTP failure at step %s without retrying mutation", async failedAt => {
    const { request, calls } = fixture({}, failedAt)
    const progress: Record<string, unknown> = {}
    await expect(uploadDraft(receipt, bytes, "offline-token", request, progress)).rejects.toThrow("HTTP 403")
    expect(calls.filter(call => call.url.includes(":commit"))).toHaveLength(failedAt >= 6 ? 1 : 0)
    if (failedAt === 6) {
      expect(progress.commitState).toBe("unknown")
      expect(calls.at(-1)?.options.method).toBe("POST")
    }
  })

  it("preserves Google's review reason without retrying or changing an unknown edit", async () => {
    const { request, calls } = fixture({}, 6, Response.json({ error: {
      code: 400, status: "FAILED_PRECONDITION", message: "Provider prose is not a receipt field",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "CHANGES_ALREADY_IN_REVIEW", metadata: { private: "excluded-metadata" } }],
    } }, { status: 400 }))
    const progress: Record<string, unknown> = {}
    await expect(uploadDraft(receipt, bytes, "offline-token", request, progress)).rejects.toThrow("FAILED_PRECONDITION, CHANGES_ALREADY_IN_REVIEW")
    expect(progress).toMatchObject({ stage: "commit-draft", commitState: "unknown", httpErrors: [{
      method: "POST", stage: "commit-draft", httpStatus: 400, responseJson: "parsed",
      googleCode: 400, googleStatus: "FAILED_PRECONDITION", reasons: ["CHANGES_ALREADY_IN_REVIEW"],
    }] })
    expect(calls).toHaveLength(7)
    expect(calls.filter(call => call.url.includes(":commit"))).toHaveLength(1)
    expect(calls.some(call => call.options.method === "DELETE")).toBe(false)
    expect(JSON.stringify(progress)).not.toContain("excluded-metadata")
    expect(JSON.stringify(progress)).not.toContain("Provider prose")
  })

  it.each([
    [{ code: 400, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "INVALID_RELEASE" }] }, { googleCode: 400, googleStatus: "INVALID_ARGUMENT", reasons: ["INVALID_RELEASE"] }],
    [{ code: 400, errors: [{ reason: "badRequest", message: "excluded legacy prose" }] }, { googleCode: 400, reasons: ["badRequest"] }],
  ])("retains the actual Google error fields for a different 400: %j", async (error, expected) => {
    const { request } = fixture({}, 6, Response.json({ error }, { status: 400 }))
    const progress: Record<string, unknown> = {}
    await expect(uploadDraft(receipt, bytes, "offline-token", request, progress)).rejects.toThrow("HTTP 400")
    expect(progress.httpErrors).toEqual([{ method: "POST", stage: "commit-draft", httpStatus: 400, messageHint: "Unrecognized Google error message", responseJson: "parsed", ...expected }])
    expect(JSON.stringify(progress)).not.toContain("CHANGES_ALREADY_IN_REVIEW")
    expect(JSON.stringify(progress)).not.toContain("excluded legacy prose")
  })

  it.each([
    ["The query parameter changesNotSentForReview must not be set", "Google requires omitting changesNotSentForReview for this edit.", true],
    ["Please set the query parameter changesNotSentForReview to true", "Google requires changesNotSentForReview=true for this edit.", true],
    ["Changes are sent for review automatically. The query parameter changesNotSentForReview must not be set.", "Google requires omitting changesNotSentForReview for this edit.", false],
    ["Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true", "Google requires changesNotSentForReview=true for this edit.", true],
  ])("explains the Google parameter instruction without retrying: %s", async (instruction, hint, sensitiveSuffix) => {
    const token = "SECRET_HINT_TOKEN_54"
    const { request, calls } = fixture({}, 6, Response.json({ error: { code: 400, status: "INVALID_ARGUMENT",
      message: sensitiveSuffix ? `${instruction}. Bearer ${token} private@example.test https://private.test/?token=hidden /private/context` : instruction } }, { status: 400 }))
    const progress: Record<string, unknown> = {}
    const error = await uploadDraft(receipt, bytes, token, request, progress).catch(value => value)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain(hint)
    expect(progress.httpErrors).toEqual([{ method: "POST", stage: "commit-draft", httpStatus: 400, responseJson: "parsed",
      messageHint: hint, googleCode: 400, googleStatus: "INVALID_ARGUMENT" }])
    expect(progress).toMatchObject({ commitState: "unknown" })
    expect(calls).toHaveLength(7)
    expect(calls.filter(call => call.url.includes(":commit"))).toHaveLength(1)
    expect(calls.some(call => call.options.method === "DELETE")).toBe(false)
    for (const excluded of [token, "Bearer", "private@example.test", "https://private.test", "/private/context"]) {
      expect(JSON.stringify(progress) + error.message).not.toContain(excluded)
    }
  })

  const instruction = "Please set the query parameter changesNotSentForReview to true"
  const full = "Changes cannot be sent for review automatically. " + instruction
  const rejection = (message: string, status = 400) => Response.json({
    error: { code: 400, message, details: [{ metadata: "excluded-metadata" }] },
  }, { status })

  function retryFixture(message: string, second?: () => Response, overrides = {}) {
    const { request } = fixture(overrides)
    let attempts = 0
    return vi.fn(async (url: string, options: RequestInit) => {
      if (url.includes(":commit")) {
        if (++attempts === 1) return rejection(message)
        if (second) return second()
      }
      return request(url, options)
    })
  }

  it.each([instruction, instruction + ".", full, full + "."])("retries only the same commit for %s", async message => {
    const request = retryFixture(message)
    const result = await uploadDraft(receipt, bytes, "offline-token", request)
    expect(result).toMatchObject({ committed: true, readback: true, retriedWithChangesNotSentForReview: true })
    const calls = request.mock.calls
    const commit = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/ai.alook.android/edits/write-edit:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW"
    expect(calls.filter(([url]) => url.includes(":commit")).map(([url, options]) =>
      [url, options.method, options.body])).toEqual([
      [commit, "POST", undefined], [commit + "&changesNotSentForReview=true", "POST", undefined],
    ])
    expect(calls.filter(([url]) => url.includes("/upload/"))).toHaveLength(1)
    expect(calls.filter(([, options]) => options.method === "PUT")).toHaveLength(1)
    expect(calls.filter(([, options]) => options.method === "DELETE").map(([url]) => url)).toEqual([expect.stringMatching(/\/read-edit$/)])
  })

  it.each([
    [5, 400, instruction], [6, 403, full], [6, 400, instruction + ".."], [6, 400, full + "\n"],
    [6, 400, " " + instruction], [6, 400, instruction + ": context"], [6, 400, full + " extra"],
  ] as const)("rejects an ineligible response at %i with HTTP %i and %s", async (index, status, message) => {
    const { request, calls } = fixture({}, index, rejection(message, status))
    await expect(uploadDraft(receipt, bytes, "offline-token", request)).rejects.toThrow(`HTTP ${status}`)
    expect(calls.filter(call => call.url.includes(":commit"))).toHaveLength(index === 6 ? 1 : 0)
    expect(calls.at(-1)?.options.method).toBe(index === 6 ? "POST" : "DELETE")
  })

  it.each([
    [() => { throw new Error("timeout") }, "timeout"],
    [() => Response.json({ id: "wrong" }), "different committed edit"],
  ] as const)("keeps a second ambiguous commit unknown on %s", async (second, reason) => {
    const request = retryFixture(instruction, second)
    const progress = {}
    await expect(uploadDraft(receipt, bytes, "offline-token", request, progress)).rejects.toThrow(reason)
    expect(progress).toMatchObject({ commitState: "unknown", retriedWithChangesNotSentForReview: true,
      httpErrors: [{ httpStatus: 400, stage: "commit-draft" }] })
    expect(request).toHaveBeenCalledTimes(8)
    expect(request.mock.calls.at(-1)?.[0]).toContain("&changesNotSentForReview=true")
  })

  it.each(["success", "second rejection", "readback failure"])("writes the retry receipt on %s", async outcome => {
    const dir = mkdtempSync(join(tmpdir(), "alook-play-retry-"))
    const bundle = join(dir, "bundle.aab"), input = join(dir, "bundle.json"), output = join(dir, "result.json")
    const request = retryFixture(full, outcome === "second rejection" ? () => rejection(full) : undefined,
      outcome === "readback failure" ? { 8: { track: "internal", releases: [] } } : {})
    try {
      writeFileSync(bundle, bytes)
      writeFileSync(input, JSON.stringify({ ...receipt, path: bundle }))
      vi.stubGlobal("fetch", request)
      vi.stubEnv("GOOGLE_PLAY_ACCESS_TOKEN", "offline-token")
      const operation = main([input, output])
      if (outcome === "success") await operation
      else await expect(operation).rejects.toThrow(outcome === "second rejection" ? "HTTP 400" : "readback")
      const raw = readFileSync(output, "utf8")
      expect(raw).not.toMatch(/offline-token|excluded-metadata|Please set/)
      const result = JSON.parse(raw)
      expect(result).toMatchObject({ retriedWithChangesNotSentForReview: true,
        committed: outcome !== "second rejection", readback: outcome === "success" })
      const diagnosis = { httpStatus: 400, stage: "commit-draft", messageHint: "Google requires changesNotSentForReview=true for this edit." }
      if (outcome === "second rejection") {
        expect(result).toMatchObject({ success: false, commitState: "unknown", httpErrors: [diagnosis, diagnosis] })
      } else if (outcome === "readback failure") {
        expect(result).toMatchObject({ success: false, stage: "readback", commitState: "confirmed", httpErrors: [diagnosis] })
      }
      const calls = request.mock.calls
      expect(calls.filter(([url]) => url.includes(":commit"))).toHaveLength(2)
      expect(calls.filter(([, options]) => options.method === "DELETE").map(([url]) => url))
        .toEqual(outcome === "second rejection" ? [] : [expect.stringMatching(/\/read-edit$/)])
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ["missing", undefined],
    ["null", null],
    ["object", { access_token: "PRIVATE_HINT_CONTEXT" }],
    ["unknown", "Invalid request PRIVATE_HINT_CONTEXT"],
    ["oversized", "X".repeat(16384) + " PRIVATE_HINT_CONTEXT"],
    ["embedded", "Private context: The query parameter changesNotSentForReview must not be set. PRIVATE_HINT_CONTEXT"],
    ["word boundary", "The query parameter changesNotSentForReview must not be setValue PRIVATE_HINT_CONTEXT"],
    ["conflicting", "The query parameter changesNotSentForReview must not be set. Please set the query parameter changesNotSentForReview to true. PRIVATE_HINT_CONTEXT"],
    ["mismatched automatic introduction", "Changes are sent for review automatically. Please set the query parameter changesNotSentForReview to true. PRIVATE_HINT_CONTEXT"],
    ["mismatched manual introduction", "Changes cannot be sent for review automatically. The query parameter changesNotSentForReview must not be set. PRIVATE_HINT_CONTEXT"],
    ["dynamic complete prefix", "PRIVATE_HINT_CONTEXT Changes are sent for review automatically. The query parameter changesNotSentForReview must not be set."],
    ["conflicting complete formats", "Changes are sent for review automatically. The query parameter changesNotSentForReview must not be set. Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true. PRIVATE_HINT_CONTEXT"],
  ])("leaves a %s Google message unrecognized without copying or guessing", async (_kind, message) => {
    const { request, calls } = fixture({}, 6, Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message } }, { status: 400 }))
    const progress: Record<string, unknown> = {}
    const error = await uploadDraft(receipt, bytes, "offline-token", request, progress).catch(value => value)
    expect(error).toBeInstanceOf(Error)
    expect(progress.httpErrors).toEqual([{ method: "POST", stage: "commit-draft", httpStatus: 400, responseJson: "parsed",
      messageHint: "Unrecognized Google error message", googleCode: 400, googleStatus: "INVALID_ARGUMENT" }])
    expect(progress).toMatchObject({ commitState: "unknown" })
    expect(calls).toHaveLength(7)
    for (const excluded of ["PRIVATE_HINT_CONTEXT", "CHANGES_ALREADY_IN_REVIEW", "Google requires", "X".repeat(128)]) {
      expect(JSON.stringify(progress) + error.message).not.toContain(excluded)
    }
  })

  it.each(["non-JSON", "body-read failure"])("keeps the HTTP error when its body has %s", async kind => {
    const response = new Response("excluded raw body", { status: 502 })
    if (kind === "body-read failure") Object.defineProperty(response, "json", { value: async () => { throw new Error("excluded read failure") } })
    const { request, calls } = fixture({}, 6, response)
    const progress: Record<string, unknown> = {}
    await expect(uploadDraft(receipt, bytes, "offline-token", request, progress)).rejects.toThrow("HTTP 502 at commit-draft")
    expect(progress.httpErrors).toEqual([{ method: "POST", stage: "commit-draft", httpStatus: 502, messageHint: "Unrecognized Google error message", responseJson: "unavailable" }])
    expect(calls).toHaveLength(7)
    expect(JSON.stringify(progress)).not.toContain("excluded")
  })

  it.each(["status", "reason"] as const)("excludes credentials in %s and arbitrary fields while retaining valid reasons", async field => {
    const token = "SECRET_TOKEN_54"
    const { request } = fixture({}, 6, Response.json({ error: {
      code: 400, status: field === "status" ? token : "FAILED_PRECONDITION", message: `Bearer ${token}`,
      details: [
        { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: field === "reason" ? token : "CHANGES_ALREADY_IN_REVIEW", metadata: { Authorization: `Bearer ${token}` } },
        { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "CHANGES_ALREADY_IN_REVIEW" },
        { "@type": "untrusted-type", reason: "EXCLUDED_WRONG_TYPE" },
      ],
      errors: [{ reason: "CHANGES_ALREADY_IN_REVIEW" }, { reason: "Bearer OTHER_SECRET" }, { reason: "X".repeat(129) }],
    } }, { status: 400 }))
    const progress: Record<string, unknown> = {}
    const error = await uploadDraft(receipt, bytes, token, request, progress).catch(value => value)
    expect(error).toBeInstanceOf(Error)
    expect(progress.httpErrors).toEqual([{ method: "POST", stage: "commit-draft", httpStatus: 400, messageHint: "Unrecognized Google error message", responseJson: "parsed", googleCode: 400,
      ...(field === "status" ? {} : { googleStatus: "FAILED_PRECONDITION" }), reasons: ["CHANGES_ALREADY_IN_REVIEW"] }])
    for (const excluded of [token, "Bearer", "Authorization", "metadata", "EXCLUDED_WRONG_TYPE", "X".repeat(129)]) {
      expect(JSON.stringify(progress) + error.message).not.toContain(excluded)
    }
  })

  it("retains HTTP errors in order when the original operation and cleanup both fail", async () => {
    const { request, calls } = fixture({}, 3, Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 }))
    const failingCleanup = async (url: string, options: RequestInit) => {
      if (options.method !== "DELETE") return request(url, options)
      calls.push({ url, options })
      return new Response(null, { status: 503 })
    }
    const progress: Record<string, unknown> = {}
    const error = await uploadDraft(receipt, bytes, "offline-token", failingCleanup, progress).catch(value => value)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.errors[0].message).toContain("HTTP 403")
    expect(error.errors[1].message).toContain("HTTP 503")
    expect(progress).toMatchObject({ cleanupFailed: true, httpErrors: [
      { method: "POST", stage: "upload-bundle", httpStatus: 403, responseJson: "parsed", googleCode: 403, googleStatus: "PERMISSION_DENIED" },
      { method: "DELETE", stage: "upload-bundle", httpStatus: 503, responseJson: "unavailable" },
    ] })
  })

  it.each([
    [{ code: 400, status: "FAILED_PRECONDITION", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "CHANGES_ALREADY_IN_REVIEW" }] },
      { googleStatus: "FAILED_PRECONDITION", reasons: ["CHANGES_ALREADY_IN_REVIEW"], messageHint: "Unrecognized Google error message" }],
    [{ code: 400, status: "INVALID_ARGUMENT", message: "Changes are sent for review automatically. The query parameter changesNotSentForReview must not be set. SECRET_DYNAMIC_CONTEXT" },
      { googleStatus: "INVALID_ARGUMENT", messageHint: "Google requires omitting changesNotSentForReview for this edit." }],
  ])("writes the HTTP diagnosis into the real main failure receipt: %j", async (providerError, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "alook-play-http-error-"))
    const bundle = join(dir, "bundle.aab"), input = join(dir, "bundle.json"), output = join(dir, "result.json")
    const { request, calls } = fixture({}, 6, Response.json({ error: providerError }, { status: 400 }))
    try {
      writeFileSync(bundle, bytes)
      writeFileSync(input, JSON.stringify({ ...receipt, path: bundle }))
      vi.stubGlobal("fetch", request)
      vi.stubEnv("GOOGLE_PLAY_ACCESS_TOKEN", "offline-token")
      await expect(main([input, output])).rejects.toThrow("HTTP 400")
      expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({ stage: "commit-draft", committed: false, commitState: "unknown",
        readback: false, editId: "write-edit", success: false, httpErrors: [{ method: "POST", stage: "commit-draft", httpStatus: 400,
          responseJson: "parsed", googleCode: 400, ...expected }] })
      expect(readFileSync(output, "utf8")).not.toContain("SECRET_DYNAMIC_CONTEXT")
      expect(calls).toHaveLength(7)
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("preserves confirmed business state when read-edit cleanup fails", async () => {
    const { request } = fixture()
    const progress: Record<string, unknown> = {}
    const failingCleanup = async (url: string, options: RequestInit) => options.method === "DELETE"
      ? new Response(null, { status: 503 }) : request(url, options)
    await expect(uploadDraft(receipt, bytes, "offline-token", failingCleanup, progress)).rejects.toThrow("cleanup failed")
    expect(progress).toMatchObject({ committed: true, readback: true, cleanupFailed: true })
    expect(progress.httpErrors).toEqual([{ method: "DELETE", stage: "confirmed", httpStatus: 503, messageHint: "Unrecognized Google error message", responseJson: "unavailable" }])
  })
})

describe("CLI bundle path override and argument validation", () => {
  it("uploads a cross-job downloaded AAB via the optional 3rd CLI argument", async () => {
    const { result, calls } = await runUploader("false", fixture(), undefined, bytes)
    expect(result).toMatchObject({ committed: true, readback: true, sha256: hash })
    expect(calls.filter(call => call.url.includes("/upload/"))).toHaveLength(1)
  })

  it("fails closed on SHA-256 mismatch when using the 3rd CLI bundlePath argument", async () => {
    const { calls } = await runUploader(
      "false",
      fixture(),
      "differs from the verified bundle receipt",
      Buffer.from("tampered"),
    )
    expect(calls).toHaveLength(0)
  })

  it.each([["only-one"], ["a", "b", "c", "d"]])("rejects invalid CLI argument count %j", async (args) => {
    await expect(main(args)).rejects.toThrow("Expected verified bundle receipt")
  })
})

describe("actual Mobile Release job admission", () => {
  const workflow = readFileSync(resolve(import.meta.dirname, "../../../.github/workflows/mobile-release.yml"), "utf8")
  const knipRequire = createRequire(realpathSync(resolve(import.meta.dirname, "../../../src/web/node_modules/knip/package.json")))
  const mobile = knipRequire("yaml").parse(workflow)
  const buildSteps = mobile.jobs["build-android"].steps
  const steps = mobile.jobs["publish-android"].steps
  const uploader = steps.find((step: { name: string }) => step.name === "Upload and confirm Google Play internal draft")

  it("limits the default-off recovery input to the uploader step", () => {
    expect(mobile.on.workflow_dispatch.inputs.play_rejected_release).toMatchObject({ type: "boolean", default: false })
    expect(buildSteps.filter((step: { env?: object }) => step.env && "PLAY_REJECTED_RELEASE" in step.env)).toEqual([])
    expect(steps.filter((step: { env?: object }) => step.env && "PLAY_REJECTED_RELEASE" in step.env)).toEqual([uploader])
  })

  it.each([
    ["push", {}, false],
    ["push", { play_upload: true, play_rejected_release: true }, false],
    ["workflow_dispatch", { play_upload: true }, false],
    ["workflow_dispatch", { play_upload: true, play_rejected_release: false }, false],
    ["workflow_dispatch", { play_upload: true, play_rejected_release: true }, true],
    ["workflow_dispatch", { play_upload: true, play_rejected_release: true, publish_release: true }, true],
  ] as const)("passes the selected commit mode to the uploader for %s %j", async (event_name, inputs, recovery) => {
    const expression = uploader.env.PLAY_REJECTED_RELEASE.match(/^\$\{\{(.+)\}\}$/)[1]
    const mode = new Function("github", "inputs", `return ${expression}`)({ event_name }, inputs)
    expect(mode).toBe(recovery)
    const { result, calls } = await runUploader(String(mode))
    expect(result).toEqual({ package: receipt.package, track: "internal", status: "draft", versionCode: 10,
      sha256: hash, editId: "write-edit", committed: true, readback: true,
      ...(recovery && { rejectedReleaseMode: true, changesNotSentForReviewRequested: true }) })
    expect(calls.map(call => call.options.method)).toEqual(["POST", "GET", "GET", "POST", "GET", "PUT", "POST", "POST", "GET", "GET", "DELETE"])
    expect(calls.filter(call => call.url.includes("/upload/"))).toHaveLength(1)
    expect(JSON.parse(calls[5].options.body as string)).toEqual({ track: "internal", releases: [previous, publishedDraft] })
    expect(calls.filter(call => call.url.includes(":commit")).map(call => call.url)).toEqual([recovery ? recoveryUrl : commitUrl])
    expect(calls[6].options.body).toBeUndefined()
    expect(calls.filter(call => call.options.redirect).map(call => [call.url, call.options.redirect])).toEqual(recovery ? [[recoveryUrl, "error"]] : [])
    expect(calls.slice(8).map(call => new URL(call.url).pathname.split("/edits/")[1])).toEqual(["read-edit/tracks/internal", "read-edit/bundles", "read-edit"])
  })
  const condition = (job: string) => {
    const expression = mobile.jobs[job].if as string
    return new Function("github", "inputs", `return ${expression}`) as (
      github: { event_name: string; ref?: string },
      inputs: object,
    ) => boolean
  }
  it.each([
    ["push", {}, true, true, true, true, true],
    ["workflow_dispatch", { ios: false, android: true }, false, true, false, false, false],
    ["workflow_dispatch", { ios: true, android: false, play_upload: false }, true, false, false, false, false],
    ["workflow_dispatch", { ios: true, upload: true }, true, false, true, true, false],
    ["workflow_dispatch", { ios: false, upload: true }, false, false, false, true, false],
    ["workflow_dispatch", { ios: false, android: false, play_upload: true }, false, true, true, false, true],
    ["workflow_dispatch", { ios: false, publish_release: true }, false, false, false, false, false],
    ["workflow_dispatch", { ios: false, play_rejected_release: true }, false, false, false, false, false],
  ])("admits requested platforms and decoupled publish jobs for %s %j", (
    event_name, inputs, ios, android, gate, pubIos, pubAndroid,
  ) => {
    const ctx = { event_name, ref: "refs/heads/main" }
    expect(condition("build-ios")(ctx, inputs)).toBe(ios)
    expect(condition("build-android")(ctx, inputs)).toBe(android)
    expect(condition("verify-upgrade-gate")(ctx, inputs)).toBe(gate)
    expect(condition("publish-ios")(ctx, inputs)).toBe(pubIos)
    expect(condition("publish-android")(ctx, inputs)).toBe(pubAndroid)
  })

  it("blocks non-main workflow_dispatch from all build, gate, and publish jobs", () => {
    const offMain = { event_name: "workflow_dispatch", ref: "refs/heads/feature" }
    const allOn = { ios: true, upload: true, android: true, play_upload: true, publish_release: true }
    for (const job of ["verify-upgrade-gate", "build-ios", "publish-ios", "build-android", "publish-android"]) {
      expect(condition(job)(offMain, allOn), job).toBe(false)
    }
  })

  it.each([
    ["push", {}, true, true],
    ["workflow_dispatch", { android: true, play_upload: false }, false, false],
    ["workflow_dispatch", { android: true, play_upload: true }, false, true],
    ["workflow_dispatch", { play_upload: true, publish_release: false }, false, true],
    ["workflow_dispatch", { android: true, publish_release: true }, true, false],
    ["workflow_dispatch", { play_upload: true, publish_release: true }, true, true],
    ["workflow_dispatch", { android: true, play_rejected_release: true }, false, false],
    ["workflow_dispatch", { play_upload: true, play_rejected_release: true }, false, true],
    ["workflow_dispatch", { play_upload: true, play_rejected_release: true, publish_release: true }, true, true],
  ])("separates Release and Play admission for %s %j", (event_name, inputs, publish, play) => {
    expect(condition("build-android")({ event_name, ref: "refs/heads/main" }, inputs)).toBe(true)
    expect(condition("publish-android")({ event_name, ref: "refs/heads/main" }, inputs)).toBe(publish || play)
    expect(condition("sync-release-manifest")({ event_name, ref: "refs/heads/main" }, inputs)).toBe(publish)
    const admitted = (name: string) => {
      const step = workflow.split(`      - name: ${name}\n`)[1].split("      - name:")[0]
      const expression = step.match(/^        if: (.+)$/m)?.[1]
      const run = new Function("github", "inputs", "always", `return ${expression ?? "true"}`)
      return run({ event_name }, inputs, () => true)
    }
    for (const name of ["Resolve GitHub release", "Attach APK to GitHub release", "Append Android download to release body"]) {
      expect(admitted(name), name).toBe(publish)
    }
    for (const name of ["Verify Google Play authentication inputs", "Authenticate Google Play upload",
      "Upload and confirm Google Play internal draft", "Upload Google Play result receipt"]) {
      expect(admitted(name), name).toBe(play)
    }
  })
})

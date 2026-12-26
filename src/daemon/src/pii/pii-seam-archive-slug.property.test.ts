import { gzipSync } from "node:zlib"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { isValidAnalyticsSlug, sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import { detectArchiveKind, scanArchiveBytes } from "./archive-scan.js"
import { scanBytesForPii, scanTextForPii } from "./attachment-filter.js"
import { PiiError } from "./evaluator.js"
import type { PiiProxy } from "./proxy.js"

const SEED = 20261224
const SECRET_MARKER = "SECRET_TOKEN_XYZ_9876543210"

function createMarkerPiiProxy(marker = SECRET_MARKER): PiiProxy {
  const check = (text: string) =>
    text.includes(marker)
      ? [{ id: "marker", name: "MarkerFilter" }]
      : []
  return {
    hasEnabledFilters: () => true,
    async filterWithResult(_botId, text) {
      return { text, triggeredFilters: check(text) }
    },
    async filterBatchWithResult(_botId, texts) {
      for (const text of texts) {
        const hits = check(text)
        if (hits.length > 0) return { texts: [...texts], triggeredFilters: hits }
      }
      return { texts: [...texts], triggeredFilters: [] }
    },
    async local() {
      throw new Error("unused")
    },
  }
}

describe("Local PII fail-closed, 16 KiB seam, and linear analytics slug property invariants", () => {
  it("scanTextForPii detects secrets placed across any 16 KiB window seam or arbitrary offset, with zero false positives", async () => {
    const pii = createMarkerPiiProxy()
    const deadlineMs = () => Date.now() + 5_000

    await fc.assert(
      fc.property(
        fc.oneof(
          // Explicitly hammer the 16 KiB seam (16384), step seam (14336), and second seam (30720)
          fc.integer({ min: 14_300, max: 14_400 }),
          fc.integer({ min: 16_350, max: 16_420 }),
          fc.integer({ min: 30_680, max: 30_760 }),
          fc.integer({ min: 0, max: 35_000 }),
        ),
        fc.integer({ min: 16_500, max: 38_000 }),
        fc.constantFrom(" ", "\n", "a", "中"),
        async (rawOffset, totalLen, padChar) => {
          const offset = Math.min(rawOffset, totalLen - SECRET_MARKER.length)
          const prefix = padChar.repeat(offset)
          const suffix = padChar.repeat(Math.max(0, totalLen - offset - SECRET_MARKER.length))
          const dirty = prefix + SECRET_MARKER + suffix

          await expect(scanTextForPii(pii, "bot_1", dirty, deadlineMs())).rejects.toMatchObject({
            code: "PII_BLOCKED",
          })

          // Clean text of identical length without marker must pass cleanly
          const clean = padChar.repeat(totalLen)
          await expect(scanTextForPii(pii, "bot_1", clean, deadlineMs())).resolves.toBeUndefined()
        },
      ),
      { seed: SEED, numRuns: 60 },
    )
  })

  it("archive-scan detects RFC-1952 GZIP headers and fails closed on corrupt/malformed or unsupported archive streams", async () => {
    const pii = createMarkerPiiProxy()
    const noopCallbacks = {
      assertBudget: () => {},
      scanText: async () => {},
      scanBytes: async () => {},
    }

    // 1. Valid GZIP wrapping a secret MUST always fail with PII_BLOCKED
    await fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 300 }),
        fc.string({ minLength: 0, maxLength: 300 }),
        async (before, after) => {
          const gz = gzipSync(Buffer.from(`${before}${SECRET_MARKER}${after}`, "utf8"))
          expect(detectArchiveKind(gz)).toBe("gzip")
          await expect(
            scanBytesForPii(pii, "bot_1", gz, Date.now() + 5_000, "payload.bin", "application/octet-stream"),
          ).rejects.toMatchObject({ code: "PII_BLOCKED" })
        },
      ),
      { seed: SEED, numRuns: 30 },
    )

    // 2. Any RFC-1952 GZIP header with corrupted/truncated tail MUST fail closed (never silently succeed)
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 0x1f }), // valid FLG byte with reserved bits 5..7 == 0
        fc.uint8Array({ minLength: 6, maxLength: 128 }),
        async (validFlags, tail) => {
          const malformed = new Uint8Array(4 + tail.length)
          malformed[0] = 0x1f
          malformed[1] = 0x8b
          malformed[2] = 0x08
          malformed[3] = validFlags
          malformed.set(tail, 4)

          expect(detectArchiveKind(malformed)).toBe("gzip")
          let err: unknown
          try {
            await scanArchiveBytes(
              malformed,
              "gzip",
              "bad.gz",
              0,
              { totalBytes: 0, totalEntries: 0 },
              noopCallbacks,
            )
          } catch (caught) {
            err = caught
          }
          expect(err).toBeInstanceOf(PiiError)
          expect((err as PiiError).code).toBe("PII_ARCHIVE_UNSCANNABLE")
        },
      ),
      { seed: SEED, numRuns: 60 },
    )

    // 3. Malformed ZIP/PDF/unsupported formats declared by magic or extension MUST fail closed
    await fc.assert(
      fc.property(
        fc.constantFrom(
          { ext: "bad.zip", kind: "zip" as const },
          { ext: "bad.gz", kind: "gzip" as const },
          { ext: "bad.bz2", kind: "bzip2" as const },
          { ext: "bad.xz", kind: "xz" as const },
          { ext: "bad.zst", kind: "zstd" as const },
          { ext: "bad.7z", kind: "7z" as const },
          { ext: "bad.rar", kind: "rar" as const },
          { ext: "bad.lz4", kind: "lz4" as const },
        ),
        fc.uint8Array({ minLength: 0, maxLength: 64 }),
        async ({ ext, kind }, payload) => {
          // Ensure payload isn't accidentally a valid empty gzip
          const mutated = payload.length >= 2 && payload[0] === 0x1f && payload[1] === 0x8b
            ? new Uint8Array([0x00, ...payload])
            : payload
          const detected = detectArchiveKind(mutated, ext)
          expect(detected).not.toBeNull()
          await expect(
            scanArchiveBytes(
              mutated,
              kind,
              ext,
              0,
              { totalBytes: 0, totalEntries: 0 },
              noopCallbacks,
            ),
          ).rejects.toMatchObject({ code: "PII_ARCHIVE_UNSCANNABLE" })
        },
      ),
      { seed: SEED, numRuns: 40 },
    )
  })

  it("sanitizeAnalyticsSlug always produces a valid slug (or fallback), is idempotent, and stays linear on adversarial inputs", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ minLength: 0, maxLength: 200 }),
          fc.string({ unit: "binary-ascii", minLength: 0, maxLength: 200 }),
          fc.array(fc.constantFrom("/", "_", ".", "-", "a", "0", "中", "🔥", "\u0000"), {
            minLength: 0,
            maxLength: 200,
          }).map((parts) => parts.join("")),
        ),
        fc.constantFrom("", "unknown"),
        (raw, fallback) => {
          const out = sanitizeAnalyticsSlug(raw, fallback)
          if (out !== fallback) {
            expect(out.length).toBeLessThanOrEqual(48)
            expect(isValidAnalyticsSlug(out)).toBe(true)
          }
          // Idempotence when fallback is empty
          const clean = sanitizeAnalyticsSlug(raw, "")
          expect(sanitizeAnalyticsSlug(clean, "")).toBe(clean)
        },
      ),
      { seed: SEED, numRuns: 200 },
    )

    // Linear-time anti-ReDoS guarantee on 50,000 repeated slashes / delimiters
    const adversarial = `${"/".repeat(25_000)}foo${"_".repeat(25_000)}`
    const t0 = performance.now()
    const slug = sanitizeAnalyticsSlug(adversarial, "fallback")
    const elapsedMs = performance.now() - t0
    expect(slug).toBe("foo")
    expect(elapsedMs).toBeLessThan(250)
  })
})

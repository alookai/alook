import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_RELEASE_RETRY_DELAYS_MS,
  parseCliArgs,
  parseDelaySecondsList,
  runCommandWithRetry,
  uploadImmutableReleaseAssets,
} from "./release-retry.mjs"

describe("release-retry", () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("exports the unified 3-4 minute default retry backoff schedule", () => {
    expect(DEFAULT_RELEASE_RETRY_DELAYS_MS).toEqual([3_000, 8_000, 15_000, 30_000, 45_000, 60_000])
    expect(parseDelaySecondsList("1, 2.5, 5")).toEqual([1000, 2500, 5000])
    expect(() => parseDelaySecondsList("-1")).toThrow()
    expect(() => parseDelaySecondsList("")).toThrow()
  })

  it("retries transient command failures with bounded backoff and writes --out only on success", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-retry-"))
    tempDirs.push(dir)
    const outFile = join(dir, "nested", "output.json")
    const sleepFn = vi.fn(async () => {})
    const logFn = vi.fn()
    const execFn = vi
      .fn()
      .mockReturnValueOnce({ status: 1, stdout: "partial-corrupt" })
      .mockReturnValueOnce({ status: 0, stdout: '{"ok":true}\n' })

    const result = await runCommandWithRetry({
      cmd: ["gh", "api", "repos/alookai/alook/releases/tags/v0.1.118"],
      outFile,
      retryDelaysMs: [10, 20],
      execFn,
      sleepFn,
      logFn,
    })

    expect(result).toEqual({ ok: true, skipped: false, attempts: 2, status: 0 })
    expect(sleepFn).toHaveBeenCalledTimes(1)
    expect(sleepFn).toHaveBeenCalledWith(10)
    expect(readFileSync(outFile, "utf8")).toBe('{"ok":true}\n')
  })

  it("short-circuits idempotently when --check passes before initial attempt or after an ambiguous failure", async () => {
    const sleepFn = vi.fn(async () => {})
    const logFn = vi.fn()

    const alreadyDoneExec = vi.fn().mockReturnValueOnce({ status: 0 })
    const initialSkip = await runCommandWithRetry({
      cmd: ["npm", "publish", "--access", "public"],
      checkCmd: ["npm", "view", "@alook/app@0.1.118", "version"],
      retryDelaysMs: [10, 20],
      execFn: alreadyDoneExec,
      sleepFn,
      logFn,
    })
    expect(initialSkip).toEqual({ ok: true, skipped: true, attempts: 0, status: 0 })
    expect(alreadyDoneExec).toHaveBeenCalledTimes(1)
    expect(sleepFn).not.toHaveBeenCalled()

    const ambiguousPublishExec = vi
      .fn()
      .mockReturnValueOnce({ status: 1 }) // check 1: not published yet
      .mockReturnValueOnce({ status: 1 }) // publish 1: response dropped after server-side publish
      .mockReturnValueOnce({ status: 0 }) // check 2: now visible on registry
    const recovered = await runCommandWithRetry({
      cmd: ["npm", "publish", "--access", "public"],
      checkCmd: ["npm", "view", "@alook/app@0.1.118", "version"],
      retryDelaysMs: [10, 20],
      execFn: ambiguousPublishExec,
      sleepFn,
      logFn,
    })
    expect(recovered).toEqual({ ok: true, skipped: true, attempts: 1, status: 0 })
    expect(ambiguousPublishExec).toHaveBeenCalledTimes(3)
    expect(sleepFn).toHaveBeenCalledWith(10)
  })

  it("returns non-zero after exhausting all retry attempts and fails fast on missing binaries", async () => {
    const sleepFn = vi.fn(async () => {})
    const logFn = vi.fn()
    const failingExec = vi.fn().mockReturnValue({ status: 22 })

    const exhausted = await runCommandWithRetry({
      cmd: ["gh", "release", "edit", "v0.1.118"],
      retryDelaysMs: [5, 10],
      execFn: failingExec,
      sleepFn,
      logFn,
    })
    expect(exhausted).toEqual({ ok: false, skipped: false, attempts: 3, status: 22 })
    expect(sleepFn).toHaveBeenCalledTimes(2)

    const enoentExec = vi.fn().mockReturnValue({ status: null, error: { code: "ENOENT" } })
    await expect(
      runCommandWithRetry({
        cmd: ["missing-bin"],
        retryDelaysMs: [5, 10],
        execFn: enoentExec,
        sleepFn,
        logFn,
      }),
    ).rejects.toThrow("Command not found: missing-bin")
  })

  it("uploads immutable desktop assets without --clobber: skips verified uploaded assets, deletes incomplete orphans, and fails closed on digest mismatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "immutable-upload-"))
    tempDirs.push(dir)
    const assetA = join(dir, "Alook_0.1.118_aarch64.dmg")
    const assetB = join(dir, "latest.json")
    writeFileSync(assetA, "dmg-bytes")
    writeFileSync(assetB, "latest-bytes")

    const sleepFn = vi.fn(async () => {})
    const logFn = vi.fn()
    const hashFileFn = vi.fn((p: string) => (p.endsWith(".dmg") ? "aaaa" : "bbbb"))

    // Asset A: attempt 1 drops after server accepted uploaded asset -> retry sees matching digest & skips.
    // Asset B: attempt 1 leaves starter orphan id=42 -> retry deletes orphan 42 & succeeds without --clobber.
    const execFn = vi
      .fn()
      .mockReturnValueOnce({ status: 1 }) // upload A attempt 1 fails
      .mockReturnValueOnce({
        status: 0,
        stdout: JSON.stringify({
          assets: [{ id: 11, name: "Alook_0.1.118_aarch64.dmg", state: "uploaded", digest: "sha256:aaaa" }],
        }),
      }) // inspect release before A retry
      .mockReturnValueOnce({ status: 1 }) // upload B attempt 1 fails leaving starter orphan
      .mockReturnValueOnce({
        status: 0,
        stdout: JSON.stringify({
          assets: [
            { id: 11, name: "Alook_0.1.118_aarch64.dmg", state: "uploaded", digest: "sha256:aaaa" },
            { id: 42, name: "latest.json", state: "starter", digest: null },
          ],
        }),
      }) // inspect release before B retry
      .mockReturnValueOnce({ status: 0, stdout: "" }) // delete orphan asset 42
      .mockReturnValueOnce({ status: 0 }) // upload B attempt 2 succeeds

    const result = await uploadImmutableReleaseAssets({
      tag: "v0.1.118",
      repo: "alookai/alook",
      files: [assetA, assetB],
      retryDelaysMs: [10, 20],
      execFn,
      sleepFn,
      logFn,
      hashFileFn,
    })

    expect(result).toEqual({ ok: true, uploadedCount: 2 })
    expect(execFn.mock.calls.every(([argv]) => !(argv as string[]).includes("--clobber"))).toBe(true)
    expect(execFn).toHaveBeenCalledWith(
      ["gh", "api", "-X", "DELETE", "repos/alookai/alook/releases/assets/42"],
      expect.any(Object),
    )

    // Digest mismatch on an already-uploaded asset must fail closed immediately without retrying or clobbering.
    const mismatchExec = vi
      .fn()
      .mockReturnValueOnce({ status: 1 })
      .mockReturnValueOnce({
        status: 0,
        stdout: JSON.stringify({
          assets: [{ id: 99, name: "latest.json", state: "uploaded", digest: "sha256:wrong" }],
        }),
      })
    await expect(
      uploadImmutableReleaseAssets({
        tag: "v0.1.118",
        repo: "alookai/alook",
        files: [assetB],
        retryDelaysMs: [10, 20],
        execFn: mismatchExec,
        sleepFn,
        logFn,
        hashFileFn,
      }),
    ).rejects.toThrow("Immutable release asset digest mismatch")
  })

  it("parses command retry and immutable upload CLI flags cleanly", () => {
    expect(
      parseCliArgs([
        "--delays",
        "1,2",
        "--check",
        "npm",
        "view",
        "@alook/app@0.1.118",
        "version",
        "--",
        "npm",
        "publish",
        "--access",
        "public",
      ]),
    ).toEqual({
      mode: "command",
      retryDelaysMs: [1000, 2000],
      outFile: null,
      checkCmd: ["npm", "view", "@alook/app@0.1.118", "version"],
      cmd: ["npm", "publish", "--access", "public"],
    })

    expect(
      parseCliArgs([
        "--immutable-release-upload",
        "--tag",
        "v0.1.118",
        "--repo",
        "alookai/alook",
        "--",
        "a.dmg",
        "b.sig",
      ]),
    ).toEqual({
      mode: "immutable-release-upload",
      tag: "v0.1.118",
      repo: "alookai/alook",
      retryDelaysMs: [...DEFAULT_RELEASE_RETRY_DELAYS_MS],
      files: ["a.dmg", "b.sig"],
    })
  })
})

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildSpotlightUpsertSql,
  buildSpotlightWranglerCommands,
  hashSpotlightAsset,
  MAX_FEATURE_SPOTLIGHT_ASSET_BYTES,
  parseSpotlightPublishArgs,
  runSpotlightPublishCli,
  validateSpotlightPublishBundle,
} from "../spotlights/publish"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
])

const VALID_SPEC = {
  id: "rel-2612",
  releaseVersion: "26.12",
  status: "active" as const,
  priority: 150,
  publishedAt: "2026-12-30T00:00:00.000Z",
  expiresAt: "2027-01-15T00:00:00.000Z",
  now: "2026-12-30T00:00:00.000Z",
  payload: {
    schemaVersion: 1 as const,
    platforms: ["web", "desktop"] as const,
    minAccountAgeHours: 24,
    allowIfSentMessage: true,
    slides: [
      {
        headline: { en: "Server Themes", "zh-CN": "服务器主题" }, // cjk-fixture
        summary: { en: "Switch workspaces into curated palettes." },
        visual: { kind: "scene" as const, sceneId: "partner-themes" as const },
        cta: { type: "none" as const },
      },
    ],
  },
}

describe("feature spotlight local publish CLI", () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("defaults to dry-run without --apply, runs R2 before D1 on --apply, and sets CI/BROWSER env", () => {
    const dir = mkdtempSync(join(tmpdir(), "spotlight-cli-test-"))
    tempDirs.push(dir)
    const assetPath = join(dir, "hero.webp")
    writeFileSync(assetPath, WEBP_BYTES)
    const hashed = hashSpotlightAsset("rel-2612", "webp", WEBP_BYTES)

    const specWithMedia = {
      ...VALID_SPEC,
      payload: {
        ...VALID_SPEC.payload,
        slides: [{
          headline: { en: "Media Slide" },
          summary: { en: "R2 verified WebP." },
          visual: {
            kind: "media" as const,
            format: "webp" as const,
            assetKeyLight: hashed.assetKey,
            alt: { en: "Preview image" },
          },
          cta: { type: "none" as const },
        }],
      },
    }
    const specPath = join(dir, "spec.json")
    writeFileSync(specPath, JSON.stringify(specWithMedia))

    // Dry-run by default: runner is NOT invoked
    const runner = vi.fn()
    const dryRes = runSpotlightPublishCli(
      ["--spec", specPath, "--asset", assetPath, "--remote"],
      { runCommand: runner },
    )
    expect(dryRes.dryRun).toBe(true)
    expect(runner).not.toHaveBeenCalled()
    expect(dryRes.commands).toHaveLength(2)
    expect(dryRes.commands[0]!.args).toContain("r2")
    expect(dryRes.commands[0]!.args).toContain("--remote")
    expect(dryRes.commands[0]!.env).toEqual({ CI: "true", BROWSER: "false" })
    expect(dryRes.commands[1]!.args).toContain("d1")

    // With --apply: R2 upload executes BEFORE D1 execute
    const applyRes = runSpotlightPublishCli(
      ["--spec", specPath, "--asset", assetPath, "--apply"],
      { runCommand: runner },
    )
    expect(applyRes.dryRun).toBe(false)
    expect(runner).toHaveBeenCalledTimes(2)
    expect(runner.mock.calls[0]![0]).toContain("r2")
    expect(runner.mock.calls[0]![0]).toContain("--local")
    expect(runner.mock.calls[1]![0]).toContain("d1")

    // Missing matching --asset for media slide fails fast
    expect(() => runSpotlightPublishCli(["--spec", specPath])).toThrow(/Missing --asset/)
  })

  it("enforces 256 KiB raster asset cap, magic bytes, spec validation, SQL escaping, and CLI args", () => {
    expect(MAX_FEATURE_SPOTLIGHT_ASSET_BYTES).toBe(256 * 1024)
    const okPng = hashSpotlightAsset("rel-2612", "png", PNG_BYTES)
    expect(okPng.r2Key).toMatch(/^spotlights\/rel-2612\/[a-f0-9]{16}\.png$/)
    expect(okPng.contentType).toBe("image/png")

    expect(() => hashSpotlightAsset("1234", "png", PNG_BYTES)).toThrow(/Invalid spotlight id/)
    expect(() => hashSpotlightAsset("rel-2612", "png", new Uint8Array())).toThrow(/empty/)
    expect(() =>
      hashSpotlightAsset("rel-2612", "png", new Uint8Array(MAX_FEATURE_SPOTLIGHT_ASSET_BYTES + 1)),
    ).toThrow(/256 KiB/)
    expect(() =>
      hashSpotlightAsset("rel-2612", "png", new TextEncoder().encode("<svg></svg>")),
    ).toThrow(/magic bytes/)

    const bundle = validateSpotlightPublishBundle(VALID_SPEC)
    const sql = buildSpotlightUpsertSql(bundle)
    expect(sql).toContain("INSERT INTO feature_spotlights")
    expect(sql).toContain("version = feature_spotlights.version + 1")

    expect(() => validateSpotlightPublishBundle(null)).toThrow(/JSON object/)
    expect(() => validateSpotlightPublishBundle({ ...VALID_SPEC, extra: 1 })).toThrow(/Unexpected key/)
    expect(() => validateSpotlightPublishBundle({ ...VALID_SPEC, id: "123" })).toThrow(/Invalid feature spotlight id/)
    expect(() => validateSpotlightPublishBundle({ ...VALID_SPEC, releaseVersion: "bad!" })).toThrow(/releaseVersion/)
    expect(() => validateSpotlightPublishBundle({ ...VALID_SPEC, status: "published" })).toThrow(/status/)
    expect(() => validateSpotlightPublishBundle({ ...VALID_SPEC, priority: -1 })).toThrow(/priority/)
    expect(() =>
      validateSpotlightPublishBundle({ ...VALID_SPEC, expiresAt: VALID_SPEC.publishedAt }),
    ).toThrow(/strictly after/)

    expect(parseSpotlightPublishArgs(["--spec", "a.json", "--dry-run", "--d1", "db", "--r2", "bkt"])).toEqual({
      specPath: "a.json",
      assetPaths: [],
      dryRun: true,
      remote: false,
      d1Database: "db",
      r2Bucket: "bkt",
    })
    expect(() => parseSpotlightPublishArgs([])).toThrow(/--spec/)
    expect(() => parseSpotlightPublishArgs(["--spec", "a.json", "--bogus"])).toThrow(/Unknown CLI/)
    expect(() => parseSpotlightPublishArgs(["--spec", "a.json", "--asset"])).toThrow(/--asset/)

    const cmds = buildSpotlightWranglerCommands({
      d1Database: "alook-app",
      r2Bucket: "alook-community-media",
      sqlFilePath: "/tmp/test.sql",
      assets: [],
      remote: false,
    })
    expect(cmds).toHaveLength(1)
    expect(cmds[0]!.args).toContain("alook-app")
  })
})

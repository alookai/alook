import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildSpotlightUpsertSql,
  buildSpotlightWranglerCommands,
  hashSpotlightAsset,
  MAX_FEATURE_SPOTLIGHT_ASSET_BYTES,
  MAX_SPOTLIGHT_PACK_SCENE_BYTES,
  MAX_SPOTLIGHT_SCENE_BYTES,
  parseSpotlightPublishArgs,
  runSpotlightPublishCli,
  validateSpotlightPublishBundle,
} from "../spotlights/publish"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
])
const SCENE_BYTES = new TextEncoder().encode('<style>.stage{opacity:1}</style><div class="stage"></div>')
const SCENE_HASHED = hashSpotlightAsset("rel-2612", "html", SCENE_BYTES)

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
        headline: { en: "Server Themes", "zh-CN": "服务器主题", "zh-TW": "伺服器主題" }, // cjk-fixture
        summary: { en: "Switch workspaces into curated palettes." },
        visual: {
          kind: "scene_bundle" as const,
          assetKey: SCENE_HASHED.assetKey,
          alt: { en: "Theme preview" },
        },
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
    expect(() =>
      validateSpotlightPublishBundle({
        ...VALID_SPEC,
        status: "active",
        publishedAt: "2027-01-01T00:00:00.000Z",
        now: "2026-12-31T22:00:00.000Z",
      }),
    ).toThrow(/--allow-future-published-at/)
    expect(
      validateSpotlightPublishBundle(
        {
          ...VALID_SPEC,
          status: "active",
          publishedAt: "2027-01-01T00:00:00.000Z",
          now: "2026-12-31T22:00:00.000Z",
        },
        { allowFuturePublishedAt: true },
      ).publishedAt,
    ).toBe("2027-01-01T00:00:00.000Z")
    expect(
      validateSpotlightPublishBundle({
        ...VALID_SPEC,
        status: "draft",
        publishedAt: "2027-01-01T00:00:00.000Z",
        now: "2026-12-31T22:00:00.000Z",
      }).status,
    ).toBe("draft")

    expect(parseSpotlightPublishArgs(["--spec", "a.json", "--dry-run", "--d1", "db", "--r2", "bkt"])).toEqual({
      specPath: "a.json",
      assetPaths: [],
      dryRun: true,
      remote: false,
      d1Database: "db",
      r2Bucket: "bkt",
    })
    expect(
      parseSpotlightPublishArgs(["--spec", "a.json", "--allow-future-published-at"]).allowFuturePublishedAt,
    ).toBe(true)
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

    // Staging --env auto-selects staging D1/R2 and forwards --env staging to wrangler d1 execute
    expect(parseSpotlightPublishArgs(["--spec", "a.json", "--env", "staging", "--remote"])).toEqual({
      specPath: "a.json",
      assetPaths: [],
      dryRun: true,
      remote: true,
      envName: "staging",
      d1Database: "alook-app-staging",
      r2Bucket: "alook-community-media-staging",
    })
    expect(() => parseSpotlightPublishArgs(["--spec", "a.json", "--env", "BAD ENV"])).toThrow(/Invalid value for --env/)

    const stagingCmds = buildSpotlightWranglerCommands({
      d1Database: "alook-app-staging",
      r2Bucket: "alook-community-media-staging",
      sqlFilePath: "/tmp/staging.sql",
      assets: [],
      remote: true,
      envName: "staging",
    })
    expect(stagingCmds[0]!.args).toContain("--env")
    expect(stagingCmds[0]!.args).toContain("staging")
    expect(stagingCmds[0]!.env).toEqual({ CI: "true", BROWSER: "false" })

    // Scene HTML validation & 256 KiB pack scene cap
    expect(MAX_SPOTLIGHT_SCENE_BYTES).toBe(64 * 1024)
    expect(MAX_SPOTLIGHT_PACK_SCENE_BYTES).toBe(256 * 1024)
    expect(SCENE_HASHED.contentType).toBe("text/plain; charset=utf-8")
    expect(() =>
      hashSpotlightAsset("rel-2612", "html", new TextEncoder().encode("<script>alert(1)</script>")),
    ).toThrow(/Invalid spotlight scene bundle/)
    const oversizedHtml = new TextEncoder().encode(`<div>${"a".repeat(MAX_SPOTLIGHT_SCENE_BYTES)}</div>`)
    expect(() => hashSpotlightAsset("rel-2612", "html", oversizedHtml)).toThrow(/Invalid spotlight scene bundle/)

    const capDir = mkdtempSync(join(tmpdir(), "spotlight-pack-cap-"))
    tempDirs.push(capDir)
    const bigScene = `<div>${"x".repeat(60_000)}</div>`
    const p1 = join(capDir, "s1.html")
    const p2 = join(capDir, "s2.html")
    const p3 = join(capDir, "s3.html")
    const p4 = join(capDir, "s4.html")
    const p5 = join(capDir, "s5.html")
    for (const [idx, file] of [p1, p2, p3, p4, p5].entries()) {
      writeFileSync(file, `<div>${String(idx).repeat(60_000)}</div>`, "utf8")
    }
    const h1 = hashSpotlightAsset("rel-2612", "html", new TextEncoder().encode(bigScene))
    const specCapPath = join(capDir, "spec.json")
    writeFileSync(specCapPath, JSON.stringify({
      ...VALID_SPEC,
      payload: {
        ...VALID_SPEC.payload,
        slides: [{
          ...VALID_SPEC.payload.slides[0]!,
          visual: { kind: "scene_bundle", assetKey: h1.assetKey, alt: { en: "Big" } },
        }],
      },
    }))
    expect(() =>
      runSpotlightPublishCli([
        "--spec", specCapPath,
        "--asset", p1, "--asset", p2, "--asset", p3, "--asset", p4, "--asset", p5,
      ]),
    ).toThrow(/256 KiB/)
  })

  it("validates the committed 4-slide 5-locale launch pack end-to-end for Staging dry-run", () => {
    const packRoot = resolve(import.meta.dirname, "../spotlights/locales/alook-2027-01-highlights")
    const specPath = join(packRoot, "spec.json")
    const sceneFiles = [
      join(packRoot, "scenes/multilingual.html"),
      join(packRoot, "scenes/multi-device.html"),
      join(packRoot, "scenes/alook-page.html"),
      join(packRoot, "scenes/partner-themes.html"),
    ]
    const runner = vi.fn()
    const res = runSpotlightPublishCli(
      [
        "--spec", specPath,
        "--asset", sceneFiles[0]!,
        "--asset", sceneFiles[1]!,
        "--asset", sceneFiles[2]!,
        "--asset", sceneFiles[3]!,
        "--env", "staging",
        "--remote",
      ],
      { runCommand: runner },
    )
    expect(res.dryRun).toBe(true)
    expect(runner).not.toHaveBeenCalled()
    expect(res.bundle.id).toBe("alook-2027-01-highlights")
    expect(res.bundle.publishedAt).toBe("2026-12-31T00:00:00.000Z")
    expect(res.bundle.payload.slides).toHaveLength(4)

    // CLI fails closed on future active publishedAt in both dry-run and apply unless flag is set
    const futureDir = mkdtempSync(join(tmpdir(), "spotlight-future-"))
    tempDirs.push(futureDir)
    const futureScenePath = join(futureDir, "scene.html")
    writeFileSync(futureScenePath, SCENE_BYTES)
    const futureSpecPath = join(futureDir, "spec.json")
    writeFileSync(futureSpecPath, JSON.stringify({
      ...VALID_SPEC,
      publishedAt: "2099-01-01T00:00:00.000Z",
      expiresAt: "2099-03-01T00:00:00.000Z",
      now: undefined,
    }))
    expect(() =>
      runSpotlightPublishCli(["--spec", futureSpecPath, "--asset", futureScenePath]),
    ).toThrow(/--allow-future-published-at/)
    expect(() =>
      runSpotlightPublishCli(
        ["--spec", futureSpecPath, "--asset", futureScenePath, "--apply"],
        { runCommand: runner },
      ),
    ).toThrow(/--allow-future-published-at/)
    const scheduledRes = runSpotlightPublishCli(
      ["--spec", futureSpecPath, "--asset", futureScenePath, "--allow-future-published-at"],
      { runCommand: runner },
    )
    expect(scheduledRes.bundle.publishedAt).toBe("2099-01-01T00:00:00.000Z")
    expect(Buffer.byteLength(res.bundle.payloadJson, "utf8")).toBeLessThan(16_384)
    expect(res.assets).toHaveLength(4)
    expect(res.commands).toHaveLength(5)
    expect(res.commands[0]!.args).toContain("text/plain; charset=utf-8")
    expect(res.commands[4]!.args).toEqual(expect.arrayContaining(["--env", "staging", "alook-app-staging"]))

    // Verify all 5 locales present on every slide and zero English glossary leaks in zh-CN / zh-TW
    const rawSpec = JSON.parse(readFileSync(specPath, "utf8")) as {
      payload: { slides: Array<{ headline: Record<string, string>; summary: Record<string, string> }> }
    }
    const forbiddenZhTerm = /(?<![A-Za-z_])(?:machines?|servers?|(?:sub-?)?threads?|dms?)(?![A-Za-z_])/i
    for (const slide of rawSpec.payload.slides) {
      for (const locale of ["en", "zh-CN", "zh-TW", "ja", "ko"]) {
        expect(slide.headline[locale]?.length).toBeGreaterThan(0)
        expect(slide.summary[locale]?.length).toBeGreaterThan(0)
      }
      for (const zhLocale of ["zh-CN", "zh-TW"]) {
        expect(forbiddenZhTerm.test(slide.headline[zhLocale]!)).toBe(false)
        expect(forbiddenZhTerm.test(slide.summary[zhLocale]!)).toBe(false)
      }
    }
  })
})

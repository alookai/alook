import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  canonicalizeIcns,
  compileMacosIcon,
  parseActoolMajorVersion,
  parseIcnsChunks,
  validateAssetUtilEntries,
  verifyAssetsCar,
  verifyIcnsStructuralParity,
} from "./compile-macos-icon.mjs"

const SCRIPT_PATH = fileURLToPath(new URL("./compile-macos-icon.mjs", import.meta.url))
const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))

function makeFakePng(width: number, height: number, extraPayload = "ok"): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdrLen = Buffer.alloc(4)
  ihdrLen.writeUInt32BE(13, 0)
  const ihdrType = Buffer.from("IHDR", "ascii")
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(width, 0)
  ihdrData.writeUInt32BE(height, 4)
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, Buffer.from(extraPayload, "utf8")])
}

function makeIcns(entries: Array<{ type: string; payload: Buffer }>): Buffer {
  const chunks = entries.map(({ type, payload }) => {
    const out = Buffer.alloc(8 + payload.length)
    out.write(type, 0, "ascii")
    out.writeUInt32BE(out.length, 4)
    payload.copy(out, 8)
    return out
  })
  const header = Buffer.alloc(8)
  header.write("icns", 0, "ascii")
  const combined = Buffer.concat([header, ...chunks])
  combined.writeUInt32BE(combined.length, 4)
  return combined
}

describe("compile-macos-icon", () => {
  it("parses actool major version from xml1 plist and human-readable-text outputs", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>com.apple.actool.version</key><dict>
<key>bundle-version</key><string>25098</string>
<key>short-bundle-version</key><string>27.1</string>
</dict></dict></plist>`
    expect(parseActoolMajorVersion(xml)).toBe(27)
    expect(parseActoolMajorVersion("short-bundle-version: 26.6")).toBe(26)
    expect(parseActoolMajorVersion("short-bundle-version: 16.4")).toBe(16)
    expect(parseActoolMajorVersion("no version here")).toBeNull()
  })

  it("canonicalizes ICNS chunk order and verifies structural parity across differing PNG byte encodings", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-icns-parity-"))
    try {
      const checkedIn = canonicalizeIcns(
        makeIcns([
          { type: "ic07", payload: makeFakePng(128, 128, "xcode-27-bytes") },
          { type: "ic04", payload: makeFakePng(16, 16, "xcode-27-small") },
        ]),
      )
      const compiledDifferentBytes = makeIcns([
        { type: "ic07", payload: makeFakePng(128, 128, "xcode-26-different-zlib") },
        { type: "ic04", payload: makeFakePng(16, 16, "xcode-26-small-diff") },
      ])
      const checkedInPath = join(dir, "checked-in.icns")
      const compiledPath = join(dir, "compiled.icns")
      writeFileSync(checkedInPath, checkedIn)
      writeFileSync(compiledPath, compiledDifferentBytes)

      expect(parseIcnsChunks(checkedIn).map((c) => c.type)).toEqual(["ic04", "ic07"])
      expect(verifyIcnsStructuralParity(checkedInPath, compiledPath)).toEqual({
        chunkTypes: ["ic04", "ic07"],
      })

      // Non-canonical checked-in ICNS fails closed.
      const unsortedPath = join(dir, "unsorted.icns")
      writeFileSync(unsortedPath, compiledDifferentBytes)
      expect(() => verifyIcnsStructuralParity(unsortedPath, compiledPath)).toThrow(/canonical/i)

      // Mismatched chunk type list fails closed.
      const missingChunkPath = join(dir, "missing-chunk.icns")
      writeFileSync(missingChunkPath, canonicalizeIcns(makeIcns([{ type: "ic04", payload: makeFakePng(16, 16) }])))
      expect(() => verifyIcnsStructuralParity(checkedInPath, missingChunkPath)).toThrow(/chunk type mismatch/i)

      // Mismatched PNG dimensions fail closed.
      const wrongDimPath = join(dir, "wrong-dim.icns")
      writeFileSync(
        wrongDimPath,
        canonicalizeIcns(
          makeIcns([
            { type: "ic04", payload: makeFakePng(16, 16) },
            { type: "ic07", payload: makeFakePng(64, 64) },
          ]),
        ),
      )
      expect(() => verifyIcnsStructuralParity(checkedInPath, wrongDimPath)).toThrow(/dimensions differ/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("validates parsed assetutil --info JSON entries for IconGroup and Icon Image", () => {
    expect(
      validateAssetUtilEntries(
        [
          { AssetType: "IconGroup", Name: "Alook/default" },
          { AssetType: "Icon Image", Name: "Alook" },
        ],
        "Alook",
      ),
    ).toEqual({ hasIconGroup: true, hasIconImage: true, count: 2 })

    expect(() =>
      validateAssetUtilEntries([{ AssetType: "Icon Image", Name: "Alook" }], "Alook"),
    ).toThrow(/IconGroup/i)

    expect(() =>
      validateAssetUtilEntries([{ AssetType: "IconGroup", Name: "Alook" }], "Alook"),
    ).toThrow(/Icon Image/i)

    expect(() =>
      validateAssetUtilEntries(
        [
          { AssetType: "IconGroup", Name: "OtherApp" },
          { AssetType: "Icon Image", Name: "OtherApp" },
        ],
        "Alook",
      ),
    ).toThrow(/IconGroup/i)
  })

  it.runIf(process.platform === "darwin")(
    "compiles Alook.icon and AlookComputerUse.icon with actool >= 26 and verifies Assets.car & ICNS parity",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "alook-actool-live-"))
      try {
        const alookOut = join(dir, "alook")
        const alookResult = compileMacosIcon({
          input: resolve(REPO_ROOT, "src/desktop/src-tauri/icons/Alook.icon"),
          appIcon: "Alook",
          outDir: alookOut,
          icnsName: "icon.icns",
        })
        expect(verifyAssetsCar(alookResult.assetsCarPath, "Alook").hasIconGroup).toBe(true)
        expect(
          verifyIcnsStructuralParity(
            resolve(REPO_ROOT, "src/desktop/src-tauri/icons/icon.icns"),
            alookResult.icnsPath,
          ).chunkTypes.length,
        ).toBeGreaterThan(0)

        const helperOut = join(dir, "helper")
        const helperResult = compileMacosIcon({
          input: resolve(REPO_ROOT, "src/desktop/src-tauri/icons/AlookComputerUse.icon"),
          appIcon: "AlookComputerUse",
          outDir: helperOut,
          icnsName: "icon.icns",
        })
        expect(verifyAssetsCar(helperResult.assetsCarPath, "AlookComputerUse").hasIconImage).toBe(true)

        // Verify CLI --verify-assets-car mode succeeds on compiled Assets.car and fails on wrong appIcon.
        const verifyStdout = execFileSync(
          process.execPath,
          [SCRIPT_PATH, "--verify-assets-car", helperResult.assetsCarPath, "--app-icon", "AlookComputerUse"],
          { encoding: "utf8" },
        )
        expect(verifyStdout).toContain("AlookComputerUse")
        expect(() =>
          execFileSync(
            process.execPath,
            [SCRIPT_PATH, "--verify-assets-car", helperResult.assetsCarPath, "--app-icon", "WrongName"],
            { stdio: "pipe" },
          ),
        ).toThrow()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

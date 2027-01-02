import { expect, it } from "vitest"
import { currentDownloadTargets, downloadArchitecture, downloadPlatformFromOS } from "./download-platforms"

it.each([
  ["Mac OS", "macos"], ["macOS", "macos"], ["Windows", "windows"], ["Android", "android"],
  ["iOS", "ios"], ["Linux", "linux"], ["Ubuntu", "linux"], ["Chrome OS", "unknown"], [undefined, "unknown"],
])("normalizes the existing parser's OS %s", (name, platform) => {
  expect(downloadPlatformFromOS(name)).toBe(platform)
})

it.each([
  ["arm", "64", "arm64"], ["arm64", undefined, "arm64"], ["x86", "64", "x64"], ["amd64", undefined, "x64"],
  ["x86", "32", "unsupported"], ["arm", "32", "unsupported"], ["mips", undefined, "unsupported"], [undefined, undefined, "unknown"],
])("respects available architecture and bitness: %s / %s", (arch, bits, expected) => {
  expect(downloadArchitecture(arch, bits)).toBe(expected)
})

it("offers both real Mac packages when the browser does not reveal its chip", () => {
  expect(currentDownloadTargets({ platform: "macos", architecture: "unknown" })).toEqual(["mac-arm", "mac-intel"])
  expect(currentDownloadTargets({ platform: "macos", architecture: "arm64" })).toEqual(["mac-arm"])
  expect(currentDownloadTargets({ platform: "macos", architecture: "x64" })).toEqual(["mac-intel"])
})

it("resolves Linux x64, Linux ARM64, and dual Linux chip choices when architecture is unknown", () => {
  expect(currentDownloadTargets({ platform: "linux", architecture: "x64" })).toEqual([
    "linux-appimage",
    "linux-deb",
    "linux-rpm",
  ])
  expect(currentDownloadTargets({ platform: "linux", architecture: "arm64" })).toEqual([
    "linux-arm64-appimage",
    "linux-arm64-deb",
    "linux-arm64-rpm",
  ])
  expect(currentDownloadTargets({ platform: "linux", architecture: "unknown" })).toEqual([
    "linux-appimage",
    "linux-arm64-appimage",
  ])
  expect(currentDownloadTargets({ platform: "linux", architecture: "unsupported" })).toEqual([])
})

it("offers NSIS EXE for Windows x64/unknown and never offers x64 to ARM or unsupported Windows", () => {
  expect(currentDownloadTargets({ platform: "windows", architecture: "x64" })).toEqual(["windows-exe"])
  expect(currentDownloadTargets({ platform: "windows", architecture: "unknown" })).toEqual(["windows-exe"])
  expect(currentDownloadTargets({ platform: "windows", architecture: "arm64" })).toEqual([])
  expect(currentDownloadTargets({ platform: "windows", architecture: "unsupported" })).toEqual([])
})

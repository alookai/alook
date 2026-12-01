import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const verifier = resolve(import.meta.dirname, "verify-ios-unsigned-build.py")

const validEntitlements = {
  "com.apple.developer.associated-domains": [
    "applinks:auth.alook.ai",
    "webcredentials:auth.alook.ai",
  ],
  "aps-environment": "$(APS_ENVIRONMENT)",
}

const commonInfo = {
  WKAppBoundDomains: ["localhost", "alook.ai", "alook.page"],
  UISupportedInterfaceOrientations: ["UIInterfaceOrientationPortrait"],
  "UISupportedInterfaceOrientations~ipad": [
    "UIInterfaceOrientationPortrait",
    "UIInterfaceOrientationPortraitUpsideDown",
    "UIInterfaceOrientationLandscapeLeft",
    "UIInterfaceOrientationLandscapeRight",
  ],
  UIRequiresFullScreen: true,
  "UIRequiresFullScreen~iphone": false,
  ITSAppUsesNonExemptEncryption: false,
}

const validSourceInfo = {
  ...commonInfo,
  CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
  CFBundleURLTypes: [
    {
      CFBundleURLName: "$(PRODUCT_BUNDLE_IDENTIFIER).ai.alook",
      CFBundleURLSchemes: ["ai.alook"],
    },
  ],
}

const validPackagedInfo = {
  ...commonInfo,
  CFBundleIdentifier: "ai.alook.ios",
  CFBundleURLTypes: [
    {
      CFBundleURLName: "ai.alook.ios.ai.alook",
      CFBundleURLSchemes: ["ai.alook"],
    },
  ],
}

function runVerifier(
  entitlements: Record<string, unknown>,
  sourceInfo: Record<string, unknown>,
  packagedInfo: Record<string, unknown>,
) {
  const root = mkdtempSync(resolve(tmpdir(), "alook-ios-unsigned-verify-"))
  const entitlementsPath = resolve(root, "alook-desktop_iOS.entitlements")
  const sourceInfoPath = resolve(root, "Info.plist")
  const ipaPath = resolve(root, "Alook.ipa")
  try {
    const setup = spawnSync(
      "python3",
      [
        "-c",
        `
import json, plistlib, sys, zipfile
with open(sys.argv[1], "wb") as f:
    plistlib.dump(json.loads(sys.argv[4]), f)
with open(sys.argv[2], "wb") as f:
    plistlib.dump(json.loads(sys.argv[5]), f)
with zipfile.ZipFile(sys.argv[3], "w") as zf:
    zf.writestr("Payload/Alook.app/Info.plist", plistlib.dumps(json.loads(sys.argv[6]), fmt=plistlib.FMT_BINARY))
`,
        entitlementsPath,
        sourceInfoPath,
        ipaPath,
        JSON.stringify(entitlements),
        JSON.stringify(sourceInfo),
        JSON.stringify(packagedInfo),
      ],
      { encoding: "utf8", timeout: 10_000 },
    )
    if (setup.error) throw setup.error
    if (setup.status !== 0) {
      throw new Error(`Failed to write iOS unsigned fixtures: ${setup.stderr}`)
    }
    const result = spawnSync(
      "python3",
      [
        verifier,
        "--entitlements",
        entitlementsPath,
        "--info-plist",
        sourceInfoPath,
        "--ipa",
        ipaPath,
      ],
      { encoding: "utf8", timeout: 10_000 },
    )
    if (result.error) throw result.error
    return result
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("verify-ios-unsigned-build.py", () => {
  it("accepts untampered entitlements, source Info.plist, and packaged unsigned IPA Info.plist", () => {
    const result = runVerifier(validEntitlements, validSourceInfo, validPackagedInfo)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe("")
  })

  it("fails and reports actual entitlements when a plugin strips webcredentials", () => {
    const result = runVerifier(
      {
        ...validEntitlements,
        "com.apple.developer.associated-domains": ["applinks:auth.alook.ai"],
      },
      validSourceInfo,
      validPackagedInfo,
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Actual entitlements:")
    expect(result.stderr).toContain('"com.apple.developer.associated-domains": ["applinks:auth.alook.ai"]')
  })

  it("fails when a plugin overwrites CFBundleURLName in source or packaged Info.plist", () => {
    const tamperedSource = runVerifier(
      validEntitlements,
      {
        ...validSourceInfo,
        CFBundleURLTypes: [{ CFBundleURLName: "ai.alook", CFBundleURLSchemes: ["ai.alook"] }],
      },
      validPackagedInfo,
    )
    expect(tamperedSource.status).not.toBe(0)
    expect(tamperedSource.stderr).toContain("Actual source Info.plist CFBundleURLTypes:")
    expect(tamperedSource.stderr).toContain('"CFBundleURLName": "ai.alook"')

    const tamperedPackaged = runVerifier(
      validEntitlements,
      validSourceInfo,
      {
        ...validPackagedInfo,
        CFBundleURLTypes: [{ CFBundleURLName: "ai.alook", CFBundleURLSchemes: ["ai.alook"] }],
      },
    )
    expect(tamperedPackaged.status).not.toBe(0)
    expect(tamperedPackaged.stderr).toContain("Actual packaged Info.plist CFBundleURLTypes:")
    expect(tamperedPackaged.stderr).toContain('"CFBundleURLName": "ai.alook"')
  })

  it("fails when WKAppBoundDomains or aps-environment is missing or altered", () => {
    const { WKAppBoundDomains: _removed, ...missingAppBound } = validPackagedInfo
    const missingDomains = runVerifier(validEntitlements, validSourceInfo, missingAppBound)
    expect(missingDomains.status).not.toBe(0)
    expect(missingDomains.stderr).toContain("Actual packaged Info.plist WKAppBoundDomains:")
    expect(missingDomains.stderr).toContain("KeyError")

    const wrongAps = runVerifier(
      { ...validEntitlements, "aps-environment": "development" },
      validSourceInfo,
      validPackagedInfo,
    )
    expect(wrongAps.status).not.toBe(0)
    expect(wrongAps.stderr).toContain('"aps-environment": "development"')
  })
})

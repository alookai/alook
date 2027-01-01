import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const verifier = resolve(import.meta.dirname, "verify-ios-unsigned-build.py")

const validEntitlements = {
  "com.apple.developer.associated-domains": [
    "applinks:auth.alook.ai",
    "applinks:alook.ai",
    "webcredentials:auth.alook.ai",
  ],
  "com.apple.developer.usernotifications.communication": true,
  "com.apple.security.application-groups": ["group.ai.alook.ios"],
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
  NSSupportsLiveActivities: true,
  NSSupportsLiveActivitiesFrequentUpdates: true,
  NSUserActivityTypes: ["INSendMessageIntent"],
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
  CFBundleShortVersionString: "0.1.127",
  CFBundleURLTypes: [
    {
      CFBundleURLName: "ai.alook.ios.ai.alook",
      CFBundleURLSchemes: ["ai.alook"],
    },
  ],
}

const validShareExtInfo = {
  CFBundleIdentifier: "ai.alook.ios.share-extension",
  CFBundleShortVersionString: "0.1.127",
  CFBundleVersion: "1",
  NSExtension: {
    NSExtensionPointIdentifier: "com.apple.share-services",
    NSExtensionPrincipalClass: "ShareViewController",
    NSExtensionAttributes: {
      NSExtensionActivationRule: {
        NSExtensionActivationSupportsText: true,
        NSExtensionActivationSupportsWebURLWithMaxCount: 1,
        NSExtensionActivationSupportsImageWithMaxCount: 10,
      },
    },
  },
}

const validShareExtPrivacy = {
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyCollectedDataTypes: [],
  NSPrivacyAccessedAPITypes: [
    {
      NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp",
      NSPrivacyAccessedAPITypeReasons: ["C617.1"],
    },
  ],
}

const validNseInfo = {
  CFBundleIdentifier: "ai.alook.ios.notification-service",
  CFBundleShortVersionString: "0.1.127",
  CFBundleVersion: "1",
  NSExtension: {
    NSExtensionPointIdentifier: "com.apple.usernotifications.service",
    NSExtensionPrincipalClass: "AlookNotificationServiceExtension.NotificationService",
  },
}

const validNsePrivacy = {
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyCollectedDataTypes: [],
  NSPrivacyAccessedAPITypes: [
    {
      NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
      NSPrivacyAccessedAPITypeReasons: ["1C8F.1"],
    },
  ],
}

const validLiveActivityInfo = {
  CFBundleIdentifier: "ai.alook.ios.live-activity",
  CFBundleShortVersionString: "0.1.127",
  CFBundleVersion: "1",
  UIAppFonts: ["Caveat-Bold.ttf"],
  NSExtension: {
    NSExtensionPointIdentifier: "com.apple.widgetkit-extension",
  },
}

const validLiveActivityPrivacy = {
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyCollectedDataTypes: [],
  NSPrivacyAccessedAPITypes: [
    {
      NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
      NSPrivacyAccessedAPITypeReasons: ["1C8F.1"],
    },
  ],
}

const validPrivacyManifest = {
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyCollectedDataTypes: [
    {
      NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypeCrashData",
      NSPrivacyCollectedDataTypeLinked: false,
      NSPrivacyCollectedDataTypeTracking: false,
      NSPrivacyCollectedDataTypePurposes: ["NSPrivacyCollectedDataTypePurposeAppFunctionality"],
    },
    {
      NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypePerformanceData",
      NSPrivacyCollectedDataTypeLinked: false,
      NSPrivacyCollectedDataTypeTracking: false,
      NSPrivacyCollectedDataTypePurposes: ["NSPrivacyCollectedDataTypePurposeAppFunctionality"],
    },
  ],
  NSPrivacyAccessedAPITypes: [
    {
      NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
      NSPrivacyAccessedAPITypeReasons: ["CA92.1"],
    },
  ],
}

type PrivacyManifestFixture =
  | { kind: "plist"; data: Record<string, unknown> }
  | { kind: "raw"; bytes: string }
  | { kind: "missing" }

type LiveResourceFixture =
  | { kind: "hex"; hex: string }
  | { kind: "text"; text: string }
  | { kind: "missing" }

const validLiveActivityFont: LiveResourceFixture = { kind: "hex", hex: "0001000000000000" }
const validLiveActivityLicense: LiveResourceFixture = {
  kind: "text",
  text: "SIL OPEN FONT LICENSE Version 1.1",
}

function runVerifier(
  entitlements: Record<string, unknown>,
  sourceInfo: Record<string, unknown>,
  packagedInfo: Record<string, unknown>,
  privacyManifest: PrivacyManifestFixture = { kind: "plist", data: validPrivacyManifest },
  shareExtInfo: PrivacyManifestFixture = { kind: "plist", data: validShareExtInfo },
  shareExtPrivacy: PrivacyManifestFixture = { kind: "plist", data: validShareExtPrivacy },
  nseInfo: PrivacyManifestFixture = { kind: "plist", data: validNseInfo },
  nsePrivacy: PrivacyManifestFixture = { kind: "plist", data: validNsePrivacy },
  liveInfo: PrivacyManifestFixture = { kind: "plist", data: validLiveActivityInfo },
  livePrivacy: PrivacyManifestFixture = { kind: "plist", data: validLiveActivityPrivacy },
  liveFont: LiveResourceFixture = validLiveActivityFont,
  liveLicense: LiveResourceFixture = validLiveActivityLicense,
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
privacy = json.loads(sys.argv[7])
ext_specs = [
    ("AlookShareExtension.appex", json.loads(sys.argv[8]), json.loads(sys.argv[9])),
    ("AlookNotificationServiceExtension.appex", json.loads(sys.argv[10]), json.loads(sys.argv[11])),
    ("AlookLiveActivityExtension.appex", json.loads(sys.argv[12]), json.loads(sys.argv[13])),
]
live_font = json.loads(sys.argv[14])
live_license = json.loads(sys.argv[15])
with zipfile.ZipFile(sys.argv[3], "w") as zf:
    zf.writestr("Payload/Alook.app/Info.plist", plistlib.dumps(json.loads(sys.argv[6]), fmt=plistlib.FMT_BINARY))
    if privacy["kind"] == "plist":
        zf.writestr("Payload/Alook.app/PrivacyInfo.xcprivacy", plistlib.dumps(privacy["data"], fmt=plistlib.FMT_XML))
    elif privacy["kind"] == "raw":
        zf.writestr("Payload/Alook.app/PrivacyInfo.xcprivacy", privacy["bytes"].encode("utf-8"))
    for appex, e_info, e_priv in ext_specs:
        if e_info["kind"] == "plist":
            zf.writestr(
                f"Payload/Alook.app/PlugIns/{appex}/Info.plist",
                plistlib.dumps(e_info["data"], fmt=plistlib.FMT_BINARY),
            )
        if e_priv["kind"] == "plist":
            zf.writestr(
                f"Payload/Alook.app/PlugIns/{appex}/PrivacyInfo.xcprivacy",
                plistlib.dumps(e_priv["data"], fmt=plistlib.FMT_XML),
            )
    if live_font["kind"] == "hex":
        zf.writestr(
            "Payload/Alook.app/PlugIns/AlookLiveActivityExtension.appex/Caveat-Bold.ttf",
            bytes.fromhex(live_font["hex"]),
        )
    if live_license["kind"] == "text":
        zf.writestr(
            "Payload/Alook.app/PlugIns/AlookLiveActivityExtension.appex/caveat-OFL.txt",
            live_license["text"].encode("utf-8"),
        )
`,
        entitlementsPath,
        sourceInfoPath,
        ipaPath,
        JSON.stringify(entitlements),
        JSON.stringify(sourceInfo),
        JSON.stringify(packagedInfo),
        JSON.stringify(privacyManifest),
        JSON.stringify(shareExtInfo),
        JSON.stringify(shareExtPrivacy),
        JSON.stringify(nseInfo),
        JSON.stringify(nsePrivacy),
        JSON.stringify(liveInfo),
        JSON.stringify(livePrivacy),
        JSON.stringify(liveFont),
        JSON.stringify(liveLicense),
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

    const missingAlookAppLinks = runVerifier(
      {
        ...validEntitlements,
        "com.apple.developer.associated-domains": [
          "applinks:auth.alook.ai",
          "webcredentials:auth.alook.ai",
        ],
      },
      validSourceInfo,
      validPackagedInfo,
    )
    expect(missingAlookAppLinks.status).not.toBe(0)
    expect(missingAlookAppLinks.stderr).toContain("Actual entitlements:")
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

  it("fails when PrivacyInfo.xcprivacy is missing or malformed inside the IPA", () => {
    const missing = runVerifier(validEntitlements, validSourceInfo, validPackagedInfo, {
      kind: "missing",
    })
    expect(missing.status).not.toBe(0)
    expect(missing.stderr).toContain("PrivacyInfo.xcprivacy")

    const malformed = runVerifier(validEntitlements, validSourceInfo, validPackagedInfo, {
      kind: "raw",
      bytes: "<plist><not-valid-xml",
    })
    expect(malformed.status).not.toBe(0)
  })

  it("fails when PrivacyInfo.xcprivacy enables tracking or omits unlinked crash data", () => {
    const trackingEnabled = runVerifier(validEntitlements, validSourceInfo, validPackagedInfo, {
      kind: "plist",
      data: { ...validPrivacyManifest, NSPrivacyTracking: true },
    })
    expect(trackingEnabled.status).not.toBe(0)
    expect(trackingEnabled.stderr).toContain("Actual packaged PrivacyInfo.xcprivacy:")

    const linkedCrash = runVerifier(validEntitlements, validSourceInfo, validPackagedInfo, {
      kind: "plist",
      data: {
        ...validPrivacyManifest,
        NSPrivacyCollectedDataTypes: [
          {
            NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypeCrashData",
            NSPrivacyCollectedDataTypeLinked: true,
            NSPrivacyCollectedDataTypeTracking: false,
            NSPrivacyCollectedDataTypePurposes: ["NSPrivacyCollectedDataTypePurposeAppFunctionality"],
          },
        ],
      },
    })
    expect(linkedCrash.status).not.toBe(0)
    expect(linkedCrash.stderr).toContain("Actual packaged PrivacyInfo.xcprivacy:")

    const missingCrash = runVerifier(validEntitlements, validSourceInfo, validPackagedInfo, {
      kind: "plist",
      data: { ...validPrivacyManifest, NSPrivacyCollectedDataTypes: [] },
    })
    expect(missingCrash.status).not.toBe(0)
    expect(missingCrash.stderr).toContain("Actual packaged PrivacyInfo.xcprivacy:")

    const missingPerf = runVerifier(validEntitlements, validSourceInfo, validPackagedInfo, {
      kind: "plist",
      data: {
        ...validPrivacyManifest,
        NSPrivacyCollectedDataTypes: [validPrivacyManifest.NSPrivacyCollectedDataTypes[0]],
      },
    })
    expect(missingPerf.status).not.toBe(0)
    expect(missingPerf.stderr).toContain("Actual packaged PrivacyInfo.xcprivacy:")

    const linkedPerf = runVerifier(validEntitlements, validSourceInfo, validPackagedInfo, {
      kind: "plist",
      data: {
        ...validPrivacyManifest,
        NSPrivacyCollectedDataTypes: [
          validPrivacyManifest.NSPrivacyCollectedDataTypes[0],
          {
            NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypePerformanceData",
            NSPrivacyCollectedDataTypeLinked: true,
            NSPrivacyCollectedDataTypeTracking: false,
            NSPrivacyCollectedDataTypePurposes: ["NSPrivacyCollectedDataTypePurposeAppFunctionality"],
          },
        ],
      },
    })
    expect(linkedPerf.status).not.toBe(0)
    expect(linkedPerf.stderr).toContain("Actual packaged PrivacyInfo.xcprivacy:")
  })

  it("fails when App Group entitlement or Share Extension parity is missing or invalid", () => {
    const missingAppGroup = runVerifier(
      { ...validEntitlements, "com.apple.security.application-groups": [] },
      validSourceInfo,
      validPackagedInfo,
    )
    expect(missingAppGroup.status).not.toBe(0)
    expect(missingAppGroup.stderr).toContain("Actual entitlements:")

    const missingExtension = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "missing" },
    )
    expect(missingExtension.status).not.toBe(0)
    expect(missingExtension.stderr).toContain("AlookShareExtension.appex/Info.plist")

    const truePredicate = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      {
        kind: "plist",
        data: {
          ...validShareExtInfo,
          NSExtension: {
            ...validShareExtInfo.NSExtension,
            NSExtensionAttributes: { NSExtensionActivationRule: "TRUEPREDICATE" },
          },
        },
      },
    )
    expect(truePredicate.status).not.toBe(0)
    expect(truePredicate.stderr).toContain("Actual Share Extension Info.plist:")

    const versionMismatch = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: { ...validShareExtInfo, CFBundleShortVersionString: "0.1.999" } },
    )
    expect(versionMismatch.status).not.toBe(0)
    expect(versionMismatch.stderr).toContain("Actual Share Extension Info.plist:")

    const extUsesUserDefaults = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: validShareExtInfo },
      {
        kind: "plist",
        data: {
          ...validShareExtPrivacy,
          NSPrivacyAccessedAPITypes: [
            {
              NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
              NSPrivacyAccessedAPITypeReasons: ["CA92.1"],
            },
          ],
        },
      },
    )
    expect(extUsesUserDefaults.status).not.toBe(0)
    expect(extUsesUserDefaults.stderr).toContain("Actual Share Extension PrivacyInfo.xcprivacy:")
  })

  it("fails when Notification Service or Live Activity extensions or communication entitlement are missing", () => {
    const missingComm = runVerifier(
      { ...validEntitlements, "com.apple.developer.usernotifications.communication": false },
      validSourceInfo,
      validPackagedInfo,
    )
    expect(missingComm.status).not.toBe(0)

    const missingNse = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: validShareExtInfo },
      { kind: "plist", data: validShareExtPrivacy },
      { kind: "missing" },
    )
    expect(missingNse.status).not.toBe(0)
    expect(missingNse.stderr).toContain("AlookNotificationServiceExtension.appex/Info.plist")

    const missingLive = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: validShareExtInfo },
      { kind: "plist", data: validShareExtPrivacy },
      { kind: "plist", data: validNseInfo },
      { kind: "plist", data: validNsePrivacy },
      { kind: "missing" },
    )
    expect(missingLive.status).not.toBe(0)
    expect(missingLive.stderr).toContain("AlookLiveActivityExtension.appex/Info.plist")

    const missingLiveUserDefaults = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: validShareExtInfo },
      { kind: "plist", data: validShareExtPrivacy },
      { kind: "plist", data: validNseInfo },
      { kind: "plist", data: validNsePrivacy },
      { kind: "plist", data: validLiveActivityInfo },
      {
        kind: "plist",
        data: { ...validLiveActivityPrivacy, NSPrivacyAccessedAPITypes: [] },
      },
    )
    expect(missingLiveUserDefaults.status).not.toBe(0)
  })

  it("fails when Live Activity UIAppFonts, Caveat-Bold.ttf, or OFL license are missing or corrupt", () => {
    const missingUiAppFonts = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: validShareExtInfo },
      { kind: "plist", data: validShareExtPrivacy },
      { kind: "plist", data: validNseInfo },
      { kind: "plist", data: validNsePrivacy },
      { kind: "plist", data: { ...validLiveActivityInfo, UIAppFonts: [] } },
      { kind: "plist", data: validLiveActivityPrivacy },
    )
    expect(missingUiAppFonts.status).not.toBe(0)
    expect(missingUiAppFonts.stderr).toContain("Actual Live Activity Extension Info.plist:")

    const missingFont = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: validShareExtInfo },
      { kind: "plist", data: validShareExtPrivacy },
      { kind: "plist", data: validNseInfo },
      { kind: "plist", data: validNsePrivacy },
      { kind: "plist", data: validLiveActivityInfo },
      { kind: "plist", data: validLiveActivityPrivacy },
      { kind: "missing" },
    )
    expect(missingFont.status).not.toBe(0)
    expect(missingFont.stderr).toContain("AlookLiveActivityExtension.appex/Caveat-Bold.ttf")

    const corruptFont = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: validShareExtInfo },
      { kind: "plist", data: validShareExtPrivacy },
      { kind: "plist", data: validNseInfo },
      { kind: "plist", data: validNsePrivacy },
      { kind: "plist", data: validLiveActivityInfo },
      { kind: "plist", data: validLiveActivityPrivacy },
      { kind: "hex", hex: "deadbeef" },
    )
    expect(corruptFont.status).not.toBe(0)

    const missingLicense = runVerifier(
      validEntitlements,
      validSourceInfo,
      validPackagedInfo,
      { kind: "plist", data: validPrivacyManifest },
      { kind: "plist", data: validShareExtInfo },
      { kind: "plist", data: validShareExtPrivacy },
      { kind: "plist", data: validNseInfo },
      { kind: "plist", data: validNsePrivacy },
      { kind: "plist", data: validLiveActivityInfo },
      { kind: "plist", data: validLiveActivityPrivacy },
      validLiveActivityFont,
      { kind: "missing" },
    )
    expect(missingLicense.status).not.toBe(0)
    expect(missingLicense.stderr).toContain("AlookLiveActivityExtension.appex/caveat-OFL.txt")
  })
})

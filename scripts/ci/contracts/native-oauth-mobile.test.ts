import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  ANDROID_ASSET_LINKS,
  APPLE_APP_SITE_ASSOCIATION,
  AUTH_WORKER_HOST,
  AUTH_WORKER_RETURN_PATH,
} from "../../../src/web/auth/index"

const root = resolve(import.meta.dirname, "../../..")
const tauriRoot = resolve(root, "src/desktop/src-tauri")
const readRoot = (file: string) => readFileSync(resolve(root, file), "utf8")
const readTauri = (file: string) => readFileSync(resolve(tauriRoot, file), "utf8")

type Capability = {
  identifier: string
  local: boolean
  remote: { urls: string[] }
  windows: string[]
  platforms: string[]
  permissions: string[]
}

type MobileLink = {
  scheme: string[]
  host: string
  path: string[]
  appLink?: boolean
}

const production = JSON.parse(readTauri("tauri.conf.json")) as {
  app: { security: { capabilities: string[] } }
  plugins: { "deep-link": { mobile: MobileLink[]; desktop: { schemes: string[] } } }
}
const development = JSON.parse(readTauri("tauri.dev.conf.json")) as {
  app: { security: { capabilities: Array<string | Capability> } }
}
const ios = JSON.parse(readTauri("tauri.ios.conf.json")) as {
  identifier: string
  bundle: { iOS: { developmentTeam: string } }
  plugins: { "deep-link": { mobile: Array<{ scheme: string[]; host?: string; path?: string[]; appLink?: boolean }> } }
}
const android = JSON.parse(readTauri("tauri.android.conf.json")) as { identifier: string }
const mobileCapability = JSON.parse(
  readTauri("capabilities/native-oauth-mobile.json"),
) as Capability
const handoffCapability = JSON.parse(
  readTauri("capabilities/mobile-handoff-link-mobile.json"),
) as Capability
const handoffPermission = readTauri("permissions/mobile-handoff-link.toml")
const tauriBuild = readTauri("build.rs")
const androidManifest = readTauri("gen/android/app/src/main/AndroidManifest.xml")
const iosEntitlements = readTauri(
  "gen/apple/alook-desktop_iOS/alook-desktop_iOS.entitlements",
)
const iosProject = readTauri("gen/apple/project.yml")
const cargo = readTauri("Cargo.toml")
const cargoLock = readTauri("Cargo.lock")
const rustEntry = readTauri("src/lib.rs")
const oauthRuntime = readTauri("src/native_oauth_runtime.rs")
const nativeCommandGuard = readTauri("src/native_command_guard.rs")
const appOrigin = readTauri("src/app_origin.rs")
const mobileRelease = readRoot(".github/workflows/mobile-release.yml")
const desktopPackage = JSON.parse(readRoot("src/desktop/package.json")) as {
  scripts: Record<string, string>
}

const intentFilters = Array.from(
  androidManifest.matchAll(/<intent-filter([^>]*)>([\s\S]*?)<\/intent-filter>/g),
  match => ({ attributes: match[1], body: match[2] }),
)

function parseSemver(version: string): [number, number, number] {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!match) throw new Error(`Expected x.y.z semver, got: ${version}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function isVersionAtLeast(actual: string, minimum: string): boolean {
  const a = parseSemver(actual)
  const b = parseSemver(minimum)
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return true
}

function extractIosReleaseVerifierPython(): string {
  const step = mobileRelease
    .split("      - name: Locate and verify IPA\n")[1]
    ?.split("\n      - name:")[0]
  if (!step) throw new Error("Locate and verify IPA step not found")
  const match = step.match(
    /python3 - "\$app_path\/Info\.plist" "\$entitlements_path" <<'PY'\n([\s\S]*?)\n          PY/,
  )
  if (!match) throw new Error("iOS release IPA python verifier block not found")
  return match[1]
    .split("\n")
    .map(line => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n")
}

function runIosReleaseVerifier(
  info: Record<string, unknown>,
  entitlements: Record<string, unknown>,
) {
  const verifier = extractIosReleaseVerifierPython()
  const root = mkdtempSync(resolve(tmpdir(), "alook-ios-ipa-verify-"))
  const infoPath = resolve(root, "Info.plist")
  const entitlementsPath = resolve(root, "signed-entitlements.plist")
  try {
    const writer = spawnSync(
      "python3",
      [
        "-c",
        `
import json, plistlib, sys
with open(sys.argv[1], "wb") as f:
    plistlib.dump(json.loads(sys.argv[3]), f)
with open(sys.argv[2], "wb") as f:
    plistlib.dump(json.loads(sys.argv[4]), f)
`,
        infoPath,
        entitlementsPath,
        JSON.stringify(info),
        JSON.stringify(entitlements),
      ],
      { encoding: "utf8", timeout: 10_000 },
    )
    if (writer.error) throw writer.error
    if (writer.status !== 0) {
      throw new Error(`Failed to write plist fixtures: ${writer.stderr}`)
    }
    const result = spawnSync("python3", ["-", infoPath, entitlementsPath], {
      input: verifier,
      encoding: "utf8",
      timeout: 10_000,
    })
    if (result.error) throw result.error
    return result
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("native OAuth mobile activation", () => {
  it("declares exact verified HTTPS links and non-verified fallbacks for OAuth and mobile handoff", () => {
    expect(production.plugins["deep-link"].mobile).toEqual([
      {
        scheme: ["https"],
        host: "auth.alook.ai",
        path: ["/auth/native/return"],
      },
      {
        scheme: ["ai.alook"],
        host: "auth",
        path: ["/native/return"],
        appLink: false,
      },
      {
        scheme: ["https"],
        host: "alook.ai",
        path: ["/sign-in/mobile"],
      },
      {
        scheme: ["ai.alook"],
        host: "sign-in",
        path: ["/mobile"],
        appLink: false,
      },
    ])
    expect(production.plugins["deep-link"].desktop).toEqual({
      schemes: ["ai.alook.desktop"],
    })
  })

  it("grants only the existing command ACL to trusted mobile WebViews", () => {
    expect(production.app.security.capabilities).toContain("native-oauth-mobile")
    expect(production.app.security.capabilities).toContain("mobile-handoff-link-mobile")
    expect(mobileCapability).toMatchObject({
      identifier: "native-oauth-mobile",
      windows: ["main"],
      platforms: ["android", "iOS"],
      local: false,
      remote: { urls: ["https://alook.ai"] },
      permissions: ["native-oauth"],
    })
    expect(handoffCapability).toMatchObject({
      identifier: "mobile-handoff-link-mobile",
      windows: ["main"],
      platforms: ["android", "iOS"],
      local: false,
      remote: { urls: ["https://alook.ai"] },
      permissions: ["mobile-handoff-link"],
    })
    for (const cmd of [
      "mobile_handoff_listen",
      "mobile_handoff_unlisten",
      "mobile_handoff_take_token",
    ]) {
      expect(handoffPermission).toContain(`"${cmd}"`)
      expect(tauriBuild).toContain(`"${cmd}"`)
      expect(rustEntry).toContain(`mobile_handoff_link_runtime::${cmd}`)
    }
    const devHandoff = development.app.security.capabilities.find(
      capability =>
        typeof capability !== "string" && capability.identifier === "mobile-handoff-link-dev",
    )
    expect(devHandoff).toMatchObject({
      windows: ["main"],
      platforms: ["android", "iOS"],
      remote: { urls: ["http://localhost:3000"] },
      permissions: ["mobile-handoff-link"],
    })
    expect(mobileCapability.permissions).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^(?:core:default$|core:event:|deep-link:|store:)/),
      ]),
    )
    const devOauth = development.app.security.capabilities.find(
      capability => typeof capability !== "string" && capability.identifier === "native-oauth-dev",
    )
    expect(devOauth).toMatchObject({
      windows: ["main"],
      platforms: ["linux", "macOS", "windows", "android", "iOS"],
      remote: { urls: ["http://localhost:3000"] },
      permissions: ["native-oauth"],
    })
    expect(desktopPackage.scripts.ios).toContain(
      "--config src-tauri/tauri.dev.conf.json",
    )
    expect(desktopPackage.scripts.android).toContain(
      "--config src-tauri/tauri.dev.conf.json",
    )
  })

  it("builds the native owner on mobile without moving single-instance off desktop", () => {
    const desktopTarget = cargo.indexOf('[target."cfg(not(any(target_os')
    expect(desktopTarget).toBeGreaterThan(0)
    const common = cargo.slice(0, desktopTarget)
    const desktopOnly = cargo.slice(desktopTarget)
    for (const dependency of [
      "tauri-plugin-deep-link",
      "tauri-plugin-store",
      "base64",
      "getrandom",
      "sha2",
      "subtle",
      "url",
    ]) {
      expect(common).toContain(`${dependency} =`)
      expect(desktopOnly).not.toContain(`${dependency} =`)
    }
    expect(desktopOnly).toContain("tauri-plugin-single-instance")
    expect(rustEntry).toContain("fn run_mobile(")
    expect(rustEntry).toContain("native_oauth_runtime::native_oauth_prepare")
    expect(rustEntry).toContain("native_oauth_runtime::setup(app.handle())")
    expect(oauthRuntime).toContain("use crate::native_command_guard::guard;")
    expect(nativeCommandGuard).toContain('label == "main"')
    expect(nativeCommandGuard).toContain("crate::app_origin::is_trusted_app_origin(url, development)")
    expect(appOrigin).toContain('"http://localhost:3000"')
    expect(appOrigin).toContain('"https://alook.ai"')
    expect(rustEntry.indexOf("tauri_plugin_single_instance::init")).toBeLessThan(
      rustEntry.indexOf("tauri_plugin_deep_link::init"),
    )
    expect(rustEntry.indexOf("tauri_plugin_deep_link::init")).toBeLessThan(
      rustEntry.indexOf("tauri_plugin_opener::init"),
    )
  })

  it("maps one real mobile resume event to one OAuth re-drive", () => {
    expect(rustEntry).toMatch(
      /tauri::RunEvent::WindowEvent\s*\{\s*label,\s*event,\s*\.\./,
    )
    expect(rustEntry).toMatch(
      /#\[cfg\(mobile\)\]\s*\{\s*matches!\(event, tauri::WindowEvent::Resumed\)/,
    )
    expect(rustEntry).not.toContain("tauri::RunEvent::Resumed")
    expect(
      rustEntry.match(/native_oauth_runtime::notify_listener\(app\)/g),
    ).toHaveLength(1)
  })

  it("keeps generated Apple identity, entitlement, and fallback sources aligned", () => {
    expect(ios).toEqual({
      $schema: "./gen/schemas/ios-schema.json",
      identifier: "ai.alook.ios",
      bundle: { iOS: { developmentTeam: "5RF24VHDQB" } },
      plugins: {
        "deep-link": {
          mobile: [
            {
              scheme: ["https"],
              host: "auth.alook.ai",
              path: ["/auth/native/return"],
            },
            {
              scheme: ["https"],
              host: "alook.ai",
              path: ["/sign-in/mobile"],
            },
            {
              scheme: ["ai.alook"],
              appLink: false,
            },
          ],
        },
      },
    })
    const iosCustomSchemeEntries = ios.plugins["deep-link"].mobile.filter(entry =>
      entry.scheme.some(scheme => scheme !== "https" && scheme !== "http"),
    )
    expect(iosCustomSchemeEntries).toHaveLength(1)
    expect(iosProject).toContain("PRODUCT_BUNDLE_IDENTIFIER: ai.alook.ios")
    expect(iosProject).toContain("DEVELOPMENT_TEAM: 5RF24VHDQB")
    expect(iosProject).toContain("CFBundleURLTypes:")
    expect(iosProject).toContain("CFBundleURLName: $(PRODUCT_BUNDLE_IDENTIFIER).ai.alook")
    expect(iosProject).toContain("CFBundleURLSchemes: [ai.alook]")
    expect(iosProject).toContain("com.apple.developer.associated-domains:")
    expect(iosProject).toContain("applinks:auth.alook.ai")
    expect(iosProject).toContain("applinks:alook.ai")
    expect(iosProject).toContain("webcredentials:auth.alook.ai")
    expect(iosProject).toContain("com.apple.security.application-groups:")
    expect(iosProject).toContain("group.ai.alook.ios")
    expect(iosProject).toContain("AuthenticationServices.framework")
    expect(iosEntitlements).toContain("<string>applinks:auth.alook.ai</string>")
    expect(iosEntitlements).toContain("<string>applinks:alook.ai</string>")
    expect(iosEntitlements).toContain("<string>webcredentials:auth.alook.ai</string>")
    expect(iosEntitlements).toContain("<string>group.ai.alook.ios</string>")
    expect(mobileRelease).toContain('info["CFBundleURLTypes"] ==')
    expect(mobileRelease).toContain('"CFBundleURLName": "ai.alook.ios.ai.alook"')
    expect(mobileRelease).toContain("ai.alook")
    expect(mobileRelease).toContain('"webcredentials:auth.alook.ai"')
    const deepLinkManifestVersion = cargo.match(
      /^tauri-plugin-deep-link\s*=\s*"([^"]+)"$/m,
    )?.[1]
    expect(deepLinkManifestVersion).toBeDefined()
    expect(isVersionAtLeast(deepLinkManifestVersion!, "2.6.3")).toBe(true)
    const deepLinkLockVersion = cargoLock.match(
      /\[\[package\]\]\nname = "tauri-plugin-deep-link"\nversion = "([^"]+)"/,
    )?.[1]
    expect(deepLinkLockVersion).toBeDefined()
    expect(isVersionAtLeast(deepLinkLockVersion!, "2.6.3")).toBe(true)
    const iosOauthSource = readTauri(
      "gen/apple/Sources/alook-desktop/AlookNativeOauth.mm",
    )
    expect(iosOauthSource).toContain("ASWebAuthenticationSession")
    expect(iosOauthSource).toContain("callbackWithCustomScheme:@\"ai.alook\"")
    expect(iosOauthSource).not.toContain("callbackWithHTTPSHost")
    expect(iosOauthSource).toContain("scene:willConnectToSession:options:")
    expect(iosOauthSource).toContain("alook_native_oauth_intake_url")
    expect(iosOauthSource).toContain("alook_native_oauth_session_cancelled")
    expect(iosOauthSource).toContain("ASWebAuthenticationSessionErrorCodePresentationContextNotProvided")
    expect(iosOauthSource).toContain("ASWebAuthenticationSessionErrorCodePresentationContextInvalid")
    expect(iosOauthSource).not.toContain("localizedDescription")
    expect(oauthRuntime).toContain("ios_bridge::cancel_session(None)")
    expect(oauthRuntime).toContain("ios_bridge::cancel_session(Some(&attempt_id))")
  })

  it("keeps generated Android verified and fallback intents separate on singleTask and launches Custom Tabs in-task", () => {
    expect(android.identifier).toBe("ai.alook.android")
    expect(androidManifest).toContain('android:allowBackup="false"')
    expect(androidManifest).toContain('android:launchMode="singleTask"')
    expect(androidManifest).toContain(
      '<action android:name="android.support.customtabs.action.CustomTabsService" />',
    )
    const verified = intentFilters.find(
      filter =>
        filter.attributes.includes("autoVerify")
        && filter.body.includes('android:host="auth.alook.ai"'),
    )
    expect(verified?.body).toContain('<data android:scheme="https" />')
    expect(verified?.body).toContain('<data android:host="auth.alook.ai" />')
    expect(verified?.body).toContain('<data android:path="/auth/native/return" />')
    const fallback = intentFilters.find(
      filter =>
        filter.body.includes('android:scheme="ai.alook"')
        && filter.body.includes('android:host="auth"'),
    )
    expect(fallback?.attributes).not.toContain("autoVerify")
    expect(fallback?.body).toContain('<data android:host="auth" />')
    expect(fallback?.body).toContain('<data android:path="/native/return" />')

    const verifiedHandoff = intentFilters.find(
      filter =>
        filter.attributes.includes("autoVerify")
        && filter.body.includes('android:host="alook.ai"'),
    )
    expect(verifiedHandoff?.body).toContain('<data android:scheme="https" />')
    expect(verifiedHandoff?.body).toContain('<data android:host="alook.ai" />')
    expect(verifiedHandoff?.body).toContain('<data android:path="/sign-in/mobile" />')
    const fallbackHandoff = intentFilters.find(
      filter =>
        filter.body.includes('android:scheme="ai.alook"')
        && filter.body.includes('android:host="sign-in"'),
    )
    expect(fallbackHandoff?.attributes).not.toContain("autoVerify")
    expect(fallbackHandoff?.body).toContain('<data android:host="sign-in" />')
    expect(fallbackHandoff?.body).toContain('<data android:path="/mobile" />')

    const androidGradle = readTauri("gen/android/app/build.gradle.kts")
    const mainActivity = readTauri(
      "gen/android/app/src/main/java/ai/alook/android/MainActivity.kt",
    )
    const oauthLauncher = readTauri(
      "gen/android/app/src/main/java/ai/alook/android/NativeOauthLauncher.kt",
    )
    expect(androidGradle).toMatch(/implementation\("androidx\.browser:browser:\d+\.\d+\.\d+"\)/)
    expect(mainActivity).toContain("fun alookOpenNativeOauth(url: String): Boolean")
    expect(mainActivity).toContain("NativeOauthLauncher.open(this, url, isDebugBuild())")
    expect(oauthLauncher).toContain("CustomTabsClient.getPackageName")
    expect(oauthLauncher).toContain("CustomTabsIntent.Builder()")
    expect(oauthLauncher).toContain("Intent.ACTION_VIEW")
    expect(oauthLauncher).not.toContain("FLAG_ACTIVITY_NEW_TASK")
    expect(oauthRuntime).toContain("alookOpenNativeOauth")
  })

  it("ties native identities and the release signer to hosted association JSON", () => {
    expect(AUTH_WORKER_HOST).toBe("auth.alook.ai")
    expect(AUTH_WORKER_RETURN_PATH).toBe("/auth/native/return")
    expect(APPLE_APP_SITE_ASSOCIATION.applinks.details).toEqual([
      expect.objectContaining({
        appID: `${ios.bundle.iOS.developmentTeam}.${ios.identifier}`,
        components: [expect.objectContaining({ "/": AUTH_WORKER_RETURN_PATH })],
      }),
    ])
    expect(APPLE_APP_SITE_ASSOCIATION.webcredentials).toEqual({
      apps: [`${ios.bundle.iOS.developmentTeam}.${ios.identifier}`],
    })
    expect(ANDROID_ASSET_LINKS).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({
          package_name: android.identifier,
          sha256_cert_fingerprints: [
            "9D:C6:ED:E9:4B:A6:63:EE:C9:EC:98:FF:7B:AF:D5:5E:24:8B:6C:4B:C2:15:7F:CF:04:2D:F5:9B:0E:41:08:06",
          ],
        }),
      }),
    ])
    expect(mobileRelease).toContain(
      "9DC6EDE94BA663EEC9EC98FF7BAFD55E248B6C4BC2157FCF042DF59B0E410806",
    )
    for (const value of [
      JSON.stringify(production),
      iosEntitlements,
      androidManifest,
      readRoot("src/web/auth/index.ts"),
    ]) {
      expect(value).not.toContain("link.alook.ai")
    }
  })

  it("verifies iOS release IPA plists and prints actual entitlements on failure", () => {
    const validInfo = {
      CFBundleIdentifier: "ai.alook.ios",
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
      NSSupportsLiveActivities: true,
      NSSupportsLiveActivitiesFrequentUpdates: true,
      NSUserActivityTypes: ["INSendMessageIntent"],
      CFBundleURLTypes: [
        { CFBundleURLName: "ai.alook.ios.ai.alook", CFBundleURLSchemes: ["ai.alook"] },
      ],
    }
    const validEntitlements = {
      "application-identifier": "5RF24VHDQB.ai.alook.ios",
      "com.apple.developer.team-identifier": "5RF24VHDQB",
      "com.apple.developer.usernotifications.communication": true,
      "com.apple.developer.associated-domains": [
        "applinks:auth.alook.ai",
        "applinks:alook.ai",
        "webcredentials:auth.alook.ai",
      ],
      "com.apple.security.application-groups": ["group.ai.alook.ios"],
      "aps-environment": "production",
    }

    const ok = runIosReleaseVerifier(validInfo, validEntitlements)
    expect(ok.status).toBe(0)
    expect(ok.stderr).toBe("")

    const missingCommunication = runIosReleaseVerifier(validInfo, {
      ...validEntitlements,
      "com.apple.developer.usernotifications.communication": false,
    })
    expect(missingCommunication.status).not.toBe(0)
    expect(missingCommunication.stderr).toContain("Actual signed entitlements:")

    const missingLiveActivities = runIosReleaseVerifier(
      { ...validInfo, NSSupportsLiveActivities: false },
      validEntitlements,
    )
    expect(missingLiveActivities.status).not.toBe(0)

    const missingWebCredentials = runIosReleaseVerifier(validInfo, {
      ...validEntitlements,
      "com.apple.developer.associated-domains": ["applinks:auth.alook.ai"],
    })
    expect(missingWebCredentials.status).not.toBe(0)
    expect(missingWebCredentials.stderr).toContain("Actual signed entitlements:")
    expect(missingWebCredentials.stderr).toContain('"com.apple.developer.associated-domains": ["applinks:auth.alook.ai"]')
    expect(missingWebCredentials.stderr).toContain("Actual Info.plist CFBundleURLTypes:")

    const { "com.apple.developer.associated-domains": _omitted, ...withoutDomains } =
      validEntitlements
    const missingKey = runIosReleaseVerifier(validInfo, withoutDomains)
    expect(missingKey.status).not.toBe(0)
    expect(missingKey.stderr).toContain("Actual signed entitlements:")
    expect(missingKey.stderr).toContain("KeyError")
  })
})

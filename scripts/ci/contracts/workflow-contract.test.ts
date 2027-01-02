import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { matchesGlob, resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { collectMatchingFiles } from "./ast-scan-helpers"
import { loadScopeManifest, matchedCiContractTests } from "../runners/changed-scopes.mjs"
import { resolvePlaywrightVersion } from "../runners/e2e-shards.mjs"
import { filterPlanGroupTasks, stripPlanGroupArgs } from "../runners/run-turbo.mjs"
import { WEB_TYPECHECK_SHARDS } from "../runners/run-web-typecheck.mjs"
import {
  ALL_LANGUAGES,
  ALL_LANGUAGES_JSON,
  buildCanonicalSubsetMap,
} from "../runners/select-codeql-languages.mjs"
import { parseBumpArgs } from "../../bump-version-lib.mjs"
import {
  APP_RELEASE_GATE_CHECKS,
  CI_CHECK_PREFIXES,
  RELEASE_GATE_PROFILES,
  REQUIRED_RELEASE_UPGRADE_CHECKS,
} from "../runners/verify-release-upgrade-gate.mjs"

const workflowRoot = resolve(import.meta.dirname, "../../../.github/workflows")
const repositoryRoot = resolve(import.meta.dirname, "../../..")
const knipRequire = createRequire(realpathSync(resolve(repositoryRoot, "src/web/node_modules/knip/package.json")))
const sharedYaml = knipRequire("yaml") as {
  parse: (source: string, options?: { uniqueKeys?: boolean }) => any
}

function normalizeWorkflow(text: string): string {
  return text.replace(/\r\n/g, "\n")
}

function expectContainsAll(text: string, snippets: readonly string[], label?: string): void {
  for (const snippet of snippets) {
    expect(text, label ? `${label}: ${snippet}` : snippet).toContain(snippet)
  }
}

function expectContainsNone(text: string, snippets: readonly string[], label?: string): void {
  for (const snippet of snippets) {
    expect(text, label ? `${label}: ${snippet}` : snippet).not.toContain(snippet)
  }
}

const ciWorkflow = normalizeWorkflow(readFileSync(resolve(workflowRoot, "ci.yml"), "utf8"))

it("pins every external workflow action to a full commit SHA", () => {
  for (const filename of readdirSync(workflowRoot).filter(name => /\.ya?ml$/.test(name))) {
    const text = readFileSync(resolve(workflowRoot, filename), "utf8")
    const actions = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map(match => match[1])
    for (const action of actions.filter(action => !action.startsWith("./"))) {
      expect(action, `${filename}:${action}`).toMatch(/^[A-Za-z0-9_./-]+@[a-f0-9]{40}$/)
    }
  }
})
const workflow = ciWorkflow
const dependabotConfig = normalizeWorkflow(
  readFileSync(resolve(repositoryRoot, ".github/dependabot.yml"), "utf8"),
)
const changeScopeManifest = JSON.parse(
  readFileSync(resolve(repositoryRoot, "scripts/ci/change-scope-manifest.json"), "utf8"),
) as { ui: { contracts: { resizable_panels: string[] } } }
const legacyUiWorkflowPath = resolve(workflowRoot, "e2e-ui.yml")
const playwrightConfig = readFileSync(
  resolve(import.meta.dirname, "../../../src/web/playwright.config.ts"),
  "utf8",
)
type WorkerModuleContract = {
  name: string
  packageJson: {
    scripts: Record<string, string>
    devDependencies: Record<string, string>
  }
  nodeConfig: string
  runtimeConfig: string
  workspaceConfig: string
  wranglerConfig: string
}

const directWorkerModules = ["ws-do", "email-worker", "queue-worker", "web", "api"].map((name): WorkerModuleContract => {
  const moduleRoot = resolve(import.meta.dirname, `../../../src/${name}`)
  return {
    name,
    packageJson: JSON.parse(readFileSync(resolve(moduleRoot, "package.json"), "utf8")),
    nodeConfig: readFileSync(resolve(moduleRoot, "vitest.config.mts"), "utf8"),
    runtimeConfig: readFileSync(resolve(moduleRoot, "vitest.runtime.config.mts"), "utf8"),
    workspaceConfig: readFileSync(resolve(moduleRoot, "vitest.workspace.config.mts"), "utf8"),
    wranglerConfig: readFileSync(resolve(moduleRoot, "wrangler.toml"), "utf8"),
  }
})
const rootVitestConfig = readFileSync(
  resolve(import.meta.dirname, "../../../vitest.config.mts"),
  "utf8",
)
const daemonVitestConfig = readFileSync(
  resolve(import.meta.dirname, "../../../src/daemon/vitest.config.mts"),
  "utf8",
)
const rootPackageJson = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../package.json"), "utf8"),
) as {
  scripts: Record<string, string>
  devDependencies: Record<string, string>
}
const autoTagReleaseWorkflow = normalizeWorkflow(
  readFileSync(resolve(workflowRoot, "auto-tag-release.yml"), "utf8"),
)
const desktopReleaseWorkflow = normalizeWorkflow(readFileSync(resolve(workflowRoot, "desktop-release.yml"), "utf8"))
const desktopReleaseArtifacts = readFileSync(
  resolve(repositoryRoot, "scripts/ci/release/desktop-release-artifacts.mjs"),
  "utf8",
)
const desktopMacVerifier = readFileSync(
  resolve(repositoryRoot, "scripts/ci/release/verify-desktop-macos.sh"),
  "utf8",
)
const desktopWindowsVerifier = readFileSync(
  resolve(repositoryRoot, "scripts/ci/release/verify-desktop-windows.ps1"),
  "utf8",
)
const desktopWindowsPrepare = readFileSync(
  resolve(repositoryRoot, "scripts/ci/release/prepare-desktop-windows-signing.ps1"),
  "utf8",
)
const desktopWindowsSigner = readFileSync(
  resolve(repositoryRoot, "scripts/ci/release/sign-desktop-windows.ps1"),
  "utf8",
)
const desktopWindowsHelpers = readFileSync(
  resolve(repositoryRoot, "scripts/ci/release/windows-signing-helpers.ps1"),
  "utf8",
)
const mobileReleaseWorkflowPath = resolve(workflowRoot, "mobile-release.yml")
const mobileReleaseWorkflow = normalizeWorkflow(readFileSync(mobileReleaseWorkflowPath, "utf8"))
const desktopConfig = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../src/desktop/src-tauri/tauri.conf.json"), "utf8"),
) as {
  build?: { devUrl?: string; frontendDist?: string }
  app?: {
    macOSPrivateApi?: boolean
    windows?: Array<{ label?: string; dragDropEnabled?: boolean }>
    security?: { csp?: string | null; capabilities?: Array<string | Record<string, unknown>> }
  }
  bundle?: { createUpdaterArtifacts?: boolean | string; windows?: Record<string, unknown> }
  plugins?: {
    updater?: {
      endpoints?: string[]
      allowDowngrades?: boolean
      requireSignedVersion?: boolean
    }
  }
}
type ExternalLinksCapability = {
  identifier: string
  windows: string[]
  platforms: string[]
  local: boolean
  remote: { urls: string[] }
  permissions: Array<{
    identifier: string
    allow?: Array<{ url: string }>
  }>
}
const externalLinksCapability = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../src/desktop/src-tauri/capabilities/external-links.json"),
    "utf8",
  ),
) as ExternalLinksCapability
const desktopMacConfig = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../src/desktop/src-tauri/tauri.macos.conf.json"), "utf8"),
) as {
  bundle?: {
    macOS?: {
      entitlements?: string
      hardenedRuntime?: boolean
      infoPlist?: string
      minimumSystemVersion?: string
      signingIdentity?: string
    }
  }
}
const desktopLinuxConfig = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../src/desktop/src-tauri/tauri.linux.conf.json"), "utf8"),
) as {
  bundle?: {
    targets?: string[] | string
    linux?: {
      deb?: { recommends?: string[] }
      rpm?: { recommends?: string[] }
    }
  }
}
const desktopWindowsConfig = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../src/desktop/src-tauri/tauri.windows.conf.json"), "utf8"),
) as {
  bundle?: {
    targets?: string[] | string
    windows?: {
      allowDowngrades?: boolean
      nsis?: { installerHooks?: string }
    }
  }
}
const desktopWindowsHooks = readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/windows/hooks.nsh"),
  "utf8",
)
const desktopIosConfig = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../src/desktop/src-tauri/tauri.ios.conf.json"), "utf8"),
) as { identifier?: string }
const desktopAndroidConfig = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../src/desktop/src-tauri/tauri.android.conf.json"), "utf8"),
) as { identifier?: string }
const androidGradle = readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/gen/android/app/build.gradle.kts"),
  "utf8",
)
const androidMainActivity = readFileSync(
  resolve(
    import.meta.dirname,
    "../../../src/desktop/src-tauri/gen/android/app/src/main/java/ai/alook/android/MainActivity.kt",
  ),
  "utf8",
)
const iosExportOptions = readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/gen/apple/ExportOptions.plist"),
  "utf8",
)
const iosProject = readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/gen/apple/project.yml"),
  "utf8",
)
const iosPodfile = readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/gen/apple/Podfile"),
  "utf8",
)
const nativeOauthMainAasaRoute = readFileSync(
  resolve(import.meta.dirname, "../../../src/web/src/app/.well-known/apple-app-site-association/route.ts"),
  "utf8",
)
const nativeOauthMainAssetLinksRoute = readFileSync(
  resolve(import.meta.dirname, "../../../src/web/src/app/.well-known/assetlinks.json/route.ts"),
  "utf8",
)
const nativeOauthAuthWorker = readFileSync(
  resolve(import.meta.dirname, "../../../src/web/auth/index.ts"),
  "utf8",
)
const nativeOauthAuthConfig = readFileSync(
  resolve(import.meta.dirname, "../../../src/web/auth/wrangler.toml"),
  "utf8",
)
const nativeOauthWebConfig = readFileSync(
  resolve(import.meta.dirname, "../../../src/web/wrangler.toml"),
  "utf8",
)
const nativeOauthContract = readFileSync(
  resolve(import.meta.dirname, "../../../src/api/src/services/native-oauth.ts"),
  "utf8",
)
const nativeOauthWebRuntime = readFileSync(
  resolve(import.meta.dirname, "../../../src/web/src/lib/worker-runtime.ts"),
  "utf8",
)
const desktopEntitlementsPath = resolve(
  import.meta.dirname,
  "../../../src/desktop/src-tauri/entitlements.plist",
)
const desktopBuildScript = readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/scripts/build.sh"),
  "utf8",
)
const desktopCargoManifest = readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/Cargo.toml"),
  "utf8",
)
const desktopRustEntry = readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/src/lib.rs"),
  "utf8",
)
type DesktopCapability = {
  identifier: string
  windows?: string[]
  platforms?: string[]
  local?: boolean
  remote?: { urls?: string[] }
  permissions: string[]
}
const desktopCapability = JSON.parse(readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/capabilities/desktop.json"),
  "utf8",
)) as DesktopCapability
const desktopDevConfig = JSON.parse(readFileSync(
  resolve(import.meta.dirname, "../../../src/desktop/src-tauri/tauri.dev.conf.json"),
  "utf8",
)) as {
  app: { security: { capabilities: Array<string | DesktopCapability | ExternalLinksCapability> } }
}
const bumpScript = readFileSync(resolve(import.meta.dirname, "../../bump-version.mjs"), "utf8")
const desktopUpdateRoute = readFileSync(
  resolve(import.meta.dirname, "../../../src/api/src/routes/releases.ts"),
  "utf8",
)
const releaseManifestLib = readFileSync(
  resolve(import.meta.dirname, "../../../src/shared/src/lib/release-manifest.ts"),
  "utf8",
)
const githubReleasesLib = readFileSync(
  resolve(import.meta.dirname, "../../../src/web/src/lib/github-releases.ts"),
  "utf8",
)
const syncReleasesWorkflow = normalizeWorkflow(
  readFileSync(resolve(workflowRoot, "sync-releases.yml"), "utf8"),
)
const publishWorkflows = ["publish-app.yml", "publish-daemon.yml", "publish-sdk.yml"]
  .map((name) => normalizeWorkflow(readFileSync(resolve(workflowRoot, name), "utf8")))
const publishDaemonWorkflow = normalizeWorkflow(
  readFileSync(resolve(workflowRoot, "publish-daemon.yml"), "utf8"),
)
const agentDriverPackage = JSON.parse(
  readFileSync(resolve(repositoryRoot, "src/daemon/agent-driver/package.json"), "utf8"),
) as {
  private?: boolean
  publishConfig?: unknown
  scripts: Record<string, string>
  devDependencies: Record<string, string>
}
const daemonPackage = JSON.parse(
  readFileSync(resolve(repositoryRoot, "src/daemon/package.json"), "utf8"),
) as {
  scripts: Record<string, string>
  devDependencies?: Record<string, string>
}
const workspaceManifest = readFileSync(resolve(repositoryRoot, "pnpm-workspace.yaml"), "utf8")
const appPackedArtifactScript = readFileSync(
  resolve(repositoryRoot, "src/app/scripts/app-packed-artifact.mjs"),
  "utf8",
)
const packedArtifactVerifier = readFileSync(
  resolve(repositoryRoot, "src/app/scripts/verify-packed-artifact.mjs"),
  "utf8",
)

function ciJob(name: string): string {
  const start = ciWorkflow.indexOf(`\n  ${name}:\n`)
  if (start < 0) throw new Error(`missing CI job: ${name}`)
  const next = ciWorkflow.slice(start + 1).search(/\n  [a-z][a-z0-9-]*:\n/)
  return next < 0 ? ciWorkflow.slice(start) : ciWorkflow.slice(start, start + 1 + next)
}

const windowsTestJobs = ["test-windows-agent-driver", "test-windows-daemon", "test-windows"]

describe("E2E UI workflow", () => {
  it("uses one exact Node release for shared build production and verification", () => {
    const nodeVersion = (job: string) => ciJob(job).match(/^\s*node-version:\s*["']?([^"'\s]+)["']?\s*$/m)?.[1]
    const version = nodeVersion("ui-e2e-build")
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    const verifiers = [...ciWorkflow.matchAll(/^  ([a-z][a-z0-9-]*):$/gm)]
      .map(match => match[1])
      .filter(job => ciJob(job).includes("e2e-build-artifact.mjs verify"))
    expect(verifiers.length).toBeGreaterThan(0)
    for (const job of verifiers) expect(nodeVersion(job), job).toBe(version)
  })

  it("isolates resizable-panels upgrades after adopting the latest compatible release", () => {
    expect(dependabotConfig).toMatch(/^[ ]{6}resizable-panels:\n[ ]{8}patterns:\n[ ]{10}- "react-resizable-panels"$/m)
    expect(dependabotConfig).toMatch(/^[ ]{8}exclude-patterns:[\s\S]*?^[ ]{10}- "react-resizable-panels"$/m)
    expect(dependabotConfig).not.toMatch(/^[ ]{6}- dependency-name: "react-resizable-panels"$/m)
  })

  function dependabotUpdateBlock(ecosystem: string): string {
    const marker = `  - package-ecosystem: "${ecosystem}"`
    const start = dependabotConfig.indexOf(marker)
    expect(start, ecosystem).toBeGreaterThan(-1)
    const rest = dependabotConfig.slice(start + marker.length)
    const next = rest.search(/^  - package-ecosystem: /m)
    return next === -1 ? dependabotConfig.slice(start) : dependabotConfig.slice(start, start + marker.length + next)
  }

  it("isolates Next.js and Tauri JS npm groups with sufficient PR limit headroom", () => {
    const npmBlock = dependabotUpdateBlock("npm")
    const limitMatch = npmBlock.match(/^[ ]{4}open-pull-requests-limit: (\d+)$/m)
    expect(limitMatch).not.toBeNull()
    expect(Number(limitMatch![1])).toBeGreaterThanOrEqual(6)

    expect(npmBlock).toMatch(
      /^[ ]{6}nextjs:\n[ ]{8}patterns:\n[ ]{10}- "next"\n[ ]{10}- "@next\/\*"\n[ ]{10}- "eslint-config-next"$/m,
    )
    expect(npmBlock).toMatch(/^[ ]{6}tauri-js:\n[ ]{8}patterns:\n[ ]{10}- "@tauri-apps\/\*"$/m)

    const excludeMatch = npmBlock.match(
      /^[ ]{6}dependencies:\n[ ]{8}patterns:\n[ ]{10}- "\*"\n[ ]{8}exclude-patterns:\n((?:[ ]{10}- "[^"]+"\n)+)/m,
    )
    expect(excludeMatch).not.toBeNull()
    const excludedPatterns = [...excludeMatch![1].matchAll(/^[ ]{10}- "([^"]+)"$/gm)].map(match => match[1])
    for (const pattern of ["next", "@next/*", "eslint-config-next", "@tauri-apps/*"]) {
      expect(excludedPatterns).toContain(pattern)
    }
    expect(excludedPatterns).not.toContain("@opennextjs/*")

    expect(npmBlock).toContain('dependency-name: "*"')
    expect(npmBlock).toContain('update-types: ["version-update:semver-major"]')
  })

  it("enables weekly grouped Cargo Dependabot updates for desktop Tauri without majors", () => {
    const cargoBlock = dependabotUpdateBlock("cargo")
    expect(cargoBlock).toContain('package-ecosystem: "cargo"')
    expect(cargoBlock).toContain('directory: "/src/desktop/src-tauri"')
    expect(cargoBlock).toContain('interval: "weekly"')
    expect(cargoBlock).toContain('open-pull-requests-limit: 5')
    expect(cargoBlock).toContain('target-branch: "main"')
    expect(cargoBlock).toContain('prefix: "chore(deps):"')
    expect(cargoBlock).toMatch(/^[ ]{6}tauri:\n[ ]{8}patterns:\n[ ]{10}- "tauri"\n[ ]{10}- "tauri-\*"$/m)
    expect(cargoBlock).toMatch(/^[ ]{6}dependencies:\n[ ]{8}patterns:\n[ ]{10}- "\*"\n[ ]{8}exclude-patterns:\n[ ]{10}- "tauri"\n[ ]{10}- "tauri-\*"$/m)
    expect(cargoBlock).toContain('dependency-name: "*"')
    expect(cargoBlock).toContain('update-types: ["version-update:semver-major"]')
  })

  it("enables weekly grouped Android Gradle Dependabot updates across gen/android, app, and plugins with Google Maven resolution", () => {
    const gradleBlock = dependabotUpdateBlock("gradle")
    expect(gradleBlock).toContain('package-ecosystem: "gradle"')
    expect(gradleBlock).toContain('interval: "weekly"')
    expect(gradleBlock).toContain('open-pull-requests-limit: 5')
    expect(gradleBlock).toContain('target-branch: "main"')
    expect(gradleBlock).toContain('prefix: "chore(deps):"')
    expect(gradleBlock).toMatch(/^[ ]{6}dependencies:\n[ ]{8}patterns:\n[ ]{10}- "\*"$/m)
    expect(gradleBlock).toContain('dependency-name: "*"')
    expect(gradleBlock).toContain('update-types: ["version-update:semver-major"]')

    const pluginsDir = resolve(repositoryRoot, "src/desktop/src-tauri/plugins")
    const pluginGradleDirs = readdirSync(pluginsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && existsSync(resolve(pluginsDir, entry.name, "android/build.gradle.kts")))
      .map(entry => `/src/desktop/src-tauri/plugins/${entry.name}/android`)
      .sort()
    expect(pluginGradleDirs.length).toBeGreaterThan(0)

    const expectedDirs = [
      "/src/desktop/src-tauri/gen/android",
      "/src/desktop/src-tauri/gen/android/app",
      ...pluginGradleDirs,
    ]
    const directoriesMatch = gradleBlock.match(/^    directories:\n((?:      - "[^"]+"\n)+)/m)
    expect(directoriesMatch).not.toBeNull()
    const dirLines = [...directoriesMatch![1].matchAll(/^[ ]{6}- "([^"]+)"$/gm)].map(match => match[1])
    expect(dirLines).toEqual(expectedDirs)

    for (const dir of expectedDirs) {
      const buildFilePath = resolve(repositoryRoot, dir.slice(1), "build.gradle.kts")
      expect(existsSync(buildFilePath), dir).toBe(true)
      const buildFile = normalizeWorkflow(readFileSync(buildFilePath, "utf8"))
      expect(buildFile, dir).toMatch(/repositories\s*\{[\s\S]*?\bgoogle\(\)[\s\S]*?\bmavenCentral\(\)[\s\S]*?\}/)
    }
  })

  it("keeps narrow version-pinned Dependabot ignores and ignores generated storybook.lock", () => {
    const knipRequire = createRequire(realpathSync(resolve(repositoryRoot, "src/web/node_modules/knip/package.json")))
    const yaml = knipRequire("yaml") as {
      parse: (source: string, options?: { uniqueKeys?: boolean }) => {
        version: number
        updates: Array<{
          "package-ecosystem": string
          ignore?: Array<{ "dependency-name": string; "update-types"?: string[]; versions?: string[] }>
        }>
      }
    }
    const parsed = yaml.parse(dependabotConfig, { uniqueKeys: true })
    expect(parsed.version).toBe(2)

    const ignoresByEcosystem = (ecosystem: string) => {
      const entry = parsed.updates.find((update) => update["package-ecosystem"] === ecosystem)
      expect(entry, ecosystem).toBeDefined()
      return entry!.ignore ?? []
    }

    const npmIgnores = ignoresByEcosystem("npm")
    const gradleIgnores = ignoresByEcosystem("gradle")
    for (const [ecosystem, list] of [["npm", npmIgnores], ["gradle", gradleIgnores]] as const) {
      for (const rule of list) {
        if (rule["dependency-name"] === "*") continue
        expect(
          Array.isArray(rule.versions) && rule.versions.length > 0,
          `${ecosystem}:${rule["dependency-name"]} must have an explicit versions bound`,
        ).toBe(true)
      }
    }

    expect(npmIgnores).toEqual(
      expect.arrayContaining([
        { "dependency-name": "*", "update-types": ["version-update:semver-major"] },
        { "dependency-name": "@tiptap/*", versions: ["3.35.2", "3.35.3"] },
        { "dependency-name": "@tanstack/react-virtual", versions: [">=3.14.29, <3.16.0"] },
        { "dependency-name": "@playwright/*", versions: ["1.66.x"] },
        { "dependency-name": "playwright", versions: ["1.66.x"] },
        { "dependency-name": "playwright-core", versions: ["1.66.x"] },
      ]),
    )
    expect(gradleIgnores).toEqual(
      expect.arrayContaining([
        { "dependency-name": "*", "update-types": ["version-update:semver-major"] },
        { "dependency-name": "androidx.core:core-ktx", versions: [">=1.19.0"] },
      ]),
    )

    const gitignoreLines = normalizeWorkflow(readFileSync(resolve(repositoryRoot, ".gitignore"), "utf8"))
      .split("\n")
      .map((line) => line.trim())
    expect(gitignoreLines).toContain("src/storybook/.storybook/storybook.lock")
  })

  it("keeps local Tauri plugins with links as Cargo workspace members with explicit build scripts", () => {
    const pluginsDir = resolve(repositoryRoot, "src/desktop/src-tauri/plugins")
    const pluginDirs = readdirSync(pluginsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    expect(pluginDirs.length).toBeGreaterThan(0)

    const workspaceStart = desktopCargoManifest.search(/^\[workspace\]\r?$/m)
    expect(workspaceStart).toBeGreaterThan(-1)
    const afterWorkspaceHeader = desktopCargoManifest.slice(workspaceStart).replace(/^\[workspace\]\r?\n/, "")
    const nextSectionOffset = afterWorkspaceHeader.search(/^\[/m)
    const workspaceSection = nextSectionOffset === -1 ? afterWorkspaceHeader : afterWorkspaceHeader.slice(0, nextSectionOffset)
    expect(workspaceSection).toMatch(/^default-members = \["\."\]$/m)

    for (const dirName of pluginDirs) {
      const manifestPath = resolve(pluginsDir, dirName, "Cargo.toml")
      if (!existsSync(manifestPath)) continue
      const manifest = normalizeWorkflow(readFileSync(manifestPath, "utf8"))
      if (!/^links\s*=/m.test(manifest)) continue
      expect(existsSync(resolve(pluginsDir, dirName, "build.rs")), dirName).toBe(true)
      expect(manifest, dirName).toMatch(/^build = "build\.rs"$/m)
      expect(workspaceSection, dirName).toContain(`"plugins/${dirName}"`)
    }
  })


  it("keeps selected browser runs read-only without a separate main history", () => {
    expect(workflow).toContain("actions: read")
    expect(workflow).not.toMatch(/^  pull_request_target:/m)
    expect(workflow).not.toContain("e2e-timing-history")
    for (const job of ["e2e-ui", "ui-e2e-gate"]) {
      expect(ciJob(job)).toContain("run_ui_e2e == 'true'")
      expect(ciJob(job)).not.toContain("github.event_name != 'push'")
    }
  })

  it("keeps failure diagnostics best-effort and merge inputs strict", () => {
    expectContainsAll(workflow, [
      "src/web/e2e-service-logs/",
      "continue-on-error: true",
      "if-no-files-found: ignore",
      "retention-days: 7",
      "name: blob-report-${{ github.run_id }}-${{ matrix.shard }}",
      "pattern: blob-report-${{ github.run_id }}-*",
      "overwrite: true",
      "merge-multiple: false",
      "actions: read",
      "verify-artifacts",
      "verify-merged",
      "--reporter html,json",
    ])
    expect(workflow).not.toContain("playwright-merge-runtime")
    expect(workflow).not.toMatch(/^  merge-reports:/m)
    expect(ciJob("e2e-ui").match(/pnpm install --filter \. --filter @alook\/web\.\.\. --filter @alook\/ws-do\.\.\. --filter @alook\/queue-worker\.\.\. --filter @alook\/api\.\.\. --filter @alook\/ui-perf-check\.\.\. --frozen-lockfile/g)).toHaveLength(1)
    expectContainsNone(ciJob("ui-e2e-gate"), ["pnpm install", "playwright@${{ needs.scope.outputs.playwright_version }}"])
    expectContainsAll(ciJob("ui-e2e-gate"), [
      "pw-merge-cli-${{ runner.os }}-${{ runner.arch }}-${{ needs.scope.outputs.playwright_version }}",
      "PLAYWRIGHT_VERSION: ${{ needs.scope.outputs.playwright_version }}",
      '"playwright@${PLAYWRIGHT_VERSION}"',
    ])
    expect(ciJob("e2e-ui").match(/continue-on-error: true/g)).toHaveLength(1)
  })

  it("reports shard failures directly to GitHub Checks", () => {
    expect(playwrightConfig).toContain('[["blob"], ["github"], ["list"]]')
  })

  it("does not install Bun for Node-only browser tests", () => {
    expect(ciJob("e2e-ui")).not.toContain("oven-sh/setup-bun")
    expect(ciJob("ui-e2e-gate")).not.toContain("oven-sh/setup-bun")
  })

  it("runs browser jobs natively on ubuntu-latest with lockfile-keyed Chromium cache and zero MCR container pulls", () => {
    expect(workflow).toContain('SKIP_INSTALL_SIMPLE_GIT_HOOKS: "1"')
    expectContainsNone(workflow, ["container:", "options: --init --ipc=host --user 1001"])
    expect(ciJob("scope")).toContain("playwright_version: ${{ steps.scope.outputs.playwright_version }}")
    for (const job of ["e2e-ui", "ui-perf-budget", "storybook-audit"]) {
      const def = ciJob(job)
      expectContainsAll(def, [
        "runs-on: ubuntu-latest",
        "path: ~/.cache/ms-playwright",
        "key: playwright-chromium-${{ runner.os }}-${{ runner.arch }}-${{ needs.scope.outputs.playwright_version }}",
        "steps.playwright-cache.outputs.cache-hit != 'true'",
        "playwright install chromium",
      ], job)
      expect(def, job).not.toContain("playwright install-deps")
    }
    expect(ciJob("blog-build")).not.toContain("ms-playwright")
    expect(ciJob("ui-e2e-build")).not.toContain("ms-playwright")
  })

  it("builds one exact-head static export artifact, pre-seeds E2E auth once, and makes every shard verify it without fallback", () => {
    const producer = ciJob("ui-e2e-build")
    const shard = ciJob("e2e-ui")
    const gate = ciJob("ui-e2e-gate")
    const devVars = "node scripts/ci/runners/write-ui-fixture-env.mjs"

    expectContainsAll(producer, [
      "runs-on: ubuntu-latest",
      "NEXT_PUBLIC_WS_DO_PORT: \"3000\"",
      devVars,
      "run_worker_build == 'true'",
      "ALOOK_CI_SKIP_NEXT_TYPECHECK: ${{ needs.scope.outputs.run_static_checks == 'true' && '1' || '0' }}",
      'node scripts/ci/runners/run-turbo.mjs run "@alook/web#build" --no-cache &',
      'node scripts/ci/runners/run-turbo.mjs run "@alook/web#build:blog" --no-cache &',
      "pnpm run db:reset > /dev/null",
      "db_reset_pid=$!",
      '"@alook/web#build:blog"',
      "pnpm --filter @alook/web exec tsx scripts/preseed-e2e-auth.ts",
      "e2e-build-artifact.mjs create",
      "name: ${{ steps.artifact_identity.outputs.artifact_name }}",
      "ui-e2e-build-manifest.json",
      "ui-e2e-build.tar.zst",
      "ui-e2e-d1-state.tar.zst",
      "ui-e2e-d1-state.sha256",
      "compression-level: 0",
      "include-hidden-files: true",
      "--directory .ci/ui-e2e-build",
    ])
    expect(producer.indexOf("preseed-e2e-auth.ts")).toBeLessThan(producer.indexOf("ui-e2e-d1-state.tar.zst"))

    expectContainsAll(shard, [
      devVars,
      "needs: [scope, ui-e2e-build]",
      "actions/download-artifact",
      "e2e-build-artifact.mjs verify",
      "sha256sum -c .ci/ui-e2e-build/ui-e2e-d1-state.sha256",
      'ALOOK_E2E_PREBUILT: "1"',
      'ALOOK_E2E_PREBUILT_DB: "1"',
    ])
    expectContainsNone(shard, ["opennextjs-cloudflare build", "pnpm --filter @alook/web build:blog"])
    expect(shard.indexOf("e2e-build-artifact.mjs verify"))
      .toBeLessThan(shard.indexOf("run-e2e-parallel-stacks.mjs"))

    expectContainsAll(gate, [
      "needs: [scope, ui-e2e-build, desktop-web-bundles, e2e-ui, e2e-ui-mobile-webkit, update-gate, ui-perf-budget]",
      '{"name":"ui-e2e-build"',
      '{"name":"desktop-web-bundles","expected":'
        + "${{ needs.scope.outputs.run_rust == 'true' || needs.scope.outputs.run_update_gate == 'true' }},"
        + '"result":"${{ needs.desktop-web-bundles.result }}"}',
      '{"name":"e2e-ui-mobile-webkit","expected":'
        + "${{ needs.scope.outputs.run_ui_e2e == 'true' }},"
        + '"result":"${{ needs.e2e-ui-mobile-webkit.result }}"}',
    ])
  })

  it("runs Mobile WebKit real-touch core stability gate reusing exact-head build artifacts and WebKit cache", () => {
    const mobileWebkit = ciJob("e2e-ui-mobile-webkit")
    const gate = ciJob("ui-e2e-gate")

    expectContainsAll(mobileWebkit, [
      "needs: [scope, ui-e2e-build]",
      "if: needs.scope.outputs.run_ui_e2e == 'true'",
      "runs-on: ubuntu-latest",
      "path: ~/.cache/ms-playwright",
      "key: playwright-webkit-${{ runner.os }}-${{ runner.arch }}-${{ needs.scope.outputs.playwright_version }}",
      "playwright install-deps webkit",
      "playwright install webkit",
      "e2e-build-artifact.mjs verify",
      'ALOOK_E2E_PREBUILT: "1"',
      'ALOOK_E2E_PREBUILT_DB: "1"',
      "playwright test -c playwright.mobile-webkit.config.ts",
    ])
    const mobileWebkitDepsStep = mobileWebkit.match(
      /- name: Install Playwright WebKit system dependencies\n[\s\S]*?(?=\n      - |\n  [a-z]|$)/,
    )?.[0]
    expect(mobileWebkitDepsStep).toBeDefined()
    expectContainsAll(mobileWebkitDepsStep!, [
      "/etc/systemd/resolved.conf.d/ubuntu-ci.conf",
      "trap 'sudo rm -f /etc/systemd/resolved.conf.d/ubuntu-ci.conf; sudo systemctl restart systemd-resolved' EXIT",
      "/etc/apt/apt-mirrors.txt",
    ])
    expect(mobileWebkitDepsStep!.indexOf("/etc/apt/apt-mirrors.txt")).toBeLessThan(
      mobileWebkitDepsStep!.indexOf("playwright install-deps webkit"),
    )
    expect(mobileWebkit).not.toContain("oven-sh/setup-bun")
    expect(gate).toContain('{"name":"e2e-ui-mobile-webkit","expected":${{ needs.scope.outputs.run_ui_e2e == \'true\' }},"result":"${{ needs.e2e-ui-mobile-webkit.result }}"}')
  })

  it("enforces production UI performance structural ratchet budgets with pre-seeded D1 snapshot caching", () => {
    const scope = ciJob("scope")
    const perfJob = ciJob("ui-perf-budget")
    const gate = ciJob("ui-e2e-gate")

    expect(scope).toContain("run_ui_perf_budget: ${{ steps.scope.outputs.run_ui_perf_budget }}")
    expectContainsAll(perfJob, [
      "needs.scope.outputs.run_ui_perf_budget == 'true'",
      "runs-on: ubuntu-latest",
      "needs: [scope, ui-e2e-build]",
      "node scripts/ui-perf-check/seed-cache.mjs hash",
      "path: .ci/ui-perf-seed-cache",
      "ALOOK_UI_PERF_SEED_CACHE_DIR: .ci/ui-perf-seed-cache",
      "e2e-build-artifact.mjs verify",
      'ALOOK_E2E_PREBUILT: "1"',
      "pnpm --filter @alook/web perf:ui:ci",
    ])
    expect(perfJob).not.toContain("opennextjs-cloudflare build")
    expect(gate).toContain('{"name":"ui-perf-budget","expected":${{ needs.scope.outputs.run_ui_perf_budget == \'true\' }},"result":"${{ needs.ui-perf-budget.result }}"}')
  })

  it("gates isolated resizable-panels upgrades inside e2e-ui without a duplicate standalone runner", () => {
    const gate = ciJob("ui-e2e-gate")

    expect(changeScopeManifest.ui.contracts.resizable_panels).toEqual([
      "53-mobile-inbox-surface.spec.ts",
    ])
    expect(workflow).not.toContain("\n  resizable-panels-compat:\n")
    expect(gate).not.toContain('{"name":"resizable-panels-compat"')
    expect(gate).toContain("needs.scope.outputs.run_ui_e2e == 'true'")
    expect(gate).toContain("needs.scope.outputs.run_update_gate == 'true'")
  })

  it("pins partial reruns to the successful producer's artifact identity", () => {
    const producer = ciJob("ui-e2e-build")
    const shard = ciJob("e2e-ui")

    expect(producer).toContain("artifact_name: ${{ steps.artifact_identity.outputs.artifact_name }}")
    expect(producer).toContain("artifact_attempt: ${{ steps.artifact_identity.outputs.artifact_attempt }}")
    expect(producer).toContain('artifact_name=ui-e2e-build-%s-%s\\n')
    expect(producer).toContain('--attempt "${{ steps.artifact_identity.outputs.artifact_attempt }}"')
    expect(producer).toContain("name: ${{ steps.artifact_identity.outputs.artifact_name }}")

    expect(shard).toContain("name: ${{ needs.ui-e2e-build.outputs.artifact_name }}")
    expect(shard).toContain('--attempt "${{ needs.ui-e2e-build.outputs.artifact_attempt }}"')
    expect(shard).not.toContain("name: ui-e2e-build-${{ github.run_id }}-${{ github.run_attempt }}")
  })

  it("executes each balanced shard's exact isolated stacks with uniform timeout and no --shard slicing", () => {
    const shard = ciJob("e2e-ui")
    expect(shard).toContain("timeout-minutes: 14")
    expect(shard).toContain("E2E_SHARD_STACKS: ${{ toJSON(matrix.stacks) }}")
    expect(shard).toContain("node scripts/ci/runners/run-e2e-parallel-stacks.mjs")
    expect(shard).toContain("node scripts/ci/runners/run-e2e-parallel-stacks.mjs --teardown-only")
    expect(shard).not.toContain("--shard=")
    expect(shard).not.toContain("--native-shard")
    expect(shard).not.toContain("55-history-reading-continuity.spec.ts")
  })
})

describe("Bun workflow setup", () => {
  it("normalizes Windows checkout line endings before locating jobs", () => {
    expect(normalizeWorkflow("jobs:\r\n  test-linux:\r\n")).toBe("jobs:\n  test-linux:\n")
  })

  it("installs pinned Bun in every CI job that builds a daemon package fixture", () => {
    const selectedBun = ciJob("static-checks").match(/bun-version: (\d+\.\d+\.\d+)$/m)?.[1]
    expect(selectedBun).toMatch(/^\d+\.\d+\.\d+$/)
    const bunJobs = ["static-checks", "test-linux-unit", "test-linux-runtime", "test-linux-native", ...windowsTestJobs, "app-packed-artifact"]
    expect(ciWorkflow.match(/oven-sh\/setup-bun/g)).toHaveLength(bunJobs.length)
    for (const job of bunJobs) {
      expect(ciJob(job)).toContain("oven-sh/setup-bun")
      expect(ciJob(job).match(/bun-version: (\d+\.\d+\.\d+)$/m)?.[1]).toBe(selectedBun)
    }
    for (const publishWorkflow of publishWorkflows) {
      expect(publishWorkflow).toContain("oven-sh/setup-bun")
      expect(publishWorkflow.match(/bun-version: (\d+\.\d+\.\d+)$/m)?.[1]).toBe(selectedBun)
    }
  })
})

describe("Local package test isolation", () => {
  it("keeps daemon artifact writers serial without flattening ordinary tests", () => {
    const artifactTests = [
      "src/version.packed.test.ts",
      "src/agent-driver-bundle.packed.test.ts",
      "src/cli/daemon-self-update.real.test.ts",
      "src/managed-slot.packed.test.ts",
    ]
    expect(daemonPackage.scripts.test).toBe("pnpm test:unit && pnpm test:packed")
    expect(daemonPackage.scripts["test:unit"]).not.toContain("--no-file-parallelism")
    expect(daemonPackage.scripts["test:packed"]).toContain("--no-file-parallelism")
    for (const testPath of artifactTests) {
      expect(daemonPackage.scripts["test:unit"]).toContain(`--exclude ${testPath}`)
      expect(daemonPackage.scripts["test:packed"]).toContain(testPath)
    }

    const rootTest = rootPackageJson.scripts.test
    const workspaceTests = rootTest.indexOf("scripts/ci/runners/run-turbo.mjs run test")
    const driverTests = rootTest.indexOf("@alook/agent-driver#test")
    const scriptTests = rootTest.indexOf("vitest run --project ci-scripts")
    expect(workspaceTests).toBeGreaterThanOrEqual(0)
    expect(driverTests).toBeGreaterThan(workspaceTests)
    expect(scriptTests).toBeGreaterThan(driverTests)
  })
})

describe("CI workflow graph", () => {
  it("isolates explicit full runs while retaining cancellation of superseded ordinary checks", () => {
    const concurrency = ciWorkflow.slice(ciWorkflow.indexOf("\nconcurrency:\n"), ciWorkflow.indexOf("\njobs:\n"))
    const group = concurrency.split("\n").find((line) => line.trimStart().startsWith("group:"))!
    expect(group).toContain("github.event_name == 'workflow_dispatch'")
    expect(group).toContain("startsWith(github.event.head_commit.message, 'release:')")
    expect(group).toContain("github.run_id")
    expect(concurrency).toContain("cancel-in-progress: true")
  })

  it("keeps approved triggers without a daily schedule", () => {
    expect(ciWorkflow).toMatch(/^  push:/m)
    expect(ciWorkflow).toMatch(/^  pull_request:/m)
    expect(ciWorkflow).toMatch(/^  merge_group:/m)
    expect(ciWorkflow).toMatch(/^  workflow_dispatch:/m)
    expect(ciWorkflow).not.toMatch(/^  schedule:/m)
    expect(existsSync(legacyUiWorkflowPath)).toBe(false)
    expect(ciWorkflow.match(/^  scope:$/gm)).toHaveLength(1)
  })

  it("keeps manual dispatch full by default and guards diagnostic fixtures before scoping", () => {
    const scope = ciJob("scope")
    expect(ciWorkflow).toContain("options: [full, characterization]")
    expect(ciWorkflow).toContain("default: full")
    expect(ciWorkflow).toContain("pull-requests: read")
    expect(scope).toContain('gh api "repos/$GITHUB_REPOSITORY/pulls/$CANDIDATE_PR"')
    expect(scope).toContain("node scripts/ci/runners/characterization-guard.mjs")
    expect(scope).toContain('--ref-name "$GITHUB_REF_NAME"')
    expect(scope).toContain('--candidate-sha "$CANDIDATE_SHA"')
    expect(scope).toContain('--fixture-sha "$FIXTURE_SHA"')
    expect(scope).toContain('--expected-class "$EXPECTED_CLASS"')
    expect(scope).toContain('--diagnostic-only')
    expect(scope).toContain('args+=(--base "$EVENT_SHA" --head "$EVENT_SHA" --force-full)')
    expect(scope).toContain('args+=(--base "$PUSH_BASE_SHA" --head "$EVENT_SHA" --main-smoke)')
    expect(scope).toContain('args+=(--base "$PUSH_BASE_SHA" --head "$EVENT_SHA" --force-full)')
    expect(scope).not.toContain("ref: ${{ inputs.fixture_sha }}")
  })

  it("publishes one auditable plan and validates its envelope in every consumer", () => {
    const scope = ciJob("scope")
    expect(scope).toContain("--plan-file .ci/execution-plan.json")
    expect(scope).toContain("name: execution-plan-${{ github.run_id }}-${{ github.run_attempt }}")
    for (const job of [
      "auth-build", "blog-build", "static-checks", "static-checks-web-lint", "static-checks-web-typecheck",
      "storybook-audit", "test-linux-unit", "test-linux-runtime", "test-linux-native", "test-linux", ...windowsTestJobs,
      "app-packed-artifact",
      "e2e", "desktop-web-bundles", "desktop-rust-linux", "desktop-rust", "desktop-apple", "desktop-ios",
      "desktop-android", "ui-e2e-build", "e2e-ui", "e2e-ui-mobile-webkit", "update-gate", "ui-perf-budget",
      "ci-gate", "ui-e2e-gate",
    ]) {
      const definition = ciJob(job)
      expect(definition, job).toContain("CI_EXECUTION_PLAN_FILE: .ci/execution-plan.json")
      expect(definition, job).toContain("CI_PLAN_HASH: ${{ needs.scope.outputs.plan_hash }}")
      expect(definition, job).toContain("node scripts/ci/runners/validate-execution-plan.mjs")
      expect(definition, job).toContain("name: ${{ needs.scope.outputs.plan_artifact_name }}")
      expect(definition.indexOf("- name: Download execution plan")).toBeLessThan(definition.indexOf("- name: Validate execution plan"))
    }
  })

  it("reports project and patch percentages while preserving coverage integrity and upload errors", () => {
    const linux = ciJob("test-linux")
    expect(linux).toContain("CI_EXECUTION_PLAN")
    expect(linux).toContain("verify-coverage-plan.mjs")
    expect(linux).toContain("coverage-target-manifest.json")
    expect(linux).toContain("coverage/coverage-final.json")
    const coveragePolicy = readFileSync(resolve(repositoryRoot, "codecov.yml"), "utf8")
    expect(coveragePolicy).toMatch(/patch:[\s\S]*informational: true/)
    expect(coveragePolicy).not.toMatch(/target: \d/)
    expect(linux).toContain("fail_ci_if_error: true")
  })

  it("prepares shared services for every selected integration suite", () => {
    const e2e = ciJob("e2e")
    const webCondition = "if: contains(fromJSON(needs.scope.outputs.integration_suites), 'web')"
    const daemonCondition = "if: contains(fromJSON(needs.scope.outputs.integration_suites), 'daemon')"

    expect(e2e).toContain("if: needs.scope.outputs.run_e2e == 'true'")
    expect(e2e).toContain("- name: Create local bindings\n        run:")
    expect(e2e).toContain("cp src/queue-worker/.dev.vars.example src/queue-worker/.dev.vars")
    expect(e2e).toContain("src/api/.dev.vars")
    expect(e2e.match(/ci-e2e-encryption-key-32chars!!/g)).toHaveLength(3)
    expect(e2e).toContain("- name: Restore pristine migrated D1 state cache")
    expect(e2e).toContain("path: .ci/d1-migrated-state")
    expect(e2e).toContain("key: d1-migrated-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('src/web/migrations/**', 'src/api/wrangler.toml', 'package.json', 'pnpm-lock.yaml') }}")
    expect(e2e).toContain("- name: Apply local D1 migrations\n        run: |")
    expect(e2e).toContain("if [[ -d .ci/d1-migrated-state/v3/d1 ]] && find .ci/d1-migrated-state/v3/d1 -name '*.sqlite' -size +0c -print -quit | grep -q .; then")
    expect(e2e).toContain("cp -a .ci/d1-migrated-state src/web/.wrangler/state")
    expect(e2e).toContain('log="${RUNNER_TEMP:-/tmp}/db-migrate.log"')
    expect(e2e).toContain('if pnpm run db:migrate >"$log" 2>&1; then')
    expect(e2e).toContain("cp -a src/web/.wrangler/state .ci/d1-migrated-state")
    expect(e2e).toContain('cat "$log"')
    expect(e2e.indexOf("Restore pristine migrated D1 state cache")).toBeLessThan(
      e2e.indexOf("Apply local D1 migrations"),
    )
    expect(e2e.indexOf("cp -a src/web/.wrangler/state .ci/d1-migrated-state")).toBeLessThan(
      e2e.indexOf("- name: Start dev servers"),
    )
    expect(e2e).toContain("- name: Start dev servers\n        run: |")
    expect(e2e).toContain("- name: Wait for services\n        run: |")
    expect(e2e.indexOf("pnpm --filter @alook/ws-do dev &")).toBeLessThan(
      e2e.indexOf("pnpm --filter @alook/queue-worker dev &"),
    )
    expect(e2e.indexOf("pnpm --filter @alook/queue-worker dev &")).toBeLessThan(
      e2e.indexOf("pnpm --filter @alook/email-worker dev &"),
    )
    expect(e2e.indexOf("pnpm --filter @alook/email-worker dev &")).toBeLessThan(
      e2e.indexOf("pnpm --filter @alook/api dev &"),
    )
    expect(e2e.indexOf("pnpm --filter @alook/api dev &")).toBeLessThan(
      e2e.indexOf("pnpm --filter @alook/web dev &"),
    )
    expect(e2e).not.toContain('pkill -f "wrangler"')
    expect(e2e.match(new RegExp(webCondition.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")))
      .toHaveLength(1)
    expect(e2e.match(new RegExp(daemonCondition.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")))
      .toHaveLength(1)
    expect(e2e).toContain(`${webCondition}\n        run: pnpm test:e2e`)
    expect(e2e).toContain(`${daemonCondition}\n        run: pnpm --filter @alook/daemon run test:integration`)
  })

  it("consolidates static work, shards @alook/web lint and typecheck, and enforces blocking Knip steps", () => {
    const staticChecks = ciJob("static-checks")
    const webLint = ciJob("static-checks-web-lint")
    const webTypecheck = ciJob("static-checks-web-typecheck")
    expect(ciWorkflow).not.toMatch(/^  quality:/m)
    expect(ciWorkflow).not.toMatch(/^  knip:/m)
    expect(ciWorkflow).not.toMatch(/^  build:/m)
    expect(staticChecks.match(/pnpm install --frozen-lockfile/g)).toHaveLength(1)
    expect(staticChecks).not.toMatch(/\bcontinue-on-error\s*:/)
    const knipStep = staticChecks.match(
      /- name: Dead code detection for selected tasks\n[\s\S]*?(?=\n      - |\n  [a-z]|$)/,
    )?.[0]
    expect(knipStep).toBeDefined()
    expect(knipStep).toContain("--plan-group knip_tasks")
    expect(knipStep).not.toMatch(/\bcontinue-on-error\s*:/)
    expect(staticChecks).toContain(
      "--plan-group static_tasks --exclude-task=@alook/web#lint --exclude-task=@alook/web#typecheck",
    )
    expect(staticChecks).toContain("--plan-group build_tasks")
    expect(staticChecks).toContain("--plan-group knip_tasks")
    expect(webLint).toContain("shard: [1, 2, 3, 4]")
    expect(webLint).toContain("node scripts/ci/runners/run-web-lint.mjs --shard \"${{ matrix.shard }}/${{ matrix.total }}\"")
    expect(webTypecheck).toContain(`shard: [${Object.keys(WEB_TYPECHECK_SHARDS).join(", ")}]`)
    expect(webTypecheck).toContain(
      "if: needs.scope.outputs.run_static_checks == 'true' "
        + "&& contains(fromJSON(needs.scope.outputs.static_tasks || '[]'), '@alook/web#typecheck')",
    )
    expect(webTypecheck).toContain("cache: pnpm")
    expect(webTypecheck).toContain("pnpm install --frozen-lockfile")
    expect(webTypecheck).not.toContain("web-nm-v3-")
    expect(webTypecheck).toContain("node scripts/ci/runners/run-web-typecheck.mjs --shard \"${{ matrix.shard }}\"")
    expect(webTypecheck).toContain(
      "if: github.ref == 'refs/heads/main' && steps.tsc-buildinfo-cache.outputs.cache-hit != 'true'",
    )
    expect(webTypecheck.indexOf("Restore TypeScript incremental cache")).toBeGreaterThan(
      webTypecheck.indexOf("pnpm install --frozen-lockfile"),
    )
  })

  it("gates the consolidated jobs under the stable CI Gate", () => {
    const gate = ciJob("ci-gate")
    for (const job of [
      "auth-build", "static-checks", "static-checks-web-lint", "static-checks-web-typecheck",
      "storybook-audit", "test-linux-unit", "test-linux-runtime", "test-linux-native", "test-linux",
      "app-packed-artifact",
    ]) {
      expect(gate).toContain(`- ${job}\n`)
      expect(gate).toContain(`"name":"${job}"`)
    }
    const storybookAudit = ciJob("storybook-audit")
    expect(storybookAudit).toContain("if: needs.scope.outputs.run_storybook_audit == 'true'")
    expect(storybookAudit).toContain("runs-on: ubuntu-latest")
    expect(storybookAudit).toContain("shard: [1, 2]")
    expect(storybookAudit).toContain("timeout-minutes: 15")
    const mainAuditCmd =
      'pnpm --filter @alook/storybook test --shard="${{ matrix.shard }}/${{ matrix.total }}"'
    const pseudoLocaleCmd = "pnpm --filter @alook/storybook test:pseudo-locale"
    expect(storybookAudit).toContain(mainAuditCmd)
    expect(storybookAudit).toContain("if: matrix.shard == 1")
    expect(storybookAudit).toContain(pseudoLocaleCmd)
    expect(storybookAudit.indexOf(pseudoLocaleCmd)).toBeGreaterThan(
      storybookAudit.indexOf(mainAuditCmd),
    )
    expect(storybookAudit.indexOf(pseudoLocaleCmd)).toBeLessThan(
      storybookAudit.indexOf("Upload Storybook audit report"),
    )
    expect(storybookAudit).toContain("storybook-audit-report-${{ github.run_id }}-${{ github.run_attempt }}-shard-${{ matrix.shard }}")
    for (const [job, output] of [
      ["test-windows-agent-driver", "run_windows_agent_driver"],
      ["test-windows-daemon", "run_windows_daemon"],
      ["test-windows", "run_windows_workspace"],
    ]) {
      const expected = `needs.scope.outputs.${output} == 'true'`
      expect(ciJob(job)).toContain(`if: ${expected}\n`)
      expect(gate).toContain(`- ${job}\n`)
      expect(gate).toContain(
        `{"name":"${job}","expected":\${{ ${expected} }},"result":"\${{ needs.${job}.result }}"}`,
      )
    }
    for (const removed of ["quality", "knip", "build", "coverage", "lighthouse"]) {
      expect(gate).not.toContain(`- ${removed}`)
      expect(gate).not.toContain(`"name":"${removed}"`)
    }
    expect(ciWorkflow).not.toMatch(/^  lighthouse:/m)
    expect(ciWorkflow).not.toContain("run_lighthouse")
  })

  it("runs the same strict DB check manually and through the required CI path", () => {
    const dbWorkflow = normalizeWorkflow(readFileSync(resolve(workflowRoot, "db-query-check.yml"), "utf8"))
    const scope = ciJob("scope")
    const caller = ciJob("db-query-check")
    const gate = ciJob("ci-gate")

    expect(dbWorkflow).toMatch(/^on:\n  workflow_call:\n  workflow_dispatch:\n\n/m)
    const jobs = dbWorkflow.slice(dbWorkflow.indexOf("\njobs:\n"))
    expect([...jobs.matchAll(/^  ([a-z][a-z0-9-]*):$/gm)].map((match) => match[1])).toEqual(["check"])
    expect(jobs.match(/- run: pnpm check:db-queries --require-complete$/gm)).toHaveLength(1)
    expect(jobs).toMatch(/uses: actions\/cache@[a-f0-9]{40}(?:\s+#.*)?$/m)
    expect(jobs).toContain("key: db-query-check-v1-${{ runner.os }}-${{ steps.input-hash.outputs.hash }}")
    expect(jobs).not.toContain("restore-keys")
    expect(jobs).toContain("if: ${{ github.event_name != 'workflow_dispatch' }}")
    expect(jobs).toContain("ALOOK_DB_QUERY_FORCE_FULL: ${{ github.event_name == 'workflow_dispatch' && '1' || '' }}")
    expect(jobs).not.toContain("continue-on-error")
    expect(jobs).toContain("- name: Preserve query plans and coverage gaps\n        if: ${{ !cancelled() }}")
    expect(jobs).toContain("path: .ci/db-query-check/")
    expect(jobs).toContain("if-no-files-found: error")

    expect(scope).toContain("run_db_query_check: ${{ steps.scope.outputs.run_db_query_check }}")
    expect(caller).toContain("needs: scope")
    expect(caller).toContain("if: needs.scope.outputs.run_db_query_check != 'false'")
    expect(caller).toContain("uses: ./.github/workflows/db-query-check.yml")
    expect(ciWorkflow).not.toContain("pnpm check:db-queries")
    expect(gate).toContain("- db-query-check")
    expect(gate).toContain('"name":"db-query-check","expected":${{ needs.scope.outputs.run_db_query_check != \'false\' }},"result":"${{ needs.db-query-check.result }}"')
  })

  it("gates the fail-closed exact-tarball app artifact check and reuses verified Web static export builds", () => {
    const scope = ciJob("scope")
    const artifact = ciJob("app-packed-artifact")
    const gate = ciJob("ci-gate")
    expect(scope).toContain(
      "run_app_packed_artifact: ${{ steps.scope.outputs.run_app_packed_artifact }}",
    )
    expect(artifact).toContain("needs: [scope, ui-e2e-build]")
    expect(artifact).toContain("needs.scope.outputs.run_app_packed_artifact == 'true'")
    expect(artifact).toContain("needs.scope.result == 'success'")
    expect(artifact).toContain("e2e-build-artifact.mjs verify")
    expect(artifact).toContain("ALOOK_BUNDLE_REUSE_WEB_OPEN_NEXT:")
    expect(artifact).toContain("timeout-minutes: 15")
    expect(artifact).toContain("node src/app/scripts/app-packed-artifact.mjs --output-dir")
    expect(artifact).toContain("if: ${{ !cancelled() }}")
    expect(artifact).toContain("if-no-files-found: error")
    expect(artifact).toContain('tarballs=("$RUNNER_TEMP"/alook-app-packed-artifact/*.tgz)')
    expect(artifact).toContain("[[ ${#tarballs[@]} -eq 1 ]]")
    for (const evidence of [
      "*.tgz",
      "manifest.json",
      "artifact-verification/positive-wrangler.log",
      "artifact-verification/negative-wrangler.log",
    ]) {
      expect(artifact).toContain(evidence)
    }
    for (const excluded of [
      "artifact-verification/extracted",
      "artifact-verification/negative/package",
      "artifact-verification/positive-wrangler/**",
      "artifact-verification/negative-wrangler/**",
    ]) {
      expect(artifact).not.toContain(excluded)
    }
    expect(gate).toContain("- app-packed-artifact")
    expect(gate).toContain('"name":"app-packed-artifact"')
  })
})

describe("App packed artifact CI contract", () => {
  it("packs once and verifies those exact bytes without lifecycle or publishing", () => {
    expect(appPackedArtifactScript.match(/execFileSync\("npm", \[\s*"pack"/g)).toHaveLength(1)
    expect(appPackedArtifactScript).toContain("verifyPackedArtifact(tarball")
    expect(appPackedArtifactScript).not.toContain("self-hosted")
    expect(appPackedArtifactScript).not.toContain("onboard")
    expect(appPackedArtifactScript).not.toContain("npm publish")
  })

  it("derives the negative from the extracted candidate and verifies all 5 workers, D1 migrations, and embedded daemon", () => {
    expect(packedArtifactVerifier).toContain("cpSync(packageRoot, negativePackageRoot")
    expect(packedArtifactVerifier).toContain("rmSync(negativeEntry)")
    expect(packedArtifactVerifier).toContain("Missing-entry negative artifact unexpectedly passed Wrangler dry-run")
    expect(packedArtifactVerifier).toContain("PACKED_WORKERS")
    expect(packedArtifactVerifier).toContain('"migrations"')
    expect(packedArtifactVerifier).toContain('"--version"')
    expect(packedArtifactVerifier).toContain("artifact Wrangler dry-run produced no output")
  })
})

describe("Private agent driver package", () => {
  it("remains an independent private workspace dependency of the daemon", () => {
    expect(agentDriverPackage.private).toBe(true)
    expect(agentDriverPackage).not.toHaveProperty("publishConfig")
    expect(workspaceManifest).toContain('"src/daemon/agent-driver"')
    expect(daemonPackage.devDependencies?.["@alook/agent-driver"]).toBe("workspace:*")
  })

  it("cannot be published by a repository workflow", () => {
    expect(existsSync(resolve(workflowRoot, "publish-agent-driver.yml"))).toBe(false)
  })

  it("builds the daemon publish input through the native prerequisite graph", () => {
    expect(publishDaemonWorkflow).toContain("node scripts/ci/runners/run-turbo.mjs run @alook/daemon#build")
    const config = JSON.parse(readFileSync(resolve(repositoryRoot, "turbo.json"), "utf8"))
    expect(config.tasks["@alook/daemon#build"].dependsOn).toContain("@alook/agent-driver#build")
    expect(daemonPackage.scripts.prepack).toContain("@alook/daemon#build")
  })

  it("keeps runtime and artifact contracts without the removed API report mechanism", () => {
    expect(agentDriverPackage.scripts).not.toHaveProperty("api:check")
    expect(agentDriverPackage.scripts).not.toHaveProperty("api:update")
    expect(agentDriverPackage.devDependencies).not.toHaveProperty("@microsoft/api-extractor")
    expect(rootPackageJson.scripts).not.toHaveProperty("api:check")
    expect(rootPackageJson.scripts).not.toHaveProperty("api:update")
    for (const path of [
      ".github/api-surface-owners.json",
      ".github/workflows/api-surface-check.yml",
      ".github/workflows/api-surface-guard.yml",
      "scripts/ci/api-report-contract.test.ts",
      "scripts/ci/api-surface-guard.mjs",
      "scripts/ci/api-surface-guard.test.ts",
      "src/daemon/agent-driver/scripts/api-reports.mjs",
      "src/daemon/agent-driver/etc/api/root.api.md",
      "src/daemon/agent-driver/api-extractor.root.json",
    ]) {
      expect(existsSync(resolve(repositoryRoot, path))).toBe(false)
    }
  })
})

describe("CI test budgets", () => {
  it("gives each independent Windows test job a 15 minute budget", () => {
    for (const job of windowsTestJobs) {
      const windows = ciJob(job)
      expect(windows).toContain("needs: scope\n")
      expect(windows).toContain("runs-on: windows-latest")
      expect(windows).toContain("timeout-minutes: 15")
    }
  })

  it("runs the Windows process fixtures before their complete test suites", () => {
    const driver = ciJob("test-windows-agent-driver")
    const processAuthority = driver.indexOf(
      "pnpm --filter @alook/agent-driver exec vitest run --silent=passed-only --reporter=minimal src/internal/kill-tree.test.ts",
    )
    const driverTests = driver.indexOf(
      "pnpm --filter @alook/agent-driver exec vitest run --silent=passed-only --reporter=minimal --no-file-parallelism --shard=${{ matrix.shard }}/${{ matrix.total }} --coverage --coverage.reporter=json --coverage.reporter=text-summary",
    )
    const coverageUpload = driver.indexOf("files: ${{ runner.temp }}/agent-driver-coverage/coverage-final.json")
    expect(processAuthority).toBeGreaterThan(0)
    expect(driverTests).toBeGreaterThan(processAuthority)
    expect(coverageUpload).toBeGreaterThan(driverTests)
    expect(driver).toContain("directory: ${{ runner.temp }}/agent-driver-coverage")
    expect(driver).toContain("shard: [1, 2]")

    const daemon = ciJob("test-windows-daemon")
    const driverBuild = daemon.indexOf("pnpm --filter @alook/agent-driver build")
    const focusedAdmission = daemon.indexOf(
      "pnpm --filter @alook/daemon exec vitest run --silent=passed-only --reporter=minimal src/daemon/create-daemon.test.ts",
    )
    const daemonUnitShard1 = daemon.indexOf("pnpm --filter @alook/daemon test:unit --shard=1/2")
    const daemonUnitShard2 = daemon.indexOf("pnpm --filter @alook/daemon test:unit --shard=2/2")
    const daemonPacked = daemon.indexOf("pnpm --filter @alook/daemon test:packed")
    expect(driverBuild).toBeGreaterThan(0)
    expect(focusedAdmission).toBeGreaterThan(driverBuild)
    expect(daemonUnitShard1).toBeGreaterThan(focusedAdmission)
    expect(daemonUnitShard2).toBeGreaterThan(daemonUnitShard1)
    expect(daemonPacked).toBeGreaterThan(daemonUnitShard2)
  })

  it("uploads the Windows driver report without accidentally discovering unrelated files", () => {
    const windows = ciJob("test-windows-agent-driver")
    expect(windows).toContain("disable_search: true")
    expect(windows).toContain("name: windows-agent-driver")
    expect(windows).toContain("fail_ci_if_error: true")
  })

  it("runs only Windows-relevant workspace packages in the workspace job", () => {
    const windows = ciJob("test-windows")
    expect(windows).toContain("for suite in app computer-driver")
    expect(windows).toContain('filters+=("--filter=@alook/$suite")')
    expect(windows).toContain('node scripts/ci/runners/run-turbo.mjs run test "${filters[@]}"')
    expect(windows).not.toContain("--affected")
    for (const packageName of ["shared", "web", "api", "email-worker", "ws-do", "queue-worker"]) {
      expect(windows).not.toContain(`--filter=@alook/${packageName}`)
    }
    expect(windows).not.toContain("--project ci-scripts")
  })
})

describe("CI dependency setup", () => {
  it("checks generated Android toolchain and tracked customization before credentials or signed builds", () => {
    const init = mobileReleaseWorkflow.indexOf("- name: Generate Android project support files")
    const verify = mobileReleaseWorkflow.indexOf("- name: Verify Android initialization and toolchain")
    const firebase = mobileReleaseWorkflow.indexOf("- name: Prepare Android Firebase configuration")
    const signing = mobileReleaseWorkflow.indexOf("- name: Prepare Android release signing")
    expect(init).toBeGreaterThan(-1)
    expect(verify).toBeGreaterThan(init)
    expect(firebase).toBeGreaterThan(verify)
    expect(signing).toBeGreaterThan(verify)
    expect(mobileReleaseWorkflow.slice(verify, firebase)).toContain("git diff --exit-code -- src/desktop/src-tauri/gen/android")
    expect(mobileReleaseWorkflow.slice(verify, firebase)).toContain("node scripts/ci/release/verify-android-project.mjs")
    expect(mobileReleaseWorkflow.slice(verify, firebase)).not.toContain("continue-on-error")
  })

  it("compiles Windows consumers through the existing scoped Rust gate without release credentials", () => {
    const desktopBundles = ciJob("desktop-web-bundles")
    expectContainsAll(desktopBundles, [
      "if: needs.scope.outputs.run_rust == 'true' || needs.scope.outputs.run_update_gate == 'true'",
      "CI_PROJECTION_NAME: ${{ needs.scope.outputs.run_rust == 'true' && 'run_rust' || 'run_update_gate' }}",
      "path: .ci/prev-release-web",
      "key: prev-release-web-v1-${{ runner.os }}-${{ runner.arch }}-${{ steps.prev-tag.outputs.tag }}-${{ steps.prev-tag.outputs.sha }}",
      "build-update-qa-releases.ts",
      "--web-only",
      '--prev-out "$GITHUB_WORKSPACE/.ci/prev-release-web"',
      `printf 'artifact_name=desktop-web-bundles-%s\\n' "\${{ github.run_id }}"`,
      "overwrite: true",
      "retention-days: 1",
    ])
    expectContainsNone(desktopBundles, [
      "actions/cache/save",
      "cache: pnpm",
      "--prev-out .ci/prev-release-web",
    ])

    const desktopRustLinux = ciJob("desktop-rust-linux")
    expectContainsAll(desktopRustLinux, [
      "name: Desktop Rust (ubuntu-latest)",
      "needs: scope\n",
      "runs-on: ubuntu-latest",
      "if: needs.scope.outputs.run_rust == 'true'",
      "run: cargo test --locked",
      "run: cargo machete",
    ])
    expect(desktopRustLinux).toContain("libayatana-appindicator3-dev")
    expect(desktopRustLinux).not.toContain("libappindicator3-dev")
    expect(desktopRustLinux).not.toContain("desktop-web-bundles")

    const desktopRust = ciJob("desktop-rust")
    expectContainsAll(desktopRust, [
      "name: Desktop Rust (windows-latest)",
      "needs: [scope, desktop-web-bundles]",
      "runs-on: windows-latest",
      "if: needs.scope.outputs.run_rust == 'true'",
      "cargo clippy --locked --target x86_64-pc-windows-msvc --all-targets -- -A clippy::all -D clippy::disallowed_methods",
      "cargo build --locked --target x86_64-pc-windows-msvc --bin alook-desktop",
      'name: ${{ needs.desktop-web-bundles.outputs.artifact_name }}',
      'node ../scripts/smoke-cache-reset.mjs --bundles "$env:RUNNER_TEMP/desktop-web-bundles"',
    ])
    expectContainsNone(desktopRust, ["secrets.", "tauri-action"])
  })

  it("checks macOS, unsigned iOS, and unsigned Android under run_rust without secrets and gates them in CI Gate", () => {
    const desktopApple = ciJob("desktop-apple")
    expectContainsAll(desktopApple, [
      "name: Desktop Rust (macos-latest)",
      "needs: [scope, desktop-web-bundles]",
      "runs-on: macos-latest",
      "if: needs.scope.outputs.run_rust == 'true'",
      "CI_PROJECTION_NAME: run_rust",
      "key: macos-pr",
      "run: cargo test --locked",
      "cargo build --locked --bin alook-desktop",
      'node ../scripts/smoke-cache-reset.mjs --bundles "$RUNNER_TEMP/desktop-web-bundles"',
    ])
    expectContainsNone(desktopApple, [
      "secrets.",
      "altool",
      "tauri-action",
      "aarch64-apple-ios",
      "pnpm tauri ios",
    ])

    const desktopIos = ciJob("desktop-ios")
    expectContainsAll(desktopIos, [
      "name: Desktop iOS (macos-latest)",
      "needs: scope\n",
      "runs-on: macos-latest",
      "if: needs.scope.outputs.run_rust == 'true'",
      "CI_PROJECTION_NAME: run_rust",
      "targets: aarch64-apple-ios",
      "components: llvm-tools",
      "key: ios-pr-aarch64",
      "pnpm tauri ios init --ci --skip-targets-install",
      "pnpm tauri ios build",
      "--no-sign",
      "--target aarch64",
      "--config src-tauri/tauri.ios.release.conf.json",
      "python3 scripts/ci/release/verify-ios-unsigned-build.py",
      "git diff --exit-code -- src-tauri/Cargo.lock",
    ])
    expectContainsNone(desktopIos, [
      "desktop-web-bundles",
      "secrets.",
      "altool",
      "tauri-action",
    ])

    const desktopAndroid = ciJob("desktop-android")
    expectContainsAll(desktopAndroid, [
      "runs-on: ubuntu-latest",
      "if: needs.scope.outputs.run_rust == 'true'",
      "CI_PROJECTION_NAME: run_rust",
      'sdk_selection="$(node scripts/ci/release/android-toolchain.mjs)"',
      "targets: aarch64-linux-android",
      "pnpm tauri android init --ci --skip-targets-install",
      "node scripts/ci/release/verify-android-project.mjs --project src/desktop/src-tauri/gen/android",
      "pnpm tauri android build --apk --debug --ci --target aarch64",
      "git diff --exit-code -- src-tauri/Cargo.lock",
    ])
    expectContainsNone(desktopAndroid, ["secrets.", "upload-google-play", "prepare-android-firebase"])

    const gate = ciJob("ci-gate")
    expect(gate).toContain("- desktop-web-bundles\n")
    expect(gate).toContain(
      `{"name":"desktop-web-bundles","expected":\${{ needs.scope.outputs.run_rust == 'true' || needs.scope.outputs.run_update_gate == 'true' }},"result":"\${{ needs.desktop-web-bundles.result }}"}`,
    )
    const desktopGateJobs = [
      "desktop-rust-linux",
      "desktop-rust",
      "desktop-apple",
      "desktop-ios",
      "desktop-android",
    ]
    for (const job of desktopGateJobs) {
      expect(gate).toContain(`- ${job}\n`)
      expect(gate).toContain(
        `{"name":"${job}","expected":\${{ needs.scope.outputs.run_rust == 'true' }},"result":"\${{ needs.${job}.result }}"}`,
      )
    }
  })

  it("notarizes the final DMG before immutable staging and keeps the final macOS verifier", () => {
    const submit = desktopReleaseWorkflow.indexOf("- name: Notarize and staple final macOS DMG")
    const stage = desktopReleaseWorkflow.indexOf("- name: Stage exact release bytes")
    const verify = desktopReleaseWorkflow.indexOf("- name: Verify staged macOS bytes")
    expect(submit).toBeGreaterThan(-1)
    expect(stage).toBeGreaterThan(submit)
    expect(verify).toBeGreaterThan(stage)
    expect(desktopReleaseWorkflow.slice(submit, stage)).toContain("if: runner.os == 'macOS'")
    expect(desktopReleaseWorkflow.slice(submit, stage)).not.toContain("continue-on-error")
    expect(desktopMacVerifier).toContain("stapler validate")
  })

  it("installs cargo-machete from the pinned release action", () => {
    const desktopRustLinux = ciJob("desktop-rust-linux")
    expect(desktopRustLinux).toMatch(/uses: taiki-e\/install-action@[a-f0-9]{40} # cargo-machete$/m)
    expect(desktopRustLinux).not.toContain("cargo install cargo-machete")
    expect(desktopRustLinux).toContain("run: cargo machete")
  })

  it("caches pnpm and target-specific Rust artifacts for desktop releases", () => {
    const pnpmSetup = desktopReleaseWorkflow.indexOf("pnpm/action-setup@")
    const nodeSetup = desktopReleaseWorkflow.indexOf("actions/setup-node@")
    expect(pnpmSetup).toBeGreaterThan(-1)
    expect(nodeSetup).toBeGreaterThan(pnpmSetup)
    expect(desktopReleaseWorkflow).toContain("cache: pnpm")
    expect(desktopReleaseWorkflow).toContain("cache-dependency-path: pnpm-lock.yaml")
    expect(desktopReleaseWorkflow).toMatch(/uses: Swatinem\/rust-cache@[a-f0-9]{40}(?:\s+#.*)?$/m)
    expect(desktopReleaseWorkflow).toContain("key: ${{ matrix.target }}")
  })
})

describe("Native message external-link opener", () => {
  const expectedPlatforms = ["linux", "macOS", "windows", "android", "iOS"]
  const expectedPermission = [{
    identifier: "opener:allow-open-url",
    allow: [
      { url: "http://*" },
      { url: "https://*" },
      { url: "mailto:*" },
      { url: "tel:*" },
    ],
  }]
  const scopedUrlAllowed = (href: string, capability: ExternalLinksCapability) => {
    const patterns = capability.permissions.flatMap((permission) => (
      permission.allow?.map((entry) => entry.url) ?? []
    ))
    const protocol = new URL(href).protocol
    return patterns.includes(`${protocol}//*`) || patterns.includes(`${protocol}*`)
  }

  it("registers the official opener plugin in the common desktop/mobile builder", () => {
    const desktopOnlyDependencies = desktopCargoManifest.indexOf(
      "[target.\"cfg(not(any(target_os = \\\"android\\\", target_os = \\\"ios\\\")))\".dependencies]",
    )
    const dependency = desktopCargoManifest.indexOf('tauri-plugin-opener = "2"')
    const registration = desktopRustEntry.indexOf("plugin(tauri_plugin_opener::init())")
    const desktopOnlyPlugins = desktopRustEntry.indexOf("    #[cfg(desktop)]\n    {", desktopRustEntry.indexOf("pub fn run()"))

    expect(dependency).toBeGreaterThan(-1)
    expect(dependency).toBeLessThan(desktopOnlyDependencies)
    expect(registration).toBeGreaterThan(-1)
    expect(desktopOnlyPlugins).toBeGreaterThan(-1)
    expect(registration).toBeLessThan(desktopOnlyPlugins)
  })

  it("grants only scoped HTTP(S), mailto, and tel URL opening to the production five-platform app webview", () => {
    expect(externalLinksCapability).toMatchObject({
      identifier: "external-links",
      windows: ["main"],
      platforms: expectedPlatforms,
      local: false,
      remote: { urls: ["https://alook.ai"] },
      permissions: expectedPermission,
    })
    expect(desktopConfig.app?.security?.capabilities).toContain("external-links")
    expect([
      "http://example.com:8080/path/to/story?source=chat#section",
      "https://example.com:9443/a/b?query=yes#fragment",
      "https://alook.ai/c/invite/abcdef?from=dm",
      "mailto:friend@example.com",
      "tel:+15551234567",
    ].every((href) => scopedUrlAllowed(href, externalLinksCapability))).toBe(true)
    expect([
      "file:///tmp/private",
      "javascript:alert(1)",
    ].some((href) => scopedUrlAllowed(href, externalLinksCapability))).toBe(false)
  })

  it("reuses the same minimal external-link scope for the local development app webview", () => {
    const capabilities = desktopDevConfig.app?.security?.capabilities ?? []
    const inlineOpener = capabilities.find((capability): capability is ExternalLinksCapability => (
      typeof capability !== "string"
      && capability.permissions.some((permission) => (
        typeof permission !== "string" && permission.identifier.startsWith("opener:")
      ))
    ))

    expect(capabilities).toContain("external-links")
    expect(capabilities.filter((capability) => capability === "external-links")).toHaveLength(1)
    expect(inlineOpener).toMatchObject({
      identifier: "external-links-dev",
      windows: ["main"],
      platforms: expectedPlatforms,
      local: true,
      remote: { urls: ["http://localhost:3000"] },
      permissions: expectedPermission,
    })
  })

  it("does not grant default schemes, paths, reveal, shell, or CSP expansion", () => {
    const capabilityText = JSON.stringify({
      production: externalLinksCapability,
      development: desktopDevConfig.app?.security?.capabilities,
    })
    for (const rejected of [
      "opener:default",
      "opener:allow-default-urls",
      "opener:allow-open-path",
      "opener:allow-reveal-item-in-dir",
      "shell:",
      "file:",
      "javascript:",
    ]) {
      expect(capabilityText).not.toContain(rejected)
    }
    expect(desktopConfig.app?.macOSPrivateApi).toBe(false)
    expect(desktopConfig.app?.security?.csp).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
    )
  })
})

describe("Turbo CI execution", () => {
  const cachedJobs = [
    "auth-build",
    "blog-build",
    "static-checks",
    "test-linux-unit",
    "test-linux-runtime",
    "test-linux-native",
    "test-windows",
  ]
  const webNmCachedJobs = [
    "scope",
    "blog-build",
    "desktop-web-bundles",
    "ui-e2e-build",
    "e2e-ui",
    "e2e-ui-mobile-webkit",
    "update-gate",
    "ui-perf-budget",
  ]
  const playwrightCachedJobs = [
    "e2e-ui",
    "update-gate",
    "ui-perf-budget",
    "storybook-audit",
  ]

  it(
    "isolates Turbo caches, gates main-only saves, and caches Chromium, WebKit, tsc, web-nm, Gradle, and PrevRelease",
    () => {
    // 5 playwright + 1 prev-release-web + 2 d1-migrated + 1 ui-perf-seed + 1 ci-ts + 1 pw-merge-cli = 11 static caches
    expect(ciWorkflow.match(/uses: actions\/cache@[a-f0-9]{40}(?:\s+#.*)?$/gm))
      .toHaveLength(playwrightCachedJobs.length + 7)
    // Main-only restore/save: 7 turbo + 2 tsc-buildinfo + 1 vitest-fs + 2 next-e2e + 1 gradle-v1 + 8 web-nm (1 save)
    expect(ciWorkflow.match(/uses: actions\/cache\/restore@[a-f0-9]{40}(?:\s+#.*)?$/gm))
      .toHaveLength(cachedJobs.length + webNmCachedJobs.length + 6)
    expect(ciWorkflow.match(/uses: actions\/cache\/save@[a-f0-9]{40}(?:\s+#.*)?$/gm))
      .toHaveLength(cachedJobs.length + 7)
    expect(ciJob("app-packed-artifact")).not.toContain("path: .turbo/cache")
    expect(ciWorkflow).not.toContain("playwright-chromium-webkit-")
    for (const job of cachedJobs) {
      const definition = ciJob(job)
      expect(definition, job).toContain("path: .turbo/cache")
      expect(definition, job).toContain("id: turbo-cache")
      expect(definition, job).toMatch(/uses: actions\/cache\/restore@[a-f0-9]{40}(?:\s+#.*)?$/m)
      expect(definition, job).toMatch(/uses: actions\/cache\/save@[a-f0-9]{40}(?:\s+#.*)?$/m)
      if (job === "test-linux-unit") {
        expect(definition, job).toContain(
          "if: github.ref == 'refs/heads/main' && needs.scope.outputs.execution_mode != 'main-smoke' && steps.turbo-cache.outputs.cache-hit != 'true'",
        )
        expect(definition).toContain(
          "key: turbo-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ matrix.shard }}-${{ github.sha }}",
        )
        expect(definition).toContain(
          "turbo-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ matrix.shard }}-",
        )
      } else {
        expect(definition, job).toContain("if: github.ref == 'refs/heads/main' && steps.turbo-cache.outputs.cache-hit != 'true'")
        expect(definition).toContain(
          "key: turbo-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ github.sha }}",
        )
      }
      expect(definition).toContain(
        "turbo-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-",
      )
      expect(definition, job).not.toContain("turbo-${{ runner.os }}-${{ runner.arch }}-\n")
    }
    expect(ciWorkflow).not.toContain("turbo-${{ runner.os }}-${{ runner.arch }}-\n")
    expect(ciJob("static-checks")).not.toContain("**/node_modules/.cache/tsc")
    expect(ciJob("static-checks")).toContain("src/web/node_modules/.cache/tsc")
    expect(ciJob("static-checks")).toContain("src/daemon/agent-driver/node_modules/.cache/tsc")
    expect(ciJob("static-checks")).toContain("id: tsc-buildinfo-cache")
    expect(ciJob("static-checks")).toContain("key: tsc-buildinfo-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-")
    expect(ciJob("static-checks")).toContain("if: github.ref == 'refs/heads/main' && steps.tsc-buildinfo-cache.outputs.cache-hit != 'true'")
    for (const job of webNmCachedJobs) {
      const definition = ciJob(job)
      expect(definition, job).toMatch(/uses: actions\/cache\/restore@[a-f0-9]{40}(?:\s+#.*)?$/m)
      expect(definition, job).toContain("key: web-nm-v3-${{ runner.os }}-${{ runner.arch }}-node22.23.5-${{ hashFiles('pnpm-lock.yaml') }}")
      expect(definition, job).toContain("src/queue-worker/node_modules")
      expect(definition, job).toContain("src/sdk/node_modules")
      expect(definition, job).toContain("src/ui-perf-check/node_modules")
      expect(definition, job).toContain("node scripts/ci/runners/check-web-nm-cache.mjs")
      expect(definition, job).not.toContain("cache: pnpm")
      if (job === "scope") {
        expect(definition, job).toContain(
          "if: github.ref == 'refs/heads/main' && steps.web-nm-cache.outputs.cache-hit != 'true'",
        )
        expect(definition, job).toMatch(/uses: actions\/cache\/save@[a-f0-9]{40}(?:\s+#.*)?$/m)
      } else {
        expect(definition, job).not.toContain("Save Web workspace node_modules cache")
      }
    }
    expect(ciJob("storybook-audit")).not.toContain("web-nm-v3-")
    const linuxUnit = ciJob("test-linux-unit")
    expect(linuxUnit).toContain("path: node_modules/.cache/vitest-fs-cache")
    expect(linuxUnit).toContain("id: vitest-fs-cache")
    expect(linuxUnit).toContain("key: vitest-fs-${{ runner.os }}-${{ runner.arch }}-")
    expect(linuxUnit).toContain("if: github.ref == 'refs/heads/main' && steps.vitest-fs-cache.outputs.cache-hit != 'true'")
    expect(ciJob("test-linux-runtime")).not.toContain("node_modules/.cache/vitest-fs-cache")
    expect(linuxUnit).toContain("execution_mode == 'main-smoke' && 'smoke' || 'full'")
    const buildJob = ciJob("ui-e2e-build")
    expect(buildJob).not.toContain("path: .turbo/cache")
    expect(buildJob).toContain("path: src/web/.next/cache")
    expect(buildJob).toContain("src/web/blog/.next/cache")
    expect(buildJob).toContain("src/web/blog/public/blog/_generated")
    expect(buildJob).toContain("path: .ci/d1-migrated-state")
    expect(buildJob).toContain("key: d1-migrated-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('src/web/migrations/**', 'src/api/wrangler.toml', 'package.json', 'pnpm-lock.yaml') }}")
    expect(buildJob).not.toContain("path: src/web/.wrangler/state")
    expect(buildJob).toContain(
      "key: next-e2e-web-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ github.sha }}",
    )
    expect(buildJob).toContain(
      "key: next-e2e-blog-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('pnpm-lock.yaml', 'src/web/blog/scripts/prepare-images.mjs') }}-${{ github.sha }}",
    )
    expect(buildJob).toContain(
      "if: github.ref == 'refs/heads/main' && contains(fromJSON(needs.scope.outputs.worker_zones || '[]'), 'web') && steps.next-e2e-web-cache.outputs.cache-hit != 'true'",
    )
    expect(buildJob).toContain(
      "if: github.ref == 'refs/heads/main' && contains(fromJSON(needs.scope.outputs.worker_zones || '[]'), 'blog') && steps.next-e2e-blog-cache.outputs.cache-hit != 'true'",
    )
    expect(buildJob).not.toContain("next-e2e-blog-${{ runner.os }}-${{ runner.arch }}-\n")
    const rustJobs = [
      "desktop-rust-linux",
      "desktop-rust",
      "desktop-apple",
      "desktop-ios",
      "desktop-android",
    ]
    for (const rustJob of rustJobs) {
      const def = ciJob(rustJob)
      expect(def, rustJob).toMatch(/uses: Swatinem\/rust-cache@[a-f0-9]{40}(?:\s+#.*)?$/m)
      expect(def, rustJob).toContain("save-if: ${{ github.ref == 'refs/heads/main' }}")
    }
    expect(ciJob("desktop-rust-linux")).toContain("shared-key: desktop-rust")
    expect(ciWorkflow).not.toContain('node-version: "22.23.4"')
    expect(ciJob("desktop-apple")).toContain("key: macos-pr")
    expect(ciJob("desktop-apple")).not.toContain("pnpm install")
    expect(ciJob("desktop-apple")).not.toContain("cache: pnpm")
    expect(ciJob("desktop-ios")).toContain("key: ios-pr-aarch64")
    expect(ciJob("desktop-ios")).toContain(
      "pnpm install --filter @alook/desktop... --frozen-lockfile --ignore-scripts",
    )
    expect(ciJob("desktop-ios")).not.toContain("cache: pnpm")
    const desktopAndroid = ciJob("desktop-android")
    expect(desktopAndroid).toContain("pnpm install --filter @alook/desktop... --frozen-lockfile --ignore-scripts")
    expect(desktopAndroid).not.toContain("cache: pnpm")
    expect(desktopAndroid).not.toContain("cache: gradle")
    expect(desktopAndroid).toContain("id: gradle-cache")
    expect(desktopAndroid).toContain("key: gradle-v1-${{ runner.os }}-${{ runner.arch }}-")
    expect(desktopAndroid).toContain("restore-keys: |\n            gradle-v1-${{ runner.os }}-${{ runner.arch }}-")
    expect(desktopAndroid).toContain(
      "if: github.ref == 'refs/heads/main' && steps.gradle-cache.outputs.cache-hit != 'true'",
    )
    expect(desktopAndroid).toMatch(/uses: actions\/cache\/restore@[a-f0-9]{40}(?:\s+#.*)?$/m)
    expect(desktopAndroid).toMatch(/uses: actions\/cache\/save@[a-f0-9]{40}(?:\s+#.*)?$/m)
    const appPacked = ciJob("app-packed-artifact")
    expect(appPacked.indexOf("oven-sh/setup-bun")).toBeGreaterThan(appPacked.indexOf("e2e-build-artifact.mjs verify"))
    for (const job of playwrightCachedJobs) {
      const definition = ciJob(job)
      expect(definition).toContain("path: ~/.cache/ms-playwright")
      expect(definition).toContain(
        job === "update-gate"
          ? "key: playwright-${{ matrix.shard }}-${{ runner.os }}-${{ runner.arch }}-${{ needs.scope.outputs.playwright_version }}"
          : "key: playwright-chromium-${{ runner.os }}-${{ runner.arch }}-${{ needs.scope.outputs.playwright_version }}",
      )
    }
    const updateGate = ciJob("update-gate")
    expect(updateGate).toContain("shard: [chromium, webkit]")
    expect(updateGate).toContain("timeout-minutes: 12")
    expect(updateGate).toContain("timeout-minutes: 10")
    expect(updateGate).toContain("playwright install ${{ matrix.shard }}")
    const webkitDepsStep = updateGate.match(
      /- name: Install Playwright WebKit system dependencies\n[\s\S]*?(?=\n      - |\n  [a-z]|$)/,
    )?.[0]
    expect(webkitDepsStep).toBeDefined()
    expect(webkitDepsStep).toContain("if: matrix.shard == 'webkit'")
    expect(webkitDepsStep).toContain("/etc/systemd/resolved.conf.d/ubuntu-ci.conf")
    expect(webkitDepsStep).toContain("trap 'sudo rm -f /etc/systemd/resolved.conf.d/ubuntu-ci.conf; sudo systemctl restart systemd-resolved' EXIT")
    expect(webkitDepsStep).toContain("/etc/apt/apt-mirrors.txt")
    expect(webkitDepsStep).toContain("pnpm --filter @alook/web exec playwright install-deps webkit")
    expect(webkitDepsStep!.indexOf("/etc/apt/apt-mirrors.txt")).toBeLessThan(
      webkitDepsStep!.indexOf("pnpm --filter @alook/web exec playwright install-deps webkit"),
    )
    expect(webkitDepsStep).not.toContain("cache-hit")
    expect(updateGate).toContain("needs: [scope, desktop-web-bundles, ui-e2e-build]")
    expect(updateGate).toContain("name: ${{ needs.desktop-web-bundles.outputs.artifact_name }}")
    expect(updateGate).toContain("--from-web-bundles")
    expect(ciJob("desktop-web-bundles")).toContain("Fetch latest previous release tag")
    expect(ciJob("desktop-web-bundles")).toContain("git ls-remote --tags origin 'refs/tags/v*.*.*'")
    const storybookPkg = JSON.parse(readFileSync(resolve(repositoryRoot, "src/storybook/package.json"), "utf8")) as { devDependencies?: Record<string, string> }
    expect(storybookPkg.devDependencies?.playwright?.replace(/^[^\d]*/, "")).toBe(resolvePlaywrightVersion())
    const uiPerfJob = ciJob("ui-perf-budget")
    expect(uiPerfJob).toContain("path: .ci/ui-perf-seed-cache")
    expect(uiPerfJob).toContain(
      "key: ui-perf-seed-v2-${{ runner.os }}-${{ runner.arch }}-${{ steps.seed-hash.outputs.hash }}",
    )
    expect(uiPerfJob.indexOf("seed-cache.mjs hash")).toBeGreaterThan(uiPerfJob.indexOf("Install Web workspace dependencies"))
  })

  it("cleans closed PR caches and prunes superseded main per-SHA caches safely without pull_request_target or inline run interpolation", () => {
    const cleanupPath = resolve(workflowRoot, "cache-cleanup.yml")
    expect(existsSync(cleanupPath)).toBe(true)
    const cleanupWorkflow = normalizeWorkflow(readFileSync(cleanupPath, "utf8"))
    expect(cleanupWorkflow).toMatch(/^  pull_request:\n    types: \[closed\]/m)
    expect(cleanupWorkflow).toMatch(
      new RegExp(
        [
          '^  workflow_run:',
          '    workflows: \\["CI", "CodeQL"\\]',
          '    types: \\[completed\\]',
          '    branches: \\[main\\]',
          '  schedule:',
          '    - cron: "0 \\*\\/2 \\* \\* \\*"',
        ].join("\\n"),
        "m",
      ),
    )
    expect(cleanupWorkflow).toContain(
      "if: (github.event_name == 'push' && github.ref == 'refs/heads/main') || github.event_name == 'schedule' || (github.event_name == 'workflow_run' && github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.head_repository.full_name == github.repository && github.event.workflow_run.event != 'pull_request')",
    )
    expect(cleanupWorkflow).toContain('KEEP_PER_PREFIX: "1"')
    expect(cleanupWorkflow).toContain("actions: write")
    expect(cleanupWorkflow).not.toMatch(/^  pull_request_target:/m)
    expect(cleanupWorkflow).not.toMatch(/^\s*(?:-\s*)?uses:/m)
    const runBlocks = [...cleanupWorkflow.matchAll(/^\s*run:\s*\|\n((?: {10}.*\n|\n)*)/gm)].map(match => match[1])
    expect(runBlocks.length).toBeGreaterThanOrEqual(1)
    for (const block of runBlocks) {
      expect(block).not.toContain("${{")
    }

    const jqFilterMatch = cleanupWorkflow.match(/jq -r -s --argjson keep "\$KEEP_PER_PREFIX" '\n([\s\S]*?)\n {10}'/)
    expect(jqFilterMatch).not.toBeNull()
    const jqFilter = jqFilterMatch![1]
    const shaOld = "0".repeat(40)
    const shaNew = "f".repeat(40)
    const hash64 = "a".repeat(64)
    const hash64New = "b".repeat(64)
    const samplePayload = JSON.stringify({
      actions_caches: ([
        [1, 1100, "18:00:00", `codeql-overlay-base-database-2-c801913f1ee29663-javascript-2.27.7-${shaOld}-100-1`],
        [2, 1110, "19:00:00", `codeql-overlay-base-database-2-c801913f1ee29663-javascript-2.28.0-${shaNew}-101-1`],
        [3, 20, "18:30:00", `codeql-overlay-base-database-2-2ecd53ea14c312b7-cpp-2.27.7-${shaNew}-101-1`],
        [4, 40, "18:30:00", `codeql-overlay-base-database-2-d953d79b74456ce0-python-2.27.7-${shaNew}-101-1`],
        [5, 260, "18:00:00", `next-e2e-web-Linux-X64-${hash64}-${shaOld}`],
        [6, 265, "19:00:00", `next-e2e-web-Linux-X64-${hash64}-${shaNew}`],
        [7, 280, "18:00:00", `next-e2e-blog-Linux-X64-${hash64}-${shaOld}`],
        [8, 285, "19:00:00", `next-e2e-blog-Linux-X64-${hash64}-${shaNew}`],
        [9, 23, "18:00:00", `vitest-fs-Linux-X64-test-linux-unit-full-1-${hash64}-${shaOld}`],
        [10, 24, "19:00:00", `vitest-fs-Linux-X64-test-linux-unit-full-1-${hash64}-${shaNew}`],
        [11, 25, "18:00:00", `vitest-fs-Linux-X64-test-linux-unit-full-2-${hash64}-${shaOld}`],
        [12, 26, "19:00:00", `vitest-fs-Linux-X64-test-linux-unit-full-2-${hash64}-${shaNew}`],
        [13, 190, "18:00:00", `turbo-Linux-X64-app-packed-artifact-${shaOld}`],
        [14, 198, "19:00:00", `turbo-Linux-X64-app-packed-artifact-${shaNew}`],
        [15, 1, "18:00:00", `turbo-Linux-X64-test-linux-unit-1-${shaOld}`],
        [16, 1, "19:00:00", `turbo-Linux-X64-test-linux-unit-1-${shaNew}`],
        [17, 1, "18:00:00", `turbo-Linux-X64-test-linux-unit-2-${shaOld}`],
        [18, 1, "19:00:00", `turbo-Linux-X64-test-linux-unit-2-${shaNew}`],
        [19, 2, "18:00:00", `tsc-buildinfo-Linux-X64-static-checks-${hash64}-${shaOld}`],
        [20, 2, "19:00:00", `tsc-buildinfo-Linux-X64-static-checks-${hash64}-${shaNew}`],
        [21, 559, "17:00:00", "v0-rust-x86_64-unknown-linux-gnu-build-unix-Linux-x64-0c0b627b-f6e541c8"],
        [32, 1056, "17:00:00", "v0-rust-desktop-rust-Linux-x64-89e587de-f8626ebc"],
        [33, 1058, "19:00:00", "v0-rust-desktop-rust-Linux-x64-89e587de-3420e6e6"],
        [34, 783, "17:00:00", "v0-rust-android-pr-aarch64-desktop-android-Linux-x64-89e587de-f8626ebc"],
        [35, 784, "19:00:00", "v0-rust-android-pr-aarch64-desktop-android-Linux-x64-89e587de-3420e6e6"],
        [36, 848, "17:00:00", "v0-rust-desktop-rust-Windows_NT-x64-6ed45b39-af2c35d7"],
        [37, 849, "19:00:00", "v0-rust-desktop-rust-Windows_NT-x64-6ed45b39-ddab8e20"],
        [38, 186, "17:00:00", `node-cache-Windows-x64-pnpm-${hash64}`],
        [39, 187, "19:00:00", `node-cache-Windows-x64-pnpm-${hash64New}`],
        [40, 120, "17:00:00", `setup-java-Linux-x64-gradle-${hash64}`],
        [41, 121, "19:00:00", `setup-java-Linux-x64-gradle-${hash64New}`],
        [47, 458, "17:00:00", `gradle-v1-Linux-X64-${hash64}`],
        [48, 459, "19:00:00", `gradle-v1-Linux-X64-${hash64New}`],
        [49, 2, "18:00:00", `tsc-buildinfo-Linux-X64-static-checks-web-typecheck-app-${hash64}-${shaOld}`],
        [50, 2, "19:00:00", `tsc-buildinfo-Linux-X64-static-checks-web-typecheck-app-${hash64}-${shaNew}`],
        [22, 410, "17:00:00", `web-nm-v2-Linux-X64-node22.23.5-${hash64}`],
        [27, 412, "19:00:00", `web-nm-v2-Linux-X64-node22.23.5-${hash64New}`],
        [23, 506, "17:00:00", `node-cache-Linux-x64-pnpm-${hash64}`],
        [28, 508, "19:00:00", `node-cache-Linux-x64-pnpm-${hash64New}`],
        [24, 307, "17:00:00", "playwright-chromium-Linux-X64-1.65.1"],
        [25, 10, "17:00:00", `d1-migrated-v1-Linux-X64-${hash64}`],
        [26, 1, "17:00:00", `ui-perf-seed-v2-Linux-X64-${hash64}`],
        [29, 381, "18:00:00", "playwright-chromium-webkit-Linux-X64-1.65.1"],
        [30, 15, "18:00:00", `prev-release-web-v1-Linux-X64-v0.1.109-${shaOld}`],
        [31, 15, "19:00:00", `prev-release-web-v1-Linux-X64-v0.1.110-${shaNew}`],
        [42, 1096, "17:00:00", "v0-rust-macos-ios-pr-desktop-apple-Darwin-arm64-4fcb4bae-d3770ac6"],
        [43, 620, "18:00:00", "v0-rust-macos-pr-desktop-apple-Darwin-arm64-4fcb4bae-aaaa1111"],
        [44, 625, "19:00:00", "v0-rust-macos-pr-desktop-apple-Darwin-arm64-4fcb4bae-bbbb2222"],
        [45, 510, "18:00:00", "v0-rust-ios-pr-aarch64-desktop-ios-Darwin-arm64-4fcb4bae-cccc3333"],
        [46, 515, "19:00:00", "v0-rust-ios-pr-aarch64-desktop-ios-Darwin-arm64-4fcb4bae-dddd4444"],
        [51, 308, "19:00:00", "playwright-chromium-Linux-X64-1.65.2"],
        [52, 308, "17:00:00", "playwright-chromium-macOS-ARM64-1.65.1"],
        [53, 95, "17:00:00", "playwright-webkit-Linux-X64-1.65.1"],
        [54, 96, "19:00:00", "playwright-webkit-Linux-X64-1.65.2"],
        [55, 4, "17:00:00", "pw-merge-cli-Linux-X64-1.65.1"],
        [56, 4, "19:00:00", "pw-merge-cli-Linux-X64-1.65.2"],
        [57, 10, "19:00:00", `d1-migrated-v1-Linux-X64-${hash64New}`],
        [58, 1, "19:00:00", `ui-perf-seed-v2-Linux-X64-${hash64New}`],
        [59, 4, "17:00:00", `ci-ts-Linux-X64-${hash64}`],
        [60, 4, "19:00:00", `ci-ts-Linux-X64-${hash64New}`],
        [61, 1, "17:00:00", `db-query-check-v1-Linux-${hash64}`],
        [62, 1, "19:00:00", `db-query-check-v1-Linux-${hash64New}`],
        [63, 180, "17:00:00", `node-cache-macOS-arm64-pnpm-${hash64}`],
        [64, 181, "19:00:00", `node-cache-macOS-arm64-pnpm-${hash64New}`],
        [65, 382, "19:00:00", "playwright-chromium-webkit-Linux-X64-1.65.2"],
        [66, 35, "17:00:00", "bun-7/QmryP/e10nHn0ivgSAK3UdqOg="],
        [67, 38, "19:00:00", "bun-1JxJYWZA6nckysAgA0k0YFuYi44="],
      ] as const).map(([id, size_in_bytes, time, key]) => ({
        id, size_in_bytes, created_at: `2026-12-16T${time}Z`, key,
      })),
    })
    const prunedIds = execFileSync("jq", ["-r", "-s", "--argjson", "keep", "1", jqFilter], {
      input: samplePayload,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => Number(line.split("\t")[0]))
      .sort((a, b) => a - b)
    expect(prunedIds).toEqual([
      1, 5, 7, 9, 11, 13, 14, 15, 17, 19, 22, 23, 24, 25, 26, 29, 30, 32, 34, 36, 38, 40, 42, 43,
      45, 47, 49, 53, 55, 59, 61, 63, 65,
    ])
  })

  it("keeps staging-*.yml workflows strictly workflow_dispatch-only using real YAML parsing", () => {
    const knipRequire = createRequire(realpathSync(resolve(repositoryRoot, "src/web/node_modules/knip/package.json")))
    const yaml = knipRequire("yaml") as {
      parse: (source: string, options?: { uniqueKeys?: boolean }) => unknown
    }
    const assertWorkflowDispatchOnly = (source: string, label: string) => {
      const parsed = yaml.parse(source, { uniqueKeys: true })
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${label}: workflow must parse to a YAML mapping`)
      }
      const root = parsed as Record<string, unknown>
      const nonCanonicalOnKeys = Object.keys(root).filter(
        (key) => key !== "on" && /^(?:on|true|yes)$/i.test(key),
      )
      if (nonCanonicalOnKeys.length > 0) {
        throw new Error(`${label}: forbidden non-canonical trigger key(s) ${JSON.stringify(nonCanonicalOnKeys)}`)
      }
      const onTrigger = root.on
      if (!onTrigger || typeof onTrigger !== "object" || Array.isArray(onTrigger)) {
        throw new Error(`${label}: workflow on trigger must be a YAML mapping`)
      }
      const triggerKeys = Object.keys(onTrigger as Record<string, unknown>)
      if (triggerKeys.length !== 1 || triggerKeys[0] !== "workflow_dispatch") {
        throw new Error(`${label}: expected exact triggers ["workflow_dispatch"], got ${JSON.stringify(triggerKeys)}`)
      }
    }

    const stagingFiles = readdirSync(workflowRoot)
      .filter((name) => /^staging-[^/]+\.yml$/.test(name))
      .sort()
    expect(stagingFiles.length).toBeGreaterThanOrEqual(3)
    for (const filename of stagingFiles) {
      const text = normalizeWorkflow(readFileSync(resolve(workflowRoot, filename), "utf8"))
      expect(() => assertWorkflowDispatchOnly(text, filename), filename).not.toThrow()
    }

    const bypassCases: Array<[string, string]> = [
      ["col0-comment", "name: X\non:\n  workflow_dispatch:\n# comment\n  push:\njobs: {}\n"],
      ["double-quoted", "name: X\non:\n  workflow_dispatch:\n  \"pull_request\":\njobs: {}\n"],
      ["single-quoted", "name: X\non:\n  workflow_dispatch:\n  'push':\njobs: {}\n"],
      ["space-before-colon", "name: X\non:\n  workflow_dispatch:\n  pull_request :\njobs: {}\n"],
      ["duplicate-on", "name: X\non:\n  workflow_dispatch:\non:\n  push:\njobs: {}\n"],
      ["boolean-true-key", "name: X\non:\n  workflow_dispatch:\ntrue:\n  push:\njobs: {}\n"],
      ["scalar-on", "name: X\non: push\njobs: {}\n"],
      ["array-on", "name: X\non: [workflow_dispatch, push]\njobs: {}\n"],
      ["flow-mapping", "name: X\non: { workflow_dispatch: {}, push: {} }\njobs: {}\n"],
      ["merge-key", "name: X\nx: &extra\n  push:\non:\n  workflow_dispatch:\n  <<: *extra\njobs: {}\n"],
    ]
    for (const [caseName, sample] of bypassCases) {
      expect(() => assertWorkflowDispatchOnly(sample, caseName), caseName).toThrow()
    }
  })

  it("passes explicit validated manifest selections instead of re-running an affected classifier", () => {
    const scope = ciJob("scope")
    expect(scope).toContain("full: ${{ steps.scope.outputs.full }}")
    expect(scope).toContain("base_sha: ${{ steps.scope.outputs.base_sha }}")
    expect(scope).toContain("head_sha: ${{ steps.scope.outputs.head_sha }}")
    expect(scope).toContain("plan_artifact_name: execution-plan-${{ github.run_id }}-${{ github.run_attempt }}")
    expect(scope).toContain("plan_hash: ${{ steps.scope.outputs.plan_hash }}")
    expect(scope).toContain("projection_hashes: ${{ steps.scope.outputs.projection_hashes }}")
    expect(ciWorkflow).not.toContain("--affected")
    expect(ciWorkflow).not.toContain("--reporter=dot")
    expect(ciWorkflow).not.toContain("CI_PROJECTION_VALUE:")
    expect(ciWorkflow).toContain("CI_PROJECTION_HASH:")
    expect(ciJob("ui-e2e-gate")).not.toContain("E2E_MATRIX:")
    expect(ciJob("ui-e2e-gate")).toContain("--plan .ci/execution-plan.json")
    expect(ciJob("desktop-rust-linux")).toContain("DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -qq")
    expect(ciJob("static-checks")).toContain("CI_PROJECTION_NAME: static_tasks")
    for (const job of windowsTestJobs) {
      expect(ciJob(job)).toContain("CI_PROJECTION_NAME: windows_suites")
    }
  })

  it("runs validated native task groups and the canonical unit entry", () => {
    const staticChecks = ciJob("static-checks")
    for (const group of ["static_tasks", "build_tasks", "knip_tasks"]) expect(staticChecks).toContain("--plan-group " + group)
    expect(staticChecks.match(/pnpm install --frozen-lockfile/g)).toHaveLength(1)
    const linuxUnit = ciJob("test-linux-unit")
    expect(linuxUnit).toContain("node scripts/ci/runners/run-unit-tests.mjs")
    expect(linuxUnit).toContain('--shard "${{ matrix.shard }}/${{ matrix.total }}"')
    expect(linuxUnit).toContain('--receipt ".ci/unit-execution-shard-${{ matrix.shard }}.json"')
    const tagFetchIdx = linuxUnit.indexOf("- name: Fetch latest live release tag for migration contracts")
    expect(tagFetchIdx).toBeGreaterThan(-1)
    expect(tagFetchIdx).toBeLessThan(linuxUnit.indexOf("- name: Run selected unit files"))
    expect(linuxUnit).toContain('.ci/execution-plan.json')
    expect(linuxUnit).toContain('d1-destructive-migration-contract')
    expect(linuxUnit).toContain("git ls-remote --tags --refs origin 'refs/tags/v[0-9]*.[0-9]*.*'")
    expect(linuxUnit).toContain("sort -t. -k1.2,1n -k2,2n -k3,3n")
    expect(linuxUnit).toContain(
      'git fetch --no-tags --depth=1 origin "refs/tags/${latest_tag}:refs/tags/${latest_tag}"',
    )
    const linux = ciJob("test-linux")
    expect(linux).toContain("node scripts/ci/runners/merge-unit-coverage.mjs")
    const windowsDaemon = ciJob("test-windows-daemon")
    expect(windowsDaemon).toContain('shard: ["unit-1", "unit-2", "packed"]')
    expect(windowsDaemon).toContain("pnpm --filter @alook/daemon test:unit --shard=1/2")
    expect(windowsDaemon).toContain("pnpm --filter @alook/daemon test:unit --shard=2/2")
    expect(windowsDaemon).toContain("pnpm --filter @alook/daemon test:packed")
    expect(windowsDaemon.match(/VITEST_MAX_WORKERS: 1/g)).toHaveLength(1)
    expect(ciJob("test-windows")).toContain('node scripts/ci/runners/run-turbo.mjs run test "${filters[@]}"')
  })

  it("strips excluded package tasks when --plan-group is combined with --filter=!<pkg>", () => {
    expect(
      filterPlanGroupTasks(
        ["@alook/app#build", "@alook/web#build", "@alook/web#build:blog", "@alook/ws-do#build"],
        ["--filter=!@alook/web"],
      ),
    ).toEqual(["@alook/app#build", "@alook/ws-do#build"])
    expect(
      filterPlanGroupTasks(
        ["@alook/web#build", "@alook/web#build:auth"],
        ["--filter", "!@alook/web"],
      ),
    ).toEqual([])
    expect(
      filterPlanGroupTasks(
        ["@alook/app#build", "@alook/web#build"],
        ["--concurrency=2"],
      ),
    ).toEqual(["@alook/app#build", "@alook/web#build"])
    expect(
      filterPlanGroupTasks(
        ["@alook/web#lint", "@alook/web#typecheck", "@alook/shared#lint"],
        ["--exclude-task=@alook/web#lint"],
      ),
    ).toEqual(["@alook/web#typecheck", "@alook/shared#lint"])
    expect(
      filterPlanGroupTasks(
        ["@alook/web#lint", "@alook/web#typecheck"],
        ["--exclude-task", "@alook/web#lint"],
      ),
    ).toEqual(["@alook/web#typecheck"])
    expect(
      stripPlanGroupArgs(["--exclude-task=@alook/web#lint", "--concurrency=2", "--exclude-task", "@alook/app#lint"]),
    ).toEqual(["--concurrency=2"])
  })

  it("runs daemon unit tests concurrently while dedicated real/packed suites stay serial", () => {
    const daemonPackedVitestConfig = readFileSync(
      resolve(repositoryRoot, "src/daemon/vitest.packed.config.mts"),
      "utf8",
    )
    expect(daemonVitestConfig).toContain('name: "daemon-node"')
    expect(daemonVitestConfig).toContain("groupOrder: 1")
    expect(daemonVitestConfig).toContain("exclude: [...DAEMON_PACKED_TESTS]")
    expect(daemonVitestConfig).not.toContain("maxWorkers: 1")
    expect(daemonPackedVitestConfig).toContain('name: "daemon-pack"')
    expect(daemonPackedVitestConfig).toContain("fileParallelism: false")
    expect(daemonPackedVitestConfig).toContain("groupOrder: 2")
    expect(rootVitestConfig).toContain('"src/daemon/vitest.packed.config.mts"')
    expect(daemonPackage.scripts["test:packed"]).toContain("--config vitest.packed.config.mts")
    expect(daemonPackage.scripts["test:packed"]).toContain("--no-file-parallelism")
  })

  it("builds native unit prerequisites before unit shards and serial native/packed phases", () => {
    const linuxUnit = ciJob("test-linux-unit")
    const unitBuildStart = linuxUnit.indexOf("- name: Build native unit prerequisites")
    expect(unitBuildStart).toBeGreaterThan(-1)
    expect(linuxUnit).toContain("run: node scripts/ci/runners/run-turbo.mjs --plan-group unit_build_tasks")
    expect(linuxUnit.indexOf("- name: Run selected unit files")).toBeGreaterThan(unitBuildStart)

    const linuxRuntime = ciJob("test-linux-runtime")
    const runtimeBuildStart = linuxRuntime.indexOf("- name: Build native unit prerequisites")
    expect(runtimeBuildStart).toBeGreaterThan(-1)
    expect(linuxRuntime).toContain("run: node scripts/ci/runners/run-turbo.mjs --plan-group unit_build_tasks")
    expect(linuxRuntime.indexOf("- name: Run selected workerd runtime tests")).toBeGreaterThan(runtimeBuildStart)

    const linuxNative = ciJob("test-linux-native")
    const nativeBuildStart = linuxNative.indexOf("- name: Build native unit prerequisites")
    expect(nativeBuildStart).toBeGreaterThan(-1)
    expect(linuxNative).toContain("run: node scripts/ci/runners/run-turbo.mjs --plan-group unit_build_tasks")
    for (const phase of ["Run selected daemon real-process tests", "Run selected package artifact tests"]) {
      expect(linuxNative.indexOf("- name: " + phase)).toBeGreaterThan(nativeBuildStart)
    }
  })

  it("runs each direct Worker Node and runtime project once through its standard test task", () => {
    const vitestPluginVersion = directWorkerModules[0]
      .packageJson.devDependencies["@cloudflare/vitest-plugin"]
    expect(vitestPluginVersion).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)

    const projectNames: string[] = []
    for (const module of directWorkerModules) {
      expect(module.packageJson.scripts.test).toBe("vitest run --config " + (module.name === "web" ? "vitest.workspace.config.mts" : "vitest.config.mts"))
      expect(module.packageJson.scripts["test:runtime"]).toContain("vitest.runtime.config.mts")
      expect(module.packageJson.scripts).not.toHaveProperty("test:workers")
      expect(module.packageJson.devDependencies["@cloudflare/vitest-plugin"])
        .toBe(vitestPluginVersion)
      const expectedProjects = 1
      expect(module.workspaceConfig.match(/vitest\.config\.mts/g)).toHaveLength(expectedProjects)
      if (module.name === "web") {
        expect(module.workspaceConfig).not.toContain("vitest.runtime.config.mts")
        expect(module.packageJson.scripts["test:runtime"]).toContain("vitest.runtime.config.mts")
      } else expect(module.workspaceConfig.match(/vitest\.runtime\.config\.mts/g)).toHaveLength(expectedProjects)
      if (module.name === "web") expect(module.workspaceConfig).toContain("./vitest.dom.config.mts")
      else expect(module.workspaceConfig).not.toContain("vitest.dom.config.mts")

      const nodeProject = `${module.name}-node`
      const runtimeProject = `${module.name}-runtime`
      expect(module.nodeConfig).toContain(`name: "${nodeProject}"`)
      expect(module.runtimeConfig).toContain(`name: "${runtimeProject}"`)
      expect(module.runtimeConfig).toContain("cloudflareTest({")
      expect(module.runtimeConfig).toContain('wrangler: { configPath: "./wrangler.toml" }')
      expect(module.wranglerConfig).not.toContain("service_binding_extra_handlers")
      projectNames.push(nodeProject, runtimeProject)
    }
    expect(new Set(projectNames).size).toBe(projectNames.length)
    expect(ciJob("test-linux-unit")).toContain("node scripts/ci/runners/run-unit-tests.mjs")
  })


  it("verifies the Blog artifact from the same producer before dry-run", () => {
    const blog = ciJob("blog-build")
    expect(blog).toContain("needs: [scope, ui-e2e-build]")
    expect(blog).toContain("e2e-build-artifact.mjs verify")
    expect(blog).toContain("verify:blog-dry-run")
    expect(blog.indexOf("e2e-build-artifact.mjs verify")).toBeLessThan(blog.indexOf("verify:blog-dry-run"))
    expect(blog).not.toMatch(/exec (?:tsc|eslint|vitest)\b|run build:blog|opennextjs-cloudflare build/)
  })

  it("collects Node/jsdom via V8 and workerd via Istanbul into one canonical Istanbul report", () => {
    expect(rootPackageJson.devDependencies.vitest).toBeTypeOf("string")
    expect(rootPackageJson.devDependencies["@vitest/coverage-istanbul"]).toBe(rootPackageJson.devDependencies.vitest)
    expect(rootPackageJson.devDependencies["@vitest/coverage-v8"]).toBe(rootPackageJson.devDependencies.vitest)
    expect(rootVitestConfig).toContain('provider: "istanbul"')
    expect(rootVitestConfig).toContain('"src/**/*.{ts,tsx,js,jsx}"')
    expect(rootVitestConfig).toContain('"src/desktop/scripts/**/*.mjs"')
    expect(rootVitestConfig).toContain('"**/test-runtime/**"')
    expect(rootVitestConfig).toContain('"**/test-harness.ts"')
    expect(rootVitestConfig).toContain('"**/react-dom-harness.ts"')
    expect(rootVitestConfig).toContain('"**/react-dom-setup.ts"')
    for (const project of [
      "src/shared",
      "src/web",
      "src/web/vitest.dom.config.mts",
      "src/web/auth/vitest.config.mts",
      "src/web/auth/vitest.runtime.config.mts",
      "src/daemon",
      "src/daemon/agent-driver",
      "src/email-worker",
      "src/ws-do",
      "src/queue-worker",
      "src/api",
      "src/app",
      "tests/utils",
      "scripts/ci",
    ]) {
      expect(rootVitestConfig).toContain(`"${project}"`)
    }
    expect(rootVitestConfig).not.toMatch(/vitest(?:\.[^"']+)?\.config\.ts\b/)
    expect(rootVitestConfig).toContain('with { type: "json" }')
    expect(ciWorkflow).not.toContain("VITE_CONFIG_NATIVE_IGNORE_WARNING")
    for (const [index, module] of directWorkerModules.entries()) {
      expect(rootVitestConfig).toContain(`"src/${module.name}"`)
      expect(
        rootVitestConfig.match(
          new RegExp(`src/${module.name}/vitest\\.runtime\\.config\\.mts`, "g"),
        ),
      ).toHaveLength(1)
      expect(module.runtimeConfig).toContain(`sequence: { groupOrder: ${index + 10} }`)
    }
    expect(directWorkerModules[3].runtimeConfig).toContain('main: "./custom-worker.ts"')
    expect(directWorkerModules[3].runtimeConfig).toContain('wrangler: { configPath: "./wrangler.toml" }')
  })

  it("keeps sharded unit execution receipts and rejects invalid merged coverage before upload", () => {
    const linuxUnit = ciJob("test-linux-unit")
    expect(linuxUnit).toContain('--shard "${{ matrix.shard }}/${{ matrix.total }}"')
    expect(linuxUnit).toContain('--receipt ".ci/unit-execution-shard-${{ matrix.shard }}.json"')
    expect(linuxUnit).toContain('args+=(--coverage)')
    const shardUpload = linuxUnit.match(/      - name: Upload unit shard evidence\n[\s\S]*?(?=\n      - name:|$)/)?.[0] || ""
    expect(shardUpload).toContain(".ci/unit-execution-shard-${{ matrix.shard }}.json")
    expect(shardUpload).toContain(".vitest-reports/unit-shard-${{ matrix.shard }}.blob")
    expect(shardUpload).toContain("coverage/coverage-final.json")
    expect(shardUpload).toContain("if: ${{ !cancelled() }}")
    expect(shardUpload).toContain("if-no-files-found: error")

    const linuxRuntime = ciJob("test-linux-runtime")
    expect(linuxRuntime).toContain("--runtime-split only")
    expect(linuxRuntime).toContain('--shard "${RUNTIME_SHARD}/${RUNTIME_SHARD}"')
    expect(linuxRuntime).toContain("if: needs.scope.outputs.run_linux_runtime == 'true'")

    const linux = ciJob("test-linux")
    expect(linux).toContain("needs: [scope, test-linux-unit, test-linux-runtime, test-linux-native]")
    expect(linux).toContain("pattern: unit-shard-${{ github.run_id }}-*")
    expect(linux).not.toContain("pattern: unit-shard-${{ github.run_id }}-${{ github.run_attempt }}-*")
    expect(linux).toContain("node scripts/ci/runners/merge-unit-coverage.mjs")
    expect(linux).toContain('--run-id "${{ github.run_id }}"')
    expect(linux).toContain('--max-attempt "${{ github.run_attempt }}"')
    expect(linux).toContain("--output-blobs-dir .vitest-reports")
    expect(linux).toContain("if: ${{ !cancelled() && env.RUN_COVERAGE == 'true' }}")
    expect(linux).toContain("verify-coverage-plan.mjs")
    expect(linux).toContain("report-changed-patch-coverage.mjs")
    expect(linux).toContain("--min-pct 95")
    expect(linux).toContain("fetch-depth: 2")
    expect(linux).toContain("coverage/coverage-final.json")
    const upload = linux.match(/      - name: Upload unit execution evidence\n[\s\S]*?(?=\n      - name:|$)/)?.[0] || ""
    const reports = upload.match(/          path: \|\n((?:            [^\n]+\n)+)/)?.[1]
      ?.trim().split("\n").map(path => path.trim())
    expect(reports).toEqual([".ci/unit-execution.json", ".vitest-reports/"])
    expect(upload).not.toMatch(/include-hidden-files:\s*true/i)
    expect(upload).toContain("if: ${{ !cancelled() }}")
    expect(upload).toContain("if-no-files-found: error")
  })

  it("runs real-process and packed tests in parallel with unit shards before final coverage upload", () => {
    const linuxUnit = ciJob("test-linux-unit")
    expect(linuxUnit).toContain("timeout-minutes: 20")
    expect(linuxUnit).toContain("RUN_COVERAGE: ${{ needs.scope.outputs.execution_mode != 'main-smoke' }}")

    const linuxRuntime = ciJob("test-linux-runtime")
    const runtimeBuildStart = linuxRuntime.indexOf("- name: Build native unit prerequisites")
    expect(runtimeBuildStart).toBeGreaterThan(-1)
    expect(linuxRuntime).toContain("run: node scripts/ci/runners/run-turbo.mjs --plan-group unit_build_tasks")
    expect(linuxRuntime.indexOf("- name: Run selected workerd runtime tests")).toBeGreaterThan(runtimeBuildStart)

    const linuxNative = ciJob("test-linux-native")
    expect(linuxNative).toContain("timeout-minutes: 15")
    expect(linuxNative).toContain("if: needs.scope.outputs.run_linux_native == 'true'")
    expect(linuxNative).toContain("pnpm --filter @alook/daemon exec vitest run --no-file-parallelism")
    for (const path of ["src/cli/daemon-lifecycle.real.test.ts", "src/cli/diagnostics-lifecycle.real.test.ts", "src/cli/daemon-stop.test.ts"]) {
      expect(linuxNative.slice(linuxNative.indexOf("- name: Run selected daemon real-process tests"))).toContain(path)
    }
    expect(linuxNative).toContain("pnpm --filter @alook/agent-driver exec vitest run --no-file-parallelism src/pack.test.ts")
    expect(linuxNative).toContain("pnpm --filter @alook/daemon exec vitest run --config vitest.packed.config.mts --no-file-parallelism src/version.packed.test.ts src/agent-driver-bundle.packed.test.ts src/cli/daemon-self-update.real.test.ts")

    const linux = ciJob("test-linux")
    expect(linux).toContain("timeout-minutes: 10")
    expect(linux).toContain("RUN_COVERAGE: ${{ needs.scope.outputs.execution_mode != 'main-smoke' }}")
    expect(linux.match(/codecov\/codecov-action/g)).toHaveLength(1)
    expect(linux).toContain("files: ./coverage/coverage-final.json")
    expect(linux).toContain("fail_ci_if_error: true")
    const phases = [
      "Download unit shard artifacts",
      "Merge unit shard receipts and coverage",
      "Verify selected coverage",
      "Enforce changed patch coverage",
      "Upload unit execution evidence",
      "Upload coverage",
    ].map(phase => linux.indexOf("- name: " + phase))
    expect(phases.every((position, index) => position >= 0 && (!index || position > phases[index - 1]!))).toBe(true)
    const patchStep = linux.match(
      /      - name: Enforce changed patch coverage\n[\s\S]*?(?=\n      - name:|$)/,
    )?.[0] || ""
    expect(patchStep).toContain("if: ${{ !cancelled() && env.RUN_COVERAGE == 'true' }}")
    expect(patchStep).toContain('DISPATCH_MODE" == "characterization"')
    expect(patchStep).toContain('EVENT_NAME" == "pull_request" || "$EVENT_NAME" == "merge_group"')
    expect(patchStep).toContain("git rev-parse --verify HEAD^2")
    expect(patchStep).toContain('DIFF_BASE="$(git rev-parse HEAD^1)"')
    expect(patchStep).toContain("node scripts/ci/runners/report-changed-patch-coverage.mjs")
    expect(patchStep).toContain("--base \"$DIFF_BASE\"")
    expect(patchStep).toContain("--min-pct 95")
    const coverageUpload = linux.match(
      /      - name: Upload coverage plan evidence\n[\s\S]*?(?=\n      - name:|$)/,
    )?.[0] || ""
    expect(coverageUpload).toContain("${{ runner.temp }}/patch-coverage-report.json")
    expect(ciWorkflow).not.toMatch(/^  coverage:/m)
    expect(rootPackageJson.scripts).not.toHaveProperty("coverage:workers")
  })

  it("replaces platform mocks only after stronger workerd coverage exists", () => {
    const readRepo = (path: string) => readFileSync(
      resolve(import.meta.dirname, `../../../${path}`),
      "utf8",
    )
    const wsRuntime = readRepo("src/ws-do/test-runtime/worker.runtime.test.ts")
    const webRuntime = readRepo("src/web/test-runtime/worker.runtime.test.ts")
    const emailNode = readRepo("src/email-worker/src/index.test.ts")
    const emailRuntime = readRepo("src/email-worker/test-runtime/worker.runtime.test.ts")
    const queueNode = readRepo("src/queue-worker/src/index.test.ts")
    const queueRuntime = readRepo("src/queue-worker/test-runtime/worker.runtime.test.ts")

    expect(existsSync(resolve(import.meta.dirname, "../../../src/ws-do/src/rate-limit-do.test.ts"))).toBe(false)
    expect(wsRuntime).toContain("persists the counter across stubs for the same Durable Object id")
    expect(wsRuntime).toContain("resets expired storage and rejects invalid Durable Object requests")

    expect(existsSync(resolve(import.meta.dirname, "../../../src/web/src/lib/worker-runtime.test.ts"))).toBe(false)
    expect(webRuntime).toContain("serves /c/* application routes with SPA fallback and private no-store headers")
    expect(webRuntime).toContain("dynamically merges BLOG_WORKER posts into /sitemap.xml and /llms.txt")

    expect(emailNode).not.toContain('describe("fetch() routing"')
    expect(emailNode).not.toContain('describe("IMAP management routes"')
    expect(emailRuntime).toContain("serves health and rejects retired mail routes")
    expect(emailRuntime).toContain("keeps deployed IMAP objects inert without deleting their retained storage")

    expect(queueNode).not.toContain("returns 400 on invalid JSON body")
    expect(queueNode).not.toContain("returns 405 for non-POST methods")
    expect(queueNode).not.toContain("returns 200 { status: ok } for GET /health")
    expect(queueRuntime).toContain("rejects invalid JSON and non-POST dev requests at the real entrypoint")
    expect(queueRuntime).toContain("loads production migrations and serves the production entrypoint")
  })
})

describe("Desktop window contract", () => {
  it("delegates external file drops to the webview attachment lifecycle", () => {
    const mainWindow = desktopConfig.app?.windows?.find((window) => window.label === "main")
    expect(mainWindow?.dragDropEnabled).toBe(false)
  })
})

describe("Desktop updater release", () => {
  const knipRequire = createRequire(realpathSync(resolve(repositoryRoot, "src/web/node_modules/knip/package.json")))
  const yaml = knipRequire("yaml") as {
    parse(source: string): {
      on?: Record<string, unknown>
      jobs: Record<string, {
        environment?: string
        permissions?: Record<string, string>
        steps?: Array<{
          name?: string
          uses?: string
          if?: string
          with?: Record<string, unknown>
          env?: Record<string, string>
          run?: string
        }>
      }>
    }
  }

  it("keeps every build private until one publisher revalidates all four stages", () => {
    const parsedDesktop = yaml.parse(desktopReleaseWorkflow)
    expect(autoTagReleaseWorkflow).toContain('--title "$TAG"')
    expect(desktopReleaseWorkflow.match(/contents: write/g)).toHaveLength(1)
    expect(parsedDesktop.jobs["build-unix"].permissions).toEqual({ contents: "read" })
    expect(parsedDesktop.jobs["build-windows"].environment).toBe("windows-signing")
    expect(parsedDesktop.jobs["build-windows"].permissions).toEqual({ contents: "read", "id-token": "write" })
    expect(parsedDesktop.jobs["verify-upgrade-gate"].permissions).toEqual({ contents: "read", checks: "read" })
    expect(parsedDesktop.jobs.publish.permissions).toEqual({ contents: "write" })
    expect(parsedDesktop.jobs["sync-release-manifest"].permissions).toEqual({ contents: "read", "id-token": "write" })
    expect(desktopReleaseWorkflow).toContain("group: desktop-release-${{ github.ref }}")
    expect(desktopReleaseWorkflow).toContain("cancel-in-progress: false")
    expect(desktopReleaseWorkflow).toContain("needs: [verify-upgrade-gate, build-unix, build-windows]")
    expect(desktopReleaseWorkflow).toMatch(/uses: actions\/upload-artifact@[a-f0-9]{40}(?:\s+#.*)?$/m)
    expect(desktopReleaseWorkflow).toMatch(/uses: actions\/download-artifact@[a-f0-9]{40}(?:\s+#.*)?$/m)
    expect(desktopReleaseWorkflow).toContain("pattern: desktop-release-*")
    expect(desktopReleaseWorkflow).toContain("merge-multiple: false")
    expect(desktopReleaseWorkflow).toContain("desktop-release-artifacts.mjs aggregate")
    expect(desktopReleaseWorkflow).toContain("desktop-release-artifacts.mjs verify-published")
    expect(desktopReleaseWorkflow).toContain("desktop-release-artifacts.mjs assert-publishable")
    expect(desktopReleaseWorkflow).toContain("for attempt in {1..30}")
    expect(desktopReleaseWorkflow).toContain('releases/tags/$TAG')
    expect(desktopReleaseWorkflow).toContain('git fetch --force --no-tags origin "refs/tags/$TAG:refs/tags/$TAG"')
    expect(desktopReleaseWorkflow).toContain('git rev-parse "$TAG^{commit}"')
    expect(desktopReleaseWorkflow).toContain('[[ "$tag_commit" == "$GITHUB_SHA" ]]')
    expect(desktopReleaseWorkflow).not.toContain("--clobber")
    expect(desktopReleaseArtifacts).toContain("Desktop release namespace is immutable and must start empty")
    expect(desktopReleaseArtifacts).toContain("unexpected desktop asset candidates")
    expect(desktopReleaseWorkflow).not.toContain("releaseId:")
    expect(desktopReleaseWorkflow).not.toContain("uploadUpdaterJson")
    expect(desktopReleaseWorkflow).not.toContain("tagName:")
    expect(desktopReleaseWorkflow).not.toContain("releaseName:")
    expect(desktopReleaseWorkflow).not.toContain("releaseBody:")
    expect(desktopReleaseWorkflow).not.toContain("releaseDraft:")
    expect(desktopReleaseWorkflow).not.toContain("prerelease:")
    const aggregate = desktopReleaseWorkflow.indexOf("desktop-release-artifacts.mjs aggregate")
    const releaseLookup = desktopReleaseWorkflow.indexOf("Resolve existing release after every verification gate")
    const binaryUpload = desktopReleaseWorkflow.indexOf("Upload verified binary and signature assets")
    const metadataUpload = desktopReleaseWorkflow.indexOf("Upload latest.json last")
    expect(aggregate).toBeLessThan(releaseLookup)
    expect(releaseLookup).toBeLessThan(binaryUpload)
    expect(binaryUpload).toBeLessThan(metadataUpload)
  })

  it("builds exact self-contained updater assets and one deterministic thirteen-key latest.json", () => {
    expect(desktopConfig.bundle?.createUpdaterArtifacts).toBe(true)
    expect(desktopConfig.plugins?.updater?.endpoints).toEqual([
      "https://alook.ai/api/desktop/update/{{target}}/{{arch}}/{{current_version}}?bundle_type={{bundle_type}}",
    ])
    expect(desktopConfig.plugins?.updater?.allowDowngrades).toBe(false)
    expect(desktopConfig.plugins?.updater?.requireSignedVersion).toBe(true)
    expect(desktopReleaseWorkflow).toContain("TAURI_SIGNING_PRIVATE_KEY:")
    expect(desktopReleaseWorkflow).toContain("ubuntu-22.04-arm")
    expect(desktopReleaseWorkflow).toContain("aarch64-unknown-linux-gnu")
    expect(desktopReleaseWorkflow).toContain("stage-target: linux-aarch64")
    expect(desktopReleaseWorkflow).toContain('APPIMAGE_EXTRACT_AND_RUN: "1"')
    expect(desktopReleaseWorkflow).toContain("Alook_${VERSION}_arm64.deb")
    expect(desktopReleaseWorkflow).toContain("Alook-${VERSION}-1.aarch64.rpm")
    expect(desktopReleaseWorkflow).toContain("Alook_${VERSION}_aarch64.AppImage")
    expect(desktopReleaseWorkflow).not.toContain("v1Compatible")
    expect(desktopReleaseWorkflow).not.toContain("_x64_en-US.msi")
    expect(desktopReleaseArtifacts).not.toContain(".nsis.zip")
    expect(desktopReleaseArtifacts).not.toContain(".msi.zip")
    expect(desktopReleaseArtifacts).not.toContain('"windows-x86_64-msi"')
    for (const platform of [
      "darwin-aarch64",
      "darwin-aarch64-app",
      "darwin-x86_64",
      "darwin-x86_64-app",
      "linux-aarch64",
      "linux-aarch64-appimage",
      "linux-aarch64-deb",
      "linux-aarch64-rpm",
      "linux-x86_64",
      "linux-x86_64-appimage",
      "linux-x86_64-deb",
      "linux-x86_64-rpm",
      "windows-x86_64-nsis",
    ]) {
      expect(desktopReleaseArtifacts).toContain(`"${platform}"`)
    }
    expect(releaseManifestLib).toContain('"darwin-aarch64-app"')
    expect(releaseManifestLib).toContain('"linux-x86_64-appimage"')
    expect(releaseManifestLib).toContain('"linux-x86_64-deb"')
    expect(releaseManifestLib).toContain('"linux-x86_64-rpm"')
    expect(releaseManifestLib).toContain('"linux-aarch64-appimage"')
    expect(releaseManifestLib).toContain('"linux-aarch64-deb"')
    expect(releaseManifestLib).toContain('"linux-aarch64-rpm"')
    expect(releaseManifestLib).toContain('"windows-x86_64-nsis"')
    expect(desktopUpdateRoute).toContain("isDesktopUpdaterPlatformKey")
    expect(desktopUpdateRoute).toContain("readReleaseManifestFromKv")
  })

  it("keeps Windows NSIS-only bundle targets, downgrade block, and hooks.nsh safety invariants locked", async () => {
    const { REQUIRED_PLATFORM_KEYS, targetSpec } = await import("../release/desktop-release-artifacts.mjs")
    expect(REQUIRED_PLATFORM_KEYS).toHaveLength(13)
    expect(REQUIRED_PLATFORM_KEYS).not.toContain("windows-x86_64")
    expect(REQUIRED_PLATFORM_KEYS).not.toContain("windows-x86_64-msi")
    expect(desktopWindowsConfig.bundle?.targets).toEqual(["nsis"])
    expect(desktopWindowsConfig.bundle?.windows?.allowDowngrades).toBe(false)
    expect(desktopWindowsConfig.bundle?.windows?.nsis?.installerHooks).toBe("windows/hooks.nsh")
    const windowsSpecSources = targetSpec("windows-x86_64", "0.1.110")
      .filter((entry) => !entry.roles.includes("signature"))
      .map((entry) => entry.source.split("/")[1])
    expect(windowsSpecSources).toEqual(["nsis"])
    expect(desktopWindowsHooks).not.toMatch(/\bwmic\b/i)
    expect(desktopWindowsHooks).not.toContain('RMDir /r "$INSTDIR"')
    expect(desktopWindowsHooks).toContain("!macro NSIS_HOOK_PREINSTALL")
    expect(desktopWindowsHooks).toContain("!macro NSIS_HOOK_POSTUNINSTALL")
    expect(desktopWindowsHooks).toContain("$UpdateMode <> 1")
    expect(desktopWindowsHooks).toContain("StartupApproved\\Run")
    expect(desktopWindowsHooks).toContain("/TIMEOUT=")
    expect(desktopWindowsHooks).toContain("WriteErrorToConsole")
    expect(desktopWindowsHooks).toContain('RMDir "$INSTDIR"')
  })

  it("keeps Linux desktop bundle targets aligned with release artifacts and excludes pacman", async () => {
    const { targetSpec } = await import("../release/desktop-release-artifacts.mjs")
    const linuxTargets = desktopLinuxConfig.bundle?.targets
    expect(Array.isArray(linuxTargets)).toBe(true)
    expect(linuxTargets).toEqual(["deb", "rpm", "appimage"])
    expect(linuxTargets).not.toContain("pacman")
    expect(linuxTargets).not.toContain("all")
    expect(desktopLinuxConfig.bundle?.linux?.deb?.recommends).toEqual(["libayatana-appindicator3-1"])
    expect(desktopLinuxConfig.bundle?.linux?.rpm?.recommends).toEqual(["libayatana-appindicator-gtk3"])
    expect(desktopReleaseWorkflow).toContain("libayatana-appindicator3-dev")
    expect(desktopReleaseWorkflow).not.toContain("libappindicator3-dev")
    for (const target of ["linux-x86_64", "linux-aarch64"]) {
      const linuxSpecSources = targetSpec(target, "0.1.110")
        .filter((entry) => !entry.roles.includes("signature"))
        .map((entry) => entry.source.split("/")[1])
      expect(linuxSpecSources, target).toEqual(linuxTargets)
    }
  })

  it("uses an inline unsigned-build overlay without mutating tracked configuration", () => {
    expect(desktopBuildScript).toContain(
      `--config '{"bundle":{"createUpdaterArtifacts":false}}'`,
    )
    expect(desktopBuildScript).not.toContain("tauri.conf.json")
    expect(desktopBuildScript).not.toMatch(/\b(?:cp|mv|sed)\b/)
    expect(desktopBuildScript).not.toContain(".bak")
  })

  it("keeps local ad-hoc signing while release builds use Developer ID notarization", () => {
    expect(desktopMacConfig.bundle?.macOS?.signingIdentity).toBe("-")
    expect(desktopMacConfig.bundle?.macOS?.hardenedRuntime).toBe(true)
    expect(desktopMacConfig.bundle?.macOS?.infoPlist).toBe("Info.macos.plist")
    expect(desktopMacConfig.bundle?.macOS?.entitlements).toBeUndefined()
    const desktopMacInfoPlist = readFileSync(
      resolve(repositoryRoot, "src/desktop/src-tauri/Info.macos.plist"),
      "utf8",
    )
    expect(desktopMacInfoPlist).toContain("<key>CFBundleIconName</key>")
    expect(desktopMacInfoPlist).toContain("<string>Alook</string>")
    expect(existsSync(desktopEntitlementsPath)).toBe(false)
    expect(desktopReleaseWorkflow).toContain("APPLE_CERTIFICATE:")
    expect(desktopReleaseWorkflow).toContain("APPLE_CERTIFICATE_PASSWORD:")
    expect(desktopReleaseWorkflow).toContain("APPLE_SIGNING_IDENTITY:")
    expect(desktopReleaseWorkflow).toContain("APPLE_TEAM_ID:")
    expect(desktopReleaseWorkflow).toContain('ALOOK_REQUIRE_APPLE_TEAM_ID: "1"')
    expect(desktopReleaseWorkflow).toContain("APPLE_API_ISSUER:")
    expect(desktopReleaseWorkflow).toContain("APPLE_API_KEY_PATH:")
    expect(desktopReleaseWorkflow).toContain('"MacOS/alook-cli-shim": shimBin')
    expect(desktopReleaseWorkflow).toContain("Build Linux CLI shim")
    expect(desktopReleaseWorkflow).toContain("ALOOK_LINUX_SHIM_TAURI_CONFIG")
    expect(desktopReleaseWorkflow).toContain("scripts/ci/release/compile-macos-icon.mjs")
    expect(desktopReleaseWorkflow).toContain("src/desktop/src-tauri/icons/Alook.icon")
    expect(desktopReleaseWorkflow).toContain("src/desktop/src-tauri/icons/AlookComputerUse.icon")
    expect(desktopReleaseWorkflow).toContain('--icon "$icons_dir/helper/icon.icns"')
    expect(desktopReleaseWorkflow).toContain('--assets-car "$icons_dir/helper/Assets.car"')
    expect(desktopReleaseWorkflow).toContain("--icon-name AlookComputerUse")
    expect(desktopReleaseWorkflow).toContain('"Resources/Assets.car": alookAssetsCar')
    expect(desktopReleaseWorkflow).toContain("ALOOK_MACOS_ICONS_DIR")
    expect(ciWorkflow).toContain("Verify macOS Liquid Glass icons")
    expect(ciWorkflow).toContain("--verify-icns src/desktop/src-tauri/icons/icon.icns")
    expect(desktopReleaseWorkflow).toContain("Clean temporary macOS signing material")
    expect(desktopReleaseWorkflow).toContain("if: always() && runner.os == 'macOS'")
    const persistedMacCleanupPath = desktopReleaseWorkflow.indexOf('echo "ALOOK_MACOS_P12_PATH=$p12_path"')
    const firstMacSecretWrite = desktopReleaseWorkflow.indexOf("base64 -D > \"$p12_path\"")
    expect(persistedMacCleanupPath).toBeGreaterThan(-1)
    expect(persistedMacCleanupPath).toBeLessThan(firstMacSecretWrite)
    expect(desktopReleaseWorkflow).not.toContain("ALOOK_MACOS_KEYCHAIN_PASSWORD=")
    expect(desktopMacVerifier).toContain("codesign --verify --deep --strict")
    expect(desktopMacVerifier).toContain("flags=.*runtime")
    expect(desktopMacVerifier).toContain("xcrun stapler validate")
    expect(desktopMacVerifier).toContain("spctl --assess --type execute")
    expect(desktopMacVerifier).toContain("CFBundleShortVersionString")
    expect(desktopMacVerifier).toContain("CFBundleIconName")
    expect(desktopMacVerifier).toContain("Contents/Resources/Assets.car")
    expect(desktopMacVerifier).toContain("compile-macos-icon.mjs")
    expect(desktopMacVerifier).toContain("--verify-assets-car")
    expect(desktopMacVerifier).toContain("AlookComputerUse")
    expect(desktopMacVerifier).toContain("com.apple.security.get-task-allow")
    expect(desktopMacVerifier).toContain("Contents/MacOS/alook-cli-shim")
    expect(desktopMacVerifier).toContain("verify-minisign.mjs")
    expect(desktopReleaseWorkflow).toContain("EXPECTED_VERSION:")
    expect(desktopReleaseWorkflow).toContain("Developer ID signed")
    expect(desktopReleaseWorkflow).not.toContain("ad-hoc signed and are not notarized")
    expect(desktopReleaseWorkflow).not.toContain("Privacy & Security")
  })

  it("keeps macOS minimumSystemVersion 13.3 aligned across bundle, CI, Podfile, icon, and verifier", () => {
    const expectedMinMacos = "13.3"
    expect(desktopMacConfig.bundle?.macOS?.minimumSystemVersion).toBe(expectedMinMacos)

    expect(iosPodfile).toContain(`platform :osx, '${expectedMinMacos}'`)
    expect(iosPodfile).not.toContain("platform :osx, '11.0'")
    expect(iosPodfile).toContain("platform :ios, '15.0'")

    const parsedCi = sharedYaml.parse(ciWorkflow, { uniqueKeys: true }) as {
      jobs?: Record<string, { env?: Record<string, string> }>
    }
    expect(parsedCi.jobs?.["desktop-apple"]?.env?.MACOSX_DEPLOYMENT_TARGET).toBe(expectedMinMacos)

    const compileMacosIconScript = readFileSync(
      resolve(repositoryRoot, "scripts/ci/release/compile-macos-icon.mjs"),
      "utf8",
    )
    expect(compileMacosIconScript).toContain(`const DEFAULT_MIN_MACOS = "${expectedMinMacos}"`)
    expect(compileMacosIconScript).not.toContain('const DEFAULT_MIN_MACOS = "11.0"')
    expect(compileMacosIconScript).toContain(`[--min-macos ${expectedMinMacos}]`)

    expect(desktopMacVerifier).toContain("Print :LSMinimumSystemVersion")
    expect(desktopMacVerifier).toContain(`[[ "$min_system_version" == "${expectedMinMacos}" ]]`)
  })

  it("signs Windows releases via Azure Artifact Signing OIDC and verifies embedded executables fail-closed", () => {
    const parsedDesktop = yaml.parse(desktopReleaseWorkflow)
    expect(parsedDesktop.on).toEqual({
      push: {
        branches: ["main"],
        paths: ["src/desktop/.deploy-version"],
      },
    })

    const buildWindows = parsedDesktop.jobs["build-windows"]
    expect(buildWindows.environment).toBe("windows-signing")
    expect(buildWindows.permissions).toEqual({ contents: "read", "id-token": "write" })

    const steps = buildWindows.steps ?? []
    const stepIndex = (name: string) => steps.findIndex((step) => step.name === name)
    const preflightIdx = stepIndex("Preflight Windows release inputs")
    const loginIdx = stepIndex("Login to Azure with GitHub OIDC")
    const prepareIdx = stepIndex("Prepare Windows Azure Artifact Signing")
    const shimIdx = stepIndex("Build and sign Windows CLI shim")
    const buildIdx = stepIndex("Build signed Windows app")
    const stageIdx = stepIndex("Stage exact Windows release bytes")
    const verifyIdx = stepIndex("Verify staged Windows bytes")
    const uploadIdx = stepIndex("Upload private verified Windows stage")
    const cleanupIdx = stepIndex("Clean temporary Windows signing state")

    expect(preflightIdx).toBeGreaterThan(-1)
    expect(preflightIdx).toBeLessThan(loginIdx)
    expect(loginIdx).toBeLessThan(prepareIdx)
    expect(prepareIdx).toBeLessThan(shimIdx)
    expect(shimIdx).toBeLessThan(buildIdx)
    expect(buildIdx).toBeLessThan(stageIdx)
    expect(stageIdx).toBeLessThan(verifyIdx)
    expect(verifyIdx).toBeLessThan(uploadIdx)
    expect(uploadIdx).toBeLessThan(cleanupIdx)

    const shimStep = steps[shimIdx]!
    expect(shimStep.run).toContain("-p alook-cli-shim")
    expect(shimStep.run).toContain("./scripts/ci/release/sign-desktop-windows.ps1")

    const preflightStep = steps[preflightIdx]!
    expect(preflightStep.env).toEqual({
      AZURE_CLIENT_ID: "${{ secrets.AZURE_CLIENT_ID }}",
      AZURE_TENANT_ID: "${{ secrets.AZURE_TENANT_ID }}",
      AZURE_SUBSCRIPTION_ID: "${{ secrets.AZURE_SUBSCRIPTION_ID }}",
      TAURI_SIGNING_PRIVATE_KEY: "${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}",
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}",
    })
    expect(preflightStep.run).not.toContain("AZURE_CLIENT_SECRET")

    const loginStep = steps[loginIdx]!
    expect(loginStep.uses).toMatch(/^azure\/login@[a-f0-9]{40}$/)
    expect(loginStep.with).toEqual({
      "client-id": "${{ secrets.AZURE_CLIENT_ID }}",
      "tenant-id": "${{ secrets.AZURE_TENANT_ID }}",
      "subscription-id": "${{ secrets.AZURE_SUBSCRIPTION_ID }}",
      "enable-AzPSSession": false,
    })

    const prepareStep = steps[prepareIdx]!
    expect(prepareStep.run).toContain("./scripts/ci/release/prepare-desktop-windows-signing.ps1")

    const buildStep = steps[buildIdx]!
    expect(buildStep.uses).toMatch(/^tauri-apps\/tauri-action@[a-f0-9]{40}$/)
    expect(buildStep.with?.args).toBe(
      '--target x86_64-pc-windows-msvc --config "${{ env.ALOOK_WINDOWS_SIGNING_TAURI_CONFIG }}"',
    )
    expect(buildStep.env?.TEMP).toBe("${{ env.ALOOK_WINDOWS_SIGNING_TEMP }}")
    expect(buildStep.env?.TMP).toBe("${{ env.ALOOK_WINDOWS_SIGNING_TEMP }}")

    const verifyStep = steps[verifyIdx]!
    expect(verifyStep.run).toContain("./scripts/ci/release/verify-desktop-windows.ps1")
    expect(verifyStep.run).toContain("-SignToolPath $env:ALOOK_WINDOWS_SIGNTOOL_PATH")

    const cleanupStep = steps[cleanupIdx]!
    expect(cleanupStep.if).toBe("always()")
    expect(cleanupStep.run).toContain("az logout")
    expect(cleanupStep.run).toContain("az account clear")
    expect(cleanupStep.run).toContain("ALOOK_WINDOWS_SIGNING_WORK_DIR")

    expect(desktopReleaseWorkflow).not.toContain("AZURE_CLIENT_SECRET")
    expect(desktopReleaseWorkflow).not.toContain("vars.AZURE_")
    expect(desktopReleaseWorkflow).not.toContain("not Authenticode code-signed")
    expect(desktopReleaseWorkflow).toContain("Authenticode signed (MEMODB PTE. LTD.) with SHA-256 and an RFC 3161 timestamp")

    expect(desktopConfig.bundle?.windows).toBeUndefined()
    expect(existsSync(resolve(repositoryRoot, "src/desktop/src-tauri/tauri.windows.signing.conf.json"))).toBe(false)
    for (const retired of [
      "scripts/ci/desktop-signing-dependencies.json",
      "scripts/ci/prepare-desktop-windows-signing.ps1",
      "scripts/ci/sign-desktop-windows.ps1",
    ]) {
      expect(existsSync(resolve(repositoryRoot, retired))).toBe(false)
    }

    expectContainsAll(desktopWindowsPrepare, [
      "microsoft.artifactsigning.client/1.0.151/microsoft.artifactsigning.client.1.0.151.nupkg",
      "BvPApD/Bxbzj2uf8qBYJ0wPoZYvAySHfrsIMZ2JkMQXy7NdTbQ81Gs71A0n/tOYOIWk3xpKY3YVZ1VtH0jcZhQ==",
      "Get-FileHash -LiteralPath $archive -Algorithm SHA512",
      "https://eus.codesigning.azure.net/",
      "alook-signing",
      "alook-public-trust",
      "ExcludeCredentials",
      "ManagedIdentityCredential",
      "bin\\x64\\Azure.CodeSigning.Dlib.dll",
      "$PSNativeCommandUseErrorActionPreference = $false",
      "alook-cli-shim.exe",
    ])
    expect(desktopWindowsPrepare).not.toContain('"AzureCliCredential"')

    expectContainsAll(desktopWindowsSigner, [
      "$PSNativeCommandUseErrorActionPreference = $false",
      "http://timestamp.acs.microsoft.com",
      "/fd SHA256",
      "/td SHA256",
      "/dlib $dlibPath",
      "/dmdf $metadataPath",
      "Get-AuthenticodeSignature -LiteralPath $signTarget",
      "TimeStamperCertificate",
      "verify /pa /all /v",
      "Test-RegularNonReparseFile",
    ])
    expect(desktopWindowsSigner).not.toContain(".LinkType")

    expectContainsAll(desktopWindowsVerifier, [
      "$PSNativeCommandUseErrorActionPreference = $false",
      "desktop-release-artifacts.mjs",
      "verify-minisign.mjs",
      "verify-windows-pe-imports.mjs",
      "$executables[0].FullName $shims[0].FullName",
      "Get-AuthenticodeSignature -LiteralPath $Path",
      "verify /pa /all /v",
      "MEMODB PTE. LTD.",
      "alook-desktop.exe",
      "alook-cli-shim.exe",
      "Assert-EmbeddedMainExecutable -Installer $nsis",
      "if ($executables.Count -ne 1)",
      "if ($shims.Count -ne 1)",
    ])
    expect(desktopWindowsVerifier).not.toContain("Assert-EmbeddedMainExecutable -Installer $msi")
    expect(desktopWindowsVerifier).not.toContain("not Authenticode code-signed")

    expect(ciWorkflow).toContain(
      "node ../../../scripts/ci/release/verify-windows-pe-imports.mjs target/x86_64-pc-windows-msvc/debug/alook-cli-shim.exe target/x86_64-pc-windows-msvc/debug/alook-desktop.exe",
    )
    const verifyShimIdx = desktopReleaseWorkflow.indexOf("node scripts/ci/release/verify-windows-pe-imports.mjs $shimPath")
    const signShimIdx = desktopReleaseWorkflow.indexOf("./scripts/ci/release/sign-desktop-windows.ps1 $shimPath")
    expect(verifyShimIdx).toBeGreaterThan(-1)
    expect(signShimIdx).toBeGreaterThan(verifyShimIdx)

    const shimBuildScript = readFileSync(
      resolve(repositoryRoot, "src/desktop/src-tauri/crates/alook-cli-shim/build.rs"),
      "utf8",
    )
    expectContainsAll(shimBuildScript, [
      "CARGO_CFG_TARGET_OS", "CARGO_CFG_TARGET_ENV", "/NODEFAULTLIB:{lib}",
      '"vcruntime.lib"', '"ucrtd.lib"', "/DEFAULTLIB:{lib}",
      '"libcmt.lib"', '"libvcruntime.lib"', '"ucrt.lib"',
    ])
    expectContainsAll(desktopWindowsHelpers, [
      "^alook-cli-shim\\.exe$", "SubjectName.Format($true)", "10.0.22621.0",
      "TimeStamperCertificate", "^nst[0-9A-Fa-f]{1,4}\\.tmp$",
      "[IO.FileAttributes]::ReparsePoint", "-replace '\\r\\n?'",
    ])
  })
})

describe("Desktop image clipboard", () => {
  it("registers the maintained plugin only in the desktop dependency chain", () => {
    expect(desktopCargoManifest).toMatch(
      /\[target\."cfg\(not\(any\(target_os = \\"android\\", target_os = \\"ios\\"\)\)\)"\.dependencies\][\s\S]*tauri-plugin-clipboard-manager = "2"/,
    )
    expect(desktopRustEntry).toMatch(
      /#\[cfg\(desktop\)\]\s*\{[\s\S]*\.plugin\(tauri_plugin_clipboard_manager::init\(\)\)[\s\S]*run_desktop\(builder\);/,
    )
    expect(desktopRustEntry.match(/tauri_plugin_clipboard_manager::init/g)).toHaveLength(1)
  })

  it("authorizes configured app documents through explicit production and development capabilities", () => {
    expect(desktopConfig.build).toMatchObject({
      devUrl: "http://localhost:3000",
      frontendDist: "alook-recovery://localhost/bootstrap",
    })
    expect(desktopCapability).toMatchObject({
      identifier: "desktop-capability",
      windows: ["main"],
      platforms: ["linux", "macOS", "windows"],
      local: false,
      remote: { urls: ["https://alook.ai"] },
      permissions: ["desktop-commands", "core:app:allow-version"],
    })
    expect(desktopDevConfig.app.security.capabilities).toEqual([
      "desktop-capability",
      expect.objectContaining({
        identifier: "desktop-capability-dev",
        local: true,
        windows: ["main"],
        platforms: ["linux", "macOS", "windows"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: ["desktop-commands", "core:app:allow-version"],
      }),
      "native-geometry",
      "native-geometry-windows",
      "native-caption",
      "native-geometry-dev",
      "native-caption-dev",
      "external-links",
      expect.objectContaining({
        identifier: "external-links-dev",
        local: true,
        windows: ["main"],
        platforms: ["linux", "macOS", "windows", "android", "iOS"],
        remote: { urls: ["http://localhost:3000"] },
      }),
      expect.objectContaining({
        identifier: "window-lifecycle-dev",
        local: true,
        windows: ["main"],
        platforms: ["linux", "macOS", "windows", "android", "iOS"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: ["window-lifecycle"],
      }),
      expect.objectContaining({ identifier: "native-oauth-dev", local: true, remote: { urls: ["http://localhost:3000"] }, permissions: ["native-oauth"] }),
      expect.objectContaining({
        identifier: "mobile-share-image-dev",
        local: true,
        platforms: ["android", "iOS"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: ["allow-mobile-share-image-copy", "allow-mobile-share-image-save"],
      }),
      expect.objectContaining({
        identifier: "mobile-system-notification-dev",
        local: true,
        platforms: ["android", "iOS"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: ["mobile-system-notification"],
      }),
      expect.objectContaining({
        identifier: "native-back-dev",
        local: true,
        windows: ["main"],
        platforms: ["android"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: ["core:app:allow-register-listener", "core:app:allow-remove-listener"],
      }),
      "file-save",
      expect.objectContaining({
        identifier: "file-save-dev",
        local: true,
        windows: ["main"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: ["allow-file-save-begin", "allow-file-save-write-chunk", "allow-file-save-commit", "allow-file-save-cancel"],
      }),
      expect.objectContaining({
        identifier: "mobile-transfer-dev",
        local: true,
        windows: ["main"],
        platforms: ["android", "iOS"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: [
          "allow-mobile-transfer-capabilities",
          "allow-file-save-commit-action",
          "allow-mobile-share-out-text",
        ],
      }),
      expect.objectContaining({
        identifier: "mobile-share-in-dev",
        local: true,
        windows: ["main"],
        platforms: ["android", "iOS"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: ["mobile-share-in"],
      }),
      expect.objectContaining({
        identifier: "mobile-handoff-link-dev",
        local: true,
        windows: ["main"],
        platforms: ["android", "iOS"],
        remote: { urls: ["http://localhost:3000"] },
        permissions: ["mobile-handoff-link"],
      }),
    ])
    expect(desktopConfig.app.security.capabilities).toContain("mobile-share-in-mobile")
    expect(desktopConfig.app.security.capabilities).toContain("mobile-handoff-link-mobile")
  })
})

describe("Mobile release availability", () => {
  it("publishes --mobile bumps to TestFlight and keeps manual uploads opt-in", () => {
    expect(existsSync(mobileReleaseWorkflowPath)).toBe(true)
    expect(desktopIosConfig.identifier).toBe("ai.alook.ios")
    expectContainsAll(iosProject, [
      "PRODUCT_BUNDLE_IDENTIFIER: ai.alook.ios",
      "PRODUCT_BUNDLE_IDENTIFIER: ai.alook.ios.share-extension",
      "PRODUCT_BUNDLE_IDENTIFIER: ai.alook.ios.notification-service",
      "PRODUCT_BUNDLE_IDENTIFIER: ai.alook.ios.live-activity",
      "CODE_SIGN_STYLE: Manual",
      "CODE_SIGN_IDENTITY: Apple Distribution",
      "PROVISIONING_PROFILE_SPECIFIER: Alook iOS App Store Connect",
      "PROVISIONING_PROFILE_SPECIFIER: Alook iOS Share Extension App Store Connect",
      "PROVISIONING_PROFILE_SPECIFIER: Alook iOS Notification Service App Store Connect",
      "PROVISIONING_PROFILE_SPECIFIER: Alook iOS Live Activity App Store Connect",
      "com.apple.developer.usernotifications.communication: true",
      "NSSupportsLiveActivities: true",
      "group.ai.alook.ios",
      "iOS: 15.0",
      "ITSAppUsesNonExemptEncryption: false",
    ])
    expectContainsNone(iosProject, [
      "PRODUCT_BUNDLE_IDENTIFIER: ai.alook.desktop",
      "iOS: 14.0",
      "${FORCE_COLOR}",
      "TRUEPREDICATE",
    ])
    expect(iosPodfile).toContain("platform :ios, '15.0'")
    expect(iosPodfile).not.toContain("platform :ios, '14.0'")
    expectContainsAll(iosExportOptions, [
      "<string>app-store-connect</string>",
      "<string>manual</string>",
      "<key>ai.alook.ios</key>",
      "<string>Alook iOS App Store Connect</string>",
      "<key>ai.alook.ios.share-extension</key>",
      "<string>Alook iOS Share Extension App Store Connect</string>",
      "<key>ai.alook.ios.notification-service</key>",
      "<string>Alook iOS Notification Service App Store Connect</string>",
      "<key>ai.alook.ios.live-activity</key>",
      "<string>Alook iOS Live Activity App Store Connect</string>",
    ])
    expect(mobileReleaseWorkflow).toMatch(/^  workflow_dispatch:/m)
    expect(mobileReleaseWorkflow).toMatch(/^  push:/m)
    expect(mobileReleaseWorkflow).not.toMatch(/^  pull_request:/m)
    const iosReleasePlist = readFileSync(
      resolve(repositoryRoot, "src/desktop/src-tauri/Info.ios.release.plist"),
      "utf8",
    )
    const appBoundBlock = iosReleasePlist.match(
      /<key>WKAppBoundDomains<\/key>\s*<array>([\s\S]*?)<\/array>/,
    )
    expect(appBoundBlock).not.toBeNull()
    const appBoundDomains = [...(appBoundBlock?.[1].matchAll(/<string>([^<]+)<\/string>/g) ?? [])]
      .map(match => match[1])
    expect(appBoundDomains).toEqual(["localhost", "alook.ai", "alook.page"])
    expectContainsAll(mobileReleaseWorkflow, [
      "branches: [main]",
      "src/desktop/.deploy-version-mobile",
      "default: false",
      "github.event_name == 'push' || inputs.upload == true",
      "Verify automatic TestFlight release version",
      "requested_version=$(tr -d",
      "APPLE_DEVELOPMENT_TEAM:",
      "IOS_CERTIFICATE:",
      "IOS_CERTIFICATE_PASSWORD:",
      "IOS_MOBILE_PROVISION:",
      "IOS_SHARE_EXTENSION_MOBILE_PROVISION:",
      "IOS_NOTIFICATION_SERVICE_MOBILE_PROVISION:",
      "IOS_LIVE_ACTIVITY_MOBILE_PROVISION:",
      "AlookShareExtension/Info.plist",
      "AlookNotificationServiceExtension/Info.plist",
      "AlookLiveActivityExtension/Info.plist",
      "PlugIns/AlookShareExtension.appex",
      "ai.alook.ios.share-extension",
      "ai.alook.ios.notification-service",
      "ai.alook.ios.live-activity",
      "group.ai.alook.ios",
      "pnpm tauri ios init --ci --skip-targets-install",
      'security import "$certificate_path"',
      'install -m 600 "$profile_source"',
      "unset IOS_CERTIFICATE IOS_CERTIFICATE_PASSWORD",
      "pnpm tauri ios build",
      "--export-method app-store-connect",
      'bundleVersion\\\":\\\"${GITHUB_RUN_NUMBER}',
      "CFBundleShortVersionString",
      "CFBundleVersion",
      `assert info["WKAppBoundDomains"] == [${appBoundDomains.map(domain => JSON.stringify(domain)).join(", ")}]`,
      'info["CFBundleURLTypes"] ==',
      "codesign -d --entitlements :-",
      'entitlements["application-identifier"]',
      "5RF24VHDQB.ai.alook.ios",
      'entitlements["com.apple.developer.team-identifier"]',
      'entitlements["com.apple.developer.associated-domains"]',
      "applinks:auth.alook.ai",
      "applinks:alook.ai",
      'entitlements["aps-environment"] == "production"',
      "xcrun altool --upload-app",
    ])
    expect(mobileReleaseWorkflow).toMatch(/uses: actions\/upload-artifact@[a-f0-9]{40}(?:\s+#.*)?$/m)
    expect(parseBumpArgs(["--mobile", "--notes", "# Mobile\n- Fix"]).includeMobile).toBe(true)
    expectContainsAll(bumpScript, [
      "src/desktop/.deploy-version-mobile",
      "automatic TestFlight upload",
      "iOS CFBundleShortVersionString",
    ])
  })

  it("restores Firebase client configuration after Android init and before compiling", () => {
    const init = mobileReleaseWorkflow.indexOf("pnpm tauri android init")
    const restore = mobileReleaseWorkflow.indexOf("./scripts/ci/release/prepare-android-firebase.mjs")
    const build = mobileReleaseWorkflow.indexOf("pnpm tauri android build")
    expect(mobileReleaseWorkflow).toContain("ANDROID_GOOGLE_SERVICES_JSON: ${{ secrets.ANDROID_GOOGLE_SERVICES_JSON }}")
    expect(restore).toBeGreaterThan(init)
    expect(build).toBeGreaterThan(restore)
  })

  it("keeps signed Android APK downloads on --mobile GitHub releases", () => {
    expect(desktopAndroidConfig.identifier).toBe("ai.alook.android")
    expect(androidGradle).toContain('namespace = "ai.alook.android"')
    expect(androidGradle).toContain('applicationId = "ai.alook.android"')
    expect(androidGradle).toContain('signingConfig = signingConfigs.getByName("release")')
    expect(androidMainActivity).toContain("package ai.alook.android")
    expect(mobileReleaseWorkflow).toContain("build-android:")
    expect(mobileReleaseWorkflow).toContain(
      "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || inputs.android == true || inputs.play_upload == true)",
    )
    expect(mobileReleaseWorkflow).toContain(
      'yes | "$sdkmanager" --licenses >/dev/null || [[ ${PIPESTATUS[1]} -eq 0 ]]',
    )
    expect(mobileReleaseWorkflow).toContain('test -x "$ndk_home/ndk-build"')
    expect(mobileReleaseWorkflow).toContain("ANDROID_KEYSTORE:")
    expect(mobileReleaseWorkflow).toContain("ANDROID_KEYSTORE_PASSWORD:")
    expect(mobileReleaseWorkflow).toContain("ANDROID_KEY_ALIAS:")
    expect(mobileReleaseWorkflow).toContain("ANDROID_KEY_PASSWORD:")
    expect(mobileReleaseWorkflow).toContain("aarch64-linux-android,armv7-linux-androideabi")
    expect(mobileReleaseWorkflow).toContain('sdk_selection="$(node scripts/ci/release/android-toolchain.mjs)"')
    expect(mobileReleaseWorkflow).toContain('"$sdkmanager" "${sdk_components[@]}"')
    expect(mobileReleaseWorkflow).toContain('ndk_home="$ANDROID_HOME/ndk/${sdk_components[2]#ndk;}"')
    expect(mobileReleaseWorkflow).toContain("pnpm tauri android init --ci --skip-targets-install")
    expect(mobileReleaseWorkflow).toContain("pnpm tauri android build")
    expect(mobileReleaseWorkflow).toContain("--target aarch64 armv7")
    expect(mobileReleaseWorkflow).toContain("package: name='ai.alook.android'")
    expect(mobileReleaseWorkflow).toContain("apksigner verify --verbose --print-certs")
    expect(mobileReleaseWorkflow).toContain('aapt dump xmltree "$apk_source" AndroidManifest.xml')
    expect(mobileReleaseWorkflow).toContain("android:autoVerify")
    expect(mobileReleaseWorkflow).toContain('(\"host\", \"auth.alook.ai\")')
    expect(mobileReleaseWorkflow).toContain('(\"path\", \"/auth/native/return\")')
    expect(mobileReleaseWorkflow).toContain('(\"host\", \"alook.ai\")')
    expect(mobileReleaseWorkflow).toContain('(\"path\", \"/sign-in/mobile\")')
    expect(mobileReleaseWorkflow).toContain('(\"scheme\", \"ai.alook\")')
    expect(mobileReleaseWorkflow).toContain('(\"path\", \"/native/return\")')
    expect(mobileReleaseWorkflow).toContain('(\"host\", \"sign-in\")')
    expect(mobileReleaseWorkflow).toContain('(\"path\", \"/mobile\")')
    expect(mobileReleaseWorkflow).toContain("gh release upload")
    expect(mobileReleaseWorkflow).toContain("Alook_${EXPECTED_VERSION}_android.apk")
    expect(mobileReleaseWorkflow).toContain('gh release view "$TAG" --repo "$GITHUB_REPOSITORY" --json body')
    expect(mobileReleaseWorkflow).toContain('cat >> "$notes_file" <<EOF')
    expect(mobileReleaseWorkflow).toContain('<!-- alook-android-download -->')
    expect(mobileReleaseWorkflow).toContain("## Android")
    expect(mobileReleaseWorkflow).toContain("[Download signed APK](${base}/${APK_NAME})")
    expect(mobileReleaseWorkflow).toContain('gh release edit "$TAG" --repo "$GITHUB_REPOSITORY" --notes-file "$notes_file"')
  })
})

describe("Native OAuth association contract", () => {
  it("keeps the return domain, mobile identities, and standalone Worker route aligned", () => {
    expect(nativeOauthContract).toContain(
      'NATIVE_OAUTH_RETURN_ORIGIN = "https://auth.alook.ai"',
    )
    expect(nativeOauthContract).toContain(
      'NATIVE_OAUTH_RETURN_PATH = "/auth/native/return"',
    )
    expect(nativeOauthAuthWorker).toContain('AUTH_WORKER_HOST = "auth.alook.ai"')
    expect(nativeOauthAuthWorker).toContain('AUTH_WORKER_RETURN_PATH = "/auth/native/return"')
    expect(nativeOauthAuthConfig).toContain('name = "alook-auth"')
    expect(nativeOauthAuthConfig).toMatch(
      /\[\[routes\]\][\s\S]*pattern = "auth\.alook\.ai"[\s\S]*custom_domain = true/,
    )
    expect(nativeOauthWebConfig).not.toContain("auth.alook.ai")
    expect(nativeOauthWebRuntime).not.toContain("auth.alook.ai")

    expect(desktopIosConfig.identifier).toBe("ai.alook.ios")
    expect(iosProject).toContain("DEVELOPMENT_TEAM: 5RF24VHDQB")
    expect(nativeOauthAuthWorker).toContain("5RF24VHDQB.ai.alook.ios")
    expect(nativeOauthAuthWorker).toContain('"/": AUTH_WORKER_RETURN_PATH')

    expect(desktopAndroidConfig.identifier).toBe("ai.alook.android")
    expect(nativeOauthAuthWorker).toContain('package_name: "ai.alook.android"')
    expect(nativeOauthAuthWorker).toContain(
      "9D:C6:ED:E9:4B:A6:63:EE:C9:EC:98:FF:7B:AF:D5:5E:24:8B:6C:4B:C2:15:7F:CF:04:2D:F5:9B:0E:41:08:06",
    )
  })

  it("ships verified scoped Web Universal/App Links with zero placeholders or wildcards", () => {
    expect(nativeOauthMainAasaRoute).toContain('appID: "5RF24VHDQB.ai.alook.ios"')
    expect(nativeOauthMainAasaRoute).toContain('"/": "/sign-in/mobile"')
    expect(nativeOauthMainAasaRoute).not.toContain("TEAM_ID")
    expect(nativeOauthMainAasaRoute).not.toContain("ai.alook.app")
    expect(nativeOauthMainAasaRoute).not.toContain('paths: ["*"]')
    expect(nativeOauthMainAssetLinksRoute).toContain('package_name: "ai.alook.android"')
    expect(nativeOauthMainAssetLinksRoute).toContain(
      "9D:C6:ED:E9:4B:A6:63:EE:C9:EC:98:FF:7B:AF:D5:5E:24:8B:6C:4B:C2:15:7F:CF:04:2D:F5:9B:0E:41:08:06",
    )
    expect(nativeOauthMainAssetLinksRoute).not.toContain("__PLACEHOLDER__")
    expect(nativeOauthMainAssetLinksRoute).not.toContain("ai.alook.app")
    expect(nativeOauthWebConfig).not.toContain('pattern = "auth.alook.ai"')
    expect(nativeOauthWebRuntime).not.toContain("NATIVE_OAUTH")
  })

  it("keeps the auth Worker telemetry-free, binding-free, and in its own CI dry-run", () => {
    expect(nativeOauthAuthConfig).toMatch(/\[observability\]\nenabled = false\nhead_sampling_rate = 0/)
    expect(nativeOauthAuthConfig).toMatch(/\[observability\.logs\]\nenabled = false\ninvocation_logs = false/)
    expect(nativeOauthAuthConfig).toMatch(/\[observability\.traces\]\nenabled = false\nhead_sampling_rate = 0/)
    expect(nativeOauthAuthConfig).not.toMatch(/\[(?:assets|vars|d1_databases|r2_buckets|kv_namespaces|services|queues|durable_objects)/)
    expect(nativeOauthAuthWorker).not.toMatch(/(?:console\.|@opennextjs|next\/server|cloudflare:workers)/)

    const authBuild = ciJob("auth-build")
    expect(authBuild).toContain("if: needs.scope.outputs.run_auth_build == 'true'")
    expect(authBuild).toContain("CI_PROJECTION_NAME: run_auth_build")
    expect(authBuild).toContain("pnpm --filter @alook/web build:auth")
    expect(authBuild).not.toContain("deploy:auth")
    expect(directWorkerModules[3].packageJson.scripts["build:auth"])
      .toContain("wrangler deploy --dry-run --config auth/wrangler.toml")
    expect(directWorkerModules[3].packageJson.scripts["build:auth"])
      .toContain("--outdir dist")
    expect(directWorkerModules[3].packageJson.scripts["build:auth"])
      .not.toContain("--outdir auth/dist")
    expect(directWorkerModules[3].packageJson.scripts["test:auth"]).toContain("auth/vitest.config.mts")
    expect(directWorkerModules[3].packageJson.scripts["test:auth:runtime"]).toContain("auth/vitest.runtime.config.mts")
  })
})

describe("Push-on-release manifest sync contract", () => {
  it("eliminates runtime api.github.com calls from web download and desktop updater paths", () => {
    expect(githubReleasesLib).not.toContain("api.github.com")
    expect(desktopUpdateRoute).not.toContain("api.github.com")
    expect(desktopUpdateRoute).not.toContain("unstable_cache")
    expect(desktopUpdateRoute).toContain("readReleaseManifestFromKv")
    expect(desktopUpdateRoute).not.toContain("fetch(")
  })

  it("serializes OIDC manifest sync and hooks desktop and mobile release workflows", () => {
    expect(syncReleasesWorkflow).toMatch(/^on:\n  workflow_call:\n  workflow_dispatch:\n/m)
    expect(syncReleasesWorkflow).toContain("group: sync-release-manifest")
    expect(syncReleasesWorkflow).toContain("cancel-in-progress: false")
    expect(syncReleasesWorkflow).toContain("contents: read")
    expect(syncReleasesWorkflow).toContain("id-token: write")
    expect(syncReleasesWorkflow).toContain("node scripts/ci/release/sync-release-manifest.mjs")

    const desktopSyncJob = desktopReleaseWorkflow.slice(
      desktopReleaseWorkflow.indexOf("\n  sync-release-manifest:\n"),
    )
    expect(desktopSyncJob).toContain("needs: publish")
    expect(desktopSyncJob).toContain("contents: read")
    expect(desktopSyncJob).toContain("id-token: write")
    expect(desktopSyncJob).toContain("uses: ./.github/workflows/sync-releases.yml")

    const mobileSyncJob = mobileReleaseWorkflow.slice(
      mobileReleaseWorkflow.indexOf("\n  sync-release-manifest:\n"),
    )
    expect(mobileSyncJob).toContain("needs: publish-android")
    expect(mobileSyncJob).toContain(
      "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || inputs.publish_release == true)",
    )
    expect(mobileSyncJob).toContain("contents: read")
    expect(mobileSyncJob).toContain("id-token: write")
    expect(mobileSyncJob).toContain("uses: ./.github/workflows/sync-releases.yml")
  })
})

describe.skipIf(process.platform === "win32")("Android workflow commands", () => {
  const knipRequire = createRequire(realpathSync(resolve(repositoryRoot, "src/web/node_modules/knip/package.json")))
  type Step = { name: string, run: string, if?: string, "working-directory"?: string }
  const yaml = knipRequire("yaml") as { parse(source: string): {
    on: { workflow_dispatch: { inputs: Record<string, unknown> } }
    jobs: Record<string, { steps: Step[] }>
  } }

  it("rejects off-main manual publication before calling gh", () => {
    const mobile = yaml.parse(mobileReleaseWorkflow)
    expect(mobile.on.workflow_dispatch.inputs.publish_release).toMatchObject({ type: "boolean", default: false })
    expect(mobile.jobs["build-android"].steps.some(step => step.name === "Resolve GitHub release")).toBe(false)
    const steps = mobile.jobs["publish-android"].steps
    const lookup = steps.find(step => step.name === "Resolve GitHub release")!
    expect(lookup).not.toHaveProperty("continue-on-error")
    expect(lookup.if).toBe("github.event_name == 'push' || inputs.publish_release == true")
    for (const name of ["Attach APK to GitHub release", "Append Android download to release body"]) {
      const write = steps.find(step => step.name === name)!
      expect(steps.indexOf(lookup)).toBeLessThan(steps.indexOf(write))
      expect(write.if).toBe(lookup.if)
    }
    const cwd = mkdtempSync(resolve(tmpdir(), "android-release-"))
    try {
      writeFileSync(resolve(cwd, "gh"), '#!/bin/sh\necho "$@" >> calls\n', { mode: 0o755 })
      const run = (ref: string) => spawnSync("bash", ["-eo", "pipefail", "-c", lookup.run], {
        cwd, encoding: "utf8", timeout: 5000,
        env: { PATH: cwd + ":" + process.env.PATH, GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: ref, GITHUB_REPOSITORY: "example/repo", TAG: "v1.2.3" },
      })
      for (const ref of ["refs/heads/feature", "refs/tags/main"]) {
        expect(run(ref).status).toBe(1)
        expect(existsSync(resolve(cwd, "calls"))).toBe(false)
      }
      expect(run("refs/heads/main").status).toBe(0)
      expect(readFileSync(resolve(cwd, "calls"), "utf8").trim()).toBe("release view v1.2.3 --repo example/repo")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it("requires executed app cases after the unsigned APK build", () => {
    const steps = yaml.parse(ciWorkflow).jobs["desktop-android"].steps
    const build = steps.findIndex(step => step.run?.includes("pnpm tauri android build"))
    expect(build).toBeGreaterThan(-1)
    const step = steps[build + 1]
    expect(step).not.toHaveProperty("if")
    expect(step).not.toHaveProperty("continue-on-error")
    expect(step["working-directory"]).toBe("src/desktop/src-tauri/gen/android")
    const cwd = mkdtempSync(resolve(tmpdir(), "android-junit-"))
    try {
      writeFileSync(resolve(cwd, "gradlew"), '#!/bin/sh\necho "$@" > task\n', { mode: 0o755 })
      const run = () => spawnSync("bash", ["-c", step.run], { cwd, encoding: "utf8", timeout: 5000 })
      expect(run().status).toBe(1)
      expect(readFileSync(resolve(cwd, "task"), "utf8").trim()).toBe(":app:testArm64DebugUnitTest")
      const reports = resolve(cwd, "app/build/test-results/testArm64DebugUnitTest")
      mkdirSync(reports, { recursive: true })
      const check = (xml: string) => {
        writeFileSync(resolve(reports, "TEST-app.xml"), xml)
        return run()
      }
      const suite = (cases: string, tests: number, skipped = 0, failures = 0, errors = 0) =>
        `<testsuite tests="${tests}" skipped="${skipped}" failures="${failures}" errors="${errors}">${cases}</testsuite>`
      const skipped = "<testcase><skipped/></testcase>"
      for (const xml of ["<bad", suite("", 0), suite("", 1), suite(skipped, 1, 1),
        suite("<testcase><failure/></testcase>", 1, 0, 1), suite("<testcase><error/></testcase>", 1, 0, 0, 1)]) {
        expect(check(xml).status, xml).toBe(1)
      }
      const mixed = check(suite("<testcase/>" + skipped, 2, 1))
      expect(mixed.status, mixed.stderr).toBe(0)
      expect(mixed.stdout).toContain("executed=1, skipped=1, failures=0, errors=0")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe("PR hygiene workflow contract", () => {
  it("runs pr-hygiene.yml on pull_request edits with read-only permissions and without pull_request_target", () => {
    const prHygieneWorkflow = normalizeWorkflow(
      readFileSync(resolve(workflowRoot, "pr-hygiene.yml"), "utf8"),
    )
    expect(prHygieneWorkflow).toMatch(
      /^on:\n  pull_request:\n    types: \[opened, edited, synchronize, reopened\]\n    branches: \[main\]\n/m,
    )
    expect(prHygieneWorkflow).not.toContain("pull_request_target")
    expect(prHygieneWorkflow).toContain("contents: read")
    expect(prHygieneWorkflow).toContain("pull-requests: read")
    expect(prHygieneWorkflow).not.toMatch(/:\s*write\b/)
    expect(prHygieneWorkflow).toContain("group: ${{ github.workflow }}-${{ github.event.pull_request.number }}")
    expect(prHygieneWorkflow).toContain("cancel-in-progress: true")
    expect(prHygieneWorkflow).not.toContain("fetch-depth: 0")
    expect(prHygieneWorkflow).toContain("fetch-depth: 1")
    expect(prHygieneWorkflow).toContain("fetch-tags: false")
    expect(prHygieneWorkflow).toContain('git fetch --no-tags --depth=50 origin "$PR_BASE_SHA" "$PR_HEAD_SHA"')
    expect(prHygieneWorkflow).toContain('git merge-base "$PR_BASE_SHA" "$PR_HEAD_SHA"')
    expect(prHygieneWorkflow).toContain('git fetch --no-tags --unshallow origin "$PR_BASE_SHA" "$PR_HEAD_SHA"')
    expect(prHygieneWorkflow).toContain("node scripts/ci/runners/check-pr-hygiene.mjs")
    expect(prHygieneWorkflow).not.toContain("pnpm install")
  })

  it("gates PR hygiene inside CI Gate without re-triggering ci.yml on PR description edits", () => {
    const triggerSection = ciWorkflow.slice(0, ciWorkflow.indexOf("\npermissions:\n"))
    expect(triggerSection).not.toContain("edited")

    const prHygieneJob = ciJob("pr-hygiene")
    expect(prHygieneJob).toContain("if: github.event_name == 'pull_request'")
    expect(prHygieneJob).not.toContain("fetch-depth: 0")
    expect(prHygieneJob).toContain("fetch-depth: 1")
    expect(prHygieneJob).toContain("fetch-tags: false")
    expect(prHygieneJob).toContain('git fetch --no-tags --depth=50 origin "$PR_BASE_SHA" "$PR_HEAD_SHA"')
    expect(prHygieneJob).toContain('git merge-base "$PR_BASE_SHA" "$PR_HEAD_SHA"')
    expect(prHygieneJob).toContain('git fetch --no-tags --unshallow origin "$PR_BASE_SHA" "$PR_HEAD_SHA"')
    expect(prHygieneJob).toContain("node scripts/ci/runners/check-pr-hygiene.mjs")
    expect(prHygieneJob).not.toContain("pnpm install")

    const gate = ciJob("ci-gate")
    expect(gate).toContain("- pr-hygiene\n")
    expect(gate).toContain(
      '{"name":"pr-hygiene","expected":${{ github.event_name == \'pull_request\' }},"result":"${{ needs.pr-hygiene.result }}"}',
    )
  })
})

describe("alook-api Wrangler route contract", () => {
  function readTomlTableEntries(toml: string, header: string): Array<Record<string, string>> {
    const entries: Array<Record<string, string>> = []
    let active: Record<string, string> | null = null
    for (const rawLine of toml.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim()
      if (!line) continue
      if (line.startsWith("[")) {
        if (line === header) {
          active = {}
          entries.push(active)
        } else {
          active = null
        }
        continue
      }
      if (!active) continue
      const kv = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line)
      if (kv) active[kv[1]] = kv[2].trim()
    }
    return entries
  }

  it("binds migrated API, public-share, native-auth, and preview routes in production and staging with hourly prod cron and empty staging cron", () => {
    const apiModule = directWorkerModules.find((module) => module.name === "api")
    expect(apiModule).toBeDefined()
    const wranglerConfig = apiModule!.wranglerConfig

    const stagingMatch = /^[ \t]*\[env\.staging\]/m.exec(wranglerConfig)
    expect(stagingMatch).not.toBeNull()
    const stagingStart = stagingMatch!.index
    const afterStart = wranglerConfig.slice(stagingStart)
    const nextEnv = /^[ \t]*\[(?:\[)?env\.(?!staging(?:\.|\]))/m.exec(afterStart)
    const prod = wranglerConfig.slice(0, stagingStart)
    const staging = nextEnv ? afterStart.slice(0, nextEnv.index) : afterStart

    expect(readTomlTableEntries(prod, "[[routes]]")).toEqual([
      { pattern: '"alook.ai/api/*"', zone_name: '"alook.ai"' },
      { pattern: '"alook.ai/p/*"', zone_name: '"alook.ai"' },
      { pattern: '"alook.ai/auth/native/*"', zone_name: '"alook.ai"' },
      { pattern: '"alook.ai/c/preview/*"', zone_name: '"alook.ai"' },
      { pattern: '"alook.page/*"', zone_name: '"alook.page"' },
      { pattern: '"preview.alook.page/*"', zone_name: '"alook.page"' },
    ])
    expect(prod).not.toMatch(/^[ \t]*routes[ \t]*=/m)
    expect(readTomlTableEntries(prod, "[triggers]")).toEqual([
      { crons: '["17 * * * *"]' },
    ])

    expect(readTomlTableEntries(staging, "[env.staging]")).toEqual([
      {
        name: '"alook-api-staging"',
        workers_dev: "false",
        preview_urls: "false",
      },
    ])
    expect(readTomlTableEntries(staging, "[[env.staging.routes]]")).toEqual([
      { pattern: '"staging.alook.ai/api/*"', zone_name: '"alook.ai"' },
      { pattern: '"staging.alook.ai/p/*"', zone_name: '"alook.ai"' },
      { pattern: '"staging.alook.ai/auth/native/*"', zone_name: '"alook.ai"' },
      { pattern: '"staging.alook.ai/c/preview/*"', zone_name: '"alook.ai"' },
      { pattern: '"staging-preview.alook.page/*"', zone_name: '"alook.page"' },
    ])
    expect(readTomlTableEntries(staging, "[env.staging.triggers]")).toEqual([
      { crons: "[]" },
    ])
  })

  it("disables Wrangler local route-origin inference in src/api/package.json dev script when prod routes are configured", () => {
    const apiModule = directWorkerModules.find((module) => module.name === "api")
    expect(apiModule).toBeDefined()
    const stagingMatch = /^[ \t]*\[env\.staging\]/m.exec(apiModule!.wranglerConfig)
    expect(stagingMatch).not.toBeNull()
    const prod = apiModule!.wranglerConfig.slice(0, stagingMatch!.index)

    expect(readTomlTableEntries(prod, "[[routes]]").length).toBeGreaterThan(0)
    expect(apiModule!.packageJson.scripts.dev).toContain("--infer-origin-from-routes=false")
    expect(apiModule!.packageJson.scripts.dev).toContain("--var NODE_ENV:development")
  })

  it("runs remote D1 migrations exclusively in deploy:api and deploy:api:staging before deploying alook-api", () => {
    expect(rootPackageJson.scripts["db:migrate:remote"]).toBe(
      "pnpm --filter @alook/api exec wrangler d1 migrations apply alook-app --remote",
    )
    expect(rootPackageJson.scripts["db:migrate:remote:staging"]).toBe(
      "pnpm --filter @alook/api exec wrangler d1 migrations apply alook-app-staging --remote --env staging",
    )
    expect(rootPackageJson.scripts["deploy:api"]).toMatch(/^pnpm db:migrate:remote && /)
    expect(rootPackageJson.scripts["deploy:api:staging"]).toMatch(/^pnpm db:migrate:remote:staging && /)
    expect(rootPackageJson.scripts["deploy:api:staging"]).toContain("--env staging")

    const webPackageJson = JSON.parse(readFileSync(resolve(repositoryRoot, "src/web/package.json"), "utf8")) as {
      scripts: Record<string, string>
    }
    const otherRootDeployScripts = Object.entries(rootPackageJson.scripts)
      .filter(([name]) => name.startsWith("deploy:") && name !== "deploy:api" && name !== "deploy:api:staging")
    expect(otherRootDeployScripts.length).toBeGreaterThan(0)
    for (const [name, script] of otherRootDeployScripts) {
      expect(script, `root ${name}`).not.toContain("db:migrate:remote")
      expect(script, `root ${name}`).not.toContain("d1 migrations apply")
    }
    for (const [name, script] of Object.entries(webPackageJson.scripts).filter(([k]) => k.startsWith("deploy"))) {
      expect(script, `src/web ${name}`).not.toContain("db:migrate:remote")
      expect(script, `src/web ${name}`).not.toContain("d1 migrations apply")
    }
  })

  it("gates every web and blog deploy script behind wait-for-backend-ready.mjs after any build and before wrangler deploy while keeping auth and page-host independent", () => {
    const webPackageJson = JSON.parse(readFileSync(resolve(repositoryRoot, "src/web/package.json"), "utf8")) as {
      scripts: Record<string, string>
    }
    const pageHostPackageJson = JSON.parse(readFileSync(resolve(repositoryRoot, "src/page-host/package.json"), "utf8")) as {
      scripts: Record<string, string>
    }
    const releaseHostPackageJson = JSON.parse(readFileSync(resolve(repositoryRoot, "src/release-host/package.json"), "utf8")) as {
      scripts: Record<string, string>
    }

    const assertGatedOrder = (
      label: string,
      script: string | undefined,
      expectedGate: string,
      expectedDeploy: string,
      expectedBuild?: string,
    ) => {
      expect(script, label).toBeDefined()
      const gateIdx = script!.indexOf(expectedGate)
      const deployIdx = script!.indexOf(expectedDeploy)
      expect(gateIdx, `${label} must invoke ${expectedGate}`).toBeGreaterThanOrEqual(0)
      expect(deployIdx, `${label} must invoke ${expectedDeploy}`).toBeGreaterThan(gateIdx)
      if (expectedBuild) {
        const buildIdx = script!.indexOf(expectedBuild)
        expect(buildIdx, `${label} must run ${expectedBuild} first`).toBeGreaterThanOrEqual(0)
        expect(buildIdx, `${label} build must precede readiness gate`).toBeLessThan(gateIdx)
      }
    }

    const rootGatedScripts: Array<[string, string, string, string?]> = [
      ["deploy:web", "node scripts/deploy/wait-for-backend-ready.mjs", "pnpm --filter @alook/web exec wrangler deploy", "pnpm --filter @alook/web build"],
      ["deploy:web:only", "node scripts/deploy/wait-for-backend-ready.mjs", "pnpm --filter @alook/web exec wrangler deploy"],
      ["deploy:web:staging", "node scripts/deploy/wait-for-backend-ready.mjs --env staging", "pnpm --filter @alook/web exec wrangler deploy --env staging", "pnpm --filter @alook/web build"],
      ["deploy:web:staging:only", "node scripts/deploy/wait-for-backend-ready.mjs --env staging", "pnpm --filter @alook/web exec wrangler deploy --env staging"],
      ["deploy:blog", "node scripts/deploy/wait-for-backend-ready.mjs", "pnpm --filter @alook/web exec wrangler deploy --config blog/wrangler.toml --keep-vars --strict", "pnpm --filter @alook/web build:blog"],
      ["deploy:blog:only", "node scripts/deploy/wait-for-backend-ready.mjs", "pnpm --filter @alook/web exec wrangler deploy --config blog/wrangler.toml --keep-vars --strict"],
    ]
    for (const [name, gate, deploy, build] of rootGatedScripts) {
      assertGatedOrder(`root ${name}`, rootPackageJson.scripts[name], gate, deploy, build)
    }

    // Ensure no new deploy:web* or deploy:blog* script in root bypasses the gate.
    for (const [name, script] of Object.entries(rootPackageJson.scripts)) {
      if (name.startsWith("deploy:web") || name.startsWith("deploy:blog")) {
        expect(script, `root ${name}`).toContain("wait-for-backend-ready.mjs")
      }
    }

    const webGatedScripts: Array<[string, string, string, string?]> = [
      ["deploy", "node ../../scripts/deploy/wait-for-backend-ready.mjs", "wrangler deploy", "pnpm build"],
      ["deploy:only", "node ../../scripts/deploy/wait-for-backend-ready.mjs", "wrangler deploy"],
      ["deploy:staging:only", "node ../../scripts/deploy/wait-for-backend-ready.mjs --env staging", "wrangler deploy --env staging"],
      ["deploy:blog", "node ../../scripts/deploy/wait-for-backend-ready.mjs", "wrangler deploy --config blog/wrangler.toml --keep-vars --strict", "pnpm build:blog"],
      ["deploy:blog:only", "node ../../scripts/deploy/wait-for-backend-ready.mjs", "wrangler deploy --config blog/wrangler.toml --keep-vars --strict"],
    ]
    for (const [name, gate, deploy, build] of webGatedScripts) {
      assertGatedOrder(`src/web ${name}`, webPackageJson.scripts[name], gate, deploy, build)
    }

    // Standalone workers and preview uploads remain independent / ungated.
    expect(webPackageJson.scripts["deploy:auth"]).toBe("wrangler deploy --config auth/wrangler.toml")
    expect(webPackageJson.scripts["upload"]).not.toContain("wait-for-backend-ready.mjs")
    expect(webPackageJson.scripts["upload:blog"]).not.toContain("wait-for-backend-ready.mjs")
    expect(webPackageJson.scripts["upload:auth"]).not.toContain("wait-for-backend-ready.mjs")
    expect(pageHostPackageJson.scripts["deploy"]).toBe("wrangler deploy")
    expect(releaseHostPackageJson.scripts["deploy"]).toBe("wrangler deploy")
    expect(rootPackageJson.scripts["deploy:api"]).not.toContain("wait-for-backend-ready.mjs")
    expect(rootPackageJson.scripts["deploy:api:staging"]).not.toContain("wait-for-backend-ready.mjs")
    expect(rootPackageJson.scripts["deploy:ws-do"]).not.toContain("wait-for-backend-ready.mjs")
  })

  it("keeps Cloudflare and D1 deployment secrets and deploy commands completely out of GitHub Actions workflows", () => {
    const forbiddenTokens = [
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "CF_API_TOKEN",
      "wrangler deploy",
      "db:migrate:remote",
    ]
    const workflowFiles = readdirSync(workflowRoot).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    expect(workflowFiles.length).toBeGreaterThan(0)
    for (const filename of workflowFiles) {
      const content = readFileSync(resolve(workflowRoot, filename), "utf8")
      for (const token of forbiddenTokens) {
        expect(content, `${filename} must not reference ${token}`).not.toContain(token)
      }
    }
  })
})

describe("CodeQL Advanced Setup contract", () => {
  it("parses codeql.yml and codeql-config.yml to lock 5 languages, triggers, overlay parity, and non-script exclusions", () => {
    const knipRequire = createRequire(realpathSync(resolve(repositoryRoot, "src/web/node_modules/knip/package.json")))
    const yaml = knipRequire("yaml") as {
      parse: (source: string, options?: { uniqueKeys?: boolean }) => unknown
    }
    const codeqlWorkflowPath = resolve(workflowRoot, "codeql.yml")
    const codeqlConfigPath = resolve(repositoryRoot, ".github/codeql/codeql-config.yml")
    expect(existsSync(codeqlWorkflowPath)).toBe(true)
    expect(existsSync(codeqlConfigPath)).toBe(true)

    const parsedWorkflow = yaml.parse(readFileSync(codeqlWorkflowPath, "utf8"), { uniqueKeys: true }) as {
      name: string
      on: Record<string, unknown>
      permissions: Record<string, string>
      concurrency: { group: string; "cancel-in-progress": string }
      jobs: {
        changes: {
          name: string
          "runs-on": string
          "timeout-minutes": number
          permissions: Record<string, string>
          outputs: Record<string, string>
          steps: Array<{ id?: string; if?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; run?: string }>
        }
        analyze: {
          name: string
          needs: string[]
          if: string
          "runs-on": string
          "timeout-minutes": number
          permissions: Record<string, string>
          strategy: { "fail-fast": boolean; matrix: Record<string, unknown> }
          steps: Array<{ uses?: string; with?: Record<string, unknown> }>
        }
      }
    }

    expect(parsedWorkflow.name).toBe("CodeQL")
    expect(Object.keys(parsedWorkflow.on).sort()).toEqual([
      "pull_request",
      "push",
      "schedule",
      "workflow_dispatch",
    ])
    const pushTrigger = parsedWorkflow.on.push as Record<string, unknown>
    const prTrigger = parsedWorkflow.on.pull_request as Record<string, unknown>
    expect(pushTrigger.branches).toEqual(["main"])
    expect(prTrigger.branches).toEqual(["main"])
    expect(pushTrigger.paths).toBeUndefined()
    expect(pushTrigger["paths-ignore"]).toBeUndefined()
    expect(prTrigger.paths).toBeUndefined()
    expect(prTrigger["paths-ignore"]).toBeUndefined()
    expect(parsedWorkflow.on.schedule).toEqual([{ cron: "0 3 * * 1" }])

    expect(parsedWorkflow.permissions).toEqual({ contents: "read" })
    expect(parsedWorkflow.concurrency).toEqual({
      group: "${{ github.workflow }}-${{ github.event_name == 'schedule' && 'schedule' || github.ref }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    })

    expect(Object.keys(parsedWorkflow.jobs).sort()).toEqual(["analyze", "changes"])
    const { changes, analyze } = parsedWorkflow.jobs

    expect(changes.name).toBe("Select CodeQL Languages")
    expect(changes["runs-on"]).toBe("ubuntu-latest")
    expect(changes["timeout-minutes"]).toBe(5)
    expect(changes.permissions).toEqual({ contents: "read" })
    expect(changes.outputs).toEqual({ languages: "${{ steps.select.outputs.languages }}" })
    const changesCheckout = changes.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
    expect(changesCheckout?.if).toBe("${{ github.event_name == 'pull_request' }}")
    expect(changesCheckout?.with).toEqual({
      "persist-credentials": false,
      "fetch-depth": 2,
    })
    const selectStep = changes.steps.find((step) => step.id === "select")
    expect(selectStep?.env).toEqual({
      PR_CHANGED_FILES: "${{ github.event.pull_request.changed_files }}",
    })
    expect(selectStep?.run).toContain("node scripts/ci/runners/select-codeql-languages.mjs")
    expect(selectStep?.run).not.toContain("${{")

    expect(analyze.name).toBe("Analyze (${{ matrix.language }})")
    expect(analyze.needs).toEqual(["changes"])
    expect(analyze.if).toBe(
      "${{ always() && !cancelled() && !(github.event_name == 'pull_request' && needs.changes.result == 'success' && needs.changes.outputs.languages == '[]') }}",
    )
    expect(analyze["runs-on"]).toBe("ubuntu-latest")
    expect(analyze.permissions).toEqual({
      actions: "read",
      contents: "read",
      "security-events": "write",
    })
    expect(analyze.strategy["fail-fast"]).toBe(false)
    expect(Object.keys(analyze.strategy.matrix)).toEqual(["language"])

    const matrixExpr = analyze.strategy.matrix.language
    expect(typeof matrixExpr).toBe("string")
    const canonicalMap = buildCanonicalSubsetMap()
    const canonicalMapJson = JSON.stringify(canonicalMap)
    expect(matrixExpr).toBe(
      `\${{ (github.event_name == 'pull_request' && needs.changes.result == 'success' && fromJSON('${canonicalMapJson}')[needs.changes.outputs.languages]) || fromJSON('${ALL_LANGUAGES_JSON}') }}`,
    )
    expect(matrixExpr).not.toContain("fromJSON(needs.")

    const mapMatch = (matrixExpr as string).match(/fromJSON\('([^']+)'\)\[needs\.changes\.outputs\.languages\]/)
    const fallbackMatch = (matrixExpr as string).match(/\|\| fromJSON\('([^']+)'\)/)
    expect(mapMatch).not.toBeNull()
    expect(fallbackMatch).not.toBeNull()
    const parsedMap = JSON.parse(mapMatch![1]) as Record<string, string[]>
    const parsedFallback = JSON.parse(fallbackMatch![1]) as string[]
    expect(Object.keys(parsedMap)).toHaveLength(31)
    expect(parsedMap).toEqual(canonicalMap)
    expect(parsedFallback).toEqual([...ALL_LANGUAGES])

    const lowerMap = new Map(Object.entries(parsedMap).map(([key, value]) => [key.toLowerCase(), value]))
    const evaluateBoundary = (input: {
      eventName: string
      cancelled?: boolean
      changesResult: string
      languagesOutput: string | undefined | null
    }) => {
      const output = input.languagesOutput ?? ""
      const isSkipEmpty =
        input.eventName.toLowerCase() === "pull_request" &&
        input.changesResult.toLowerCase() === "success" &&
        output.toLowerCase() === "[]"
      const shouldRun = !input.cancelled && !isSkipEmpty
      if (!shouldRun) return { shouldRun: false, languages: null }
      const lookedUp =
        input.eventName.toLowerCase() === "pull_request" &&
        input.changesResult.toLowerCase() === "success"
          ? lowerMap.get(output.toLowerCase()) ?? null
          : null
      return { shouldRun: true, languages: lookedUp ?? parsedFallback }
    }

    for (const [key, expected] of Object.entries(canonicalMap)) {
      expect(
        evaluateBoundary({ eventName: "pull_request", changesResult: "success", languagesOutput: key }),
        key,
      ).toEqual({ shouldRun: true, languages: expected })
    }
    expect(
      evaluateBoundary({ eventName: "pull_request", changesResult: "success", languagesOutput: "[]" }),
    ).toEqual({ shouldRun: false, languages: null })
    expect(
      evaluateBoundary({ eventName: "pull_request", changesResult: "success", languagesOutput: '["ACTIONS"]' }),
    ).toEqual({ shouldRun: true, languages: ["actions"] })
    expect(
      evaluateBoundary({ eventName: "pull_request", cancelled: true, changesResult: "failure", languagesOutput: undefined }),
    ).toEqual({ shouldRun: false, languages: null })

    for (const eventName of ["push", "schedule", "workflow_dispatch"]) {
      for (const languagesOutput of ["[]", '["rust"]', undefined]) {
        expect(
          evaluateBoundary({ eventName, changesResult: "success", languagesOutput }),
          `${eventName}:${String(languagesOutput)}`,
        ).toEqual({ shouldRun: true, languages: [...ALL_LANGUAGES] })
      }
    }

    for (const changesResult of ["failure", "skipped", "cancelled"]) {
      for (const languagesOutput of [undefined, "[]", '["rust"]', "[bad"]) {
        expect(
          evaluateBoundary({ eventName: "pull_request", changesResult, languagesOutput }),
          `${changesResult}:${String(languagesOutput)}`,
        ).toEqual({ shouldRun: true, languages: [...ALL_LANGUAGES] })
      }
    }

    for (const badOutput of [
      undefined,
      null,
      "",
      "[ ]",
      "[] ",
      "{}",
      "123",
      "true",
      "null",
      '"rust"',
      '["unknown"]',
      "[1]",
      '["rust","actions"]',
      '["actions","actions"]',
      '{"languages":["rust"]}',
      "[bad",
      "|[]",
      '["actions"]|["rust"]',
      "not-json",
      "__proto__",
      "constructor",
      "toString",
    ]) {
      expect(
        evaluateBoundary({ eventName: "pull_request", changesResult: "success", languagesOutput: badOutput }),
        `bad:${String(badOutput)}`,
      ).toEqual({ shouldRun: true, languages: [...ALL_LANGUAGES] })
    }

    const initStep = analyze.steps.find((step) => step.uses?.startsWith("github/codeql-action/init@"))
    const analyzeStep = analyze.steps.find((step) => step.uses?.startsWith("github/codeql-action/analyze@"))
    expect(initStep?.with).toEqual({
      languages: "${{ matrix.language }}",
      "build-mode": "none",
      "config-file": "./.github/codeql/codeql-config.yml",
    })
    expect(analyzeStep?.with).toEqual({
      category: "/language:${{ matrix.language }}",
      "upload-database": false,
    })

    const parsedConfig = yaml.parse(readFileSync(codeqlConfigPath, "utf8"), { uniqueKeys: true }) as Record<string, unknown>
    expect(parsedConfig["disable-default-queries"]).toBeUndefined()
    expect(parsedConfig.paths).toBeUndefined()
    expect(parsedConfig.queries).toBeUndefined()
    expect(parsedConfig.packs).toBeUndefined()
    expect(parsedConfig["query-filters"]).toBeUndefined()
    const pathsIgnore = parsedConfig["paths-ignore"] as string[]
    expect(pathsIgnore).toEqual([
      "src/**/*.test.*",
      "tests/**",
      "src/web/test-runtime/**",
      "src/storybook/**",
      "src/videos/**",
      "assets/**",
    ])

    const isIgnored = (filePath: string) => pathsIgnore.some((pattern) => matchesGlob(filePath, pattern))
    for (const excluded of [
      "src/daemon/agent-driver/src/internal/sdk-quota-worker.test.ts",
      "src/web/src/components/ui/number-ticker.dom.test.tsx",
      "tests/utils/package.json",
      "src/web/test-runtime/setup.ts",
      "src/storybook/stories/button.stories.tsx",
      "src/videos/gtm/scripts/audio_tracks.py",
      "assets/logo.png",
    ]) {
      expect(isIgnored(excluded), `expected excluded: ${excluded}`).toBe(true)
    }
    for (const retained of [
      "scripts/ci/contracts/workflow-contract.test.ts",
      "scripts/ci/release/verify-android-bundle.py",
      "scripts/ci/runners/changed-scopes.mjs",
      "src/daemon/agent-driver/src/internal/kill-tree.ts",
      "src/web/src/lib/theme/text-scale.ts",
      "src/desktop/src-tauri/src/startup_log_ios.c",
    ]) {
      expect(isIgnored(retained), `expected retained: ${retained}`).toBe(false)
    }
  })
})

describe("Release upgrade gate contract", () => {
  const knipRequire = createRequire(realpathSync(resolve(repositoryRoot, "src/web/node_modules/knip/package.json")))
  const yaml = knipRequire("yaml") as {
    parse(source: string): {
      jobs: Record<string, {
        name?: string
        needs?: string | string[]
        "timeout-minutes"?: number
        permissions?: Record<string, string>
        strategy?: { matrix?: { platform?: string[]; shard?: string[] } }
        steps?: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string> }>
      }>
    }
  }

  it("matches exact CI job check-run names in ci.yml", () => {
    const ci = yaml.parse(ciWorkflow)
    const expandedNames = new Set<string>()
    for (const job of Object.values(ci.jobs)) {
      if (!job.name) continue
      if (job.name.includes("${{ matrix.platform }}") && Array.isArray(job.strategy?.matrix?.platform)) {
        for (const platform of job.strategy.matrix.platform) {
          expandedNames.add(job.name.replace("${{ matrix.platform }}", platform))
        }
      } else if (job.name.includes("${{ matrix.shard }}") && Array.isArray(job.strategy?.matrix?.shard)) {
        for (const shard of job.strategy.matrix.shard) {
          expandedNames.add(job.name.replace("${{ matrix.shard }}", shard))
        }
      } else {
        expandedNames.add(job.name)
      }
    }
    for (const [profile, checks] of Object.entries(RELEASE_GATE_PROFILES)) {
      for (const requiredCheck of checks) {
        expect(expandedNames.has(requiredCheck), `missing in ci.yml (${profile}): ${requiredCheck}`).toBe(true)
      }
    }
    expect(RELEASE_GATE_PROFILES.default).toEqual(REQUIRED_RELEASE_UPGRADE_CHECKS)
    expect(RELEASE_GATE_PROFILES.app).toEqual(APP_RELEASE_GATE_CHECKS)
    const ciJobNames = Object.values(ci.jobs)
      .map((job) => job.name)
      .filter((name): name is string => typeof name === "string")
      .map((name) => name.replace(/\s*\(\$\{\{.*?\}\}\)\s*$/, "").trim())
    const allKnownCiNames = [...expandedNames, ...ciJobNames]
    for (const prefix of CI_CHECK_PREFIXES) {
      expect(
        allKnownCiNames.some((jobName) => jobName === prefix || jobName.startsWith(prefix)),
        `stale CI_CHECK_PREFIXES entry not in ci.yml: ${prefix}`,
      ).toBe(true)
    }
    for (const expandedName of expandedNames) {
      const normalized = expandedName.replace(/\s*\(\$\{\{.*?\}\}\)\s*$/, "").trim()
      expect(
        CI_CHECK_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix} `) || normalized.startsWith(`${prefix}(`)),
        `ci.yml job not covered by CI_CHECK_PREFIXES: ${expandedName}`,
      ).toBe(true)
    }
  })

  it("enforces fail-closed release upgrade verification with checks:read before every release publication", () => {
    const gateCmd = "node scripts/ci/runners/verify-release-upgrade-gate.mjs"

    const autoTag = yaml.parse(autoTagReleaseWorkflow).jobs["auto-tag-release"]
    expect(autoTag.permissions?.checks).toBe("read")
    expect(autoTag["timeout-minutes"]).toBeGreaterThanOrEqual(45)
    const autoTagSteps = autoTag.steps ?? []
    const autoTagGateIdx = autoTagSteps.findIndex((step) => step.run?.includes(gateCmd))
    const autoTagPushIdx = autoTagSteps.findIndex((step) => step.name === "Create and push tag")
    expect(autoTagGateIdx).toBeGreaterThan(-1)
    expect(autoTagGateIdx).toBeLessThan(autoTagPushIdx)
    expect(autoTagSteps[autoTagGateIdx].if).toBe("steps.check.outputs.exists == 'false'")
    expect(autoTagSteps[autoTagGateIdx].env?.GH_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}")

    const desktop = yaml.parse(desktopReleaseWorkflow).jobs
    expect(desktop["verify-upgrade-gate"].permissions).toEqual({ contents: "read", checks: "read" })
    expect(desktop["verify-upgrade-gate"]["timeout-minutes"]).toBeGreaterThanOrEqual(45)
    expect(desktop["verify-upgrade-gate"].steps?.some((step) => step.run?.includes(gateCmd))).toBe(true)
    expect(desktop.publish.needs).toEqual(["verify-upgrade-gate", "build-unix", "build-windows"])

    const mobile = yaml.parse(mobileReleaseWorkflow).jobs
    expect(mobile["verify-upgrade-gate"].permissions).toEqual({ contents: "read", checks: "read" })
    expect(mobile["verify-upgrade-gate"]["timeout-minutes"]).toBeGreaterThanOrEqual(45)
    expect(mobile["verify-upgrade-gate"].steps?.some((step) => step.run?.includes(gateCmd))).toBe(true)
    expect(mobile["build-ios"].permissions).toEqual({ contents: "read" })
    expect(mobile["build-android"].permissions).toEqual({ contents: "read" })
    expect(mobile["publish-ios"].needs).toEqual(["build-ios", "verify-upgrade-gate"])
    expect(mobile["publish-ios"].permissions).toEqual({ contents: "read" })
    expect(mobile["publish-android"].needs).toEqual(["build-android", "verify-upgrade-gate"])
    expect(mobile["publish-android"].permissions).toEqual({ contents: "write", "id-token": "write" })
    for (const jobName of ["build-ios", "build-android", "publish-ios", "publish-android"]) {
      expect(mobile[jobName].steps?.some((step) => step.run?.includes(gateCmd))).toBe(false)
    }

    for (const [name, source] of [
      ["publish-app.yml", publishWorkflows[0]],
      ["publish-sdk.yml", publishWorkflows[2]],
    ] as const) {
      const pub = yaml.parse(source).jobs.publish
      expect(pub.permissions?.checks, name).toBe("read")
      expect(pub["timeout-minutes"], name).toBeGreaterThanOrEqual(45)
      const steps = pub.steps ?? []
      const gateIdx = steps.findIndex((step) => step.run?.includes(gateCmd))
      const npmIdx = steps.findIndex((step) => step.run?.includes("npm publish"))
      expect(gateIdx, name).toBeGreaterThan(-1)
      expect(gateIdx, name).toBeLessThan(npmIdx)
      if (name === "publish-app.yml") {
        expect(steps[gateIdx].run).toContain(`${gateCmd} --profile app`)
      } else {
        expect(steps[gateIdx].run).not.toContain("--profile")
      }
    }

    const parsedPublishDaemon = sharedYaml.parse(publishDaemonWorkflow) as {
      jobs: Record<string, {
        environment?: string
        if?: string
        needs?: string | string[]
        permissions?: Record<string, string>
        "timeout-minutes"?: number
        steps?: Array<{ name?: string; run?: string; env?: Record<string, string>; if?: string }>
      }>
    }
    const gateJob = parsedPublishDaemon.jobs["verify-upgrade-gate"]
    const buildJob = parsedPublishDaemon.jobs.build
    const npmJob = parsedPublishDaemon.jobs.publish
    const managedJob = parsedPublishDaemon.jobs["publish-managed-release"]
    const syncJob = parsedPublishDaemon.jobs["sync-release-host"]
    expect(gateJob.needs).toEqual(["check"])
    expect(gateJob.if).toContain("github.ref == 'refs/heads/main'")
    expect(gateJob.permissions).toEqual({ contents: "read", checks: "read" })
    expect(gateJob["timeout-minutes"]).toBeGreaterThanOrEqual(45)
    expect(gateJob.steps?.some((step) => step.run?.includes(gateCmd) && !step.run.includes("--profile"))).toBe(true)
    expect(buildJob.needs).toEqual(["check", "build-macos-helper"])
    expect(buildJob.permissions).toEqual({ contents: "read" })
    expect(npmJob.environment).toBeUndefined()
    expect(npmJob.needs).toEqual(["check", "build", "verify-upgrade-gate"])
    expect(npmJob.permissions).toEqual({ contents: "read", "id-token": "write" })
    expect(npmJob["timeout-minutes"]).toBeLessThanOrEqual(15)
    expect(managedJob.environment).toBe("daemon-release")
    expect(managedJob.needs).toEqual(["check", "build", "verify-upgrade-gate"])
    expect(managedJob.if).toContain("github.ref == 'refs/heads/main'")
    expect(managedJob.permissions).toEqual({ contents: "write" })
    expect(managedJob["timeout-minutes"]).toBeLessThanOrEqual(15)
    for (const job of [buildJob, npmJob, managedJob]) {
      expect(job.steps?.some((step) => step.run?.includes(gateCmd))).toBe(false)
    }

    expect(syncJob).toBeDefined()
    expect(syncJob.environment).toBeUndefined()
    expect(syncJob.needs).toEqual(["check", "publish-managed-release"])
    expect(syncJob.if).toContain("github.ref == 'refs/heads/main'")
    expect(syncJob.if).toContain("needs.check.result == 'success'")
    expect(syncJob.permissions).toEqual({ contents: "read", "id-token": "write" })
    expect(syncJob["timeout-minutes"]).toBeLessThanOrEqual(10)
    const syncSteps = syncJob.steps ?? []
    expect(syncSteps.some((step) => step.run?.includes("sync-daemon-release-host.mjs"))).toBe(true)
    expect(syncSteps.some((step) => step.env?.DAEMON_MINISIGN_PRIVATE_KEY !== undefined)).toBe(false)

    const managedSteps = managedJob.steps ?? []
    const managedSignIdx = managedSteps.findIndex((step) => step.env?.DAEMON_MINISIGN_PRIVATE_KEY !== undefined)
    const managedReleaseIdx = managedSteps.findIndex((step) => step.run?.includes("gh release create"))
    expect(managedSignIdx).toBeGreaterThan(-1)
    expect(managedSignIdx).toBeLessThan(managedReleaseIdx)
    expect(managedSteps.some((step) => step.run?.includes("--latest=false"))).toBe(true)
    expect(managedSteps.some((step) => step.run?.includes("sha256sum -c -"))).toBe(true)
    expect(managedSteps.some((step) => step.if === "always()" && step.run?.includes("daemon-minisign.key"))).toBe(true)
  })

  it("guards mobile release signing/upload jobs to main, pins exact npm in publish workflows, and forbids static <<EOF into GITHUB_OUTPUT", () => {
    const mobileJobs = yaml.parse(mobileReleaseWorkflow).jobs as Record<string, { if?: string }>
    const guardedMobileJobs = [
      "verify-upgrade-gate",
      "build-ios",
      "publish-ios",
      "build-android",
      "publish-android",
    ]
    for (const jobName of guardedMobileJobs) {
      expect(mobileJobs[jobName]?.if, `mobile-release.yml:${jobName}`).toContain("github.ref == 'refs/heads/main'")
    }

    for (const filename of readdirSync(workflowRoot).filter((name) => /^publish-.*\.ya?ml$/.test(name))) {
      const text = normalizeWorkflow(readFileSync(resolve(workflowRoot, filename), "utf8"))
      expect(text, filename).not.toContain("npm@latest")
      expect(text, filename).toMatch(/npm install -g .*--ignore-scripts.*npm@\d+\.\d+\.\d+/)
    }

    for (const filename of readdirSync(workflowRoot).filter((name) => /\.ya?ml$/.test(name))) {
      const text = normalizeWorkflow(readFileSync(resolve(workflowRoot, filename), "utf8"))
      expect(text, filename).not.toMatch(/echo\s+["'][^"']*<<EOF["'][\s\S]{0,400}>>\s*"?\$GITHUB_OUTPUT"?/)
    }
  })

  it("executes smoke-cache-reset probe scripts cleanly without ReferenceError and surfaces timeout/rejection sentinels", async () => {
    const vm = await import("node:vm")
    const probes = await import("../../../src/desktop/scripts/smoke-cache-reset-probes.mjs")
    const runProbe = async (overrides: {
      swReject?: boolean
      cachesReject?: boolean
      metaContent?: string | null
      metaCount?: number
      headScripts?: string[]
      bodyScripts?: string[]
      hydrated?: boolean
    } = {}) => {
      const reports: Array<Record<string, unknown>> = []
      const toScriptNodes = (scripts?: string[]) => (scripts ?? []).map((textContent) => ({ textContent }))
      const metaNodes = Array.from({ length: overrides.metaCount ?? (overrides.metaContent ? 1 : 0) })
      const ctx = {
        setTimeout,
        clearTimeout,
        Promise,
        Array,
        Boolean,
        Error,
        String,
        JSON,
        MessageChannel,
        __ALOOK_HYDRATED__: overrides.hydrated ? 1 : undefined,
        navigator: {
          serviceWorker: {
            controller: null,
            getRegistrations: async () => {
              if (overrides.swReject) throw new Error("sw-down")
              return [{ scope: "http://127.0.0.1/" }]
            },
            getRegistration: async () => {
              if (overrides.swReject) throw new Error("sw-down")
              return { installing: null, waiting: null, active: { state: "activated", postMessage: () => {} } }
            },
          },
        },
        caches: {
          keys: async () => {
            if (overrides.cachesReject) throw new Error("caches-down")
            return ["alook-public-precache-v1"]
          },
        },
        document: {
          readyState: "complete",
          head: overrides.headScripts !== undefined
            ? {
                children: [...metaNodes, ...toScriptNodes(overrides.headScripts)],
                querySelectorAll: (s: string) => (s === "script" ? toScriptNodes(overrides.headScripts) : []),
              }
            : undefined,
          body: { innerText: "" },
          querySelector: (s: string) =>
            s === 'meta[name="alook-web-build"]' && overrides.metaContent
              ? { getAttribute: () => overrides.metaContent }
              : null,
          querySelectorAll: (s: string) => {
            if (s === "script") {
              return toScriptNodes([...(overrides.headScripts ?? []), ...(overrides.bodyScripts ?? [])])
            }
            if (s === "meta") return metaNodes
            return []
          },
        },
        localStorage: { getItem: () => null },
        location: { href: "http://127.0.0.1/c" },
        fetch: async (_url: string, init?: { body?: string }) => {
          reports.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>)
          return { ok: true }
        },
      } as Record<string, unknown>
      ctx.window = ctx
      await vm.runInNewContext(probes.buildProbeScript("probe-unit"), ctx)
      return reports
    }

    const okReports = await runProbe()
    expect(okReports).toHaveLength(1)
    expect(okReports[0]).toMatchObject({
      event: "probe",
      probeId: "probe-unit",
      swProbeTimedOut: false,
      cachesTimedOut: false,
      cacheKeys: ["alook-public-precache-v1"],
    })

    const errReports = await runProbe({ swReject: true, cachesReject: true })
    expect(errReports).toHaveLength(1)
    expect(errReports[0]).toMatchObject({
      event: "probe",
      probeId: "probe-unit",
      swProbeTimedOut: true,
      cachesTimedOut: true,
      cacheKeys: null,
    })

    // Build identity comes strictly from meta[name="alook-web-build"] (never boot-script fallback);
    // when missing, stay fail-closed (buildId: null) and attach compact headDebug diagnostics.
    const { buildPreHydrationBootGuardScript } = await import("../../../src/web/src/lib/web-build")
    const realBootScript = buildPreHydrationBootGuardScript("0488b0a9-9c0b-421a-8afd-47a6f1ed2ea2", 26)
    const metaProbe = (await runProbe({
      metaContent: "head-build-1",
      headScripts: [realBootScript],
      hydrated: true,
    }))[0]
    expect(metaProbe).toMatchObject({
      buildId: "head-build-1",
      readyState: "complete",
      hydrated: true,
    })
    expect(metaProbe).not.toHaveProperty("headDebug")
    const missingMetaWithHead = (await runProbe({
      metaContent: null,
      metaCount: 2,
      headScripts: ['let B="unrelated"', realBootScript],
      bodyScripts: ['self.__next_f.push([1,"alook-web-build"])'],
      hydrated: true,
    }))[0]
    expect(missingMetaWithHead).toMatchObject({
      buildId: null,
      hydrated: true,
      headDebug: {
        hasHead: true,
        headChildren: 4,
        metaCount: 2,
        headScripts: 2,
        docBuildScripts: 2,
      },
    })
    const missingMetaNoHead = (await runProbe({
      metaContent: null,
      bodyScripts: [realBootScript],
    }))[0]
    expect(missingMetaNoHead).toMatchObject({
      buildId: null,
      headDebug: {
        hasHead: false,
        headChildren: 0,
        metaCount: 0,
        headScripts: 0,
        docBuildScripts: 1,
      },
    })
    expect((await runProbe({ metaContent: "TRAPPED_STALE_SHELL", headScripts: [realBootScript] }))[0]).toMatchObject({
      buildId: "TRAPPED_STALE_SHELL",
    })

    const smokeCli = await import("../../../src/desktop/scripts/smoke-cache-reset.mjs")
    const serverMod = await import("../../../src/desktop/scripts/smoke-cache-reset-server.mjs")
    expect(smokeCli.hasHeadBuild({ buildId: "b-1" }, "b-1")).toBe(true)
    expect(smokeCli.hasHeadBuild({ buildId: "b-2" }, "b-1")).toBe(false)
    const validCtrl = {
      buildId: "prev-1",
      hasController: true,
      controllerVersion: { buildId: "prev-1" },
      ls: serverMod.LS_VALUE,
    }
    expect(smokeCli.isPrevReleaseControlled(validCtrl, "prev-1")).toBe(true)
    expect(smokeCli.isPrevReleaseControlled({ ...validCtrl, hasController: false }, "prev-1")).toBe(false)
    expect(smokeCli.isPrevReleaseControlled({ ...validCtrl, buildId: null }, "prev-1")).toBe(false)
    expect(smokeCli.isPrevReleaseControlled({ ...validCtrl, ls: "wrong" }, "prev-1")).toBe(false)

    // Already claimed via clients.claim() skips redundant reload-c.
    const actionsClaimed: string[] = []
    const claimedResult = await smokeCli.ensurePrevReleaseControlled(
      "/tmp/smoke", {}, {}, {}, "suite1-seed-prev", "prev-1",
      {
        waitForCondition: async (
          _d: string, _b: unknown, _p: unknown, _c: unknown, _l: string,
          pred: (p: unknown) => boolean, ms: number,
        ) => {
          expect(ms).toBe(3_000)
          expect(pred(validCtrl)).toBe(true)
          return validCtrl
        },
        sendAction: async (_d: string, action: string) => { actionsClaimed.push(action) },
      },
    )
    expect(claimedResult).toEqual(validCtrl)
    expect(actionsClaimed).toEqual([])

    // Unclaimed document times out initial claim wait, logs diagnostic summary, and falls back to reload-c once.
    const actionsFallback: string[] = []
    const fallbackLogs: string[] = []
    const timeouts: number[] = []
    let waitCalls = 0
    const fallbackResult = await smokeCli.ensurePrevReleaseControlled(
      "/tmp/smoke", {}, {}, {}, "suite1-seed-prev", "prev-1",
      {
        claimTimeoutMs: 120,
        reloadTimeoutMs: 900,
        log: (msg: string) => { fallbackLogs.push(msg) },
        waitForCondition: async (
          _d: string, _b: unknown, _p: unknown, _c: unknown, _l: string, _pred: unknown, ms: number,
        ) => {
          waitCalls += 1
          timeouts.push(ms)
          if (waitCalls === 1) {
            throw new Error("Timed out after 120ms waiting for suite1. Last probe={\"hasController\":false}\nextra")
          }
          return validCtrl
        },
        sendAction: async (_d: string, action: string) => { actionsFallback.push(action) },
      },
    )
    expect(fallbackResult).toEqual(validCtrl)
    expect(actionsFallback).toEqual(["reload-c"])
    expect(timeouts).toEqual([120, 900])
    expect(fallbackLogs).toHaveLength(1)
    expect(fallbackLogs[0]).toContain("falling back to reload-c")
    expect(fallbackLogs[0]).toContain("Last probe={\"hasController\":false}")
    expect(fallbackLogs[0]).not.toContain("extra")

    // Non-timeout errors (process exit or filesystem EACCES) propagate immediately without calling reload-c.
    for (const errMsg of [
      "Desktop process exited unexpectedly during probe p-3",
      "EACCES: permission denied, open '/tmp/smoke/trigger-eval'",
    ]) {
      const actionsErr: string[] = []
      const logsErr: string[] = []
      await expect(smokeCli.ensurePrevReleaseControlled(
        "/tmp/smoke", {}, {}, {}, "suite1-seed-prev", "prev-1",
        {
          log: (msg: string) => { logsErr.push(msg) },
          waitForCondition: async () => { throw new Error(errMsg) },
          sendAction: async (_d: string, action: string) => { actionsErr.push(action) },
        },
      )).rejects.toThrow(errMsg)
      expect(actionsErr).toEqual([])
      expect(logsErr).toEqual([])
    }

    // End-to-end seedPrevRelease seeds localStorage and exits cleanly without reload-c when claimed.
    const seedActions: string[] = []
    const seedProbe = {
      ...validCtrl,
      activeWorkerVersion: { buildId: "prev-1" },
      cacheKeys: ["alook-public-precache-v1"],
      failedTextVisible: false,
      tryAgainVisible: false,
      overlayVisible: false,
    }
    let stoppedCount = 0
    await smokeCli.seedPrevRelease(
      "/bin/alook-desktop",
      "/tmp/smoke",
      "run1",
      49242,
      { PrevRelease: { tag: "v26.12.2802", mainBuildId: "prev-1" } },
      { waitReport: async () => ({ event: "probe", probeId: "action:seed-ls", ls: serverMod.LS_VALUE }) },
      { setRelease: () => {}, resetCounters: () => {} },
      "suite1-seed-prev",
      {
        settleMs: 0,
        launchDesktop: () => ({
          exitPromise: new Promise(() => {}),
          stopGracefully: async () => {
            stoppedCount += 1
            return { code: 0, signal: null }
          },
          forceStop: async () => {},
        }),
        waitForCondition: async (
          _d: string, _b: unknown, _p: unknown, _c: unknown, _l: string, pred: (p: unknown) => boolean,
        ) => {
          expect(pred(seedProbe)).toBe(true)
          return seedProbe
        },
        sendEval: async () => {},
        sendAction: async (_d: string, action: string) => { seedActions.push(action) },
      },
    )
    expect(seedActions).toEqual([])
    expect(stoppedCount).toBe(1)

    // Entrypoint guard handles real symlinks, Windows case differences, missing argv1, and non-matching paths.
    const { symlinkSync } = await import("node:fs")
    const { pathToFileURL } = await import("node:url")
    const fakePath = resolve(import.meta.dirname, "fake-smoke-entry.mjs")
    const fakeUrl = pathToFileURL(fakePath).href
    let ran = 0
    expect(smokeCli.runIfMain(fakeUrl, "", async () => { ran += 1 })).toBeNull()
    expect(smokeCli.runIfMain(fakeUrl, "/tmp/other.mjs", async () => { ran += 1 })).toBeNull()
    expect(ran).toBe(0)
    const caught: unknown[] = []
    await smokeCli.runIfMain(
      fakeUrl,
      fakePath,
      async () => {
        ran += 1
        throw new Error("cli-boom")
      },
      (e: unknown) => {
        caught.push(e)
      },
    )
    expect(ran).toBe(1)
    expect(String(caught[0])).toContain("cli-boom")

    // Real filesystem symlink (analogous to macOS /var -> /private/var) still invokes run().
    const symDir = mkdtempSync(resolve(tmpdir(), "smoke-entry-sym-"))
    try {
      const targetFile = resolve(symDir, "real-smoke.mjs")
      const linkFile = resolve(symDir, "linked-smoke.mjs")
      writeFileSync(targetFile, "")
      symlinkSync(targetFile, linkFile)
      let symRan = 0
      await smokeCli.runIfMain(pathToFileURL(targetFile).href, linkFile, async () => { symRan += 1 })
      expect(symRan).toBe(1)
    } finally {
      rmSync(symDir, { recursive: true, force: true })
    }

    // Windows drive/directory case mismatch still invokes run() under win32 normalization.
    let winRan = 0
    await smokeCli.runIfMain(
      pathToFileURL("/work/Smoke-Cache-Reset.mjs").href,
      "/WORK/smoke-cache-reset.mjs",
      async () => { winRan += 1 },
      () => {},
      { platform: "win32", realpathSync: (p: string) => p },
    )
    expect(winRan).toBe(1)
    expect(
      smokeCli.normalizeEntryPath("/WORK/Smoke.mjs", "win32", (p: string) => p),
    ).toBe(
      smokeCli.normalizeEntryPath("/work/smoke.mjs", "win32", (p: string) => p),
    )

    const exitCodes: number[] = []
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      smokeCli.handleMainFailure(new Error("fatal-smoke"), (code: number) => { exitCodes.push(code) })
    } finally {
      errSpy.mockRestore()
    }
    expect(exitCodes).toEqual([1])

    const seedReports: Array<Record<string, unknown>> = []
    const lsStore = new Map<string, string>()
    vm.runInNewContext(probes.buildSeedLsScript(), {
      JSON,
      localStorage: {
        setItem: (k: string, v: string) => lsStore.set(k, v),
        getItem: (k: string) => lsStore.get(k) ?? null,
      },
      fetch: async (_url: string, init?: { body?: string }) => {
        seedReports.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>)
        return { ok: true }
      },
    })
    expect(seedReports).toEqual([{ event: "probe", probeId: "action:seed-ls", ls: serverMod.LS_VALUE }])

    const runArmTrap = async (
      probeId: string,
      timeoutMs: number,
      serviceWorker: Record<string, unknown>,
      customFetch?: (url: string, init?: { body?: string }) => Promise<{ ok: boolean }>,
    ) => {
      const reports: Array<Record<string, unknown>> = []
      const cachedPaths: string[] = []
      let assignedUrl = ""
      await vm.runInNewContext(probes.buildArmTrapFragmentScript(probeId, timeoutMs), {
        Error,
        JSON,
        Promise,
        Response,
        String,
        setTimeout,
        clearTimeout,
        navigator: { serviceWorker },
        caches: { open: async () => ({ put: async (url: string) => { cachedPaths.push(url) } }) },
        location: { assign: (url: string) => { assignedUrl = url } },
        fetch: customFetch ?? (async (_url: string, init?: { body?: string }) => {
          reports.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>)
          return { ok: true }
        }),
      })
      return { reports, cachedPaths, assignedUrl }
    }

    let registeredSw = ""
    const installingWorker = {
      state: "installing",
      listeners: new Set<() => void>(),
      addEventListener(_event: string, listener: () => void) { this.listeners.add(listener) },
      removeEventListener(_event: string, listener: () => void) { this.listeners.delete(listener) },
    }
    const freshSwContainer = {
      controller: { scriptURL: "http://127.0.0.1/sw.js" },
      ready: new Promise(() => {}),
      register: async (scriptUrl: string) => {
        registeredSw = scriptUrl
        setTimeout(() => {
          installingWorker.state = "activated"
          freshSwContainer.controller = { scriptURL: "http://127.0.0.1/trap-sw.js" }
          for (const listener of installingWorker.listeners) listener()
        }, 5)
        return { installing: installingWorker, waiting: null, active: { state: "activated" } }
      },
    }
    const freshArm = await runArmTrap("arm-unit", 500, freshSwContainer)
    expect(registeredSw).toBe("/trap-sw.js")
    expect(installingWorker.listeners.size).toBe(0)
    expect(freshArm.cachedPaths).toEqual(["/c/me/bots"])
    expect(freshArm.assignedUrl).toBe(`/c/me/bots?trap=1${serverMod.FRAGMENT}`)
    expect(freshArm.reports).toEqual([{ event: "probe", probeId: "arm-unit" }])

    let alreadyTrappedRegisterCalls = 0
    const alreadyTrapped = await runArmTrap("arm-already-trapped", 500, {
      controller: { scriptURL: "http://127.0.0.1/trap-sw.js" },
      register: async () => {
        alreadyTrappedRegisterCalls += 1
        throw new Error("register should be skipped when /trap-sw.js already controls the page")
      },
    })
    expect(alreadyTrappedRegisterCalls).toBe(0)
    expect(alreadyTrapped.cachedPaths).toEqual(["/c/me/bots"])
    expect(alreadyTrapped.assignedUrl).toBe(`/c/me/bots?trap=1${serverMod.FRAGMENT}`)
    expect(alreadyTrapped.reports).toEqual([{ event: "probe", probeId: "arm-already-trapped" }])

    const rejectedReportErrors: Array<Record<string, unknown>> = []
    let rejectedReportCalls = 0
    const rejectedArm = await runArmTrap(
      "arm-report-reject",
      500,
      {
        controller: { scriptURL: "http://127.0.0.1/trap-sw.js" },
        register: async () => { throw new Error("register should be skipped when /trap-sw.js already controls the page") },
      },
      async (_url, init) => {
        rejectedReportCalls += 1
        if (rejectedReportCalls === 1) throw new Error("report-network-down")
        rejectedReportErrors.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>)
        return { ok: true }
      },
    )
    expect(rejectedArm.assignedUrl).toBe("")
    expect(rejectedReportErrors).toHaveLength(1)
    expect(rejectedReportErrors[0]).toMatchObject({ event: "probe-error", probeId: "arm-report-reject", stage: "report" })
    expect(String(rejectedReportErrors[0]?.message)).toContain("report-network-down")

    const stalledArm = await runArmTrap("arm-timeout", 25, {
      controller: null,
      register: () => new Promise(() => {}),
    })
    expect(stalledArm.reports).toHaveLength(1)
    expect(stalledArm.reports[0]).toMatchObject({ event: "probe-error", probeId: "arm-timeout", stage: "register" })
    expect(String(stalledArm.reports[0]?.message)).toContain("stage=register")

    const dispatched: string[] = []
    class FakeEvent {
      constructor(readonly type: string) {}
    }
    const onlineCtx = {
      Event: FakeEvent,
      window: { dispatchEvent: (event: FakeEvent) => { dispatched.push(event.type); return true } },
    }
    vm.runInNewContext(probes.REFETCH_ONLINE_SCRIPT, onlineCtx)
    expect(dispatched).toEqual(["online", "focus"])

    const clickReports: Array<Record<string, unknown>> = []
    let popoverOpen = false
    let reloadClicks = 0
    const reloadBtn = { textContent: " Reload ", click: () => { reloadClicks += 1 } }
    const badgeEl = {
      textContent: "Update ready",
      getAttribute: (name: string) => (name === "aria-label" ? "App update available" : null),
      click: () => { popoverOpen = true },
    }
    await vm.runInNewContext(probes.buildClickAppUpdateReloadScript(), {
      Array,
      Error,
      JSON,
      Promise,
      String,
      setTimeout,
      location: { href: "http://127.0.0.1/c" },
      document: {
        querySelector: (selector: string) => {
          if (selector === '[data-testid="daemon-update-badge"]') return badgeEl
          if (selector === '[data-testid="community-server-rail-daemon-update-popover"]') {
            return popoverOpen ? { querySelectorAll: () => [reloadBtn] } : null
          }
          return null
        },
      },
      fetch: async (_url: string, init?: { body?: string }) => {
        clickReports.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>)
        return { ok: true }
      },
    })
    expect(reloadClicks).toBe(1)
    expect(clickReports).toEqual([{
      event: "probe",
      probeId: "action:click-app-update-reload",
      mode: "legacy-app-update-panel",
      badgeLabel: "App update available",
      reloadText: "Reload",
    }])

    // Phase 2 PrevRelease era: when AppUpdatePanel is absent, triggers zero-click resume/reopen (pagehide -> pageshow + online)
    const phase2Reports: Array<Record<string, unknown>> = []
    const dispatchedEvents: string[] = []
    await vm.runInNewContext(probes.buildClickAppUpdateReloadScript(), {
      Array,
      Error,
      Event: class FakeEvent {
        constructor(public type: string) {}
      },
      JSON,
      Promise,
      String,
      setTimeout: (fn: () => void) => { fn() },
      location: { href: "http://127.0.0.1/c" },
      window: {
        dispatchEvent: (event: { type: string }) => {
          dispatchedEvents.push(event.type)
          return true
        },
      },
      document: {
        querySelector: () => null,
      },
      fetch: async (_url: string, init?: { body?: string }) => {
        phase2Reports.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>)
        return { ok: true }
      },
    })
    expect(dispatchedEvents).toEqual(["pagehide", "pageshow", "online"])
    expect(phase2Reports).toEqual([{
      event: "probe",
      probeId: "action:click-app-update-reload",
      mode: "phase2-resume-reopen",
      badgeLabel: null,
      reloadText: null,
    }])

    let trapSwSource = ""
    const controller = serverMod.createReleaseServerController({}, { push: () => {} })
    const trapSwLogs: string[] = []
    const originalConsoleLog = console.log
    console.log = (...args: unknown[]) => {
      trapSwLogs.push(args.map(String).join(" "))
    }
    try {
      await controller.handleRequest(
        { method: "GET", url: "/trap-sw.js" },
        { writeHead: () => {}, end: (body: string) => { trapSwSource = body } },
      )
    } finally {
      console.log = originalConsoleLog
    }
    expect(trapSwLogs.some((line) => line.includes("HTTP GET /trap-sw.js"))).toBe(true)
    expect(() => new vm.Script(trapSwSource)).not.toThrow()
    const swListeners = new Map<string, (event: Record<string, unknown>) => void>()
    let skipped = false
    let claimed = false
    const swSelf = {
      addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => { swListeners.set(type, fn) },
      skipWaiting: async () => { skipped = true },
      clients: { claim: async () => { claimed = true } },
    }
    vm.runInNewContext(trapSwSource, {
      self: swSelf,
      URL,
      Response,
      caches: { open: async () => ({ match: async () => null }) },
    })
    const waitPromises: Promise<unknown>[] = []
    swListeners.get("install")?.({ waitUntil: (p: Promise<unknown>) => waitPromises.push(p) })
    swListeners.get("activate")?.({ waitUntil: (p: Promise<unknown>) => waitPromises.push(p) })
    await Promise.all(waitPromises)
    expect(skipped).toBe(true)
    expect(claimed).toBe(true)
    let fetchedResponse: Promise<Response> | null = null
    swListeners.get("fetch")?.({
      request: { method: "GET", url: "http://127.0.0.1/c/me/bots" },
      respondWith: (p: Promise<Response>) => { fetchedResponse = p },
    })
    expect(fetchedResponse).not.toBeNull()
    const trappedRes = await fetchedResponse!
    expect(trappedRes.status).toBe(200)
    expect(await trappedRes.text()).toContain("TRAPPED_STALE_SHELL")
  })

  it("hardens Windows EBWebView teardown across token checks, orphan PIDs, clamping, and single fallback", async () => {
    const serverMod = await import("../../../src/desktop/scripts/smoke-cache-reset-server.mjs")
    const smokeDir = "D:\\tmp\\alook-smk-deadbeef"

    for (const bad of ["", "C:", "D:\\", "short", "a:b123456", "bad space dir"]) {
      expect(serverMod.extractWindowsSmokeProfileToken(bad)).toBeNull()
    }
    expect(serverMod.extractWindowsSmokeProfileToken(smokeDir)).toBe("alook-smk-deadbeef")

    // Resolves PowerShell via SystemRoot (or powershell.exe fallback), filters *:0/malformed tracked IDs,
    // exercises defaultRunPowerShell via injected execFile, and fails safe on errors.
    let execFileCall: {
      exe: string
      args: string[]
      opts: { env?: Record<string, string | undefined>; timeout?: number; windowsHide?: boolean }
    } | null = null
    const listed = await serverMod.listWindowsWebViewProcesses(
      smokeDir,
      ["42:639000000000000000", "99:0", "100:has space", "101:bad,comma"],
      {
        env: { SystemRoot: "C:\\Windows" },
        timeoutMs: 3_200,
        execFile: (
          exe: string,
          args: string[],
          opts: { env?: Record<string, string | undefined>; timeout?: number; windowsHide?: boolean },
          cb: (error: Error | null, stdout?: string) => void,
        ) => {
          execFileCall = { exe, args, opts }
          cb(null, "42:639000000000000000\r\n99:0\r\n")
        },
      },
    )
    expect(listed).toEqual(["42:639000000000000000", "99:0"])
    expect(execFileCall?.exe).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    expect(execFileCall?.opts.windowsHide).toBe(true)
    expect(execFileCall?.opts.timeout).toBe(3_200)
    expect(execFileCall?.opts.env?.ALOOK_SMOKE_PROFILE_TOKEN).toBe("alook-smk-deadbeef")
    expect(execFileCall?.opts.env?.ALOOK_SMOKE_TRACKED_PIDS).toBe("42:639000000000000000")
    expect(execFileCall?.args.join(" ")).not.toContain("alook-smk-deadbeef")
    expect(execFileCall?.args.join(" ")).toContain("-ErrorAction Stop")

    const enoentResult = await serverMod.listWindowsWebViewProcesses(smokeDir, [], {
      env: {},
      execFile: (
        _exe: string,
        _args: string[],
        _opts: unknown,
        cb: (error: Error | null, stdout?: string) => void,
      ) => {
        cb(Object.assign(new Error("spawn powershell.exe ENOENT"), { code: "ENOENT" }))
      },
    })
    expect(enoentResult).toBeNull()

    let fallbackExec = ""
    expect(await serverMod.listWindowsWebViewProcesses(smokeDir, [], {
      env: {},
      runPowerShell: async (exe: string) => {
        fallbackExec = exe
        return ""
      },
    })).toEqual([])
    expect(fallbackExec).toBe("powershell.exe")
    expect(await serverMod.listWindowsWebViewProcesses("C:\\", [])).toBeNull()
    expect(await serverMod.listWindowsWebViewProcesses(smokeDir, [], {
      runPowerShell: async () => "42:bad space",
    })).toBeNull()
    expect(await serverMod.listWindowsWebViewProcesses(smokeDir, [], {
      runPowerShell: async () => {
        throw new Error("powershell unavailable")
      },
    })).toBeNull()

    // Dynamically accumulates orphaned child PIDs across root exit, exercises post-settle relock, and clamps timeout.
    let clock = 0
    let scriptCacheLockedOnce = true
    let relockedOnce = false
    const seenTracked: string[][] = []
    const seenTimeouts: number[] = []
    const responses = [["100:t0", "101:t0"], ["101:t0"], [], []]
    const logs: string[] = []
    await serverMod.waitForWindowsWebViewTeardown(smokeDir, "win-orphan", {
      platform: "win32",
      timeoutMs: 2_000,
      trackedProcesses: ["100:t0"],
      now: () => clock,
      sleep: async (ms: number) => { clock += ms },
      isFileLocked: (filePath: string) => {
        const normalized = filePath.replace(/\\/g, "/")
        if (scriptCacheLockedOnce && normalized.endsWith("Service Worker/ScriptCache/index")) {
          scriptCacheLockedOnce = false
          return true
        }
        if (!relockedOnce && seenTracked.length === 3 && normalized.endsWith("EBWebView/lockfile")) {
          relockedOnce = true
          return true
        }
        return false
      },
      listProcesses: async (_dir: string, tracked: string[], opts: { timeoutMs: number }) => {
        seenTracked.push(tracked)
        seenTimeouts.push(opts.timeoutMs)
        return responses.shift() ?? []
      },
      log: (line: string) => logs.push(line),
    })
    expect(scriptCacheLockedOnce).toBe(false)
    expect(relockedOnce).toBe(true)
    expect(seenTracked).toHaveLength(4)
    expect(seenTracked[1]).toEqual(["100:t0", "101:t0"])
    expect(seenTimeouts.every((ms) => ms >= 500 && ms <= 2_000)).toBe(true)
    expect(
      logs.some((line) => line.includes("locks & processes released") && line.includes("processChecks=4")),
    ).toBe(true)

    // PowerShell unavailable exercises real defaultIsFileLocked (existing + missing)
    // and swRequests cleanly in one temp dir.
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const tmpSmokeDir = mkdtempSync(`${tmpdir()}/alook-smk-locktest-`)
    try {
      mkdirSync(`${tmpSmokeDir}/EBWebView`, { recursive: true })
      writeFileSync(`${tmpSmokeDir}/EBWebView/lockfile`, "")
      writeFileSync(`${tmpSmokeDir}/sw.js`, "// sw")
      let fallbackClock = 0
      let listCalls = 0
      await serverMod.waitForWindowsWebViewTeardown(tmpSmokeDir, "win-fallback", {
        platform: "win32",
        now: () => fallbackClock,
        sleep: async (ms: number) => { fallbackClock += ms },
        listProcesses: async () => {
          listCalls += 1
          return null
        },
        log: () => {},
      })
      expect(listCalls).toBe(1)

      const swController = serverMod.createReleaseServerController(
        {
          PrevRelease: {
            key: "PrevRelease",
            outDir: tmpSmokeDir,
            mainBuildId: "build-prev-1234",
            schemaVersion: 26,
          },
        },
        { push: () => {} },
      )
      expect(swController.state.stats.swRequests).toBe(0)
      let swBody = ""
      const originalLog = console.log
      console.log = () => {}
      try {
        await swController.handleRequest(
          { method: "GET", url: "/sw.js" },
          { writeHead: () => {}, end: (body: string | Buffer) => { swBody = String(body) } },
        )
      } finally {
        console.log = originalLog
      }
      expect(swBody).toBe("// sw")
      expect(swController.state.stats.swRequests).toBe(1)
      swController.resetCounters()
      expect(swController.state.stats.swRequests).toBe(0)
    } finally {
      rmSync(tmpSmokeDir, { recursive: true, force: true })
    }

    // After processCheckDisabled=true, subsequent unlocked iterations skip listProcesses
    // and timeout reports lastLockedPath.
    let relockTimeoutClock = 0
    const relockTimeoutLogs: string[] = []
    let fallbackRelockListCalls = 0
    let lockfilePass = 0
    await serverMod.waitForWindowsWebViewTeardown(smokeDir, "win-fallback-relock", {
      platform: "win32",
      timeoutMs: 1_400,
      now: () => relockTimeoutClock,
      sleep: async (ms: number) => { relockTimeoutClock += ms },
      isFileLocked: (filePath: string) => {
        if (!filePath.replace(/\\/g, "/").endsWith("EBWebView/lockfile")) return false
        lockfilePass += 1
        // Pass 1 (iter 1 top): unlocked -> listProcesses returns null. Pass 2 (iter 1 settle): locked.
        // Pass 3 (iter 2 top): unlocked -> must NOT re-call listProcesses. Pass 4+: stays locked until deadline.
        return lockfilePass === 2 || lockfilePass >= 4
      },
      listProcesses: async () => {
        fallbackRelockListCalls += 1
        return null
      },
      log: (line: string) => relockTimeoutLogs.push(line),
    })
    expect(fallbackRelockListCalls).toBe(1)
    expect(lockfilePass).toBeGreaterThanOrEqual(4)
    expect(
      relockTimeoutLogs.some(
        (line) =>
          line.includes("teardown still busy") &&
          line.includes("lockfile") &&
          line.includes("processChecks=1"),
      ),
    ).toBe(true)

    // Non-Windows is a no-op; deadline expiry logs warning and clamps PowerShell timeout floor to 500ms.
    await serverMod.waitForWindowsWebViewTeardown(smokeDir, "darwin-noop", {
      platform: "darwin",
      listProcesses: async () => { throw new Error("unexpected call on darwin") },
    })
    let busyClock = 0
    const busyLogs: string[] = []
    const busyTimeouts: number[] = []
    await serverMod.waitForWindowsWebViewTeardown(smokeDir, "win-busy", {
      platform: "win32",
      timeoutMs: 400,
      now: () => busyClock,
      sleep: async (ms: number) => { busyClock += ms },
      isFileLocked: () => false,
      listProcesses: async (_dir: string, _tracked: string[], opts: { timeoutMs: number }) => {
        busyTimeouts.push(opts.timeoutMs)
        return ["77:t0"]
      },
      log: (line: string) => busyLogs.push(line),
    })
    expect(busyTimeouts).toEqual([500, 500])
    expect(
      busyLogs.some((line) => line.includes("teardown still busy") && line.includes("remainingProcesses=1")),
    ).toBe(true)
  })
})

describe("Release external-boundary idempotent retry contract", () => {
  it("wraps release uploads, edits, creates, npm publish, minisign fetch, and non-blocking Discord notifications with bounded retries", () => {
    const parsedPublishApp = sharedYaml.parse(publishWorkflows[0]) as {
      jobs: { publish: { steps: Array<{ name?: string; run?: string; env?: Record<string, string> }> } }
    }
    const parsedPublishDaemon = sharedYaml.parse(publishDaemonWorkflow) as {
      jobs: {
        publish: { steps: Array<{ name?: string; run?: string; env?: Record<string, string> }> }
        "publish-managed-release": { steps: Array<{ name?: string; run?: string }> }
        "sync-release-host": { "timeout-minutes"?: number }
      }
    }

    const parsedPublishSdk = sharedYaml.parse(publishWorkflows[2]) as {
      jobs: {
        publish: {
          if?: string
          permissions?: Record<string, string>
          steps: Array<{ name?: string; run?: string; env?: Record<string, string> }>
        }
      }
    }

    // 1. Auto-tag release: idempotent gh release create + bounded non-blocking Discord webhook.
    expect(autoTagReleaseWorkflow).toContain("node scripts/ci/release/release-retry.mjs")
    expect(autoTagReleaseWorkflow).toContain('--check gh release view "$TAG"')
    expect(autoTagReleaseWorkflow).toContain("--retry 2 --retry-delay 2 --retry-all-errors")
    expect(autoTagReleaseWorkflow).toContain("::warning::Discord release notification failed")

    // 2. Desktop release: immutable per-file retry helper with zero --clobber + retried notes view/edit.
    expect(desktopReleaseWorkflow).not.toContain("--clobber")
    expect(desktopReleaseWorkflow).toContain("--immutable-release-upload")
    expect(desktopReleaseWorkflow).toContain('node scripts/ci/release/release-retry.mjs -- gh release edit "$TAG" --notes-file "$notes"')

    // 3. Mobile release: retried clobber APK upload + retried notes view/edit.
    expect(mobileReleaseWorkflow).toContain("node scripts/ci/release/release-retry.mjs -- gh release upload")
    expect(mobileReleaseWorkflow).toContain('node scripts/ci/release/release-retry.mjs -- gh release edit "$TAG" --repo "$GITHUB_REPOSITORY" --notes-file "$notes_file"')

    // 4. npm publish (app & daemon): idempotent npm view pre-check before each retry attempt.
    const appSteps = parsedPublishApp.jobs.publish.steps
    expect(publishWorkflows[0]).toContain("path: .turbo/cache")
    expect(publishWorkflows[0]).toContain("path: src/web/.next/cache")
    expect(publishWorkflows[0]).not.toContain("NEXT_PUBLIC_WS_DO_PORT")
    const appPackStep = appSteps.find((step) => step.run?.includes("verify-packed-artifact.mjs"))
    expect(appPackStep?.env?.ALOOK_APP_SKIP_PREPACK).toBe("1")
    expect(appPackStep?.run).toContain("pnpm --filter @alook/app pack")
    const appNpmStep = appSteps.find((step) => step.run?.includes("npm publish"))
    expect(appNpmStep?.env?.VERSION).toBe("${{ steps.version.outputs.version }}")
    expect(appNpmStep?.env?.TARBALL).toBe("${{ steps.pack.outputs.tarball }}")
    expect(appNpmStep?.run).toContain("release-retry.mjs")
    expect(appNpmStep?.run).toContain('--check npm view "@alook/app@${VERSION}" version')
    expect(appNpmStep?.run).toContain('npm publish "$TARBALL" --access public')
    const appPkg = JSON.parse(readFileSync(resolve(repositoryRoot, "src/app/package.json"), "utf8")) as {
      scripts?: { prepack?: string }
    }
    expect(appPkg.scripts?.prepack).toContain("ALOOK_APP_SKIP_PREPACK")
    expect(appPkg.scripts?.prepack).toContain("bundled/web")

    const daemonNpmStep = parsedPublishDaemon.jobs.publish.steps.find((step) => step.run?.includes("npm publish"))
    expect(daemonNpmStep?.env?.VERSION).toBe("${{ needs.check.outputs.version }}")
    expect(daemonNpmStep?.run).toContain("release-retry.mjs")
    expect(daemonNpmStep?.run).toContain('--check npm view "@alook/daemon@${VERSION}" version')

    expect(parsedPublishSdk.jobs.publish.if).toContain("github.ref == 'refs/heads/main'")
    expect(parsedPublishSdk.jobs.publish.permissions?.["id-token"]).toBe("write")
    const sdkCheckStep = parsedPublishSdk.jobs.publish.steps.find((step) =>
      step.run?.includes("scripts/ci/release/check-npm-published.mjs"),
    )
    expect(sdkCheckStep?.run).toContain("--package @alook/sdk")
    expect(sdkCheckStep?.run).toContain("--allow-unregistered-on-push")
    const sdkPackStep = parsedPublishSdk.jobs.publish.steps.find((step) => step.run?.includes("verify-packed.mjs"))
    expect(sdkPackStep?.env?.ALOOK_SDK_SKIP_PREPACK).toBe("1")
    const sdkNpmStep = parsedPublishSdk.jobs.publish.steps.find((step) => step.run?.includes("npm publish"))
    expect(sdkNpmStep?.env?.VERSION).toBe("${{ steps.version.outputs.version }}")
    expect(sdkNpmStep?.run).toContain("release-retry.mjs")
    expect(sdkNpmStep?.run).toContain('--check npm view "@alook/sdk@${VERSION}" version')

    // 5. Daemon managed release: curl retry on minisign, idempotent create + clobber upload, 10m sync job timeout.
    const minisignStep = parsedPublishDaemon.jobs["publish-managed-release"].steps.find((step) =>
      step.run?.includes("MINISIGN_URL"),
    )
    expect(minisignStep?.run).toContain("--retry 3 --retry-delay 2 --retry-all-errors")
    const daemonReleaseStep = parsedPublishDaemon.jobs["publish-managed-release"].steps.find((step) =>
      step.run?.includes("gh release create"),
    )
    expect(daemonReleaseStep?.run).toContain('--check gh release view "$TAG"')
    expect(daemonReleaseStep?.run).toContain('gh release upload "$TAG" --clobber')
    expect(parsedPublishDaemon.jobs["sync-release-host"]["timeout-minutes"]).toBe(10)
  })

  it("enforces main-branch OIDC guards and fail-closed npm/release pre-checks across all workflows", () => {
    const splitTopLevel = (expr: string, op: "&&" | "||"): string[] => {
      const parts: string[] = []
      let depth = 0
      let quote: "'" | '"' | null = null
      let start = 0
      for (let i = 0; i < expr.length; i += 1) {
        const ch = expr[i]
        if (quote) {
          if (ch === quote) quote = null
          continue
        }
        if (ch === "'" || ch === '"') quote = ch
        else if (ch === "(") depth += 1
        else if (ch === ")") depth -= 1
        else if (depth === 0 && expr.slice(i, i + 2) === op) {
          parts.push(expr.slice(start, i).trim())
          start = i + 2
          i += 1
        }
      }
      parts.push(expr.slice(start).trim())
      return parts
    }

    const unwrapParens = (raw: string): string => {
      let text = raw.trim()
      if (text.startsWith("${{") && text.endsWith("}}")) {
        text = text.slice(3, -2).trim()
      }
      while (text.startsWith("(") && text.endsWith(")")) {
        let depth = 0
        let balanced = true
        let quote: "'" | '"' | null = null
        for (let i = 0; i < text.length; i += 1) {
          const ch = text[i]
          if (quote) {
            if (ch === quote) quote = null
            continue
          }
          if (ch === "'" || ch === '"') quote = ch
          else if (ch === "(") depth += 1
          else if (ch === ")") {
            depth -= 1
            if (depth === 0 && i < text.length - 1) {
              balanced = false
              break
            }
          }
        }
        if (!balanced) break
        text = text.slice(1, -1).trim()
      }
      return text
    }

    const hasMainBranchRefGuard = (ifExpr: unknown): boolean => {
      if (typeof ifExpr !== "string" || ifExpr.trim().length === 0) return false
      const normalized = unwrapParens(ifExpr)
      if (splitTopLevel(normalized, "||").length > 1) return false
      const conjuncts = splitTopLevel(normalized, "&&")
      return conjuncts.some((term) => {
        const inner = unwrapParens(term)
        if (
          /^github\.ref\s*==\s*['"]refs\/heads\/main['"]$/.test(inner) ||
          /^['"]refs\/heads\/main['"]\s*==\s*github\.ref$/.test(inner)
        ) {
          return true
        }
        return conjuncts.length > 1 && hasMainBranchRefGuard(inner)
      })
    }

    const grantsIdTokenWrite = (perms: Record<string, string> | string | undefined): boolean =>
      perms === "write-all" || (typeof perms === "object" && perms !== null && perms["id-token"] === "write")

    expect(hasMainBranchRefGuard("github.ref == 'refs/heads/main'")).toBe(true)
    expect(hasMainBranchRefGuard("'refs/heads/main' == github.ref")).toBe(true)
    expect(
      hasMainBranchRefGuard(
        "github.ref == 'refs/heads/main' && (github.event_name == 'push' || inputs.publish_release == true)",
      ),
    ).toBe(true)
    expect(
      hasMainBranchRefGuard(
        "${{ !cancelled() && github.ref == 'refs/heads/main' && needs.check.result == 'success' }}",
      ),
    ).toBe(true)
    expect(hasMainBranchRefGuard("((github.ref == 'refs/heads/main') && needs.a.result == 'success') && true")).toBe(
      true,
    )
    expect(hasMainBranchRefGuard("github.ref == 'refs/heads/main' || inputs.force == true")).toBe(false)
    expect(hasMainBranchRefGuard("(github.ref == 'refs/heads/main' || true) && inputs.force == true")).toBe(false)
    expect(hasMainBranchRefGuard("github.ref != 'refs/heads/main'")).toBe(false)
    expect(hasMainBranchRefGuard("github.event_name == 'push'")).toBe(false)
    expect(hasMainBranchRefGuard(undefined)).toBe(false)
    expect(grantsIdTokenWrite("write-all")).toBe(true)
    expect(grantsIdTokenWrite({ "id-token": "write" })).toBe(true)
    expect(grantsIdTokenWrite({ contents: "read" })).toBe(false)

    type ParsedWorkflow = {
      on?: Record<string, unknown> | string | string[]
      permissions?: Record<string, string> | string
      jobs?: Record<
        string,
        {
          if?: string
          permissions?: Record<string, string> | string
          steps?: Array<{ name?: string; run?: string }>
        }
      >
    }

    const rawNpmViewRe = /\bnpm\s+(?:-\S+\s+)*(?:view|info|show|v)\b/
    expect(rawNpmViewRe.test("npm view @alook/sdk version")).toBe(true)
    expect(rawNpmViewRe.test("npm --registry=https://registry.npmjs.org view @alook/sdk version")).toBe(true)
    expect(rawNpmViewRe.test("npm -s info @alook/sdk")).toBe(true)
    expect(rawNpmViewRe.test("npm publish --access public")).toBe(false)

    const workflowFiles = readdirSync(workflowRoot)
      .filter((name) => /\.ya?ml$/.test(name))
      .sort()
    expect(workflowFiles.length).toBeGreaterThanOrEqual(10)

    const verifiedOidcJobs: string[] = []
    const verifiedPublishFiles: string[] = []

    for (const filename of workflowFiles) {
      const source = normalizeWorkflow(readFileSync(resolve(workflowRoot, filename), "utf8"))
      const parsed = sharedYaml.parse(source, { uniqueKeys: true }) as ParsedWorkflow
      const onObj =
        parsed.on && typeof parsed.on === "object" && !Array.isArray(parsed.on)
          ? parsed.on
          : Array.isArray(parsed.on)
            ? Object.fromEntries(parsed.on.map((key) => [key, {}]))
            : typeof parsed.on === "string"
              ? { [parsed.on]: {} }
              : {}
      const triggerNames = Object.keys(onObj)
      const pushTrigger = onObj.push as
        | { branches?: unknown; "branches-ignore"?: unknown; tags?: unknown; "tags-ignore"?: unknown }
        | null
        | undefined
      const pushAllowsNonMain =
        triggerNames.includes("push") &&
        (!Array.isArray(pushTrigger?.branches) ||
          pushTrigger.branches.length !== 1 ||
          pushTrigger.branches[0] !== "main" ||
          pushTrigger["branches-ignore"] != null ||
          pushTrigger.tags != null ||
          pushTrigger["tags-ignore"] != null)
      const requiresMainOidcGuard =
        /^publish-.*\.ya?ml$/.test(filename) ||
        triggerNames.some((t) => t !== "push") ||
        pushAllowsNonMain

      const jobs = parsed.jobs ?? {}
      const isPublishWorkflow = /^publish-.*\.ya?ml$/.test(filename)
      let foundHelperInPublish = false

      for (const [jobName, job] of Object.entries(jobs)) {
        const effectivePerms = job.permissions !== undefined ? job.permissions : parsed.permissions
        if (grantsIdTokenWrite(effectivePerms) && requiresMainOidcGuard) {
          expect(
            hasMainBranchRefGuard(job.if),
            `${filename}:${jobName} grants id-token: write without a main-branch ref guard`,
          ).toBe(true)
          verifiedOidcJobs.push(`${filename}:${jobName}`)
        }

        for (const step of job.steps ?? []) {
          const run = step.run ?? ""
          if (isPublishWorkflow && run.includes("scripts/ci/release/check-npm-published.mjs")) {
            expect(run, `${filename}:${jobName}`).toContain("--package")
            expect(run, `${filename}:${jobName}`).toContain("--version")
            foundHelperInPublish = true
          }
          const sanitizedRun = run.includes("scripts/ci/release/release-retry.mjs")
            ? run.replaceAll(/--check\s+npm\s+view\b/g, "")
            : run
          expect(
            rawNpmViewRe.test(sanitizedRun),
            `${filename}:${jobName} must use scripts/ci/release/check-npm-published.mjs instead of raw npm view`,
          ).toBe(false)
        }
      }

      if (isPublishWorkflow) {
        expect(foundHelperInPublish, `${filename} must run check-npm-published.mjs`).toBe(true)
        verifiedPublishFiles.push(filename)
      }
    }

    expect(verifiedOidcJobs).toEqual(
      expect.arrayContaining([
        "mobile-release.yml:publish-android",
        "mobile-release.yml:sync-release-manifest",
        "publish-app.yml:publish",
        "publish-daemon.yml:publish",
        "publish-daemon.yml:sync-release-host",
        "publish-sdk.yml:publish",
        "sync-releases.yml:sync",
      ]),
    )
    expect(verifiedPublishFiles).toEqual(["publish-app.yml", "publish-daemon.yml", "publish-sdk.yml"])

    const daemonCheckJob = (sharedYaml.parse(publishDaemonWorkflow) as ParsedWorkflow).jobs?.check
    const daemonReleaseCheckStep = daemonCheckJob?.steps?.find((step) => step.run?.includes("gh release view"))
    expect(daemonReleaseCheckStep?.run).toContain("release not found|HTTP 404")
    expect(daemonReleaseCheckStep?.run).toContain("exit 1")
    expect(daemonReleaseCheckStep?.run).not.toContain("2>/dev/null")
  })
})

const RUST_LEX_TOKENS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\/\/[^\n]*/y, ""],
  [/b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[^}]*\}|.)|[^'\\])'/y, "''"],
  [/[bc]?r(#*)"[\s\S]*?"\1/y, '""'],
  [/[bc]?"(?:\\[\s\S]|[^"\\])*"/y, '""'],
]
const RUST_PATH_PREFIX = "(?:(?:::\\s*)?[A-Za-z_][A-Za-z0-9_]*\\s*::\\s*)*"
const RUST_IGNORE_BODY_RE = new RegExp(`^${RUST_PATH_PREFIX}ignore(?:\\s*(?:=|\\(|$))`)
const RUST_CFG_ATTR_HEAD_RE = new RegExp(`^${RUST_PATH_PREFIX}cfg_attr\\s*\\(`)

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (ch === "(" || ch === "[" || ch === "{") depth += 1
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1)
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

function isRustIgnoreAttrBody(raw: string): boolean {
  const body = raw.trim()
  if (RUST_IGNORE_BODY_RE.test(body)) return true
  const cfgHead = RUST_CFG_ATTR_HEAD_RE.exec(body)
  if (!cfgHead || !body.endsWith(")")) return false
  return splitTopLevelCommas(body.slice(cfgHead[0].length, -1)).slice(1).some(isRustIgnoreAttrBody)
}

function stripRustCommentsAndStringBodies(source: string, stripStrings = true): string {
  let out = ""
  for (let i = 0; i < source.length;) {
    if (source[i] === "/" && source[i + 1] === "*") {
      let depth = 1
      for (i += 2; i < source.length && depth > 0;) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1
          i += 2
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1
          i += 2
        } else {
          if (source[i] === "\n") out += "\n"
          i += 1
        }
      }
      continue
    }
    let matched = false
    for (const [re, replacement] of RUST_LEX_TOKENS) {
      re.lastIndex = i
      const hit = re.exec(source)
      if (hit) {
        out += stripStrings || replacement === "" ? replacement : hit[0]
        i = re.lastIndex
        matched = true
        break
      }
    }
    if (!matched) {
      out += source[i]!
      i += 1
    }
  }
  return out
}

function findRustIgnoreAttributes(source: string): string[] {
  const stripped = stripRustCommentsAndStringBodies(source)
  const found: string[] = []
  for (let i = 0; i < stripped.length; i += 1) {
    if (stripped[i] !== "#") continue
    let open = i + 1
    while (open < stripped.length && /\s/.test(stripped[open]!)) open += 1
    if (stripped[open] === "!") {
      open += 1
      while (open < stripped.length && /\s/.test(stripped[open]!)) open += 1
    }
    if (stripped[open] !== "[") continue
    let depth = 0
    let j = open
    for (; j < stripped.length; j += 1) {
      if (stripped[j] === "[") depth += 1
      else if (stripped[j] === "]" && --depth === 0) break
    }
    const attr = stripped.slice(i, j + 1)
    if (isRustIgnoreAttrBody(stripped.slice(open + 1, j))) found.push(attr)
    i = j
  }
  return found
}

describe("Desktop Rust loopback preview proxy matrix contract", () => {
  it("enforces zero #[ignore] attributes across local_preview*.rs and active test registration", () => {
    expect(findRustIgnoreAttributes("#[ignore]\n#[test]\nfn a() {}")).toEqual(["#[ignore]"])
    expect(findRustIgnoreAttributes("# [ignore]\nfn a() {}")).toEqual(["# [ignore]"])
    expect(findRustIgnoreAttributes("# ! [ignore]\nfn a() {}")).toEqual(["# ! [ignore]"])
    expect(findRustIgnoreAttributes('#[ignore = "flaky"]\nfn a() {}')).toEqual(['#[ignore = ""]'])
    expect(findRustIgnoreAttributes("const Q: char = '\"';\n#[ignore]\nfn a() {}")).toEqual(["#[ignore]"])
    expect(findRustIgnoreAttributes("#[::core::prelude::v1::ignore]\nfn a() {}")).toEqual([
      "#[::core::prelude::v1::ignore]",
    ])
    expect(findRustIgnoreAttributes("#[core :: prelude :: v1 :: ignore]\nfn a() {}")).toEqual([
      "#[core :: prelude :: v1 :: ignore]",
    ])
    expect(findRustIgnoreAttributes("#[cfg_attr(all(), ::core::prelude::v1::ignore)]\nfn a() {}")).toEqual([
      "#[cfg_attr(all(), ::core::prelude::v1::ignore)]",
    ])
    expect(findRustIgnoreAttributes("#[cfg_attr(a, cfg_attr(b, ignore))]\nfn a() {}")).toHaveLength(1)
    expect(findRustIgnoreAttributes("#[cfg_attr(not(ignore), allow(dead_code))]\nfn a() {}")).toEqual([])
    expect(findRustIgnoreAttributes("#[cfg_attr(all(unix, ignore), allow(dead_code))]\nfn a() {}")).toEqual([])
    expect(findRustIgnoreAttributes('#[cfg_attr(test, serde(rename = "x", ignore))]\nfn a() {}')).toEqual([])
    expect(findRustIgnoreAttributes("#[ignore::foo]\nfn a() {}")).toEqual([])
    expect(findRustIgnoreAttributes('#[cfg_attr(\n  all(unix, not(windows)),\n  ignore = "todo"\n)]\nfn a() {}'))
      .toHaveLength(1)
    expect(
      findRustIgnoreAttributes(
        '// #[ignore]\n/* #[cfg_attr(unix, ignore)] */\nlet s = "#[ignore]";\n'
        + 'let r = r#"#[ignore]"#;\nlet c1 = c"#[ignore]";\nlet c2 = cr#"#[ignore]"#;\n',
      ),
    ).toEqual([])

    const isLocalPreviewRs = (rel: string) => rel.endsWith(".rs") && /(?:^|\/)local_preview/.test(rel)
    const localPreviewFiles = [
      ...collectMatchingFiles(repositoryRoot, resolve(repositoryRoot, "src/desktop/src-tauri/src"), isLocalPreviewRs),
      ...collectMatchingFiles(
        repositoryRoot,
        resolve(repositoryRoot, "src/desktop/src-tauri/tests"),
        isLocalPreviewRs,
      ),
    ].sort()
    expect(localPreviewFiles).toEqual(
      expect.arrayContaining([
        "src/desktop/src-tauri/src/local_preview_http.rs",
        "src/desktop/src-tauri/src/local_preview_proxy.rs",
        "src/desktop/src-tauri/src/local_preview_proxy_tests.rs",
      ]),
    )

    let activeTestCount = 0
    for (const rel of localPreviewFiles) {
      const source = readFileSync(resolve(repositoryRoot, rel), "utf8")
      expect(findRustIgnoreAttributes(source), `${rel} must have 0 #[ignore] attributes`).toEqual([])
      const stripped = stripRustCommentsAndStringBodies(source)
      const tests = stripped.match(/#\[\s*(?:(?:::)?[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^)]*\))?\s*\]/g) ?? []
      activeTestCount += tests.length
    }
    expect(activeTestCount).toBeGreaterThanOrEqual(4)
    expect(stripRustCommentsAndStringBodies(desktopRustEntry)).toContain("mod local_preview_proxy;")
    const proxySrc = readFileSync(resolve(repositoryRoot, "src/desktop/src-tauri/src/local_preview_proxy.rs"), "utf8")
    expect(stripRustCommentsAndStringBodies(proxySrc, false)).toContain('#[path = "local_preview_proxy_tests.rs"]')
  })

  it("runs the full Rust loopback proxy suite in Desktop Rust CI without skipping and routes manifest paths", () => {
    type ParsedCiWorkflow = {
      jobs?: Record<string, {
        "continue-on-error"?: boolean | string
        defaults?: { run?: { "working-directory"?: string } }
        steps?: Array<{
          run?: string
          if?: unknown
          "working-directory"?: string
          "continue-on-error"?: boolean | string
        }>
      }>
    }
    const isContinueDisabled = (val: unknown) => val === undefined || val === false
    const parsedCi = sharedYaml.parse(ciWorkflow, { uniqueKeys: true }) as ParsedCiWorkflow
    for (const jobName of ["desktop-rust-linux", "desktop-apple"] as const) {
      const job = parsedCi.jobs?.[jobName]
      expect(job, `${jobName}: missing job`).toBeDefined()
      expect(isContinueDisabled(job?.["continue-on-error"]), jobName).toBe(true)
      const jobWorkdir = job?.defaults?.run?.["working-directory"]
      const cargoTestSteps = (job?.steps ?? []).filter((step) => /\bcargo\s+test\b/.test(step.run ?? ""))
      expect(cargoTestSteps.length, `${jobName}: missing cargo test step`).toBeGreaterThan(0)
      const hasFullSuiteRun = cargoTestSteps.some((step) => {
        if (step.if !== undefined || !isContinueDisabled(step["continue-on-error"])) return false
        if ((step["working-directory"] ?? jobWorkdir) !== "src/desktop/src-tauri") return false
        return (step.run ?? "").trim() === "cargo test --locked"
      })
      expect(
        hasFullSuiteRun,
        `${jobName}: must run unconditional bare "cargo test --locked" in src/desktop/src-tauri`,
      ).toBe(true)
      for (const step of cargoTestSteps) {
        expect(step.run ?? "", `${jobName}: cargo test must not skip tests`).not.toMatch(/--skip\b|--no-run\b/)
      }
    }

    const manifest = loadScopeManifest() as {
      packages: Array<{ name: string; root: string; rust?: boolean }>
    }
    const desktopPkg = manifest.packages.find((pkg) => pkg.name === "@alook/desktop")
    expect(desktopPkg?.root).toBe("src/desktop")
    expect(desktopPkg?.rust).toBe(true)

    for (const path of [
      "src/shared/src/lib/html-preview-annotate-script.ts",
      "src/shared/src/lib/html-preview-csp.ts",
      "src/shared/src/lib/html-preview-rules.ts",
      "src/shared/src/lib/html-attachment-preview.ts",
      "src/api/src/services/html-preview-token.ts",
      "src/api/src/services/html-attachment-preview.ts",
      "src/web/public/_headers",
      "src/desktop/src-tauri/src/local_preview_http.rs",
      "src/desktop/src-tauri/src/local_preview_proxy.rs",
      "src/desktop/src-tauri/src/local_preview_proxy_tests.rs",
    ]) {
      expect(matchedCiContractTests([path], manifest), path).toContain(
        "scripts/ci/contracts/html-preview-csp-parity-contract.test.ts",
      )
    }

    for (const path of [
      "src/desktop/src-tauri/src/local_preview_http.rs",
      "src/desktop/src-tauri/src/local_preview_proxy.rs",
      "src/desktop/src-tauri/src/local_preview_proxy_tests.rs",
      "src/desktop/src-tauri/src/zoom.rs",
    ]) {
      expect(matchedCiContractTests([path], manifest), path).toContain(
        "scripts/ci/contracts/workflow-contract.test.ts",
      )
    }
  })
})

describe("Linux APT third-party source hygiene contract", () => {
  it("prunes non-Ubuntu APT sources before every Linux APT step without disabling ubuntu.sources", () => {
    type ParsedWorkflow = {
      jobs?: Record<string, {
        steps?: Array<{ name?: string; run?: string }>
      }>
    }
    const workflowFiles = readdirSync(workflowRoot)
      .filter((name) => /\.ya?ml$/.test(name))
      .sort()
    const explicitAptUpdateSites = new Set([
      "ci.yml:desktop-rust-linux",
      "desktop-release.yml:build-unix",
      "db-query-check.yml:check",
    ])
    const expectedAptSites = [
      "ci.yml:desktop-rust-linux",
      "ci.yml:e2e-ui-mobile-webkit",
      "ci.yml:update-gate",
      "desktop-release.yml:build-unix",
      "db-query-check.yml:check",
    ]
    const observedAptSites: Array<{ site: string; run: string }> = []

    for (const filename of workflowFiles) {
      const source = normalizeWorkflow(readFileSync(resolve(workflowRoot, filename), "utf8"))
      expect(
        source,
        `${filename}: must never disable /etc/apt/sources.list.d via Dir::Etc::sourceparts`,
      ).not.toContain("Dir::Etc::sourceparts")
      const parsed = sharedYaml.parse(source, { uniqueKeys: true }) as ParsedWorkflow
      for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          const run = step.run ?? ""
          if (!/\bapt-get\b|\bplaywright\s+install-deps\b/.test(run)) continue
          observedAptSites.push({ site: `${filename}:${jobName}`, run })
        }
      }
    }

    expect(observedAptSites.map((entry) => entry.site).sort()).toEqual(
      [...expectedAptSites].sort(),
    )

    const pruneHead = "sudo find /etc/apt/sources.list.d -maxdepth 1 -type f"
    const pruneTail = String.raw`\( -name '*.list' -o -name '*.sources' \) ! -name 'ubuntu.*' -delete`
    for (const { site, run } of observedAptSites) {
      expect(run, `${site}: missing sources.list.d find command`).toContain(pruneHead)
      expect(run, `${site}: must prune non-Ubuntu .list/.sources files`).toContain(pruneTail)
      const pruneIdx = run.indexOf("! -name 'ubuntu.*' -delete")
      const aptMatch = run.match(/\bapt-get\b|\bplaywright\s+install-deps\b/)
      expect(aptMatch?.index, `${site}: missing APT invocation`).toBeGreaterThan(-1)
      expect(
        pruneIdx,
        `${site}: non-Ubuntu APT pruning must run before apt-get / playwright install-deps`,
      ).toBeLessThan(aptMatch!.index!)
      const loopStartIdx = run.indexOf("for attempt in 1 2 3; do")
      const loopFailIdx = run.indexOf('[ "$attempt" -lt 3 ] || exit 1')
      expect(loopStartIdx, `${site}: missing bounded 3-attempt retry loop`).toBeGreaterThan(pruneIdx)
      expect(loopStartIdx, `${site}: retry loop must wrap APT invocation`).toBeLessThan(aptMatch!.index!)
      expect(loopFailIdx, `${site}: retry loop must fail closed on attempt 3`).toBeGreaterThan(aptMatch!.index!)

      if (explicitAptUpdateSites.has(site)) {
        expect(run, `${site}: must keep APT::Update::Error-Mode=any`).toContain(
          "-o APT::Update::Error-Mode=any",
        )
        expect(run, `${site}: must set Acquire::Retries=3`).toContain("-o Acquire::Retries=3")
        expect(run, `${site}: apt-get update must use retries + error-mode`).toMatch(
          /-o Acquire::Retries=3 -o APT::Update::Error-Mode=any update && break/,
        )
        expect(run, `${site}: apt-get install must set Acquire::Retries=3`).toMatch(
          /-o Acquire::Retries=3 install -y/,
        )
      }
    }
  })
})

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  type FilenameConventionAllowlist,
  validateFilenameConventions,
} from "./filename-convention-contract"

const root = resolve(import.meta.dirname, "../../..")
const allowlist = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../fixtures/filename-convention-allowlist.json"), "utf8"),
) as FilenameConventionAllowlist

const emptyAllowlist: FilenameConventionAllowlist = {
  schemaVersion: 1,
  policy: "exact_tool_generated_allowlist",
  allowedNonKebabFiles: {},
}

describe("filename convention and placement contract", () => {
  it("enforces kebab-case filenames and placement rules across all guarded roots", { timeout: 60_000 }, () => {
    const report = validateFilenameConventions(root, allowlist)
    expect(report.scannedFileCount).toBeGreaterThan(2000)
    expect(report.violations).toEqual([])
    expect(report.nonKebabFiles).toEqual(Object.keys(allowlist.allowedNonKebabFiles).sort())
    expect(report.misplacedLibHooks).toEqual([])
    expect(report.misplacedTestHarnesses).toEqual([])
  })

  it("rejects camelCase, PascalCase, and snake_case JS/TS basenames with exact relative paths", () => {
    const report = validateFilenameConventions(root, emptyAllowlist, {
      filesOverride: [
        "src/daemon/src/camelCaseFile.ts",
        "src/web/src/components/PascalCaseWidget.tsx",
        "scripts/ci/snake_case_helper.mjs",
      ],
    })
    expect(report.violations).toEqual([
      'Non-kebab JS/TS filename "scripts/ci/snake_case_helper.mjs" must use kebab-case',
      'Non-kebab JS/TS filename "src/daemon/src/camelCaseFile.ts" must use kebab-case',
      'Non-kebab JS/TS filename "src/web/src/components/PascalCaseWidget.tsx" must use kebab-case',
    ])
  })

  it("accepts kebab-case, multi-dot suffixes, declaration files, Next.js route segments, excluded roots, and allowlisted files", () => {
    const report = validateFilenameConventions(root, allowlist, {
      filesOverride: [
        "src/web/src/components/message-card.dom.test.tsx",
        "src/web/src/lib/community/channel-data.server.ts",
        "src/daemon/src/cli/daemon-refresh.packed.test.ts",
        "src/web/src/types/globalEnv.d.ts",
        "src/web/src/app/(auth)/channels/[id]/page.tsx",
        "src/web/src/app/_og/route.ts",
        "src/storybook/public/mockServiceWorker.js",
        "src/videos/src/IntroScene.tsx",
        "src/desktop/scripts/native_geometry.js",
        "src/benchmark/benchRunner.ts",
      ],
    })
    expect(report.violations).toEqual([])
    expect(report.nonKebabFiles).toEqual(["src/storybook/public/mockServiceWorker.js"])
  })

  it("rejects stale allowlist entries when missing or already kebab-case", () => {
    const fixtureAllowlist: FilenameConventionAllowlist = {
      schemaVersion: 1,
      policy: "exact_tool_generated_allowlist",
      allowedNonKebabFiles: {
        "src/storybook/public/missingServiceWorker.js": "Missing file should fail",
        "src/web/src/lib/already-kebab.ts": "Already compliant file should fail",
      },
    }
    const report = validateFilenameConventions(root, fixtureAllowlist, {
      filesOverride: ["src/web/src/lib/already-kebab.ts"],
    })
    expect(report.violations).toEqual([
      'Stale allowlist entry "src/storybook/public/missingServiceWorker.js": file does not exist in guarded roots',
      'Stale allowlist entry "src/web/src/lib/already-kebab.ts": filename already complies with kebab-case',
    ])
  })

  it("rejects React hooks under src/web/src/lib/** while allowing them in hooks and lib tests", () => {
    const report = validateFilenameConventions(root, emptyAllowlist, {
      filesOverride: [
        "src/web/src/lib/avatar/use-foo.ts",
        "src/web/src/lib/use-bar.tsx",
        "src/web/src/lib/avatar/use-foo.test.ts",
        "src/web/src/lib/__tests__/use-helper.ts",
        "src/web/src/hooks/use-foo.ts",
        "src/web/src/hooks/community/use-bar.ts",
      ],
    })
    expect(report.misplacedLibHooks).toEqual([
      "src/web/src/lib/avatar/use-foo.ts",
      "src/web/src/lib/use-bar.tsx",
    ])
    expect(report.violations).toEqual([
      'React hook "src/web/src/lib/avatar/use-foo.ts" must live under src/web/src/hooks/** or src/web/src/hooks/community/** instead of src/web/src/lib/**',
      'React hook "src/web/src/lib/use-bar.tsx" must live under src/web/src/hooks/** or src/web/src/hooks/community/** instead of src/web/src/lib/**',
    ])
  })

  it("rejects test harnesses inside hooks and components while allowing them under src/web/src/test/**", () => {
    const report = validateFilenameConventions(root, emptyAllowlist, {
      filesOverride: [
        "src/web/src/hooks/community/community-ws/test-harness.ts",
        "src/web/src/components/community/chat-view.harness.tsx",
        "src/web/src/test/foo-harness.ts",
        "src/web/src/test/community-ws/test-harness.ts",
      ],
    })
    expect(report.misplacedTestHarnesses).toEqual([
      "src/web/src/components/community/chat-view.harness.tsx",
      "src/web/src/hooks/community/community-ws/test-harness.ts",
    ])
    expect(report.violations).toEqual([
      'Test harness "src/web/src/components/community/chat-view.harness.tsx" must live under src/web/src/test/** instead of src/web/src/hooks/** or src/web/src/components/**',
      'Test harness "src/web/src/hooks/community/community-ws/test-harness.ts" must live under src/web/src/test/** instead of src/web/src/hooks/** or src/web/src/components/**',
    ])
  })
})

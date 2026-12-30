import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  CHANGELOG_RELATIVE_PATH,
  CHANGELOG_SUMMARY_RELATIVE_PATH,
  buildChangelogSummaryEntries,
  compareVersions,
  computeNextCalverVersion,
  formatBumpUsage,
  formatChangelogJson,
  formatDryRunSummary,
  formatTodayDate,
  parseBumpArgs,
  parseMarkdownReleaseNotes,
  planBumpRelease,
  prependChangelogEntry,
  resolveTargetVersion,
  updateIosProjectShortVersion,
  validateReleaseDate,
} from "../../bump-version-lib.mjs"
import { workspacePackageRoots } from "../../workspace-packages.mjs"
import { isolatedRepositoryGitEnvironment } from "../runners/repository-git.mjs"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const FIXED_UTC_NOW = new Date("2026-12-28T12:00:00Z")
const EXISTING_CHANGELOG = [
  {
    version: "v0.1.127",
    date: "2026-12-27",
    summary: "Existing release",
    highlights: ["Shipped existing feature."],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.127",
  },
]

function createBumpFixture(currentVersion = "0.1.127", changelog = EXISTING_CHANGELOG) {
  const root = mkdtempSync(resolve(tmpdir(), "alook-bump-cli-"))
  const write = (file: string, contents: string) => {
    const target = resolve(root, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, contents)
  }
  const read = (file: string) => readFileSync(resolve(root, file), "utf8")
  const roots = workspacePackageRoots(REPO_ROOT)
  const env = isolatedRepositoryGitEnvironment()

  write("pnpm-workspace.yaml", readFileSync(resolve(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"))
  for (const name of ["bump-version.mjs", "bump-version-lib.mjs", "workspace-packages.mjs"]) {
    write(`scripts/${name}`, readFileSync(resolve(REPO_ROOT, "scripts", name), "utf8"))
  }
  for (const directory of roots) {
    const pkgJson = JSON.stringify({ name: directory, version: currentVersion }, null, 2) + "\n"
    write(`${directory}/package.json`, pkgJson)
  }
  write("src/desktop/src-tauri/tauri.conf.json", JSON.stringify({ version: currentVersion }, null, 2) + "\n")
  write(
    "src/desktop/src-tauri/gen/apple/project.yml",
    [
      "targets:",
      "  alook-desktop_iOS:",
      "    info:",
      "      properties:",
      `        CFBundleShortVersionString: ${currentVersion}`,
      "  AlookShareExtension:",
      "    info:",
      "      properties:",
      `        CFBundleShortVersionString: ${currentVersion}`,
      "  AlookNotificationServiceExtension:",
      "    info:",
      "      properties:",
      `        CFBundleShortVersionString: ${currentVersion}`,
      "  AlookLiveActivityExtension:",
      "    info:",
      "      properties:",
      `        CFBundleShortVersionString: ${currentVersion}`,
      "",
    ].join("\n"),
  )
  write("src/desktop/src-tauri/Cargo.toml", `[package]\nname = "alook-desktop"\nversion = "${currentVersion}"\n`)
  write("src/desktop/src-tauri/Cargo.lock", `[[package]]\nname = "alook-desktop"\nversion = "${currentVersion}"\n`)
  write("src/web/wrangler.toml", `[vars]\nMIN_CLI_VERSION = "${currentVersion}"\n`)
  write("src/api/wrangler.toml", `[vars]\nMIN_CLI_VERSION = "${currentVersion}"\n`)
  write(CHANGELOG_RELATIVE_PATH, formatChangelogJson(changelog))

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, stdio: "pipe", encoding: "utf8" })
  git("init", "--quiet")
  git("config", "user.name", "Bump Fixture")
  git("config", "user.email", "fixture@example.test")
  git("config", "commit.gpgsign", "false")
  git("add", ".")
  git("commit", "--quiet", "-m", "initial fixture")

  const runBump = (args: string[], input?: string) =>
    spawnSync(process.execPath, [resolve(root, "scripts/bump-version.mjs"), ...args], {
      cwd: root,
      env,
      input,
      encoding: "utf8",
      timeout: 15_000,
    })

  return {
    root,
    write,
    read,
    git,
    runBump,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe("bump-version-lib YY.M.DDR (UTC) versioning", () => {
  it("formats today strictly in UTC across day boundaries", () => {
    expect(formatTodayDate(new Date("2026-12-28T23:59:59Z"))).toBe("2026-12-28")
    expect(formatTodayDate(new Date("2026-12-29T00:00:01Z"))).toBe("2026-12-29")
    expect(formatTodayDate(new Date("2026-01-05T03:00:00Z"))).toBe("2026-01-05")
  })

  it("handles 0.1.127 -> 26.12.2801 jump, same-day sequence, single-digit month/day, and year rollover", () => {
    const jumpPlan = planBumpRelease({
      argv: ["--notes", "# Jump to CalVer\n- Switched to YY.M.DDR in UTC."],
      currentVersion: "0.1.127",
      existingChangelogEntries: EXISTING_CHANGELOG,
      now: FIXED_UTC_NOW,
    })
    expect(jumpPlan.version).toBe("26.12.2801")
    expect(jumpPlan.changelogEntry.version).toBe("v26.12.2801")
    expect(jumpPlan.changelogEntry.date).toBe("2026-12-28")

    const sameDaySecond = planBumpRelease({
      argv: ["auto", "--notes", "# Hotfix\n- Fixed same-day bug."],
      currentVersion: "26.12.2801",
      existingChangelogEntries: jumpPlan.updatedChangelogEntries,
      now: FIXED_UTC_NOW,
    })
    expect(sameDaySecond.version).toBe("26.12.2802")

    const singleDigitDate = planBumpRelease({
      argv: ["--notes", "# Early January\nDate: 2026-01-05\n\n- Zero leading zeros."],
      currentVersion: "0.1.127",
      existingChangelogEntries: EXISTING_CHANGELOG,
      now: new Date("2026-01-05T00:00:00Z"),
    })
    expect(singleDigitDate.version).toBe("26.1.501")

    const singleDigitSecond = computeNextCalverVersion({
      releaseDate: "2026-01-05",
      currentVersion: "26.1.501",
    })
    expect(singleDigitSecond).toBe("26.1.502")

    const yearRollover = planBumpRelease({
      argv: ["--notes", "# New year release\nDate: 2027-01-01\n\n- Rolled over cleanly."],
      currentVersion: "26.12.3101",
      existingChangelogEntries: [
        {
          version: "v26.12.3101",
          date: "2026-12-31",
          summary: "Year end",
          highlights: ["Final 2026 release."],
          releaseUrl: "https://github.com/alookai/alook/releases/tag/v26.12.3101",
        },
      ],
      now: new Date("2027-01-01T00:05:00Z"),
    })
    expect(yearRollover.version).toBe("27.1.101")
  })

  it("computes max daily R across currentVersion, changelog, and git tags while ignoring prereleases", () => {
    expect(
      computeNextCalverVersion({
        releaseDate: "2026-12-28",
        currentVersion: "0.1.127",
        existingChangelogEntries: [{ version: "v26.12.2802" }],
        existingReleaseTags: ["v26.12.2801"],
      }),
    ).toBe("26.12.2803")

    expect(
      computeNextCalverVersion({
        releaseDate: "2026-12-28",
        currentVersion: "26.12.2801",
        existingChangelogEntries: [{ version: "v26.12.2801" }],
        existingReleaseTags: [
          "v26.12.2801",
          "daemon-v26.12.2804",
          "vnext",
          "v26.12.2805-rc.1",
          "daemon-v26.12.2806-beta.1",
        ],
      }),
    ).toBe("26.12.2805")

    expect(
      computeNextCalverVersion({
        releaseDate: "2026-12-28",
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        existingReleaseTags: [
          "v26.12.2801-rc.1",
          "v26.12.2801-beta.2",
          "v26.12.2899-internal.100",
          "v26.12.2701",
          "v26.11.2801",
          "v-non-semver",
        ],
      }),
    ).toBe("26.12.2801")
  })

  it("fails closed on seq > 99 overflow, out-of-range years, MSI bounds, and leading-zero SemVer", () => {
    expect(() =>
      computeNextCalverVersion({
        releaseDate: "2026-12-28",
        currentVersion: "26.12.2899",
      }),
    ).toThrow(/exceeds 99/i)

    expect(() =>
      computeNextCalverVersion({
        releaseDate: "1999-12-31",
        currentVersion: "0.1.127",
      }),
    ).toThrow(/outside supported range 0\.\.255/i)

    expect(() =>
      computeNextCalverVersion({
        releaseDate: "2256-01-01",
        currentVersion: "0.1.127",
      }),
    ).toThrow(/outside supported range 0\.\.255/i)

    for (const badVersion of [
      "26.0105.1",
      "26.01.501",
      "026.1.501",
      "26.1.0501",
      "26.12.2801-",
      "26.12.2801-01",
      "26.12.2801-rc.01",
      "9007199254740992.0.0",
    ]) {
      expect(
        () =>
          planBumpRelease({
            argv: [badVersion, "--notes", "# Bad\n- Should fail"],
            currentVersion: "0.1.127",
            existingChangelogEntries: EXISTING_CHANGELOG,
            now: FIXED_UTC_NOW,
          }),
        badVersion,
      ).toThrow(/Invalid version/)
    }

    expect(() =>
      planBumpRelease({
        argv: ["26.12.2801-rc.1", "--notes", "# Prerelease\n- Should fail"],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/Prerelease version "26\.12\.2801-rc\.1" is not supported/)

    expect(() =>
      planBumpRelease({
        argv: ["26.1225.1", "--notes", "# MSI minor overflow\n- Should fail"],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/minor 1225 must be in 0\.\.255/)

    expect(() =>
      planBumpRelease({
        argv: ["256.1.101", "--notes", "# MSI major overflow\n- Should fail"],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/major 256 must be in 0\.\.255/)

    expect(() =>
      planBumpRelease({
        argv: ["26.1.65536", "--notes", "# MSI patch overflow\n- Should fail"],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/patch 65536 must be in 0\.\.65535/)
  })

  it("enforces maxExisting monotonicity, rejects colliding tags, and rejects legacy bump types", () => {
    expect(() =>
      planBumpRelease({
        argv: ["--date", "2026-12-27", "--notes", "# Stale date\n- Should reject"],
        currentVersion: "26.12.2801",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/must be greater than existing release 26\.12\.2801/)

    expect(() =>
      planBumpRelease({
        argv: ["26.12.2801", "--notes", "# Equal version\n- Should reject"],
        currentVersion: "26.12.2801",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/must be greater than existing release 26\.12\.2801/)

    expect(() =>
      planBumpRelease({
        argv: ["26.12.2802", "--notes", "# Below higher tag\n- Should reject"],
        currentVersion: "26.12.2801",
        existingChangelogEntries: EXISTING_CHANGELOG,
        existingReleaseTags: ["v26.12.2805"],
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/must be greater than existing release 26\.12\.2805/)

    expect(() =>
      planBumpRelease({
        argv: ["auto", "--date", "2026-12-28", "--notes", "# Auto below future tag\n- Should reject"],
        currentVersion: "26.12.2801",
        existingChangelogEntries: EXISTING_CHANGELOG,
        existingReleaseTags: ["v26.12.2901"],
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/must be greater than existing release 26\.12\.2901/)

    expect(() =>
      planBumpRelease({
        argv: ["26.12.2802", "--notes", "# Below higher changelog\n- Should reject"],
        currentVersion: "26.12.2801",
        existingChangelogEntries: [
          {
            version: "v26.12.2805",
            date: "2026-12-28",
            summary: "Higher entry",
            highlights: ["Already released."],
            releaseUrl: "https://github.com/alookai/alook/releases/tag/v26.12.2805",
          },
        ],
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/must be greater than existing release 26\.12\.2805/)

    expect(() =>
      planBumpRelease({
        argv: ["26.12.2802", "--notes", "# Tag collision\n- Should reject"],
        currentVersion: "26.12.2801",
        existingChangelogEntries: EXISTING_CHANGELOG,
        existingReleaseTags: ["v26.12.2802"],
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/Release tag v26\.12\.2802 already exists/)

    expect(() =>
      planBumpRelease({
        argv: ["26.12.2802", "--notes", "# Daemon tag collision\n- Should reject"],
        currentVersion: "26.12.2801",
        existingChangelogEntries: EXISTING_CHANGELOG,
        existingReleaseTags: ["daemon-v26.12.2802"],
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/Release tag daemon-v26\.12\.2802 already exists/)

    for (const legacy of ["patch", "minor", "major"]) {
      expect(() => parseBumpArgs([legacy, "--notes", "# Old\n- Nope"]), legacy).toThrow(
        /Legacy bump type ".*" is no longer supported; releases use YY\.M\.DDR \(UTC\)/,
      )
      expect(
        () =>
          resolveTargetVersion(legacy, {
            currentVersion: "0.1.127",
            releaseDate: "2026-12-28",
          }),
        legacy,
      ).toThrow(/Legacy bump type/)
    }

    expect(() =>
      resolveTargetVersion("auto", {
        currentVersion: "not-a-version",
        releaseDate: "2026-12-28",
      }),
    ).toThrow(/Invalid current version/)
  })

  it("compares SemVer core tuples and prerelease precedence accurately", () => {
    expect(compareVersions("26.12.2801", "0.1.127")).toBe(1)
    expect(compareVersions("26.12.2802", "26.12.2801")).toBe(1)
    expect(compareVersions("27.1.101", "26.12.3101")).toBe(1)
    expect(compareVersions("26.12.2801", "26.12.2801")).toBe(0)
    expect(compareVersions("26.12.2801", "26.12.2801-rc.1")).toBe(1)
    expect(compareVersions("26.12.2801-rc.1", "26.12.2801")).toBe(-1)
    expect(compareVersions("26.12.2801-rc.10", "26.12.2801-rc.2")).toBe(1)
    expect(compareVersions("26.12.2801-rc.2", "26.12.2801-rc.10")).toBe(-1)
    expect(compareVersions("26.12.2801-rc.2", "26.12.2801-rc.1")).toBe(1)
    expect(compareVersions("26.12.2801-rc.1", "26.12.2801-rc.2")).toBe(-1)
    expect(compareVersions("26.12.2801-1", "26.12.2801-alpha")).toBe(-1)
    expect(compareVersions("26.12.2801-alpha", "26.12.2801-1")).toBe(1)
    expect(compareVersions("26.12.2801-alpha", "26.12.2801-alpha.1")).toBe(-1)
    expect(compareVersions("26.12.2801-alpha.1", "26.12.2801-alpha")).toBe(1)
    expect(compareVersions("26.12.2801-alpha", "26.12.2801-beta")).toBe(-1)
    expect(compareVersions("26.12.2801-beta", "26.12.2801-alpha")).toBe(1)
    expect(compareVersions("26.12.2801-rc.1", "26.12.2801-rc.1")).toBe(0)
    expect(compareVersions("daemon-v26.12.2802", "v26.12.2801")).toBe(1)
    expect(() => compareVersions("bad", "26.12.2801")).toThrow(/Cannot compare invalid SemVer/)
    expect(() => compareVersions("26.12.2801-01", "26.12.2801")).toThrow(/Cannot compare invalid SemVer/)
    expect(() => compareVersions("26.12.2801-rc.01", "26.12.2801")).toThrow(/Cannot compare invalid SemVer/)
  })
})

describe("bump-version-lib strict Markdown parser", () => {
  it("parses valid Markdown via --notes-file, --notes-file -, and --notes in both space and equals forms", () => {
    const filePlan = planBumpRelease({
      argv: ["--notes-file", "release-notes.md"],
      currentVersion: "0.1.127",
      existingChangelogEntries: EXISTING_CHANGELOG,
      readFile: () =>
        [
          "",
          "# Strict Markdown release notes",
          "Date: 2026-12-28",
          "",
          "- Enforced canonical Markdown bullet-point release notes.",
          "- Extracted changelog data to JSON.",
          "",
        ].join("\n"),
      now: FIXED_UTC_NOW,
    })

    expect(filePlan.version).toBe("26.12.2801")
    expect(filePlan.changelogEntry).toEqual({
      version: "v26.12.2801",
      date: "2026-12-28",
      summary: "Strict Markdown release notes",
      highlights: [
        "Enforced canonical Markdown bullet-point release notes.",
        "Extracted changelog data to JSON.",
      ],
      releaseUrl: "https://github.com/alookai/alook/releases/tag/v26.12.2801",
    })
    expect(filePlan.updatedChangelogEntries).toHaveLength(2)
    expect(filePlan.updatedChangelogEntries[1]).toEqual(EXISTING_CHANGELOG[0])

    const stdinPlan = planBumpRelease({
      argv: ["--notes-file=-"],
      currentVersion: "0.1.127",
      existingChangelogEntries: EXISTING_CHANGELOG,
      readStdin: () => "# Stdin release\n\n- Read directly from stdin.\n",
      now: FIXED_UTC_NOW,
    })
    expect(stdinPlan.version).toBe("26.12.2801")
    expect(stdinPlan.changelogEntry).toEqual({
      version: "v26.12.2801",
      date: "2026-12-28",
      summary: "Stdin release",
      highlights: ["Read directly from stdin."],
      releaseUrl: "https://github.com/alookai/alook/releases/tag/v26.12.2801",
    })

    const inlineSpacePlan = planBumpRelease({
      argv: [
        "--notes",
        "# Inline space\n- First bullet\n- Second bullet",
        "--date",
        "2026-12-29",
      ],
      currentVersion: "26.12.2801",
      existingChangelogEntries: EXISTING_CHANGELOG,
      now: FIXED_UTC_NOW,
    })
    expect(inlineSpacePlan.version).toBe("26.12.2901")
    expect(inlineSpacePlan.changelogEntry).toEqual({
      version: "v26.12.2901",
      date: "2026-12-29",
      summary: "Inline space",
      highlights: ["First bullet", "Second bullet"],
      releaseUrl: "https://github.com/alookai/alook/releases/tag/v26.12.2901",
    })

    const inlineEqualsPlan = planBumpRelease({
      argv: [
        "v26.12.3001",
        "--notes=# Inline equals\nDate: 2026-12-30\n\n- Single bullet",
        "--date=2026-12-30",
      ],
      currentVersion: "26.12.2901",
      existingChangelogEntries: EXISTING_CHANGELOG,
      now: FIXED_UTC_NOW,
    })
    expect(inlineEqualsPlan.version).toBe("26.12.3001")
    expect(inlineEqualsPlan.changelogEntry).toEqual({
      version: "v26.12.3001",
      date: "2026-12-30",
      summary: "Inline equals",
      highlights: ["Single bullet"],
      releaseUrl: "https://github.com/alookai/alook/releases/tag/v26.12.3001",
    })
  })

  it("rejects missing notes, combined --notes-file + --notes, and unsupported legacy flags", () => {
    expect(() =>
      planBumpRelease({
        argv: [],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/Release notes are required/i)

    expect(() =>
      planBumpRelease({
        argv: ["--notes-file", "notes.md", "--notes", "# Title\n- Bullet"],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        readFile: () => "# Title\n- Bullet",
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/Cannot combine --notes-file and --notes/i)

    expect(() => parseBumpArgs(["--title", "Old flag", "--note", "Bullet"])).toThrow(
      /Unsupported flag: --title/,
    )
    expect(() => parseBumpArgs(["--note", "Bullet"])).toThrow(/Unsupported flag: --note/)
    expect(() => parseBumpArgs(["26.12.2801", "extra"])).toThrow(/Unexpected argument: extra/)
  })

  it.each([
    ["empty content", "   \n\n  ", /cannot be empty/i],
    ["JSON object", '{"title":"JSON","highlights":["Nope"]}', /Markdown H1 heading/i],
    ["missing H1 (bullet first)", "- First bullet without heading", /Markdown H1 heading/i],
    ["H2 instead of H1", "## Subtitle\n- Bullet", /Markdown H1 heading/i],
    ["blank H1 heading", "#    \n- Bullet", /Markdown H1 heading/i],
    ["plain text heading", "Plain title\n- Bullet", /Markdown H1 heading/i],
    [
      "zero bullets",
      "# Title only\nDate: 2026-12-28\n",
      /At least one strict Markdown "- <highlight>" bullet point/i,
    ],
    [
      "plain paragraph line",
      "# Title\n\nThis is a plain paragraph.\n- Valid bullet",
      /strict Markdown "- " bullet point/i,
    ],
    ["asterisk bullet", "# Title\n* Star bullet", /strict Markdown "- " bullet point/i],
    ["numbered list", "# Title\n1. Numbered item", /strict Markdown "- " bullet point/i],
    ["subheading", "# Title\n## Highlights\n- Valid bullet", /strict Markdown "- " bullet point/i],
    [
      "nested indented bullet",
      "# Title\n- Parent\n  - Nested child",
      /strict Markdown "- " bullet point/i,
    ],
    ["empty dash bullet", "# Title\n- Valid\n-   ", /strict Markdown "- " bullet point/i],
    ["bare dash line", "# Title\n-", /strict Markdown "- " bullet point/i],
    [
      "Date line after bullets",
      "# Title\n- Bullet\nDate: 2026-12-28",
      /strict Markdown "- " bullet point/i,
    ],
  ])("strictly rejects malformed release notes (%s)", (_label, input, pattern) => {
    expect(() => parseMarkdownReleaseNotes(input)).toThrow(pattern)
  })

  it("validates --date and Date: metadata strictly and rejects conflicting dates", () => {
    expect(validateReleaseDate("2026-12-28")).toBe("2026-12-28")
    expect(validateReleaseDate("2024-02-29")).toBe("2024-02-29")
    for (const invalid of ["2026-02-30", "2026-13-01", "2026-12-1", "12/16/2026", "tomorrow"]) {
      expect(() => validateReleaseDate(invalid), invalid).toThrow(/Invalid (release|calendar) date/)
    }

    expect(() =>
      planBumpRelease({
        argv: ["--notes", "# Title\n- Bullet", "--date", "2026-02-30"],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/Invalid calendar date/)

    expect(() =>
      planBumpRelease({
        argv: ["--notes", "# Title\nDate: 2026-02-30\n- Bullet"],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/Invalid calendar date/)

    expect(() =>
      planBumpRelease({
        argv: ["--notes", "# Title\nDate: 2026-12-28\n- Bullet", "--date", "2026-12-29"],
        currentVersion: "0.1.127",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_UTC_NOW,
      }),
    ).toThrow(/Conflicting release dates/i)
  })

  it("rejects duplicate version already present in changelog.json", () => {
    expect(() =>
      prependChangelogEntry(EXISTING_CHANGELOG, {
        version: "v0.1.127",
        date: "2026-12-28",
        summary: "Duplicate",
        highlights: ["Should reject"],
        releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.127",
      }),
    ).toThrow(/already contains v0\.1\.127/)
  })

  it("preserves --min-cli, --desktop, --mobile, and --dry-run flags and usage template", () => {
    const parsed = parseBumpArgs([
      "--min-cli",
      "--desktop",
      "--mobile",
      "--dry-run",
      "--notes=# Full release\n- One",
    ])
    expect(parsed).toEqual({
      versionArg: "auto",
      updateMinCli: true,
      includeDesktop: true,
      includeMobile: true,
      dryRun: true,
      notesFile: undefined,
      notes: "# Full release\n- One",
      date: undefined,
    })

    const summary = formatDryRunSummary({
      version: "26.12.2801",
      changelogEntry: {
        version: "v26.12.2801",
        date: "2026-12-28",
        summary: "Full release",
        highlights: ["One"],
        releaseUrl: "https://github.com/alookai/alook/releases/tag/v26.12.2801",
      },
      targetFiles: ["src/web/package.json", CHANGELOG_RELATIVE_PATH],
      updateMinCli: true,
      includeDesktop: true,
      includeMobile: true,
    })
    expect(summary).toContain("[dry-run] Target release: v26.12.2801")
    expect(summary).toContain("--min-cli, --desktop, --mobile")
    expect(summary).toContain("No files were modified and no git write commands were run.")

    const usage = formatBumpUsage()
    expect(usage).toContain("YY.M.DDR in UTC")
    expect(usage).toContain("Required Markdown format:")
    expect(usage).toContain("--notes-file -")
    expect(usage).toContain("--notes ")
    expect(usage).toContain("--dry-run")
  })

  it("updates all iOS target CFBundleShortVersionString entries and fails when missing", () => {
    const sample = [
      "targets:",
      "  alook-desktop_iOS:",
      "    CFBundleShortVersionString: 0.1.127",
      "  AlookShareExtension:",
      "    CFBundleShortVersionString: 0.1.127",
      "  AlookNotificationServiceExtension:",
      "    CFBundleShortVersionString: 0.1.127",
      "  AlookLiveActivityExtension:",
      "    CFBundleShortVersionString: 0.1.127",
      "",
    ].join("\n")
    const updated = updateIosProjectShortVersion(sample, "26.12.2801")
    expect(updated.previousVersion).toBe("0.1.127")
    expect(updated.count).toBe(4)
    expect(updated.content.match(/CFBundleShortVersionString: 26\.12\.2801/g)).toHaveLength(4)
    expect(() => updateIosProjectShortVersion("targets:\n  empty: {}\n", "26.12.2801")).toThrow(
      /CFBundleShortVersionString is missing/,
    )
  })
})

describe("bump-version.mjs CLI behavior", () => {
  it("fails with usage and zero file writes on missing, malformed, legacy, or downgrade inputs", () => {
    const fixture = createBumpFixture()
    try {
      const missingNotes = fixture.runBump([])
      expect(missingNotes.status).toBe(1)
      expect(missingNotes.stderr).toContain("Release notes are required")
      expect(missingNotes.stderr).toContain("Required Markdown format:")
      expect(missingNotes.stderr).toContain("--notes-file -")
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const legacyRejected = fixture.runBump(["patch", "--notes", "# Legacy\n- Should fail"])
      expect(legacyRejected.status).toBe(1)
      expect(legacyRejected.stderr).toContain('Legacy bump type "patch"')
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const leadingZeroRejected = fixture.runBump(["26.0105.1", "--notes", "# Zero\n- Should fail"])
      expect(leadingZeroRejected.status).toBe(1)
      expect(leadingZeroRejected.stderr).toContain("Invalid version: 26.0105.1")
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const jsonRejected = fixture.runBump(
        ["--notes-file", "-"],
        JSON.stringify({ title: "JSON", highlights: ["Should be rejected"] }),
      )
      expect(jsonRejected.status).toBe(1)
      expect(jsonRejected.stderr).toContain("Markdown H1 heading")
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const starBulletRejected = fixture.runBump(["--notes", "# Title\n* Star bullet"])
      expect(starBulletRejected.status).toBe(1)
      expect(starBulletRejected.stderr).toContain('strict Markdown "- " bullet point')
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const paragraphRejected = fixture.runBump(["--notes", "# Title\nPlain prose\n- Bullet"])
      expect(paragraphRejected.status).toBe(1)
      expect(paragraphRejected.stderr).toContain('strict Markdown "- " bullet point')
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const downgrade = fixture.runBump(["0.1.127", "--notes", "# Equal\n- Same version"])
      expect(downgrade.status).toBe(1)
      expect(downgrade.stderr).toContain("must be greater than existing release 0.1.127")
      expect(fixture.git("status", "--porcelain").trim()).toBe("")
      expect(JSON.parse(fixture.read("src/shared/package.json")).version).toBe("0.1.127")
    } finally {
      fixture.cleanup()
    }
  })

  it("previews without writing files or running git on --dry-run", () => {
    const fixture = createBumpFixture()
    try {
      fixture.write("release-notes.md", "# Dry run release\nDate: 2026-12-28\n\n- Preview only.\n")
      const result = fixture.runBump([
        "--dry-run",
        "--desktop",
        "--mobile",
        "--min-cli",
        "--notes-file",
        "release-notes.md",
      ])
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain("[dry-run] Target release: v26.12.2801")
      expect(result.stdout).toContain("src/web/src/lib/changelog.json")
      expect(result.stdout).toContain("src/desktop/.deploy-version")
      expect(result.stdout).toContain("src/desktop/.deploy-version-mobile")
      expect(result.stdout).toContain("src/api/wrangler.toml")
      expect(result.stdout).not.toContain("src/web/wrangler.toml")
      expect(result.stdout).toContain('"summary": "Dry run release"')
      expect(fixture.git("status", "--porcelain").trim()).toBe("?? release-notes.md")
      expect(fixture.git("log", "-1", "--format=%s").trim()).toBe("initial fixture")
    } finally {
      fixture.cleanup()
    }
  })

  it("reads stdin via --notes-file -, respects local git tags, and commits YY.M.DDR releases", () => {
    const fixture = createBumpFixture()
    try {
      const md = [
        "# Stdin shipped release",
        "Date: 2026-12-28",
        "",
        "- Switched release versioning to YY.M.DDR in UTC.",
        "- Preserved release trigger flags.",
      ].join("\n")

      const first = fixture.runBump(["--notes-file", "-", "--desktop", "--mobile", "--min-cli"], md)
      expect(first.status, first.stderr).toBe(0)
      expect(fixture.git("log", "-1", "--format=%s").trim()).toBe("release: v26.12.2801")

      const committedFiles = fixture.git("show", "--name-only", "--format=", "HEAD").trim().split("\n")
      expect(committedFiles).toContain(CHANGELOG_RELATIVE_PATH)
      expect(
        fixture
          .read("src/desktop/src-tauri/gen/apple/project.yml")
          .match(/CFBundleShortVersionString: 26\.12\.2801/g),
      ).toHaveLength(4)
      expect(committedFiles).toContain(CHANGELOG_SUMMARY_RELATIVE_PATH)
      expect(committedFiles).toContain("src/desktop/.deploy-version")
      expect(committedFiles).toContain("src/desktop/.deploy-version-mobile")
      expect(committedFiles).not.toContain("src/web/wrangler.toml")
      expect(committedFiles).toContain("src/api/wrangler.toml")

      const entries = JSON.parse(fixture.read(CHANGELOG_RELATIVE_PATH))
      expect(entries).toHaveLength(2)
      expect(entries[0]).toEqual({
        version: "v26.12.2801",
        date: "2026-12-28",
        summary: "Stdin shipped release",
        highlights: [
          "Switched release versioning to YY.M.DDR in UTC.",
          "Preserved release trigger flags.",
        ],
        releaseUrl: "https://github.com/alookai/alook/releases/tag/v26.12.2801",
      })
      expect(fixture.read(CHANGELOG_RELATIVE_PATH).endsWith("\n")).toBe(true)
      const summaryEntries = JSON.parse(fixture.read(CHANGELOG_SUMMARY_RELATIVE_PATH))
      expect(summaryEntries).toEqual(buildChangelogSummaryEntries(entries))

      fixture.git("tag", "v26.12.2802")
      fixture.git("tag", "daemon-v26.12.2803")
      fixture.git("tag", "v26.12.2804-rc.1")
      const second = fixture.runBump([
        "--date",
        "2026-12-28",
        "--notes",
        "# Same-day hotfix\n- Skipped v26.12.2802 and daemon-v26.12.2803, ignored prerelease tag.",
      ])
      expect(second.status, second.stderr).toBe(0)
      expect(fixture.git("log", "-1", "--format=%s").trim()).toBe("release: v26.12.2804")
    } finally {
      fixture.cleanup()
    }
  })
})

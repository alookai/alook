import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  CHANGELOG_RELATIVE_PATH,
  CHANGELOG_SUMMARY_RELATIVE_PATH,
  buildChangelogSummaryEntries,
  formatBumpUsage,
  formatChangelogJson,
  formatDryRunSummary,
  parseBumpArgs,
  parseMarkdownReleaseNotes,
  planBumpRelease,
  validateReleaseDate,
} from "../../bump-version-lib.mjs"
import { workspacePackageRoots } from "../../workspace-packages.mjs"
import { isolatedRepositoryGitEnvironment } from "../runners/repository-git.mjs"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const FIXED_NOW = new Date(2026, 11, 16, 12, 0, 0)
const EXISTING_CHANGELOG = [
  {
    version: "v0.1.96",
    date: "2026-12-15",
    summary: "Existing release",
    highlights: ["Shipped existing feature."],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.96",
  },
]

function createBumpFixture(currentVersion = "0.1.96", changelog = EXISTING_CHANGELOG) {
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
    write(`${directory}/package.json`, JSON.stringify({ name: directory, version: currentVersion }, null, 2) + "\n")
  }
  write("src/desktop/src-tauri/tauri.conf.json", JSON.stringify({ version: currentVersion }, null, 2) + "\n")
  write("src/desktop/src-tauri/gen/apple/project.yml", `settings:\n  CFBundleShortVersionString: ${currentVersion}\n`)
  write("src/desktop/src-tauri/Cargo.toml", `[package]\nname = "alook-desktop"\nversion = "${currentVersion}"\n`)
  write("src/desktop/src-tauri/Cargo.lock", `[[package]]\nname = "alook-desktop"\nversion = "${currentVersion}"\n`)
  write("src/web/wrangler.toml", `[vars]\nMIN_CLI_VERSION = "${currentVersion}"\n`)
  write("src/api/wrangler.toml", `[vars]\nMIN_CLI_VERSION = "${currentVersion}"\n`)
  write(CHANGELOG_RELATIVE_PATH, formatChangelogJson(changelog))

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe", encoding: "utf8" })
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

describe("bump-version-lib strict Markdown parser", () => {
  it("parses valid Markdown via --notes-file, --notes-file -, and --notes in both space and equals forms", () => {
    const filePlan = planBumpRelease({
      argv: ["patch", "--notes-file", "release-notes.md"],
      currentVersion: "0.1.96",
      existingChangelogEntries: EXISTING_CHANGELOG,
      readFile: () =>
        [
          "",
          "# Strict Markdown release notes",
          "Date: 2026-12-18",
          "",
          "- Enforced canonical Markdown bullet-point release notes.",
          "- Extracted changelog data to JSON.",
          "",
        ].join("\n"),
      now: FIXED_NOW,
    })

    expect(filePlan.version).toBe("0.1.97")
    expect(filePlan.changelogEntry).toEqual({
      version: "v0.1.97",
      date: "2026-12-18",
      summary: "Strict Markdown release notes",
      highlights: [
        "Enforced canonical Markdown bullet-point release notes.",
        "Extracted changelog data to JSON.",
      ],
      releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.97",
    })
    expect(filePlan.updatedChangelogEntries).toHaveLength(2)
    expect(filePlan.updatedChangelogEntries[1]).toEqual(EXISTING_CHANGELOG[0])

    const stdinPlan = planBumpRelease({
      argv: ["minor", "--notes-file=-"],
      currentVersion: "0.1.96",
      existingChangelogEntries: EXISTING_CHANGELOG,
      readStdin: () => "# Stdin release\n\n- Read directly from stdin.\n",
      now: FIXED_NOW,
    })
    expect(stdinPlan.version).toBe("0.2.0")
    expect(stdinPlan.changelogEntry).toEqual({
      version: "v0.2.0",
      date: "2026-12-16",
      summary: "Stdin release",
      highlights: ["Read directly from stdin."],
      releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.2.0",
    })

    const inlineSpacePlan = planBumpRelease({
      argv: ["patch", "--notes", "# Inline space\n- First bullet\n- Second bullet", "--date", "2026-12-19"],
      currentVersion: "0.1.96",
      existingChangelogEntries: EXISTING_CHANGELOG,
      now: FIXED_NOW,
    })
    expect(inlineSpacePlan.changelogEntry).toEqual({
      version: "v0.1.97",
      date: "2026-12-19",
      summary: "Inline space",
      highlights: ["First bullet", "Second bullet"],
      releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.97",
    })

    const inlineEqualsPlan = planBumpRelease({
      argv: ["patch", "--notes=# Inline equals\nDate: 2026-12-20\n\n- Single bullet", "--date=2026-12-20"],
      currentVersion: "0.1.96",
      existingChangelogEntries: EXISTING_CHANGELOG,
      now: FIXED_NOW,
    })
    expect(inlineEqualsPlan.changelogEntry).toEqual({
      version: "v0.1.97",
      date: "2026-12-20",
      summary: "Inline equals",
      highlights: ["Single bullet"],
      releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.97",
    })
  })

  it("rejects missing notes, combined --notes-file + --notes, and unsupported legacy flags", () => {
    expect(() =>
      planBumpRelease({
        argv: ["patch"],
        currentVersion: "0.1.96",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_NOW,
      }),
    ).toThrow(/Release notes are required/i)

    expect(() =>
      planBumpRelease({
        argv: ["patch", "--notes-file", "notes.md", "--notes", "# Title\n- Bullet"],
        currentVersion: "0.1.96",
        existingChangelogEntries: EXISTING_CHANGELOG,
        readFile: () => "# Title\n- Bullet",
        now: FIXED_NOW,
      }),
    ).toThrow(/Cannot combine --notes-file and --notes/i)

    expect(() => parseBumpArgs(["patch", "--title", "Old flag", "--note", "Bullet"])).toThrow(
      /Unsupported flag: --title/,
    )
    expect(() => parseBumpArgs(["patch", "--note", "Bullet"])).toThrow(/Unsupported flag: --note/)
  })

  it.each([
    ["empty content", "   \n\n  ", /cannot be empty/i],
    ["JSON object", '{"title":"JSON","highlights":["Nope"]}', /Markdown H1 heading/i],
    ["missing H1 (bullet first)", "- First bullet without heading", /Markdown H1 heading/i],
    ["H2 instead of H1", "## Subtitle\n- Bullet", /Markdown H1 heading/i],
    ["blank H1 heading", "#    \n- Bullet", /Markdown H1 heading/i],
    ["plain text heading", "Plain title\n- Bullet", /Markdown H1 heading/i],
    ["zero bullets", "# Title only\nDate: 2026-12-16\n", /At least one strict Markdown "- <highlight>" bullet point/i],
    ["plain paragraph line", "# Title\n\nThis is a plain paragraph.\n- Valid bullet", /strict Markdown "- " bullet point/i],
    ["asterisk bullet", "# Title\n* Star bullet", /strict Markdown "- " bullet point/i],
    ["numbered list", "# Title\n1. Numbered item", /strict Markdown "- " bullet point/i],
    ["subheading", "# Title\n## Highlights\n- Valid bullet", /strict Markdown "- " bullet point/i],
    ["nested indented bullet", "# Title\n- Parent\n  - Nested child", /strict Markdown "- " bullet point/i],
    ["empty dash bullet", "# Title\n- Valid\n-   ", /strict Markdown "- " bullet point/i],
    ["bare dash line", "# Title\n-", /strict Markdown "- " bullet point/i],
    ["Date line after bullets", "# Title\n- Bullet\nDate: 2026-12-16", /strict Markdown "- " bullet point/i],
  ])("strictly rejects malformed release notes (%s)", (_label, input, pattern) => {
    expect(() => parseMarkdownReleaseNotes(input)).toThrow(pattern)
  })

  it("validates --date and Date: metadata strictly and rejects conflicting dates", () => {
    expect(validateReleaseDate("2026-12-16")).toBe("2026-12-16")
    expect(validateReleaseDate("2024-02-29")).toBe("2024-02-29")
    for (const invalid of ["2026-02-30", "2026-13-01", "2026-12-1", "12/16/2026", "tomorrow"]) {
      expect(() => validateReleaseDate(invalid), invalid).toThrow(/Invalid (release|calendar) date/)
    }

    expect(() =>
      planBumpRelease({
        argv: ["patch", "--notes", "# Title\n- Bullet", "--date", "2026-02-30"],
        currentVersion: "0.1.96",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_NOW,
      }),
    ).toThrow(/Invalid calendar date/)

    expect(() =>
      planBumpRelease({
        argv: ["patch", "--notes", "# Title\nDate: 2026-02-30\n- Bullet"],
        currentVersion: "0.1.96",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_NOW,
      }),
    ).toThrow(/Invalid calendar date/)

    expect(() =>
      planBumpRelease({
        argv: ["patch", "--notes", "# Title\nDate: 2026-12-18\n- Bullet", "--date", "2026-12-19"],
        currentVersion: "0.1.96",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_NOW,
      }),
    ).toThrow(/Conflicting release dates/i)
  })

  it("rejects duplicate version already present in changelog.json", () => {
    expect(() =>
      planBumpRelease({
        argv: ["v0.1.96", "--notes", "# Duplicate\n- Should reject"],
        currentVersion: "0.1.95",
        existingChangelogEntries: EXISTING_CHANGELOG,
        now: FIXED_NOW,
      }),
    ).toThrow(/already contains v0\.1\.96/)
  })

  it("preserves --min-cli, --desktop, --mobile, and --dry-run flags and usage template", () => {
    const parsed = parseBumpArgs([
      "patch",
      "--min-cli",
      "--desktop",
      "--mobile",
      "--dry-run",
      "--notes=# Full release\n- One",
    ])
    expect(parsed).toEqual({
      versionArg: "patch",
      updateMinCli: true,
      includeDesktop: true,
      includeMobile: true,
      dryRun: true,
      notesFile: undefined,
      notes: "# Full release\n- One",
      date: undefined,
    })

    const summary = formatDryRunSummary({
      version: "0.1.97",
      changelogEntry: {
        version: "v0.1.97",
        date: "2026-12-16",
        summary: "Full release",
        highlights: ["One"],
        releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.97",
      },
      targetFiles: ["src/web/package.json", CHANGELOG_RELATIVE_PATH],
      updateMinCli: true,
      includeDesktop: true,
      includeMobile: true,
    })
    expect(summary).toContain("[dry-run] Target release: v0.1.97")
    expect(summary).toContain("--min-cli, --desktop, --mobile")
    expect(summary).toContain("No files were modified")

    const usage = formatBumpUsage()
    expect(usage).toContain("Required Markdown format:")
    expect(usage).toContain("--notes-file -")
    expect(usage).toContain("--notes ")
    expect(usage).toContain("--dry-run")
  })
})

describe("bump-version.mjs CLI behavior", () => {
  it("fails with usage and zero file writes on missing, malformed, JSON, or duplicate release notes", () => {
    const fixture = createBumpFixture()
    try {
      const missingNotes = fixture.runBump(["patch"])
      expect(missingNotes.status).toBe(1)
      expect(missingNotes.stderr).toContain("Release notes are required")
      expect(missingNotes.stderr).toContain("Required Markdown format:")
      expect(missingNotes.stderr).toContain("--notes-file -")
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const jsonRejected = fixture.runBump(
        ["patch", "--notes-file", "-"],
        JSON.stringify({ title: "JSON", highlights: ["Should be rejected"] }),
      )
      expect(jsonRejected.status).toBe(1)
      expect(jsonRejected.stderr).toContain("Markdown H1 heading")
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const starBulletRejected = fixture.runBump(["patch", "--notes", "# Title\n* Star bullet"])
      expect(starBulletRejected.status).toBe(1)
      expect(starBulletRejected.stderr).toContain('strict Markdown "- " bullet point')
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const paragraphRejected = fixture.runBump(["patch", "--notes", "# Title\nPlain prose\n- Bullet"])
      expect(paragraphRejected.status).toBe(1)
      expect(paragraphRejected.stderr).toContain('strict Markdown "- " bullet point')
      expect(fixture.git("status", "--porcelain").trim()).toBe("")

      const duplicate = fixture.runBump(["0.1.96", "--notes", "# Dup\n- Dup note"])
      expect(duplicate.status).toBe(1)
      expect(duplicate.stderr).toContain("already contains v0.1.96")
      expect(fixture.git("status", "--porcelain").trim()).toBe("")
      expect(JSON.parse(fixture.read("src/shared/package.json")).version).toBe("0.1.96")
    } finally {
      fixture.cleanup()
    }
  })

  it("previews without writing files or running git on --dry-run", () => {
    const fixture = createBumpFixture()
    try {
      fixture.write("release-notes.md", "# Dry run release\nDate: 2026-12-16\n\n- Preview only.\n")
      const result = fixture.runBump([
        "patch",
        "--dry-run",
        "--desktop",
        "--mobile",
        "--min-cli",
        "--notes-file",
        "release-notes.md",
      ])
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain("[dry-run] Target release: v0.1.97")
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

  it("reads stdin via --notes-file - and commits changelog.json with release flags", () => {
    const fixture = createBumpFixture()
    try {
      const md = [
        "# Stdin shipped release",
        "Date: 2026-12-16",
        "",
        "- Enforced strict Markdown bullet-point release notes.",
        "- Preserved release trigger flags.",
      ].join("\n")

      const result = fixture.runBump(["patch", "--notes-file", "-", "--desktop", "--mobile", "--min-cli"], md)
      expect(result.status, result.stderr).toBe(0)
      expect(fixture.git("log", "-1", "--format=%s").trim()).toBe("release: v0.1.97")

      const committedFiles = fixture.git("show", "--name-only", "--format=", "HEAD").trim().split("\n")
      expect(committedFiles).toContain(CHANGELOG_RELATIVE_PATH)
      expect(committedFiles).toContain(CHANGELOG_SUMMARY_RELATIVE_PATH)
      expect(committedFiles).toContain("src/desktop/.deploy-version")
      expect(committedFiles).toContain("src/desktop/.deploy-version-mobile")
      expect(committedFiles).not.toContain("src/web/wrangler.toml")
      expect(committedFiles).toContain("src/api/wrangler.toml")

      const entries = JSON.parse(fixture.read(CHANGELOG_RELATIVE_PATH))
      expect(entries).toHaveLength(2)
      expect(entries[0]).toEqual({
        version: "v0.1.97",
        date: "2026-12-16",
        summary: "Stdin shipped release",
        highlights: [
          "Enforced strict Markdown bullet-point release notes.",
          "Preserved release trigger flags.",
        ],
        releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.97",
      })
      expect(fixture.read(CHANGELOG_RELATIVE_PATH).endsWith("\n")).toBe(true)
      const summaryEntries = JSON.parse(fixture.read(CHANGELOG_SUMMARY_RELATIVE_PATH))
      expect(summaryEntries).toEqual(buildChangelogSummaryEntries(entries))
    } finally {
      fixture.cleanup()
    }
  })
})

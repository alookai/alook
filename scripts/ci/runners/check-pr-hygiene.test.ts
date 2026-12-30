import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"
import {
  analyzeDiff,
  findHorizontalCompressionIssue,
  findLocalHomePathMatches,
  formatHygieneReport,
  isAllowlistedCjkPath,
  isBodyTemplateExemptAuthor,
  isNonGeneratedProductionCodeFile,
  isSkippedDiffFile,
  validateDiff,
  validatePrBody,
  validatePrHygiene,
  validatePrTitle,
} from "./check-pr-hygiene.mjs"

const scriptPath = fileURLToPath(new URL("./check-pr-hygiene.mjs", import.meta.url))
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
const HAN_SAMPLE = "\u4f60\u597d"
const FAKE_REAL_USER = ["pat", "smith"].join("")
const unixHome = (root: string, user: string, tail = "repo/file.ts") => `${root}/${user}/${tail}`
const winHome = (drive: string, sep: string, user: string, tail = "repo") =>
  `${drive}:${sep}Users${sep}${user}${sep}${tail}`
const tempDirs: string[] = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pr-hygiene-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const VALID_BODY = [
  "# Why we need this PR?",
  "",
  "Prevent non-compliant PR metadata from merging.",
  "",
  "## What changed",
  "- Added PR hygiene validation script and workflow wiring.",
  "",
  "## Checklist",
  "- [x] Changed risks have effective tests; removed/merged tests name their remaining guard",
  "- [x] Applicable CI gates pass; selected, skipped and unrun checks are stated",
  "- [x] PR targets the correct branch",
  "",
  "## Impact Areas",
  "- [ ] Shared library (`@alook/shared`)",
  "- [x] CI/CD",
].join("\n")

describe("validatePrTitle", () => {
  it("accepts valid commit-style PR titles with scope", () => {
    for (const title of [
      "feat(web): add keyboard shortcut help",
      "fix(ci,web): enforce PR hygiene rules",
      "refactor(ws-do/sync): simplify reconnect state",
      "chore(deps): bump vitest to 5.1.2",
      "ci(pr-hygiene): gate PR titles and bodies",
    ]) {
      expect(validatePrTitle(title), title).toEqual([])
    }
  })

  it("rejects missing scope, invalid type, empty description, CJK chars, and internal refs/handles", () => {
    expect(validatePrTitle("fix: missing scope").map((v) => v.rule)).toContain("pr-title-format")
    expect(validatePrTitle("update(web): unknown type").map((v) => v.rule)).toContain("pr-title-format")
    expect(validatePrTitle("fix(web): x").map((v) => v.rule)).toContain("pr-title-format")
    expect(validatePrTitle(`fix(web): add ${HAN_SAMPLE} greeting`).map((v) => v.rule)).toContain("pr-title-english")
    expect(validatePrTitle("fix(web): resolve /Demo#1234/general/#99").map((v) => v.rule)).toContain(
      "pr-title-internal-ref",
    )
    expect(validatePrTitle("fix(web): ping @Agent#1234 on failure").map((v) => v.rule)).toContain(
      "pr-title-internal-ref",
    )
    expect(validatePrTitle("fix(web): update /.dm/peer#0001 link").map((v) => v.rule)).toContain(
      "pr-title-internal-ref",
    )
    expect(validatePrTitle("fix(web): update /.group/room link").map((v) => v.rule)).toContain(
      "pr-title-internal-ref",
    )
  })
})

describe("validatePrBody", () => {
  it("accepts a complete template-compliant PR body", () => {
    expect(validatePrBody(VALID_BODY)).toEqual([])
  })

  it("rejects missing required template headings", () => {
    const missingSections = validatePrBody("# Why we need this PR?\n\nReason.\n")
    expect(missingSections.map((v) => v.snippet)).toEqual([
      "## What changed",
      "## Checklist",
      "## Impact Areas",
    ])
  })

  it("ignores headings hidden inside fenced code blocks", () => {
    const fencedBody = [
      "# Why we need this PR?",
      "Reason.",
      "```md",
      "## What changed",
      "## Checklist",
      "## Impact Areas",
      "```",
    ].join("\n")
    expect(validatePrBody(fencedBody).filter((v) => v.rule === "pr-body-section-missing")).toHaveLength(3)
  })

  it("rejects unmodified placeholder content in What changed", () => {
    for (const placeholder of ["...", "None", "none.", "N/A.", "nil", "---"]) {
      const placeholderBody = VALID_BODY.replace(
        "- Added PR hygiene validation script and workflow wiring.",
        placeholder,
      )
      expect(validatePrBody(placeholderBody).map((v) => v.rule), placeholder).toEqual([
        "pr-body-what-changed-placeholder",
      ])
    }
  })

  it("rejects PR bodies without at least one checked Impact Area", () => {
    const uncheckedBody = VALID_BODY.replace("- [x] CI/CD", "- [ ] CI/CD")
    expect(validatePrBody(uncheckedBody).map((v) => v.rule)).toEqual(["pr-body-impact-areas-unchecked"])
  })

  it("rejects CJK characters and internal workspace refs or handles in PR body", () => {
    const cjkBody = `${VALID_BODY}\n\nNote: ${HAN_SAMPLE}`
    expect(validatePrBody(cjkBody).map((v) => v.rule)).toEqual(["pr-body-english"])

    for (const badRef of [
      "/Demo#1234/general/#99",
      "/.dm/user#1234",
      "/.group/abc123",
      "@ExampleBot#1234",
    ]) {
      const refBody = `${VALID_BODY}\n\nRef: ${badRef}`
      expect(validatePrBody(refBody).map((v) => v.rule), badRef).toEqual(["pr-body-internal-ref"])
    }
  })

  it("exempts dependabot[bot] from PR template body section checks while keeping English and internal-ref checks", () => {
    expect(isBodyTemplateExemptAuthor("dependabot[bot]")).toBe(true)
    for (const nonExempt of [
      "dependabot",
      "Dependabot[bot]",
      "dependabot[bot]-other",
      "contributor",
      "",
      undefined,
      null,
    ]) {
      expect(isBodyTemplateExemptAuthor(nonExempt), String(nonExempt)).toBe(false)
    }

    const dependabotBody = [
      "Bumps the dependencies group with 1 update: [actions/setup-node](https://github.com/actions/setup-node).",
      "",
      "Updates `actions/setup-node` from 7.1.0 to 7.2.0.",
    ].join("\n")
    expect(validatePrBody(dependabotBody, { author: "dependabot[bot]" })).toEqual([])

    const placeholderAndUncheckedBody = [
      "## What changed",
      "...",
      "",
      "## Impact Areas",
      "- [ ] CI/CD",
    ].join("\n")
    expect(validatePrBody(placeholderAndUncheckedBody, { author: "dependabot[bot]" })).toEqual([])

    expect(
      validatePrBody(`${dependabotBody}\n\n${HAN_SAMPLE}`, { author: "dependabot[bot]" }).map((v) => v.rule),
    ).toEqual(["pr-body-english"])

    expect(
      validatePrBody(`${dependabotBody}\n\nRef: /Demo#1234/general/#99`, { author: "dependabot[bot]" }).map(
        (v) => v.rule,
      ),
    ).toEqual(["pr-body-internal-ref"])
  })

  it("still enforces PR template body section checks for non-dependabot authors", () => {
    const dependabotStyleBody = "Bumps actions/setup-node from 7.1.0 to 7.2.0.\n"
    for (const author of [undefined, "", "contributor", "dependabot", "dependabot[bot]-spoof"]) {
      expect(validatePrBody(dependabotStyleBody, { author }).map((v) => v.rule), String(author)).toEqual([
        "pr-body-section-missing",
        "pr-body-section-missing",
        "pr-body-section-missing",
        "pr-body-section-missing",
      ])
    }

    const placeholderAndUncheckedBody = [
      "# Why we need this PR?",
      "Keep tooling updated.",
      "",
      "## What changed",
      "...",
      "",
      "## Checklist",
      "- [x] Done",
      "",
      "## Impact Areas",
      "- [ ] CI/CD",
    ].join("\n")
    expect(validatePrBody(placeholderAndUncheckedBody, { author: "contributor" }).map((v) => v.rule)).toEqual([
      "pr-body-what-changed-placeholder",
      "pr-body-impact-areas-unchecked",
    ])
  })
})

describe("validateDiff", () => {
  it("flags accidental CJK characters on added lines with file, line number, and snippet", () => {
    const diff = [
      "diff --git a/src/web/src/example.ts b/src/web/src/example.ts",
      "index 1111111..2222222 100644",
      "--- a/src/web/src/example.ts",
      "+++ b/src/web/src/example.ts",
      "@@ -10,0 +11,2 @@",
      "+const ok = 'hello'",
      `+const bad = '${HAN_SAMPLE}'`,
    ].join("\n")

    const violations = validateDiff(diff)
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({
      rule: "diff-english",
      file: "src/web/src/example.ts",
      line: 12,
    })
    expect(violations[0].message).toContain("src/web/src/example.ts:12")
    expect(violations[0].message).toContain("// cjk-fixture")
  })

  it("ignores removed lines and context lines containing CJK characters", () => {
    const diff = [
      "diff --git a/src/web/src/example.ts b/src/web/src/example.ts",
      "--- a/src/web/src/example.ts",
      "+++ b/src/web/src/example.ts",
      "@@ -1,3 +1,3 @@",
      ` const context = '${HAN_SAMPLE}'`,
      `-const removed = '${HAN_SAMPLE}'`,
      "+const replacement = 'English'",
    ].join("\n")

    expect(validateDiff(diff)).toEqual([])
  })

  it("honors inline and preceding-line cjk-fixture opt-ins including via disk lookup", () => {
    const diff = [
      "diff --git a/src/web/src/parser.test.ts b/src/web/src/parser.test.ts",
      "--- a/src/web/src/parser.test.ts",
      "+++ b/src/web/src/parser.test.ts",
      "@@ -1,0 +2,4 @@",
      `+const inline = '${HAN_SAMPLE}' // cjk-fixture`,
      "+/* cjk-fixture */",
      `+const block = '${HAN_SAMPLE}'`,
      "+const plain = 'english'",
      "@@ -20,0 +25,1 @@",
      `+const underExistingComment = '${HAN_SAMPLE}'`,
    ].join("\n")

    const readFileLine = (file: string, lineNumber: number) =>
      file === "src/web/src/parser.test.ts" && lineNumber === 24 ? "// cjk-fixture" : ""

    expect(validateDiff(diff, { readFileLine })).toEqual([])
  })

  it("skips lockfiles, binary diffs, deleted files, and documented CJK/i18n/PII paths", () => {
    expect(isSkippedDiffFile("pnpm-lock.yaml")).toBe(true)
    expect(isSkippedDiffFile("src/desktop/src-tauri/Cargo.lock")).toBe(true)
    expect(isSkippedDiffFile("src/web/public/logo.png")).toBe(true)
    expect(isSkippedDiffFile("src/web/src/app.ts")).toBe(false)

    expect(isAllowlistedCjkPath("src/daemon/src/pii/id-numbers.test.ts")).toBe(true)
    expect(isAllowlistedCjkPath("src/web/src/lib/cjk-boundary.test.ts")).toBe(true)
    expect(isAllowlistedCjkPath("src/web/src/i18n/messages.ts")).toBe(true)
    expect(isAllowlistedCjkPath("src/web/src/locales/zh.json")).toBe(true)
    expect(isAllowlistedCjkPath("src/web/messages/zh-CN.json")).toBe(true)
    expect(isAllowlistedCjkPath("src/web/messages/ja.json")).toBe(true)
    expect(isAllowlistedCjkPath("src/web/messages/en.json")).toBe(false)
    expect(isAllowlistedCjkPath("src/web/messages/seo-guides.json")).toBe(false)
    expect(isAllowlistedCjkPath("src/web/src/components/message.tsx")).toBe(false)

    const diff = [
      "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
      "--- a/pnpm-lock.yaml",
      "+++ b/pnpm-lock.yaml",
      "@@ -1,0 +1,1 @@",
      `+# ${HAN_SAMPLE}`,
      "diff --git a/src/web/public/icon.png b/src/web/public/icon.png",
      "Binary files /dev/null and b/src/web/public/icon.png differ",
      "diff --git a/src/daemon/src/pii/id-numbers.test.ts b/src/daemon/src/pii/id-numbers.test.ts",
      "--- a/src/daemon/src/pii/id-numbers.test.ts",
      "+++ b/src/daemon/src/pii/id-numbers.test.ts",
      "@@ -1,0 +1,1 @@",
      `+const sample = '${HAN_SAMPLE}'`,
      "diff --git a/src/web/src/removed.ts b/src/web/src/removed.ts",
      "--- a/src/web/src/removed.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      `-${HAN_SAMPLE}`,
    ].join("\n")

    expect(validateDiff(diff)).toEqual([])
  })
})

describe("CLI and report formatting", () => {
  it("formats pass and fail reports clearly", () => {
    const passReport = formatHygieneReport([])
    expect(passReport).toContain("PR hygiene check passed")
    expect(passReport).toContain("local-home-path")
    expect(passReport).toContain("removed-tests")
    expect(passReport).toContain("exemption-growth")
    const violations = validatePrHygiene({
      title: "bad title",
      body: VALID_BODY,
      diff: "",
    })
    expect(formatHygieneReport(violations)).toContain("[pr-title-format]")
  })

  it("reads GitHub event JSON, enforces diff rules, and writes GITHUB_STEP_SUMMARY", () => {
    const dir = makeTempDir()
    const eventPath = join(dir, "event.json")
    const diffPath = join(dir, "pr.diff")
    const summaryPath = join(dir, "summary.md")

    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          title: "ci(pr-hygiene): enforce PR metadata checks",
          body: VALID_BODY,
        },
      }),
      "utf8",
    )
    writeFileSync(
      diffPath,
      [
        "diff --git a/src/web/src/clean.ts b/src/web/src/clean.ts",
        "--- a/src/web/src/clean.ts",
        "+++ b/src/web/src/clean.ts",
        "@@ -0,0 +1,1 @@",
        "+export const ok = true",
      ].join("\n"),
      "utf8",
    )

    const pass = spawnSync(
      process.execPath,
      [scriptPath, "--event-path", eventPath, "--diff-file", diffPath, "--summary", summaryPath],
      { encoding: "utf8" },
    )
    expect(pass.status).toBe(0)
    expect(pass.stdout).toContain("PR hygiene check passed")
    expect(readFileSync(summaryPath, "utf8")).toContain("PR hygiene check passed")

    writeFileSync(
      diffPath,
      [
        "diff --git a/src/web/src/oops.ts b/src/web/src/oops.ts",
        "--- a/src/web/src/oops.ts",
        "+++ b/src/web/src/oops.ts",
        "@@ -0,0 +1,1 @@",
        `+// ${HAN_SAMPLE}`,
      ].join("\n"),
      "utf8",
    )
    const fail = spawnSync(
      process.execPath,
      [scriptPath, "--event-path", eventPath, "--diff-file", diffPath],
      { encoding: "utf8" },
    )
    expect(fail.status).toBe(1)
    expect(fail.stderr).toContain("src/web/src/oops.ts:1")
  })

  it("inspects a real git diff via --base and --head and honors disk-backed cjk-fixture comments", () => {
    const dir = makeTempDir()
    const cleanEnv = {
      ...isolatedRepositoryGitEnvironment(),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    }
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: cleanEnv,
      }).trim()

    git("init", "-b", "main")
    writeFileSync(join(dir, "fixture.ts"), "// cjk-fixture\nexport const a = 1\n", "utf8")
    git("add", "fixture.ts")
    git("commit", "-m", "chore(test): initial commit")
    const baseSha = git("rev-parse", "HEAD")

    writeFileSync(join(dir, "fixture.ts"), `// cjk-fixture\nexport const a = "${HAN_SAMPLE}"\n`, "utf8")
    git("add", "fixture.ts")
    git("commit", "-m", "test(web): update opted-in fixture")
    const headSha = git("rev-parse", "HEAD")

    const bodyPath = join(dir, "body.md")
    writeFileSync(bodyPath, VALID_BODY, "utf8")

    const optedIn = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--cwd",
        dir,
        "--title",
        "test(web): update opted-in CJK fixture",
        "--body-file",
        bodyPath,
        "--base",
        baseSha,
        "--head",
        headSha,
      ],
      { encoding: "utf8" },
    )
    expect(optedIn.status).toBe(0)

    writeFileSync(join(dir, "unmarked.ts"), `export const b = "${HAN_SAMPLE}"\n`, "utf8")
    git("add", "unmarked.ts")
    git("commit", "-m", "feat(web): add unmarked non-English literal")
    const badHeadSha = git("rev-parse", "HEAD")

    const flagged = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--cwd",
        dir,
        "--title",
        "feat(web): add unmarked literal",
        "--body-file",
        bodyPath,
        "--base",
        baseSha,
        "--head",
        badHeadSha,
      ],
      { encoding: "utf8" },
    )
    expect(flagged.status).toBe(1)
    expect(flagged.stderr).toContain("unmarked.ts:1")
  })

  it("exempts dependabot[bot] from body template checks via event JSON and --author while still enforcing title, body redaction/English, and diff checks", () => {
    const dir = makeTempDir()
    const eventPath = join(dir, "dependabot-event.json")
    const diffPath = join(dir, "clean.diff")
    const dependabotBody = "Bumps actions/setup-node from 7.1.0 to 7.2.0.\n"

    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          title: "chore(deps): bump actions/setup-node from 7.1.0 to 7.2.0",
          body: dependabotBody,
          user: { login: "dependabot[bot]" },
        },
      }),
      "utf8",
    )
    writeFileSync(
      diffPath,
      [
        "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
        "--- a/.github/workflows/ci.yml",
        "+++ b/.github/workflows/ci.yml",
        "@@ -1,1 +1,1 @@",
        "-      - uses: actions/setup-node@v7.1.0",
        "+      - uses: actions/setup-node@v7.2.0",
      ].join("\n"),
      "utf8",
    )

    const dependabotPass = spawnSync(
      process.execPath,
      [scriptPath, "--event-path", eventPath, "--diff-file", diffPath],
      { encoding: "utf8" },
    )
    expect(dependabotPass.status).toBe(0)
    expect(dependabotPass.stdout).toContain("PR hygiene check passed")

    const overrideToHuman = spawnSync(
      process.execPath,
      [scriptPath, "--event-path", eventPath, "--diff-file", diffPath, "--author", "contributor"],
      { encoding: "utf8" },
    )
    expect(overrideToHuman.status).toBe(1)
    expect(overrideToHuman.stderr).toContain("[pr-body-section-missing]")

    const cliAuthorPass = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--title",
        "chore(deps): bump vitest from 4.0.0 to 4.1.0",
        "--body",
        dependabotBody,
        "--author",
        "dependabot[bot]",
        "--skip-diff",
      ],
      { encoding: "utf8" },
    )
    expect(cliAuthorPass.status).toBe(0)

    const dependabotBadTitle = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--title",
        "Bump vitest from 4.0.0 to 4.1.0",
        "--body",
        dependabotBody,
        "--author",
        "dependabot[bot]",
        "--skip-diff",
      ],
      { encoding: "utf8" },
    )
    expect(dependabotBadTitle.status).toBe(1)
    expect(dependabotBadTitle.stderr).toContain("[pr-title-format]")

    const dependabotBadDiff = validatePrHygiene({
      title: "chore(deps): bump vitest from 4.0.0 to 4.1.0",
      body: dependabotBody,
      author: "dependabot[bot]",
      diff: [
        "diff --git a/src/web/src/oops.ts b/src/web/src/oops.ts",
        "--- a/src/web/src/oops.ts",
        "+++ b/src/web/src/oops.ts",
        "@@ -0,0 +1,1 @@",
        `+// ${HAN_SAMPLE}`,
      ].join("\n"),
    })
    expect(dependabotBadDiff.map((v) => v.rule)).toEqual(["diff-english"])

    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          title: "chore(deps): bump actions/setup-node from 7.1.0 to 7.2.0",
          body: dependabotBody,
          user: { login: "contributor" },
        },
      }),
      "utf8",
    )
    const humanEventFail = spawnSync(
      process.execPath,
      [scriptPath, "--event-path", eventPath, "--diff-file", diffPath],
      { encoding: "utf8" },
    )
    expect(humanEventFail.status).toBe(1)
    expect(humanEventFail.stderr).toContain("[pr-body-section-missing]")
  })
})

function fileDiff(
  file: string,
  lines: string[],
  { deleted = false, isNew = false, hunk = "@@ -1,0 +1,1 @@" } = {},
) {
  return [
    `diff --git a/${file} b/${file}`,
    ...(isNew ? ["new file mode 100644"] : []),
    isNew ? "--- /dev/null" : `--- a/${file}`,
    deleted ? "+++ /dev/null" : `+++ b/${file}`,
    hunk,
    ...lines,
  ].join("\n")
}

describe("local-home-path privacy gate", () => {
  it("flags personal macOS, Linux, Windows, uppercase USERS, bare, and file:// home paths", () => {
    const samples = [
      `const a = "${unixHome("/Users", FAKE_REAL_USER)}"`,
      `const b = "${unixHome("/home", FAKE_REAL_USER)}"`,
      `const c = "${winHome("C", "\\", FAKE_REAL_USER)}"`,
      `const d = "${winHome("C", "\\\\", FAKE_REAL_USER)}"`,
      `const e = "${winHome("d", "\\\\", FAKE_REAL_USER).toLowerCase()}"`,
      `const f = "${`C:\\USERS\\${FAKE_REAL_USER}\\repo`}"`,
      `const g = "file://${unixHome("/Users", FAKE_REAL_USER)}"`,
      `const h = "file://localhost${unixHome("/Users", FAKE_REAL_USER)}"`,
      `const i = "file:///${winHome("C", "/", FAKE_REAL_USER)}"`,
      `cwd: "/Users/${FAKE_REAL_USER}"`,
      `USERPROFILE=C:\\Users\\${FAKE_REAL_USER}`,
    ]

    for (const sample of samples) {
      const matches = findLocalHomePathMatches(sample)
      expect(matches, sample).toHaveLength(1)
      expect(matches[0]?.username.toLowerCase()).toBe(FAKE_REAL_USER)
    }

    const diff = fileDiff(
      "src/web/src/example.test.ts",
      [
        "--- deleted sql comment",
        "+++ added double-plus text",
        `+const p1 = "${unixHome("/Users", FAKE_REAL_USER)}"`,
        `+const p2 = "${winHome("C", "\\\\", FAKE_REAL_USER)}"`,
        `+// ${HAN_SAMPLE}`,
      ],
      { hunk: "@@ -1,1 +2,4 @@" },
    )
    expect(validateDiff(diff).map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: "diff-local-home-path", line: 3 },
      { rule: "diff-local-home-path", line: 4 },
      { rule: "diff-english", line: 5 },
    ])
  })

  it("allows neutral placeholder usernames, template variables, API /users/ routes, and repo /home/ paths", () => {
    for (const safeLine of [
      'const a = "/Users/alice/project"',
      'const b = "/home/runner/work/alook/alook"',
      'const c = "C:\\\\Users\\\\dev\\\\AppData\\\\Roaming"',
      'const d = "/Users/[REDACTED]/secret.txt"',
      'const e = "/Users/<username>/repo"',
      'const f = "/Users/$runner_user/repo"',
      'const g = "GET /users/123/profile"',
      'const h = "href=\\"/home/pricing\\""',
      'import x from "@/components/home/landing-footer"',
      'const i = "src/web/src/components/home/hero.tsx"',
    ]) {
      expect(findLocalHomePathMatches(safeLine), safeLine).toEqual([])
    }
  })

  it("keeps the entire tracked repository free of personal local home paths", () => {
    const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: isolatedRepositoryGitEnvironment(),
    })
      .split("\0")
      .filter(Boolean)
    const preFilter = /\/Users\/|\/home\/|[A-Za-z]:(?:\\+|\/)[Uu][Ss][Ee][Rr][Ss](?:\\+|\/)/
    expect(preFilter.test(`"${winHome("C", "\\\\", FAKE_REAL_USER)}"`)).toBe(true)

    const findings: string[] = []
    for (const relPath of trackedFiles) {
      if (isSkippedDiffFile(relPath)) continue
      let buf: Buffer
      try {
        buf = readFileSync(join(repoRoot, relPath))
      } catch {
        continue
      }
      if (buf.includes(0)) continue
      const text = buf.toString("utf8")
      if (!preFilter.test(text)) continue
      const lines = text.split("\n")
      for (let i = 0; i < lines.length; i += 1) {
        for (const match of findLocalHomePathMatches(lines[i]!)) {
          findings.push(`${relPath}:${i + 1} (${match.snippet})`)
        }
      }
    }

    expect(findings).toEqual([])
  })
})

describe("removed-tests gate", () => {
  const title = "refactor(web): simplify lifecycle handling"

  it("requires ## Removed Tests on deleted test files, disabled/net-removed JS cases, and Rust standalone/multi-segment tests", () => {
    const deletedTestFileDiff = fileDiff(
      "src/web/src/lib/lifecycle.recovery.test.ts",
      ['-it("recovers from stale build", () => {})'],
      { deleted: true, hunk: "@@ -1,3 +0,0 @@" },
    )

    const missing = validatePrHygiene({ title, body: VALID_BODY, diff: deletedTestFileDiff })
    expect(missing.map((v) => v.rule)).toEqual(["removed-tests"])
    expect(missing[0]?.message).toContain("lifecycle.recovery.test.ts (deleted)")
    expect(
      validatePrHygiene({ title, body: `${VALID_BODY}\n\n## Removed Tests\nNone.\n`, diff: deletedTestFileDiff }).map(
        (v) => v.rule,
      ),
    ).toEqual(["removed-tests"])
    expect(
      validatePrHygiene({
        title,
        body: `${VALID_BODY}\n\n## Removed Tests\n- \`lifecycle.recovery.test.ts\`: covered by \`lifecycle.test.ts\`.\n`,
        diff: deletedTestFileDiff,
      }),
    ).toEqual([])

    for (const disabledDiff of [
      ['-  it("a", () => {})', '+  it.skip("a", () => {})'],
      ['-  it("a", () => {})', '+  it.todo("a")'],
      ['-  it("a", () => {})', '+  it.concurrent.skip("a", () => {})'],
      ['-  it.skip("old", () => {})'],
    ]) {
      const diff = fileDiff("src/web/src/lib/foo.test.ts", disabledDiff, { hunk: "@@ -5,1 +5,1 @@" })
      expect(validatePrHygiene({ title, body: VALID_BODY, diff }).map((v) => v.rule), disabledDiff.join("\n")).toEqual([
        "removed-tests",
      ])
    }

    const advancedRemovedDiff = fileDiff(
      "src/web/src/lib/foo.test.ts",
      [
        '-  it.concurrent.each([1])("a", () => {})',
        '-  it.each<Row>([r])("b", () => {})',
        "-  it.each`x`(\"c\", () => {})",
      ],
      { hunk: "@@ -10,3 +10,0 @@" },
    )
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: advancedRemovedDiff })[0]?.message).toContain(
      "foo.test.ts (-3/+0 cases)",
    )

    const rustDiffs = [
      fileDiff("src/desktop/src-tauri/src/guard.rs", ["-    #[a::b::test]", "-    fn checks() {}"], {
        hunk: "@@ -50,2 +50,0 @@",
      }),
      fileDiff("src/desktop/src-tauri/src/guard_test.rs", ["-#[test]"], { deleted: true, hunk: "@@ -1,1 +0,0 @@" }),
    ]
    for (const rustDiff of rustDiffs) {
      expect(validatePrHygiene({ title, body: VALID_BODY, diff: rustDiff }).map((v) => v.rule)).toEqual([
        "removed-tests",
      ])
    }

    // More-specific prod file still exists on disk -> must NOT fall back to deleted shorter stem.
    const partialProdDelete = [
      fileDiff("src/web/src/lib/lifecycle.ts", ["-export const x = 1"], { deleted: true, hunk: "@@ -1,1 +0,0 @@" }),
      deletedTestFileDiff,
    ].join("\n")
    expect(
      validatePrHygiene({
        title,
        body: VALID_BODY,
        diff: partialProdDelete,
        fileExists: (p: string) => p === "src/web/src/lib/lifecycle.recovery.ts",
      }).map((v) => v.rule),
    ).toEqual(["removed-tests"])
  })

  it("does not false-positive on test renames/reformats or when the corresponding prod module is deleted", () => {
    const renameDiff = fileDiff(
      "src/web/src/lib/foo.test.ts",
      [
        '-  it.concurrent.each([1])("old", () => {})',
        '+  it.concurrent.each([1])("new", () => {})',
        '-  it.each<Row>([r])("old2", () => {})',
        '+  it.each<Row>([r])("new2", () => {})',
        '-  it.skipIf(cond)("old3", () => {})',
        '+  it.skipIf(cond)("new3", () => {})',
      ],
      { hunk: "@@ -5,3 +5,3 @@" },
    )
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: renameDiff })).toEqual([])

    const pairedDeletionDiff = [
      fileDiff("src/web/src/lib/obsolete.ts", ["-export const old = 1"], { deleted: true, hunk: "@@ -1,1 +0,0 @@" }),
      fileDiff("src/web/src/lib/obsolete.test.ts", ['-it("tests old", () => {})'], {
        deleted: true,
        hunk: "@@ -1,1 +0,0 @@",
      }),
    ].join("\n")
    expect(
      validatePrHygiene({ title, body: VALID_BODY, diff: pairedDeletionDiff, fileExists: () => false }),
    ).toEqual([])
  })
})

describe("exemption-growth gate", () => {
  const title = "ci(contracts): update exemption list"

  it("requires ## Exemptions when adding JSON entries, expanding inline arrays, or raising numeric caps", () => {
    const addedBindSiteDiff = fileDiff(
      "scripts/ci/fixtures/d1-dynamic-bind-sites.json",
      ["+  {", '+    "key": "src/shared/src/db/queries/new.ts:fn:inArray:1"', "+  },"],
      { hunk: "@@ -10,0 +11,3 @@" },
    )
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: addedBindSiteDiff }).map((v) => v.rule)).toEqual([
      "exemption-growth",
    ])

    const inlineArrayGrowDiff = fileDiff(
      "scripts/ci/fixtures/d1-deprecated-columns.json",
      ['-    "allowedWriteFiles": []', '+    "allowedWriteFiles": ["src/api/src/foo.ts"]'],
      { hunk: "@@ -8,1 +8,1 @@" },
    )
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: inlineArrayGrowDiff }).map((v) => v.rule)).toEqual([
      "exemption-growth",
    ])

    const raisedCapDiff = fileDiff(
      "scripts/ci/fixtures/file-line-limit-ratchet.json",
      ['-    "src/web/src/a.ts": 1100,', '-    "src/web/src/b.ts": 1050,', '+    "src/web/src/a.ts": 1120,'],
      { hunk: "@@ -8,2 +8,1 @@" },
    )
    const raised = validatePrHygiene({ title, body: VALID_BODY, diff: raisedCapDiff })
    expect(raised.map((v) => v.rule)).toEqual(["exemption-growth"])
    expect(raised[0]?.message).toContain("1100 -> 1120")

    expect(
      validatePrHygiene({
        title,
        body: `${VALID_BODY}\n\n## Exemptions\n- \`d1-dynamic-bind-sites.json\`: bounded caller-validated ID batch.\n`,
        diff: addedBindSiteDiff,
      }),
    ).toEqual([])
  })

  it("allows shrinking ratchets, removing allowlist entries, and editing code after ].sort() or function boundaries", () => {
    const shrinkRatchetDiff = [
      fileDiff(
        "scripts/ci/fixtures/file-line-limit-ratchet.json",
        ['-    "src/web/src/a.ts": 1100,', '-    "src/web/src/b.ts": 1050,', '+    "src/web/src/a.ts": 1080,'],
        { hunk: "@@ -8,2 +8,1 @@" },
      ),
      fileDiff(
        "scripts/db-query-check/correlated-exists-ratchet.json",
        ['-    "src/shared/src/db/queries/old.ts:fn:select:1": 2,'],
        { hunk: "@@ -5,1 +5,0 @@" },
      ),
    ].join("\n")
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: shrinkRatchetDiff })).toEqual([])

    const afterSortEdit = fileDiff(
      "src/api/src/services/create-community-message-allowlist.architecture.test.ts",
      ["+    expect(callers).toHaveLength(10)"],
      { hunk: "@@ -68,0 +69,1 @@" },
    )
    const readSortFile = (_file: string, ln: number) =>
      ln === 17 ? "const ALLOWLIST = [" : ln === 37 ? "].sort()" : ln === 52 ? 'describe("allowlist", () => {' : ""
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: afterSortEdit, readFileLine: readSortFile })).toEqual([])
  })

  it("detects code exemption growth across same-line appends, Set<T>, architecture tests, and pure deletions after ])", () => {
    const readPii = (_file: string, ln: number) =>
      ln === 19 ? "const NON_TEXT_WRITE_EXEMPTIONS: Readonly<Record<string, string>> = {" : ""
    const piiAdd = fileDiff(
      "scripts/ci/contracts/proxy-route-pii-contract.test.ts",
      ['+  "POST /api/new-binary": "Binary payload only",'],
      { hunk: "@@ -24,0 +25,1 @@" },
    )
    expect(analyzeDiff(piiAdd, { readFileLine: readPii }).exemptionGrowth.map((g) => g.file)).toEqual([
      "scripts/ci/contracts/proxy-route-pii-contract.test.ts",
    ])
    expect(
      validatePrHygiene({
        title,
        body: VALID_BODY,
        diff: fileDiff(
          "scripts/ci/contracts/proxy-route-pii-contract.test.ts",
          ['-  "POST /api/old-binary": "Retired route",'],
          { hunk: "@@ -24,1 +24,0 @@" },
        ),
        readFileLine: readPii,
      }),
    ).toEqual([])

    // Same-line multi-entry append must NOT cancel out (-1/+1 lines -> +1 token).
    const sameLineAppend = fileDiff(
      "scripts/ci/runners/check-pr-hygiene.mjs",
      ['-  "ada", "alex",', '+  "ada", "alex", "extra",'],
      { hunk: "@@ -39,1 +39,1 @@" },
    )
    const readHygiene = (_file: string, ln: number) =>
      ln === 38 ? "export const ALLOWLISTED_HOME_PATH_USERNAMES = new Set([" : ""
    expect(
      validatePrHygiene({ title, body: VALID_BODY, diff: sameLineAppend, readFileLine: readHygiene }).map((v) => v.rule),
    ).toEqual(["exemption-growth"])

    // Generic Set<string>, architecture.test.ts, and account-local-storage.ts are all guarded.
    const genericArchDiff = fileDiff(
      "src/web/src/test/architecture/storage-rules.test.ts",
      ['+const EXTRA_EXEMPTIONS = new Set<string>([', '+  "key-one",', "+])"],
      { hunk: "@@ -10,0 +10,3 @@" },
    )
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: genericArchDiff }).map((v) => v.rule)).toEqual([
      "exemption-growth",
    ])

    // Empty `[]`/`{}`/`new Set([])` must count as 0 tokens so `[] -> ["bypass"]` triggers and adding empty `[]` does not.
    const emptyToPopulated = fileDiff(
      "scripts/ci/contracts/soft-delete-message-fk-contract.ts",
      ['-const EXEMPT_X = []', '+const EXEMPT_X = ["bypass"]'],
      { hunk: "@@ -10,1 +10,1 @@" },
    )
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: emptyToPopulated }).map((v) => v.rule)).toEqual([
      "exemption-growth",
    ])
    const addEmptyAllowlist = fileDiff(
      "scripts/ci/contracts/soft-delete-message-fk-contract.ts",
      ["+const EXEMPT_EMPTY = []", "+const EXEMPT_SET = new Set([])"],
      { hunk: "@@ -10,0 +10,2 @@" },
    )
    expect(validatePrHygiene({ title, body: VALID_BODY, diff: addEmptyAllowlist })).toEqual([])

    const localStorageDiff = fileDiff(
      "src/web/src/lib/community/account-local-storage.ts",
      ['+  { key: "alook:extra", kind: "device-global", reason: "Extra" },'],
      { hunk: "@@ -40,0 +41,1 @@" },
    )
    const readLs = (_file: string, ln: number) => (ln === 17 ? "export const LOCAL_STORAGE_EXEMPTIONS = [" : "")
    expect(
      validatePrHygiene({ title, body: VALID_BODY, diff: localStorageDiff, readFileLine: readLs }).map((v) => v.rule),
    ).toEqual(["exemption-growth"])

    // Pure deletion right after `].sort()` at unified=0 (+12,0 where line 12 IS `].sort()`) must not offset an addition inside ALLOWLIST.
    const addPlusPostCloserDelete = [
      "diff --git a/src/api/src/services/create-community-message-allowlist.architecture.test.ts b/src/api/src/services/create-community-message-allowlist.architecture.test.ts",
      "--- a/src/api/src/services/create-community-message-allowlist.architecture.test.ts",
      "+++ b/src/api/src/services/create-community-message-allowlist.architecture.test.ts",
      "@@ -11,0 +11,1 @@",
      '+  "src/routes/extra.ts",',
      "@@ -13,1 +12,0 @@",
      '-const outside = "removed"',
    ].join("\n")
    const readBoundary = (_file: string, ln: number) =>
      ln === 10 ? "const ALLOWLIST = [" : ln === 12 ? "].sort()" : ""
    expect(
      validatePrHygiene({ title, body: VALID_BODY, diff: addPlusPostCloserDelete, readFileLine: readBoundary }).map(
        (v) => v.rule,
      ),
    ).toEqual(["exemption-growth"])
  })
})

describe("step-0-reuse gate", () => {
  const title = "feat(daemon): add reuse-checked feature"
  const BODY_WITH_REUSE = `${VALID_BODY}\n\n## Step-0 Reuse\n- Reused \`src/shared/src/lib/child-env.ts\` helpers.\n`
  const addedLines = (count: number, prefix = "export const n") =>
    Array.from({ length: count }, (_, i) => `+${prefix}${i} = ${i}`)
  const rulesFor = (diff: string, body = VALID_BODY) =>
    validatePrHygiene({ title, body, diff }).map((v) => v.rule)

  it("classifies non-generated production code files aligned with file-line-limit-contract", () => {
    for (const prod of [
      "src/api/src/routes/foo.ts",
      "scripts/ci/runners/check-pr-hygiene.mjs",
      "src/desktop/src-tauri/src/guard.rs",
      "src/web/src/app/api/community/bots/[id]/webhooks/[webhookId]/test/route.ts",
    ]) {
      expect(isNonGeneratedProductionCodeFile(prod), prod).toBe(true)
    }
    for (const nonProd of [
      "src/api/src/routes/foo.test.ts",
      "src/web/src/test/e2e-ui/01-auth.spec.ts",
      "src/daemon/agent-driver/test/helper.ts",
      "src/web/blog/src/test/helper.ts",
      "src/web/src/components/button.stories.tsx",
      "src/benchmark/src/cli.mjs",
      "src/web/out/index.js",
      "src/web/.turbo/cache.js",
      "src/web/.wrangler/worker.js",
      "src/desktop/src-tauri/gen/android/Foo.kt",
      "src/web/public/sw.js",
      "src/shared/src/types.d.ts",
      "docs/guide.md",
      "pnpm-lock.yaml",
    ]) {
      expect(isNonGeneratedProductionCodeFile(nonProd), nonProd).toBe(false)
    }
  })

  it("requires ## Step-0 Reuse when net production LOC > 500 and passes at <= 500 or when provided", () => {
    const net500 = [
      fileDiff("src/api/src/a.ts", addedLines(250), { hunk: "@@ -1,0 +1,250 @@" }),
      fileDiff("src/api/src/b.ts", addedLines(250), { hunk: "@@ -1,0 +1,250 @@" }),
    ].join("\n")
    expect(rulesFor(net500)).toEqual([])

    const net501 = [
      fileDiff("src/api/src/a.ts", addedLines(251), { hunk: "@@ -1,0 +1,251 @@" }),
      fileDiff("src/api/src/b.ts", addedLines(250), { hunk: "@@ -1,0 +1,250 @@" }),
    ].join("\n")
    expect(rulesFor(net501)).toEqual(["step-0-reuse"])
    expect(rulesFor(net501, `${VALID_BODY}\n\n## Step-0 Reuse\nTBD\n`)).toEqual(["step-0-reuse"])
    expect(rulesFor(net501, BODY_WITH_REUSE)).toEqual([])

    const netWithDeletes = fileDiff(
      "src/api/src/a.ts",
      [...Array.from({ length: 10 }, (_, i) => `-export const old${i} = ${i}`), ...addedLines(510)],
      { hunk: "@@ -1,10 +1,510 @@" },
    )
    expect(rulesFor(netWithDeletes)).toEqual([])
  })

  it("requires ## Step-0 Reuse when a new non-generated prod file exceeds 200 lines and ignores tests/generated files", () => {
    expect(rulesFor(fileDiff("src/daemon/src/mod.ts", addedLines(200), { isNew: true, hunk: "@@ -0,0 +1,200 @@" }))).toEqual([])

    const new201 = fileDiff("src/daemon/src/mod.ts", addedLines(201), { isNew: true, hunk: "@@ -0,0 +1,201 @@" })
    const missing = validatePrHygiene({ title, body: VALID_BODY, diff: new201 })
    expect(missing.map((v) => v.rule)).toEqual(["step-0-reuse"])
    expect(missing[0]?.message).toContain("src/daemon/src/mod.ts (201 lines)")
    expect(rulesFor(new201, BODY_WITH_REUSE)).toEqual([])

    const ignored = [
      fileDiff("src/daemon/src/mod.test.ts", addedLines(250), { isNew: true, hunk: "@@ -0,0 +1,250 @@" }),
      fileDiff("src/desktop/src-tauri/gen/mod.ts", addedLines(250), { isNew: true, hunk: "@@ -0,0 +1,250 @@" }),
    ].join("\n")
    expect(rulesFor(ignored)).toEqual([])
  })

  it("rejects horizontal code-golfing across production and test JS/TS files while exempting safe patterns", () => {
    const loopPacked = "  for (const x of xs) { seen.add(x); count += 1 }"
    const loopCallHeader = "  for (const x of map.values()) { seen.add(x); count += 1 }"
    const loopForAwait = "  for await (const x of xs) { seen.add(x); count += 1 }"
    const loopNestedBrace = "  for (const x of xs) { out.push({ id: x }); count += 1 }"
    const tryPacked =
      "  try { const payload = { a: 1 }; applyNormalizedState(payload) } catch (err) { reportError({ err }) }"
    const tryFinallyPacked =
      "  try { const payload = { a: 1 }; applyNormalizedState(payload) } finally { cleanupNormalizedState() }"
    const tryCatchFinallyPacked =
      "  try { const payload = { a: 1 }; applyNormalizedState(payload) } catch { /* ok */ } finally { cleanup() }"
    const typePacked =
      "export type UpdateState = { phase: 'current' | 'updating' | 'failed'; expectedVersion: number; availableBuildId?: string; latestDaemonVersion?: string }"

    expect(findHorizontalCompressionIssue("src/web/src/foo.ts", loopPacked)).toContain("single-line loop")
    expect(findHorizontalCompressionIssue("src/web/src/foo.ts", loopCallHeader)).toContain("single-line loop")
    expect(findHorizontalCompressionIssue("src/web/src/foo.ts", loopForAwait)).toContain("single-line loop")
    expect(findHorizontalCompressionIssue("src/web/src/foo.ts", loopNestedBrace)).toContain("single-line loop")
    expect(findHorizontalCompressionIssue("src/web/src/foo.ts", tryPacked)).toContain("try/catch")
    expect(findHorizontalCompressionIssue("src/web/src/foo.ts", tryFinallyPacked)).toContain("try/catch")
    expect(findHorizontalCompressionIssue("src/web/src/foo.ts", tryCatchFinallyPacked)).toContain("try/catch")
    expect(findHorizontalCompressionIssue("src/web/src/foo.ts", typePacked)).toContain("type/interface")

    // Single-line control-flow / function blocks, nested template backticks, division + semi, and URL in object literal.
    const testTs = "src/web/src/foo.test.ts"
    const prodTs = "src/web/src/foo.ts"
    const prodTsx = "src/web/src/foo.tsx"
    const r1Callback = "    await act(async () => { scrollRootAtom.set(root); await Promise.resolve() })"
    const r1TopLevel = "    fireEvent.pointerEnter(row); fireEvent.contextMenu(row)"
    const r1LongObj = [
      '    const { seen, api } = captureJsonApi({ id: "att_sticker", filename: "wave.webp", ',
      'contentType: "image/webp", size: 30, displayMode: "sticker" });',
    ].join("")
    const r1LongProps = [
      '      id: "mach_1", userId: "owner_1", hostname: "macbook", displayName: "MacBook", ',
      'status: "online", createdAt: NOW_ISO, updatedAt: NOW_ISO,',
    ].join("")
    const longObjWithUrl = [
      '  const config = { accountId: ownerId, displayName: name, endpointUrl: "https://example.com/a", ',
      "status: currentStatus, role: activeRole, region: primaryRegion }",
    ].join("")
    const caughtLines: Array<[string, string, string]> = [
      [testTs, loopPacked, "single-line loop"],
      [prodTs, "  if (ok) { a(); b() }", "single-line block"],
      [prodTs, "  if (ok) { a(); b() } else { c() }", "single-line block"],
      [prodTs, "  else if (ok) { a(); b() }", "single-line block"],
      [prodTs, "  else { a(); b() }", "single-line block"],
      [prodTs, "  (function() { a(); b() })()", "single-line block"],
      [prodTs, "  const fn = function() { a(); b() }", "single-line block"],
      [prodTs, "  const f = () => { if (ok) { a(); b() } }", "single-line block"],
      [prodTs, "  const f = () => { for (const x of xs) { a(x); b(x) } }", "single-line loop"],
      [prodTs, "  try { a(); b() } catch { c() }", "single-line block"],
      [prodTs, "  try { a() } catch { b(); c() }", "single-line block"],
      [prodTs, "  do { a(); b() } while (ok)", "single-line block"],
      [prodTs, "  switch (x) { case 1: a(); break; case 2: b(); break }", "single-line block"],
      [prodTs, "  export async function run(x: number): Promise<void> { a(x); b() }", "single-line block"],
      [testTs, r1Callback, "semicolon-separated"],
      [testTs, r1TopLevel, "semicolon-separated"],
      [prodTs, "  const x = a / b; const y = c / d", "semicolon-separated"],
      [prodTs, "  const x = (a + b) / c; const y = d / e", "semicolon-separated"],
      [prodTs, "  const x = 10 / 2; const y = 20 / 4", "semicolon-separated"],
      [prodTs, '  const a: number = 1; const b: string = "x"', "semicolon-separated"],
      [prodTsx, "  const a = <Foo />; const b = <Bar />", "semicolon-separated"],
      [prodTsx, "  const a = <span>1</span>; const b = <span>2</span>", "semicolon-separated"],
      [prodTs, "  const s = `outer ${`inner`}`; foo(); bar()", "semicolon-separated"],
      [prodTs, '  const s = `outer ${fn({ a: 1 }) + `inner`}`; foo(); bar()', "semicolon-separated"],
      [prodTs, '  const s = `outer ${"a;b"} ${/x;y/.source}`; foo(); bar()', "semicolon-separated"],
      ["src/daemon/src/cli/proxy-server-api.test.ts", r1LongObj, ">120ch"],
      ["src/shared/test/community/dispatch.test.ts", r1LongProps, ">120ch"],
      [prodTs, longObjWithUrl, ">120ch"],
    ]
    for (const [file, line, expected] of caughtLines) {
      expect(findHorizontalCompressionIssue(file, line), `${file}: ${line}`).toContain(expected)
    }

    const longNonObjectCall = [
      "  const score = computeNormalizedAggregateTimelineScore(",
      "workspaceIdentifier, channelIdentifier, messageSequenceNumber, previousAnchorValue, nextAnchorValue)",
    ].join("")
    const longDestructureRename = [
      "  const { channelId: _channelId, messageId: _messageId, attachments: _attachments, ",
      "embeds: _embeds, reactions: _reactions, ...rest } = message",
    ].join("")
    const jsxSpanSemi = [
      '  Server default is <span className="font-medium">Only @mentions</span>; ',
      '<span className="font-mono">/announcements</span> overrides it.',
    ].join("")
    const exact120 = `  const ${"a".repeat(108)} = 1`
    const over120 = `  const ${"a".repeat(109)} = 1`
    const shortUrlLongCall = [
      '  expect(await createOwnerDmThread("http://upstream.test", "bot-1", "rk_1", "Bad", ',
      "{ fetchImpl: badFetch, retryDelaysMs: [0, 0] })).toBeUndefined()",
    ].join("")
    const compactObj125 = [
      '  { id: "thr_dm_1", serverId: null, name: "Audit sidechat", type: "thread", ',
      'parentChannelId: "dm_owner_bot", archived: 0 },',
    ].join("")
    const compactType126 = [
      "export type Status = { phase: 'idle' | 'run'; expectedVersion: number; ",
      "availableBuildId?: string; latestTarget?: string }",
    ].join("")
    const psScriptSingleQuote = [
      "  const ps = '$ErrorActionPreference = \"Stop\"; ",
      "$procs = Get-CimInstance Win32_Process; foreach ($p in $procs) { Stop-Process $p.Id }; ",
      "Write-Output $procs.Count'",
    ].join("")
    const psScriptDoubleQuote = [
      '  const ps = "$pat = \'(?:^|[\\\\s=])\' + [regex]::Escape($env:TOKEN); ',
      "$procs = Get-CimInstance Win32_Process; foreach ($p in $procs) { Stop-Process $p.Id }; ",
      'Write-Output $procs.Count"',
    ].join("")
    const psScriptTemplate = [
      "  const ps = `$ErrorActionPreference = 'Stop'; ",
      "$p = Get-CimInstance Win32_Process -Filter \"Name='${name}'\"; ",
      "if ($p) { Stop-Process -Id $p.ProcessId -Force }; exit 0`",
    ].join("")
    const shellScriptString = [
      '  const cmd = "set -euo pipefail; cd \\"$DIR\\"; pnpm install --frozen-lockfile; ',
      'pnpm run build --filter @alook/web; cp -r dist/ \\"$OUT_DIR\\""',
    ].join("")
    const sqlScriptString = [
      '  const sql = "DELETE FROM sessions WHERE expired_at < ?; ',
      "INSERT INTO audit_log (actor_id, action) VALUES (?, 'prune'); ",
      'UPDATE stats SET pruned = pruned + 1"',
    ].join("")
    const jsScriptTemplate = [
      "  code: `Object.defineProperty(Promise, Symbol.species, { get() { throw 'X'.repeat(5); } }); ",
      "const y = computeResult(42); return y;`,",
    ].join("")
    const longBeforeTemplateOpen = [
      "  const output = formatDetailedDiagnosticMessage(",
      "workspaceIdentifier, channelIdentifier, sequenceNumber, activeContext) + `",
    ].join("")
    const ps2854Loop393 = [
      '  "foreach ($p in $procs) { $cd = if ($p.CreationDate -is [datetime]) { ',
      "$p.CreationDate.ToUniversalTime().Ticks } elseif ($p.CreationDate) { ",
      '\\"$($p.CreationDate)\\" } else { \'0\' }; $key = \\"$($p.ProcessId):$cd\\"; ',
      "$byPid[[int]$p.ProcessId] = $key; if (($p.CommandLine -and $p.CommandLine -imatch $pat) ",
      "-or ($cd -ne '0' -and $tracked.Contains($key))) { [void]$matched.Add([int]$p.ProcessId) } }\",",
    ].join("")
    const ps2854NestedIf142 = [
      '  "if ($env:ALOOK_SMOKE_TRACKED_PIDS) { foreach ($id in $env:ALOOK_SMOKE_TRACKED_PIDS.Split(\',\')) ',
      '{ if ($id) { [void]$tracked.Add($id) } } }",',
    ].join("")
    const ps2854DoWhile175 = [
      '  "do { $added = $false; foreach ($p in $procs) { if ($matched.Contains([int]$p.ParentProcessId) ',
      '-and $matched.Add([int]$p.ProcessId)) { $added = $true } } } while ($added);",',
    ].join("")
    const ps2854ForeachIf198 = [
      '  "foreach ($p in $procs) { if ($p.CommandLine -and $p.CommandLine.IndexOf(',
      "$env:ALOOK_SMOKE_PROFILE_TOKEN, [StringComparison]::OrdinalIgnoreCase) -ge 0) ",
      '{ [void]$matched.Add([int]$p.ProcessId) } }",',
    ].join("")
    const jsIifeString = [
      '  const iife = "(()=>{let firstValue=1;let secondValue=2;let thirdValue=3;',
      'let fourthValue=4;return firstValue+secondValue+thirdValue+fourthValue})()"',
    ].join("")
    const psWinPathQuoteTrap = [
      "  const ps = '$dir = \"C:\\\\temp\\\\\"; Remove-Item $dir -Recurse -Force; ",
      "Write-Output $dir; New-Item -ItemType Directory -Path $dir'",
    ].join("")
    const lowerSqlScript = [
      '  const q = "delete from sessions where expired_at < 1; ',
      "insert into audit_log (id, action) values (1, 'prune'); update stats set n = 1\"",
    ].join("")
    const commentSpoofClassName = [
      "  const val = computeNormalizedAggregateTimelineScore(",
      "workspaceIdentifier, channelIdentifier, messageSequenceNumber, anchorSeq) // className=foo",
    ].join("")
    const commentSpoofObjD = [
      "  const cfg = { alpha: 1, beta: 2, gamma: 3, delta: 4, epsilon: 5, ",
      'zeta: 6, eta: 7, theta: 8, iota: 9, kappa: 10, lambda: 11, mu: 12 } // d="M0 0"',
    ].join("")
    const dynamicImportLong = [
      '  const mod = import("./very-long-lazy-module-path/heavy-subsystem")',
      ".then((m) => m.initializeHeavySubsystem(workspaceId, channelId, sessionId))",
    ].join("")
    const jsClassNameAssign = [
      "  element.className = computePrimaryClass(alpha, beta, gamma) ",
      '+ " " + computeSecondaryClass(delta, epsilon, zeta) + " " + computeTertiaryClass(eta)',
    ].join("")
    const jsxShortClassPackedProps = [
      '  <Button className="p-2" id={itemId} onClick={handleClick} ',
      "onKeyDown={handleKeyDown} disabled={isBusy} aria-label={accessibleLabel} />",
    ].join("")
    const jsxReturnPackedTag = [
      "  return <div id={itemId} onClick={handleClick} onKeyDown={handleKeyDown} ",
      'aria-label={accessibleLabel} data-state={activeState}>hello</div>',
    ].join("")
    const jsxAndConditional = [
      "  isReady && <Button id={itemId} onClick={handleClick} disabled={isBusy} ",
      "aria-label={accessibleLabel} data-state={activeState}>Save</Button>",
    ].join("")
    const jsxOrConditional = [
      "  fallback || <Button id={itemId} onClick={handleClick} disabled={isBusy} ",
      "aria-label={accessibleLabel} data-state={activeState}>Save</Button>",
    ].join("")
    const jsxGtAndConditional = [
      "  items.length > 0 && <Button id={itemId} onClick={handleClick} disabled={isBusy} ",
      "aria-label={accessibleLabel} data-state={activeState}>Save</Button>",
    ].join("")
    const longUrlMultiPropObj = [
      '  const cfg = { url: "https://example.com/a/very/long/path/segment/here", ',
      "a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8 }",
    ].join("")
    const jsxLongClassMultiPropStyle = [
      '  <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2" ',
      "style={{ a: 1, b: 2, c: 3, d: 4 }} />",
    ].join("")
    const nestedTemplateCallback = "  const s = `outer ${`inner ${(() => { a(); b() })()}`}`"
    const templateIifeBlock = "  const s = `outer ${(function() { a(); b() })()}`"
    const templateNestedIf = "  const s = `outer ${(() => { if (ok) { a(); b() } })()}`"
    const templateNestedFor = "  const s = `outer ${(() => { for (const x of xs) { a(x); b(x) } })()}`"
    const templateLongPackedObj = [
      "  const s = `static prefix long enough to exceed forty characters cleanly ",
      "${fmt({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9 })}`",
    ].join("")
    const templateInterpScriptSingle = [
      "  const x = `this is a static prefix that is well over forty characters long: ",
      '${run("const a = 1; const b = 2; return a + b")}`',
    ].join("")
    const bareCatchNestedScript = [
      '  const s = "try { runPrimaryStep(inputPayload) } catch { if (shouldRetry(err)) ',
      '{ scheduleFallbackRetry(inputPayload) } }"',
    ].join("")
    const deepNestedTemplate = `  const s = ${"`${".repeat(10)}x${"}`".repeat(10)}`
    const unmatchedBraceBeforeBlock = [
      '  const ps = "note { unmatched; foreach ($p in $procs) { $a = 1; $b = 2; ',
      '$c = 3; $d = 4; Write-Output $p.Name } and trailing context"',
    ].join("")
    const templateHugeExpr = [
      "  const s = `v=${computeFirstVeryLongExpression(alpha, beta, gamma) ",
      "+ computeSecondVeryLongExpression(delta, epsilon, zeta) + computeThirdValue(eta)}`",
    ].join("")
    const templateCallbackMulti = "  const s = `res=${(() => { a(); b() })()}`"
    const extraCaught: Array<[string, string, string]> = [
      [prodTs, longNonObjectCall, "120 characters"],
      [prodTs, longDestructureRename, "120 characters"],
      [prodTs, over120, "120 characters"],
      [testTs, shortUrlLongCall, "120 characters"],
      [testTs, compactObj125, ">120ch"],
      [prodTs, compactType126, "type/interface"],
      [prodTs, psScriptDoubleQuote, "script statements"],
      [prodTs, psScriptSingleQuote, "script statements"],
      [prodTs, psScriptTemplate, "script statements"],
      [prodTs, ps2854Loop393, "script statements"],
      [prodTs, ps2854NestedIf142, "script statements"],
      [prodTs, ps2854DoWhile175, "script statements"],
      [prodTs, ps2854ForeachIf198, "script statements"],
      [prodTs, jsIifeString, "script statements"],
      [prodTs, psWinPathQuoteTrap, "script statements"],
      [prodTs, shellScriptString, "script statements"],
      [prodTs, sqlScriptString, "script statements"],
      [prodTs, lowerSqlScript, "script statements"],
      [testTs, jsScriptTemplate, "script statements"],
      [prodTs, longBeforeTemplateOpen, "120 characters"],
      [prodTs, commentSpoofClassName, "120 characters"],
      [prodTs, commentSpoofObjD, ">120ch"],
      [prodTs, dynamicImportLong, "120 characters"],
      [prodTsx, jsClassNameAssign, "120 characters"],
      [prodTsx, jsxShortClassPackedProps, "120 characters"],
      [prodTsx, jsxReturnPackedTag, "120 characters"],
      [prodTsx, jsxAndConditional, "120 characters"],
      [prodTsx, jsxOrConditional, "120 characters"],
      [prodTsx, jsxGtAndConditional, "120 characters"],
      [prodTs, longUrlMultiPropObj, ">120ch"],
      [prodTsx, jsxLongClassMultiPropStyle, ">120ch"],
      [prodTs, nestedTemplateCallback, "callback block"],
      [prodTs, templateIifeBlock, "single-line block"],
      [prodTs, templateNestedIf, "single-line block"],
      [prodTs, templateNestedFor, "single-line loop"],
      [prodTs, templateLongPackedObj, ">120ch"],
      [prodTs, templateInterpScriptSingle, "script statements"],
      [prodTs, bareCatchNestedScript, "script statements"],
      [prodTs, deepNestedTemplate, "deeply nested"],
      [prodTs, unmatchedBraceBeforeBlock, "script statements"],
      [prodTs, templateHugeExpr, "120 characters"],
      [prodTs, templateCallbackMulti, "callback block"],
    ]
    for (const [file, line, expected] of extraCaught) {
      expect(findHorizontalCompressionIssue(file, line), `${file}: ${line}`).toContain(expected)
    }

    // ReDoS & O(N) scaling regression: adversarial 5KB+ payloads must finish in linear time (<< 50ms)
    const redosLine = `  const ps = "$A[${"[[]][".repeat(200)}; $B[${"[[]][".repeat(200)}"`
    const cubicPerfLine = `  const s = "${"if (".repeat(833)}${"{".repeat(833)}${"}".repeat(833)}"`
    const nestedSemiPerfLine = `  const s = "${"foo({ x; ".repeat(400)}${"})".repeat(400)}"`
    for (const perfLine of [redosLine, cubicPerfLine, nestedSemiPerfLine]) {
      const start = performance.now()
      expect(findHorizontalCompressionIssue(prodTs, perfLine)).toBeNull()
      expect(performance.now() - start).toBeLessThan(50)
    }
    const linearFlaggedPayloads = [
      `  const s = ${"a / ".repeat(1250)}b`,
      `${"() => {".repeat(700)}x;${"}".repeat(700)}`,
      `${"function(){".repeat(500)}x;${"}".repeat(500)}`,
      `${"`${"}${")/".repeat(2500)}${"}`"}`,
      ";/[".repeat(1700),
      `${";/[".repeat(1700)}]`,
      `${";/[".repeat(1700)}\\]`,
      `  a: ${"<".repeat(2500)}T${">".repeat(2500)}; b: number`,
      "const {a:1}: ".repeat(400),
    ]
    for (const payload of linearFlaggedPayloads) {
      const start = performance.now()
      expect(findHorizontalCompressionIssue(prodTs, payload)).not.toBeNull()
      expect(performance.now() - start).toBeLessThan(50)
    }

    const nonNestedCfProse = [
      '  const msg = "If you run try { ok } then later { if (ready) { done } } ',
      'it prints a summary of both code snippets cleanly"',
    ].join("")

    const proseWithSemi = [
      '  "Cursor ACP authenticate timed out; verify sign-in via `cursor-agent login` ',
      '(or CURSOR_API_KEY) and network access, then retry",',
    ].join("")
    const proseWithMultipleSemi = [
      '  const hint = "Connection dropped; if this persists, try again later; ',
      'set a new token in settings to recover from the expired session cleanly"',
    ].join("")
    const htmlEntityLongString = [
      '  const msg = "Click &amp; confirm your workspace settings &mdash; see &#x2014; ',
      'or &#169; copyright notice for more details about your account settings"',
    ].join("")
    const cookieHeaderString = [
      '  const hdr = "Set-Cookie: session=abcdef0123456789; Path=/; HttpOnly; Secure; ',
      'SameSite=Lax; Max-Age=86400; Domain=example.com; Partitioned"',
    ].join("")
    const singleSqlLongString = [
      '  const sql = "UPDATE community_server_member SET hide_my_bots = 1 ',
      "WHERE id IN ('sm_owner_main', 'sm_other_main', 'sm_jarvis_main', 'sm_maia_main');\"",
    ].join("")
    const tsTypeSchemaString = [
      '  "type WinInfo = { id: string; index: number; title: string; appPid: number; ',
      'minimized?: boolean; focused?: boolean };",',
    ].join("")
    const exportFromLong = [
      "export { alphaLongHelperName, betaLongHelperName, gammaLongHelperName, ",
      'deltaLongHelperName } from "./very-long-module-path/helpers.js"',
    ].join("")
    const exportStarAsLong = [
      "export * as veryLongNamespaceExportAliasForSharedUtilities ",
      'from "./very-long-module-path/shared-utilities/index.js"',
    ].join("")
    const trailingCommentLine = [
      "  const value = computeNormalizedScore(workspaceId, channelId, seq) ",
      "// trailing prose comment explaining the invariant past column 120 cleanly",
    ].join("")
    const daemonClonesTestTitle = [
      '  it("P2-3(b): parent idle_stop and reset preserve both hibernated and live clones; ',
      "onBotCommand(model_switch|stop) hibernates live clones for lazy --resume; ",
      'onBotCommand(removed) wipes everything", async () => {',
    ].join("")
    const hyphenatedEnglishProse = [
      '  const msg = "Read-Only mode is active for this workspace session; ',
      'Add-On extensions are temporarily disabled until workspace sync completes"',
    ].join("")
    const clearSiteDataHeader = [
      '  const h = "Set-Cookie: session=abc; Clear-Site-Data: \\"cache\\", \\"cookies\\"; ',
      'Cache-Control: no-store, max-age=0, must-revalidate"',
    ].join("")
    const englishSqlLikeProse = [
      '  const tip = "Select a channel from the sidebar to inspect threads; ',
      'delete from your bookmarks when you no longer need quick access"',
    ].join("")
    const englishLetLocalProse = [
      '  const tip = "Workspace defaults apply automatically; let owners configure permissions; ',
      'local draft stays unsaved until published"',
    ].join("")
    const englishGitNodeProse = [
      '  const tip = "Developer notes for contributors; git status shows pending edits; ',
      'node 22 is required for local development builds"',
    ].join("")
    const shortTypeTrailingComment = [
      "export type Pt = { a: number; b: number; c: number; d: number } ",
      "// trailing comment explaining the type well past one hundred twenty characters",
    ].join("")
    const shortScriptTrailingComment = [
      '  const s = "const a = 1; return a;" ',
      "// trailing comment explaining the fixture well past one hundred twenty characters",
    ].join("")
    const jsxCnClassName = [
      '  <div className={cn("flex items-center justify-between gap-2 rounded-md border ',
      'border-border bg-background px-3 py-2 text-sm")} />',
    ].join("")
    const proseTemplateWithShortInterp = [
      "  `Screenshot coordinates (${x}, ${y}) are outside captured image bounds ",
      "[0..${geometry.width}, 0..${geometry.height}].`,",
    ].join("")
    const longUrlSmallObj = [
      '  const cfg = { url: "https://example.com/a/very/long/path/segment/here/',
      'with/extra/segments/items?a=1&b=2", ok: true }',
    ].join("")
    const safeLines: Array<[string, string]> = [
      [prodTs, exact120],
      [prodTs, nonNestedCfProse],
      [prodTs, longUrlSmallObj],
      [prodTs, proseWithSemi],
      [prodTs, proseWithMultipleSemi],
      [prodTs, htmlEntityLongString],
      [prodTs, cookieHeaderString],
      [testTs, singleSqlLongString],
      [prodTs, tsTypeSchemaString],
      [prodTs, exportFromLong],
      [prodTs, exportStarAsLong],
      [prodTs, trailingCommentLine],
      [testTs, daemonClonesTestTitle],
      [prodTs, hyphenatedEnglishProse],
      [prodTs, clearSiteDataHeader],
      [prodTs, englishSqlLikeProse],
      [prodTs, englishLetLocalProse],
      [prodTs, englishGitNodeProse],
      [prodTs, shortTypeTrailingComment],
      [testTs, shortScriptTrailingComment],
      [prodTsx, jsxCnClassName],
      [prodTs, proseTemplateWithShortInterp],
      [testTs, '  const res = runCode("const a = 1; return a;")'],
      [prodTs, "  for (const x of xs) { seen.add(x); }"],
      [prodTs, '  for (const x of xs) { parts.push("a;b") }'],
      [prodTs, "  try { fs.rmSync(veryLongTemporaryDirectoryPath, { recursive: true, force: true }); } catch { /* ignore */ }"],
      [prodTs, "  try { cleanup() } catch { }"],
      [prodTs, "export type Pt = { x: number; y: number }"],
      [prodTs, "  for (let i = 0; i < items.length; i += 1) {"],
      [prodTs, "  // const a = 1; const b = 2"],
      [prodTs, "  /* reset(); flush() */"],
      [prodTs, "  const x = 1; /* first; second"],
      [prodTs, '  const broken = "unclosed; string'],
      [prodTs, "  return /unterminated"],
      [prodTs, "  return /foo\\/"],
      [prodTs, "  return /[a\\] /b/"],
      [testTs, "  expect(row.n).toBe(1); // Author cursor only!"],
      [testTs, '  const msg = "first; second";'],
      [testTs, '  const tpl = `a; ${fmt("x;y")}; b`;'],
      [testTs, "      VALUES ('bot_1', 'NoDm', 'bot@test.local');`)"],
      [testTs, "  const re = /foo;bar;[a/b]+/gi"],
      [prodTs, "  const fn = (s: string) => /foo;bar/.test(s)"],
      [prodTs, "  if (ok) /foo;bar/.test(s)"],
      [prodTs, "  while (ok) /foo;bar/.test(s)"],
      [prodTs, "  else /foo;bar/.test(s)"],
      [prodTs, "  await /foo;bar/.test(s)"],
      [prodTs, "  yield /foo;bar/"],
      [prodTs, "  do /foo;bar/.test(s)"],
      [prodTs, "  const ratio = total / count / scale"],
      [prodTs, "  const avg = (a + b) / (c + d) / 2"],
      [prodTs, "  bar) / 2"],
      [prodTs, "  const q = fn(1) / fn(2) / 3"],
      [prodTs, "  const r = arr[0] / arr[1] / 2"],
      [prodTs, "  const inc = a++ / b / c"],
      [prodTsx, "    Experience {serverPack.label}&apos;s full dark theme"],
      [prodTsx, "    Price: 10&euro; and 20&deg;C &#x2014; updated"],
      [prodTsx, jsxSpanSemi],
      [prodTsx, "    <p>First clause; second clause</p>"],
      [prodTsx, "    ;(navigation?.push ?? router.push)(parentDmPath)"],
      [testTs, "  onBatch: (s: { toSQL?: () => { sql: string; params: unknown[] } }) => void"],
      [prodTs, "  id: string; name: string"],
      [prodTs, "  qodercliAuth(): unknown; accessToken(token: string): unknown; serviceAccount(key: string): unknown;"],
      [prodTs, "  type Client = (opts: Opts) => { start(): Promise<void>; stop(): Promise<void> }"],
      [prodTs, "  make<T = string>(): T; onEvent(cb: (x: number) => void): void; clear(): void"],
      [testTs, '  setParentActivity: (v: "idle" | "running") => { parentActivity = v; },'],
      [testTs, "  await assertSteerRejected(async () => { throw physicalFailure; }, physicalFailure, true);"],
      [prodTs, `import type { ${Array.from({ length: 8 }, (_, i) => `LongTypeName${i}`).join(", ")} } from "@alook/shared"`],
      [testTs, `  const url = "https://example.com/api/v1/${"segment/".repeat(16)}items?a=1&b=2"`],
      [testTs, `  const req = fetch("GET", "https://example.com/api/v1/${"segment/".repeat(14)}items")`],
      [prodTs, `  const pat = /^(${Array.from({ length: 12 }, (_, i) => `token_${i}_val`).join("|")})$/i`],
      [prodTsx, `    <path d="M12 2L15 8L22 9L17 14L18 21L12 18L6 21Z${" L10 10".repeat(15)}" />`],
      [prodTsx, `    <div role="alert" className="${"flex items-center justify-between gap-2 ".repeat(4)}" />`],
      [testTs, `  expect(error.message).toContain("${"detailed validation error description ".repeat(4)}")`],
      [testTs, `  it("${"verifies end-to-end behavior cleanly ".repeat(4)}", async () => {`],
      ["src/web/src/test/fixtures/sample.ts", r1LongObj],
      ["src/web/src/lib/sample.fixture.ts", r1Callback],
      ["src/web/src/__snapshots__/card.snap", r1TopLevel],
      ["src/web/out/bundle.js", r1TopLevel],
      ["pnpm-lock.yaml", r1TopLevel],
    ]
    for (const [file, line] of safeLines) {
      expect(findHorizontalCompressionIssue(file, line), `${file}: ${line}`).toBeNull()
    }

    // Multiline template literals & block comments via disk readFileLine (unified=0) and synthetic hunk context.
    const promptLines = [
      "export const PROMPT = `Review memory:",
      "- Edit \\`memory.md\\` directly.",
      "- Keep entries concise; prefer bullet lists.",
      "DELETE FROM items WHERE expired = 1; INSERT INTO audit VALUES (1);",
      [
        "Reason from first principles: distill specific events into underlying causes, ",
        "constraints, and reusable principles. Omit incidental dates.`;",
      ].join(""),
    ]
    const promptHunk = fileDiff(
      "src/daemon/src/manager/memory-review-prompt.ts",
      [`+${promptLines[2]}`, `+${promptLines[3]}`, `+${promptLines[4]}`],
      { hunk: "@@ -3,0 +3,3 @@" },
    )
    expect(
      validateDiff(promptHunk, { readFileLine: (_file, ln) => promptLines[ln - 1] ?? "" }),
    ).toEqual([])

    const closingPackedCode = [
      "`)).toEqual([",
      '".bare:hover", ".multi:hover", ".none-media:hover", ".not-media:hover", ',
      '".any-hover:hover", ".or-comma:hover", ".or-kw:hover"])',
    ].join("")
    const closingSqlInterp = [
      "  AND (${t.handoffCodeHash} IS NULL OR (length(${t.handoffCodeHash}) = 64 ",
      "AND ${t.handoffCodeHash} NOT GLOB '*[^0-9a-f]*'))`,",
    ].join("")
    const closingWithSecondTpl = [
      "`) + computeVeryLongIntermediateExpression(alphaValue, betaValue, gammaValue, deltaValue, ",
      "epsilonValue, zetaValue) + `tail`",
    ].join("")
    const multilineInterpScript = [
      "  prefix ${run(\"const a = 1; const b = 2; const c = 3; const d = 4; ",
      'const e = 5; const f = 6; const g = 7; return a + b")}',
    ].join("")
    const multilineInterpCall = [
      "  computeVeryLongFunctionName(workspaceIdentifier, channelIdentifier, ",
      "messageSequenceNumber, previousAnchorValue, nextAnchorValue)",
    ].join("")
    const multilineInterpScriptCall = [
      '  run("const a = 1; const b = 2; const c = 3; const d = 4; ',
      'const e = 5; const f = 6; const g = 7; const h = 8; return a + b")',
    ].join("")
    const multilineInterpSafeStr = [
      '  "a long descriptive prose message inside a multiline template interpolation ',
      'that should stay exempt cleanly"',
    ].join("")
    const closingDiff = [
      fileDiff(
        "src/shared/src/db/schema.ts",
        [" const q = sql`", `+${closingSqlInterp}`],
        { hunk: "@@ -1,1 +1,2 @@" },
      ),
      fileDiff(
        "src/web/src/test/sample.test.ts",
        [" expect(parse(`body", `+${closingPackedCode}`],
        { hunk: "@@ -1,1 +1,2 @@" },
      ),
      fileDiff(
        "src/web/src/test/second-tpl.test.ts",
        [" const out = (`body", `+${closingWithSecondTpl}`],
        { hunk: "@@ -1,1 +1,2 @@" },
      ),
      fileDiff(
        "src/web/src/test/interp-script.test.ts",
        [" const out = `", `+${multilineInterpScript}`, " `"],
        { hunk: "@@ -1,2 +1,3 @@" },
      ),
      fileDiff(
        "src/web/src/test/open-tpl-multi.test.ts",
        [
          "+foo(); bar(); const s = `multiline",
          "+text`",
          "+const ok = `a; b",
          "+c`",
          "+foo(); `multiline",
          "+end`",
        ],
        { hunk: "@@ -1,0 +1,6 @@" },
      ),
      fileDiff(
        "src/web/src/test/regex-trailing-bracket.test.ts",
        [
          "+const m1 = /[\\`]/.exec(line)?.[0]",
          "+foo(); bar()",
          "+const m2 = /[/*]/.exec(line)?.[0]",
          "+baz(); qux()",
          '+const m3 = /["]/.exec(s)?.[0]; foo(); bar()',
          "+const m4 = /[\\];]/.exec(line)?.[0]",
          `+const m5 = /^(${Array.from({ length: 12 }, (_, i) => `tok_${i}_val`).join("|")})$/i.exec(line)?.[0]`,
        ],
        { hunk: "@@ -1,0 +1,7 @@" },
      ),
      fileDiff(
        "src/web/src/test/multiline-interp.test.ts",
        [
          " const s = `prefix ${",
          "+  (() => { a(); b() })()",
          `+${multilineInterpCall}`,
          `+${multilineInterpScriptCall}`,
          `+${multilineInterpSafeStr}`,
          "  /* comment",
          "+  end */ safeCall()",
          " }`",
        ],
        { hunk: "@@ -1,3 +1,8 @@" },
      ),
    ].join("\n")
    expect(validateDiff(closingDiff).map((v) => [v.file, v.line, v.rule])).toEqual([
      ["src/web/src/test/sample.test.ts", 2, "diff-horizontal-compression"],
      ["src/web/src/test/second-tpl.test.ts", 2, "diff-horizontal-compression"],
      ["src/web/src/test/interp-script.test.ts", 2, "diff-horizontal-compression"],
      ["src/web/src/test/open-tpl-multi.test.ts", 1, "diff-horizontal-compression"],
      ["src/web/src/test/open-tpl-multi.test.ts", 5, "diff-horizontal-compression"],
      ["src/web/src/test/regex-trailing-bracket.test.ts", 2, "diff-horizontal-compression"],
      ["src/web/src/test/regex-trailing-bracket.test.ts", 4, "diff-horizontal-compression"],
      ["src/web/src/test/regex-trailing-bracket.test.ts", 5, "diff-horizontal-compression"],
      ["src/web/src/test/multiline-interp.test.ts", 2, "diff-horizontal-compression"],
      ["src/web/src/test/multiline-interp.test.ts", 3, "diff-horizontal-compression"],
      ["src/web/src/test/multiline-interp.test.ts", 4, "diff-horizontal-compression"],
    ])

    const longTemplateProse = [
      "+Keep all troubleshooting guidance concise and readable even when a prompt paragraph ",
      "wraps past one hundred and twenty characters cleanly.",
    ].join("")
    const longTemplateScript = [
      "+$pat = '(?:^|[\\s=])' + [regex]::Escape($env:TOKEN); ",
      "$procs = Get-CimInstance Win32_Process; ",
      "foreach ($p in $procs) { Stop-Process $p.Id }; Write-Output $procs.Count",
    ].join("")
    const syntheticMultilineDiff = [
      fileDiff(
        "src/api/src/db/migrate.ts",
        [
          " const sql = `",
          "+DELETE FROM items WHERE expired = 1; INSERT INTO audit VALUES (1);",
          longTemplateProse,
          longTemplateScript,
          " `",
          " /*",
          "+  foo(); bar()",
          " */",
          "+baz(); qux()",
        ],
        { hunk: "@@ -1,4 +1,9 @@" },
      ),
    ].join("\n")
    expect(validateDiff(syntheticMultilineDiff).map((v) => [v.line, v.rule])).toEqual([
      [4, "diff-horizontal-compression"],
      [9, "diff-horizontal-compression"],
    ])

    const diff = [
      fileDiff("src/api/src/routes/foo.ts", [`+${loopPacked}`, `+${tryPacked}`, `+${typePacked}`]),
      fileDiff("src/daemon/src/cli/proxy-server-api.test.ts", [`+${r1Callback}`, `+${r1LongObj}`]),
    ].join("\n")
    expect(validateDiff(diff).map((v) => v.rule)).toEqual([
      "diff-horizontal-compression",
      "diff-horizontal-compression",
      "diff-horizontal-compression",
      "diff-horizontal-compression",
      "diff-horizontal-compression",
    ])
  })
})

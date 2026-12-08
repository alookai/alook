import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"
import {
  formatHygieneReport,
  isAllowlistedCjkPath,
  isBodyTemplateExemptAuthor,
  isSkippedDiffFile,
  validateDiff,
  validatePrBody,
  validatePrHygiene,
  validatePrTitle,
} from "./check-pr-hygiene.mjs"

const scriptPath = fileURLToPath(new URL("./check-pr-hygiene.mjs", import.meta.url))
const HAN_SAMPLE = "\u4f60\u597d"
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
    const placeholderBody = VALID_BODY.replace(
      "- Added PR hygiene validation script and workflow wiring.",
      "...",
    )
    expect(validatePrBody(placeholderBody).map((v) => v.rule)).toEqual(["pr-body-what-changed-placeholder"])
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
    expect(formatHygieneReport([])).toContain("PR hygiene check passed")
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

import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  ALL_LANGUAGES,
  ALL_LANGUAGES_JSON,
  GITHUB_PR_FILES_CAP,
  buildCanonicalSubsetMap,
  classifyPath,
  isValidLanguagesJson,
  readChangedPathsFromGit,
  resolveCodeqlLanguages,
  selectLanguagesForPaths,
  serializeLanguages,
} from "./select-codeql-languages.mjs"

const scriptPath = fileURLToPath(new URL("./select-codeql-languages.mjs", import.meta.url))

function git(cwd: string, args: string[]) {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "codeql-lang-selector-"))
  git(dir, ["init", "-b", "main"])
  writeFileSync(join(dir, "README.md"), "initial\n", "utf8")
  git(dir, ["add", "."])
  git(dir, ["commit", "-m", "initial"])
  return dir
}

describe("select-codeql-languages", () => {
  it("validates and serializes canonical sorted language lists", () => {
    expect(serializeLanguages(["rust", "actions", "rust"])).toBe('["actions","rust"]')
    expect(serializeLanguages([])).toBe("[]")
    expect(isValidLanguagesJson("[]")).toBe(true)
    expect(isValidLanguagesJson('["actions","rust"]')).toBe(true)
    expect(isValidLanguagesJson('["rust","actions"]')).toBe(false)
    expect(isValidLanguagesJson('["actions","actions"]')).toBe(false)
    expect(isValidLanguagesJson('["unknown"]')).toBe(false)
    expect(isValidLanguagesJson("[ ]")).toBe(false)
    expect(isValidLanguagesJson("{}")).toBe(false)
    expect(isValidLanguagesJson("123")).toBe(false)
    expect(isValidLanguagesJson('"rust"')).toBe(false)
    expect(isValidLanguagesJson("[bad")).toBe(false)
    expect(() => serializeLanguages(["unknown"])).toThrow()
    expect(Object.keys(buildCanonicalSubsetMap())).toHaveLength(31)
  })

  it("classifies each of the 5 CodeQL languages and shared inputs", () => {
    expect(classifyPath("src/web/src/app/page.tsx")).toEqual(["javascript-typescript"])
    expect(classifyPath("src/web/public/manifest.json")).toEqual(["javascript-typescript"])
    expect(classifyPath("src/web/public/analytics-events.html")).toEqual(["javascript-typescript"])
    expect(classifyPath("src/desktop/src-tauri/gen/apple/project.yml")).toEqual([
      "javascript-typescript",
    ])
    expect(classifyPath("pnpm-lock.yaml")).toEqual(["javascript-typescript"])
    expect(classifyPath("src/web/public/logo.svg")).toEqual(["javascript-typescript"])
    expect(classifyPath(".github/workflows/ci.yml")).toEqual(["actions", "javascript-typescript"])
    expect(classifyPath("custom/action.yaml")).toEqual(["actions", "javascript-typescript"])
    expect(classifyPath("src/desktop/src-tauri/src/lib.rs")).toEqual(["rust"])
    expect(classifyPath("src/desktop/src-tauri/build.rs")).toEqual(["c-cpp", "rust"])
    expect(classifyPath("src/desktop/src-tauri/tauri.conf.json")).toEqual([
      "javascript-typescript",
      "rust",
    ])
    expect(classifyPath("src/desktop/src-tauri/tauri.macos.conf.json")).toEqual([
      "javascript-typescript",
      "rust",
    ])
    expect(classifyPath("src/desktop/src-tauri/capabilities/desktop.json")).toEqual([
      "javascript-typescript",
      "rust",
    ])
    expect(classifyPath("src/desktop/src-tauri/Cargo.toml")).toEqual(["rust"])
    expect(classifyPath("src/desktop/src-tauri/Cargo.lock")).toEqual(["rust"])
    expect(classifyPath("rust-toolchain.toml")).toEqual(["rust"])
    expect(classifyPath("src/desktop/src-tauri/.cargo/config.toml")).toEqual(["rust"])
    expect(classifyPath("src/desktop/src-tauri/src/startup_log_ios.c")).toEqual(["c-cpp"])
    expect(classifyPath("src/desktop/src-tauri/gen/apple/Sources/main.mm")).toEqual(["c-cpp"])
    expect(classifyPath("scripts/ci/release/verify-android-bundle.py")).toEqual(["python"])
    expect(classifyPath("pyproject.toml")).toEqual(["python"])
    expect(classifyPath("requirements-dev.txt")).toEqual(["python"])
  })

  it("maps workflow/config/planner self-edits and unknown paths to all 5 languages", () => {
    expect(classifyPath(".github/workflows/codeql.yml")).toBe("all")
    expect(classifyPath(".github/codeql/codeql-config.yml")).toBe("all")
    expect(classifyPath(".github/actions/setup/action.yml")).toBe("all")
    expect(classifyPath("scripts/ci/runners/select-codeql-languages.mjs")).toBe("all")
    expect(classifyPath("scripts/ci/runners/repository-git.mjs")).toBe("all")
    expect(classifyPath("src/shared/migrations/0001.sql")).toBe("all")
    expect(classifyPath("Makefile")).toBe("all")
    expect(classifyPath(".gitignore")).toBe("all")
    expect(classifyPath("src/unknown.weirdext")).toBe("all")
    expect(classifyPath("")).toBe("all")
    expect(classifyPath("a\\b.ts")).toBe("all")
  })

  it("returns empty languages only for strictly safe documentation and media files", () => {
    const result = selectLanguagesForPaths([
      "README.md",
      "docs/guide.mdx",
      "notes.txt",
      "assets/hero.png",
      "assets/photo.webp",
      "assets/font.woff2",
      "src/web/src/styles/app.css",
    ])
    expect(result).toEqual({ languages: [], reason: "matched" })
  })

  it("always returns all 5 languages for non-pull_request events", () => {
    for (const eventName of ["push", "schedule", "workflow_dispatch", ""]) {
      expect(resolveCodeqlLanguages({ eventName }).languages).toEqual([...ALL_LANGUAGES])
    }
  })

  it("fails closed on truncated file lists, cap, and invalid expected counts", () => {
    expect(
      selectLanguagesForPaths(["a.ts"], { expectedChangedFiles: 2 })
    ).toEqual({ languages: [...ALL_LANGUAGES], reason: "truncated-file-list" })
    expect(
      selectLanguagesForPaths([], { expectedChangedFiles: 1 })
    ).toEqual({ languages: [...ALL_LANGUAGES], reason: "empty-diff-with-expected-files" })
    expect(
      selectLanguagesForPaths(["a.ts"], { expectedChangedFiles: GITHUB_PR_FILES_CAP })
    ).toEqual({ languages: [...ALL_LANGUAGES], reason: "pr-file-count-at-cap" })
    expect(
      selectLanguagesForPaths(["a.ts"], { expectedChangedFiles: "not-a-number" })
    ).toEqual({ languages: [...ALL_LANGUAGES], reason: "invalid-expected-count" })
    expect(
      selectLanguagesForPaths([], { expectedChangedFiles: 0 })
    ).toEqual({ languages: [], reason: "matched" })
    expect(
      selectLanguagesForPaths(["old.py", "new.rs"], { expectedChangedFiles: 1 })
    ).toEqual({ languages: ["python", "rust"], reason: "matched" })
  })

  it("fails closed when git rev-parse or git diff fails or emits warnings", () => {
    const failSpawn = () => ({ status: 1, stdout: "", stderr: "fatal: bad revision" })
    expect(readChangedPathsFromGit({ spawnSyncFn: failSpawn as unknown as typeof spawnSync }).ok).toBe(false)

    const warnSpawn = (_cmd: string, args: string[]) =>
      args[0] === "rev-parse"
        ? { status: 0, stdout: "abc\n", stderr: "" }
        : { status: 0, stdout: "a.ts\0", stderr: "warning: inexact rename detection was skipped" }
    expect(readChangedPathsFromGit({ spawnSyncFn: warnSpawn as unknown as typeof spawnSync }).ok).toBe(false)

    const unterminatedSpawn = (_cmd: string, args: string[]) =>
      args[0] === "rev-parse"
        ? { status: 0, stdout: "abc\n", stderr: "" }
        : { status: 0, stdout: "a.ts", stderr: "" }
    expect(
      readChangedPathsFromGit({ spawnSyncFn: unterminatedSpawn as unknown as typeof spawnSync }).ok
    ).toBe(false)
  })

  it("captures both paths on renames, handles deletions, and writes GITHUB_OUTPUT on a real merge commit", () => {
    const dir = createTempRepo()
    try {
      writeFileSync(join(dir, "legacy.py"), "print('hi')\n", "utf8")
      writeFileSync(join(dir, "obsolete.c"), "int main(void) { return 0; }\n", "utf8")
      git(dir, ["add", "."])
      git(dir, ["commit", "-m", "add base files"])

      git(dir, ["checkout", "-b", "pr-branch"])
      git(dir, ["mv", "legacy.py", "modern.rs"])
      git(dir, ["rm", "obsolete.c"])
      git(dir, ["commit", "-m", "rename py to rs and delete c"])

      git(dir, ["checkout", "main"])
      git(dir, ["merge", "--no-ff", "pr-branch", "-m", "merge pr"])

      const outputFile = join(dir, "github-output.txt")
      const res = spawnSync(process.execPath, [scriptPath], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: "pull_request",
          PR_CHANGED_FILES: "2",
          GITHUB_OUTPUT: outputFile,
        },
      })

      expect(res.status).toBe(0)
      expect(readFileSync(outputFile, "utf8")).toBe('languages=["c-cpp","python","rust"]\n')

      // Missing HEAD^2 on a non-merge commit fails closed to all 5 languages.
      git(dir, ["checkout", "pr-branch"])
      const fallbackOutput = join(dir, "github-output-fallback.txt")
      const fallbackRes = spawnSync(process.execPath, [scriptPath], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: "pull_request",
          PR_CHANGED_FILES: "2",
          GITHUB_OUTPUT: fallbackOutput,
        },
      })

      expect(fallbackRes.status).toBe(0)
      expect(readFileSync(fallbackOutput, "utf8")).toBe(`languages=${ALL_LANGUAGES_JSON}\n`)
      expect(fallbackRes.stderr).toContain("missing-merge-parent")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

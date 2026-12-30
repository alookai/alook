import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { expect, it } from "vitest"
import { workspacePackageRoots } from "../../workspace-packages.mjs"
import { isolatedRepositoryGitEnvironment } from "../runners/repository-git.mjs"

it("bumps the manifest cohort including Storybook while retaining independent packages and optional release triggers", () => {
  const repository = resolve(import.meta.dirname, "../../.."), root = mkdtempSync(resolve(tmpdir(), "alook-version-cohort-"))
  const write = (file: string, contents: string) => { const target = resolve(root, file); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, contents) }
  const read = (file: string) => readFileSync(resolve(root, file), "utf8")
  const roots = workspacePackageRoots(repository)
  const env = isolatedRepositoryGitEnvironment()
  expect(roots).toEqual(["src/shared", "src/sdk", "src/db-query-check", "src/ui-perf-check", "src/daemon", "src/daemon/agent-driver", "src/daemon/computer-driver", "src/web", "src/api", "src/email-worker", "src/ws-do", "src/page-host", "src/queue-worker", "src/release-host", "src/app", "src/desktop", "tests/utils", "src/storybook", "src/benchmark"])
  try {
    write("pnpm-workspace.yaml", readFileSync(resolve(repository, "pnpm-workspace.yaml"), "utf8"))
    for (const name of ["bump-version.mjs", "bump-version-lib.mjs", "workspace-packages.mjs"]) write(`scripts/${name}`, readFileSync(resolve(repository, "scripts", name), "utf8"))
    write("src/web/src/lib/changelog.json", "[]\n")
    for (const directory of [...roots, "src/videos/gtm"]) write(`${directory}/package.json`, JSON.stringify({ name: directory, version: directory === "src/shared" ? "0.1.9" : "0.0.2" }))
    write("src/desktop/src-tauri/tauri.conf.json", JSON.stringify({ version: "0.1.9" }))
    write(
      "src/desktop/src-tauri/gen/apple/project.yml",
      [
        "targets:",
        "  alook-desktop_iOS:",
        "    CFBundleShortVersionString: 0.1.9",
        "  AlookShareExtension:",
        "    CFBundleShortVersionString: 0.1.9",
        "  AlookNotificationServiceExtension:",
        "    CFBundleShortVersionString: 0.1.9",
        "  AlookLiveActivityExtension:",
        "    CFBundleShortVersionString: 0.1.9",
        "",
      ].join("\n"),
    )
    write("src/desktop/src-tauri/Cargo.toml", '[package]\nname = "alook-desktop"\nversion = "0.1.9"\n')
    write("src/desktop/src-tauri/Cargo.lock", '[[package]]\nname = "alook-desktop"\nversion = "0.1.9"\n')
    write("src/desktop/.deploy-version", "keep-desktop\n")
    write("src/desktop/.deploy-version-mobile", "keep-mobile\n")
    write("src/web/wrangler.toml", 'name = "alook-web"\n')
    write("src/api/wrangler.toml", '[vars]\nMIN_CLI_VERSION = "0.0.1"\n')
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" })
    git("init", "--quiet")
    git("config", "user.name", "Version fixture")
    git("config", "user.email", "fixture@example.test")
    git("config", "commit.gpgsign", "false")
    const bumpScript = resolve(root, "scripts/bump-version.mjs")
    const firstArgs = [
      bumpScript,
      "--notes",
      "# Cohort release\n- Bumped workspace cohort.",
      "--date",
      "2026-12-16",
    ]
    execFileSync(process.execPath, firstArgs, { cwd: root, env, stdio: "pipe", timeout: 15_000 })
    const independent = ["tests/utils", "src/benchmark", "src/release-host"]
    for (const directory of roots) {
      expect(JSON.parse(read(`${directory}/package.json`)).version).toBe(
        independent.includes(directory) ? "0.0.2" : "26.12.1601",
      )
    }
    for (const directory of ["src/videos/gtm"]) {
      expect(JSON.parse(read(`${directory}/package.json`)).version).toBe("0.0.2")
    }
    const deployDirs = ["src/web", "src/api", "src/email-worker", "src/ws-do", "src/queue-worker"]
    for (const directory of deployDirs) {
      expect(read(`${directory}/.deploy-version`)).toBe("26.12.1601\n")
    }
    expect(existsSync(resolve(root, "src/release-host/.deploy-version"))).toBe(false)
    expect(JSON.parse(read("src/desktop/src-tauri/tauri.conf.json")).version).toBe("26.12.1601")
    expect(
      read("src/desktop/src-tauri/gen/apple/project.yml").match(
        /CFBundleShortVersionString: 26\.12\.1601/g,
      ),
    ).toHaveLength(4)
    expect(read("src/desktop/.deploy-version")).toBe("keep-desktop\n")
    expect(read("src/desktop/.deploy-version-mobile")).toBe("keep-mobile\n")
    expect(read("src/web/wrangler.toml")).toBe('name = "alook-web"\n')
    expect(read("src/api/wrangler.toml")).toContain('MIN_CLI_VERSION = "0.0.1"')
    expect(JSON.parse(read("src/web/src/lib/changelog.json"))[0]).toMatchObject({
      version: "v26.12.1601",
      date: "2026-12-16",
      summary: "Cohort release",
      highlights: ["Bumped workspace cohort."],
    })
    expect(git("log", "-1", "--format=%s").toString().trim()).toBe("release: v26.12.1601")
    const secondArgs = [
      bumpScript,
      "--min-cli",
      "--notes",
      "# CLI release\n- Raised minimum CLI version.",
      "--date",
      "2026-12-17",
    ]
    execFileSync(process.execPath, secondArgs, { cwd: root, env, stdio: "pipe", timeout: 15_000 })
    expect(read("src/web/wrangler.toml")).toBe('name = "alook-web"\n')
    expect(read("src/api/wrangler.toml")).toContain('MIN_CLI_VERSION = "26.12.1701"')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

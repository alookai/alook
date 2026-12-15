import { describe, expect, it, vi } from "vitest"
import {
  fetchGitHubRepoManifest,
  parseCargoToml,
  parseGitHubRepoRef,
  parseGoMod,
  parseLocalManifest,
  parsePackageJson,
  parsePyprojectToml,
} from "./repo-manifest-parser"

describe("repo-manifest-parser", () => {
  it("validates GitHub owner/repo strings and rejects non-GitHub URLs or traversal", () => {
    expect(parseGitHubRepoRef("alookai/alook")).toEqual({ owner: "alookai", repo: "alook" })
    expect(parseGitHubRepoRef("https://github.com/vercel/next.js.git")).toEqual({ owner: "vercel", repo: "next.js" })
    expect(parseGitHubRepoRef("https://github.com/org/repo/tree/main/apps/web")).toEqual({ owner: "org", repo: "repo" })
    expect(parseGitHubRepoRef("https://evil.example/org/repo")).toBeNull()
    expect(parseGitHubRepoRef("../etc/passwd")).toBeNull()
    expect(parseGitHubRepoRef("only-one-segment")).toBeNull()
  })

  it("parses package.json with pnpm monorepo, frameworks, scripts, and protected paths", () => {
    const parsed = parsePackageJson(
      JSON.stringify({
        name: "@acme/platform",
        packageManager: "pnpm@10.33.0",
        scripts: {
          dev: "next dev",
          build: "next build",
          test: "vitest run",
          typecheck: "tsc --noEmit",
          lint: "oxlint",
        },
        dependencies: { next: "16.0.0", react: "19.0.0", "drizzle-orm": "0.40.0" },
        devDependencies: { vitest: "5.0.0", tailwindcss: "4.0.0" },
      }),
      { hasPnpmWorkspace: true, sourceLabel: "acme/platform" },
    )

    expect(parsed).toMatchObject({
      sourceLabel: "acme/platform",
      projectName: "platform",
      stack: "fullstack-monorepo",
      packageManager: "pnpm",
      installCommand: "pnpm install --frozen-lockfile",
      buildCommand: "pnpm build",
      testCommand: "pnpm test",
      lintCommand: "pnpm typecheck && pnpm lint",
      isMonorepo: true,
    })
    expect(parsed?.frameworks).toEqual(expect.arrayContaining(["Next.js", "React", "Vitest", "Tailwind", "Drizzle"]))
    expect(parsed?.doNotTouch).toEqual(expect.arrayContaining([".next/", "dist/", "migrations/"]))
  })

  it("parses pyproject.toml with uv, FastAPI, Pytest, Ruff, Mypy, and Alembic", () => {
    const parsed = parsePyprojectToml(`
[project]
name = "billing-api"
dependencies = ["fastapi", "pydantic", "alembic"]

[tool.uv]
dev-dependencies = ["pytest", "ruff", "mypy"]
`)
    expect(parsed).toMatchObject({
      projectName: "billing-api",
      stack: "python-fastapi",
      packageManager: "uv",
      installCommand: "uv sync --frozen",
      testCommand: "uv run pytest",
      lintCommand: "uv run ruff check . && uv run mypy .",
    })
    expect(parsed?.frameworks).toEqual(expect.arrayContaining(["FastAPI", "Pytest", "Ruff", "Mypy", "Alembic"]))
    expect(parsed?.doNotTouch).toContain("alembic/versions/")
  })

  it("parses Cargo.toml workspace and go.mod manifests", () => {
    const cargo = parseCargoToml(`
[workspace]
members = ["crates/*"]
[package]
name = "edge-proxy"
[dependencies]
tokio = "1"
sqlx = "0.8"
`)
    expect(cargo).toMatchObject({
      projectName: "edge-proxy",
      stack: "rust",
      packageManager: "cargo",
      testCommand: "cargo test --workspace",
      isMonorepo: true,
    })
    expect(cargo?.doNotTouch).toEqual(expect.arrayContaining(["target/", "migrations/"]))

    const gomod = parseGoMod(`module github.com/acme/ledger\n\nrequire github.com/gin-gonic/gin v1.10.0\n`)
    expect(gomod).toMatchObject({
      projectName: "ledger",
      stack: "go-service",
      packageManager: "go",
      testCommand: "go test -race ./...",
    })
    expect(gomod?.frameworks).toContain("Gin")
  })

  it("auto-detects pasted local manifests with or without filenames", () => {
    expect(parseLocalManifest("", '{"name":"demo","scripts":{"test":"vitest"}}')?.projectName).toBe("demo")
    expect(parseLocalManifest("Cargo.toml", '[package]\nname = "cli"\n')?.stack).toBe("rust")
    expect(parseLocalManifest("unknown.txt", "not a manifest")).toBeNull()
  })

  it("fetches public GitHub repo manifests and handles 404 / 403 rate limits gracefully", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const href = String(url)
      if (href.endsWith("/repos/acme/web")) return new Response("{}", { status: 200 })
      if (href.endsWith("/contents/package.json")) {
        return new Response(JSON.stringify({ name: "acme-web", packageManager: "pnpm@10", scripts: { test: "vitest", build: "next build" }, dependencies: { next: "16" } }), { status: 200 })
      }
      return new Response("", { status: 404 })
    }) as unknown as typeof fetch

    const ok = await fetchGitHubRepoManifest("https://github.com/acme/web", mockFetch)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.data.sourceLabel).toBe("acme/web")
      expect(ok.data.packageManager).toBe("pnpm")
    }

    const rateLimited = await fetchGitHubRepoManifest(
      "acme/web",
      vi.fn(async () => new Response("", { status: 403 })) as unknown as typeof fetch,
    )
    expect(rateLimited.ok).toBe(false)
    if (!rateLimited.ok) expect(rateLimited.error).toContain("rate limit")

    const notFound = await fetchGitHubRepoManifest(
      "acme/missing",
      vi.fn(async () => new Response("", { status: 404 })) as unknown as typeof fetch,
    )
    expect(notFound.ok).toBe(false)
    if (!notFound.ok) expect(notFound.error).toContain("not found")
  })
})

import type { TechStackId } from "./agents-md-generator"

export type ParsedRepoManifest = {
  sourceLabel: string
  projectName?: string
  stack: TechStackId
  packageManager: string
  installCommand: string
  devCommand: string
  buildCommand: string
  testCommand: string
  lintCommand: string
  isMonorepo: boolean
  frameworks: readonly string[]
  doNotTouch: readonly string[]
}

const GITHUB_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const PM_INSTALL: Record<string, string> = {
  pnpm: "pnpm install --frozen-lockfile",
  yarn: "yarn install --frozen-lockfile",
  bun: "bun install --frozen-lockfile",
  npm: "npm ci",
}

function pmRun(pm: string, script: string): string {
  if (pm === "pnpm" || pm === "yarn") return `${pm} ${script}`
  if (pm === "bun") return `bun run ${script}`
  return script === "test" ? "npm test" : `npm run ${script}`
}

function detectTokens(text: string, pairs: readonly (readonly [string, string])[]): string[] {
  const lower = text.toLowerCase()
  const out: string[] = []
  for (const [token, label] of pairs) {
    if (lower.includes(token) && !out.includes(label)) out.push(label)
  }
  return out
}

function extractTomlName(raw: string, section: string): string | undefined {
  const block = raw.match(new RegExp(`\\[${section.replace(".", "\\.")}\\][\\s\\S]*?(?:\\n\\[|$)`))?.[0]
  return block?.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1]
}

export function parseGitHubRepoRef(input: string): { owner: string; repo: string } | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  let path = trimmed
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return null
      path = url.pathname.replace(/^\/+/, "")
    } catch {
      return null
    }
  } else if (trimmed.includes("://") || trimmed.startsWith("/")) {
    return null
  }
  const parts = path.split("/").filter(Boolean)
  if (parts.length < 2) return null
  const [owner, rawRepo] = parts
  const repo = rawRepo.replace(/\.git$/i, "")
  if (!GITHUB_SEG_RE.test(owner) || !GITHUB_SEG_RE.test(repo) || owner.includes("..") || repo.includes("..")) return null
  return { owner, repo }
}

export function parsePackageJson(raw: string, opts: { hasPnpmWorkspace?: boolean; sourceLabel?: string } = {}): ParsedRepoManifest | null {
  let pkg: Record<string, unknown>
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    pkg = parsed as Record<string, unknown>
  } catch {
    return null
  }
  const scripts = pkg.scripts && typeof pkg.scripts === "object" ? (pkg.scripts as Record<string, unknown>) : {}
  const deps = {
    ...(pkg.dependencies && typeof pkg.dependencies === "object" ? (pkg.dependencies as Record<string, unknown>) : {}),
    ...(pkg.devDependencies && typeof pkg.devDependencies === "object" ? (pkg.devDependencies as Record<string, unknown>) : {}),
  }
  const hasDep = (k: string) => Object.prototype.hasOwnProperty.call(deps, k)
  const hasScript = (k: string) => typeof scripts[k] === "string" && (scripts[k] as string).trim().length > 0
  const pmField = typeof pkg.packageManager === "string" ? pkg.packageManager.toLowerCase() : ""
  const packageManager = pmField.startsWith("pnpm") || opts.hasPnpmWorkspace ? "pnpm" : pmField.startsWith("yarn") ? "yarn" : pmField.startsWith("bun") ? "bun" : "npm"
  const isMonorepo = Boolean(opts.hasPnpmWorkspace || pkg.workspaces || hasDep("turbo") || hasDep("nx"))
  const frameworks: string[] = []
  for (const [dep, label] of [["next", "Next.js"], ["react", "React"], ["vite", "Vite"], ["vitest", "Vitest"], ["jest", "Jest"], ["@playwright/test", "Playwright"], ["tailwindcss", "Tailwind"], ["drizzle-orm", "Drizzle"], ["prisma", "Prisma"], ["@prisma/client", "Prisma"], ["turbo", "Turborepo"]] as const) {
    if (hasDep(dep) && !frameworks.includes(label)) frameworks.push(label)
  }
  const testScript = hasScript("test") ? "test" : hasScript("test:unit") ? "test:unit" : null
  const devScript = hasScript("dev") ? "dev" : hasScript("start") ? "start" : null
  const buildScript = hasScript("build") ? "build" : null
  const lintParts = [
    hasScript("typecheck") ? pmRun(packageManager, "typecheck") : hasScript("check-types") ? pmRun(packageManager, "check-types") : null,
    hasScript("lint") ? pmRun(packageManager, "lint") : null,
  ].filter((x): x is string => Boolean(x))
  const doNotTouch = [hasDep("next") ? ".next/" : null, buildScript || hasDep("vite") ? "dist/" : null, hasDep("drizzle-orm") ? "migrations/" : null, hasDep("prisma") || hasDep("@prisma/client") ? "prisma/migrations/" : null].filter((x): x is string => Boolean(x))

  return {
    sourceLabel: opts.sourceLabel ?? "package.json",
    projectName: typeof pkg.name === "string" ? pkg.name.replace(/^@[^/]+\//, "") : undefined,
    stack: isMonorepo ? "fullstack-monorepo" : "nextjs-ts",
    packageManager,
    installCommand: PM_INSTALL[packageManager],
    devCommand: pmRun(packageManager, devScript ?? "dev"),
    buildCommand: pmRun(packageManager, buildScript ?? "build"),
    testCommand: testScript ? pmRun(packageManager, testScript) : hasDep("vitest") ? `${packageManager === "npm" ? "npx" : `${packageManager} exec`} vitest run` : pmRun(packageManager, "test"),
    lintCommand: lintParts.length > 0 ? lintParts.join(" && ") : pmRun(packageManager, "lint"),
    isMonorepo,
    frameworks,
    doNotTouch,
  }
}

export function parsePyprojectToml(raw: string, sourceLabel = "pyproject.toml"): ParsedRepoManifest | null {
  if (!/^\s*\[(project|tool\.poetry|build-system)\]/m.test(raw)) return null
  const lower = raw.toLowerCase()
  const packageManager = /\[tool\.uv\]|\buv\b/.test(lower) ? "uv" : /\[tool\.poetry\]/.test(lower) ? "poetry" : "pip"
  const run = packageManager === "uv" ? "uv run " : packageManager === "poetry" ? "poetry run " : ""
  const lintParts = [lower.includes("ruff") ? `${run}ruff check .` : null, lower.includes("mypy") ? `${run}mypy .` : null].filter((x): x is string => Boolean(x))
  return {
    sourceLabel,
    projectName: extractTomlName(raw, "project") ?? extractTomlName(raw, "tool.poetry"),
    stack: "python-fastapi",
    packageManager,
    installCommand: packageManager === "uv" ? "uv sync --frozen" : packageManager === "poetry" ? "poetry install" : "pip install -e .[dev]",
    devCommand: lower.includes("fastapi") ? `${run}fastapi dev` : `${run}python -m app`,
    buildCommand: packageManager === "pip" ? "python -m build" : `${packageManager} build`,
    testCommand: `${run}pytest`,
    lintCommand: lintParts.length > 0 ? lintParts.join(" && ") : `${run}ruff check .`,
    isMonorepo: /\[tool\.uv\.workspace\]/.test(lower),
    frameworks: detectTokens(raw, [["fastapi", "FastAPI"], ["django", "Django"], ["flask", "Flask"], ["pytest", "Pytest"], ["ruff", "Ruff"], ["mypy", "Mypy"], ["pydantic", "Pydantic"], ["sqlalchemy", "SQLAlchemy"], ["alembic", "Alembic"]]),
    doNotTouch: lower.includes("alembic") ? ["alembic/versions/", ".venv/", "dist/"] : [".venv/", "dist/"],
  }
}

export function parseCargoToml(raw: string, sourceLabel = "Cargo.toml"): ParsedRepoManifest | null {
  if (!/^\s*\[(package|workspace)\]/m.test(raw)) return null
  const isMonorepo = /^\s*\[workspace\]/m.test(raw)
  const ws = isMonorepo ? " --workspace" : ""
  return {
    sourceLabel,
    projectName: extractTomlName(raw, "package"),
    stack: "rust",
    packageManager: "cargo",
    installCommand: "cargo fetch --locked",
    devCommand: "cargo run",
    buildCommand: `cargo build${ws}`,
    testCommand: `cargo test${ws}`,
    lintCommand: `cargo clippy${ws} --all-targets -- -D warnings && cargo fmt --check`,
    isMonorepo,
    frameworks: detectTokens(raw, [["tokio", "Tokio"], ["axum", "Axum"], ["actix", "Actix"], ["serde", "Serde"], ["sqlx", "SQLx"], ["clap", "Clap"]]),
    doNotTouch: raw.toLowerCase().includes("sqlx") ? ["target/", "migrations/"] : ["target/"],
  }
}

export function parseGoMod(raw: string, sourceLabel = "go.mod"): ParsedRepoManifest | null {
  const modMatch = raw.match(/^\s*module\s+([^\s]+)/m)
  if (!modMatch) return null
  const projectName = modMatch[1].replace(/^["']|["']$/g, "").split("/").filter(Boolean).pop()
  return {
    sourceLabel,
    projectName,
    stack: "go-service",
    packageManager: "go",
    installCommand: "go mod download",
    devCommand: "go run ./...",
    buildCommand: "go build ./...",
    testCommand: "go test -race ./...",
    lintCommand: "golangci-lint run && go vet ./...",
    isMonorepo: false,
    frameworks: detectTokens(raw, [["gin-gonic/gin", "Gin"], ["labstack/echo", "Echo"], ["gofiber/fiber", "Fiber"], ["go-chi/chi", "Chi"], ["gorm.io/gorm", "GORM"], ["jackc/pgx", "pgx"], ["sqlc", "sqlc"]]),
    doNotTouch: raw.toLowerCase().includes("sqlc") ? ["vendor/", "db/sqlc/"] : ["vendor/"],
  }
}

export function parseLocalManifest(filename: string, raw: string): ParsedRepoManifest | null {
  const base = filename.trim().split(/[/\\]/).pop()?.toLowerCase() ?? ""
  if (base === "package.json") return parsePackageJson(raw, { sourceLabel: "package.json" })
  if (base === "pyproject.toml") return parsePyprojectToml(raw, "pyproject.toml")
  if (base === "cargo.toml") return parseCargoToml(raw, "Cargo.toml")
  if (base === "go.mod") return parseGoMod(raw, "go.mod")
  const trimmed = raw.trim()
  if (trimmed.startsWith("{")) return parsePackageJson(raw, { sourceLabel: filename || "pasted package.json" })
  if (/^\s*\[(package|workspace)\]/m.test(trimmed)) return parseCargoToml(raw, filename || "pasted Cargo.toml")
  if (/^\s*module\s+\S+/m.test(trimmed)) return parseGoMod(raw, filename || "pasted go.mod")
  if (/^\s*\[(project|tool\.poetry|build-system)\]/m.test(trimmed)) return parsePyprojectToml(raw, filename || "pasted pyproject.toml")
  return null
}

async function fetchRawFile(owner: string, repo: string, path: string, fetchImpl: typeof fetch): Promise<string | null> {
  const res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, { headers: { Accept: "application/vnd.github.raw+json" } })
  return res.ok ? res.text() : null
}

export async function fetchGitHubRepoManifest(
  input: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; data: ParsedRepoManifest } | { ok: false; error: string }> {
  const ref = parseGitHubRepoRef(input)
  if (!ref) return { ok: false, error: "Enter a public GitHub repo like owner/repo or https://github.com/owner/repo." }
  try {
    const repoRes = await fetchImpl(`https://api.github.com/repos/${ref.owner}/${ref.repo}`, { headers: { Accept: "application/vnd.github+json" } })
    if (repoRes.status === 404) return { ok: false, error: `Repository ${ref.owner}/${ref.repo} was not found or is private.` }
    if (repoRes.status === 403 || repoRes.status === 429) return { ok: false, error: "GitHub API rate limit reached. Drop or paste your local manifest file instead." }
    if (!repoRes.ok) return { ok: false, error: `GitHub API returned HTTP ${repoRes.status}. Try importing a local manifest file.` }

    const [pkgText, pnpmWsText, pyText, cargoText, goText] = await Promise.all([
      fetchRawFile(ref.owner, ref.repo, "package.json", fetchImpl),
      fetchRawFile(ref.owner, ref.repo, "pnpm-workspace.yaml", fetchImpl),
      fetchRawFile(ref.owner, ref.repo, "pyproject.toml", fetchImpl),
      fetchRawFile(ref.owner, ref.repo, "Cargo.toml", fetchImpl),
      fetchRawFile(ref.owner, ref.repo, "go.mod", fetchImpl),
    ])
    const sourceLabel = `${ref.owner}/${ref.repo}`
    const parsed =
      (pkgText ? parsePackageJson(pkgText, { hasPnpmWorkspace: pnpmWsText !== null, sourceLabel }) : null) ??
      (pyText ? parsePyprojectToml(pyText, sourceLabel) : null) ??
      (cargoText ? parseCargoToml(cargoText, sourceLabel) : null) ??
      (goText ? parseGoMod(goText, sourceLabel) : null)
    if (!parsed) return { ok: false, error: `No root package.json, pyproject.toml, Cargo.toml, or go.mod found in ${sourceLabel}.` }
    return { ok: true, data: { ...parsed, projectName: parsed.projectName || ref.repo } }
  } catch {
    return { ok: false, error: "Couldn't reach GitHub from your browser. Drop or paste a local manifest file instead." }
  }
}

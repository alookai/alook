#!/usr/bin/env bun
/**
 * Bundle script — run in CI before `npm publish` of @alook/app.
 * Builds web (Next.js static export + pre-bundled edge Worker), api, email-worker,
 * ws-do, and queue-worker into pre-compiled bundles that can run with
 * `wrangler dev --local` without needing source code or node_modules.
 */
import { SELF_HOSTED_SERVICES } from "../src/lib/service-topology.js";
import { execFileSync, execSync } from "child_process";
import { cpSync, rmSync, mkdirSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { tmpdir } from "os";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const scriptPath = fileURLToPath(import.meta.url);
const appRoot = join(__dirname, "..");
const monoRoot = join(appRoot, "..", "..");
const bundledDir = join(appRoot, "bundled");
const require = createRequire(import.meta.url);

export const TRIMMED_MARKETING_ROUTES = [
  "agents",
  "ai-team-chat",
  "brand-visual",
  "changelog",
  "chatgpt-group-chat",
  "claude-group-chat",
  "compare",
  "contact",
  "discord-alternative",
  "ja",
  "ko",
  "multiplayer-ai",
  "pricing",
  "privacy",
  "security",
  "slack-alternative",
  "solutions",
  "terms",
  "tools",
  "zh-cn",
  "zh-tw",
] as const;

export const TRIMMED_MARKETING_PATHS = [
  "social",
  "index.md",
  "robots.txt",
  "analytics-events.html",
  "9e13112945a2377d2cc34382b88296d3.txt",
] as const;

function wranglerBin(): string {
  return join(dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
}

function run(cmd: string, cwd: string): void {
  console.log(`[bundle] ${cmd}`);
  execSync(cmd, { cwd, stdio: "inherit" });
}

export function trimMarketingAssets(webOutDir: string): void {
  for (const route of TRIMMED_MARKETING_ROUTES) {
    for (const candidate of [route, `${route}.html`, `${route}.txt`, `${route}.md`]) {
      rmSync(join(webOutDir, candidate), { recursive: true, force: true });
    }
  }
  for (const rel of TRIMMED_MARKETING_PATHS) {
    rmSync(join(webOutDir, rel), { recursive: true, force: true });
  }
}

function bundleWebWorker(webSrc: string, webDest: string): void {
  execFileSync(process.execPath, [join(webSrc, "scripts", "ensure-paraglide.mjs")], {
    cwd: webSrc,
    stdio: "inherit",
  });
  const scratchDir = mkdtempSync(join(tmpdir(), "alook-web-worker-bundle-"));
  try {
    console.log("[bundle] Pre-bundling web custom-worker.ts via Wrangler dry-run");
    execFileSync(
      process.execPath,
      [
        wranglerBin(),
        "deploy",
        "--dry-run",
        "--outdir",
        scratchDir,
        "--config",
        join(webSrc, "wrangler.toml"),
      ],
      {
        cwd: webSrc,
        stdio: "inherit",
        env: { ...process.env, CI: "true", BROWSER: "false" },
      },
    );
    const compiledEntry = join(scratchDir, "custom-worker.js");
    if (!existsSync(compiledEntry)) {
      throw new Error(`Web worker dry-run did not produce ${compiledEntry}`);
    }
    cpSync(compiledEntry, join(webDest, "index.js"));
    for (const entry of readdirSync(scratchDir)) {
      if (entry === "custom-worker.js" || entry === "README.md") continue;
      cpSync(join(scratchDir, entry), join(webDest, entry), { recursive: true });
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export function runBundle(): void {
  if (existsSync(bundledDir)) {
    rmSync(bundledDir, { recursive: true });
  }

  const webSrc = join(monoRoot, "src", "web");
  const reuseWebBuild = process.env.ALOOK_BUNDLE_REUSE_WEB_OPEN_NEXT === "1";
  if (reuseWebBuild) {
    const prebuiltEntry = join(webSrc, "out", "index.html");
    if (!existsSync(prebuiltEntry)) {
      throw new Error(`ALOOK_BUNDLE_REUSE_WEB_OPEN_NEXT=1 requires prebuilt ${prebuiltEntry}`);
    }
    console.log("\n=== Reusing prebuilt Web (out) + building auxiliary workers ===\n");
    run(
      "node ../../scripts/ci/runners/run-turbo.mjs run @alook/api#build @alook/email-worker#build @alook/ws-do#build @alook/queue-worker#build",
      appRoot,
    );
  } else {
    console.log("\n=== Building Web (static export) + auxiliary workers ===\n");
    run(
      "node ../../scripts/ci/runners/run-turbo.mjs run @alook/web#build @alook/api#build @alook/email-worker#build @alook/ws-do#build @alook/queue-worker#build",
      appRoot,
    );
  }

  const webDest = join(bundledDir, "web");
  mkdirSync(webDest, { recursive: true });
  const webOutDest = join(webDest, "out");
  cpSync(join(webSrc, "out"), webOutDest, { recursive: true });
  trimMarketingAssets(webOutDest);

  const rawWebWranglerToml = readFileSync(join(webSrc, "wrangler.toml"), "utf8");
  if (!rawWebWranglerToml.includes('main = "custom-worker.ts"')) {
    throw new Error('Expected src/web/wrangler.toml to declare main = "custom-worker.ts"');
  }
  const webWranglerToml = rawWebWranglerToml.replace('main = "custom-worker.ts"', 'main = "index.js"');
  writeFileSync(join(webDest, "wrangler.toml"), webWranglerToml);
  writeFileSync(join(webDest, "package.json"), JSON.stringify({ type: "module" }, null, 2) + "\n");
  bundleWebWorker(webSrc, webDest);

  for (const service of SELF_HOSTED_SERVICES) {
    if (service.key === "web") continue;
    console.log(`\n=== Building ${service.label} ===\n`);
    const source = join(monoRoot, "src", service.directory);
    const destination = join(bundledDir, service.directory);
    mkdirSync(destination, { recursive: true });
    cpSync(join(source, "dist", "index.js"), join(destination, "index.js"));
    let wranglerToml = readFileSync(join(source, "wrangler.toml"), "utf8").replace(
      'main = "src/index.ts"',
      'main = "index.js"',
    );
    if (service.key === "api") {
      wranglerToml = wranglerToml.replaceAll(
        'migrations_dir = "../web/migrations"',
        'migrations_dir = "migrations"',
      );
      cpSync(join(webSrc, "migrations"), join(destination, "migrations"), { recursive: true });
    }
    writeFileSync(join(destination, "wrangler.toml"), wranglerToml);
  }

  console.log("\n✓ Bundle complete at:", bundledDir);
  console.log("  Contents:", readdirSync(bundledDir).join(", "));
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  runBundle();
}

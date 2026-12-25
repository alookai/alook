#!/usr/bin/env bun
/**
 * Bundle script — run in CI before `npm publish` of @alook/app.
 * Builds web (Next.js static export + thin edge Worker), api, email-worker,
 * ws-do, and queue-worker into pre-compiled bundles that can run with
 * `wrangler dev --local` without needing source code or node_modules.
 */
import { SELF_HOSTED_SERVICES } from "../src/lib/service-topology.js";
import { execSync } from "child_process";
import { cpSync, rmSync, mkdirSync, existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = join(__dirname, "..");
const monoRoot = join(appRoot, "..", "..");
const bundledDir = join(appRoot, "bundled");

const WEB_WORKER_RUNTIME_FILES = [
  "src/lib/worker-runtime.ts",
  "src/lib/media-edge.ts",
  "src/lib/blog-worker-client.ts",
  "src/lib/blog-discovery-manifest.ts",
  "src/lib/root-sitemap.ts",
  "src/lib/root-llms.ts",
  "src/lib/agents.ts",
  "src/lib/changelog.ts",
  "src/lib/changelog.json",
  "src/lib/compare.ts",
  "src/lib/compare-workspace-pages.ts",
  "src/lib/step-guides.ts",
  "src/lib/usecases.ts",
  "src/lib/brand-copy.ts",
  "src/lib/discord-invite.ts",
  "src/lib/community/navigation/application-route.ts",
  "src/lib/community/navigation/community-route.ts",
] as const;

const WEB_SHARED_RUNTIME = [
  ["@alook/shared/constants/community", "src/constants/community.ts"],
  ["@alook/shared/media-edge-url", "src/community/media-edge-url.ts"],
  ["@alook/shared/media-edge-token", "src/community/media-edge-token.ts"],
] as const;

function run(cmd: string, cwd: string) {
  console.log(`[bundle] ${cmd}`);
  execSync(cmd, { cwd, stdio: "inherit" });
}

if (existsSync(bundledDir)) rmSync(bundledDir, { recursive: true });

const webSrc = join(monoRoot, "src", "web");
const reuseWebBuild = process.env.ALOOK_BUNDLE_REUSE_WEB_OPEN_NEXT === "1";
if (reuseWebBuild) {
  const prebuiltEntry = join(webSrc, "out", "index.html");
  if (!existsSync(prebuiltEntry)) {
    throw new Error(`ALOOK_BUNDLE_REUSE_WEB_OPEN_NEXT=1 requires prebuilt ${prebuiltEntry}`);
  }
  console.log("\n=== Reusing prebuilt Web (out) + building auxiliary workers ===\n");
  run("node ../../scripts/ci/runners/run-turbo.mjs run @alook/api#build @alook/email-worker#build @alook/ws-do#build @alook/queue-worker#build", appRoot);
} else {
  console.log("\n=== Building Web (static export) + auxiliary workers ===\n");
  run("node ../../scripts/ci/runners/run-turbo.mjs run @alook/web#build @alook/api#build @alook/email-worker#build @alook/ws-do#build @alook/queue-worker#build", appRoot);
}

const webDest = join(bundledDir, "web");
mkdirSync(webDest, { recursive: true });
cpSync(join(webSrc, "out"), join(webDest, "out"), { recursive: true });
cpSync(join(webSrc, "wrangler.toml"), join(webDest, "wrangler.toml"));
writeFileSync(join(webDest, "package.json"), JSON.stringify({ type: "module" }, null, 2) + "\n");
cpSync(join(webSrc, "custom-worker.ts"), join(webDest, "custom-worker.ts"));
for (const runtimeFile of WEB_WORKER_RUNTIME_FILES) {
  const target = join(webDest, runtimeFile);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(webSrc, runtimeFile), target);
}
const sharedPaths: Record<string, string[]> = {};
for (const [specifier, rel] of WEB_SHARED_RUNTIME) {
  const target = join(webDest, "shared-runtime", rel);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(monoRoot, "src", "shared", rel), target);
  sharedPaths[specifier] = [`./shared-runtime/${rel}`];
}
writeFileSync(join(webDest, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: sharedPaths } }, null, 2) + "\n");

for (const service of SELF_HOSTED_SERVICES) {
  if (service.key === "web") continue;
  console.log(`\n=== Building ${service.label} ===\n`);
  const source = join(monoRoot, "src", service.directory);
  const destination = join(bundledDir, service.directory);
  mkdirSync(destination, { recursive: true });
  cpSync(join(source, "dist", "index.js"), join(destination, "index.js"));
  let wranglerToml = readFileSync(join(source, "wrangler.toml"), "utf8").replace('main = "src/index.ts"', 'main = "index.js"');
  if (service.key === "api") {
    wranglerToml = wranglerToml.replaceAll('migrations_dir = "../web/migrations"', 'migrations_dir = "migrations"');
    cpSync(join(webSrc, "migrations"), join(destination, "migrations"), { recursive: true });
  }
  writeFileSync(join(destination, "wrangler.toml"), wranglerToml);
}

console.log("\n✓ Bundle complete at:", bundledDir);
console.log("  Contents:", readdirSync(bundledDir).join(", "));

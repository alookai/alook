#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { workspacePackageRoots } from "./workspace-packages.mjs";
import {
  CHANGELOG_RELATIVE_PATH,
  CHANGELOG_SUMMARY_RELATIVE_PATH,
  buildChangelogSummaryEntries,
  formatBumpUsage,
  formatChangelogJson,
  formatDryRunSummary,
  planBumpRelease,
} from "./bump-version-lib.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const INDEPENDENT_VERSION_ROOTS = new Set(["tests/utils", "src/benchmark", "src/release-host"]);
const WORKSPACE_DIRS = workspacePackageRoots(ROOT).filter((root) => !INDEPENDENT_VERSION_ROOTS.has(root));
const DEPLOY_TRIGGER_DIRS = ["src/web", "src/api", "src/email-worker", "src/ws-do", "src/queue-worker"];
const MIN_CLI_TOMLS = ["src/api/wrangler.toml"];

function readPkg(dir) {
  const p = join(ROOT, dir, "package.json");
  return { path: p, pkg: JSON.parse(readFileSync(p, "utf8")) };
}

function writePkg(path, pkg) {
  writeFileSync(path, JSON.stringify(pkg, null, 2) + "\n");
}

function collectTargetFiles({ updateMinCli, includeDesktop, includeMobile }) {
  const relFiles = [
    ...WORKSPACE_DIRS.map((dir) => `${dir}/package.json`),
    ...DEPLOY_TRIGGER_DIRS.map((dir) => `${dir}/.deploy-version`),
    "src/desktop/src-tauri/tauri.conf.json",
    "src/desktop/src-tauri/gen/apple/project.yml",
    "src/desktop/src-tauri/Cargo.toml",
    "src/desktop/src-tauri/Cargo.lock",
    CHANGELOG_RELATIVE_PATH,
    CHANGELOG_SUMMARY_RELATIVE_PATH,
  ];
  if (includeDesktop) relFiles.push("src/desktop/.deploy-version");
  if (includeMobile) relFiles.push("src/desktop/.deploy-version-mobile");
  if (updateMinCli) relFiles.push(...MIN_CLI_TOMLS);
  return relFiles;
}

function readExistingReleaseTags() {
  const output = execFileSync("git", ["tag", "--list", "v*", "daemon-v*"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return output
    .split(/\r?\n/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

const changelogPath = join(ROOT, CHANGELOG_RELATIVE_PATH);
let plan;

try {
  const { pkg: sharedPkg } = readPkg("src/shared");
  const existingChangelogEntries = JSON.parse(readFileSync(changelogPath, "utf8"));
  const existingReleaseTags = readExistingReleaseTags();
  plan = planBumpRelease({
    argv: process.argv.slice(2),
    currentVersion: sharedPkg.version,
    existingChangelogEntries,
    existingReleaseTags,
    readFile: (filePath) => readFileSync(resolve(process.cwd(), filePath), "utf8"),
    readStdin: () => readFileSync(0, "utf8"),
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error: ${message}\n`);
  console.error(formatBumpUsage());
  process.exit(1);
}

const { version, updateMinCli, includeDesktop, includeMobile, dryRun, changelogEntry, updatedChangelogEntries } = plan;

if (dryRun) {
  console.log(
    formatDryRunSummary({
      version,
      changelogEntry,
      targetFiles: collectTargetFiles({ updateMinCli, includeDesktop, includeMobile }),
      updateMinCli,
      includeDesktop,
      includeMobile,
    }),
  );
  process.exit(0);
}

console.log(`\n📦 Bumping all packages to v${version}\n`);

const files = [];

for (const dir of WORKSPACE_DIRS) {
  const { path, pkg } = readPkg(dir);
  const old = pkg.version;
  pkg.version = version;
  writePkg(path, pkg);
  files.push(path);
  console.log(`  ${pkg.name}: ${old} → ${version}`);
}

for (const dir of DEPLOY_TRIGGER_DIRS) {
  const triggerPath = join(ROOT, dir, ".deploy-version");
  writeFileSync(triggerPath, version + "\n");
  files.push(triggerPath);
}
console.log(`  CF deploy triggers updated`);

const tauriConfPath = join(ROOT, "src/desktop/src-tauri/tauri.conf.json");
const tauriConf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
const oldTauriVersion = tauriConf.version;
tauriConf.version = version;
writeFileSync(tauriConfPath, JSON.stringify(tauriConf, null, 2) + "\n");
files.push(tauriConfPath);
console.log(`  tauri.conf.json: ${oldTauriVersion} → ${version}`);

const iosProjectPath = join(ROOT, "src/desktop/src-tauri/gen/apple/project.yml");
let iosProject = readFileSync(iosProjectPath, "utf8");
const oldIosVersionMatch = iosProject.match(/^\s*CFBundleShortVersionString:\s*(\S+)\s*$/m);
if (!oldIosVersionMatch) {
  throw new Error("CFBundleShortVersionString is missing from the generated iOS project");
}
iosProject = iosProject.replace(
  /^(\s*CFBundleShortVersionString:\s*)\S+\s*$/m,
  `$1${version}`,
);
writeFileSync(iosProjectPath, iosProject);
files.push(iosProjectPath);
console.log(`  iOS CFBundleShortVersionString: ${oldIosVersionMatch[1]} → ${version}`);

const cargoTomlPath = join(ROOT, "src/desktop/src-tauri/Cargo.toml");
let cargoToml = readFileSync(cargoTomlPath, "utf8");
const oldCargoMatch = cargoToml.match(/^version = "([^"]+)"/m);
const oldCargoVersion = oldCargoMatch ? oldCargoMatch[1] : "unknown";
cargoToml = cargoToml.replace(/^version = "[^"]+"/m, `version = "${version}"`);
writeFileSync(cargoTomlPath, cargoToml);
files.push(cargoTomlPath);
console.log(`  Cargo.toml: ${oldCargoVersion} → ${version}`);

const cargoLockPath = join(ROOT, "src/desktop/src-tauri/Cargo.lock");
let cargoLock = readFileSync(cargoLockPath, "utf8");
cargoLock = cargoLock.replace(
  /(name = "alook-desktop"\nversion = ")[^"]+"/,
  `$1${version}"`,
);
writeFileSync(cargoLockPath, cargoLock);
files.push(cargoLockPath);
console.log(`  Cargo.lock: alook-desktop → ${version}`);

const changelogSummaryPath = join(ROOT, CHANGELOG_SUMMARY_RELATIVE_PATH);
writeFileSync(changelogPath, formatChangelogJson(updatedChangelogEntries));
files.push(changelogPath);
console.log(`  ${CHANGELOG_RELATIVE_PATH}: prepended ${changelogEntry.version}`);

const summaryEntries = buildChangelogSummaryEntries(updatedChangelogEntries);
writeFileSync(changelogSummaryPath, formatChangelogJson(summaryEntries));
files.push(changelogSummaryPath);
console.log(`  ${CHANGELOG_SUMMARY_RELATIVE_PATH}: synced ${summaryEntries.length} recent entries`);

if (includeDesktop) {
  const triggerPath = join(ROOT, "src/desktop/.deploy-version");
  writeFileSync(triggerPath, version + "\n");
  files.push(triggerPath);
  console.log(`  Desktop deploy trigger written`);
}

if (includeMobile) {
  const triggerPath = join(ROOT, "src/desktop/.deploy-version-mobile");
  writeFileSync(triggerPath, version + "\n");
  files.push(triggerPath);
  console.log(`  TestFlight deploy trigger written`);
}

if (updateMinCli) {
  for (const relToml of MIN_CLI_TOMLS) {
    const tomlPath = join(ROOT, relToml);
    let toml = readFileSync(tomlPath, "utf8");
    const oldMatch = toml.match(/MIN_CLI_VERSION\s*=\s*"([^"]+)"/);
    const oldMinCli = oldMatch ? oldMatch[1] : "unknown";
    toml = toml.replace(/MIN_CLI_VERSION\s*=\s*"[^"]+"/g, `MIN_CLI_VERSION = "${version}"`);
    writeFileSync(tomlPath, toml);
    files.push(tomlPath);
    console.log(`  MIN_CLI_VERSION: ${oldMinCli} → ${version} (${relToml})`);
  }
}

const gitFiles = files.map((f) => relative(ROOT, f));
execFileSync("git", ["add", ...gitFiles], { cwd: ROOT, stdio: "inherit" });
execFileSync("git", ["commit", "-m", `release: v${version}`], { cwd: ROOT, stdio: "inherit" });

console.log(`\n✅ Committed: v${version}`);
console.log(`\n👉 Next steps:`);
console.log(`   git push origin main`);
console.log(`   # CI will auto-tag and trigger:`);
console.log(`   #   - CF Workers deploy (always)`);
if (includeDesktop) console.log(`   #   - Desktop build (macOS/Linux/Windows)`);
if (!includeDesktop) console.log(`   #   - No desktop build (add --desktop to include)`);
if (includeMobile) console.log(`   #   - Signed iOS build and automatic TestFlight upload`);
if (!includeMobile) console.log(`   #   - No TestFlight upload (add --mobile to include)`);
console.log();

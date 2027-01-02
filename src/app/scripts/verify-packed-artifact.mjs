import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const scriptPath = fileURLToPath(import.meta.url);
const appRoot = resolve(dirname(scriptPath), "..");

export const PACKED_WORKERS = [
  {
    key: "web",
    directory: "web",
    logName: "positive-wrangler.log",
    outName: "positive-wrangler",
  },
  {
    key: "api",
    directory: "api",
    logName: "positive-api-wrangler.log",
    outName: "positive-api-wrangler",
  },
  {
    key: "emailWorker",
    directory: "email-worker",
    logName: "positive-email-worker-wrangler.log",
    outName: "positive-email-worker-wrangler",
  },
  {
    key: "wsDo",
    directory: "ws-do",
    logName: "positive-ws-do-wrangler.log",
    outName: "positive-ws-do-wrangler",
  },
  {
    key: "queueWorker",
    directory: "queue-worker",
    logName: "positive-queue-worker-wrangler.log",
    outName: "positive-queue-worker-wrangler",
  },
];

const REQUIRED_WEB_STATIC_FILES = [
  "index.html",
  "sign-in.html",
  "c.html",
  "404.html",
];

const FORBIDDEN_MARKETING_DIRS = [
  "compare",
  "agents",
  "tools",
  "zh-cn",
  "zh-tw",
  "ja",
  "ko",
];

const SEMVER_LINE_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const WRANGLER_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

function wranglerBin() {
  return join(dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
}

function runWrangler(workerRoot, args) {
  return spawnSync(
    process.execPath,
    [wranglerBin(), ...args],
    {
      cwd: workerRoot,
      encoding: "utf8",
      env: { ...process.env, CI: "true", BROWSER: "false" },
      maxBuffer: WRANGLER_MAX_BUFFER_BYTES,
    },
  );
}

function runWranglerDryRun(workerRoot, outdir) {
  return runWrangler(workerRoot, [
    "deploy",
    "--dry-run",
    "--outdir",
    outdir,
    "--config",
    join(workerRoot, "wrangler.toml"),
  ]);
}

function outputOf(result) {
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

export function extractPackage(tarball, destination) {
  mkdirSync(destination, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", destination], { stdio: "pipe" });
  const packageRoot = join(destination, "package");
  if (!existsSync(join(packageRoot, "package.json"))) {
    throw new Error(`Packed artifact did not extract to ${packageRoot}`);
  }
  return packageRoot;
}

function resolveInstalledDependencyDir(depName) {
  const direct = join(appRoot, "node_modules", ...depName.split("/"));
  if (existsSync(direct)) {
    return realpathSync(direct);
  }
  let dir = dirname(require.resolve(depName));
  while (dir !== dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) {
      return dir;
    }
    dir = dirname(dir);
  }
  throw new Error(`Could not locate installed runtime dependency: ${depName}`);
}

function stageDeclaredRuntimeDeps(packageRoot, stageRoot) {
  const pkgJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const dependencies = pkgJson && typeof pkgJson.dependencies === "object" && pkgJson.dependencies
    ? Object.keys(pkgJson.dependencies)
    : [];
  const stagedPackageRoot = join(stageRoot, "package");
  mkdirSync(stagedPackageRoot, { recursive: true });
  cpSync(join(packageRoot, "package.json"), join(stagedPackageRoot, "package.json"));
  cpSync(join(packageRoot, "dist"), join(stagedPackageRoot, "dist"), { recursive: true });
  for (const depName of dependencies) {
    const depDir = resolveInstalledDependencyDir(depName);
    const linkPath = join(stageRoot, "node_modules", ...depName.split("/"));
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(depDir, linkPath, "junction");
  }
  return join(stagedPackageRoot, "dist", "daemon", "cli", "index.js");
}

export function verifyExtractedPackage(packageRoot, scratchRoot) {
  mkdirSync(scratchRoot, { recursive: true });
  const webRoot = join(packageRoot, "bundled", "web");
  const entryPath = join(webRoot, "index.js");
  if (!existsSync(entryPath)) {
    throw new Error(`Packed artifact is missing ${entryPath}`);
  }

  for (const worker of PACKED_WORKERS) {
    const workerRoot = join(packageRoot, "bundled", worker.directory);
    const workerEntry = join(workerRoot, "index.js");
    const workerConfig = join(workerRoot, "wrangler.toml");
    if (!existsSync(workerEntry)) {
      throw new Error(`Packed artifact is missing ${workerEntry}`);
    }
    if (!existsSync(workerConfig)) {
      throw new Error(`Packed artifact is missing ${workerConfig}`);
    }
  }

  const webOutDir = join(webRoot, "out");
  for (const rel of REQUIRED_WEB_STATIC_FILES) {
    const filePath = join(webOutDir, rel);
    if (!existsSync(filePath)) {
      throw new Error(`Packed artifact is missing required self-hosted asset ${filePath}`);
    }
  }
  for (const dir of FORBIDDEN_MARKETING_DIRS) {
    const dirPath = join(webOutDir, dir);
    if (existsSync(dirPath)) {
      throw new Error(`Packed artifact still contains trimmed marketing directory ${dirPath}`);
    }
  }

  const negativePackageRoot = join(scratchRoot, "negative", "package");
  cpSync(packageRoot, negativePackageRoot, { recursive: true });
  const negativeEntry = join(negativePackageRoot, "bundled", "web", "index.js");
  rmSync(negativeEntry);

  const negativeOut = join(scratchRoot, "negative-wrangler");
  const negative = runWranglerDryRun(join(negativePackageRoot, "bundled", "web"), negativeOut);
  const negativeOutput = outputOf(negative);
  const negativeLog = join(scratchRoot, "negative-wrangler.log");
  writeFileSync(negativeLog, negativeOutput);
  if (negative.status === 0) {
    throw new Error("Missing-entry negative artifact unexpectedly passed Wrangler dry-run");
  }
  if (!/index\.js|does not exist|not found|could not resolve/i.test(negativeOutput)) {
    throw new Error(`Negative artifact failed for the wrong reason:\n${negativeOutput}`);
  }

  const workerLogs = {};
  for (const worker of PACKED_WORKERS) {
    const workerRoot = join(packageRoot, "bundled", worker.directory);
    const outdir = join(scratchRoot, worker.outName);
    const result = runWranglerDryRun(workerRoot, outdir);
    const output = outputOf(result);
    const logPath = join(scratchRoot, worker.logName);
    writeFileSync(logPath, output);
    if (result.status !== 0) {
      throw new Error(`Packed ${worker.directory} artifact Wrangler dry-run failed:\n${output}`);
    }
    if (!existsSync(outdir) || readdirSync(outdir).length === 0) {
      throw new Error(`Packed ${worker.directory} artifact Wrangler dry-run produced no output`);
    }
    workerLogs[worker.key] = logPath;
  }

  const apiRoot = join(packageRoot, "bundled", "api");
  const migrationsDir = join(apiRoot, "migrations");
  if (!existsSync(migrationsDir) || readdirSync(migrationsDir).length === 0) {
    throw new Error(`Packed artifact is missing D1 migrations in ${migrationsDir}`);
  }
  const d1PersistDir = join(scratchRoot, "d1-state");
  mkdirSync(d1PersistDir, { recursive: true });
  const migrationResult = runWrangler(apiRoot, [
    "d1",
    "migrations",
    "apply",
    "alook-app",
    "--local",
    "--persist-to",
    d1PersistDir,
    "--config",
    join(apiRoot, "wrangler.toml"),
  ]);
  const migrationOutput = outputOf(migrationResult);
  const d1MigrationsLog = join(scratchRoot, "d1-migrations.log");
  writeFileSync(d1MigrationsLog, migrationOutput);
  if (migrationResult.status !== 0) {
    throw new Error(`Packed artifact local D1 migrations failed:\n${migrationOutput}`);
  }

  const daemonEntry = join(packageRoot, "dist", "daemon", "cli", "index.js");
  if (!existsSync(daemonEntry)) {
    throw new Error(`Packed artifact is missing embedded daemon entry ${daemonEntry}`);
  }
  const daemonStageRoot = join(scratchRoot, "daemon-check");
  const stagedDaemonEntry = stageDeclaredRuntimeDeps(packageRoot, daemonStageRoot);
  const daemonResult = spawnSync(
    process.execPath,
    [stagedDaemonEntry, "--version"],
    {
      cwd: daemonStageRoot,
      encoding: "utf8",
      env: { ...process.env, CI: "true", BROWSER: "false" },
      maxBuffer: WRANGLER_MAX_BUFFER_BYTES,
    },
  );
  const daemonOutput = outputOf(daemonResult);
  const daemonVersionLog = join(scratchRoot, "daemon-version.log");
  writeFileSync(daemonVersionLog, daemonOutput);
  const daemonVersion = (daemonResult.stdout ?? "").trim();
  if (daemonResult.status !== 0 || !SEMVER_LINE_RE.test(daemonVersion)) {
    throw new Error(`Packed embedded daemon --version failed:\n${daemonOutput}`);
  }

  return {
    entryPath,
    negativeLog,
    positiveLog: workerLogs.web,
    positiveOut: join(scratchRoot, "positive-wrangler"),
    workerLogs,
    d1MigrationsLog,
    daemonVersion,
    daemonVersionLog,
  };
}

export function verifyPackedArtifact(tarball, options = {}) {
  const artifact = resolve(tarball);
  if (!existsSync(artifact)) throw new Error(`Packed artifact not found: ${artifact}`);
  const ownedScratch = !options.scratchRoot;
  const scratchRoot = options.scratchRoot
    ? resolve(options.scratchRoot)
    : mkdtempSync(join(tmpdir(), "alook-app-packed-artifact-"));
  mkdirSync(scratchRoot, { recursive: true });
  let completed = false;

  try {
    const packageRoot = extractPackage(artifact, join(scratchRoot, "extracted"));
    const result = { artifact, scratchRoot, ...verifyExtractedPackage(packageRoot, scratchRoot) };
    completed = true;
    return result;
  } catch (error) {
    if (ownedScratch) {
      console.error(`Packed artifact evidence retained at ${scratchRoot}`);
    }
    throw error;
  } finally {
    if (ownedScratch && completed && process.env.ALOOK_KEEP_PACKAGE_EVIDENCE !== "1") {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] === scriptPath) {
  const tarball = process.argv[2];
  if (!tarball) {
    console.error("Usage: node scripts/verify-packed-artifact.mjs <package.tgz> [scratch-dir]");
    process.exitCode = 2;
  } else {
    try {
      const result = verifyPackedArtifact(tarball, { scratchRoot: process.argv[3] });
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const root = realpathSync(resolve(import.meta.dirname, "../../.."));
const webInputs = [
  "cloudflare-env.d.ts", "tsconfig.lint-extra.json",
  "src/emoji-mart.d.ts", "src/env.d.ts", "src/mdx.d.ts", "src/raw.d.ts",
];
const extraInputs = {
  "src/web": [
    ...webInputs, "scripts/tsconfig.json", "auth/index.ts", "auth/tsconfig.json", "auth/tsconfig.lint-extra.json",
    "blog/tsconfig.json", "blog/cloudflare-env.d.ts", "blog/blog-build-id.d.ts", "blog/blog-discovery-manifest.d.ts", "blog/blog-og-routes.d.ts",
  ],
  "src/daemon": ["src/cli/omggif.d.ts"],
  "src/ws-do": ["src/env.d.ts"],
  "src/email-worker": ["src/env.d.ts"],
  "src/queue-worker": ["src/env.d.ts"],
};

function inside(parent, path) {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function prepareMirror(temp, scope, useOxlint) {
  function copy(path) {
    const dest = join(temp, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(root, path), dest);
  }
  const packages = [];
  function project(path, inputs) {
    for (const file of ["package.json", "tsconfig.json", useOxlint ? ".oxlintrc.json" : "eslint.config.mjs", ...inputs]) {
      copy(join(path, file));
    }
    packages.push(path);
  }
  if (useOxlint) {
    copy("package.json");
    packages.push(".");
    if (scope === "src/storybook") project("src/web", webInputs);
    else if (scope !== "src/web") copy(".oxlintrc.ts.json");
    if (scope === "src/daemon/agent-driver") {
      copy("src/daemon/package.json");
      packages.push("src/daemon");
    }
  }
  project(scope, extraInputs[scope] ?? []);
  return {
    mirror: join(temp, scope),
    linkDependencies() {
      for (const path of packages) {
        const modules = join(path, "node_modules");
        symlinkSync(realpathSync(join(root, modules)), join(temp, modules), "junction");
      }
    },
  };
}

export function runLint({ args, cwd, timeout }) {
  return new Promise((resolveRun, rejectRun) => {
    const windows = process.platform === "win32";
    const child = spawn(process.execPath, args, { cwd, detached: !windows, stdio: ["ignore", "pipe", "pipe"] });
    let failure;
    function stop(error) {
      if (failure || !Number.isSafeInteger(child.pid) || child.pid <= 1) return;
      failure = error;
      try {
        if (windows) {
          if (child.exitCode !== null || child.signalCode !== null) return;
          execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", timeout: 2000 });
        } else {
          process.kill(-child.pid, "SIGKILL");
        }
      } catch (cause) {
        if (cause.code !== "ESRCH") child.kill("SIGKILL");
      }
    }
    function capture(stream) {
      const chunks = [];
      let size = 0;
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) stop(new Error(`Lint output exceeded 4 MiB in ${cwd}`));
        else chunks.push(chunk);
      });
      stream.on("error", stop);
      return () => Buffer.concat(chunks).toString("utf8");
    }
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    const timer = setTimeout(() => stop(new Error(`Lint timed out in ${cwd}`)), timeout);
    child.on("error", (error) => { failure ??= error; });
    child.once("exit", (status, signal) => {
      if (signal || (status !== 0 && status !== 1)) {
        stop(new Error(`Lint exited with ${signal ?? status} in ${cwd}: ${stderr()}`));
      }
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      if (failure) rejectRun(failure);
      else resolveRun({ status, signal, stdout: stdout(), stderr: stderr() });
    });
  });
}

function oxlintRows(parsed, cwd, targets) {
  assert.equal(parsed.number_of_files, targets.length, `Incomplete Oxlint target count in ${cwd}`);
  const byFile = new Map(targets.map((target) => [target, []]));
  for (const diag of parsed.diagnostics) {
    const path = resolve(cwd, diag.filename);
    assert.ok(byFile.has(path), `Unexpected diagnostic path: ${path}`);
    byFile.get(path).push({
      severity: diag.severity === "error" ? 2 : 1,
      ruleId:
        diag.code === "typescript(no-deprecated)" || diag.code === "typescript-eslint(no-deprecated)"
          ? "@typescript-eslint/no-deprecated"
          : diag.code,
      message: diag.message,
    });
  }
  return [...byFile.entries()].map(([filePath, messages]) => ({
    filePath,
    errorCount: messages.filter(({ severity }) => severity === 2).length,
    fatalErrorCount: 0,
    messages,
  }));
}

const deprecated = `import { parse } from "node:url";
/** @deprecated Use currentApi. */
export const legacyApi = () => "legacy";
export const currentApi = () => "current";
export const localResult = legacyApi();
export const dependencyResult = parse("https://example.test/path");
/** @deprecated Compatibility probe. */
export const caretRangeFromPoint = () => "legacy";
export const compatibilityResult = caretRangeFromPoint();
`;
const supported = `export const currentApi = () => "current";
export const localResult = currentApi();
export const dependencyResult = new URL("https://example.test/path");
`;

export async function verifyDeprecatedReferences(packageRoot, locations, existing = [], run = runLint) {
  const original = realpathSync(packageRoot);
  assert.ok(inside(join(root, "src"), original));
  const scope = relative(root, original).split(sep).join("/");
  const useOxlint = scope !== "src/videos/logo";
  const cli = useOxlint
    ? join(dirname(createRequire(import.meta.url).resolve("oxlint/package.json")), "bin/oxlint")
    : realpathSync(join(original, "node_modules/eslint/bin/eslint.js"));
  const flags = useOxlint ? ["--type-aware", "--format", "json", "-c", ".oxlintrc.json"] : ["--format", "json"];
  const parent = realpathSync(tmpdir());
  assert.ok(!inside(root, parent), "Lint temp directory must be outside the repository");
  const temp = mkdtempSync(join(parent, "eslint-deprecation-"));
  try {
    const { mirror, linkDependencies } = prepareMirror(temp, scope, useOxlint);
    const badPathSet = new Set();
    const okPathSet = new Set();
    const groups = new Map();
    for (const [index, { directory, extension, group = "" }] of locations.entries()) {
      const dir = resolve(mirror, directory);
      assert.ok(inside(mirror, dir));
      assert.match(extension, /^\.[a-z.]+$/);
      mkdirSync(dir, { recursive: true });
      assert.equal(realpathSync(dir), dir);
      const bad = join(dir, `eslint-deprecation-${index}-bad${extension}`);
      const ok = join(dir, `eslint-deprecation-${index}-ok${extension}`);
      writeFileSync(bad, deprecated, { flag: "wx" });
      writeFileSync(ok, supported, { flag: "wx" });
      badPathSet.add(bad);
      okPathSet.add(ok);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(bad, ok);
    }
    linkDependencies();
    const existingPaths = existing.map((path) => join(original, path));
    const jobs = [...groups.values()].map((targets) => ({ cwd: mirror, targets }));
    if (existingPaths.length) jobs.push({ cwd: original, targets: existingPaths });
    const deadline = performance.now() + 90_000;
    const results = await Promise.allSettled(jobs.map(async ({ cwd, targets }) => {
      assert.equal(new Set(targets).size, targets.length);
      const timeout = Math.floor(deadline - performance.now());
      assert.ok(timeout > 0, "Lint phase exceeded 90 seconds");
      const result = await run({ cwd, args: [cli, ...flags, ...targets], timeout });
      assert.equal(result.signal, null, result.stderr);
      assert.equal(result.status, targets.some((target) => badPathSet.has(target)) ? 1 : 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      if (useOxlint) return oxlintRows(parsed, cwd, targets);
      assert.deepEqual(parsed.map(({ filePath }) => filePath).sort(), [...targets].sort());
      for (const { filePath, messages } of parsed) {
        assert.ok(messages.every(({ ruleId }) => ruleId != null), `${filePath}: ${JSON.stringify(messages)}`);
      }
      return parsed;
    }));
    const rows = results.flatMap((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    assert.equal(rows.length, badPathSet.size + okPathSet.size + existingPaths.length);
    for (const row of rows) {
      if (okPathSet.has(row.filePath) || existingPaths.includes(row.filePath)) {
        assert.equal(row.errorCount, 0, JSON.stringify(row.messages));
        assert.equal(row.fatalErrorCount, 0);
        continue;
      }
      assert.ok(badPathSet.has(row.filePath), `unexpected lint row: ${row.filePath}`);
      const errors = row.messages.filter(({ severity }) => severity === 2);
      assert.ok(errors.length >= 3, `${row.filePath}: ${JSON.stringify(row.messages)}`);
      assert.ok(errors.every(({ ruleId }) => ruleId === "@typescript-eslint/no-deprecated"));
      assert.ok(errors.some(({ message }) => message.includes("legacyApi")));
      assert.ok(errors.some(({ message }) => message.includes("parse")));
      assert.ok(errors.some(({ message }) => message.includes("caretRangeFromPoint")));
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

function runOxlintGroup(oxlintBin, packageRoot, group, targets, timeout) {
  const tsconfig = group ? `./${group}/tsconfig.eslint.json` : "./tsconfig.eslint.json";
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [oxlintBin, "--type-aware", "--format", "json", "-c", ".oxlintrc.json", "--tsconfig", tsconfig, ...targets],
      {
        cwd: packageRoot,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          rejectRun(error);
          return;
        }
        resolveRun({
          status: error ? error.code : 0,
          signal: error?.signal ?? null,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
  });
}

function runEslintGroup(cli, packageRoot, targets, timeout) {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [cli, "--format", "json", ...targets],
      {
        cwd: packageRoot,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          rejectRun(error);
          return;
        }
        resolveRun({
          status: error ? error.code : 0,
          signal: error?.signal ?? null,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
  });
}

export async function verifyDeprecatedReferences(packageRoot, locations, existing = []) {
  const require = createRequire(join(packageRoot, "package.json"));
  const cli = join(dirname(require.resolve("eslint/package.json")), "bin/eslint.js");
  const token = randomUUID();
  const badPaths = locations.map(({ directory, extension }, index) =>
    join(packageRoot, directory, `eslint-deprecation-${token}-${index}-bad${extension}`),
  );
  const okPaths = locations.map(({ directory, extension }, index) =>
    join(packageRoot, directory, `eslint-deprecation-${token}-${index}-ok${extension}`),
  );
  const badPathSet = new Set(badPaths);
  const localOnlyPathSet = new Set(
    badPaths.filter((_, index) => Boolean(locations[index]?.localOnly)),
  );
  const okPathSet = new Set(okPaths);
  const existingPaths = existing.map((path) => join(packageRoot, path));
  const groups = new Map([["", []]]);
  for (const [index, location] of locations.entries()) {
    const group = location.group ?? "";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(badPaths[index], okPaths[index]);
  }
  groups.get("").push(...existingPaths);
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
  try {
    for (const path of badPaths) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, deprecated);
    }
    for (const path of okPaths) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, supported);
    }
    const deadline = performance.now() + 90_000;
    const useOxlint = existsSync(join(packageRoot, ".oxlintrc.json"));
    const oxlintBin = useOxlint ? join(dirname(require.resolve("oxlint/package.json")), "bin/oxlint") : null;
    const activeEntries = [...groups.entries()].filter(([, targets]) => targets.length > 0);
    const groupResults = await Promise.all(
      activeEntries.map(async ([group, targets]) => {
        const timeout = Math.floor(deadline - performance.now());
        assert.ok(timeout > 0, "Lint phase exceeded 90 seconds");
        if (useOxlint) {
          const result = await runOxlintGroup(oxlintBin, packageRoot, group, targets, timeout);
          assert.equal(result.signal, null, result.stderr);
          const expectedStatus = targets.some((target) => badPathSet.has(target)) ? 1 : 0;
          assert.equal(result.status, expectedStatus, result.stderr);
          const parsed = JSON.parse(result.stdout);
          const byFile = new Map(targets.map((target) => [target, []]));
          for (const diag of parsed.diagnostics ?? []) {
            const abs = resolve(packageRoot, diag.filename);
            if (!byFile.has(abs)) continue;
            byFile.get(abs).push({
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
        const result = await runEslintGroup(cli, packageRoot, targets, timeout);
        assert.equal(result.signal, null, result.stderr);
        const expectedStatus = targets.some((target) => badPathSet.has(target)) ? 1 : 0;
        assert.equal(result.status, expectedStatus, result.stderr);
        const groupRows = JSON.parse(result.stdout);
        assert.deepEqual(groupRows.map(({ filePath }) => filePath).sort(), [...targets].sort());
        return groupRows;
      }),
    );
    const rows = groupResults.flat();
    assert.equal(rows.length, badPaths.length + okPaths.length + existingPaths.length);
    for (const row of rows) {
      if (okPathSet.has(row.filePath) || existingPaths.includes(row.filePath)) {
        assert.equal(row.errorCount, 0, JSON.stringify(row.messages));
        assert.equal(row.fatalErrorCount, 0);
        continue;
      }
      assert.ok(badPathSet.has(row.filePath), `unexpected lint row: ${row.filePath}`);
      const errors = row.messages.filter(({ severity }) => severity === 2);
      const isLocalOnly = localOnlyPathSet.has(row.filePath);
      assert.ok(errors.length >= (isLocalOnly ? 2 : 3), `${row.filePath}: ${JSON.stringify(row.messages)}`);
      assert.ok(errors.every(({ ruleId }) => ruleId === "@typescript-eslint/no-deprecated"));
      assert.ok(errors.some(({ message }) => message.includes("legacyApi")));
      if (!isLocalOnly) {
        assert.ok(errors.some(({ message }) => message.includes("parse")));
      }
      assert.ok(errors.some(({ message }) => message.includes("caretRangeFromPoint")));
    }
  } finally {
    for (const path of [...badPaths, ...okPaths]) rmSync(path, { force: true });
  }
}

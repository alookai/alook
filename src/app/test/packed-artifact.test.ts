import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";

const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execFileSync: (...args: Parameters<typeof original.execFileSync>) =>
      mocks.execFileSync.getMockImplementation()
        ? mocks.execFileSync(...args)
        : original.execFileSync(...args),
    spawnSync: mocks.spawnSync,
  };
});

const { verifyExtractedPackage } = await import("../scripts/verify-packed-artifact.mjs");
const { NPM_PACK_MAX_BUFFER_BYTES, runAppPackedArtifact } = await import("../scripts/app-packed-artifact.mjs");

const scratchRoots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "alook-packed-artifact-test-"));
  scratchRoots.push(root);
  const packageRoot = join(root, "candidate");
  const webRoot = join(packageRoot, "bundled", "web");
  mkdirSync(join(webRoot, "src", "lib"), { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), "{}");
  writeFileSync(join(webRoot, "wrangler.toml"), 'main = "custom-worker.ts"\n');
  writeFileSync(join(webRoot, "custom-worker.ts"), 'import "./src/lib/worker-runtime";\n');
  writeFileSync(
    join(webRoot, "src", "lib", "worker-runtime.ts"),
    'import "./public-worker-response";\n',
  );
  writeFileSync(join(webRoot, "src", "lib", "public-worker-response.ts"), "export {};\n");
  return { root, packageRoot, scratchRoot: join(root, "scratch") };
}

afterEach(() => {
  mocks.execFileSync.mockReset();
  mocks.spawnSync.mockReset();
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("packed artifact verifier", () => {
  it("copies the real Worker runtime module closure into the packaged entry's relative paths", async () => {
    const execSync = vi.fn();
    const cpSync = vi.fn();
    const mkdirSync = vi.fn();
    const packageSource = readFileSync(join(import.meta.dirname, "../../web/package.json"), "utf8");
    const bundleFs = {
      cpSync,
      existsSync: vi.fn(() => false),
      mkdirSync,
      readFileSync: vi.fn((path: string) => path.endsWith("package.json") ? packageSource : 'main = "src/index.ts"'),
      readdirSync: vi.fn(() => []),
      rmSync: vi.fn(),
      writeFileSync: vi.fn(),
    };

    vi.doMock("fs", () => bundleFs);
    vi.doMock("node:fs", () => bundleFs);
    vi.doMock("child_process", () => ({ execSync }));
    vi.doMock("node:child_process", () => ({ execSync }));
    vi.resetModules();

    try {
      await import("../scripts/bundle.ts");
    } finally {
      vi.doUnmock("fs");
      vi.doUnmock("node:fs");
      vi.doUnmock("child_process");
      vi.doUnmock("node:child_process");
    }

    const appRoot = join(import.meta.dirname, "..");
    const monoRoot = join(appRoot, "..", "..");
    const webDest = join(appRoot, "bundled", "web");
    const packageWrite = bundleFs.writeFileSync.mock.calls.find(([path]) => path === join(webDest, "package.json"));
    expect(packageWrite).toBeDefined();
    expect(JSON.parse(String(packageWrite![1]))).toEqual({ type: "module" });
    expect(mkdirSync).toHaveBeenCalledWith(join(webDest, "src", "lib"), { recursive: true });
    const copies = new Map(cpSync.mock.calls.map(([source, destination]) => [source, destination]));
    const pending = [[join(monoRoot, "src", "web", "src", "lib", "worker-runtime.ts"), join(webDest, "src", "lib", "worker-runtime.ts")]];
    const visited = new Set<string>();
    for (const [source, destination] of pending) {
      if (visited.has(source)) continue;
      visited.add(source);
      expect(copies.get(source), `packaged runtime dependency: ${source}`).toBe(destination);
      if (!source.endsWith(".ts")) continue;
      const module = ts.createSourceFile(source, readFileSync(source, "utf8"), ts.ScriptTarget.Latest);
      for (const statement of module.statements) {
        if ((!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement))
          || (ts.isImportDeclaration(statement) ? statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword : statement.isTypeOnly)) continue;
        const specifier = statement.moduleSpecifier;
        if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) continue;
        const dependency = specifier.text.endsWith(".json") ? specifier.text : `${specifier.text}.ts`;
        pending.push([join(dirname(source), dependency), join(dirname(destination), dependency)]);
      }
    }
  });

  it("derives the missing-runtime negative control from the candidate and validates both outcomes", () => {
    const { packageRoot, scratchRoot } = fixture();
    mocks.spawnSync
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: 'Could not resolve "./src/lib/worker-runtime"' })
      .mockImplementationOnce((_command, args: string[]) => {
        const outdir = args[args.indexOf("--outdir") + 1];
        mkdirSync(outdir, { recursive: true });
        writeFileSync(join(outdir, "index.js"), "export default {};\n");
        return { status: 0, stdout: "dry-run complete", stderr: "" };
      });

    const result = verifyExtractedPackage(packageRoot, scratchRoot);

    expect(existsSync(join(packageRoot, "bundled", "web", "src", "lib", "worker-runtime.ts"))).toBe(true);
    expect(
      existsSync(join(packageRoot, "bundled", "web", "src", "lib", "public-worker-response.ts")),
    ).toBe(true);
    expect(existsSync(join(scratchRoot, "negative", "package", "bundled", "web", "src", "lib", "worker-runtime.ts"))).toBe(false);
    expect(existsSync(result.positiveOut)).toBe(true);
    expect(mocks.spawnSync).toHaveBeenCalledTimes(2);
  });

  it("rejects a negative control that Wrangler accepts", () => {
    const { packageRoot, scratchRoot } = fixture();
    mocks.spawnSync.mockReturnValueOnce({ status: 0, stdout: "unexpected", stderr: "" });

    expect(() => verifyExtractedPackage(packageRoot, scratchRoot)).toThrow(
      "0.1.18-shaped negative artifact unexpectedly passed Wrangler dry-run",
    );
  });

  it("raises execFileSync maxBuffer above 1 MiB for npm pack --json metadata", () => {
    const { root, packageRoot } = fixture();
    const outputDir = join(root, "packed-output");
    const tarballName = "alook-0.1.87.tgz";
    const tarballBytes = Buffer.from("synthetic-tarball-payload");
    const integrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
    const largeFiles = Array.from({ length: 12_000 }, (_, i) => ({
      path: `bundled/web/assets/chunk-${String(i).padStart(5, "0")}-with-long-deterministic-name.js`,
      size: 128,
      mode: 420,
    }));
    const packJson = JSON.stringify([{
      name: "@alook/app",
      version: "0.1.87",
      filename: tarballName,
      integrity,
      files: largeFiles,
    }]);
    expect(Buffer.byteLength(packJson, "utf8")).toBeGreaterThan(1024 * 1024);

    mocks.execFileSync.mockImplementation((command: string, args: string[], options?: { maxBuffer?: number }) => {
      if (command === "npm" && args[0] === "pack") {
        expect(options?.maxBuffer).toBe(NPM_PACK_MAX_BUFFER_BYTES);
        expect(options?.maxBuffer).toBeGreaterThan(1024 * 1024);
        writeFileSync(join(outputDir, tarballName), tarballBytes);
        return packJson;
      }
      if (command === "tar") {
        const destination = args[args.indexOf("-C") + 1];
        cpSync(packageRoot, join(destination, "package"), { recursive: true });
        return "";
      }
      throw new Error(`unexpected command: ${command}`);
    });
    mocks.spawnSync
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: 'Could not resolve "./src/lib/worker-runtime"' })
      .mockImplementationOnce((_command, args: string[]) => {
        const outdir = args[args.indexOf("--outdir") + 1];
        mkdirSync(outdir, { recursive: true });
        writeFileSync(join(outdir, "index.js"), "export default {};\n");
        return { status: 0, stdout: "dry-run complete", stderr: "" };
      });

    const manifest = runAppPackedArtifact({ outputDir, skipBuild: true });

    expect(manifest.filename).toBe(tarballName);
    expect(manifest.integrity).toBe(integrity);
    expect(existsSync(manifest.manifestPath)).toBe(true);
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", outputDir],
      expect.objectContaining({ maxBuffer: NPM_PACK_MAX_BUFFER_BYTES }),
    );
  });
});

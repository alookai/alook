import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

const { PACKED_WORKERS, verifyExtractedPackage } = await import("../scripts/verify-packed-artifact.mjs");
const { NPM_PACK_MAX_BUFFER_BYTES, runAppPackedArtifact } = await import("../scripts/app-packed-artifact.mjs");
const { TRIMMED_MARKETING_PATHS, TRIMMED_MARKETING_ROUTES, trimMarketingAssets } = await import("../scripts/bundle.ts");

const scratchRoots: string[] = [];

function writeFixtureFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "alook-packed-artifact-test-"));
  scratchRoots.push(root);
  const packageRoot = join(root, "candidate");
  writeFixtureFile(join(packageRoot, "package.json"), "{}");
  for (const worker of PACKED_WORKERS) {
    const workerRoot = join(packageRoot, "bundled", worker.directory);
    writeFixtureFile(join(workerRoot, "wrangler.toml"), 'main = "index.js"\n');
    writeFixtureFile(join(workerRoot, "index.js"), "export default { fetch() { return new Response('ok'); } };\n");
  }
  const webOut = join(packageRoot, "bundled", "web", "out");
  writeFixtureFile(join(webOut, "index.html"), "<html></html>");
  writeFixtureFile(join(webOut, "sign-in.html"), "<html></html>");
  writeFixtureFile(join(webOut, "c.html"), "<html></html>");
  writeFixtureFile(join(webOut, "404.html"), "<html></html>");
  writeFixtureFile(
    join(packageRoot, "bundled", "api", "migrations", "0001_init.sql"),
    "CREATE TABLE IF NOT EXISTS _test (id INTEGER PRIMARY KEY);\n",
  );
  writeFixtureFile(
    join(packageRoot, "dist", "daemon", "cli", "index.js"),
    'console.log("0.1.126");\n',
  );
  return { root, packageRoot, scratchRoot: join(root, "scratch") };
}

function mockPassingVerificationSpawns() {
  mocks.spawnSync.mockImplementation((_command: string, args: string[]) => {
    if (args.includes("--version")) {
      return { status: 0, stdout: "0.1.126\n", stderr: "" };
    }
    if (args.includes("d1") && args.includes("migrations")) {
      return { status: 0, stdout: "1 command executed successfully", stderr: "" };
    }
    const outdirIndex = args.indexOf("--outdir");
    if (outdirIndex !== -1) {
      const outdir = args[outdirIndex + 1]!;
      if (outdir.includes("negative-wrangler")) {
        return { status: 1, stdout: "", stderr: 'The entry-point file at "index.js" was not found.' };
      }
      mkdirSync(outdir, { recursive: true });
      writeFileSync(join(outdir, "index.js"), "export default {};\n");
      return { status: 0, stdout: "dry-run complete", stderr: "" };
    }
    throw new Error(`Unexpected spawnSync args: ${args.join(" ")}`);
  });
}

afterEach(() => {
  mocks.execFileSync.mockReset();
  mocks.spawnSync.mockReset();
  for (const root of scratchRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("bundle marketing asset trimming", () => {
  it("trims marketing/SEO routes and files while preserving all self-hosted routes and assets", () => {
    const root = mkdtempSync(join(tmpdir(), "alook-trim-marketing-test-"));
    scratchRoots.push(root);
    const preserved = [
      "index.html",
      "index.txt",
      "landing/posters/server.webp",
      "download.html",
      "download/index.txt",
      "sign-in.html",
      "c.html",
      "c/invite-shell.html",
      "_locales/zh-CN/c.html",
      "_locales/zh-CN/sign-in.html",
      "d.html",
      "demo.html",
      "404.html",
      "_next/static/chunks/app.js",
      "fonts/inter.woff2",
      "providers/claude.svg",
      "agent.md",
      "onboard.md",
      "manifest.json",
      "sw.js",
    ];
    expect(TRIMMED_MARKETING_ROUTES).toEqual(
      expect.arrayContaining(["zh-cn", "zh-tw", "ja", "ko"]),
    );
    for (const rel of preserved) {
      writeFixtureFile(join(root, rel), "keep");
    }
    for (const route of TRIMMED_MARKETING_ROUTES) {
      writeFixtureFile(join(root, route, "nested.html"), "trim");
      writeFixtureFile(join(root, `${route}.html`), "trim");
      writeFixtureFile(join(root, `${route}.txt`), "trim");
      writeFixtureFile(join(root, `${route}.md`), "trim");
    }
    for (const rel of TRIMMED_MARKETING_PATHS) {
      writeFixtureFile(
        rel === "social" ? join(root, rel, "og.png") : join(root, rel),
        "trim",
      );
    }

    trimMarketingAssets(root);

    expect(TRIMMED_MARKETING_ROUTES).toEqual(
      expect.arrayContaining(["zh-cn", "zh-tw", "ja", "ko"]),
    );
    for (const rel of preserved) {
      expect(existsSync(join(root, rel)), `preserved self-hosted asset: ${rel}`).toBe(true);
    }
    for (const route of TRIMMED_MARKETING_ROUTES) {
      expect(existsSync(join(root, route)), `trimmed dir: ${route}`).toBe(false);
      expect(existsSync(join(root, `${route}.html`)), `trimmed html: ${route}`).toBe(false);
      expect(existsSync(join(root, `${route}.txt`)), `trimmed txt: ${route}`).toBe(false);
      expect(existsSync(join(root, `${route}.md`)), `trimmed md: ${route}`).toBe(false);
    }
    for (const rel of TRIMMED_MARKETING_PATHS) {
      expect(existsSync(join(root, rel)), `trimmed path: ${rel}`).toBe(false);
    }
  });
});

describe("packed artifact verifier", () => {
  it("pre-bundles custom-worker.ts into bundled/web/index.js without copying raw TS runtime files", async () => {
    const bundleTempDir = join(tmpdir(), `alook-web-worker-bundle-test-${process.pid}`);
    scratchRoots.push(bundleTempDir);
    const execSync = vi.fn();
    const execFileSync = vi.fn((_cmd: string, args: string[]) => {
      if (args[0]?.endsWith("ensure-paraglide.mjs")) {
        return Buffer.from("");
      }
      const outdir = args[args.indexOf("--outdir") + 1]!;
      mkdirSync(outdir, { recursive: true });
      writeFileSync(join(outdir, "custom-worker.js"), "export default {};\n");
      return Buffer.from("");
    });
    const cpSyncMock = vi.fn();
    const mkdirSyncMock = vi.fn();
    const rmSyncMock = vi.fn();
    const writeFileSyncMock = vi.fn();
    const bundleFs = {
      cpSync: cpSyncMock,
      existsSync: vi.fn((path: string) => path.endsWith("custom-worker.js")),
      mkdirSync: mkdirSyncMock,
      mkdtempSync: vi.fn(() => bundleTempDir),
      readFileSync: vi.fn((path: string) =>
        path.endsWith(join("web", "wrangler.toml"))
          ? 'main = "custom-worker.ts"\n'
          : 'main = "src/index.ts"\n',
      ),
      readdirSync: vi.fn((path: string) =>
        path === bundleTempDir ? ["custom-worker.js"] : [],
      ),
      rmSync: rmSyncMock,
      writeFileSync: writeFileSyncMock,
    };

    vi.doMock("fs", () => bundleFs);
    vi.doMock("node:fs", () => bundleFs);
    vi.doMock("child_process", () => ({ execFileSync, execSync }));
    vi.doMock("node:child_process", () => ({ execFileSync, execSync }));
    vi.resetModules();

    try {
      const { runBundle } = await import("../scripts/bundle.ts");
      runBundle();
    } finally {
      vi.doUnmock("fs");
      vi.doUnmock("node:fs");
      vi.doUnmock("child_process");
      vi.doUnmock("node:child_process");
    }

    const appRoot = join(import.meta.dirname, "..");
    const webSrc = join(appRoot, "..", "web");
    const webDest = join(appRoot, "bundled", "web");
    expect(execFileSync).toHaveBeenNthCalledWith(
      1,
      process.execPath,
      [join(webSrc, "scripts", "ensure-paraglide.mjs")],
      { cwd: webSrc, stdio: "inherit" },
    );
    expect(execFileSync).toHaveBeenNthCalledWith(
      2,
      process.execPath,
      expect.arrayContaining(["deploy", "--dry-run", "--outdir", bundleTempDir]),
      expect.objectContaining({ env: expect.objectContaining({ CI: "true", BROWSER: "false" }) }),
    );
    expect(cpSyncMock).toHaveBeenCalledWith(
      join(bundleTempDir, "custom-worker.js"),
      join(webDest, "index.js"),
    );
    const wranglerWrite = writeFileSyncMock.mock.calls.find(([path]) => path === join(webDest, "wrangler.toml"));
    expect(wranglerWrite?.[1]).toBe('main = "index.js"\n');
    const copiedDestinations = cpSyncMock.mock.calls.map(([, destination]) => String(destination));
    expect(copiedDestinations.some((dest) => dest.includes("worker-runtime.ts"))).toBe(false);
    expect(copiedDestinations.some((dest) => dest.endsWith("custom-worker.ts"))).toBe(false);
    expect(writeFileSyncMock.mock.calls.some(([path]) => String(path).endsWith("tsconfig.json"))).toBe(false);
  });

  it("ensures Paraglide messages before Wrangler dry-run when ALOOK_BUNDLE_REUSE_WEB_OPEN_NEXT=1 skips web build", async () => {
    const bundleTempDir = join(tmpdir(), `alook-web-worker-reuse-test-${process.pid}`);
    scratchRoots.push(bundleTempDir);
    const execSync = vi.fn();
    const execFileSync = vi.fn((_cmd: string, args: string[]) => {
      if (args[0]?.endsWith("ensure-paraglide.mjs")) {
        return Buffer.from("");
      }
      const outdir = args[args.indexOf("--outdir") + 1]!;
      mkdirSync(outdir, { recursive: true });
      writeFileSync(join(outdir, "custom-worker.js"), "export default {};\n");
      return Buffer.from("");
    });
    const bundleFs = {
      cpSync: vi.fn(),
      existsSync: vi.fn((path: string) => path.endsWith("index.html") || path.endsWith("custom-worker.js")),
      mkdirSync: vi.fn(),
      mkdtempSync: vi.fn(() => bundleTempDir),
      readFileSync: vi.fn((path: string) =>
        path.endsWith(join("web", "wrangler.toml"))
          ? 'main = "custom-worker.ts"\n'
          : 'main = "src/index.ts"\n',
      ),
      readdirSync: vi.fn((path: string) =>
        path === bundleTempDir ? ["custom-worker.js"] : [],
      ),
      rmSync: vi.fn(),
      writeFileSync: vi.fn(),
    };

    vi.stubEnv("ALOOK_BUNDLE_REUSE_WEB_OPEN_NEXT", "1");
    vi.doMock("fs", () => bundleFs);
    vi.doMock("node:fs", () => bundleFs);
    vi.doMock("child_process", () => ({ execFileSync, execSync }));
    vi.doMock("node:child_process", () => ({ execFileSync, execSync }));
    vi.resetModules();

    try {
      const { runBundle } = await import("../scripts/bundle.ts");
      runBundle();
    } finally {
      vi.unstubAllEnvs();
      vi.doUnmock("fs");
      vi.doUnmock("node:fs");
      vi.doUnmock("child_process");
      vi.doUnmock("node:child_process");
    }

    const appRoot = join(import.meta.dirname, "..");
    const webSrc = join(appRoot, "..", "web");
    expect(execSync).toHaveBeenCalledTimes(1);
    expect(String(execSync.mock.calls[0]?.[0])).not.toContain("@alook/web#build");
    expect(execFileSync).toHaveBeenNthCalledWith(
      1,
      process.execPath,
      [join(webSrc, "scripts", "ensure-paraglide.mjs")],
      { cwd: webSrc, stdio: "inherit" },
    );
    expect(execFileSync).toHaveBeenNthCalledWith(
      2,
      process.execPath,
      expect.arrayContaining(["deploy", "--dry-run", "--outdir", bundleTempDir]),
      expect.objectContaining({ env: expect.objectContaining({ CI: "true", BROWSER: "false" }) }),
    );
  });

  it("verifies missing-entry negative control, all 5 workers, local D1 migrations, and embedded daemon --version", () => {
    const { packageRoot, scratchRoot } = fixture();
    mockPassingVerificationSpawns();

    const result = verifyExtractedPackage(packageRoot, scratchRoot);

    expect(existsSync(join(packageRoot, "bundled", "web", "index.js"))).toBe(true);
    expect(existsSync(join(scratchRoot, "negative", "package", "bundled", "web", "index.js"))).toBe(false);
    expect(existsSync(result.positiveOut)).toBe(true);
    expect(existsSync(result.negativeLog)).toBe(true);
    expect(existsSync(result.d1MigrationsLog)).toBe(true);
    expect(existsSync(result.daemonVersionLog)).toBe(true);
    expect(result.daemonVersion).toBe("0.1.126");
    expect(Object.keys(result.workerLogs).sort()).toEqual(
      ["api", "emailWorker", "queueWorker", "web", "wsDo"],
    );
    // 1 negative dry-run + 5 worker dry-runs + 1 D1 migration + 1 daemon --version = 8 spawns
    expect(mocks.spawnSync).toHaveBeenCalledTimes(8);
  });

  it("rejects a negative control that Wrangler accepts", () => {
    const { packageRoot, scratchRoot } = fixture();
    mocks.spawnSync.mockReturnValueOnce({ status: 0, stdout: "unexpected", stderr: "" });

    expect(() => verifyExtractedPackage(packageRoot, scratchRoot)).toThrow(
      "Missing-entry negative artifact unexpectedly passed Wrangler dry-run",
    );
  });

  it("rejects leftover trimmed marketing directories or invalid embedded daemon version output", () => {
    const first = fixture();
    writeFixtureFile(join(first.packageRoot, "bundled", "web", "out", "zh-cn", "pricing.html"), "stale");
    expect(() => verifyExtractedPackage(first.packageRoot, first.scratchRoot)).toThrow(
      /still contains trimmed marketing directory/,
    );

    const second = fixture();
    mocks.spawnSync.mockImplementation((_command: string, args: string[]) => {
      if (args.includes("--version")) {
        return { status: 0, stdout: "not-a-semver\n", stderr: "" };
      }
      if (args.includes("d1")) {
        return { status: 0, stdout: "ok", stderr: "" };
      }
      const outdir = args[args.indexOf("--outdir") + 1]!;
      if (outdir.includes("negative-wrangler")) {
        return { status: 1, stdout: "", stderr: "index.js not found" };
      }
      mkdirSync(outdir, { recursive: true });
      writeFileSync(join(outdir, "index.js"), "export default {};\n");
      return { status: 0, stdout: "ok", stderr: "" };
    });
    expect(() => verifyExtractedPackage(second.packageRoot, second.scratchRoot)).toThrow(
      /Packed embedded daemon --version failed/,
    );
  });

  it("raises execFileSync maxBuffer above 1 MiB for npm pack --json metadata", () => {
    const { root, packageRoot } = fixture();
    const outputDir = join(root, "packed-output");
    const tarballName = "alook-0.1.126.tgz";
    const tarballBytes = Buffer.from("synthetic-tarball-payload");
    const integrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
    const largeFiles = Array.from({ length: 12_000 }, (_, i) => ({
      path: `bundled/web/assets/chunk-${String(i).padStart(5, "0")}-with-long-deterministic-name.js`,
      size: 128,
      mode: 420,
    }));
    const packJson = JSON.stringify([{
      name: "@alook/app",
      version: "0.1.126",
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
        const destination = args[args.indexOf("-C") + 1]!;
        cpSync(packageRoot, join(destination, "package"), { recursive: true });
        return "";
      }
      throw new Error(`unexpected command: ${command}`);
    });
    mockPassingVerificationSpawns();

    const manifest = runAppPackedArtifact({ outputDir, skipBuild: true });

    expect(manifest.filename).toBe(tarballName);
    expect(manifest.integrity).toBe(integrity);
    expect(manifest.verification.d1Migrations).toBe("passed");
    expect(manifest.verification.daemonVersion).toBe("0.1.126");
    expect(existsSync(manifest.manifestPath)).toBe(true);
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", outputDir],
      expect.objectContaining({ maxBuffer: NPM_PACK_MAX_BUFFER_BYTES }),
    );
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, existsSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";

const testDir = join(tmpdir(), `alook-test-install-${process.pid}`);
const bundleDir = join(tmpdir(), `alook-test-bundle-${process.pid}`);

const bundledFixtureFiles = [
  "web/wrangler.toml",
  "email-worker/index.js",
  "ws-do/index.js",
  "queue-worker/wrangler.toml",
  "queue-worker/index.js",
];

function createFiles(rootDir: string, files: string[]): void {
  for (const file of files) {
    const path = join(rootDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture");
  }
}

vi.mock("../src/lib/constants.js", () => ({ SELF_HOSTED_DIR: testDir }));

describe("install", () => {
  beforeEach(() => {
    mkdirSync(testDir, { recursive: true });
    mkdirSync(bundleDir, { recursive: true });
    createFiles(bundleDir, bundledFixtureFiles);
  });
  afterEach(() => {
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
    if (existsSync(bundleDir)) rmSync(bundleDir, { recursive: true, force: true });
    vi.resetModules();
  });

  describe("normalizeInstallFilePath", () => {
    it("uses forward slashes for logical install paths", async () => {
      const { normalizeInstallFilePath } = await import("../src/lib/install.js");
      expect(normalizeInstallFilePath("queue-worker\\wrangler.toml")).toBe(
        "queue-worker/wrangler.toml",
      );
    });
  });

  describe("isInstalled", () => {
    it("returns false when required files are absent", async () => {
      const { isInstalled } = await import("../src/lib/install.js");
      expect(isInstalled(bundleDir, testDir)).toBe(false);
    });

    it("returns true once every required file exists", async () => {
      createFiles(testDir, bundledFixtureFiles);
      const { isInstalled } = await import("../src/lib/install.js");
      expect(isInstalled(bundleDir, testDir)).toBe(true);
    });

    it("returns false for an installation without queue-worker", async () => {
      createFiles(testDir, bundledFixtureFiles.filter((file) => !file.startsWith("queue-worker/")));
      const { isInstalled } = await import("../src/lib/install.js");
      expect(isInstalled(bundleDir, testDir)).toBe(false);
    });
  });

  describe("getMissingInstallFiles", () => {
    it("returns all missing required files", async () => {
      createFiles(testDir, ["web/wrangler.toml"]);
      const { getMissingInstallFiles } = await import("../src/lib/install.js");
      expect(getMissingInstallFiles(bundleDir, testDir)).toEqual(
        bundledFixtureFiles.filter((file) => file !== "web/wrangler.toml").sort(),
      );
    });

    it("automatically requires newly bundled files", async () => {
      createFiles(testDir, bundledFixtureFiles);
      createFiles(bundleDir, ["future-worker/nested/entry.js"]);
      const { getMissingInstallFiles } = await import("../src/lib/install.js");
      expect(getMissingInstallFiles(bundleDir, testDir)).toEqual([
        "future-worker/nested/entry.js",
      ]);
    });

    it("treats a directory at a bundled file path as missing", async () => {
      createFiles(testDir, bundledFixtureFiles.filter((file) => file !== "queue-worker/index.js"));
      mkdirSync(join(testDir, "queue-worker/index.js"), { recursive: true });
      const { getMissingInstallFiles } = await import("../src/lib/install.js");
      expect(getMissingInstallFiles(bundleDir, testDir)).toEqual([
        "queue-worker/index.js",
      ]);
    });
  });

  describe("assertInstallationComplete", () => {
    it("names missing files in the error", async () => {
      createFiles(testDir, bundledFixtureFiles.filter((file) => file !== "queue-worker/wrangler.toml"));
      const { assertInstallationComplete } = await import("../src/lib/install.js");
      expect(() => assertInstallationComplete(bundleDir, testDir)).toThrow(
        "Alook installation is incomplete after installing bundled assets. Missing required files: queue-worker/wrangler.toml. Reinstall @alook/app and try again.",
      );
    });

    it("does not throw for a complete installation", async () => {
      createFiles(testDir, bundledFixtureFiles);
      const { assertInstallationComplete } = await import("../src/lib/install.js");
      expect(() => assertInstallationComplete(bundleDir, testDir)).not.toThrow();
    });

    it("limits the missing-file preview for corrupted installations", async () => {
      createFiles(bundleDir, Array.from(
        { length: 12 },
        (_, index) => `future-worker/chunk-${index}.js`,
      ));
      const { assertInstallationComplete } = await import("../src/lib/install.js");
      expect(() => assertInstallationComplete(bundleDir, testDir)).toThrow(
        /, and 7 more\. Reinstall @alook\/app and try again\.$/,
      );
    });
  });

  describe("symlink safety", () => {
    it("refuses a symlinked SELF_HOSTED_DIR before installing bundled files", async () => {
      if (process.platform === "win32") return;
      rmSync(testDir, { recursive: true, force: true });
      const targetDir = join(tmpdir(), `alook-test-symlink-target-${process.pid}`);
      mkdirSync(targetDir, { recursive: true });
      symlinkSync(targetDir, testDir);
      try {
        const { prepareSelfHosted } = await import("../src/lib/prepare-self-hosted.js");
        expect(() =>
          prepareSelfHosted({ web: 3000, api: 8791, emailWorker: 8787, wsDo: 8789, queueWorker: 8790 }),
        ).toThrow(/Refusing non-directory self-hosted path/);
      } finally {
        rmSync(testDir, { force: true });
        rmSync(targetDir, { recursive: true, force: true });
      }
    });
  });
});

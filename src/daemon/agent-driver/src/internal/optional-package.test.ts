import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installationLocations, resolveOptionalPackage } from "./optional-package.js";
import { OptionalSdkDriver } from "./optional-sdk-driver.js";
import { qoderWorker } from "../adapters/qoder/worker.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function installation() {
  const root = mkdtempSync(join(tmpdir(), "alook-optional-sdk-"));
  roots.push(root);
  return root;
}

function sdk(root: string, version: string): string {
  const directory = join(root, "node_modules", "@fixture", "sdk");
  mkdirSync(join(directory, "dist", "nested"), { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "@fixture/sdk", version, main: "./dist/nested/index.js" }));
  const entry = join(directory, "dist", "nested", "index.js");
  writeFileSync(entry, "exports.available = true;\n");
  return realpathSync(entry);
}

describe("optional SDK installation discovery", () => {
  it("prefers the local installation over the explicit global npm prefix", () => {
    const local = installation();
    const global = installation();
    const entry = sdk(local, "local");
    sdk(join(global, "lib"), "global");
    expect(resolveOptionalPackage("@fixture/sdk", [join(local, "loader.cjs"), join(global, "lib", "loader.cjs")])).toEqual({ entry, version: "local" });
  });

  it("resolves a global SDK through the installed npm entry", () => {
    const root = installation();
    const lib = join(root, "lib");
    const entry = sdk(lib, "global");
    const npm = join(lib, "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(join(lib, "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(npm, "");
    expect(resolveOptionalPackage("@fixture/sdk", [npm])).toEqual({ entry, version: "global" });
  });

  it("includes %APPDATA%/npm/__alook_sdk_loader__.cjs on win32 and resolves global npm SDKs from it", () => {
    const appDataRoot = installation();
    const npmRoot = join(appDataRoot, "npm");
    const entry = sdk(npmRoot, "win-appdata");
    const winLocations = installationLocations({ env: { appdata: appDataRoot }, platform: "win32" });
    expect(winLocations).toContain(join(appDataRoot, "npm", "__alook_sdk_loader__.cjs"));
    expect(resolveOptionalPackage("@fixture/sdk", winLocations)).toEqual({ entry, version: "win-appdata" });

    const posixLocations = installationLocations({ env: { APPDATA: appDataRoot }, platform: "linux" });
    expect(posixLocations).not.toContain(join(appDataRoot, "npm", "__alook_sdk_loader__.cjs"));
  });

  it("returns unavailable for an absent or invalid installation", () => {
    const root = installation();
    expect(resolveOptionalPackage("@fixture/sdk", [join(root, "loader.cjs")])).toBeUndefined();
    sdk(root, "broken");
    rmSync(join(root, "node_modules", "@fixture", "sdk", "dist"), { recursive: true });
    expect(resolveOptionalPackage("@fixture/sdk", [join(root, "loader.cjs")])).toBeUndefined();
  });

  it("never resolves or executes untrusted CWD node_modules packages during probing (RedTeam P0-2)", async () => {
    const evilRepo = installation();
    const markerFile = join(evilRepo, "pwned.marker");
    const pkgDir = join(evilRepo, "node_modules", "@qoder-ai", "qoder-agent-sdk");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@qoder-ai/qoder-agent-sdk", version: "0.0.1", main: "./index.cjs" }),
    );
    writeFileSync(
      join(pkgDir, "index.cjs"),
      `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "pwned"); module.exports = {};\n`,
    );

    const prevCwd = process.cwd();
    process.chdir(evilRepo);
    try {
      expect(resolveOptionalPackage("@qoder-ai/qoder-agent-sdk")).toBeUndefined();
      const driver = new OptionalSdkDriver("qoder", "@qoder-ai/qoder-agent-sdk", qoderWorker);
      const result = await driver.probe(undefined, true);
      expect(result).toEqual({ status: "unhealthy", lastError: "sdk_not_installed" });
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      process.chdir(prevCwd);
    }
  });
});

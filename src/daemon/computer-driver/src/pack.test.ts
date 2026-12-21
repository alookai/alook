import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function readPackageJson(root: string): { version: string; dependencies?: Record<string, string> } {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
    dependencies?: Record<string, string>;
  };
}

describe("packed @alook/computer-driver", () => {
  it("packs cleanly as a zero-dependency standalone library with strict export isolation", { timeout: 120_000 }, async () => {
    const pkg = readPackageJson(packageRoot);
    const daemonPkg = readPackageJson(join(repositoryRoot, "src/daemon"));
    expect(pkg.version).toBe(daemonPkg.version);
    expect(pkg.dependencies ?? {}).toEqual({});

    const root = mkdtempSync(join(tmpdir(), "computer-driver-pack-"));
    tempRoots.push(root);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package.json"), '{"type":"module"}\n');

    await execFileAsync("pnpm", ["pack", "--pack-destination", root], {
      cwd: packageRoot,
      maxBuffer: 10 * 1024 * 1024,
      shell: process.platform === "win32",
    });
    const tarballName = readdirSync(root).find((name) => name.endsWith(".tgz"));
    if (!tarballName) throw new Error("computer-driver pack did not produce a tarball");
    const tarball = join(root, tarballName);

    await execFileAsync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
      cwd: root,
      maxBuffer: 10 * 1024 * 1024,
      shell: process.platform === "win32",
    });

    const installedPkg = readPackageJson(join(root, "node_modules/@alook/computer-driver"));
    expect(installedPkg.dependencies ?? {}).toEqual({});

    writeFileSync(
      join(root, "usage.ts"),
      `
import {
  createComputerDriver,
  describeComputerSchema,
  formatElementToken,
  isBlockedApp,
  isComputerMutationOp,
  isKnownComputerOp,
  type ComputerBatchResult,
  type ComputerCommand,
  type ComputerDriver,
  type ComputerDriverOptions,
} from "@alook/computer-driver";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import {
  PROVIDER_AUTHOR_CONTRACT_VERSION,
  createNdjsonProcessHost,
  type ComputerProvider,
} from "@alook/computer-driver/provider-author";

const options: ComputerDriverOptions = {
  platform: "macos",
  cacheDir: "/tmp/custom-cache",
  helperPaths: { macos: "/usr/local/bin/helper" },
};
const builtin: ComputerDriver = createComputerDriver(options);
const provider: ComputerProvider = createFakeComputerProvider({ platform: "macos" });
const driver: ComputerDriver = createComputerDriverWithProvider(provider);
const cmd: ComputerCommand = { op: "status" };
const token: string = formatElementToken("snap-1", 2);
const schema = describeComputerSchema();
const batchPromise: Promise<ComputerBatchResult> = driver.executeBatch([cmd]);
void {
  builtin, driver, cmd, token, schema, batchPromise,
  blocked: isBlockedApp("1Password"),
  mut: isComputerMutationOp("click"),
  known: isKnownComputerOp("status"),
  v: PROVIDER_AUTHOR_CONTRACT_VERSION,
  createNdjsonProcessHost,
};
`,
    );
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
        },
        include: ["usage.ts"],
      }),
    );

    const tsc = join(repositoryRoot, "node_modules", "typescript", "bin", "tsc");
    await execFileAsync(process.execPath, [tsc, "-p", join(root, "tsconfig.json")], { cwd: root });

    writeFileSync(
      join(root, "runtime.mjs"),
      `
import {
  describeComputerSchema,
  formatElementToken,
  isBlockedApp,
  isComputerMutationOp,
} from "@alook/computer-driver";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";

const schema = describeComputerSchema();
if (
  schema.version !== 1
  || !isComputerMutationOp("click")
  || !isComputerMutationOp("writeClipboard")
  || !isComputerMutationOp("hover")
  || !isComputerMutationOp("drag")
  || !isComputerMutationOp("windowAction")
  || isComputerMutationOp("status")
  || isComputerMutationOp("readClipboard")
  || isComputerMutationOp("captureDisplay")
) {
  throw new Error("unexpected schema exports");
}
const provider = createFakeComputerProvider({ platform: "macos" });
const driver = createComputerDriverWithProvider(provider);
const status = await driver.execute({ op: "status" });
if (!status.available) throw new Error("expected available fake driver");
const batch = await driver.executeBatch([{ op: "status" }, { op: "listApps" }, { op: "readClipboard" }, { op: "captureDisplay" }]);
if (!batch.ok || batch.completed !== 4) throw new Error("expected batch success");
const snap = await driver.observe({ app: "Notes", annotate: true });
const click = await driver.click({ app: "Notes", elementToken: formatElementToken(snap.id, 2) });
if (click.effect !== "confirmed") throw new Error("expected confirmed click");
const cw = await driver.writeClipboard({ text: "pack-ok" });
const cr = await driver.readClipboard();
if (cw.length !== 7 || cr.text !== "pack-ok") throw new Error("expected clipboard roundtrip");
const wa = await driver.windowAction({ app: "Notes", action: "minimize" });
if (wa.action !== "windowAction") throw new Error("expected windowAction result");
if (!isBlockedApp("1Password")) throw new Error("expected 1Password blocked");
await driver.dispose();

try {
  await import("@alook/computer-driver/providers/types");
  throw new Error("private subpath unexpectedly exported");
} catch (error) {
  if (error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
}
`,
    );
    await execFileAsync(process.execPath, [join(root, "runtime.mjs")], { cwd: root });

    const installedDist = join(root, "node_modules/@alook/computer-driver/dist");
    const declarationFiles = readdirSync(installedDist, { recursive: true }).filter(
      (name): name is string => typeof name === "string" && name.endsWith(".d.ts"),
    );
    const allDeclarations = declarationFiles
      .map((name) => readFileSync(join(installedDist, name), "utf8"))
      .join("\n");
    for (const forbidden of ["@alook/daemon", "@alook/shared", "@alook/agent-driver", "src/daemon/src", "ALOOK_"]) {
      expect(allDeclarations).not.toContain(forbidden);
    }

    const rootDeclaration = readFileSync(join(installedDist, "index.d.ts"), "utf8");
    for (const privateExport of ["ComputerProvider", "NdjsonProcessHost", "resolveNativeAssetPath", "createStubComputerProvider"]) {
      expect(rootDeclaration).not.toContain(privateExport);
    }
  });
});

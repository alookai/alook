import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { execPackageManagerSync } from "./test-package-manager.js";

const execFileAsync = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const packageVersion = (JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
  version: string;
}).version;
const tempRoots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("packed daemon version", () => {
  it("reports the root package version from the real dist/cli bin", { timeout: 120_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-daemon-version-pack-"));
    tempRoots.push(root);
    execPackageManagerSync(
      ["pack", "--pack-destination", root],
      { cwd: packageRoot, maxBuffer: 10 * 1024 * 1024 },
    );
    const tarball = readdirSync(root).find((name) => name.endsWith(".tgz"));
    if (!tarball) throw new Error("daemon pack did not produce a tarball");
    await execFileAsync("tar", ["-xzf", join(root, tarball), "-C", root]);
    symlinkSync(join(packageRoot, "node_modules"), join(root, "package", "node_modules"), "junction");

    let activationBody: unknown;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        if (request.url?.includes("/analytics/events")) {
          response.writeHead(204);
          response.end();
          return;
        }
        activationBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "stop after version capture" }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");

    const baseDir = join(root, "daemon-data");
    await execFileAsync(
      process.execPath,
      [
        join(root, "package", "dist", "cli", "index.js"),
        "daemon",
        "start",
        "--machine-key",
        "cmt_packed_version_test",
        "--server-url",
        `http://127.0.0.1:${address.port}`,
        "--ws-url",
        `ws://127.0.0.1:${address.port}`,
        "--base-dir",
        baseDir,
      ],
      {
        env: {
          ...process.env,
          ALOOK_DATA_DIR: baseDir,
          ALOOK_PROJECT_ROOT: root,
        },
        maxBuffer: 10 * 1024 * 1024,
      },
    );

    expect(activationBody).toEqual(expect.objectContaining({ daemonVersion: packageVersion }));
    expect(packageVersion.length).toBeGreaterThan(0);

    const distDir = join(root, "package", "dist");
    const cliEntry = join(distDir, "cli", "index.js");
    const distFiles = readdirSync(distDir, { recursive: true })
      .filter((name): name is string => typeof name === "string" && name.endsWith(".js"));
    expect(distFiles.length).toBeGreaterThan(2);
    expect(statSync(cliEntry).size).toBeLessThan(512 * 1024);
    expect(statSync(join(distDir, "assets", "caveat-latin.woff2")).size).toBeGreaterThan(10_000);

    const versionRun = await execFileAsync(process.execPath, [cliEntry, "--version"], {
      maxBuffer: 10 * 1024 * 1024,
    });
    expect(versionRun.stdout).toBe(`${packageVersion}\n`);

    const shortVersionRun = await execFileAsync(process.execPath, [cliEntry, "-V"], {
      maxBuffer: 10 * 1024 * 1024,
    });
    expect(shortVersionRun.stdout).toBe(`${packageVersion}\n`);

    const helpRun = await execFileAsync(process.execPath, [cliEntry, "--help"], {
      maxBuffer: 10 * 1024 * 1024,
    });
    expect(helpRun.stdout).toContain("inbox");
    expect(helpRun.stdout).toContain("daemon");

    const listRun = await execFileAsync(
      process.execPath,
      [cliEntry, "daemon", "list", "--base-dir", join(root, "empty-daemon-data")],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    expect(listRun.stdout).toContain("No daemons");

    const oldNodePreload = join(root, "simulate-old-node.mjs");
    writeFileSync(
      oldNodePreload,
      'Object.defineProperty(process.versions, "node", { value: "18.19.0", configurable: true });\n',
    );
    const oldNodeFailure = await execFileAsync(
      process.execPath,
      ["--import", pathToFileURL(oldNodePreload).href, cliEntry, "--help"],
      { maxBuffer: 10 * 1024 * 1024 },
    ).then(
      () => { throw new Error("expected packed CLI to reject Node 18.19.0"); },
      (error: unknown) => error as { code?: number; stdout?: string; stderr?: string },
    );
    expect(oldNodeFailure.code).toBe(1);
    expect(oldNodeFailure.stdout).toBe("");
    expect(oldNodeFailure.stderr).toContain("@alook/daemon requires Node.js >= 22.12 (detected v18.19.0)");
    expect(oldNodeFailure.stderr).toContain("Upgrade Node.js to 22.12 or newer");
  });
});

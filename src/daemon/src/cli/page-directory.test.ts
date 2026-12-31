import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { preparePageDirectory, readPageFileBounded } from "./page-directory.js";
import { extractPageZipEntry, readPageZipEntries } from "./page-zip.js";

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "page-directory-test-"));
  roots.push(root);
  await writeFile(join(root, "index.html"), "<!doctype html><title>Test</title><h1>Hello</h1>");
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("packs a static HTML directory without requiring .artifact.json and excludes unrelated files", async () => {
  const root = await fixture();
  for (const name of [".git", "node_modules", "assets/node_modules"]) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "private"), "excluded");
  }
  await writeFile(join(root, ".env"), "excluded");
  await writeFile(join(root, ".DS_Store"), "excluded");
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "assets", "app.js"), "console.log('ok');");

  const prepared = await preparePageDirectory(root);
  expect(prepared.type).toBe("page");
  const inspected = readPageZipEntries(prepared.bytes);
  expect(inspected.top).toBe("page");
  expect(inspected.files.map(file => file.path)).toEqual(["assets/app.js", "index.html"]);
  expect(extractPageZipEntry(prepared.bytes, inspected.files[1]!).toString()).toContain("<title>Test</title>");
});

it("rejects non-static .artifact.json types, invalid JSON, missing index.html, and symlinks", async () => {
  const root = await fixture();
  await writeFile(join(root, ".artifact.json"), "not JSON");
  await expect(preparePageDirectory(root)).rejects.toThrow("valid UTF-8 JSON object");
  await writeFile(join(root, ".artifact.json"), JSON.stringify({ type: "docs" }));
  await expect(preparePageDirectory(root)).rejects.toThrow("Only static HTML Pages");
  await writeFile(join(root, ".artifact.json"), JSON.stringify({ type: "page", title: "Valid" }));
  expect((await preparePageDirectory(root)).type).toBe("page");
  await writeFile(join(root, ".artifact.json"), JSON.stringify({ type: "game", title: "Arcade" }));
  expect((await preparePageDirectory(root)).type).toBe("game");
  expect((await preparePageDirectory(root, "game")).type).toBe("game");
  await rm(join(root, "index.html"));
  await expect(preparePageDirectory(root)).rejects.toThrow("requires root index.html");
  await writeFile(join(root, "index.html"), "<h1>Back</h1>");
  if (process.platform !== "win32") {
    await symlink("/etc/hosts", join(root, "leak"));
    await expect(preparePageDirectory(root)).rejects.toThrow("symbolic links");
  }
});

it("rejects expanded files over the bound before reading their data", async () => {
  const root = await fixture();
  const fs = await import("node:fs/promises");
  const file = await fs.open(join(root, "large"), "w");
  await file.truncate(32 * 1024 * 1024 + 1);
  await file.close();
  await expect(preparePageDirectory(root)).rejects.toThrow("32 MiB");
});

it("rejects directories exceeding the 2,000-file upload bound", async () => {
  const root = await fixture();
  await Promise.all(Array.from({ length: 2000 }, (_, i) => writeFile(join(root, `file-${i}`), "x")));
  await expect(preparePageDirectory(root)).rejects.toThrow("2000 files");
}, 30_000);

it("rejects incompressible archives exceeding the 16 MiB compressed upload bound", async () => {
  const root = await fixture();
  const { randomBytes } = await import("node:crypto");
  await writeFile(join(root, "noise.bin"), randomBytes(17 * 1024 * 1024));
  await expect(preparePageDirectory(root)).rejects.toThrow("16 MiB compressed");
}, 30_000);

it("bounds chunked growth reads and aborts sibling workers when the unpacked budget is exceeded", async () => {
  const root = await fixture();
  const payload = Buffer.alloc(128, 0x61);
  const grew = join(root, "grew.txt");
  await writeFile(grew, payload);

  const okBudget = { remaining: 256, aborted: false };
  expect(Buffer.from(await readPageFileBounded(grew, 16, okBudget)).equals(payload)).toBe(true);
  expect(okBudget).toEqual({ remaining: 128, aborted: false });

  const tightBudget = { remaining: 64, aborted: false };
  await expect(readPageFileBounded(grew, 16, tightBudget)).rejects.toThrow("32 MiB unpacked");
  expect(tightBudget.aborted).toBe(true);
  expect((await readPageFileBounded(join(root, "missing.txt"), 16, tightBudget)).byteLength).toBe(0);
});

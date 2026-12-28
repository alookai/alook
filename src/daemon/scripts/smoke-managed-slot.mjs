import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

function parseArgs(argv) {
  const opts = { requireMacosHelper: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--tarball") opts.tarball = argv[++i];
    else if (flag === "--expected-version") opts.expectedVersion = argv[++i];
    else if (flag === "--require-macos-helper") opts.requireMacosHelper = true;
    else throw new Error(`Unknown flag: ${flag}`);
  }
  return opts;
}

function inspectTarArchive(gzBytes) {
  const tar = gunzipSync(gzBytes);
  const entries = [];
  let offset = 0;
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const fullPath = prefix ? `${prefix}/${name}` : name;
    const mode = Number.parseInt(header.subarray(100, 108).toString("ascii").replace(/\0.*$/, "").trim(), 8);
    const size = Number.parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
    const typeFlag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    entries.push({ path: fullPath, mode, size, typeFlag });
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

function assertPortableJsBundle(rootDir, currentDir = rootDir) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const absPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      assertPortableJsBundle(rootDir, absPath);
      continue;
    }
    if (!/\.(?:js|mjs|cjs)$/i.test(entry.name)) continue;
    const text = readFileSync(absPath, "utf8");
    const relPath = absPath.slice(rootDir.length + 1).replaceAll("\\", "/");
    assert(!text.includes("file:///"), `Managed slot JS leaks build-host file:/// URL in ${relPath}`);
    assert(!/node_modules[\\/]\.pnpm/.test(text), `Managed slot JS leaks pnpm store path in ${relPath}`);
  }
}

export function runManagedSlotSmoke({ tarball, expectedVersion, requireMacosHelper = false }) {
  const tarballPath = resolve(tarball);
  assert(existsSync(tarballPath), `Managed slot tarball not found: ${tarballPath}`);
  const gzBytes = readFileSync(tarballPath);
  assert(gzBytes.byteLength > 0 && gzBytes.byteLength <= 32 * 1024 * 1024, "Tarball size out of bounds");

  const entries = inspectTarArchive(gzBytes);
  const fileEntries = entries.filter((e) => e.typeFlag === "0");
  assert(fileEntries.length > 0 && fileEntries.length <= 128, `Unexpected file count: ${fileEntries.length}`);
  const totalUncompressed = fileEntries.reduce((sum, e) => sum + e.size, 0);
  assert(totalUncompressed <= 32 * 1024 * 1024, `Uncompressed size exceeded 32 MiB: ${totalUncompressed}`);

  for (const entry of entries) {
    assert(entry.typeFlag === "0" || entry.typeFlag === "5", `Disallowed tar typeflag ${entry.typeFlag} on ${entry.path}`);
    assert(!entry.path.split("/").some((seg) => seg.toLowerCase() === "node_modules"), `Forbidden node_modules entry: ${entry.path}`);
  }

  const cliEntryMeta = fileEntries.find((e) => e.path === "dist/cli/index.js");
  assert(cliEntryMeta, "dist/cli/index.js missing from tarball");
  assert.equal(cliEntryMeta.mode & 0o777, 0o755, "dist/cli/index.js must be mode 0755 in tar header");

  const requiredComputerUseAssets = [
    "dist/assets/computer-driver/windows/runtime.ps1",
    "dist/assets/computer-driver/windows/primitives.cs",
    "dist/assets/computer-driver/linux/runtime.py",
    "dist/assets/computer-driver/linux/primitives.py",
  ];
  for (const relPath of requiredComputerUseAssets) {
    const assetMeta = fileEntries.find((e) => e.path === relPath);
    assert(assetMeta && assetMeta.size > 0, `Missing or empty Computer Use asset in tarball: ${relPath}`);
  }

  const macosHelperMeta = fileEntries.find((e) => e.path === "dist/assets/computer-driver/macos/alook-computer-macos");
  if (requireMacosHelper) {
    assert(macosHelperMeta, "Expected alook-computer-macos helper in managed slot tarball");
  }
  if (macosHelperMeta) {
    assert.equal(macosHelperMeta.mode & 0o777, 0o755, "alook-computer-macos must be mode 0755 in tar header");
  }

  const isolatedRoot = mkdtempSync(join(tmpdir(), "alook-managed-slot-smoke-"));
  try {
    execFileSync("tar", ["-xzf", tarballPath, "-C", isolatedRoot], { stdio: "pipe" });

    assert(!existsSync(join(isolatedRoot, "node_modules")), "Isolated slot must have zero node_modules");
    const pkg = JSON.parse(readFileSync(join(isolatedRoot, "package.json"), "utf8"));
    assert.equal(pkg.type, "module");
    if (expectedVersion) {
      assert.equal(pkg.version, expectedVersion);
    }

    const fontPath = join(isolatedRoot, "dist/assets/caveat-latin.woff2");
    assert(statSync(fontPath).size > 10_000, "Bundled caveat-latin.woff2 font missing or truncated");

    const jsquashFiles = readdirSync(join(isolatedRoot, "dist/assets/jsquash")).sort();
    assert.deepEqual(jsquashFiles, [
      "mozjpeg_dec.wasm",
      "mozjpeg_enc.wasm",
      "squoosh_png_bg.wasm",
      "squoosh_resize_bg.wasm",
      "webp_dec.wasm",
      "webp_enc.wasm",
      "webp_enc_simd.wasm",
    ]);

    const quickJsPkg = JSON.parse(readFileSync(join(isolatedRoot, "dist/assets/quickjs/package.json"), "utf8"));
    assert.equal(quickJsPkg.type, "commonjs");
    for (const relPath of [
      "dist/assets/quickjs/variant/index.js",
      "dist/assets/quickjs/variant/ffi.js",
      "dist/assets/quickjs/variant/emscripten-module.cjs",
      "dist/assets/quickjs/variant/emscripten-module.wasm",
    ]) {
      assert(statSync(join(isolatedRoot, relPath)).size > 0, `Missing QuickJS variant asset: ${relPath}`);
    }
    assertPortableJsBundle(isolatedRoot);

    for (const relPath of requiredComputerUseAssets) {
      const diskPath = join(isolatedRoot, relPath);
      const st = lstatSync(diskPath);
      assert(st.isFile() && !st.isSymbolicLink() && st.size > 0, `Computer Use asset missing or empty on disk: ${relPath}`);
    }

    if (macosHelperMeta && process.platform !== "win32") {
      const helperDiskPath = join(isolatedRoot, "dist/assets/computer-driver/macos/alook-computer-macos");
      const helperStat = lstatSync(helperDiskPath);
      assert(helperStat.isFile() && !helperStat.isSymbolicLink());
      assert.equal(helperStat.mode & 0o111, 0o111, "alook-computer-macos must remain executable on disk");
    }

    const cliPath = join(isolatedRoot, "dist/cli/index.js");
    const versionOut = execFileSync(process.execPath, [cliPath, "--version"], {
      cwd: isolatedRoot,
      encoding: "utf8",
    });
    assert.equal(versionOut, `${pkg.version}\n`, `CLI --version output mismatch: ${JSON.stringify(versionOut)}`);

    const helpOut = execFileSync(process.execPath, [cliPath, "--help"], {
      cwd: isolatedRoot,
      encoding: "utf8",
    });
    assert(helpOut.includes("inbox") && helpOut.includes("daemon"), "CLI --help output incomplete");

    const listOut = execFileSync(
      process.execPath,
      [cliPath, "daemon", "list", "--base-dir", join(isolatedRoot, "empty-data")],
      { cwd: isolatedRoot, encoding: "utf8" },
    );
    assert(listOut.includes("No daemons"), "CLI daemon list failed in zero-node_modules slot");

    // Verify Node < 22.12 guard from isolated slot.
    const oldNodePreload = join(isolatedRoot, "simulate-old-node.mjs");
    writeFileSync(
      oldNodePreload,
      'Object.defineProperty(process.versions, "node", { value: "18.19.0", configurable: true });\n',
    );
    let rejectedOldNode = false;
    try {
      execFileSync(process.execPath, ["--import", pathToFileURL(oldNodePreload).href, cliPath, "--help"], {
        cwd: isolatedRoot,
        stdio: "pipe",
      });
    } catch (error) {
      const stderr = String(error?.stderr ?? "");
      assert(stderr.includes("requires Node.js >= 22.12 (detected v18.19.0)"));
      rejectedOldNode = true;
    }
    assert(rejectedOldNode, "Expected isolated slot CLI to reject Node 18.19.0");

    // Exercise QuickJS PII worker + all @jsquash WASM codecs directly inside the isolated zero-node_modules dir.
    const runtimeProbe = join(isolatedRoot, "runtime-probe.mjs");
    writeFileSync(
      runtimeProbe,
      `
import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import {
  PiiRunner,
  compilePiiSource,
  decodeRasterImage,
  encodeRasterJpeg,
  encodeRasterPng,
  encodeRasterWebp,
  resizeRasterImage,
} from "./dist/index.js";

const code = compilePiiSource(
  'export default function(text) { const needle = ["SECRET", "PII", "TOKEN"].join("_"); '
  + "return text.indexOf(needle) !== -1; }",
);
const runner = new PiiRunner();
try {
  const blocked = await runner.evaluate([{ id: "smoke", code }], "contains SECRET_PII_TOKEN here");
  const clean = await runner.evaluate([{ id: "smoke", code }], "clean hello world");
  assert.equal(blocked, true);
  assert.equal(clean, false);
} finally {
  await runner.close();
}

// Prove QuickJS loads emscripten-module.wasm from this unpacked slot (never a
// build-host node_modules fallback) and emits a redacted init error code.
const wasmPath = "./dist/assets/quickjs/variant/emscripten-module.wasm";
const backupPath = wasmPath + ".bak";
renameSync(wasmPath, backupPath);
const warnings = [];
const missingWasmRunner = new PiiRunner({ log: { warn: (message, fields) => warnings.push({ message, fields }) } });
try {
  await assert.rejects(
    () => missingWasmRunner.evaluate([{ id: "smoke", code }], "hello"),
    (err) => err && err.code === "PII_UNAVAILABLE",
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].fields?.reason, "ENOENT");
} finally {
  await missingWasmRunner.close();
  renameSync(backupPath, wasmPath);
}

const width = 64;
const height = 48;
const data = new Uint8ClampedArray(width * height * 4);
for (let i = 0; i < data.length; i += 4) {
  data[i] = 0x22;
  data[i + 1] = 0x88;
  data[i + 2] = 0xcc;
  data[i + 3] = 0xff;
}
const rawImage = { width, height, data };
const pngBytes = await encodeRasterPng(rawImage);
const decodedPng = await decodeRasterImage(pngBytes);
assert.equal(decodedPng.format, "png");
assert.equal(decodedPng.image.width, width);
assert.equal(decodedPng.image.height, height);

const resized = await resizeRasterImage(decodedPng.image, { width: 32, height: 24, fit: "inside" });
assert.equal(resized.width, 32);
assert.equal(resized.height, 24);

const jpegBytes = await encodeRasterJpeg(resized, 80);
const decodedJpeg = await decodeRasterImage(jpegBytes);
assert.equal(decodedJpeg.format, "jpeg");
assert.equal(decodedJpeg.image.width, 32);
assert.equal(decodedJpeg.image.height, 24);

const webpBytes = await encodeRasterWebp(resized, 80);
const decodedWebp = await decodeRasterImage(webpBytes);
assert.equal(decodedWebp.format, "webp");
assert.equal(decodedWebp.image.width, 32);
assert.equal(decodedWebp.image.height, 24);

process.stdout.write(JSON.stringify({
  ok: true,
  pngBytes: pngBytes.byteLength,
  jpegBytes: jpegBytes.byteLength,
  webpBytes: webpBytes.byteLength,
}) + "\\n");
`,
      "utf8",
    );

    const probeStdout = execFileSync(process.execPath, [runtimeProbe], {
      cwd: isolatedRoot,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 30_000,
    });
    const probeJson = JSON.parse(probeStdout.trim());
    assert.equal(probeJson.ok, true);
    return {
      ok: true,
      version: pkg.version,
      fileCount: fileEntries.length,
      uncompressedBytes: totalUncompressed,
      hasMacosHelper: Boolean(macosHelperMeta),
      probe: probeJson,
    };
  } finally {
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.tarball) throw new Error("--tarball is required");
  const result = runManagedSlotSmoke(opts);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

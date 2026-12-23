import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const DAEMON_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(DAEMON_ROOT, "../..");
const EXECUTABLE_PATHS = new Set([
  "dist/cli/index.js",
  "dist/assets/computer-driver/macos/alook-computer-macos",
]);

const COMPUTER_DRIVER_SCRIPT_ASSETS = [
  "windows/runtime.ps1",
  "windows/primitives.cs",
  "linux/runtime.py",
  "linux/primitives.py",
];

const JSQUASH_WASM_SPECIFIERS = [
  "@jsquash/png/codec/pkg/squoosh_png_bg.wasm",
  "@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm",
  "@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm",
  "@jsquash/webp/codec/dec/webp_dec.wasm",
  "@jsquash/webp/codec/enc/webp_enc.wasm",
  "@jsquash/webp/codec/enc/webp_enc_simd.wasm",
  "@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm",
];

function buildNodeLauncherSource() {
  return `#!/usr/bin/env node
const raw = typeof process !== "undefined" && process.versions && typeof process.versions.node === "string"
  ? process.versions.node
  : "";
const match = /^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([^+]+))?(?:\\+.*)?$/.exec(raw.trim());
const major = match ? Number(match[1]) : 0;
const minor = match ? Number(match[2]) : 0;
const patch = match ? Number(match[3]) : 0;
const prerelease = match ? match[4] : undefined;
const supported = Boolean(match) && (
  major > 22
  || (major === 22 && minor > 12)
  || (major === 22 && minor === 12 && (patch > 0 || !prerelease))
);
if (!supported) {
  const trimmed = raw.trim();
  const detected = trimmed ? "v" + trimmed.replace(/^v/i, "") : "unknown";
  process.stderr.write(
    "Error: @alook/daemon requires Node.js >= 22.12 (detected " + detected + "). Upgrade Node.js to 22.12 or newer (or switch your active version with nvm/fnm/volta) and try again.\\n",
  );
  process.exit(1);
}
import("./main.js").then(
  function (mod) {
    return mod.main().then(function (code) {
      process.stdout.write("", function () {
        process.exit(code);
      });
    });
  },
  function (error) {
    process.stderr.write((error && error.stack ? error.stack : String(error)) + "\\n");
    process.exit(1);
  },
);
`;
}

function writeOctalField(buffer, offset, length, value) {
  const encoded = value.toString(8).padStart(length - 1, "0");
  if (encoded.length >= length) {
    throw new Error(`Value ${value} overflows tar octal field of length ${length}`);
  }
  buffer.write(encoded, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function splitUstarPath(relPath) {
  if (Buffer.byteLength(relPath, "utf8") <= 100) {
    return { name: relPath, prefix: "" };
  }
  const slashIndex = relPath.lastIndexOf("/");
  if (slashIndex <= 0) {
    throw new Error(`Tar entry path too long for ustar: ${relPath}`);
  }
  const prefix = relPath.slice(0, slashIndex);
  const name = relPath.slice(slashIndex + 1);
  if (Buffer.byteLength(name, "utf8") > 100 || Buffer.byteLength(prefix, "utf8") > 155) {
    throw new Error(`Tar entry path exceeds ustar limits: ${relPath}`);
  }
  return { name, prefix };
}

function createUstarHeader(relPath, size, mode, typeFlag) {
  const header = Buffer.alloc(512, 0);
  const { name, prefix } = splitUstarPath(relPath);
  header.write(name, 0, 100, "utf8");
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) {
    header.write(prefix, 345, 155, "utf8");
  }
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i];
  }
  const sumStr = checksum.toString(8).padStart(6, "0");
  header.write(sumStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function collectFilesRecursively(rootDir, currentDir = rootDir, entries = []) {
  const items = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const item of items) {
    const absPath = join(currentDir, item.name);
    const stat = lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in managed slot staging dir: ${absPath}`);
    }
    const relPath = absPath.slice(rootDir.length + 1).replaceAll("\\", "/");
    if (relPath === "node_modules" || relPath.startsWith("node_modules/")) {
      throw new Error(`Refusing node_modules entry in managed slot: ${relPath}`);
    }
    if (stat.isDirectory()) {
      collectFilesRecursively(rootDir, absPath, entries);
      continue;
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing non-regular file in managed slot: ${absPath}`);
    }
    const content = readFileSync(absPath);
    const mode = EXECUTABLE_PATHS.has(relPath) ? 0o755 : 0o644;
    entries.push({ relPath, content, mode });
  }
  return entries;
}

export function createDeterministicTarGz(stageDir) {
  const files = collectFilesRecursively(stageDir);
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const chunks = [];
  const seenDirs = new Set();

  for (const file of files) {
    const parts = file.relPath.split("/");
    let dirPrefix = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      dirPrefix = dirPrefix ? `${dirPrefix}/${parts[i]}` : parts[i];
      if (!seenDirs.has(dirPrefix)) {
        seenDirs.add(dirPrefix);
        chunks.push(createUstarHeader(`${dirPrefix}/`, 0, 0o755, "5"));
      }
    }
    chunks.push(createUstarHeader(file.relPath, file.content.byteLength, file.mode, "0"));
    chunks.push(file.content);
    const remainder = file.content.byteLength % 512;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }

  chunks.push(Buffer.alloc(1024, 0));
  const tarBuffer = Buffer.concat(chunks);
  const gzBuffer = gzipSync(tarBuffer, { level: 9, mtime: 0 });
  return {
    gzBuffer,
    fileCount: files.length,
    uncompressedBytes: files.reduce((sum, entry) => sum + entry.content.byteLength, 0),
    entries: files.map((entry) => ({ path: entry.relPath, size: entry.content.byteLength, mode: entry.mode })),
  };
}

function stageQuickJsAssets(daemonRequire, assetsDir, bunExecutable) {
  const quickJsDir = join(assetsDir, "quickjs");
  const coreDir = join(quickJsDir, "core");
  const variantDir = join(quickJsDir, "variant");
  mkdirSync(coreDir, { recursive: true });
  mkdirSync(variantDir, { recursive: true });

  writeFileSync(join(quickJsDir, "package.json"), '{\n  "type": "commonjs"\n}\n', "utf8");

  const coreEntry = daemonRequire.resolve("quickjs-emscripten-core");
  execFileSync(
    bunExecutable,
    [
      "build",
      coreEntry,
      "--outfile",
      join(coreDir, "index.js"),
      "--target",
      "node",
      "--format",
      "cjs",
      "--minify",
    ],
    { cwd: DAEMON_ROOT, stdio: "pipe" },
  );

  const variantEntry = daemonRequire.resolve("@jitl/quickjs-wasmfile-release-sync");
  const variantDistDir = dirname(variantEntry);
  execFileSync(
    bunExecutable,
    [
      "build",
      variantEntry,
      "--outfile",
      join(variantDir, "index.js"),
      "--target",
      "node",
      "--format",
      "cjs",
      "--minify",
    ],
    { cwd: DAEMON_ROOT, stdio: "pipe" },
  );
  copyFileSync(join(variantDistDir, "emscripten-module.wasm"), join(variantDir, "emscripten-module.wasm"));
}

function stageJsquashWasmAssets(daemonRequire, assetsDir) {
  const jsquashDir = join(assetsDir, "jsquash");
  mkdirSync(jsquashDir, { recursive: true });
  for (const specifier of JSQUASH_WASM_SPECIFIERS) {
    const resolved = daemonRequire.resolve(specifier);
    copyFileSync(resolved, join(jsquashDir, basename(resolved)));
  }
}

export function buildManagedSlot(options = {}) {
  const pkg = JSON.parse(readFileSync(join(DAEMON_ROOT, "package.json"), "utf8"));
  const version = options.version || pkg.version;
  const outPath = resolve(
    options.outPath || join(DAEMON_ROOT, "dist-managed", `alook-daemon-${version}.tar.gz`),
  );
  const stageDir = options.stageDir
    ? resolve(options.stageDir)
    : mkdtempSync(join(tmpdir(), "alook-daemon-slot-stage-"));
  const ownsStageDir = !options.stageDir;

  try {
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });

    const bunExecutable = process.env.ALOOK_TASK_BUN || "bun";
    const stageDistDir = join(stageDir, "dist");
    execFileSync(
      bunExecutable,
      [
        "build",
        "src/index.ts",
        "src/cli/index.ts",
        "--outdir",
        stageDistDir,
        "--root",
        "src",
        "--target",
        "node",
        "--format",
        "esm",
        "--splitting",
        "--minify",
        "--external",
        "quickjs-emscripten-core",
        "--external",
        "@jitl/quickjs-wasmfile-release-sync",
      ],
      { cwd: DAEMON_ROOT, stdio: "inherit" },
    );

    const cliBinPath = join(stageDistDir, "cli", "index.js");
    const cliMainPath = join(stageDistDir, "cli", "main.js");
    const rawBin = readFileSync(cliBinPath, "utf8");
    const shebang = "#!/usr/bin/env node\n";
    writeFileSync(cliMainPath, rawBin.startsWith(shebang) ? rawBin.slice(shebang.length) : rawBin, "utf8");
    writeFileSync(cliBinPath, buildNodeLauncherSource(), "utf8");
    chmodSync(cliBinPath, 0o755);

    const assetsDir = join(stageDistDir, "assets");
    mkdirSync(assetsDir, { recursive: true });

    const daemonRequire = createRequire(join(DAEMON_ROOT, "package.json"));
    stageQuickJsAssets(daemonRequire, assetsDir, bunExecutable);
    stageJsquashWasmAssets(daemonRequire, assetsDir);

    const caveatFontSrc = resolve(DAEMON_ROOT, "../web/public/fonts/caveat-latin.woff2");
    copyFileSync(caveatFontSrc, join(assetsDir, "caveat-latin.woff2"));

    for (const rel of COMPUTER_DRIVER_SCRIPT_ASSETS) {
      const candidates = [
        join(DAEMON_ROOT, "computer-driver", "assets", rel),
        join(DAEMON_ROOT, "dist", "assets", "computer-driver", rel),
      ];
      const srcPath = candidates.find((candidate) => existsSync(candidate));
      if (!srcPath) {
        throw new Error(`Missing required Computer Use asset for managed slot: ${rel}`);
      }
      const destPath = join(assetsDir, "computer-driver", rel);
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(srcPath, destPath);
    }

    const macosHelperCandidates = [
      join(DAEMON_ROOT, "computer-driver", "assets", "macos", "alook-computer-macos"),
      join(DAEMON_ROOT, "dist", "assets", "computer-driver", "macos", "alook-computer-macos"),
    ];
    const macosHelperSrc = macosHelperCandidates.find((candidate) => existsSync(candidate));
    let hasMacosHelper = false;
    if (macosHelperSrc) {
      const macosHelperDestDir = join(assetsDir, "computer-driver", "macos");
      mkdirSync(macosHelperDestDir, { recursive: true });
      const macosHelperDest = join(macosHelperDestDir, "alook-computer-macos");
      copyFileSync(macosHelperSrc, macosHelperDest);
      chmodSync(macosHelperDest, 0o755);
      hasMacosHelper = true;
    }

    const minimalPkg = {
      name: pkg.name,
      version,
      type: "module",
      main: "./dist/index.js",
      bin: {
        "alook-daemon": "dist/cli/index.js",
      },
      engines: pkg.engines,
    };
    writeFileSync(join(stageDir, "package.json"), `${JSON.stringify(minimalPkg, null, 2)}\n`, "utf8");

    const licenseSrc = join(REPO_ROOT, "LICENSE");
    if (existsSync(licenseSrc)) {
      copyFileSync(licenseSrc, join(stageDir, "LICENSE"));
    }
    const noticesSrc = join(DAEMON_ROOT, "THIRD_PARTY_NOTICES.md");
    if (existsSync(noticesSrc)) {
      copyFileSync(noticesSrc, join(stageDir, "THIRD_PARTY_NOTICES.md"));
    }

    const packed = createDeterministicTarGz(stageDir);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, packed.gzBuffer);
    const sha256 = createHash("sha256").update(packed.gzBuffer).digest("hex");

    return {
      version,
      outPath,
      sha256,
      sizeBytes: packed.gzBuffer.byteLength,
      fileCount: packed.fileCount,
      uncompressedBytes: packed.uncompressedBytes,
      hasMacosHelper,
      entries: packed.entries,
    };
  } finally {
    if (ownsStageDir && !options.keepStage) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--out") {
      opts.outPath = argv[++i];
    } else if (flag === "--version") {
      opts.version = argv[++i];
    } else if (flag === "--stage-dir") {
      opts.stageDir = argv[++i];
    } else if (flag === "--keep-stage") {
      opts.keepStage = true;
    } else {
      throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = buildManagedSlot(parseCliArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify({
    version: result.version,
    outPath: result.outPath,
    sha256: result.sha256,
    sizeBytes: result.sizeBytes,
    fileCount: result.fileCount,
    uncompressedBytes: result.uncompressedBytes,
    hasMacosHelper: result.hasMacosHelper,
  }, null, 2)}\n`);
}

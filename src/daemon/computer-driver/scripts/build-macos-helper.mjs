import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const sourcePath = resolve(packageRoot, "assets/macos/main.swift");

const FRAMEWORKS = [
  "AppKit", "ApplicationServices", "CoreGraphics", "CoreImage",
  "CoreMedia", "ImageIO", "ScreenCaptureKit", "UniformTypeIdentifiers",
];

function parseOutPath(argv) {
  const idx = argv.indexOf("--out");
  if (idx !== -1 && argv[idx + 1]) return resolve(argv[idx + 1]);
  return resolve(packageRoot, "assets/macos/alook-computer-macos");
}

function compileArch(target, outFile) {
  execFileSync(
    "swiftc",
    [
      "-O",
      "-target", target,
      ...FRAMEWORKS.flatMap((fw) => ["-framework", fw]),
      sourcePath,
      "-o", outFile,
    ],
    { stdio: "inherit" },
  );
  execFileSync("strip", ["-x", outFile], { stdio: "inherit" });
}

if (process.platform !== "darwin") {
  console.error("build-macos-helper.mjs requires macOS (darwin).");
  process.exit(1);
}

const outPath = parseOutPath(process.argv.slice(2));
const scratch = mkdtempSync(join(tmpdir(), "computer-driver-macos-build-"));
try {
  const arm64Out = join(scratch, "helper-arm64");
  const x64Out = join(scratch, "helper-x86_64");
  compileArch("arm64-apple-macos13.4", arm64Out);
  compileArch("x86_64-apple-macos13.4", x64Out);
  mkdirSync(dirname(outPath), { recursive: true });
  execFileSync("lipo", ["-create", arm64Out, x64Out, "-output", outPath], { stdio: "inherit" });
  chmodSync(outPath, 0o755);
  const bytes = statSync(outPath).size;
  console.log(`Built universal macOS helper: ${outPath} (${bytes} bytes)`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

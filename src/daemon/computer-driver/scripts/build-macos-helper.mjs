import { execFileSync } from "node:child_process";
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const macosAssetsDir = resolve(packageRoot, "assets/macos");
const sourcePaths = readdirSync(macosAssetsDir)
  .filter((name) => name.endsWith(".swift"))
  .sort()
  .map((name) => resolve(macosAssetsDir, name));

const FRAMEWORKS = [
  "AppKit", "ApplicationServices", "CoreGraphics", "CoreImage",
  "CoreMedia", "CoreText", "ImageIO", "ScreenCaptureKit", "UniformTypeIdentifiers",
];

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : undefined;
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildInfoPlist({ bundleId, bundleName, bundleVersion, iconFile, iconName }) {
  const iconEntry = iconFile
    ? `  <key>CFBundleIconFile</key>\n  <string>${escapeXml(iconFile)}</string>\n`
    : "";
  const iconNameEntry = iconName
    ? `  <key>CFBundleIconName</key>\n  <string>${escapeXml(iconName)}</string>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${escapeXml(bundleName)}</string>
  <key>CFBundleExecutable</key>
  <string>${escapeXml(bundleName)}</string>
${iconEntry}${iconNameEntry}  <key>CFBundleIdentifier</key>
  <string>${escapeXml(bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${escapeXml(bundleName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${escapeXml(bundleVersion)}</string>
  <key>CFBundleVersion</key>
  <string>${escapeXml(bundleVersion)}</string>
  <key>LSBackgroundOnly</key>
  <false/>
  <key>LSUIElement</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>Allows desktop automation to inspect and interact with application UI elements.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>Allows desktop automation to capture screenshots of windows and displays.</string>
</dict>
</plist>
`;
}

function compileArch(target, outFile) {
  execFileSync(
    "swiftc",
    [
      "-O",
      "-target", target,
      ...FRAMEWORKS.flatMap((fw) => ["-framework", fw]),
      ...sourcePaths,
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

const argv = process.argv.slice(2);
const appBundleArg = readFlag(argv, "--app-bundle");
const hasIconFlag = argv.includes("--icon");
const iconIdx = argv.indexOf("--icon");
const iconArg = hasIconFlag ? argv[iconIdx + 1] : undefined;
const hasAssetsCarFlag = argv.includes("--assets-car");
const assetsCarIdx = argv.indexOf("--assets-car");
const assetsCarArg = hasAssetsCarFlag ? argv[assetsCarIdx + 1] : undefined;
const hasIconNameFlag = argv.includes("--icon-name");
const iconNameIdx = argv.indexOf("--icon-name");
const iconNameArg = hasIconNameFlag ? argv[iconNameIdx + 1] : undefined;
const outArg = readFlag(argv, "--out");
if (hasIconFlag) {
  if (!iconArg || iconArg.startsWith("-")) {
    console.error("--icon requires a non-empty file path.");
    process.exit(1);
  }
  if (!appBundleArg) {
    console.error("--icon requires --app-bundle.");
    process.exit(1);
  }
}
if (hasAssetsCarFlag !== hasIconNameFlag) {
  console.error("--assets-car and --icon-name must be provided together.");
  process.exit(1);
}
if (hasAssetsCarFlag) {
  if (!assetsCarArg || assetsCarArg.startsWith("-")) {
    console.error("--assets-car requires a non-empty file path.");
    process.exit(1);
  }
  if (!iconNameArg || iconNameArg.startsWith("-")) {
    console.error("--icon-name requires a non-empty icon name.");
    process.exit(1);
  }
  if (!appBundleArg) {
    console.error("--assets-car and --icon-name require --app-bundle.");
    process.exit(1);
  }
}
const iconSrcPath = hasIconFlag ? resolve(iconArg) : null;
if (iconSrcPath) {
  let validIcon = false;
  try {
    const st = statSync(iconSrcPath);
    validIcon = st.isFile() && st.size > 0;
  } catch {
    validIcon = false;
  }
  if (!validIcon) {
    console.error(`Icon file must exist and be non-empty: ${iconSrcPath}`);
    process.exit(1);
  }
}
const assetsCarSrcPath = hasAssetsCarFlag ? resolve(assetsCarArg) : null;
if (assetsCarSrcPath) {
  let validCar = false;
  try {
    const st = statSync(assetsCarSrcPath);
    validCar = st.isFile() && st.size > 0;
  } catch {
    validCar = false;
  }
  if (!validCar) {
    console.error(`Asset catalog must exist and be non-empty: ${assetsCarSrcPath}`);
    process.exit(1);
  }
}
const scratch = mkdtempSync(join(tmpdir(), "computer-driver-macos-build-"));
try {
  const arm64Out = join(scratch, "helper-arm64");
  const x64Out = join(scratch, "helper-x86_64");
  compileArch("arm64-apple-macos13.4", arm64Out);
  compileArch("x86_64-apple-macos13.4", x64Out);

  const bundlePath = appBundleArg ? resolve(appBundleArg) : null;
  let binaryOutPath;
  if (bundlePath) {
    const defaultName = basename(bundlePath).replace(/\.app$/i, "") || "ComputerDriverHelper";
    const bundleName = readFlag(argv, "--bundle-name") || defaultName;
    const bundleId = readFlag(argv, "--bundle-id") || "com.example.computer-driver-helper";
    const bundleVersion = readFlag(argv, "--bundle-version") || "1.0.0";
    const contentsDir = join(bundlePath, "Contents");
    const macosDir = join(contentsDir, "MacOS");
    const resourcesDir = join(contentsDir, "Resources");
    rmSync(join(contentsDir, "_CodeSignature"), { recursive: true, force: true });
    rmSync(join(resourcesDir, "icon.icns"), { force: true });
    rmSync(join(resourcesDir, "Assets.car"), { force: true });
    mkdirSync(macosDir, { recursive: true });
    let iconFile;
    if (iconSrcPath) {
      iconFile = "icon.icns";
      mkdirSync(resourcesDir, { recursive: true });
      copyFileSync(iconSrcPath, join(resourcesDir, iconFile));
    }
    let iconName;
    if (assetsCarSrcPath) {
      iconName = iconNameArg;
      mkdirSync(resourcesDir, { recursive: true });
      copyFileSync(assetsCarSrcPath, join(resourcesDir, "Assets.car"));
    }
    binaryOutPath = join(macosDir, bundleName);
    const plist = buildInfoPlist({ bundleId, bundleName, bundleVersion, iconFile, iconName });
    writeFileSync(join(contentsDir, "Info.plist"), plist, "utf8");
  } else {
    binaryOutPath = outArg ? resolve(outArg) : resolve(packageRoot, "assets/macos/alook-computer-macos");
    mkdirSync(dirname(binaryOutPath), { recursive: true });
  }
  execFileSync("lipo", ["-create", arm64Out, x64Out, "-output", binaryOutPath], { stdio: "inherit" });
  chmodSync(binaryOutPath, 0o755);
  const bytes = statSync(binaryOutPath).size;
  console.log(bundlePath
    ? `Built universal macOS helper app: ${bundlePath} (binary ${bytes} bytes)`
    : `Built universal macOS helper: ${binaryOutPath} (${bytes} bytes)`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

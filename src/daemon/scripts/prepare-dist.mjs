import { readFileSync, writeFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const bin = resolve("dist/cli/index.js");
const mainEntry = resolve("dist/cli/main.js");
const src = readFileSync(bin, "utf8");
const shebang = "#!/usr/bin/env node\n";
const mainBody = src.startsWith(shebang) ? src.slice(shebang.length) : src;
writeFileSync(mainEntry, mainBody);

const launcher = `${shebang}const raw = typeof process !== "undefined" && process.versions && typeof process.versions.node === "string"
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

writeFileSync(bin, launcher);
chmodSync(bin, 0o755);
console.log("prepared", bin, "->", mainEntry);

const rootLicense = resolve("../../LICENSE");
const packageLicense = resolve("LICENSE");
copyFileSync(rootLicense, packageLicense);
console.log("copied", rootLicense, "->", packageLicense);

const caveatFontSrc = resolve("../web/public/fonts/caveat-latin.woff2");
const distAssetsDir = resolve("dist/assets");
mkdirSync(distAssetsDir, { recursive: true });
const caveatFontDest = resolve(distAssetsDir, "caveat-latin.woff2");
copyFileSync(caveatFontSrc, caveatFontDest);
console.log("copied", caveatFontSrc, "->", caveatFontDest);

const computerDriverAssetsSrc = resolve("computer-driver/assets");
if (existsSync(computerDriverAssetsSrc)) {
  const computerDriverAssetsDest = resolve(distAssetsDir, "computer-driver");
  cpSync(computerDriverAssetsSrc, computerDriverAssetsDest, {
    recursive: true,
    filter: (src) => !src.includes("__pycache__") && !src.endsWith(".pyc"),
  });
  const macosHelperDest = resolve(computerDriverAssetsDest, "macos", "alook-computer-macos");
  if (existsSync(macosHelperDest)) {
    chmodSync(macosHelperDest, 0o755);
  }
  console.log("copied", computerDriverAssetsSrc, "->", computerDriverAssetsDest);
}

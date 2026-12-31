import { readFileSync, writeFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { buildNodeLauncherSource } from "./node-launcher.mjs";

const bin = resolve("dist/cli/index.js");
const mainEntry = resolve("dist/cli/main.js");
const src = readFileSync(bin, "utf8");
const shebang = "#!/usr/bin/env node\n";
const mainBody = src.startsWith(shebang) ? src.slice(shebang.length) : src;
writeFileSync(mainEntry, mainBody);

writeFileSync(bin, buildNodeLauncherSource());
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

const { ALOOK_PAGE_SDK_JS } = await import(new URL("../../page-host/src/page-sdk.mjs", import.meta.url));
writeFileSync(resolve(distAssetsDir, "page-sdk.js"), ALOOK_PAGE_SDK_JS, "utf8");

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

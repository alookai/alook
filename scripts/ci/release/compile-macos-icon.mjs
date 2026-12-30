import { execFileSync } from "node:child_process"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const DEFAULT_MIN_ACTOOL_MAJOR = 26
const DEFAULT_MIN_MACOS = "13.3"

export function parseActoolMajorVersion(xmlOrText) {
  const text = String(xmlOrText ?? "")
  const xmlMatch = /<key>short-bundle-version<\/key>\s*<string>\s*(\d+)(?:\.\d+)*\s*<\/string>/i.exec(text)
  if (xmlMatch) return Number.parseInt(xmlMatch[1], 10)
  const textMatch = /short-bundle-version\s*[:=]\s*(\d+)(?:\.\d+)*/i.exec(text)
  if (textMatch) return Number.parseInt(textMatch[1], 10)
  return null
}

export function assertActoolVersion(minMajor = DEFAULT_MIN_ACTOOL_MAJOR) {
  if (process.platform !== "darwin") {
    throw new Error("actool requires macOS (darwin)")
  }
  const output = execFileSync("xcrun", ["actool", "--version", "--output-format", "xml1"], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  })
  const major = parseActoolMajorVersion(output)
  if (major === null || major < minMajor) {
    throw new Error(
      `Xcode actool >= ${minMajor} is required for Liquid Glass .icon compilation (found: ${major ?? "unknown"})`,
    )
  }
  return major
}

export function parseIcnsChunks(bytes) {
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (input.length < 8 || input.subarray(0, 4).toString("ascii") !== "icns") {
    throw new Error("Invalid ICNS header: missing icns magic")
  }
  const declaredLength = input.readUInt32BE(4)
  if (declaredLength !== input.length) {
    throw new Error(`Invalid ICNS length: header declares ${declaredLength} bytes, got ${input.length}`)
  }
  const chunks = []
  for (let offset = 8; offset < input.length;) {
    if (offset + 8 > input.length) {
      throw new Error(`Truncated ICNS chunk header at offset ${offset}`)
    }
    const type = input.subarray(offset, offset + 4).toString("ascii")
    const length = input.readUInt32BE(offset + 4)
    if (length < 8 || offset + length > input.length) {
      throw new Error(`Invalid ICNS chunk "${type}" length ${length} at offset ${offset}`)
    }
    chunks.push({
      type,
      payload: input.subarray(offset + 8, offset + length),
      raw: input.subarray(offset, offset + length),
    })
    offset += length
  }
  if (chunks.length === 0) {
    throw new Error("Invalid ICNS file: contains zero chunks")
  }
  return chunks
}

export function canonicalizeIcns(bytes) {
  const chunks = parseIcnsChunks(bytes)
  chunks.sort((left, right) => left.raw.subarray(0, 4).compare(right.raw.subarray(0, 4)))
  const output = Buffer.concat([Buffer.alloc(8), ...chunks.map((chunk) => chunk.raw)])
  output.write("icns", 0, "ascii")
  output.writeUInt32BE(output.length, 4)
  return output
}

function readPngDimensionsIfPng(payload, label) {
  if (payload.length < 8 || !payload.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null
  }
  if (payload.length < 24 || payload.subarray(12, 16).toString("ascii") !== "IHDR") {
    throw new Error(`Corrupt PNG chunk ${label}: missing valid IHDR header`)
  }
  const width = payload.readUInt32BE(16)
  const height = payload.readUInt32BE(20)
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG chunk ${label} dimensions: ${width}x${height}`)
  }
  return { width, height }
}

export function verifyIcnsStructuralParity(checkedInPath, compiledPath) {
  const checkedInBytes = readFileSync(resolve(checkedInPath))
  const compiledBytes = readFileSync(resolve(compiledPath))

  const checkedInCanonical = canonicalizeIcns(checkedInBytes)
  if (!checkedInBytes.equals(checkedInCanonical)) {
    throw new Error(`Checked-in ICNS is not in canonical chunk order: ${checkedInPath}`)
  }

  const checkedInChunks = parseIcnsChunks(checkedInBytes)
  const compiledChunks = parseIcnsChunks(canonicalizeIcns(compiledBytes))

  const checkedInTypes = checkedInChunks.map((chunk) => chunk.type)
  const compiledTypes = compiledChunks.map((chunk) => chunk.type)
  if (
    checkedInTypes.length !== compiledTypes.length
    || checkedInTypes.some((type, index) => type !== compiledTypes[index])
  ) {
    throw new Error(
      `ICNS chunk type mismatch between checked-in [${checkedInTypes.join(", ")}] and compiled [${compiledTypes.join(", ")}]`,
    )
  }

  for (let i = 0; i < checkedInChunks.length; i += 1) {
    const type = checkedInChunks[i].type
    const checkedInDims = readPngDimensionsIfPng(checkedInChunks[i].payload, `checked-in:${type}`)
    const compiledDims = readPngDimensionsIfPng(compiledChunks[i].payload, `compiled:${type}`)
    if (Boolean(checkedInDims) !== Boolean(compiledDims)) {
      throw new Error(`ICNS chunk "${type}" PNG encoding mismatch between checked-in and compiled icons`)
    }
    if (
      checkedInDims
      && compiledDims
      && (checkedInDims.width !== compiledDims.width || checkedInDims.height !== compiledDims.height)
    ) {
      throw new Error(
        `ICNS chunk "${type}" PNG dimensions differ: checked-in ${checkedInDims.width}x${checkedInDims.height} vs compiled ${compiledDims.width}x${compiledDims.height}`,
      )
    }
  }

  return { chunkTypes: checkedInTypes }
}

export function validateAssetUtilEntries(entries, appIcon) {
  if (!Array.isArray(entries)) {
    throw new Error("assetutil --info output must be a JSON array")
  }
  const hasIconGroup = entries.some(
    (entry) =>
      entry
      && typeof entry === "object"
      && entry.AssetType === "IconGroup"
      && typeof entry.Name === "string"
      && (entry.Name === appIcon || entry.Name.startsWith(`${appIcon}/`)),
  )
  const hasIconImage = entries.some(
    (entry) =>
      entry
      && typeof entry === "object"
      && entry.AssetType === "Icon Image"
      && entry.Name === appIcon,
  )
  if (!hasIconGroup) {
    throw new Error(`Assets.car is missing IconGroup rendition for app icon "${appIcon}"`)
  }
  if (!hasIconImage) {
    throw new Error(`Assets.car is missing Icon Image rendition for app icon "${appIcon}"`)
  }
  return { hasIconGroup, hasIconImage, count: entries.length }
}

export function verifyAssetsCar(assetsCarPath, appIcon) {
  if (!appIcon || typeof appIcon !== "string") {
    throw new Error("verifyAssetsCar requires a non-empty appIcon name")
  }
  const resolved = resolve(assetsCarPath)
  const stat = lstatSync(resolved)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
    throw new Error(`Assets.car must be a regular non-empty non-symlink file: ${resolved}`)
  }
  const raw = execFileSync("xcrun", ["assetutil", "--info", resolved], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  })
  let entries
  try {
    entries = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Failed parsing assetutil --info JSON for ${resolved}: ${err instanceof Error ? err.message : String(err)}`)
  }
  return validateAssetUtilEntries(entries, appIcon)
}

export function compileMacosIcon({
  input,
  appIcon,
  outDir,
  minMacos = DEFAULT_MIN_MACOS,
  icnsName = "icon.icns",
}) {
  if (process.platform !== "darwin") {
    throw new Error("compileMacosIcon requires macOS (darwin)")
  }
  if (!input || !appIcon || !outDir) {
    throw new Error("compileMacosIcon requires input, appIcon, and outDir")
  }
  const resolvedInput = resolve(input)
  let inputStat
  try {
    inputStat = statSync(resolvedInput)
  } catch {
    throw new Error(`Missing .icon input directory: ${resolvedInput}`)
  }
  if (!inputStat.isDirectory()) {
    throw new Error(`Input .icon path must be a directory: ${resolvedInput}`)
  }

  assertActoolVersion(DEFAULT_MIN_ACTOOL_MAJOR)

  const resolvedOutDir = resolve(outDir)
  mkdirSync(resolvedOutDir, { recursive: true })
  const scratch = mkdtempSync(join(tmpdir(), "alook-actool-"))
  try {
    const partialPlist = join(scratch, "partial-info.plist")
    execFileSync(
      "xcrun",
      [
        "actool",
        resolvedInput,
        "--compile",
        resolvedOutDir,
        "--output-format",
        "human-readable-text",
        "--notices",
        "--warnings",
        "--errors",
        "--output-partial-info-plist",
        partialPlist,
        "--app-icon",
        appIcon,
        "--include-all-app-icons",
        "--enable-on-demand-resources",
        "NO",
        "--development-region",
        "en",
        "--target-device",
        "mac",
        "--minimum-deployment-target",
        minMacos,
        "--platform",
        "macosx",
      ],
      { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }

  const assetsCarPath = join(resolvedOutDir, "Assets.car")
  const rawIcnsPath = join(resolvedOutDir, `${appIcon}.icns`)
  const finalIcnsPath = join(resolvedOutDir, icnsName)

  const rawIcnsBytes = readFileSync(rawIcnsPath)
  const canonical = canonicalizeIcns(rawIcnsBytes)
  writeFileSync(finalIcnsPath, canonical)
  if (rawIcnsPath !== finalIcnsPath) {
    rmSync(rawIcnsPath, { force: true })
  }

  verifyAssetsCar(assetsCarPath, appIcon)
  return { assetsCarPath, icnsPath: finalIcnsPath }
}

function parseCliArgs(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (!key?.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${key}`)
    }
    const value = argv[i + 1]
    if (!value || value.startsWith("--")) {
      throw new Error(`Flag ${key} requires a value`)
    }
    flags[key.slice(2)] = value
    i += 1
  }
  return flags
}

function runCli(argv) {
  const flags = parseCliArgs(argv)
  if (flags["verify-assets-car"]) {
    if (!flags["app-icon"]) {
      throw new Error("--verify-assets-car requires --app-icon <Name>")
    }
    const summary = verifyAssetsCar(flags["verify-assets-car"], flags["app-icon"])
    console.log(
      `Verified Assets.car (${summary.count} entries, IconGroup + Icon Image for ${flags["app-icon"]}): ${resolve(flags["verify-assets-car"])}`,
    )
    return
  }

  if (!flags.input || !flags["app-icon"] || !flags["out-dir"]) {
    throw new Error(
      "Usage: compile-macos-icon.mjs --input <dir.icon> --app-icon <Name> --out-dir <dir>"
        + " [--min-macos 13.3] [--icns-name icon.icns] [--verify-icns <path>]"
        + " | --verify-assets-car <Assets.car> --app-icon <Name>",
    )
  }
  const { assetsCarPath, icnsPath } = compileMacosIcon({
    input: flags.input,
    appIcon: flags["app-icon"],
    outDir: flags["out-dir"],
    minMacos: flags["min-macos"] || DEFAULT_MIN_MACOS,
    icnsName: flags["icns-name"] || "icon.icns",
  })
  if (flags["verify-icns"]) {
    const parity = verifyIcnsStructuralParity(flags["verify-icns"], icnsPath)
    console.log(
      `Verified ICNS structural parity (${parity.chunkTypes.length} chunks: ${parity.chunkTypes.join(", ")}): ${resolve(flags["verify-icns"])}`,
    )
  }
  console.log(`Compiled macOS Liquid Glass icon "${flags["app-icon"]}" -> ${assetsCarPath}, ${icnsPath}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runCli(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}

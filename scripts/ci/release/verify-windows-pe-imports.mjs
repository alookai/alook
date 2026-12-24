import { lstatSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const FORBIDDEN_WINDOWS_RUNTIME_DLL_RE =
  /^(?:vcruntime140(?:_\d+)?|msvcp140(?:_\d+)?|concrt140(?:_\d+)?|vccorlib140(?:_\d+)?|ucrtbased)(?:d)?\.dll$/i

const FORBIDDEN_WINDOWS_RUNTIME_NO_UCRTBASED_RE =
  /^(?:vcruntime140(?:_\d+)?|msvcp140(?:_\d+)?|concrt140(?:_\d+)?|vccorlib140(?:_\d+)?)(?:d)?\.dll$/i

const PE32_MAGIC = 0x10b
const PE32_PLUS_MAGIC = 0x20b
const IMAGE_DIRECTORY_ENTRY_IMPORT = 1
const IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT = 13
const MAX_IMPORT_DESCRIPTORS = 4096
const MAX_DLL_NAME_BYTES = 512

function readAsciiCString(buffer, offset, label) {
  if (!Number.isInteger(offset) || offset < 0 || offset >= buffer.length) {
    throw new Error(`Out-of-bounds PE string offset for ${label}`)
  }
  const limit = Math.min(buffer.length, offset + MAX_DLL_NAME_BYTES)
  let end = offset
  while (end < limit && buffer[end] !== 0) {
    const byte = buffer[end]
    if (byte < 0x20 || byte > 0x7e) {
      throw new Error(`Invalid non-ASCII byte in PE DLL name (${label})`)
    }
    end += 1
  }
  if (end >= limit || end === offset) {
    throw new Error(`Unterminated or empty PE DLL name (${label})`)
  }
  return buffer.subarray(offset, end).toString("ascii")
}

function buildRvaResolver(buffer, sections) {
  return (rva, neededBytes = 1) => {
    if (!Number.isInteger(rva) || rva < 0 || neededBytes < 1) return null
    for (const section of sections) {
      const span = Math.max(section.virtualSize, section.sizeOfRawData)
      if (span === 0) continue
      if (rva >= section.virtualAddress && rva < section.virtualAddress + span) {
        const delta = rva - section.virtualAddress
        if (delta + neededBytes > section.sizeOfRawData) return null
        const fileOffset = section.pointerToRawData + delta
        if (fileOffset < 0 || fileOffset + neededBytes > buffer.length) return null
        return fileOffset
      }
    }
    return null
  }
}

export function parsePeImportedDlls(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buffer.length < 0x40) {
    throw new Error("Invalid PE binary: file too small for DOS header")
  }
  if (buffer[0] !== 0x4d || buffer[1] !== 0x5a) {
    throw new Error("Invalid PE binary: missing MZ signature")
  }

  const eLfanew = buffer.readUInt32LE(0x3c)
  if (eLfanew < 0x40 || eLfanew + 24 > buffer.length) {
    throw new Error("Invalid PE binary: e_lfanew out of bounds")
  }
  if (
    buffer[eLfanew] !== 0x50
    || buffer[eLfanew + 1] !== 0x45
    || buffer[eLfanew + 2] !== 0x00
    || buffer[eLfanew + 3] !== 0x00
  ) {
    throw new Error("Invalid PE binary: missing PE\\0\\0 signature")
  }

  const coffOffset = eLfanew + 4
  const numberOfSections = buffer.readUInt16LE(coffOffset + 2)
  const sizeOfOptionalHeader = buffer.readUInt16LE(coffOffset + 16)
  if (numberOfSections === 0) {
    throw new Error("Invalid PE binary: zero sections")
  }

  const optOffset = coffOffset + 20
  const sectionsOffset = optOffset + sizeOfOptionalHeader
  if (sizeOfOptionalHeader < 2 || sectionsOffset > buffer.length) {
    throw new Error("Invalid PE binary: optional header truncated")
  }
  if (sectionsOffset + numberOfSections * 40 > buffer.length) {
    throw new Error("Invalid PE binary: section table truncated")
  }

  const magic = buffer.readUInt16LE(optOffset)
  let format
  let imageBase
  let numberOfRvaAndSizes
  let dataDirOffset
  if (magic === PE32_MAGIC) {
    if (sizeOfOptionalHeader < 96) {
      throw new Error("Invalid PE32 binary: optional header too small")
    }
    format = "PE32"
    imageBase = BigInt(buffer.readUInt32LE(optOffset + 28))
    numberOfRvaAndSizes = buffer.readUInt32LE(optOffset + 92)
    dataDirOffset = optOffset + 96
  } else if (magic === PE32_PLUS_MAGIC) {
    if (sizeOfOptionalHeader < 112) {
      throw new Error("Invalid PE32+ binary: optional header too small")
    }
    format = "PE32+"
    imageBase = buffer.readBigUInt64LE(optOffset + 24)
    numberOfRvaAndSizes = buffer.readUInt32LE(optOffset + 108)
    dataDirOffset = optOffset + 112
  } else {
    throw new Error(`Unsupported PE optional header magic: 0x${magic.toString(16)}`)
  }

  const availableDirEntries = Math.floor((sectionsOffset - dataDirOffset) / 8)
  if (numberOfRvaAndSizes > availableDirEntries && availableDirEntries < IMAGE_DIRECTORY_ENTRY_IMPORT + 1) {
    throw new Error("Invalid PE binary: data directory truncated")
  }
  const usableDirEntries = Math.min(numberOfRvaAndSizes, availableDirEntries)

  const sections = []
  for (let i = 0; i < numberOfSections; i += 1) {
    const off = sectionsOffset + i * 40
    const virtualSize = buffer.readUInt32LE(off + 8)
    const virtualAddress = buffer.readUInt32LE(off + 12)
    const sizeOfRawData = buffer.readUInt32LE(off + 16)
    const pointerToRawData = buffer.readUInt32LE(off + 20)
    if (sizeOfRawData > 0 && pointerToRawData + sizeOfRawData > buffer.length) {
      throw new Error(`Invalid PE binary: section ${i} raw data exceeds file size`)
    }
    sections.push({ virtualSize, virtualAddress, sizeOfRawData, pointerToRawData })
  }

  const rvaToFileOffset = buildRvaResolver(buffer, sections)
  const readDataDirectory = (index) => {
    if (index >= usableDirEntries) return { rva: 0, size: 0 }
    const off = dataDirOffset + index * 8
    return {
      rva: buffer.readUInt32LE(off),
      size: buffer.readUInt32LE(off + 4),
    }
  }

  const imports = []
  const importDir = readDataDirectory(IMAGE_DIRECTORY_ENTRY_IMPORT)
  if (importDir.rva !== 0) {
    for (let i = 0; i < MAX_IMPORT_DESCRIPTORS; i += 1) {
      if (importDir.size > 0 && (i + 1) * 20 > importDir.size) break
      const descRva = importDir.rva + i * 20
      const descOffset = rvaToFileOffset(descRva, 20)
      if (descOffset === null) {
        throw new Error(`Unresolvable PE import descriptor RVA: 0x${descRva.toString(16)}`)
      }
      const origFirstThunk = buffer.readUInt32LE(descOffset)
      const timeDateStamp = buffer.readUInt32LE(descOffset + 4)
      const forwarderChain = buffer.readUInt32LE(descOffset + 8)
      const nameRva = buffer.readUInt32LE(descOffset + 12)
      const firstThunk = buffer.readUInt32LE(descOffset + 16)
      if (
        origFirstThunk === 0
        && timeDateStamp === 0
        && forwarderChain === 0
        && nameRva === 0
        && firstThunk === 0
      ) {
        break
      }
      if (nameRva === 0) {
        throw new Error(`Invalid PE import descriptor ${i}: zero DLL name RVA`)
      }
      const nameOffset = rvaToFileOffset(nameRva, 1)
      if (nameOffset === null) {
        throw new Error(`Unresolvable PE import DLL name RVA: 0x${nameRva.toString(16)}`)
      }
      imports.push(readAsciiCString(buffer, nameOffset, `import[${i}]`))
    }
  }

  if (imports.length === 0) {
    throw new Error("Invalid PE binary: import table contains zero DLLs")
  }

  const delayImports = []
  const delayDir = readDataDirectory(IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT)
  if (delayDir.rva !== 0) {
    for (let i = 0; i < MAX_IMPORT_DESCRIPTORS; i += 1) {
      if (delayDir.size > 0 && (i + 1) * 32 > delayDir.size) break
      const descRva = delayDir.rva + i * 32
      const descOffset = rvaToFileOffset(descRva, 32)
      if (descOffset === null) {
        throw new Error(`Unresolvable PE delay-load descriptor RVA: 0x${descRva.toString(16)}`)
      }
      const grAttrs = buffer.readUInt32LE(descOffset)
      const szName = buffer.readUInt32LE(descOffset + 4)
      const phmod = buffer.readUInt32LE(descOffset + 8)
      const pIAT = buffer.readUInt32LE(descOffset + 12)
      const pINT = buffer.readUInt32LE(descOffset + 16)
      const pBoundIAT = buffer.readUInt32LE(descOffset + 20)
      const pUnloadIAT = buffer.readUInt32LE(descOffset + 24)
      const dwTimeStamp = buffer.readUInt32LE(descOffset + 28)
      if (
        grAttrs === 0
        && szName === 0
        && phmod === 0
        && pIAT === 0
        && pINT === 0
        && pBoundIAT === 0
        && pUnloadIAT === 0
        && dwTimeStamp === 0
      ) {
        break
      }
      if (szName === 0) {
        throw new Error(`Invalid PE delay-load descriptor ${i}: zero szName`)
      }
      let nameRva
      if ((grAttrs & 1) !== 0) {
        nameRva = szName
      } else {
        const diff = BigInt(szName) - imageBase
        if (diff < 0n || diff > 0xffffffffn) {
          throw new Error(`Out-of-range PE delay-load VA: 0x${szName.toString(16)}`)
        }
        nameRva = Number(diff)
      }
      const nameOffset = rvaToFileOffset(nameRva, 1)
      if (nameOffset === null) {
        throw new Error(`Unresolvable PE delay-load DLL name RVA: 0x${nameRva.toString(16)}`)
      }
      delayImports.push(readAsciiCString(buffer, nameOffset, `delayImport[${i}]`))
    }
  }

  const allImports = [...new Set([...imports, ...delayImports])]
  return { format, imports, delayImports, allImports }
}

export function verifyWindowsPeImports(filePath, options = {}) {
  const resolved = resolve(filePath)
  const stat = lstatSync(resolved)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`PE import verification target must be a regular file: ${resolved}`)
  }
  const parsed = parsePeImportedDlls(readFileSync(resolved))
  const pattern = options.allowDebugUcrt
    ? FORBIDDEN_WINDOWS_RUNTIME_NO_UCRTBASED_RE
    : FORBIDDEN_WINDOWS_RUNTIME_DLL_RE
  const forbidden = parsed.allImports.filter((dll) => pattern.test(dll))
  if (forbidden.length > 0) {
    throw new Error(
      `Forbidden dynamic Windows VC runtime DLL import(s) in ${resolved}: ${forbidden.join(", ")}`,
    )
  }
  return { filePath: resolved, ...parsed }
}

function runCli(argv) {
  let allowDebugUcrt = false
  const targets = []
  for (const arg of argv) {
    if (arg === "--allow-debug-ucrt") {
      allowDebugUcrt = true
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown flag: ${arg}`)
    } else {
      targets.push(arg)
    }
  }
  if (targets.length === 0) {
    throw new Error(
      "Usage: verify-windows-pe-imports.mjs [--allow-debug-ucrt] <pe-file> [<pe-file>...]",
    )
  }
  for (const target of targets) {
    const result = verifyWindowsPeImports(target, { allowDebugUcrt })
    console.log(
      `Verified Windows PE imports (${result.format}, ${result.imports.length} imports, ${result.delayImports.length} delay-load): ${result.filePath}`,
    )
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

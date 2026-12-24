import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  FORBIDDEN_WINDOWS_RUNTIME_DLL_RE,
  parsePeImportedDlls,
  verifyWindowsPeImports,
} from "./verify-windows-pe-imports.mjs"

const SCRIPT_PATH = fileURLToPath(new URL("./verify-windows-pe-imports.mjs", import.meta.url))

function buildSyntheticPe(options: {
  format?: "PE32" | "PE32+"
  imageBase?: bigint
  imports?: string[]
  delayImports?: Array<{ name: string; rvaMode: boolean }>
  corruptImportNameRva?: boolean
  corruptDelayNameRva?: boolean
}): Buffer {
  const format = options.format ?? "PE32+"
  const isPe32Plus = format === "PE32+"
  const imageBase = options.imageBase ?? (isPe32Plus ? 0x140000000n : 0x00400000n)
  const imports = options.imports ?? []
  const delayImports = options.delayImports ?? []

  const eLfanew = 0x80
  const numDataDirs = 16
  const optHeaderSize = (isPe32Plus ? 112 : 96) + numDataDirs * 8
  const sectionRawOffset = 0x200
  const sectionRva = 0x1000
  const sectionRawSize = 0x1000
  const buf = Buffer.alloc(sectionRawOffset + sectionRawSize)

  // DOS header
  buf.write("MZ", 0, "ascii")
  buf.writeUInt32LE(eLfanew, 0x3c)

  // PE signature + COFF header
  buf.write("PE\0\0", eLfanew, "ascii")
  const coffOffset = eLfanew + 4
  buf.writeUInt16LE(isPe32Plus ? 0x8664 : 0x014c, coffOffset)
  buf.writeUInt16LE(1, coffOffset + 2)
  buf.writeUInt16LE(optHeaderSize, coffOffset + 16)

  // Optional header
  const optOffset = coffOffset + 20
  buf.writeUInt16LE(isPe32Plus ? 0x20b : 0x10b, optOffset)
  if (isPe32Plus) {
    buf.writeBigUInt64LE(imageBase, optOffset + 24)
    buf.writeUInt32LE(numDataDirs, optOffset + 108)
  } else {
    buf.writeUInt32LE(Number(imageBase), optOffset + 28)
    buf.writeUInt32LE(numDataDirs, optOffset + 92)
  }
  const dataDirOffset = optOffset + (isPe32Plus ? 112 : 96)

  // Section header (.rdata)
  const secOffset = optOffset + optHeaderSize
  buf.write(".rdata", secOffset, "ascii")
  buf.writeUInt32LE(sectionRawSize, secOffset + 8)
  buf.writeUInt32LE(sectionRva, secOffset + 12)
  buf.writeUInt32LE(sectionRawSize, secOffset + 16)
  buf.writeUInt32LE(sectionRawOffset, secOffset + 20)

  let cursor = 0
  const allocInSection = (size: number) => {
    const rel = cursor
    cursor += size
    return { rva: sectionRva + rel, fileOffset: sectionRawOffset + rel }
  }
  const writeString = (value: string) => {
    const bytes = Buffer.from(`${value}\0`, "ascii")
    const slot = allocInSection(bytes.length)
    bytes.copy(buf, slot.fileOffset)
    return slot.rva
  }

  // Standard Import Directory (DataDirectory[1])
  if (imports.length > 0) {
    const tableSize = (imports.length + 1) * 20
    const table = allocInSection(tableSize)
    buf.writeUInt32LE(table.rva, dataDirOffset + 8)
    buf.writeUInt32LE(tableSize, dataDirOffset + 12)
    imports.forEach((dll, idx) => {
      const nameRva = options.corruptImportNameRva ? 0x99990000 : writeString(dll)
      const off = table.fileOffset + idx * 20
      buf.writeUInt32LE(nameRva, off + 12)
      buf.writeUInt32LE(sectionRva + 0x0f00, off + 16)
    })
  }

  // Delay-Load Import Directory (DataDirectory[13])
  if (delayImports.length > 0) {
    const tableSize = (delayImports.length + 1) * 32
    const table = allocInSection(tableSize)
    buf.writeUInt32LE(table.rva, dataDirOffset + 13 * 8)
    buf.writeUInt32LE(tableSize, dataDirOffset + 13 * 8 + 4)
    delayImports.forEach((entry, idx) => {
      const nameRva = options.corruptDelayNameRva ? 0x99990000 : writeString(entry.name)
      const off = table.fileOffset + idx * 32
      buf.writeUInt32LE(entry.rvaMode ? 1 : 0, off)
      const szName = entry.rvaMode ? nameRva : Number(imageBase + BigInt(nameRva))
      buf.writeUInt32LE(szName >>> 0, off + 4)
      buf.writeUInt32LE(sectionRva + 0x0f10, off + 12)
    })
  }

  return buf
}

describe("verify-windows-pe-imports", () => {
  it("accepts clean PE32+ and PE32 binaries with Windows system and UCRT imports only", () => {
    for (const format of ["PE32+", "PE32"] as const) {
      const pe = buildSyntheticPe({
        format,
        imports: ["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "WS2_32.dll"],
        delayImports: [{ name: "USER32.dll", rvaMode: true }],
      })
      const parsed = parsePeImportedDlls(pe)
      expect(parsed.format).toBe(format)
      expect(parsed.imports).toEqual(["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "WS2_32.dll"])
      expect(parsed.delayImports).toEqual(["USER32.dll"])
      expect(parsed.allImports.filter((dll) => FORBIDDEN_WINDOWS_RUNTIME_DLL_RE.test(dll))).toEqual([])
    }
  })

  it("rejects forbidden dynamic VC runtime and debug UCRT DLLs in standard imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-pe-test-"))
    try {
      for (const badDll of [
        "VCRUNTIME140.dll",
        "vcruntime140_1.dll",
        "vcruntime140d.dll",
        "msvcp140.dll",
        "msvcp140_1.dll",
        "concrt140.dll",
        "vccorlib140.dll",
        "ucrtbased.dll",
      ]) {
        const filePath = join(dir, `${badDll}.exe`)
        writeFileSync(filePath, buildSyntheticPe({ imports: ["KERNEL32.dll", badDll] }))
        expect(() => verifyWindowsPeImports(filePath)).toThrow(new RegExp(badDll, "i"))
      }

      // Optional --allow-debug-ucrt override still bans VC++ runtime DLLs while allowing ucrtbased.dll
      const ucrtDebugPath = join(dir, "debug-ucrt.exe")
      writeFileSync(ucrtDebugPath, buildSyntheticPe({ imports: ["KERNEL32.dll", "ucrtbased.dll"] }))
      expect(verifyWindowsPeImports(ucrtDebugPath, { allowDebugUcrt: true }).imports).toContain("ucrtbased.dll")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rejects forbidden DLLs in delay-load imports for both RVA (grAttrs=1) and VA (grAttrs=0) modes", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-pe-delay-"))
    try {
      const rvaPath = join(dir, "delay-rva.exe")
      writeFileSync(
        rvaPath,
        buildSyntheticPe({
          format: "PE32+",
          imports: ["KERNEL32.dll"],
          delayImports: [{ name: "VCRUNTIME140_1.dll", rvaMode: true }],
        }),
      )
      expect(() => verifyWindowsPeImports(rvaPath)).toThrow(/VCRUNTIME140_1\.dll/i)

      const vaPath = join(dir, "delay-va.exe")
      writeFileSync(
        vaPath,
        buildSyntheticPe({
          format: "PE32",
          imageBase: 0x00400000n,
          imports: ["KERNEL32.dll"],
          delayImports: [{ name: "MSVCP140.dll", rvaMode: false }],
        }),
      )
      expect(() => verifyWindowsPeImports(vaPath)).toThrow(/MSVCP140\.dll/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fails closed on malformed, truncated, unresolvable-RVA, and zero-import PE files", () => {
    expect(() => parsePeImportedDlls(Buffer.from("not a pe"))).toThrow(/too small/i)
    expect(() => parsePeImportedDlls(Buffer.alloc(128))).toThrow(/MZ/i)

    const zeroImports = buildSyntheticPe({ imports: [] })
    expect(() => parsePeImportedDlls(zeroImports)).toThrow(/zero DLLs/i)

    const badImportRva = buildSyntheticPe({ imports: ["KERNEL32.dll"], corruptImportNameRva: true })
    expect(() => parsePeImportedDlls(badImportRva)).toThrow(/Unresolvable PE import DLL name RVA/i)

    const badDelayRva = buildSyntheticPe({
      imports: ["KERNEL32.dll"],
      delayImports: [{ name: "USER32.dll", rvaMode: true }],
      corruptDelayNameRva: true,
    })
    expect(() => parsePeImportedDlls(badDelayRva)).toThrow(/Unresolvable PE delay-load DLL name RVA/i)

    const truncated = buildSyntheticPe({ imports: ["KERNEL32.dll"] }).subarray(0, 0x210)
    expect(() => parsePeImportedDlls(truncated)).toThrow(/exceeds file size/i)
  })

  it("returns CLI exit code 0 on clean binaries and non-zero on forbidden binaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-pe-cli-"))
    try {
      const cleanPath = join(dir, "clean.exe")
      const dirtyPath = join(dir, "dirty.exe")
      writeFileSync(cleanPath, buildSyntheticPe({ imports: ["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll"] }))
      writeFileSync(dirtyPath, buildSyntheticPe({ imports: ["KERNEL32.dll", "VCRUNTIME140.dll"] }))

      const stdout = execFileSync(process.execPath, [resolve(SCRIPT_PATH), cleanPath], { encoding: "utf8" })
      expect(stdout).toContain("Verified Windows PE imports")

      let failedStatus = 0
      let stderr = ""
      try {
        execFileSync(process.execPath, [resolve(SCRIPT_PATH), dirtyPath], { encoding: "utf8", stdio: "pipe" })
      } catch (err) {
        const execErr = err as { status?: number; stderr?: string }
        failedStatus = execErr.status ?? 0
        stderr = String(execErr.stderr ?? "")
      }
      expect(failedStatus).toBe(1)
      expect(stderr).toContain("VCRUNTIME140.dll")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

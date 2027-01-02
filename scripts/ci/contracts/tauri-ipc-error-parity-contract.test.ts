import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const ROOT = resolve(import.meta.dirname, "../../..")
const RUST_SRC_DIR = resolve(ROOT, "src/desktop/src-tauri/src")
const NATIVE_ERROR_MESSAGES_PATH = resolve(ROOT, "src/web/src/lib/community/native-error-messages.ts")
const OWNER_SIGNER_PATH = resolve(ROOT, "src/web/src/lib/owner-auth/owner-signer.ts")
const MESSAGES_DIR = resolve(ROOT, "src/web/messages")
const ACTIVE_LOCALES = ["en", "zh-CN", "zh-TW", "ja", "ko"] as const

const USER_FACING_IPC_RUST_FILES = [
  "autostart.rs",
  "computer_permissions.rs",
  "daemon_commands.rs",
  "daemon_coordinator.rs",
  "daemon_local_machines.rs",
  "file_save_runtime.rs",
  "local_bridge.rs",
  "local_preview_proxy.rs",
  "owner_auth.rs",
  "owner_auth_bot_remote.rs",
  "owner_auth_bridge.rs",
  "owner_auth_keystore.rs",
  "owner_auth_qr.rs",
] as const

const OWNER_AUTH_RUST_FILES = [
  "owner_auth.rs",
  "owner_auth_bot_remote.rs",
  "owner_auth_bridge.rs",
  "owner_auth_keystore.rs",
  "owner_auth_qr.rs",
] as const

// Handled locally in src/web/src/lib/file-save.ts and outbound-transfer.ts with transfer-specific copy.
const FILE_SAVE_LOCAL_CODES = new Set([
  "busy",
  "permission_denied",
  "unavailable",
  "unsupported_media",
])

function stripRustTestSection(source: string): string {
  return source.split(/#\[cfg\(test\)\]\s*mod\s+tests/)[0] ?? source
}

function extractRustIpcErrorCodes(fileName: string, source: string): Set<string> {
  const prod = stripRustTestSection(source)
  const codes = new Set<string>()
  for (const m of prod.matchAll(/(?:TauriCommandError|E)::new\(\s*"([a-z0-9_]+)"/g)) {
    codes.add(m[1]!)
  }
  for (const m of prod.matchAll(/map_owner_auth_error\([^,]+,\s*"([a-z0-9_]+)"/g)) {
    codes.add(m[1]!)
  }
  for (const m of prod.matchAll(/map_autostart_error\(\s*"([a-z0-9_]+)"/g)) {
    codes.add(m[1]!)
  }
  for (const m of prod.matchAll(/CommandResult::(?:busy|cancelled)\(/g)) {
    if (m[0].includes("busy")) codes.add("daemon_busy")
    if (m[0].includes("cancelled")) codes.add("cancelled")
  }
  for (const m of prod.matchAll(/"\[([a-z0-9_]+)\]/g)) {
    if (fileName.startsWith("owner_auth")) codes.add(m[1]!)
  }
  for (const m of prod.matchAll(/tag_err\(\s*"([a-z0-9_]+)"/g)) {
    codes.add(m[1]!)
  }
  if (fileName === "local_bridge.rs") {
    const fnMatch = prod.match(/fn classify_active_account_error[\s\S]*?\n\}/)
    if (fnMatch) {
      for (const m of fnMatch[0].matchAll(/Some\("([a-z0-9_]+)"\)/g)) codes.add(m[1]!)
    }
  }
  if (
    fileName === "daemon_commands.rs"
    || fileName === "daemon_local_machines.rs"
    || fileName === "local_preview_proxy.rs"
    || fileName === "file_save_runtime.rs"
    || fileName === "autostart.rs"
  ) {
    const stageFns = prod.matchAll(/fn error_code_for_[a-z0-9_]+[\s\S]*?\n\}/g)
    for (const block of stageFns) {
      for (const m of block[0].matchAll(/=>\s*"([a-z0-9_]+)"/g)) codes.add(m[1]!)
    }
    const mapFns = prod.matchAll(/fn map_[a-z0-9_]+_error[\s\S]*?\n\}/g)
    for (const block of mapFns) {
      for (const m of block[0].matchAll(/(?:=>|\{\s*|else\s*\{\s*)"([a-z][a-z0-9_]+)"/g)) {
        const candidate = m[1]!
        if (candidate.includes("_") || FILE_SAVE_LOCAL_CODES.has(candidate) || candidate === "cancelled") {
          codes.add(candidate)
        }
      }
    }
  }
  if (fileName === "owner_auth_bot_remote.rs") {
    for (const m of prod.matchAll(/issue_remote_cert\(\s*"([a-z0-9_]+)"/g)) codes.add(m[1]!)
  }
  return codes
}

describe("Tauri Rust-vs-Web IPC error code parity contract", () => {
  it("maps every user-facing Rust TauriCommandError code in native-error-messages.ts and 5 locales", () => {
    const webSrc = readFileSync(NATIVE_ERROR_MESSAGES_PATH, "utf8")
    const mappedCodes = new Set([...webSrc.matchAll(/case\s+"([a-z0-9_]+)":/g)].map((m) => m[1]!))
    const importedKeys = new Set(
      [...webSrc.matchAll(/from\s+"#paraglide\/messages\/(errors_ipc_[a-z0-9_]+)"/g)].map((m) => m[1]!),
    )

    expect(mappedCodes.size).toBeGreaterThanOrEqual(45)
    expect(importedKeys.size).toBeGreaterThanOrEqual(45)

    for (const locale of ACTIVE_LOCALES) {
      const catalog = JSON.parse(readFileSync(resolve(MESSAGES_DIR, `${locale}.json`), "utf8")) as Record<
        string,
        unknown
      >
      for (const key of importedKeys) {
        expect(typeof catalog[key], `${locale}.json missing ${key}`).toBe("string")
        expect(String(catalog[key]).trim().length, `${locale}.json empty ${key}`).toBeGreaterThan(0)
      }
    }

    const unmapped: string[] = []
    for (const fileName of USER_FACING_IPC_RUST_FILES) {
      const src = readFileSync(resolve(RUST_SRC_DIR, fileName), "utf8")
      const emitted = extractRustIpcErrorCodes(fileName, src)
      for (const code of emitted) {
        if (mappedCodes.has(code)) continue
        if (fileName === "file_save_runtime.rs" && FILE_SAVE_LOCAL_CODES.has(code)) continue
        unmapped.push(`${fileName}: ${code}`)
      }
    }
    expect(unmapped).toEqual([])
  })

  it("keeps owner-signer.ts IPC_ERROR_CODES aligned with every owner_auth Rust error code", () => {
    const signerSrc = readFileSync(OWNER_SIGNER_PATH, "utf8")
    const setMatch = signerSrc.match(/const IPC_ERROR_CODES = new Set\(\[([\s\S]*?)\]\)/)
    expect(setMatch).not.toBeNull()
    const signerCodes = new Set([...setMatch![1]!.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]!))

    const ownerAuthCodes = new Set<string>(["active_account_required", "account_switched"])
    for (const fileName of OWNER_AUTH_RUST_FILES) {
      const src = readFileSync(resolve(RUST_SRC_DIR, fileName), "utf8")
      for (const code of extractRustIpcErrorCodes(fileName, src)) ownerAuthCodes.add(code)
    }

    const missingInSigner = [...ownerAuthCodes].filter((code) => !signerCodes.has(code)).sort()
    expect(missingInSigner).toEqual([])
  })
})

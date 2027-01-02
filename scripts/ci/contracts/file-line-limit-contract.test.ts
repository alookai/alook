import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { scriptKindFor } from "./ast-scan-helpers"
import {
  countRustProductionLines,
  countSourceLines,
  isGuardedProductionSourceFile,
  MAX_PRODUCTION_FILE_LINES,
  scanProductionFileLineCounts,
  type FileLineLimitRatchet,
  validateFileLineLimits,
} from "./file-line-limit-contract"

const root = resolve(import.meta.dirname, "../../..")
const ratchet = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../fixtures/file-line-limit-ratchet.json"), "utf8"),
) as FileLineLimitRatchet

describe("production file line-limit ratchet contract", () => {
  it("enforces the 1,000-line production file cap and monotonic ratchet across all guarded roots", { timeout: 60_000 }, () => {
    expect(ratchet.maxLines).toBe(MAX_PRODUCTION_FILE_LINES)
    expect(Object.keys(ratchet.maxLinesByFile).filter((file) => file.startsWith("src/daemon/"))).toEqual([])
    const report = validateFileLineLimits(root, ratchet)
    expect(report.scannedFileCount).toBeGreaterThan(2000)
    expect(report.violations).toEqual([])
    expect(Object.keys(report.overLimitFiles).sort()).toEqual(Object.keys(ratchet.maxLinesByFile).sort())
  })

  it("counts LF, CRLF, CR-only, and no-trailing-newline source lines accurately", () => {
    expect(countSourceLines("")).toBe(0)
    expect(countSourceLines("\n")).toBe(0)
    expect(countSourceLines("a\nb\nc\n")).toBe(3)
    expect(countSourceLines("a\r\nb\r\nc")).toBe(3)
    expect(countSourceLines("a\rb\rc\r")).toBe(3)
  })

  it("guards live /test/ API routes, multi-dot non-test files, and non-Rust gen/target paths while skipping real test roots and generated assets", () => {
    expect(
      isGuardedProductionSourceFile("src/web/src/app/api/community/bots/[id]/webhooks/[webhookId]/test/route.ts"),
    ).toBe(true)
    expect(isGuardedProductionSourceFile("src/web/src/lib/webhook.test.server.ts")).toBe(true)
    expect(isGuardedProductionSourceFile("src/daemon/src/gen/helper.ts")).toBe(true)
    expect(isGuardedProductionSourceFile("src/daemon/src/target/helper.ts")).toBe(true)

    expect(isGuardedProductionSourceFile("src/web/src/test/helper.ts")).toBe(false)
    expect(isGuardedProductionSourceFile("src/shared/test/helper.ts")).toBe(false)
    expect(isGuardedProductionSourceFile("src/daemon/src/foo.test.ts")).toBe(false)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/gen/android/app.js")).toBe(false)
    expect(isGuardedProductionSourceFile("src/web/public/sw.js")).toBe(false)
    expect(isGuardedProductionSourceFile("src/web/public/community-shell/chunk.js")).toBe(false)
    expect(isGuardedProductionSourceFile("src/daemon/bundled/index.js")).toBe(false)

    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/src/lib.rs")).toBe(true)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/build.rs")).toBe(true)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/plugins/file-save/src/lib.rs")).toBe(true)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/crates/alook-cli-shim/src/main.rs")).toBe(true)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/src/owner_auth_tests.rs")).toBe(false)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/src/foo_test.rs")).toBe(false)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/src/autostart/tests.rs")).toBe(false)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/tests/integration.rs")).toBe(false)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/gen/apple/main.rs")).toBe(false)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/target/debug/build.rs")).toBe(false)
  })

  it("counts Rust production lines across comments, strings, chars/lifetimes, and cfg(test) algebra", () => {
    expect(countRustProductionLines("")).toBe(0)
    expect(countRustProductionLines("\n")).toBe(0)

    const wholeFileTest = [
      "#![cfg(test)]",
      "fn helper() {}",
      "fn more() {}",
    ].join("\n")
    expect(countRustProductionLines(wholeFileTest)).toBe(0)

    const lexAndAlgebra = [
      "#![allow(dead_code)]",
      "// #[cfg(test)] in line comment does not exclude",
      "/* outer /* nested #[cfg(test)] */ comment */",
      'const RAW: &str = r#"#[cfg(test)] mod fake { fn a() {} }"#;',
      'const RAW2: &[u8] = br##"quote " and { brace\n#[cfg(test)]"##;',
      'const CSTR: &core::ffi::CStr = cr#"#[cfg(test)]"#;',
      'const QSTR: &str = "escaped \\" and \\\\ \\\n next";',
      'const BSTR: &[u8] = b"bytes";',
      "const CH: char = '{';",
      "const ESC_CH: char = '\\'';",
      "const UNICODE_CH: char = '😀';",
      "const BYTE_CH: u8 = b'{';",
      "const BYTE_ESC: u8 = b'\\n';",
      "fn lifetimes<'a, 'b>(r#type: &'a str, _b: &'b str) -> &'a str { r#type }",
      "#[cfg(any(windows, test))]",
      "fn win_or_test() {}",
      '#[cfg(any(target_os = "macos", test))]',
      "fn mac_or_test() {}",
      "#[cfg(any(desktop, test))]",
      "fn desktop_or_test() {}",
      "#[cfg(not(test))]",
      "fn prod_only() {}",
      "#[cfg(all(desktop, not(test)))]",
      "fn desktop_prod_only() {}",
      '#[cfg(all(desktop, any(test, not(target_os = "macos"))))]',
      "fn mixed_kept() {}",
      "#[cfg(any(not(test), windows))]",
      "fn any_not_test_kept() {}",
      '#[cfg(feature = "extra")]',
      "fn feat_kept() {}",
      "#[cfg(custom_pred(test))]",
      "fn custom_kept() {}",
      "#[cfg_attr(test, derive(Debug))]",
      "struct KeptStruct {",
      "    prod_field: u32,",
      "    #[cfg(test)]",
      "    test_field_comma: u32,",
      "    #[cfg(test)]",
      "    test_field_last: u32",
      "}",
      "#[cfg(test)]",
      "fn excluded_basic() {",
      "    let _ = 1;",
      "}",
      "#[allow(dead_code)]",
      "#[cfg(all(test, desktop))]",
      "pub(crate) async unsafe fn excluded_generic<A, B>(a: A, _b: B)",
      "where",
      "    A: Clone,",
      "    B: Copy,",
      "{",
      "    let _ = a;",
      "}",
      "#[cfg(all(desktop, test))]",
      "const EXCLUDED_CONST: usize = {",
      "    let x = 1;",
      "    x",
      "};",
      "#[cfg(any(test, all(test, unix)))]",
      "mod excluded_external;",
      "#[cfg(not(not(test)))]",
      "fn excluded_double_not() {}",
      "fn with_inline_test_blocks() {",
      "    #[cfg(test)]",
      "    {",
      "        let _ = 1;",
      "    }",
      "    #[cfg(test)]",
      "    thread_local! {",
      "        static COUNTER: usize = 0;",
      "    }",
      "    #[cfg(test)]",
      "    let _stmt = [1, 2];",
      "    let _prod = 42;",
      "}",
      "mod platform {",
      "    fn prod_in_mod() {}",
      "    #[cfg(test)]",
      "    pub(crate) async unsafe fn mod_test_generic<A, B>(_a: A, _b: B) {}",
      "    #[cfg(test)]",
      "    mod hook_tests {",
      "        #[test]",
      "        fn nested() {}",
      "    }",
      "}",
    ].join("\n")

    // Total lines = 87 (85 array elements + 2 embedded newlines in RAW2 & QSTR); excluded lines:
    // test_field_comma (2) + test_field_last (2) + excluded_basic (4) + excluded_generic (9)
    // + EXCLUDED_CONST (5) + excluded_external (2) + excluded_double_not (2)
    // + inline block (4) + thread_local! (4) + stmt (2) + mod_test_generic (2) + hook_tests (5)
    // = 43 excluded -> 44 prod
    expect(countRustProductionLines(lexAndAlgebra)).toBe(44)
    expect(countRustProductionLines("#[cfg(test\nfn malformed() {}")).toBe(2)
    expect(countRustProductionLines("#![cfg(test\nfn malformed() {}")).toBe(2)

    const counts = scanProductionFileLineCounts(root)
    for (const guardedRust of [
      "src/desktop/src-tauri/src/external_daemon.rs",
      "src/desktop/src-tauri/src/updater.rs",
      "src/desktop/src-tauri/src/owner_auth.rs",
      "src/desktop/src-tauri/src/daemon_local_machines.rs",
    ]) {
      const lines = counts.get(guardedRust)
      expect(lines, guardedRust).toBeGreaterThan(0)
      expect(lines, guardedRust).toBeLessThanOrEqual(MAX_PRODUCTION_FILE_LINES)
    }
    expect(counts.has("src/desktop/src-tauri/src/owner_auth_tests.rs")).toBe(false)
  })

  it("handles escaped single quotes and = inside generics, bounds, if, match, and use blocks", () => {
    const escapedQuotes = [
      "#[cfg(test)]",
      "fn test_chars() {",
      "    let pair = ('\\'', '{');",
      "    let byte_pair = (b'\\'', b'{');",
      "    let _ = (pair, byte_pair);",
      "}",
      "fn prod_1() {}",
      "fn prod_2() {}",
      "fn prod_3() {}",
    ].join("\n")
    expect(countRustProductionLines(escapedQuotes)).toBe(3)

    const genericDefaultStruct = [
      "#[cfg(test)]",
      "struct S<T = String> {",
      "    val: T,",
      "}",
      "fn prod_1() {}",
      "fn prod_2() {}",
      "fn prod_3() {}",
    ].join("\n")
    expect(countRustProductionLines(genericDefaultStruct)).toBe(3)

    const assocTypeBoundFn = [
      "#[cfg(test)]",
      "fn f<I: Iterator<Item = u8>>(i: I) -> usize {",
      "    i.count()",
      "}",
      "fn prod_1() {}",
      "fn prod_2() {}",
      "fn prod_3() {}",
    ].join("\n")
    expect(countRustProductionLines(assocTypeBoundFn)).toBe(3)

    const dynReturnTypeFn = [
      "#[cfg(test)]",
      "fn f() -> Box<dyn Iterator<Item = u8>> {",
      "    Box::new(std::iter::empty())",
      "}",
      "fn prod_1() {}",
      "fn prod_2() {}",
    ].join("\n")
    expect(countRustProductionLines(dynReturnTypeFn)).toBe(2)

    const whereOutputFn = [
      "#[cfg(test)]",
      "fn f<F>(_f: F)",
      "where",
      "    F: std::future::Future<Output = ()>,",
      "{",
      "}",
      "fn prod_1() {}",
      "fn prod_2() {}",
    ].join("\n")
    expect(countRustProductionLines(whereOutputFn)).toBe(2)

    const inlineIfStmt = [
      "fn prod(x: u8) {",
      "    #[cfg(test)]",
      "    if x == 1 {",
      "        let _ = 1;",
      "    }",
      "    let _a = x;",
      "    let _b = _a + 1;",
      "}",
    ].join("\n")
    expect(countRustProductionLines(inlineIfStmt)).toBe(4)

    const matchArmBlock = [
      "fn prod(x: u8) -> u8 {",
      "    match x {",
      "        0 => 0,",
      "        #[cfg(test)]",
      "        1 => { let _ = 1; }",
      "        #[cfg(test)]",
      "        2 => 2,",
      "        3 => 3,",
      "        _ => 4,",
      "    }",
      "}",
    ].join("\n")
    expect(countRustProductionLines(matchArmBlock)).toBe(7)

    const multilineUseBlock = [
      "#[cfg(test)]",
      "use std::collections::{",
      "    HashMap,",
      "}",
      ";",
      "fn prod_1() {}",
    ].join("\n")
    expect(countRustProductionLines(multilineUseBlock)).toBe(1)

    const constFnAndExternCrate = [
      "#[cfg(test)]",
      "pub const fn test_const_fn() -> usize {",
      "    1",
      "}",
      "#[cfg(test)]",
      "extern crate alloc;",
      "#[cfg(test)]",
      "default fn test_default_fn() {}",
      "#[cfg(test)]",
      "extern \"C\" fn test_extern_fn() {}",
      "fn prod_1() {}",
    ].join("\n")
    expect(countRustProductionLines(constFnAndExternCrate)).toBe(1)
  })

  it("enforces Rust 1,000-line prod ratchet while allowing #[cfg(test)] growth and skipping test files", () => {
    const fixtureRoot = mkdtempSync(resolve(tmpdir(), "file-line-limit-rust-"))
    try {
      const rustDir = resolve(fixtureRoot, "src/desktop/src-tauri/src")
      mkdirSync(rustDir, { recursive: true })

      const makeProdLines = (n: number) =>
        Array.from({ length: n }, (_, i) => `pub fn f_${i}() -> usize { ${i} }`).join("\n")
      const makeTestBlock = (n: number) => [
        "#[cfg(test)]",
        "mod tests {",
        ...Array.from({ length: n }, (_, i) => `    #[test] fn t_${i}() {}`),
        "}",
      ].join("\n")

      writeFileSync(resolve(rustDir, "unratcheted.rs"), `${makeProdLines(1001)}\n`)
      writeFileSync(resolve(rustDir, "ratcheted_grew.rs"), `${makeProdLines(1051)}\n${makeTestBlock(10)}\n`)
      writeFileSync(resolve(rustDir, "ratcheted_tests_only.rs"), `${makeProdLines(1050)}\n${makeTestBlock(60)}\n`)
      writeFileSync(resolve(rustDir, "standalone_tests.rs"), `${makeProdLines(1500)}\n`)

      const report = validateFileLineLimits(fixtureRoot, {
        schemaVersion: 1,
        policy: "test",
        maxLines: 1000,
        maxLinesByFile: {
          "src/desktop/src-tauri/src/ratcheted_grew.rs": 1050,
          "src/desktop/src-tauri/src/ratcheted_tests_only.rs": 1050,
        },
      })
      expect(report.scannedFileCount).toBe(3)
      expect(report.overLimitFiles).toEqual({
        "src/desktop/src-tauri/src/ratcheted_grew.rs": 1051,
        "src/desktop/src-tauri/src/ratcheted_tests_only.rs": 1050,
        "src/desktop/src-tauri/src/unratcheted.rs": 1001,
      })
      expect(report.violations).toEqual([
        'Ratcheted file "src/desktop/src-tauri/src/ratcheted_grew.rs" grew beyond its cap: '
          + "actual=1051, allowed=1050. Reduce or split it instead of raising the cap.",
        'Production file "src/desktop/src-tauri/src/unratcheted.rs" has 1001 lines (limit 1000). '
          + "Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.",
      ])
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })

  it("rejects new >1,000-line production files (including .jsx, src/desktop, and /test/ routes) and growth above ratchet caps", () => {
    const fixtureRatchet: FileLineLimitRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxLines: 1000,
      maxLinesByFile: {
        "src/web/src/legacy.ts": 1200,
      },
    }
    const report = validateFileLineLimits(root, fixtureRatchet, {
      lineCountsOverride: {
        "src/daemon/src/new-monster.ts": 1001,
        "src/daemon/src/new-monster.test.ts": 2500,
        "src/daemon/src/types.d.ts": 1500,
        "src/desktop/scripts/big.mjs": 1002,
        "src/web/src/app/api/community/bots/[id]/webhooks/[webhookId]/test/route.ts": 1004,
        "src/web/src/components/big.jsx": 1003,
        "src/web/src/lib/webhook.test.server.ts": 1005,
        "src/web/src/test/fixture-helper.ts": 1400,
        "src/web/src/legacy.ts": 1201,
        "src/web/src/ok.ts": 1000,
      },
    })
    expect(report.violations).toEqual([
      'Production file "src/daemon/src/new-monster.ts" has 1001 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Production file "src/desktop/scripts/big.mjs" has 1002 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Production file "src/web/src/app/api/community/bots/[id]/webhooks/[webhookId]/test/route.ts" has 1004 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Production file "src/web/src/components/big.jsx" has 1003 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Ratcheted file "src/web/src/legacy.ts" grew beyond its cap: actual=1201, allowed=1200. Reduce or split it instead of raising the cap.',
      'Production file "src/web/src/lib/webhook.test.server.ts" has 1005 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
    ])
  })

  it("requires removing stale entries and tightening caps when ratcheted files shrink", () => {
    const fixtureRatchet: FileLineLimitRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxLines: 1000,
      maxLinesByFile: {
        "src/web/src/cleaned.ts": 1150,
        "src/web/src/missing.ts": 1300,
        "src/web/src/shrunk.ts": 1400,
      },
    }
    const report = validateFileLineLimits(root, fixtureRatchet, {
      lineCountsOverride: {
        "src/web/src/cleaned.ts": 850,
        "src/web/src/shrunk.ts": 1250,
      },
    })
    expect(report.violations).toEqual([
      'Stale ratchet entry "src/web/src/cleaned.ts": file is now 850 lines (<= 1000); remove it from file-line-limit-ratchet.json.',
      'Stale ratchet entry "src/web/src/missing.ts": file does not exist in guarded production roots.',
      'Ratchet cap for "src/web/src/shrunk.ts" can be tightened: actual=1250, allowed=1400; lower its cap in file-line-limit-ratchet.json.',
    ])
  })

  it("rejects unsorted ratchet keys, tampered maxLines, and boundary cap === maxLines", () => {
    const fixtureRatchet: FileLineLimitRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxLines: 1200,
      maxLinesByFile: {
        "src/web/src/z.ts": 1300,
        "src/web/src/a.ts": 1200,
      },
    }
    const report = validateFileLineLimits(root, fixtureRatchet, {
      lineCountsOverride: {
        "src/web/src/a.ts": 1200,
        "src/web/src/z.ts": 1300,
      },
    })
    expect(report.violations).toEqual([
      "Invalid ratchet maxLines: expected 1000, received 1200.",
      "file-line-limit-ratchet.json keys must remain sorted lexicographically.",
      'Invalid ratchet cap for "src/web/src/a.ts": expected integer > 1200, received 1200.',
    ])
  })

  it("traverses real disk trees honoring LF/CRLF/CR, SKIPPED_DIRS, and symlinked source files", () => {
    const fixtureRoot = mkdtempSync(resolve(tmpdir(), "file-line-limit-contract-"))
    try {
      const daemonDir = resolve(fixtureRoot, "src/daemon/src")
      const distDir = resolve(fixtureRoot, "src/daemon/dist")
      const routeDir = resolve(fixtureRoot, "src/web/src/app/api/webhooks/test")
      const externalDir = resolve(fixtureRoot, "external")
      mkdirSync(daemonDir, { recursive: true })
      mkdirSync(distDir, { recursive: true })
      mkdirSync(routeDir, { recursive: true })
      mkdirSync(externalDir, { recursive: true })

      const lines1001Crlf = Array.from({ length: 1001 }, () => "const x = 1").join("\r\n") + "\r\n"
      const lines1002Cr = Array.from({ length: 1002 }, () => "const y = 2").join("\r")
      const lines1003Lf = Array.from({ length: 1003 }, () => "export const z = 3").join("\n") + "\n"

      writeFileSync(resolve(daemonDir, "over-crlf.ts"), lines1001Crlf)
      writeFileSync(resolve(distDir, "ignored-dist.ts"), lines1003Lf)
      writeFileSync(resolve(routeDir, "route.ts"), lines1002Cr)
      writeFileSync(resolve(externalDir, "target.ts"), lines1003Lf)
      symlinkSync(resolve(externalDir, "target.ts"), resolve(daemonDir, "linked.ts"))

      const report = validateFileLineLimits(fixtureRoot, {
        schemaVersion: 1,
        policy: "test",
        maxLines: 1000,
        maxLinesByFile: {},
      })
      expect(report.scannedFileCount).toBe(3)
      expect(report.overLimitFiles).toEqual({
        "src/daemon/src/linked.ts": 1003,
        "src/daemon/src/over-crlf.ts": 1001,
        "src/web/src/app/api/webhooks/test/route.ts": 1002,
      })
      expect(report.violations).toHaveLength(3)
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })
})

const STRICT_MULTILINE_BLOCK_ROOTS = [
  "src/api/", "src/shared/", "src/sdk/", "src/db-query-check/", "src/ui-perf-check/",
  "src/desktop/", "src/ws-do/", "src/queue-worker/", "src/page-host/", "src/release-host/", "src/app/",
] as const

function findSameLineMultiStatements(
  file: string,
  source: string,
  mode: "all" | "multiline-blocks" | "top-level" = "all",
): string[] {
  if (!source.includes(";")) return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const violations: string[] = []
  const check = (container: ts.Node, statements: ts.NodeArray<ts.Statement>, isCase: boolean) => {
    const isTop = ts.isSourceFile(container) || ts.isModuleBlock(container)
    if (mode === "top-level" && !isTop) return
    if (mode === "multiline-blocks" && (isCase || (!isTop
      && sf.getLineAndCharacterOfPosition(container.getStart(sf)).line === sf.getLineAndCharacterOfPosition(container.getEnd()).line))) return
    const byLine = new Map<number, ts.Statement[]>()
    for (const stmt of statements) {
      if (ts.isEmptyStatement(stmt)) continue
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1
      byLine.set(line, [...(byLine.get(line) ?? []), stmt])
    }
    for (const [line, list] of byLine) {
      if (list.length < 2) continue
      const last = list[list.length - 1]!
      if (isCase && list.length === 2 && (ts.isBreakStatement(last) || ts.isReturnStatement(last)
        || ts.isContinueStatement(last) || ts.isThrowStatement(last))) continue
      violations.push(`${file}:${line} packs ${list.length} sibling statements on one line`)
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) check(node, node.statements, false)
    else if (ts.isCaseClause(node) || ts.isDefaultClause(node)) check(node, node.statements, true)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

describe("AST same-line multi-statement packing contract", () => {
  it("forbids top-level multi-statement packing repo-wide and multiline-block packing across strict backend/CLI/shared roots", () => {
    const files = [...scanProductionFileLineCounts(root).keys()].filter((file) => !file.endsWith(".rs"))
    const violations = files.flatMap((file) => findSameLineMultiStatements(
      file,
      readFileSync(resolve(root, file), "utf8"),
      STRICT_MULTILINE_BLOCK_ROOTS.some((prefix) => file.startsWith(prefix)) ? "multiline-blocks" : "top-level",
    ))
    expect(files.length).toBeGreaterThan(2000)
    expect(violations).toEqual([])
  })

  it("catches packed statements including JSX expressions while allowing JSX text, templates, comments, TS types, for-loops, and switch cases", () => {
    const packed = [
      "const a = 1; const b = 2;",
      "export function Demo() {",
      "  const x = 1; const y = 2;",
      "  return <div>{(() => { a(); b(); })()}</div>;",
      "}",
    ].join("\n")
    expect(findSameLineMultiStatements("src/web/src/packed.tsx", packed, "all")).toEqual([
      "src/web/src/packed.tsx:1 packs 2 sibling statements on one line",
      "src/web/src/packed.tsx:3 packs 2 sibling statements on one line",
      "src/web/src/packed.tsx:4 packs 2 sibling statements on one line",
    ])

    const clean = [
      'type Headers = { "content-type": string; "x-id": string };',
      "type Repo = { get<T>(id: string): T; set<T>(id: string, v: T): void };",
      "/* block comment without leading stars\n   font-size: 14px; color: red;\n*/",
      "const css = `\n  font-size: 14px; color: red;\n  <p>Terms &amp; Privacy</p>\n`;",
      "export function Clean(kind: string, n: number) {",
      "  let total = 0;",
      "  for (let i = 0; i < n; i++) total += i;",
      "  try { total += 1; } catch {}",
      '  switch (kind) { case "a": total += 1; break; default: return null; }',
      "  return <p>Press Enter to send; Shift+Enter for newline &amp; more.</p>;",
      "}",
    ].join("\n")
    expect(findSameLineMultiStatements("src/web/src/clean.tsx", clean, "all")).toEqual([])
  })
})

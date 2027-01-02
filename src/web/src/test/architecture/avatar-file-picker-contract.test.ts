import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTs, parseTsFixture, SRC_ROOT, unwrapTsExpression, walkProductionTs } from "./ts-scan-utils"

const DETACHED_INPUT_CHECKBOX_ALLOWLIST = new Set([
  "lib/community/doc/doc-tiptap-extensions.ts",
])

const AVATAR_ICON_FULL_FILE_SCOPE = [
  "lib/community/media/image-crop.ts",
  "components/community/image-crop-dialog.tsx",
  "components/community/image-crop-dialog-lazy.tsx",
  "components/community/settings/settings-photo-picker-button.tsx",
  "hooks/community/use-owned-image-crop-task.ts",
  "components/community/shell/user-bar/use-shell-profile-controller.ts",
  "components/avatar/bot-avatar-picker-dialog.tsx",
  "components/community/settings/create-server-dialog.tsx",
  "hooks/community/mutations/profile.ts",
] as const

const MIXED_AVATAR_ICON_FILES: ReadonlyArray<{
  rel: string
  matchesDeclaration: (name: string) => boolean
  matchesJsx: (name: string) => boolean
}> = [
  {
    rel: "components/community/shell/server-settings-host.tsx",
    matchesDeclaration: (name) => /icon|crop/i.test(name),
    matchesJsx: (name) => (
      name === "onUploadIcon"
      || name === "LazyImageCropDialog"
      || name === "ImageCropDialog"
    ),
  },
  {
    rel: "hooks/community/mutations/servers.ts",
    matchesDeclaration: (name) => /uploadservericon|icon/i.test(name),
    matchesJsx: () => false,
  },
  {
    rel: "components/community/shell/rail/use-shell-rail-controller.ts",
    matchesDeclaration: (name) => name === "onCreateServer" || /icon|crop/i.test(name),
    matchesJsx: () => false,
  },
]

const USER_ERROR_REPORTING_CALLEES = new Set([
  "toast",
  "toastApiError",
  "reportClientError",
  "onError",
])

function isStringLiteralEqual(expr: ts.Expression, expected: string): boolean {
  const unwrapped = unwrapTsExpression(expr)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text.toLowerCase() === expected
  }
  return false
}

function isCreateInputCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node) || node.arguments.length < 1) return false
  const callee = unwrapTsExpression(node.expression)
  const isPropCreate =
    ts.isPropertyAccessExpression(callee) && callee.name.text === "createElement"
  const isBracketCreate =
    ts.isElementAccessExpression(callee)
    && Boolean(callee.argumentExpression)
    && isStringLiteralEqual(callee.argumentExpression, "createelement")
  if (!isPropCreate && !isBracketCreate) return false
  return isStringLiteralEqual(node.arguments[0]!, "input")
}

function findEnclosingBlock(node: ts.Node): ts.Node {
  let cursor: ts.Node | undefined = node.parent
  while (cursor) {
    if (ts.isBlock(cursor) || ts.isSourceFile(cursor)) return cursor
    cursor = cursor.parent
  }
  return node.getSourceFile()
}

function isAllowlistedCheckboxInput(node: ts.CallExpression): boolean {
  let parent: ts.Node | undefined = node.parent
  while (
    parent && (
      ts.isParenthesizedExpression(parent)
      || ts.isAsExpression(parent)
      || ts.isSatisfiesExpression(parent)
      || ts.isNonNullExpression(parent)
    )
  ) {
    parent = parent.parent
  }
  if (!parent || !ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) return false
  const varName = parent.name.text
  const scope = findEnclosingBlock(parent)
  let setsCheckbox = false
  let setsForbidden = false
  const visit = (n: ts.Node): void => {
    if (setsForbidden) return
    if (
      ts.isBinaryExpression(n)
      && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(n.left)
      && ts.isIdentifier(n.left.expression)
      && n.left.expression.text === varName
    ) {
      if (n.left.name.text === "type") {
        if (isStringLiteralEqual(n.right, "checkbox")) setsCheckbox = true
        else setsForbidden = true
      } else if (n.left.name.text === "accept") {
        setsForbidden = true
      }
    }
    if (
      ts.isPropertyAccessExpression(n)
      && ts.isIdentifier(n.expression)
      && n.expression.text === varName
      && n.name.text === "files"
    ) {
      setsForbidden = true
    }
    ts.forEachChild(n, visit)
  }
  visit(scope)
  return setsCheckbox && !setsForbidden
}

function findDetachedInputs(sf: ts.SourceFile, rel: string, label: string): string[] {
  const violations: string[] = []
  const allowCheckbox = DETACHED_INPUT_CHECKBOX_ALLOWLIST.has(rel)
  const visit = (node: ts.Node): void => {
    if (isCreateInputCall(node)) {
      if (!(allowCheckbox && isAllowlistedCheckboxInput(node))) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        violations.push(`${label}:${line} detached document.createElement("input") is forbidden`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

function isErrorReportingCall(node: ts.CallExpression): boolean {
  const callee = unwrapTsExpression(node.expression)
  if (ts.isIdentifier(callee)) {
    return USER_ERROR_REPORTING_CALLEES.has(callee.text)
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const target = unwrapTsExpression(callee.expression)
    if (ts.isIdentifier(target) && target.text === "console") return false
    if (ts.isIdentifier(target) && USER_ERROR_REPORTING_CALLEES.has(target.text)) return true
    return USER_ERROR_REPORTING_CALLEES.has(callee.name.text)
  }
  return false
}

function handlerSurfacesOrRethrows(body: ts.Node): boolean {
  let surfaced = false
  const visit = (node: ts.Node): void => {
    if (surfaced) return
    if (ts.isThrowStatement(node)) {
      surfaced = true
      return
    }
    if (ts.isCallExpression(node) && isErrorReportingCall(node)) {
      surfaced = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(body)
  return surfaced
}

function findSilentCatchesInNode(root: ts.Node, sf: ts.SourceFile, label: string): string[] {
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && !handlerSurfacesOrRethrows(node.block)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      violations.push(`${label}:${line} silent catch block swallows errors without reporting or rethrowing`)
    }
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(unwrapTsExpression(node.expression))
      && (unwrapTsExpression(node.expression) as ts.PropertyAccessExpression).name.text === "catch"
    ) {
      const handler = node.arguments[0]
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      if (!handler) {
        violations.push(`${label}:${line} .catch() without error handler`)
      } else {
        const unwrapped = unwrapTsExpression(handler)
        const isCallback = ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)
        const handled = isCallback
          ? handlerSurfacesOrRethrows(unwrapped.body)
          : (ts.isIdentifier(unwrapped) && USER_ERROR_REPORTING_CALLEES.has(unwrapped.text))
        if (!handled) {
          violations.push(`${label}:${line} silent .catch() swallows promise rejection`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return violations
}

function findMixedFileSilentCatches(
  sf: ts.SourceFile,
  label: string,
  matchesDeclaration: (name: string) => boolean,
  matchesJsx: (name: string) => boolean,
): string[] {
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && matchesDeclaration(node.name.text)) {
      violations.push(...findSilentCatchesInNode(node, sf, label))
      return
    }
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && matchesDeclaration(node.name.text)
    ) {
      violations.push(...findSilentCatchesInNode(node.initializer, sf, label))
      return
    }
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && matchesJsx(node.name.text)) {
      violations.push(...findSilentCatchesInNode(node, sf, label))
      return
    }
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))
      && ts.isIdentifier(node.tagName)
      && matchesJsx(node.tagName.text)
    ) {
      violations.push(...findSilentCatchesInNode(node, sf, label))
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

describe("avatar and icon file picker static AST contract", () => {
  it("forbids detached document.createElement(\"input\") across production src/web/src", () => {
    const violations: string[] = []
    for (const rel of walkProductionTs(SRC_ROOT)) {
      const sf = parseTs(rel)
      violations.push(...findDetachedInputs(sf, rel, `src/web/src/${rel}`))
    }
    expect(violations).toEqual([])
  })

  it("forbids silent try/catch and .catch() handlers across all avatar and icon flows", () => {
    const violations: string[] = []
    for (const rel of AVATAR_ICON_FULL_FILE_SCOPE) {
      const sf = parseTs(rel)
      violations.push(...findSilentCatchesInNode(sf, sf, `src/web/src/${rel}`))
    }
    for (const entry of MIXED_AVATAR_ICON_FILES) {
      const sf = parseTs(entry.rel)
      violations.push(
        ...findMixedFileSilentCatches(
          sf,
          `src/web/src/${entry.rel}`,
          entry.matchesDeclaration,
          entry.matchesJsx,
        ),
      )
    }
    expect(violations).toEqual([])
  })

  it("catches all detached input and silent catch bypasses in negative AST fixtures", () => {
    const detachedBypasses = parseTsFixture(`
      function viaCast() {
        const input = (document.createElement("input") as HTMLInputElement)
        input.type = "file"
        input.click()
      }
      function viaObjectAssign() {
        Object.assign(document.createElement("input"), { type: "file" }).click()
      }
      function viaHelper() {
        return document.createElement("input")
      }
      function viaBracket() {
        return document["createElement"]("input")
      }
    `, "detached-bypasses.ts")
    expect(findDetachedInputs(detachedBypasses, "other.ts", "detached-bypasses.ts")).toHaveLength(4)

    const allowedCheckbox = parseTsFixture(`
      function buildCheckbox() {
        const checkbox = document.createElement("input")
        checkbox.type = "checkbox"
        return checkbox
      }
    `, "doc-tiptap-extensions.ts")
    expect(
      findDetachedInputs(allowedCheckbox, "lib/community/doc/doc-tiptap-extensions.ts", "ok.ts"),
    ).toEqual([])

    const sneakyAllowlistFile = parseTsFixture(`
      function sneaky() {
        const input = document.createElement("input")
        input.type = "file"
      }
    `, "doc-tiptap-extensions.ts")
    expect(
      findDetachedInputs(sneakyAllowlistFile, "lib/community/doc/doc-tiptap-extensions.ts", "bad.ts"),
    ).toHaveLength(1)

    const silentCatches = parseTsFixture(`
      function badCatches(run: () => void, promise: Promise<void>) {
        try { run() } catch { return }
        try { run() } catch {}
        try { run() } catch (e) { console.error(e) }
        try { run() } catch (e) { console.warn(e) }
        try { run() } catch (e) { console.log(e) }
        void promise.catch(() => {})
        void promise.catch(() => undefined)
        void promise.catch(console.error)
      }
    `, "silent-catches.ts")
    expect(findSilentCatchesInNode(silentCatches, silentCatches, "silent-catches.ts")).toHaveLength(8)

    const hoistedCallback = parseTsFixture(`
      function ServerSettingsHost() {
        const handleUploadIcon = useCallback(() => {
          try { run() } catch { return }
        }, [])
        return <ServerSettings onUploadIcon={handleUploadIcon} />
      }
    `, "server-sidebar-slot.tsx")
    expect(
      findMixedFileSilentCatches(
        hoistedCallback,
        "server-sidebar-slot.tsx",
        MIXED_AVATAR_ICON_FILES[0]!.matchesDeclaration,
        MIXED_AVATAR_ICON_FILES[0]!.matchesJsx,
      ),
    ).toHaveLength(1)

    const safeCatches = parseTsFixture(`
      function goodCatches(run: () => void, promise: Promise<void>) {
        try { run() } catch (e) { toast.error(String(e)) }
        try { run() } catch (e) { toastApiError(e, "Failed") }
        try { run() } catch (e) { if (isAbortError(e)) return; throw e }
        void promise.catch((e) => { reportClientError(e, { kind: "chunk_load" }) })
      }
    `, "safe-catches.ts")
    expect(findSilentCatchesInNode(safeCatches, safeCatches, "safe-catches.ts")).toEqual([])
  })
})

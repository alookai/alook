import ts from "typescript"
import {
  compareCodePoint,
  enclosingFn,
  isProductionSourcePath,
  lineOf,
  memberAccess,
  propName,
  scriptKindFor,
  strLit,
  unwrap,
  walkAst,
  walkRepoFiles,
} from "./ast-scan-helpers"

export const WS_SOCKET_IO_HELPER_FILE = "src/ws-do/src/ws-durable/internal.ts"
export const WS_SOCKET_IO_HELPER_FUNCTIONS = {
  send: "safeSendWebSocket",
  close: "safeCloseWebSocket",
} as const

const TEST_HARNESS_RE = /(?:^|\/)test-harness\.[cm]?[jt]s$/
const FORBIDDEN_METHODS = new Set<"send" | "close">(["send", "close"])

export interface WsSocketIoViolation {
  readonly file: string
  readonly line: number
  readonly method: "send" | "close"
  readonly kind: "member-access" | "reflect-get" | "destructured-binding"
  readonly snippet: string
}

export function isWsDoProductionSourcePath(relPath: string): boolean {
  return (
    relPath.startsWith("src/ws-do/src/")
    && isProductionSourcePath(relPath)
    && !TEST_HARNESS_RE.test(relPath)
  )
}

function isInsideTypeContext(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isTypeNode(cur) || ts.isTypeAliasDeclaration(cur) || ts.isInterfaceDeclaration(cur)) {
      return true
    }
  }
  return false
}

function isPermittedHelperAccess(file: string, node: ts.Node, method: "send" | "close"): boolean {
  if (file !== WS_SOCKET_IO_HELPER_FILE) return false
  return enclosingFn(node) === WS_SOCKET_IO_HELPER_FUNCTIONS[method]
}

function bindingElementPropertyName(el: ts.BindingElement): string | null {
  if (el.propertyName) return propName(el.propertyName) ?? null
  return ts.isIdentifier(el.name) ? el.name.text : null
}

function isReflectGet(call: ts.CallExpression): "send" | "close" | null {
  const m = memberAccess(call.expression)
  if (!m || m.prop !== "get") return null
  const recv = unwrap(m.obj)
  if (!ts.isIdentifier(recv) || recv.text !== "Reflect") return null
  const key = strLit(call.arguments[1])
  return key === "send" || key === "close" ? key : null
}

export function scanSourceForRawWsSocketIo(file: string, source: string): WsSocketIoViolation[] {
  if (!source.includes("send") && !source.includes("close")) return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const violations: WsSocketIoViolation[] = []

  walkAst(sf, (node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      if (isInsideTypeContext(node)) return
      const m = memberAccess(node)
      if (!m || !FORBIDDEN_METHODS.has(m.prop as "send" | "close")) return
      const method = m.prop as "send" | "close"
      if (isPermittedHelperAccess(file, node, method)) return
      violations.push({
        file,
        line: lineOf(sf, node),
        method,
        kind: "member-access",
        snippet: node.getText(sf).trim(),
      })
      return
    }

    if (ts.isCallExpression(node)) {
      const reflected = isReflectGet(node)
      if (!reflected || isPermittedHelperAccess(file, node, reflected)) return
      violations.push({
        file,
        line: lineOf(sf, node),
        method: reflected,
        kind: "reflect-get",
        snippet: node.getText(sf).trim(),
      })
      return
    }

    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      for (const el of node.name.elements) {
        const key = bindingElementPropertyName(el)
        if (key !== "send" && key !== "close") continue
        if (isPermittedHelperAccess(file, el, key)) continue
        violations.push({
          file,
          line: lineOf(sf, el),
          method: key,
          kind: "destructured-binding",
          snippet: node.getText(sf).trim(),
        })
      }
    }
  })

  violations.sort(
    (a, b) => compareCodePoint(a.file, b.file) || a.line - b.line || compareCodePoint(a.method, b.method),
  )
  return violations
}

export function scanRepoForRawWsSocketIo(rootDir: string): WsSocketIoViolation[] {
  const files = walkRepoFiles(rootDir, ["src/ws-do/src"], isWsDoProductionSourcePath)
  const violations: WsSocketIoViolation[] = []
  for (const { file, source } of files) {
    violations.push(...scanSourceForRawWsSocketIo(file, source))
  }
  return violations
}

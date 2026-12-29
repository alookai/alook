import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  parseTs,
  parseTsFixture,
  SRC_ROOT,
  unwrapTsExpression,
  walkProductionTs,
} from "./ts-scan-utils"

type GuardViolation = {
  file: string
  line: number
  rule: "effect-view-source-full-guard" | "singleton-snapshot-token-current"
  detail: string
}

const EFFECT_HOOK_NAMES = new Set(["useEffect", "useLayoutEffect"])
const DEFERRED_CALL_NAMES = new Set([
  "addEventListener",
  "setTimeout",
  "setInterval",
  "subscribe",
])
const CAPTURE_METHODS = new Set(["capture", "tryCapture"])
const FULL_SNAPSHOT_ASSERT_NAMES = new Set([
  "assertCommunityLiveSnapshotTokenCurrent",
  "assertCommunitySnapshotTokenCurrent",
])

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function getCalleeName(expr: ts.Expression): string | null {
  const unwrapped = unwrapTsExpression(expr)
  if (ts.isIdentifier(unwrapped)) return unwrapped.text
  if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text
  return null
}

function isCommunityViewSourceInit(expr: ts.Expression | undefined): boolean {
  if (!expr) return false
  const unwrapped = unwrapTsExpression(expr)
  return (
    ts.isCallExpression(unwrapped)
    && getCalleeName(unwrapped.expression) === "useCommunityViewSource"
  )
}

function isCommunityViewSourceParam(param: ts.ParameterDeclaration): boolean {
  if (!param.type) return false
  const text = param.type.getText()
  return text.includes("useCommunityViewSource")
}

function collectCommunityViewSourceNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && isCommunityViewSourceInit(node.initializer)
    ) {
      names.add(node.name.text)
    } else if (
      ts.isParameter(node)
      && ts.isIdentifier(node.name)
      && isCommunityViewSourceParam(node)
    ) {
      names.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

function isDeferredEffectBody(body: ts.Node): boolean {
  let deferred = false
  const visit = (node: ts.Node): void => {
    if (deferred) return
    if (ts.isCallExpression(node)) {
      const name = getCalleeName(node.expression)
      if (name && (DEFERRED_CALL_NAMES.has(name) || /^listen[A-Z]/.test(name))) {
        deferred = true
        return
      }
    }
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left)
    ) {
      const prop = node.left.name.text
      const targetText = node.left.expression.getText()
      if (prop === "current" || targetText === "window" || /Window$/.test(targetText)) {
        deferred = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(body)
  return deferred
}

function isViewSourceCaptureCall(
  expr: ts.Expression,
  viewSources: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapTsExpression(expr)
  if (
    !ts.isCallExpression(unwrapped)
    || !ts.isPropertyAccessExpression(unwrapped.expression)
  ) {
    return false
  }
  const method = unwrapped.expression.name.text
  if (!CAPTURE_METHODS.has(method)) return false
  const receiver = unwrapTsExpression(unwrapped.expression.expression)
  return ts.isIdentifier(receiver) && viewSources.has(receiver.text)
}

function isAllowedGuardIdentifierUse(id: ts.Identifier): boolean {
  const parent = id.parent
  if (ts.isVariableDeclaration(parent) && parent.name === id) return true
  if (
    ts.isBinaryExpression(parent)
    && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && parent.left === id
  ) {
    return true
  }
  if (ts.isPropertyAccessExpression(parent) && parent.expression === id) {
    const prop = parent.name.text
    return prop === "assertOwner" || prop === "signal"
  }
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) {
    return true
  }
  if (ts.isIfStatement(parent) && parent.expression === id) return true
  if (
    ts.isBinaryExpression(parent)
    && (
      parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken
      || parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      || parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
    )
  ) {
    return true
  }
  return false
}

function checkDeferredEffect(
  sf: ts.SourceFile,
  fileRel: string,
  effectCallback: ts.ArrowFunction | ts.FunctionExpression,
  viewSources: ReadonlySet<string>,
  violations: GuardViolation[],
): void {
  if (!isDeferredEffectBody(effectCallback.body)) return

  const capturedGuards = new Set<string>()
  const collectCaptures = (node: ts.Node): void => {
    if (
      node !== effectCallback
      && (ts.isFunctionLike(node) || ts.isClassLike(node))
    ) {
      return
    }
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && isViewSourceCaptureCall(node.initializer, viewSources)
    ) {
      capturedGuards.add(node.name.text)
    } else if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(node.left)
      && isViewSourceCaptureCall(node.right, viewSources)
    ) {
      capturedGuards.add(node.left.text)
    } else if (
      ts.isCallExpression(node)
      && isViewSourceCaptureCall(node, viewSources)
    ) {
      const parent = node.parent
      const isBoundCapture =
        (ts.isVariableDeclaration(parent) && parent.initializer === node)
        || (
          ts.isBinaryExpression(parent)
          && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
          && parent.right === node
        )
      const isSyncPresenceCheck =
        (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken)
        || (ts.isIfStatement(parent) && parent.expression === node)
      if (!isBoundCapture && !isSyncPresenceCheck) {
        violations.push({
          file: fileRel,
          line: lineOf(sf, node),
          rule: "effect-view-source-full-guard",
          detail:
            "Long-lived effect must bind source.capture() and read only .assertOwner / .signal",
        })
      }
    }
    ts.forEachChild(node, collectCaptures)
  }
  collectCaptures(effectCallback.body)

  if (capturedGuards.size === 0) return

  const checkUses = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && capturedGuards.has(node.text)) {
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) {
        return
      }
      if (
        (ts.isPropertyAssignment(node.parent) && node.parent.name === node)
        || ts.isTypeReferenceNode(node.parent)
      ) {
        return
      }
      if (!isAllowedGuardIdentifierUse(node)) {
        violations.push({
          file: fileRel,
          line: lineOf(sf, node),
          rule: "effect-view-source-full-guard",
          detail: `Long-lived effect uses full snapshot guard "${node.text}" instead of "${node.text}.assertOwner"`,
        })
      }
    }
    ts.forEachChild(node, checkUses)
  }
  checkUses(effectCallback.body)
}

function checkSingletonTokenClasses(
  sf: ts.SourceFile,
  fileRel: string,
  violations: GuardViolation[],
): void {
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const tokenFields = new Set<string>()
      for (const member of node.members) {
        if (!ts.isConstructorDeclaration(member) || !member.body) continue
        const scanCtor = (inner: ts.Node): void => {
          if (
            ts.isBinaryExpression(inner)
            && inner.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && ts.isPropertyAccessExpression(inner.left)
            && inner.left.expression.kind === ts.SyntaxKind.ThisKeyword
            && ts.isCallExpression(unwrapTsExpression(inner.right))
          ) {
            const call = unwrapTsExpression(inner.right) as ts.CallExpression
            if (getCalleeName(call.expression) === "captureCommunityLiveSnapshotToken") {
              tokenFields.add(inner.left.name.text)
            }
          }
          ts.forEachChild(inner, scanCtor)
        }
        scanCtor(member.body)
      }
      if (tokenFields.size > 0) {
        const scanMethods = (inner: ts.Node): void => {
          if (ts.isCallExpression(inner)) {
            const callee = getCalleeName(inner.expression)
            if (callee && FULL_SNAPSHOT_ASSERT_NAMES.has(callee)) {
              for (const arg of inner.arguments) {
                const unwrapped = unwrapTsExpression(arg)
                if (
                  ts.isPropertyAccessExpression(unwrapped)
                  && unwrapped.expression.kind === ts.SyntaxKind.ThisKeyword
                  && tokenFields.has(unwrapped.name.text)
                ) {
                  violations.push({
                    file: fileRel,
                    line: lineOf(sf, inner),
                    rule: "singleton-snapshot-token-current",
                    detail:
                      `Class asserts full snapshot token "this.${unwrapped.name.text}" via ${callee}; `
                      + "use assertCommunityLiveSnapshotOwnerCurrent",
                  })
                }
              }
            }
          }
          ts.forEachChild(inner, scanMethods)
        }
        for (const member of node.members) {
          if (!ts.isConstructorDeclaration(member)) scanMethods(member)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

export function analyzeCommunityViewSourceEffectContract(
  sf: ts.SourceFile,
  fileRel = sf.fileName,
): GuardViolation[] {
  const violations: GuardViolation[] = []
  const viewSources = collectCommunityViewSourceNames(sf)

  if (viewSources.size > 0) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = getCalleeName(node.expression)
        if (callee && EFFECT_HOOK_NAMES.has(callee) && node.arguments.length >= 1) {
          const callback = unwrapTsExpression(node.arguments[0]!)
          if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
            checkDeferredEffect(sf, fileRel, callback, viewSources, violations)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  checkSingletonTokenClasses(sf, fileRel, violations)
  return violations
}

describe("community view-source effect and singleton owner guard contract", () => {
  it("forbids full snapshot guards in deferred effects and class singletons across src/web/src", () => {
    const violations: GuardViolation[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      violations.push(...analyzeCommunityViewSourceEffectContract(parseTs(fileRel), fileRel))
    }
    expect(violations).toEqual([])
  })

  it("rejects synthetic long-lived effect full guards and singleton TokenCurrent assertions", () => {
    const badListener = analyzeCommunityViewSourceEffectContract(
      parseTsFixture(
        `
        export function useBroken() {
          const source = useCommunityViewSource("broken")
          useEffect(() => {
            const original = source.capture()
            const onFocus = () => { original() }
            window.addEventListener("focus", onFocus)
            return () => window.removeEventListener("focus", onFocus)
          }, [source])
        }
      `,
        "bad-listener.ts",
      ),
    )
    expect(badListener).toEqual([
      expect.objectContaining({ rule: "effect-view-source-full-guard" }),
    ])

    const badTimer = analyzeCommunityViewSourceEffectContract(
      parseTsFixture(
        `
        export function useBrokenTimer() {
          const source = useCommunityViewSource("broken-timer")
          useEffect(() => {
            const assert = source.tryCapture()
            if (!assert) return
            const timer = setTimeout(() => { assert() }, 1000)
            return () => clearTimeout(timer)
          }, [source])
        }
      `,
        "bad-timer.ts",
      ),
    )
    expect(badTimer).toEqual([
      expect.objectContaining({ rule: "effect-view-source-full-guard" }),
    ])

    const badBarePass = analyzeCommunityViewSourceEffectContract(
      parseTsFixture(
        `
        export function useBrokenPass() {
          const source = useCommunityViewSource("broken-pass")
          useEffect(() => {
            const original = source.capture()
            const stop = listenNativeSignals(() => drain(original))
            return () => stop()
          }, [source])
        }
      `,
        "bad-pass.ts",
      ),
    )
    expect(badBarePass).toEqual([
      expect.objectContaining({ rule: "effect-view-source-full-guard" }),
    ])

    const badSingleton = analyzeCommunityViewSourceEffectContract(
      parseTsFixture(
        `
        class BadManager {
          readonly origin
          constructor(qc: QueryClient) {
            this.origin = captureCommunityLiveSnapshotToken(qc)
          }
          assertActive() {
            assertCommunityLiveSnapshotTokenCurrent(this.qc, this.origin, undefined)
          }
        }
      `,
        "bad-singleton.ts",
      ),
    )
    expect(badSingleton).toEqual([
      expect.objectContaining({ rule: "singleton-snapshot-token-current" }),
    ])
  })

  it("accepts owner-scoped guards, one-shot effect mutations, sync checks, and singleton OwnerCurrent", () => {
    const valid = analyzeCommunityViewSourceEffectContract(
      parseTsFixture(
        `
        function toOwnerGuard(assertOwner: () => void, signal: AbortSignal) {
          return Object.assign(() => assertOwner(), { signal })
        }

        export function useGood() {
          const source = useCommunityViewSource("good")
          useEffect(() => {
            const captured = source.capture()
            const ownerGuard = toOwnerGuard(captured.assertOwner, captured.signal)
            const onFocus = () => { ownerGuard() }
            window.addEventListener("focus", onFocus)
            return () => window.removeEventListener("focus", onFocus)
          }, [source])
          useEffect(() => {
            const assert = source.tryCapture()
            if (!assert) return
            const timer = setTimeout(() => { assert.assertOwner() }, 1000)
            return () => clearTimeout(timer)
          }, [source])
          useEffect(() => {
            const assert = source.tryCapture()
            if (!assert) return
            resolveOneShot({ assert })
          }, [source])
          useEffect(() => {
            if (!source.tryCapture()) return
            triggerSync()
          }, [source])
        }

        class GoodManager {
          readonly origin
          constructor(qc: QueryClient) {
            this.origin = captureCommunityLiveSnapshotToken(qc)
          }
          assertActive() {
            assertCommunityLiveSnapshotOwnerCurrent(this.qc, this.origin, undefined)
          }
        }
      `,
        "good.ts",
      ),
    )
    expect(valid).toEqual([])
  })
})

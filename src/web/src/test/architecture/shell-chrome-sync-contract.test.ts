import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const SHELL_SURFACES = [
  {
    name: "live /c shell (ShellFrameView)",
    file: path.join(SRC_ROOT, "components/community/shell/shell-frame-view.tsx"),
    inboxComponent: "LazyInboxPopover",
    railSpreadAllowsOnThreads: true,
    inboxSpreadAllowsWorkThreads: true,
  },
  {
    name: "landing demo (LandingInteractiveShell)",
    file: path.join(SRC_ROOT, "components/home/landing-interactive-shell.tsx"),
    inboxComponent: "InboxPopover",
    railSpreadAllowsOnThreads: false,
    inboxSpreadAllowsWorkThreads: false,
  },
  {
    name: "/brand-visual showcase (AppComponents)",
    file: path.join(SRC_ROOT, "app/brand-visual/app-components.tsx"),
    inboxComponent: "InboxPopover",
    railSpreadAllowsOnThreads: false,
    inboxSpreadAllowsWorkThreads: false,
  },
] as const

function parseTsx(filePath: string): ts.SourceFile {
  return ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

function collectJsxByName(sf: ts.SourceFile, tagName: string): ts.JsxAttributes[] {
  const matches: ts.JsxAttributes[] = []
  function visit(node: ts.Node): void {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (ts.isIdentifier(node.tagName) && node.tagName.text === tagName) {
        matches.push(node.attributes)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return matches
}

function collectImportedIdentifiers(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause?.namedBindings) continue
    if (ts.isNamedImports(stmt.importClause.namedBindings)) {
      for (const el of stmt.importClause.namedBindings.elements) {
        names.add(el.name.text)
      }
    }
  }
  return names
}

function hasJsxProp(attrs: ts.JsxAttributes, name: string): boolean {
  return attrs.properties.some((prop) => ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name)
}

function hasJsxSpread(attrs: ts.JsxAttributes): boolean {
  return attrs.properties.some((prop) => ts.isJsxSpreadAttribute(prop))
}

function getJsxBooleanPropValue(attrs: ts.JsxAttributes, name: string): boolean | undefined {
  for (const prop of attrs.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name) || prop.name.text !== name) continue
    if (!prop.initializer) return true
    if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
      if (prop.initializer.expression.kind === ts.SyntaxKind.TrueKeyword) return true
      if (prop.initializer.expression.kind === ts.SyntaxKind.FalseKeyword) return false
    }
  }
  return undefined
}

describe("shell chrome synchronization contract", () => {
  for (const surface of SHELL_SURFACES) {
    it(`keeps ${surface.name} synced with ServerRail Workbench, ActiveSessions counter, InboxDockTrigger, and InboxPopover`, () => {
      const sf = parseTsx(surface.file)
      const imports = collectImportedIdentifiers(sf)

      const rails = collectJsxByName(sf, "ServerRail")
      expect(rails.length, `${surface.name} must render <ServerRail>`).toBeGreaterThan(0)
      for (const rail of rails) {
        const hasThreads = hasJsxProp(rail, "onThreads") || (surface.railSpreadAllowsOnThreads && hasJsxSpread(rail))
        expect(hasThreads, `${surface.name} <ServerRail> is missing Workbench entry (onThreads)`).toBe(true)
        expect(hasJsxProp(rail, "footer"), `${surface.name} <ServerRail> is missing footer (ActiveSessions counter)`).toBe(true)
      }
      expect(
        imports.has("RailStatusDock")
        || imports.has("ActiveSessionsRailCounter")
        || imports.has("ActiveSessionsRailCounterView"),
        `${surface.name} must mount RailStatusDock, ActiveSessionsRailCounter, or ActiveSessionsRailCounterView`,
      ).toBe(true)

      const userBars = collectJsxByName(sf, "UserBar")
      expect(userBars.length, `${surface.name} must render <UserBar>`).toBeGreaterThan(0)
      for (const userBar of userBars) {
        expect(hasJsxProp(userBar, "inboxBar"), `${surface.name} <UserBar> must use inboxBar (InboxDockTrigger)`).toBe(true)
        expect(hasJsxProp(userBar, "inbox"), `${surface.name} <UserBar> must not use legacy inbox prop fallback`).toBe(false)
      }
      expect(imports.has("InboxDockTrigger"), `${surface.name} must import InboxDockTrigger`).toBe(true)

      const inboxes = collectJsxByName(sf, surface.inboxComponent)
      expect(inboxes.length, `${surface.name} must render <${surface.inboxComponent}>`).toBeGreaterThan(0)
      for (const inbox of inboxes) {
        expect(
          getJsxBooleanPropValue(inbox, "showHeaderTitle"),
          `${surface.name} <${surface.inboxComponent}> must pass showHeaderTitle={false}`,
        ).toBe(false)
        const hasWorkThreads = hasJsxProp(inbox, "unreadWorkThreads") || (surface.inboxSpreadAllowsWorkThreads && hasJsxSpread(inbox))
        expect(hasWorkThreads, `${surface.name} <${surface.inboxComponent}> must pass unreadWorkThreads`).toBe(true)
      }
    })
  }
})

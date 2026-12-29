import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const WEB_SRC = path.resolve(__dirname, "../..")
const ENTRY_FILE = path.join(WEB_SRC, "app/c/community-authenticated-entry.tsx")

const FORBIDDEN_BOOT_MODULES = [
  "hooks/community/use-desktop-local-daemon.ts",
  "lib/community/desktop-runtime-boot.ts",
  "lib/community/desktop-onboarding.ts",
  "lib/community/desktop-local-daemon.ts",
  "components/community/shell/desktop-runtime-boot-screen.tsx",
  "components/community/messages/decision-card.tsx",
  "components/community/messages/bot-error-card.tsx",
  "components/community/messages/forwarded-message-card.tsx",
  "components/community/messages/message-embed-list.tsx",
  "components/community/messages/media/html-attachment-preview.tsx",
  "components/community/messages/genui/genui-attachment-preview.tsx",
  "components/community/messages/media/message-image-stack.tsx",
  "components/community/messages/media/attachment-card.tsx",
  "components/community/messages/media/open-artifact-card.tsx",
  "components/community/messages/media/message-image-attachment.tsx",
  "components/community/messages/composer/composer-view.tsx",
  "components/community/messages/composer/use-composer-controller.ts",
  "components/community/messages/composer/composer-suggestion-popups.tsx",
  "components/community/channels/channel-pinned-bar.tsx",
  "components/community/messages/markdown/message-block-fullscreen-modal.tsx",
  "lib/streamdown-plugins.ts",
] as const

const FORBIDDEN_BOOT_PACKAGES = [
  "@tiptap/react",
  "@tiptap/extension-mention",
  "@tiptap/pm/model",
  "@tiptap/pm/state",
  "@alook/shared/dashboard",
  "@base-ui/react/radio",
  "@base-ui/react/radio-group",
] as const

function resolveLocalImport(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith("@/")) {
    base = path.join(WEB_SRC, specifier.slice(2))
  } else if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), specifier)
  } else {
    return null
  }
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  return null
}

function collectStaticImportGraph(entryFile: string): {
  files: Set<string>
  packages: Set<string>
} {
  const files = new Set<string>()
  const packages = new Set<string>()

  const visit = (file: string) => {
    if (files.has(file)) return
    files.add(file)
    const source = fs.readFileSync(file, "utf8")
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    for (const stmt of sf.statements) {
      let specifier: string | null = null
      if (
        ts.isImportDeclaration(stmt)
        && stmt.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword
        && ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        specifier = stmt.moduleSpecifier.text
      } else if (
        ts.isExportDeclaration(stmt)
        && !stmt.isTypeOnly
        && stmt.moduleSpecifier
        && ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        specifier = stmt.moduleSpecifier.text
      }
      if (!specifier) continue
      const resolved = resolveLocalImport(file, specifier)
      if (resolved) {
        visit(resolved)
      } else if (!specifier.startsWith(".") && !specifier.startsWith("@/")) {
        packages.add(specifier)
      }
    }
  }

  visit(entryFile)
  return { files, packages }
}

describe("community /c boot static import isolation", () => {
  it("keeps desktop boot, TipTap/ProseMirror, and non-initial rich message blocks out of /c static boot", () => {
    const { files, packages } = collectStaticImportGraph(ENTRY_FILE)
    const relativeFiles = new Set([...files].map((file) => path.relative(WEB_SRC, file).replace(/\\/g, "/")))

    const leakedModules = FORBIDDEN_BOOT_MODULES.filter((mod) => relativeFiles.has(mod))
    const leakedPackages = FORBIDDEN_BOOT_PACKAGES.filter((pkg) => packages.has(pkg))

    expect(leakedModules).toEqual([])
    expect(leakedPackages).toEqual([])
  })
})

import ts from "typescript"
import {
  TEST_FILE_RE,
  lineOf,
  propName,
  scriptKindFor,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export interface HardcodedCopyCounts {
  base: number
  blindSpot: number
  total: number
}

export interface WebI18nRuntimeReport {
  scannedFileCount: number
  sharedConstantViolations: string[]
  topLevelFreezeViolations: string[]
  intlDriftViolations: string[]
  violations: string[]
}

const PARAGLIDE_MESSAGES_SPECIFIER = "#paraglide/messages"
const PARAGLIDE_MESSAGE_MODULE_PREFIX = "#paraglide/messages/"

const SKIPPED_JSX_TAGS = new Set(["code", "pre", "script", "style", "kbd"])
const SVG_COPY_TAGS = new Set(["text", "tspan", "title"])
const BASE_COPY_JSX_ATTRS = new Set(["placeholder", "title", "aria-label", "alt", "label", "description"])
const EXTENDED_COPY_PROPS = new Set([
  ...BASE_COPY_JSX_ATTRS,
  "ariaLabel", "hint",
  "confirmLabel", "cancelLabel", "loadingLabel", "loadingText", "tooltip",
  "emptyLabel", "emptyTitle", "emptyDescription", "heading", "subline", "ctaLabel",
  "primaryCtaLabel", "webCtaLabel",
  "bullets", "flowLabel", "body", "shortLabel", "closeLabel", "closeTooltip",
  "emptyMessage", "errorMessage", "errorLabel", "retryLabel", "listHeading", "popoverTitle",
  "privateLabel", "tagline", "caption", "helperText", "statusLabel", "actionLabel",
  "triggerLabel", "notice", "buttonLabel", "submitLabel", "backLabel", "nextLabel",
  "badgeLabel", "tooltipText", "emptyHint", "emptyBody", "fallbackLabel", "defaultLabel",
  "ariaDescription", "loadingMessage", "successMessage", "displayLabel",
])
const APP_SCOPED_COPY_PROPS = new Set(["intro", "subtitle"])
const ARRAY_COPY_PROPS = new Set(["bullets", "emptyBullets"])
const TOAST_METHODS = new Set(["success", "error", "info", "warning", "message", "loading"])

const NON_UI_CALLEE_RE =
  /^(?:lazyLoad|Error|TypeError|RangeError|console\.\w+|track[A-Z]\w*|capture[A-Z]\w*|report[A-Z]\w*|log[A-Z]\w*)$/
const LAZY_FEEDBACK_JSX_TAGS = new Set(["LazyFeedback", "LazyRenderBoundary"])
const ACRONYM_TECH_TOKEN_RE = /^[A-Z]{2,}[a-z][A-Za-z0-9]*$/
const CLI_OR_CODE_RE = /^(?:npx|npm|pnpm|yarn|bun|curl|brew|git|ssh|cd|ls|cat|alook)\s+/
const CSS_FUNC_RE =
  /^(?:rgba?|hsla?|oklch|oklab|color-mix|clamp|calc|var|linear-gradient|radial-gradient|cubic-bezier)\(/i
const MIME_TYPE_RE = /^[a-z0-9_/-]+\/[a-z0-9_.+-]+$/i
const SINGLE_WORD_UI_COPY_LOWER_RE =
  /^(?:now|never|expired|running|replies|reply|unavailable|available|task|tasks|profile|controls|loading|saving|sending|hidden|visible|active|inactive|pending|failed|online|offline|muted|unread|pinned|archived|deleted|removed|copied|saved|updated|created|connected|disconnected|reconnecting|blocked|queued|scheduled|completed|cancelled|canceled|paused|stopped|starting|working|thinking|waiting|empty|today|yesterday|tomorrow|ago|left|more|less|bot|bots|machine|machines|server|servers|channel|channels|thread|threads|member|members|message|messages|file|files|image|images|link|links|cancel|close|save|delete|remove|edit|copy|share|retry|send|open|back|next|done|hide|show|expand|collapse|search|filter|clear|reset|confirm|approve|reject|allow|deny|enable|disable|private|public|optional|required|custom|unnamed|unknown|owner|admin|guest|minutes|hours|days|weeks|months|years)$/
const SHORT_UPPER_UI_COPY_RE =
  /^(?:DM|DMS|NEW|NOW|PRO|FREE|BETA|LIVE|SOON|ALL|YOU|YES|NO|ON|OFF|DONE|IDLE|BUSY|OPEN|EDIT|SAVE|COPY|SEND|STOP|BACK|NEXT|MORE|NONE|AUTO|FULL|HIDE|SHOW|MUTE|FAIL|WARN|INFO|HELP)$/

const APP_RUNTIME_PREFIXES = [
  "src/web/src/app/c/",
  "src/web/src/app/(auth)/",
  "src/web/src/components/community/",
  "src/web/src/components/ui/",
  "src/web/src/components/brand/",
  "src/web/src/components/layout/",
  "src/web/src/components/remote-image/",
  "src/web/src/components/runtime/",
  "src/web/src/components/privacy/",
  "src/web/src/hooks/",
  "src/web/src/lib/community/",
  "src/web/src/lib/billing/",
  "src/web/src/stores/",
  "src/web/src/contexts/",
] as const

const APP_RUNTIME_EXACT_FILES = new Set([
  "src/web/src/components/home/hero-download-cta.tsx",
  "src/web/src/lib/terms.ts",
  "src/web/src/lib/dpa.ts",
  "src/web/src/lib/auth-failure.ts",
  "src/web/src/lib/business-schema-lifecycle.ts",
  "src/web/src/lib/lazy-feedback.tsx",
  "src/web/src/lib/view-recovery.tsx",
  "src/web/src/lib/overlay-load.tsx",
  "src/web/src/lib/time.ts",
  "src/web/src/lib/file-download.ts",
  "src/web/src/lib/file-save.ts",
])

const SSR_METADATA_ROUTE_RE = /(?:^|\/)(?:page|layout|not-found)\.tsx$/

const SHARED_UI_CONSTANT_OWNERS: Readonly<Record<string, string>> = {
  NOTIF_LEVELS: "src/web/src/lib/community/channels/notif-level-copy.ts",
  HUMAN_STATUS_PRESETS: "src/web/src/components/community/social/status-presets.ts",
  BOT_WEBHOOK_PROVIDER_META: "src/web/src/lib/community/bots/webhook-provider-copy.ts",
  formatBotErrorTitle: "src/web/src/components/community/messages/bot-error-card.tsx",
  formatReasoningEffortLabel: "src/web/src/lib/community/bots/reasoning-effort-copy.ts",
}

const NOTIF_LEVEL_COPY_FIELDS = new Set(["label", "hint"])
const NOTIF_ITERATOR_METHODS = new Set(["map", "find", "filter", "forEach", "some", "every", "flatMap"])
const BOT_WEBHOOK_COPY_FIELDS = new Set([
  "label", "shortDescription", "setupSteps", "defaultNamePlaceholder",
  "secretLabel", "secretPlaceholder", "description",
])

const INTL_CTORS = new Set([
  "DateTimeFormat", "NumberFormat", "RelativeTimeFormat", "ListFormat", "PluralRules", "DisplayNames",
])
const TO_LOCALE_METHODS = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"])

export function isProductionWebFile(relPath: string, fileName: string, exts: RegExp): boolean {
  if (!exts.test(fileName) || fileName.endsWith(".d.ts")) return false
  if (TEST_FILE_RE.test(fileName) || /\.stories\.tsx?$/.test(fileName)) return false
  return !relPath.includes("/test/") && !relPath.includes("/__tests__/") && !relPath.includes("/test-runtime/")
}

export function isAppRuntimeI18nScope(relPath: string): boolean {
  return APP_RUNTIME_EXACT_FILES.has(relPath)
    || APP_RUNTIME_PREFIXES.some((prefix) => relPath.startsWith(prefix))
}

function isNaturalLanguageCopy(raw: string, properNouns: ReadonlySet<string>): boolean {
  const trimmed = raw.replace(/\s+/g, " ").trim()
  if (trimmed.length < 2) return false
  if (!/[A-Za-z]{2,}/.test(trimmed)) return false
  if (properNouns.has(trimmed)) return false
  if (/^(?:https?:\/\/|mailto:|\/[a-z0-9/_.-]*$|#[a-z0-9_-]+$)/i.test(trimmed)) return false
  if (/^[a-z0-9._:/#-]+$/.test(trimmed) && !trimmed.includes(" ")) {
    return SINGLE_WORD_UI_COPY_LOWER_RE.test(trimmed)
  }
  if (/^[A-Z0-9_./:-]{2,6}$/.test(trimmed) && !trimmed.includes(" ")) {
    return SHORT_UPPER_UI_COPY_RE.test(trimmed)
  }
  if (CLI_OR_CODE_RE.test(trimmed)) return false
  if (CSS_FUNC_RE.test(trimmed)) return false
  if (MIME_TYPE_RE.test(trimmed)) return false
  return true
}

function isNonUiCall(node: ts.Node, sf: ts.SourceFile): boolean {
  if (ts.isThrowStatement(node)) return true
  if (ts.isNewExpression(node)) {
    return node.expression.getText(sf).endsWith("Error")
  }
  if (ts.isCallExpression(node)) {
    return NON_UI_CALLEE_RE.test(node.expression.getText(sf))
  }
  return false
}

function countExprNaturalLanguageStrings(
  node: ts.Node,
  properNouns: ReadonlySet<string>,
  allowArrays = false,
  skipAcronymTechTokens = false,
): number {
  const expr = ts.isExpression(node) ? unwrap(node) : node
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    const trimmed = expr.text.replace(/\s+/g, " ").trim()
    if (skipAcronymTechTokens && ACRONYM_TECH_TOKEN_RE.test(trimmed)) return 0
    return isNaturalLanguageCopy(expr.text, properNouns) ? 1 : 0
  }
  if (ts.isTemplateExpression(expr)) {
    const joined = [expr.head.text, ...expr.templateSpans.map((span) => span.literal.text)].join(" ")
    return isNaturalLanguageCopy(joined, properNouns) ? 1 : 0
  }
  if (ts.isConditionalExpression(expr)) {
    return countExprNaturalLanguageStrings(expr.whenTrue, properNouns, allowArrays, skipAcronymTechTokens)
      + countExprNaturalLanguageStrings(expr.whenFalse, properNouns, allowArrays, skipAcronymTechTokens)
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind
    if (
      op === ts.SyntaxKind.BarBarToken
      || op === ts.SyntaxKind.QuestionQuestionToken
      || op === ts.SyntaxKind.PlusToken
    ) {
      return countExprNaturalLanguageStrings(expr.left, properNouns, allowArrays, skipAcronymTechTokens)
        + countExprNaturalLanguageStrings(expr.right, properNouns, allowArrays, skipAcronymTechTokens)
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return countExprNaturalLanguageStrings(expr.right, properNouns, allowArrays, skipAcronymTechTokens)
    }
  }
  if (allowArrays && ts.isArrayLiteralExpression(expr)) {
    let total = 0
    for (const element of expr.elements) {
      total += countExprNaturalLanguageStrings(element, properNouns, false, skipAcronymTechTokens)
    }
    return total
  }
  return 0
}

function countGetterNaturalLanguageStrings(node: ts.Node, properNouns: ReadonlySet<string>): number {
  const expr = ts.isExpression(node) ? unwrap(node) : node
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    if (ts.isBlock(expr.body)) {
      let total = 0
      const visitReturn = (child: ts.Node): void => {
        if (ts.isReturnStatement(child) && child.expression) {
          total += countExprNaturalLanguageStrings(child.expression, properNouns)
          return
        }
        if (ts.isFunctionLike(child) && child !== expr) return
        ts.forEachChild(child, visitReturn)
      }
      visitReturn(expr.body)
      return total
    }
    return countExprNaturalLanguageStrings(expr.body, properNouns)
  }
  return countExprNaturalLanguageStrings(expr, properNouns)
}

function collectParaglideCallLocals(sf: ts.SourceFile): {
  nsLocals: Set<string>
  leafLocals: Set<string>
} {
  const nsLocals = new Set<string>()
  const leafLocals = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    const clause = stmt.importClause
    if (!clause || clause.isTypeOnly || !clause.namedBindings) continue
    if (spec === PARAGLIDE_MESSAGES_SPECIFIER) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        nsLocals.add(clause.namedBindings.name.text)
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (!el.isTypeOnly) leafLocals.add(el.name.text)
        }
      }
    } else if (spec.startsWith(PARAGLIDE_MESSAGE_MODULE_PREFIX) && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        if (!el.isTypeOnly) leafLocals.add(el.name.text)
      }
    }
  }
  return { nsLocals, leafLocals }
}

function hasTranslateNo(opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement, sf: ts.SourceFile): boolean {
  for (const prop of opening.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || prop.name.getText(sf) !== "translate" || !prop.initializer) continue
    if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text === "no"
    if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
      const inner = unwrap(prop.initializer.expression)
      return ts.isStringLiteral(inner) && inner.text === "no"
    }
  }
  return false
}

function isUseClientFile(sf: ts.SourceFile): boolean {
  const firstStmt = sf.statements[0]
  return Boolean(
    firstStmt
    && ts.isExpressionStatement(firstStmt)
    && ts.isStringLiteral(firstStmt.expression)
    && firstStmt.expression.text === "use client",
  )
}

export function scanHardcodedCopyInSourceFile(
  sf: ts.SourceFile,
  file: string,
  properNouns: ReadonlySet<string>,
): HardcodedCopyCounts {
  let base = 0
  let blindSpot = 0
  const isTsx = file.endsWith(".tsx")
  const inAppScope = isAppRuntimeI18nScope(file)
  const { nsLocals, leafLocals } = collectParaglideCallLocals(sf)
  const isCopyProp = (name: string): boolean =>
    EXTENDED_COPY_PROPS.has(name) || (inAppScope && APP_SCOPED_COPY_PROPS.has(name))

  function checkAttrs(
    attrs: ts.JsxAttributes,
    skipHere: boolean,
    inPropExpr: boolean,
    inSvg: boolean,
    isLazyFeedbackTag: boolean,
  ): void {
    for (const prop of attrs.properties) {
      if (!ts.isJsxAttribute(prop) || !prop.initializer) continue
      const name = prop.name.getText(sf)
      if (!skipHere && isLazyFeedbackTag && name === "label") {
        blindSpot += 1
        continue
      }
      if (ts.isStringLiteral(prop.initializer)) {
        if (!skipHere && isCopyProp(name) && isNaturalLanguageCopy(prop.initializer.text, properNouns)) {
          if (!inPropExpr && !inSvg && BASE_COPY_JSX_ATTRS.has(name)) {
            base += 1
          } else {
            blindSpot += 1
          }
        }
      } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
        if (!skipHere && name === "displayLabel") {
          blindSpot += countGetterNaturalLanguageStrings(prop.initializer.expression, properNouns)
        } else if (!skipHere && isCopyProp(name)) {
          blindSpot += countExprNaturalLanguageStrings(
            prop.initializer.expression,
            properNouns,
            ARRAY_COPY_PROPS.has(name),
          )
        }
        visit(prop.initializer.expression, skipHere, true, inSvg)
      }
    }
  }

  function visit(node: ts.Node, skip: boolean, inPropExpr: boolean, inSvg: boolean): void {
    if (isNonUiCall(node, sf)) return

    if (!skip && ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      if (ts.isIdentifier(callee) && (callee.text === "createPreloadableLazy" || callee.text === "preloadableLazy")) {
        const opts = node.arguments[2]
        if (opts && ts.isObjectLiteralExpression(opts)) {
          for (const prop of opts.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const key = propName(prop.name)
            if (key === "label") {
              blindSpot += 1
            } else if (key === "displayLabel") {
              blindSpot += countGetterNaturalLanguageStrings(prop.initializer, properNouns)
            }
          }
        }
        if (node.arguments[1]) visit(node.arguments[1], skip, inPropExpr, inSvg)
        return
      }
      const isParaglideCall = (
        ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression)
        && nsLocals.has(callee.expression.text)
      ) || (ts.isIdentifier(callee) && leafLocals.has(callee.text))
      if (isParaglideCall && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        for (const prop of node.arguments[0].properties) {
          if (ts.isPropertyAssignment(prop)) {
            blindSpot += countExprNaturalLanguageStrings(prop.initializer, properNouns, false, true)
          }
        }
        return
      }
      let toastArg: ts.Expression | undefined
      if (ts.isIdentifier(callee) && callee.text === "toast") {
        toastArg = node.arguments[0]
      } else if (ts.isIdentifier(callee) && (callee.text === "toastApiError" || callee.text === "getErrorMessage")) {
        toastArg = node.arguments[1]
      } else if (
        ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression)
        && callee.expression.text === "toast"
        && TOAST_METHODS.has(callee.name.text)
      ) {
        toastArg = node.arguments[0]
      }
      if (toastArg) {
        blindSpot += countExprNaturalLanguageStrings(toastArg, properNouns)
      }
    }

    if (!skip && ts.isBindingElement(node) && node.initializer) {
      const name = node.propertyName
        ? propName(node.propertyName)
        : (ts.isIdentifier(node.name) ? node.name.text : undefined)
      if (name && isCopyProp(name)) {
        blindSpot += countExprNaturalLanguageStrings(node.initializer, properNouns, ARRAY_COPY_PROPS.has(name))
      }
    }

    if (!skip && ts.isParameter(node) && node.initializer && ts.isIdentifier(node.name)) {
      const name = node.name.text
      if (isCopyProp(name) && (isTsx || name !== "label")) {
        blindSpot += countExprNaturalLanguageStrings(node.initializer, properNouns, ARRAY_COPY_PROPS.has(name))
      }
    }

    if (ts.isJsxSelfClosingElement(node)) {
      const rawTag = node.tagName.getText(sf)
      const tag = rawTag.toLowerCase()
      const nextSvg = inSvg || tag === "svg"
      const skipHere = skip || SKIPPED_JSX_TAGS.has(tag) || hasTranslateNo(node, sf)
      checkAttrs(node.attributes, skipHere, inPropExpr, nextSvg, LAZY_FEEDBACK_JSX_TAGS.has(rawTag))
      return
    }

    if (ts.isJsxElement(node)) {
      const rawTag = node.openingElement.tagName.getText(sf)
      const tag = rawTag.toLowerCase()
      const nextSvg = inSvg || tag === "svg"
      const skipHere = skip || SKIPPED_JSX_TAGS.has(tag) || hasTranslateNo(node.openingElement, sf)
      checkAttrs(
        node.openingElement.attributes,
        skipHere,
        inPropExpr,
        nextSvg,
        LAZY_FEEDBACK_JSX_TAGS.has(rawTag),
      )
      const scanTextHere = !skipHere && (!nextSvg || SVG_COPY_TAGS.has(tag))
      for (const child of node.children) {
        if (ts.isJsxText(child)) {
          if (scanTextHere && isNaturalLanguageCopy(child.text, properNouns)) {
            if (inPropExpr || nextSvg) blindSpot += 1
            else base += 1
          }
        } else if (ts.isJsxExpression(child) && child.expression) {
          if (scanTextHere) {
            blindSpot += countExprNaturalLanguageStrings(child.expression, properNouns)
          }
          visit(child.expression, skipHere, inPropExpr, nextSvg)
        } else {
          visit(child, skipHere, inPropExpr, nextSvg)
        }
      }
      return
    }

    if (!skip && ts.isPropertyAssignment(node)) {
      const name = propName(node.name)
      if (name === "displayLabel") {
        blindSpot += countGetterNaturalLanguageStrings(node.initializer, properNouns)
      } else if (name && isCopyProp(name)) {
        blindSpot += countExprNaturalLanguageStrings(node.initializer, properNouns, ARRAY_COPY_PROPS.has(name))
      }
    }

    ts.forEachChild(node, (child) => visit(child, skip, inPropExpr, inSvg))
  }

  visit(sf, false, false, false)
  return { base, blindSpot, total: base + blindSpot }
}

function collectDestructuredFields(pattern: ts.BindingName): string[] {
  if (!ts.isObjectBindingPattern(pattern)) return []
  const fields: string[] = []
  for (const el of pattern.elements) {
    if (el.dotDotDotToken) continue
    const key = el.propertyName
      ? propName(el.propertyName)
      : (ts.isIdentifier(el.name) ? el.name.text : undefined)
    if (key) fields.push(key)
  }
  return fields
}

export function scanSharedUiConstantsInSourceFile(sf: ts.SourceFile, file: string): string[] {
  const importedShared = new Map<string, string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    if (spec !== "@alook/shared" && !spec.startsWith("@alook/shared/")) continue
    if (stmt.importClause?.isTypeOnly) continue
    const named = stmt.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const el of named.elements) {
      if (el.isTypeOnly) continue
      const orig = el.propertyName?.text ?? el.name.text
      if (orig in SHARED_UI_CONSTANT_OWNERS) {
        importedShared.set(el.name.text, orig)
      }
    }
  }
  if (importedShared.size === 0) return []

  const violations: string[] = []
  const isSharedIdent = (expr: ts.Expression, canonical: string): boolean => {
    const inner = unwrap(expr)
    return ts.isIdentifier(inner) && importedShared.get(inner.text) === canonical
  }

  const visit = (
    node: ts.Node,
    webhookVars: ReadonlySet<string>,
    notifVars: ReadonlySet<string>,
  ): void => {
    let nextWebhookVars = webhookVars
    let nextNotifVars = notifVars

    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      let addedWebhook: Set<string> | null = null
      let addedNotif: Set<string> | null = null
      for (const stmt of node.statements) {
        if (!ts.isVariableStatement(stmt)) continue
        for (const decl of stmt.declarationList.declarations) {
          if (!decl.initializer) continue
          const init = unwrap(decl.initializer)
          if (ts.isElementAccessExpression(init) && isSharedIdent(init.expression, "BOT_WEBHOOK_PROVIDER_META")) {
            if (ts.isIdentifier(decl.name)) {
              addedWebhook ??= new Set(webhookVars)
              addedWebhook.add(decl.name.text)
            } else if (file !== SHARED_UI_CONSTANT_OWNERS.BOT_WEBHOOK_PROVIDER_META) {
              for (const field of collectDestructuredFields(decl.name)) {
                if (BOT_WEBHOOK_COPY_FIELDS.has(field)) {
                  violations.push(
                    `${file}:${lineOf(sf, decl)} destructures raw BOT_WEBHOOK_PROVIDER_META.${field}; `
                    + `use getWebhookProviderCopy() from ${SHARED_UI_CONSTANT_OWNERS.BOT_WEBHOOK_PROVIDER_META}.`,
                  )
                }
              }
            }
          } else if (ts.isElementAccessExpression(init) && isSharedIdent(init.expression, "NOTIF_LEVELS")) {
            if (ts.isIdentifier(decl.name)) {
              addedNotif ??= new Set(notifVars)
              addedNotif.add(decl.name.text)
            } else if (file !== SHARED_UI_CONSTANT_OWNERS.NOTIF_LEVELS) {
              for (const field of collectDestructuredFields(decl.name)) {
                if (NOTIF_LEVEL_COPY_FIELDS.has(field)) {
                  violations.push(
                    `${file}:${lineOf(sf, decl)} destructures raw NOTIF_LEVELS.${field}; `
                    + `use getNotifLevelCopy() from ${SHARED_UI_CONSTANT_OWNERS.NOTIF_LEVELS}.`,
                  )
                }
              }
            }
          }
        }
      }
      if (addedWebhook) nextWebhookVars = addedWebhook
      if (addedNotif) nextNotifVars = addedNotif
    }

    if (ts.isCallExpression(node)) {
      const fn = unwrap(node.expression)
      if (ts.isIdentifier(fn)) {
        const orig = importedShared.get(fn.text)
        if (
          (orig === "formatBotErrorTitle" || orig === "formatReasoningEffortLabel")
          && file !== SHARED_UI_CONSTANT_OWNERS[orig]
        ) {
          violations.push(
            `${file}:${lineOf(sf, node)} calls @alook/shared "${orig}" directly; `
            + `route localized UI copy through ${SHARED_UI_CONSTANT_OWNERS[orig]}.`,
          )
        }
      } else if (
        ts.isPropertyAccessExpression(fn)
        && isSharedIdent(fn.expression, "NOTIF_LEVELS")
        && NOTIF_ITERATOR_METHODS.has(fn.name.text)
      ) {
        const cb = node.arguments[0]
        if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0]) {
          const firstParam = cb.parameters[0].name
          if (ts.isIdentifier(firstParam)) {
            const cbNotifVars = new Set(nextNotifVars)
            cbNotifVars.add(firstParam.text)
            visit(cb.body, nextWebhookVars, cbNotifVars)
            return
          }
          if (file !== SHARED_UI_CONSTANT_OWNERS.NOTIF_LEVELS) {
            for (const field of collectDestructuredFields(firstParam)) {
              if (NOTIF_LEVEL_COPY_FIELDS.has(field)) {
                violations.push(
                  `${file}:${lineOf(sf, firstParam)} destructures raw NOTIF_LEVELS.${field}; `
                  + `use getNotifLevelCopy() from ${SHARED_UI_CONSTANT_OWNERS.NOTIF_LEVELS}.`,
                )
              }
            }
          }
        }
      }
    }

    if (
      ts.isIdentifier(node)
      && importedShared.get(node.text) === "HUMAN_STATUS_PRESETS"
      && !ts.isImportSpecifier(node.parent)
      && file !== SHARED_UI_CONSTANT_OWNERS.HUMAN_STATUS_PRESETS
    ) {
      violations.push(
        `${file}:${lineOf(sf, node)} references @alook/shared HUMAN_STATUS_PRESETS directly; `
        + `use STATUS_PRESETS + getStatusPresetLabel() from ${SHARED_UI_CONSTANT_OWNERS.HUMAN_STATUS_PRESETS}.`,
      )
    }

    if (ts.isPropertyAccessExpression(node)) {
      const target = unwrap(node.expression)
      const field = node.name.text
      if (file !== SHARED_UI_CONSTANT_OWNERS.BOT_WEBHOOK_PROVIDER_META && BOT_WEBHOOK_COPY_FIELDS.has(field)) {
        const isDirect = ts.isElementAccessExpression(target)
          && isSharedIdent(target.expression, "BOT_WEBHOOK_PROVIDER_META")
        const isAlias = ts.isIdentifier(target) && nextWebhookVars.has(target.text)
        if (isDirect || isAlias) {
          violations.push(
            `${file}:${lineOf(sf, node)} reads raw BOT_WEBHOOK_PROVIDER_META.${field}; `
            + `use getWebhookProviderCopy() from ${SHARED_UI_CONSTANT_OWNERS.BOT_WEBHOOK_PROVIDER_META}.`,
          )
        }
      }
      if (file !== SHARED_UI_CONSTANT_OWNERS.NOTIF_LEVELS && NOTIF_LEVEL_COPY_FIELDS.has(field)) {
        const isDirect = ts.isElementAccessExpression(target)
          && isSharedIdent(target.expression, "NOTIF_LEVELS")
        const isAlias = ts.isIdentifier(target) && nextNotifVars.has(target.text)
        if (isDirect || isAlias) {
          violations.push(
            `${file}:${lineOf(sf, node)} reads raw NOTIF_LEVELS.${field}; `
            + `use getNotifLevelCopy() from ${SHARED_UI_CONSTANT_OWNERS.NOTIF_LEVELS}.`,
          )
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextWebhookVars, nextNotifVars))
  }

  visit(sf, new Set(), new Set())
  return violations
}

export function scanTopLevelParaglideFreezeInSourceFile(sf: ts.SourceFile, file: string): string[] {
  if (!isAppRuntimeI18nScope(file)) return []
  const nsLocals = new Set<string>()
  const directLocals = new Set<string>()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    const clause = stmt.importClause
    if (!clause || clause.isTypeOnly || !clause.namedBindings) continue
    if (spec === PARAGLIDE_MESSAGES_SPECIFIER) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        nsLocals.add(clause.namedBindings.name.text)
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (!el.isTypeOnly) directLocals.add(el.name.text)
        }
      }
    } else if (spec.startsWith(PARAGLIDE_MESSAGE_MODULE_PREFIX) && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        if (!el.isTypeOnly) directLocals.add(el.name.text)
      }
    }
  }
  if (nsLocals.size === 0 && directLocals.size === 0) return []

  const isServerMetadataFile = !isUseClientFile(sf) && SSR_METADATA_ROUTE_RE.test(file)
  const violations: string[] = []

  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node)
      || ts.isGetAccessorDeclaration(node)
      || ts.isSetAccessorDeclaration(node)
      || ts.isConstructorDeclaration(node)
    ) {
      return
    }
    if (
      isServerMetadataFile
      && ts.isVariableStatement(node)
      && node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
      && node.declarationList.declarations.every(
        (decl) => ts.isIdentifier(decl.name) && decl.name.text === "metadata",
      )
    ) {
      return
    }
    if (ts.isCallExpression(node)) {
      const expr = unwrap(node.expression)
      let callLabel: string | null = null
      if (ts.isIdentifier(expr) && directLocals.has(expr.text)) {
        callLabel = `${expr.text}()`
      } else if (
        ts.isPropertyAccessExpression(expr)
        && ts.isIdentifier(expr.expression)
        && nsLocals.has(expr.expression.text)
      ) {
        callLabel = `${expr.expression.text}.${expr.name.text}()`
      }
      if (callLabel) {
        violations.push(
          `${file}:${lineOf(sf, node)} calls Paraglide message \`${callLabel}\` at module top level; `
          + "evaluate inside a function, getter, or component render so locale switching never freezes.",
        )
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

function isHardcodedEnglishLocaleArg(arg: ts.Expression): boolean {
  const inner = unwrap(arg)
  return (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner))
    && /^en(?:-|$)/i.test(inner.text)
}

function isImplicitLocaleArg(arg: ts.Expression | undefined, sf: ts.SourceFile): boolean {
  return !arg || arg.getText(sf) === "undefined"
}

export function scanIntlLocaleDriftInSourceFile(sf: ts.SourceFile, file: string): string[] {
  if (!isAppRuntimeI18nScope(file)) return []
  const violations: string[] = []

  const visit = (node: ts.Node, inFn: boolean): void => {
    const nextInFn = inFn
      || ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node)
      || ts.isGetAccessorDeclaration(node)
      || ts.isSetAccessorDeclaration(node)
      || ts.isConstructorDeclaration(node)

    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isPropertyAccessExpression(node.expression)) {
      const prop = node.expression.name.text
      const obj = node.expression.expression.getText(sf)
      if (obj === "Intl" && INTL_CTORS.has(prop)) {
        const isResolvedOptions = Boolean(
          node.parent
          && ts.isPropertyAccessExpression(node.parent)
          && node.parent.name.text === "resolvedOptions",
        )
        const arg0 = node.arguments?.[0]
        const arg1Text = node.arguments?.[1]?.getText(sf) ?? ""
        const isShortOffsetInvariant = arg1Text.includes("shortOffset")
        if (!isResolvedOptions && !isShortOffsetInvariant) {
          if (!inFn) {
            violations.push(
              `${file}:${lineOf(sf, node)} instantiates \`Intl.${prop}\` at module top level; `
              + "cache per active `getLocale()` so locale switching never freezes.",
            )
          } else if (isImplicitLocaleArg(arg0, sf) || (arg0 && isHardcodedEnglishLocaleArg(arg0))) {
            violations.push(
              `${file}:${lineOf(sf, node)} calls \`Intl.${prop}\` with implicit or hardcoded English locale; `
              + "pass `getLocale()` from `#paraglide/runtime`.",
            )
          }
        }
      } else if (ts.isCallExpression(node) && TO_LOCALE_METHODS.has(prop)) {
        const arg0 = node.arguments[0]
        if (isImplicitLocaleArg(arg0, sf) || (arg0 && isHardcodedEnglishLocaleArg(arg0))) {
          violations.push(
            `${file}:${lineOf(sf, node)} calls \`.${prop}()\` with implicit or hardcoded English locale; `
            + "pass `getLocale()` from `#paraglide/runtime`.",
          )
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextInFn))
  }

  visit(sf, false)
  return violations
}

export function scanWebI18nRuntimeInSource(file: string, source: string): {
  sharedConstantViolations: string[]
  topLevelFreezeViolations: string[]
  intlDriftViolations: string[]
} {
  const needsShared = source.includes("@alook/shared")
  const needsFreeze = isAppRuntimeI18nScope(file) && source.includes(PARAGLIDE_MESSAGES_SPECIFIER)
  const needsIntl = isAppRuntimeI18nScope(file) && (source.includes("Intl.") || source.includes("toLocale"))
  if (!needsShared && !needsFreeze && !needsIntl) {
    return { sharedConstantViolations: [], topLevelFreezeViolations: [], intlDriftViolations: [] }
  }
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  return {
    sharedConstantViolations: needsShared ? scanSharedUiConstantsInSourceFile(sf, file) : [],
    topLevelFreezeViolations: needsFreeze ? scanTopLevelParaglideFreezeInSourceFile(sf, file) : [],
    intlDriftViolations: needsIntl ? scanIntlLocaleDriftInSourceFile(sf, file) : [],
  }
}

export function validateWebI18nRuntime(
  rootDir: string,
  options?: { filesOverride?: ReadonlyArray<{ file: string; source: string }> },
): WebI18nRuntimeReport {
  const files = options?.filesOverride ?? walkRepoFiles(
    rootDir,
    ["src/web/src"],
    (rel, name) => isProductionWebFile(rel, name, /\.tsx?$/),
  )
  const sharedConstantViolations: string[] = []
  const topLevelFreezeViolations: string[] = []
  const intlDriftViolations: string[] = []

  for (const { file, source } of files) {
    const scan = scanWebI18nRuntimeInSource(file, source)
    sharedConstantViolations.push(...scan.sharedConstantViolations)
    topLevelFreezeViolations.push(...scan.topLevelFreezeViolations)
    intlDriftViolations.push(...scan.intlDriftViolations)
  }

  return {
    scannedFileCount: files.length,
    sharedConstantViolations,
    topLevelFreezeViolations,
    intlDriftViolations,
    violations: [
      ...sharedConstantViolations,
      ...topLevelFreezeViolations,
      ...intlDriftViolations,
    ],
  }
}

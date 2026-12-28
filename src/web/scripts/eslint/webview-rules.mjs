const EDITABLE_COMPONENT_NAMES = new Set([
  "Input",
  "Textarea",
  "AutoResizeTextarea",
  "input",
  "textarea",
])

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
])

const BLOCKING_DIALOG_GLOBALS = new Set(["alert", "confirm", "prompt"])
const GLOBAL_WINDOW_NAMES = new Set(["window", "globalThis", "self"])
const FORCED_SUB16_CLASS_RE = /(?:^|:)!text-(?:xs|sm|base)$|(?:^|:)!?text-\[(?:[0-9]|1[0-5])(?:\.\d+)?px\]$/

function getJsxTagName(nameNode) {
  if (!nameNode) return ""
  if (nameNode.type === "JSXIdentifier") return nameNode.name
  if (nameNode.type === "JSXMemberExpression") {
    return `${getJsxTagName(nameNode.object)}.${getJsxTagName(nameNode.property)}`
  }
  return ""
}

function getStaticString(node) {
  if (!node) return null
  if (node.type === "Literal" && typeof node.value === "string") return node.value
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked ?? null
  }
  if (node.type === "JSXExpressionContainer") return getStaticString(node.expression)
  return null
}

function getStaticNumber(node) {
  if (!node) return null
  if (node.type === "Literal" && typeof node.value === "number") return node.value
  if (node.type === "UnaryExpression" && node.operator === "+" && node.argument?.type === "Literal" && typeof node.argument.value === "number") {
    return node.argument.value
  }
  return null
}

function isSub16FontSizeStyle(valueNode) {
  const num = getStaticNumber(valueNode)
  if (num !== null) return num > 0 && num < 16
  const str = getStaticString(valueNode)
  if (!str) return false
  const trimmed = str.trim().toLowerCase()
  const pxMatch = /^(\d+(?:\.\d+)?)px$/.exec(trimmed)
  if (pxMatch) return Number(pxMatch[1]) > 0 && Number(pxMatch[1]) < 16
  const remMatch = /^(\d+(?:\.\d+)?)rem$/.exec(trimmed)
  if (remMatch) return Number(remMatch[1]) > 0 && Number(remMatch[1]) < 1
  return false
}

function collectClassStrings(expr, out) {
  if (!expr) return
  if (expr.type === "Literal" && typeof expr.value === "string") {
    out.push(expr.value)
    return
  }
  if (expr.type === "TemplateLiteral") {
    for (const q of expr.quasis) {
      if (q.value?.cooked) out.push(q.value.cooked)
    }
    for (const e of expr.expressions) collectClassStrings(e, out)
    return
  }
  if (expr.type === "ConditionalExpression") {
    collectClassStrings(expr.consequent, out)
    collectClassStrings(expr.alternate, out)
    return
  }
  if (expr.type === "LogicalExpression") {
    collectClassStrings(expr.left, out)
    collectClassStrings(expr.right, out)
    return
  }
  if (expr.type === "CallExpression") {
    for (const arg of expr.arguments) collectClassStrings(arg, out)
    return
  }
  if (expr.type === "ArrayExpression") {
    for (const elem of expr.elements) collectClassStrings(elem, out)
    return
  }
  if (expr.type === "ObjectExpression") {
    for (const prop of expr.properties) {
      if (prop.type === "Property" && !prop.computed) {
        if (prop.key.type === "Literal" && typeof prop.key.value === "string") out.push(prop.key.value)
        else if (prop.key.type === "Identifier") out.push(prop.key.name)
      }
    }
  }
}

function unwrapChainAndParens(node) {
  let current = node
  while (current) {
    if (current.type === "ChainExpression") {
      current = current.expression
      continue
    }
    if (current.type === "TSAsExpression" || current.type === "TSNonNullExpression" || current.type === "TSSatisfiesExpression") {
      current = current.expression
      continue
    }
    return current
  }
  return current
}

function isNavigatorObject(node) {
  const nav = unwrapChainAndParens(node)
  return (
    (nav?.type === "Identifier" && nav.name === "navigator")
    || (nav?.type === "MemberExpression"
      && !nav.computed
      && nav.object?.type === "Identifier"
      && GLOBAL_WINDOW_NAMES.has(nav.object.name)
      && nav.property?.type === "Identifier"
      && nav.property.name === "navigator")
  )
}

function getMemberPropertyName(memberNode) {
  if (!memberNode || memberNode.type !== "MemberExpression") return null
  return memberNode.computed
    ? getStaticString(memberNode.property)
    : memberNode.property?.type === "Identifier"
      ? memberNode.property.name
      : null
}

function isClipboardWriteTextMember(memberNode) {
  if (getMemberPropertyName(memberNode) !== "writeText") return null

  const obj = unwrapChainAndParens(memberNode.object)
  if (getMemberPropertyName(obj) !== "clipboard") return null
  if (!isNavigatorObject(obj.object)) return null

  return {
    optional: Boolean(memberNode.optional || obj.optional),
  }
}

export const noRawClipboardOrShare = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid direct navigator.clipboard and navigator.share access outside src/lib/clipboard.ts and src/lib/transfer/**.",
    },
    schema: [],
  },
  create(context) {
    return {
      MemberExpression(node) {
        const propName = getMemberPropertyName(node)
        if (propName !== "clipboard" && propName !== "share") return
        if (!isNavigatorObject(node.object)) return
        if (isLocalShadowed(context, node, "navigator")) return
        if (propName === "clipboard") {
          context.report({
            node,
            message:
              "Do not access navigator.clipboard directly; "
              + "use copyTextToClipboard() / copyRichTextToClipboard() from @/lib/clipboard or @/lib/transfer.",
          })
        } else {
          context.report({
            node,
            message:
              "Do not access navigator.share directly; "
              + "use shareOutText() / shareOutMedia() / useTransferCapabilities() from @/lib/transfer.",
          })
        }
      },
    }
  },
}

function isLocalShadowed(context, node, name) {
  const sourceCode = context.sourceCode ?? context.getSourceCode()
  let scope = sourceCode.getScope ? sourceCode.getScope(node) : context.getScope()
  while (scope) {
    if (scope.type !== "global" && scope.set && scope.set.has(name)) {
      const variable = scope.set.get(name)
      if (variable && variable.defs && variable.defs.length > 0) return true
    }
    scope = scope.upper
  }
  return false
}

function isVoidedWithoutRejectionHandler(callNode) {
  const topCall = callNode.parent?.type === "ChainExpression" ? callNode.parent : callNode
  return topCall.parent?.type === "UnaryExpression" && topCall.parent.operator === "void"
}

export const webviewEditableSize = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid forced sub-16px inline fontSize or !text-xs/!text-sm/text-[<16px] overrides on editable WebView inputs and textareas.",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        const tag = getJsxTagName(node.name)
        if (!EDITABLE_COMPONENT_NAMES.has(tag)) return

        let isReadOnly = false
        let inputType = null
        let classAttr = null
        let styleAttr = null

        for (const attr of node.attributes) {
          if (attr.type !== "JSXAttribute" || attr.name?.type !== "JSXIdentifier") continue
          const name = attr.name.name
          if (name === "readOnly") {
            if (attr.value === null) isReadOnly = true
            else if (attr.value.type === "JSXExpressionContainer" && attr.value.expression?.type === "Literal" && attr.value.expression.value === true) {
              isReadOnly = true
            }
          } else if (name === "type") {
            inputType = getStaticString(attr.value)?.toLowerCase() ?? null
          } else if (name === "className") {
            classAttr = attr
          } else if (name === "style") {
            styleAttr = attr
          }
        }

        if (isReadOnly) return
        if (inputType && NON_TEXT_INPUT_TYPES.has(inputType)) return

        if (styleAttr?.value?.type === "JSXExpressionContainer" && styleAttr.value.expression?.type === "ObjectExpression") {
          for (const prop of styleAttr.value.expression.properties) {
            if (prop.type !== "Property" || prop.computed) continue
            const keyName = prop.key.type === "Identifier" ? prop.key.name : getStaticString(prop.key)
            if (keyName === "fontSize" && isSub16FontSizeStyle(prop.value)) {
              context.report({
                node: prop,
                message: "Avoid inline fontSize below 16px on editable WebView controls; iOS WebViews auto-zoom inputs under 16px.",
              })
            }
          }
        }

        if (classAttr?.value) {
          const classExpr = classAttr.value.type === "JSXExpressionContainer" ? classAttr.value.expression : classAttr.value
          const strings = []
          collectClassStrings(classExpr, strings)
          for (const raw of strings) {
            for (const token of raw.split(/\s+/)) {
              if (token && FORCED_SUB16_CLASS_RE.test(token)) {
                context.report({
                  node: classAttr,
                  message: `Avoid forced sub-16px class "${token}" on editable WebView controls; keep >= 16px on coarse-pointer WebViews.`,
                })
                return
              }
            }
          }
        }
      },
    }
  },
}

export const webviewPlatformApi = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid unguarded optional/fire-and-forget clipboard writes, blocking browser dialogs, window.print(), and direct browser Notification calls in native-reachable WebView code.",
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = unwrapChainAndParens(node.callee)
        if (!callee) return

        if (callee.type === "Identifier" && BLOCKING_DIALOG_GLOBALS.has(callee.name)) {
          if (!isLocalShadowed(context, node, callee.name)) {
            context.report({
              node,
              message: `Do not call blocking browser dialog ${callee.name}() in WebView code; use an in-app Dialog/AlertDialog.`,
            })
          }
          return
        }

        if (callee.type === "MemberExpression") {
          const clip = isClipboardWriteTextMember(callee)
          if (clip) {
            if (clip.optional || isVoidedWithoutRejectionHandler(node)) {
              context.report({
                node,
                message:
                  "Do not use optional-chained or fire-and-forget navigator.clipboard.writeText(); use copyTextToClipboard() / copyTextWithFeedback() from @/lib/clipboard.",
              })
            }
            return
          }

          const propName = callee.computed
            ? getStaticString(callee.property)
            : callee.property?.type === "Identifier"
              ? callee.property.name
              : null
          const obj = unwrapChainAndParens(callee.object)
          if (obj?.type === "Identifier" && GLOBAL_WINDOW_NAMES.has(obj.name)) {
            if (propName && BLOCKING_DIALOG_GLOBALS.has(propName)) {
              context.report({
                node,
                message: `Do not call ${obj.name}.${propName}() in WebView code; use an in-app Dialog/AlertDialog.`,
              })
              return
            }
            if (propName === "print") {
              context.report({
                node,
                message: `Do not call ${obj.name}.print() directly in WebView code.`,
              })
            }
          }
        }
      },
      NewExpression(node) {
        const callee = unwrapChainAndParens(node.callee)
        if (callee?.type === "Identifier" && callee.name === "Notification" && !isLocalShadowed(context, node, "Notification")) {
          context.report({
            node,
            message: "Do not construct browser Notification directly in native-reachable WebView code; route through the notification adapter.",
          })
          return
        }
        if (
          callee?.type === "MemberExpression"
          && callee.object?.type === "Identifier"
          && GLOBAL_WINDOW_NAMES.has(callee.object.name)
          && !callee.computed
          && callee.property?.type === "Identifier"
          && callee.property.name === "Notification"
        ) {
          context.report({
            node,
            message: "Do not construct browser Notification directly in native-reachable WebView code; route through the notification adapter.",
          })
        }
      },
    }
  },
}

export const webviewPluginRules = {
  "no-raw-clipboard-or-share": noRawClipboardOrShare,
  "webview-editable-size": webviewEditableSize,
  "webview-platform-api": webviewPlatformApi,
}

export function webviewRuleConfigs(alookPlugin, nonProductionFiles) {
  return [
    {
      files: [
        "src/app/(auth)/**/*.{ts,tsx}",
        "src/app/(public-community)/**/*.{ts,tsx}",
        "src/app/c/**/*.{ts,tsx}",
        "src/components/community/**/*.{ts,tsx}",
        "src/components/ui/{input,textarea,auto-resize-textarea}.tsx",
      ],
      ignores: nonProductionFiles,
      plugins: { alook: alookPlugin },
      rules: {
        "alook/webview-editable-size": "error",
      },
    },
    {
      files: [
        "src/app/(auth)/**/*.{ts,tsx}",
        "src/app/(public-community)/**/*.{ts,tsx}",
        "src/app/c/**/*.{ts,tsx}",
        "src/components/community/**/*.{ts,tsx}",
        "src/hooks/**/*.{ts,tsx}",
        "src/lib/community/**/*.{ts,tsx}",
      ],
      ignores: nonProductionFiles,
      plugins: { alook: alookPlugin },
      rules: {
        "alook/webview-platform-api": "error",
      },
    },
    {
      files: [
        "src/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}",
      ],
      ignores: [
        ...nonProductionFiles,
        "src/lib/clipboard.ts",
        "src/lib/transfer/**",
      ],
      plugins: { alook: alookPlugin },
      rules: {
        "alook/no-raw-clipboard-or-share": "error",
      },
    },
  ]
}

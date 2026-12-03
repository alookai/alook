import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import tseslint from "typescript-eslint";
import tailwindCanonicalClasses from "eslint-plugin-tailwind-canonical-classes";
import { plugin as shadcn } from "@shadcn/lint";

const repoRoot = resolve(import.meta.dirname, "../..");
const viewEffectRatchet = JSON.parse(
  readFileSync(resolve(repoRoot, "scripts/ci/fixtures/web-view-effect-ratchet.json"), "utf8"),
);
const guardedEffectNames = new Set(["useEffect", "useLayoutEffect"]);
const ICON_BUTTON_SIZES = new Set(["icon", "icon-xs", "icon-sm", "icon-lg"]);
const TOOLTIP_TRIGGER_TAGS = new Set(["TooltipTrigger", "TooltipPrimitive.Trigger"]);
const NON_ICON_COMPONENT_NAMES = new Set(["ServerIcon", "Avatar", "AgentAvatar", "OfficialServerBadge"]);
const ICON_IMPORT_SOURCE_RE = /^(?:lucide-react|@\/components\/icons\/lucide)$|(?:^|\/)icons\/|(?:-icon)$/;
const viewEffectGuardFiles = viewEffectRatchet.guardedRoots.map(
  (root) => `${root.replace(/^src\/web\//, "")}/**/*.{ts,tsx}`,
);

const OVERFLOW_SCROLL_TOKEN_RE = /(?:^|:)!?overflow-(?:(x|y)-)?(auto|scroll)$/;
const SCROLLBAR_NONE_TOKEN_RE = /(?:^|:)scrollbar-none$/;
const HAIRLINE_HEIGHT_RE = /^(?:h-px|h-\[1px\])$/;
const HAIRLINE_WIDTH_RE = /^(?:w-px|w-\[1px\])$/;
const NON_HAIRLINE_HEIGHT_RE = /^(?:(?:min-)?h|size)-(?!0(?:\.0+)?$|px$|\[0(?:px)?\]$|\[1px\]$|auto$).+/;
const NON_HAIRLINE_WIDTH_RE = /^(?:(?:min-)?w|size)-(?!0(?:\.0+)?$|px$|\[0(?:px)?\]$|\[1px\]$|auto$).+/;
const DIVIDER_BG_RE =
  /^bg-(?!transparent$|none$|clip-|origin-|repeat|no-repeat|fixed$|local$|scroll$|auto$|cover$|contain$|top$|bottom$|left$|right$|center$).+/;
const SINGLE_SIDE_BORDER_RE = /^border-([tblr])(?:-(?:[1-9]\d*|px|\[(?:\d|\.)[^\]]*\]))?$/;
const FULL_OR_AXIS_BORDER_RE =
  /^border(?:-(?:[1-9]\d*|px|x|y|x-(?:[1-9]\d*|px)|y-(?:[1-9]\d*|px)|\[(?:\d|\.)[^\]]*\]))?$/;
const BORDER_RADIUS_RE = /^rounded(?:-(?!none$).+)?$/;
const CLASS_HELPER_NAMES = new Set(["cn", "clsx", "twMerge", "cva"]);
const CLASS_VARIABLE_NAME_RE = /(?:class|classes|cls|style|styles|variant|variants)$/i;
const MAX_CLASS_BRANCHES = 32;

function getJsxTagName(nameNode) {
  if (!nameNode) return "";
  if (nameNode.type === "JSXIdentifier") return nameNode.name;
  if (nameNode.type === "JSXMemberExpression") {
    return `${getJsxTagName(nameNode.object)}.${nameNode.property.name}`;
  }
  return "";
}

function isAllowedOverflowScrollTarget(tagName, attrName) {
  if (tagName === "Textarea" || tagName === "textarea") return true;
  if (
    attrName === "className" &&
    (tagName === "ScrollAreaViewport" || (/^ScrollArea/.test(tagName) && tagName.endsWith(".Viewport")))
  ) {
    return true;
  }
  if (
    (/^ScrollArea/.test(tagName) || /^Sheet/.test(tagName)) &&
    (attrName === "viewportClassName" || attrName === "viewportProps")
  ) {
    return true;
  }
  return false;
}

function isClassAttributeName(attrName) {
  return attrName === "className" || /ClassName$/.test(attrName);
}

function getCalleeIdentifierName(node) {
  return node.type === "CallExpression" && node.callee.type === "Identifier" ? node.callee.name : null;
}

function hasAncestorClassContext(node) {
  let current = node.parent;
  while (current) {
    if (current.type === "JSXAttribute") return true;
    const calleeName = getCalleeIdentifierName(current);
    if (calleeName && CLASS_HELPER_NAMES.has(calleeName)) return true;
    current = current.parent;
  }
  return false;
}

function extractBranchFromText(text, node) {
  const tokens = text.split(/\s+/).filter(Boolean);
  const offending = [];
  for (const token of tokens) {
    const match = OVERFLOW_SCROLL_TOKEN_RE.exec(token);
    if (match) {
      offending.push({
        node,
        token,
        axis: match[1] ?? null,
        mode: match[2],
      });
    }
  }
  return [{ tokens, offending }];
}

function combineBranches(leftBranches, rightBranches, independentBranches) {
  if (rightBranches.length === 0) return leftBranches;
  if (leftBranches.length === 0) return rightBranches;
  if (leftBranches.length * rightBranches.length > MAX_CLASS_BRANCHES) {
    for (const branch of rightBranches) independentBranches.push(branch);
    return leftBranches;
  }
  const combined = [];
  for (const left of leftBranches) {
    for (const right of rightBranches) {
      combined.push({
        tokens: [...left.tokens, ...right.tokens],
        offending: [...left.offending, ...right.offending],
      });
    }
  }
  return combined;
}

function extractCvaBranches(callNode, independentBranches) {
  const [baseArg, configArg] = callNode.arguments;
  let branches = baseArg ? extractClassBranches(baseArg, independentBranches) : [{ tokens: [], offending: [] }];
  if (!configArg || configArg.type !== "ObjectExpression") return branches;

  for (const prop of configArg.properties) {
    if (prop.type !== "Property" || prop.computed) continue;
    const keyName =
      prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "Literal" && typeof prop.key.value === "string"
          ? prop.key.value
          : null;
    if (keyName === "variants" && prop.value.type === "ObjectExpression") {
      for (const variantGroup of prop.value.properties) {
        if (variantGroup.type !== "Property" || variantGroup.value.type !== "ObjectExpression") continue;
        const optionBranches = [];
        for (const option of variantGroup.value.properties) {
          if (option.type !== "Property") continue;
          optionBranches.push(...extractClassBranches(option.value, independentBranches));
        }
        if (optionBranches.length > 0) {
          branches = combineBranches(branches, optionBranches, independentBranches);
        }
      }
    } else if (keyName === "compoundVariants" && prop.value.type === "ArrayExpression") {
      for (const entry of prop.value.elements) {
        if (!entry || entry.type !== "ObjectExpression") continue;
        for (const entryProp of entry.properties) {
          if (entryProp.type !== "Property" || entryProp.computed) continue;
          const entryKey =
            entryProp.key.type === "Identifier"
              ? entryProp.key.name
              : entryProp.key.type === "Literal" && typeof entryProp.key.value === "string"
                ? entryProp.key.value
                : null;
          if (entryKey === "class" || entryKey === "className") {
            const entryBranches = combineBranches(
              branches,
              extractClassBranches(entryProp.value, independentBranches),
              independentBranches,
            );
            for (const branch of entryBranches) independentBranches.push(branch);
          }
        }
      }
    }
  }
  return branches;
}

function extractClassBranches(node, independentBranches) {
  if (!node) return [{ tokens: [], offending: [] }];

  switch (node.type) {
    case "Literal":
      return typeof node.value === "string"
        ? extractBranchFromText(node.value, node)
        : [{ tokens: [], offending: [] }];
    case "TemplateLiteral": {
      let branches = [{ tokens: [], offending: [] }];
      for (const quasi of node.quasis) {
        branches = combineBranches(branches, extractBranchFromText(quasi.value.raw, quasi), independentBranches);
      }
      for (const expr of node.expressions) {
        branches = combineBranches(branches, extractClassBranches(expr, independentBranches), independentBranches);
      }
      return branches;
    }
    case "ConditionalExpression":
      return [
        ...extractClassBranches(node.consequent, independentBranches),
        ...extractClassBranches(node.alternate, independentBranches),
      ];
    case "LogicalExpression":
      if (node.operator === "&&") {
        return [{ tokens: [], offending: [] }, ...extractClassBranches(node.right, independentBranches)];
      }
      return [
        ...extractClassBranches(node.left, independentBranches),
        ...extractClassBranches(node.right, independentBranches),
      ];
    case "BinaryExpression":
      if (node.operator === "+") {
        return combineBranches(
          extractClassBranches(node.left, independentBranches),
          extractClassBranches(node.right, independentBranches),
          independentBranches,
        );
      }
      return [{ tokens: [], offending: [] }];
    case "ArrayExpression": {
      let branches = [{ tokens: [], offending: [] }];
      for (const elem of node.elements) {
        if (!elem) continue;
        const target = elem.type === "SpreadElement" ? elem.argument : elem;
        branches = combineBranches(branches, extractClassBranches(target, independentBranches), independentBranches);
      }
      return branches;
    }
    case "ObjectExpression": {
      let branches = [{ tokens: [], offending: [] }];
      for (const prop of node.properties) {
        if (prop.type !== "Property" || prop.computed) continue;
        const keyText =
          prop.key.type === "Literal" && typeof prop.key.value === "string"
            ? prop.key.value
            : prop.key.type === "Identifier"
              ? prop.key.name
              : null;
        if (!keyText) continue;
        const keyBranches = extractBranchFromText(keyText, prop.key);
        branches = combineBranches(branches, [{ tokens: [], offending: [] }, ...keyBranches], independentBranches);
      }
      return branches;
    }
    case "CallExpression": {
      const calleeName = getCalleeIdentifierName(node);
      if (calleeName === "cva") {
        return extractCvaBranches(node, independentBranches);
      }
      if (calleeName && CLASS_HELPER_NAMES.has(calleeName)) {
        let branches = [{ tokens: [], offending: [] }];
        for (const arg of node.arguments) {
          const target = arg.type === "SpreadElement" ? arg.argument : arg;
          branches = combineBranches(branches, extractClassBranches(target, independentBranches), independentBranches);
        }
        return branches;
      }
      return [{ tokens: [], offending: [] }];
    }
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return extractClassBranches(node.expression, independentBranches);
    default:
      return [{ tokens: [], offending: [] }];
  }
}

function unwrapTsExpression(node) {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = current.expression;
  }
  return current;
}

function getJsxAttribute(openingElement, name) {
  for (const attr of openingElement.attributes) {
    if (attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" && attr.name.name === name) {
      return attr;
    }
  }
  return null;
}

function hasJsxSpreadAttribute(openingElement) {
  return openingElement.attributes.some((attr) => attr.type === "JSXSpreadAttribute");
}

function hasEffectiveTitleAttribute(openingElement) {
  const attr = getJsxAttribute(openingElement, "title");
  if (!attr || !attr.value) return false;
  if (attr.value.type === "Literal") {
    return typeof attr.value.value === "string" && attr.value.value.length > 0;
  }
  if (attr.value.type === "JSXExpressionContainer") {
    const expr = unwrapTsExpression(attr.value.expression);
    if (!expr) return false;
    if (expr.type === "Identifier" && expr.name === "undefined") return false;
    if (expr.type === "Literal" && (expr.value === null || expr.value === undefined || expr.value === "")) return false;
    return true;
  }
  return true;
}

function hasIconButtonSizeAttribute(openingElement) {
  const attr = getJsxAttribute(openingElement, "size");
  if (!attr || !attr.value) return false;
  if (attr.value.type === "Literal" && typeof attr.value.value === "string") {
    return ICON_BUTTON_SIZES.has(attr.value.value);
  }
  if (attr.value.type === "JSXExpressionContainer") {
    const checkExpr = (node) => {
      const expr = unwrapTsExpression(node);
      if (!expr) return false;
      if (expr.type === "Literal" && typeof expr.value === "string") {
        return ICON_BUTTON_SIZES.has(expr.value);
      }
      if (expr.type === "ConditionalExpression") {
        return checkExpr(expr.consequent) || checkExpr(expr.alternate);
      }
      if (expr.type === "LogicalExpression") {
        return checkExpr(expr.left) || checkExpr(expr.right);
      }
      return false;
    };
    return checkExpr(attr.value.expression);
  }
  return false;
}

function hasClassTokenInAllBranches(openingElement, tokenName) {
  const classAttr = getJsxAttribute(openingElement, "className");
  if (!classAttr || !classAttr.value) return false;
  const expr =
    classAttr.value.type === "Literal"
      ? classAttr.value
      : classAttr.value.type === "JSXExpressionContainer"
        ? classAttr.value.expression
        : null;
  if (!expr) return false;
  const independent = [];
  const branches = [...extractClassBranches(expr, independent), ...independent];
  return branches.length > 0 && branches.every((branch) => branch.tokens.includes(tokenName));
}

function hasSmHiddenSelfOrAncestor(jsxElement) {
  let current = jsxElement;
  while (current) {
    if (
      current.type === "JSXElement" &&
      hasClassTokenInAllBranches(current.openingElement, "sm:hidden")
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function isSrOnlyElement(jsxElement) {
  return hasClassTokenInAllBranches(jsxElement.openingElement, "sr-only");
}

function isIconComponentName(tagName, iconImportNames) {
  if (!tagName) return false;
  if (tagName === "svg") return true;
  if (NON_ICON_COMPONENT_NAMES.has(tagName)) return false;
  if (iconImportNames.has(tagName)) return true;
  if (/^(?:[A-Z].*)?Icon$/.test(tagName)) return true;
  return false;
}

function analyzeJsxExpressionForIconOnly(exprNode, iconImportNames, state) {
  const expr = unwrapTsExpression(exprNode);
  if (!expr || expr.type === "JSXEmptyExpression") return;
  if (expr.type === "Literal") {
    if (expr.value === null || expr.value === false || expr.value === true || expr.value === "") return;
    state.hasVisibleText = true;
    return;
  }
  if (expr.type === "Identifier" && expr.name === "undefined") return;
  if (expr.type === "TemplateLiteral") {
    state.hasVisibleText = true;
    return;
  }
  if (expr.type === "JSXElement") {
    analyzeJsxChildElement(expr, iconImportNames, state);
    return;
  }
  if (expr.type === "JSXFragment") {
    for (const child of expr.children) {
      analyzeJsxChild(child, iconImportNames, state);
    }
    return;
  }
  if (expr.type === "ConditionalExpression") {
    analyzeJsxExpressionForIconOnly(expr.consequent, iconImportNames, state);
    analyzeJsxExpressionForIconOnly(expr.alternate, iconImportNames, state);
    return;
  }
  if (expr.type === "LogicalExpression") {
    if (expr.operator === "&&") {
      analyzeJsxExpressionForIconOnly(expr.right, iconImportNames, state);
    } else {
      analyzeJsxExpressionForIconOnly(expr.left, iconImportNames, state);
      analyzeJsxExpressionForIconOnly(expr.right, iconImportNames, state);
    }
    return;
  }
  state.hasOpaqueExpression = true;
}

function analyzeJsxChildElement(jsxElement, iconImportNames, state) {
  if (isSrOnlyElement(jsxElement)) return;
  const tagName = getJsxTagName(jsxElement.openingElement.name);
  if (isIconComponentName(tagName, iconImportNames)) {
    state.hasIcon = true;
    return;
  }
  state.hasNonIconElement = true;
}

function analyzeJsxChild(child, iconImportNames, state) {
  if (!child) return;
  if (child.type === "JSXText") {
    if (child.value.trim().length > 0) state.hasVisibleText = true;
    return;
  }
  if (child.type === "JSXElement") {
    analyzeJsxChildElement(child, iconImportNames, state);
    return;
  }
  if (child.type === "JSXFragment") {
    for (const nested of child.children) {
      analyzeJsxChild(nested, iconImportNames, state);
    }
    return;
  }
  if (child.type === "JSXExpressionContainer") {
    analyzeJsxExpressionForIconOnly(child.expression, iconImportNames, state);
  }
}

function getParentRenderOwnerJsxElement(jsxElement) {
  let current = jsxElement.parent;
  while (current) {
    if (
      current.type === "JSXExpressionContainer" ||
      current.type === "ConditionalExpression" ||
      current.type === "LogicalExpression" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression"
    ) {
      current = current.parent;
      continue;
    }
    if (
      current.type === "JSXAttribute" &&
      current.name.type === "JSXIdentifier" &&
      current.name.name === "render" &&
      current.parent &&
      current.parent.type === "JSXOpeningElement" &&
      current.parent.parent &&
      current.parent.parent.type === "JSXElement"
    ) {
      return current.parent.parent;
    }
    return null;
  }
  return null;
}

function collectIdentifiersFromExpression(node, targetSet) {
  const expr = unwrapTsExpression(node);
  if (!expr) return;
  if (expr.type === "Identifier") {
    targetSet.add(expr.name);
    return;
  }
  if (expr.type === "ConditionalExpression") {
    collectIdentifiersFromExpression(expr.consequent, targetSet);
    collectIdentifiersFromExpression(expr.alternate, targetSet);
    return;
  }
  if (expr.type === "LogicalExpression") {
    if (expr.operator === "&&") {
      collectIdentifiersFromExpression(expr.right, targetSet);
    } else {
      collectIdentifiersFromExpression(expr.left, targetSet);
      collectIdentifiersFromExpression(expr.right, targetSet);
    }
    return;
  }
  if (expr.type === "JSXElement") {
    const renderAttr = getJsxAttribute(expr.openingElement, "render");
    if (renderAttr && renderAttr.value && renderAttr.value.type === "JSXExpressionContainer") {
      collectIdentifiersFromExpression(renderAttr.value.expression, targetSet);
    }
    for (const child of expr.children) {
      if (child.type === "JSXExpressionContainer") {
        collectIdentifiersFromExpression(child.expression, targetSet);
      }
    }
  }
}

function isCoveredByTooltipTrigger(jsxElement, tooltipWrappedIdentifiers) {
  let current = jsxElement.parent;
  while (current) {
    if (current.type === "JSXElement") {
      const tagName = getJsxTagName(current.openingElement.name);
      if (TOOLTIP_TRIGGER_TAGS.has(tagName)) return true;
    } else if (current.type === "JSXOpeningElement") {
      const tagName = getJsxTagName(current.name);
      if (TOOLTIP_TRIGGER_TAGS.has(tagName)) return true;
    } else if (
      current.type === "VariableDeclarator" &&
      current.id.type === "Identifier" &&
      tooltipWrappedIdentifiers.has(current.id.name)
    ) {
      return true;
    } else if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionExpression" ||
      current.type === "FunctionDeclaration"
    ) {
      const parent = current.parent;
      const isRenderPropCallback =
        parent &&
        parent.type === "JSXExpressionContainer" &&
        parent.parent &&
        parent.parent.type === "JSXAttribute" &&
        parent.parent.name.type === "JSXIdentifier" &&
        parent.parent.name.name === "render";
      if (!isRenderPropCallback) return false;
    }
    current = current.parent;
  }
  return false;
}

function getBaseClassToken(token) {
  let depth = 0;
  let lastColon = -1;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    if (ch === "[") depth += 1;
    else if (ch === "]" && depth > 0) depth -= 1;
    else if (ch === ":" && depth === 0) lastColon = i;
  }
  const base = lastColon >= 0 ? token.slice(lastColon + 1) : token;
  return base.startsWith("!") ? base.slice(1) : base;
}

function hasMeaningfulJsxChildren(jsxElement) {
  if (
    getJsxAttribute(jsxElement.openingElement, "children") ||
    getJsxAttribute(jsxElement.openingElement, "dangerouslySetInnerHTML")
  ) {
    return true;
  }
  for (const child of jsxElement.children) {
    if (child.type === "JSXText") {
      if (child.value.trim().length > 0) return true;
      continue;
    }
    if (child.type === "JSXExpressionContainer" && child.expression.type === "JSXEmptyExpression") {
      continue;
    }
    return true;
  }
  return false;
}

function hasInlineStyleDimension(openingElement, propName) {
  const styleAttr = getJsxAttribute(openingElement, "style");
  if (!styleAttr || !styleAttr.value || styleAttr.value.type !== "JSXExpressionContainer") {
    return false;
  }
  const expr = unwrapTsExpression(styleAttr.value.expression);
  if (!expr || expr.type !== "ObjectExpression") return false;
  for (const prop of expr.properties) {
    if (prop.type !== "Property" || prop.computed) continue;
    const key =
      prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "Literal" && typeof prop.key.value === "string"
          ? prop.key.value
          : null;
    if (key === propName) return true;
  }
  return false;
}

function isCustomDividerBranch(tokens, { hasInlineHeight, hasInlineWidth }) {
  let hasHairlineH = false;
  let hasHairlineW = false;
  let hasNonHairlineH = hasInlineHeight;
  let hasNonHairlineW = hasInlineWidth;
  let hasBg = false;
  let hasFullOrAxisBorder = false;
  let hasRadius = false;
  const borderSides = new Set();

  for (const rawToken of tokens) {
    const token = getBaseClassToken(rawToken);
    if (!token) continue;
    if (HAIRLINE_HEIGHT_RE.test(token)) hasHairlineH = true;
    else if (NON_HAIRLINE_HEIGHT_RE.test(token)) hasNonHairlineH = true;
    if (HAIRLINE_WIDTH_RE.test(token)) hasHairlineW = true;
    else if (NON_HAIRLINE_WIDTH_RE.test(token)) hasNonHairlineW = true;
    if (DIVIDER_BG_RE.test(token)) hasBg = true;
    if (BORDER_RADIUS_RE.test(token)) hasRadius = true;
    if (FULL_OR_AXIS_BORDER_RE.test(token)) hasFullOrAxisBorder = true;
    const sideMatch = SINGLE_SIDE_BORDER_RE.exec(token);
    if (sideMatch) borderSides.add(sideMatch[1]);
  }

  if (hasBg && hasHairlineH !== hasHairlineW) {
    return "hairline";
  }

  if (borderSides.size === 1 && !hasFullOrAxisBorder && !hasRadius) {
    const [side] = borderSides;
    if ((side === "t" || side === "b") && !hasNonHairlineH) {
      return "border";
    }
    if ((side === "l" || side === "r") && !hasNonHairlineW) {
      return "border";
    }
  }

  return null;
}

const alookPlugin = {
  rules: {
    "no-view-raw-effect": {
      meta: {
        type: "problem",
        schema: [],
      },
      create(context) {
        const filename = context.filename;
        const resolvedFilename = isAbsolute(filename)
          ? filename
          : resolve(import.meta.dirname, filename);
        const repoRelativePath = relative(repoRoot, resolvedFilename).split(sep).join("/");
        const maxAllowed = viewEffectRatchet.maxEffectsByFile[repoRelativePath] ?? 0;
        let count = 0;

        return {
          CallExpression(node) {
            const callee = node.callee;
            const effectName =
              callee.type === "Identifier"
                ? callee.name
                : callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier"
                  ? callee.property.name
                  : null;
            if (!effectName || !guardedEffectNames.has(effectName)) return;
            count += 1;
            if (count > maxAllowed) {
              context.report({
                node,
                message:
                  maxAllowed === 0
                    ? `New view-layer raw ${effectName} is forbidden in ${repoRelativePath}. Move external-system synchronization into src/web/src/hooks/** or src/web/src/lib/**.`
                    : `Raw useEffect/useLayoutEffect count in ${repoRelativePath} exceeds ratchet cap (${count} > ${maxAllowed}). Move new external-system synchronization into src/web/src/hooks/** or src/web/src/lib/**.`,
              });
            }
          },
        };
      },
    },
    "no-raw-overflow-scroll": {
      meta: {
        type: "problem",
        schema: [],
      },
      create(context) {
        const reported = new Set();

        function checkExpression(expr) {
          const independentBranches = [];
          const branches = [...extractClassBranches(expr, independentBranches), ...independentBranches];
          for (const branch of branches) {
            if (branch.offending.length === 0) continue;
            const hasScrollbarNone = branch.tokens.some((token) => SCROLLBAR_NONE_TOKEN_RE.test(token));
            const allHorizontalAuto = branch.offending.every(
              (item) => item.axis === "x" && item.mode === "auto",
            );
            if (hasScrollbarNone && allHorizontalAuto) continue;

            for (const item of branch.offending) {
              const rangeKey = item.node.range
                ? `${item.node.range[0]}:${item.node.range[1]}:${item.token}`
                : `${item.token}`;
              if (reported.has(rangeKey)) continue;
              reported.add(rangeKey);
              context.report({
                node: item.node,
                message: `Raw "${item.token}" is forbidden on plain elements. Use <ScrollArea> / <ScrollAreaViewport> from "@/components/ui/scroll-area" (or horizontal "overflow-x-auto scrollbar-none" for deliberately hidden rails).`,
              });
            }
          }
        }

        return {
          JSXAttribute(node) {
            if (node.name.type !== "JSXIdentifier" || !node.value) return;
            const attrName = node.name.name;
            const openingElement = node.parent;
            const tagName =
              openingElement && openingElement.type === "JSXOpeningElement"
                ? getJsxTagName(openingElement.name)
                : "";
            if (isAllowedOverflowScrollTarget(tagName, attrName)) return;
            if (!isClassAttributeName(attrName)) return;

            if (node.value.type === "Literal") {
              checkExpression(node.value);
            } else if (node.value.type === "JSXExpressionContainer") {
              checkExpression(node.value.expression);
            }
          },
          CallExpression(node) {
            const calleeName = getCalleeIdentifierName(node);
            if (!calleeName || !CLASS_HELPER_NAMES.has(calleeName)) return;
            if (hasAncestorClassContext(node)) return;
            checkExpression(node);
          },
          VariableDeclarator(node) {
            if (node.id.type !== "Identifier" || !node.init) return;
            if (!CLASS_VARIABLE_NAME_RE.test(node.id.name)) return;
            if (hasAncestorClassContext(node)) return;
            const initCallee = getCalleeIdentifierName(node.init);
            if (initCallee && CLASS_HELPER_NAMES.has(initCallee)) return;
            checkExpression(node.init);
          },
        };
      },
    },
    "require-icon-button-tooltip": {
      meta: {
        type: "problem",
        schema: [],
      },
      create(context) {
        const iconImportNames = new Set();
        const tooltipWrappedIdentifiers = new Set();
        const candidateButtons = [];

        return {
          ImportDeclaration(node) {
            const source = node.source && typeof node.source.value === "string" ? node.source.value : "";
            if (!ICON_IMPORT_SOURCE_RE.test(source) || /(?:^|\/)server-icon$/.test(source)) return;
            for (const spec of node.specifiers) {
              if (spec.local && spec.local.type === "Identifier" && !NON_ICON_COMPONENT_NAMES.has(spec.local.name)) {
                iconImportNames.add(spec.local.name);
              }
            }
          },
          JSXElement(node) {
            const tagName = getJsxTagName(node.openingElement.name);
            if (TOOLTIP_TRIGGER_TAGS.has(tagName)) {
              const renderAttr = getJsxAttribute(node.openingElement, "render");
              if (renderAttr && renderAttr.value && renderAttr.value.type === "JSXExpressionContainer") {
                collectIdentifiersFromExpression(renderAttr.value.expression, tooltipWrappedIdentifiers);
              }
              for (const child of node.children) {
                if (child.type === "JSXExpressionContainer") {
                  collectIdentifiersFromExpression(child.expression, tooltipWrappedIdentifiers);
                }
              }
            }
            if (tagName === "IconButton" || tagName === "Button" || tagName === "button") {
              candidateButtons.push({ node, tagName });
            }
          },
          "Program:exit"() {
            for (const { node, tagName } of candidateButtons) {
              const opening = node.openingElement;

              if (tagName === "IconButton") {
                if (hasEffectiveTitleAttribute(opening)) {
                  context.report({
                    node: getJsxAttribute(opening, "title") ?? opening,
                    message:
                      'Do not pass native `title=` on `<IconButton>`. Use the `tooltip` prop so users never see duplicate tooltips.',
                  });
                }
                continue;
              }

              const isButtonWithIconSize = tagName === "Button" && hasIconButtonSizeAttribute(opening);
              const parentRenderOwner = node.children.length === 0 ? getParentRenderOwnerJsxElement(node) : null;
              const effectiveChildren = node.children.length > 0 ? node.children : (parentRenderOwner?.children ?? []);

              const childState = {
                hasIcon: false,
                hasVisibleText: false,
                hasNonIconElement: false,
                hasOpaqueExpression: false,
              };
              for (const child of effectiveChildren) {
                analyzeJsxChild(child, iconImportNames, childState);
              }

              const isIconOnly = isButtonWithIconSize
                ? !childState.hasVisibleText &&
                  !childState.hasNonIconElement &&
                  !(effectiveChildren.length === 0 && hasJsxSpreadAttribute(opening) && !parentRenderOwner)
                : childState.hasIcon &&
                  !childState.hasVisibleText &&
                  !childState.hasNonIconElement &&
                  !childState.hasOpaqueExpression;

              if (!isIconOnly) continue;

              if (hasEffectiveTitleAttribute(opening)) {
                context.report({
                  node: getJsxAttribute(opening, "title") ?? opening,
                  message:
                    'Do not use native `title=` on icon-only buttons. Use `<IconButton tooltip="...">` (or `<Tooltip>` + `<TooltipTrigger>` for composite Base UI triggers) without `title=`.',
                });
                continue;
              }

              if (hasSmHiddenSelfOrAncestor(node)) continue;
              if (isCoveredByTooltipTrigger(node, tooltipWrappedIdentifiers)) continue;

              context.report({
                node: opening,
                message:
                  'Icon-only button must provide an accessible tooltip. Use `<IconButton tooltip="...">` for standalone buttons or wrap composite Base UI triggers with `<Tooltip>` + `<TooltipTrigger>`.',
              });
            }
          },
        };
      },
    },
    "no-custom-divider": {
      meta: {
        type: "problem",
        schema: [],
      },
      create(context) {
        return {
          JSXElement(node) {
            const opening = node.openingElement;
            const tagName = getJsxTagName(opening.name);

            if (tagName === "hr") {
              context.report({
                node: opening,
                message:
                  'Do not use raw `<hr>` as a divider. Use `<Separator />` from "@/components/ui/separator".',
              });
              return;
            }

            if (tagName !== "div" && tagName !== "span") return;
            if (hasMeaningfulJsxChildren(node)) return;

            const classAttr = getJsxAttribute(opening, "className");
            if (!classAttr || !classAttr.value) return;

            const expr =
              classAttr.value.type === "Literal"
                ? classAttr.value
                : classAttr.value.type === "JSXExpressionContainer"
                  ? classAttr.value.expression
                  : null;
            if (!expr) return;

            const hasInlineHeight = hasInlineStyleDimension(opening, "height");
            const hasInlineWidth = hasInlineStyleDimension(opening, "width");
            const independentBranches = [];
            const branches = [...extractClassBranches(expr, independentBranches), ...independentBranches];

            for (const branch of branches) {
              const kind = isCustomDividerBranch(branch.tokens, {
                hasInlineHeight,
                hasInlineWidth,
              });
              if (kind) {
                context.report({
                  node: opening,
                  message:
                    'Do not build custom hairline or border dividers with empty `<div>`/`<span>` elements. Use `<Separator />` (or `<Separator orientation="vertical" />`) from "@/components/ui/separator".',
                });
                return;
              }
            }
          },
        };
      },
    },
  },
};

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  ...tailwindCanonicalClasses.configs["flat/recommended"],
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: "./tsconfig.eslint.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: { "@typescript-eslint/no-deprecated": "error" },
  },
  {
    files: ["blog/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    languageOptions: { parserOptions: { project: "./blog/tsconfig.eslint.json" } },
  },
  {
    files: ["auth/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    languageOptions: { parserOptions: { project: "./auth/tsconfig.eslint.json" } },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "blog/.next/**",
    "app-store-capture/.next/**",
    "app-store-capture/next-env.d.ts",
    "blog/.open-next/**",
    "**/.wrangler/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "cloudflare-env.d.ts",
    "blog/cloudflare-env.d.ts",
  ]),
  {
    rules: {
      "react-hooks/set-state-in-effect": "error",
      "react-hooks/no-deriving-state-in-effects": "error",
      "react-hooks/preserve-manual-memoization": "off",
      "react-hooks/refs": "error",
      "react-hooks/exhaustive-deps": "error",
      "react/jsx-child-element-spacing": "warn",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_" }],
      "@typescript-eslint/no-explicit-any": "warn",
      "tailwind-canonical-classes/tailwind-canonical-classes": [
        "warn",
        { cssPath: "./src/app/globals.css" },
      ],
      "@next/next/no-img-element": "off",
      "@next/next/no-before-interactive-script-outside-document": "off",
    },
  },
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    ignores: [
      "**/*.test.*",
      "**/*.spec.*",
      "src/test/**",
      "**/test-runtime/**",
    ],
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name=/^(useEffect|useLayoutEffect)$/][arguments.length=1]",
          message: "Do not call useEffect/useLayoutEffect without a dependency array in production code.",
        },
        {
          selector: "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(useEffect|useLayoutEffect)$/][arguments.length=1]",
          message: "Do not call React.useEffect/React.useLayoutEffect without a dependency array in production code.",
        },
      ],
    },
  },
  {
    files: [
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.integration.test.ts",
      "lib/db/test-utils.ts",
    ],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-unsafe-function-type": "off",
    },
  },
  {
    files: ["src/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    ignores: [
      "**/*.test.*",
      "**/*.spec.*",
      "src/test/**",
      "**/test-runtime/**",
    ],
    plugins: { shadcn },
    rules: {
      "shadcn/no-raw-colors": "error",
      "shadcn/no-arbitrary-values": ["error", { allow: ["layout"] }],
    },
  },
  {
    files: ["src/components/ui/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    rules: {
      "shadcn/no-arbitrary-values": "off",
    },
  },
  {
    // Rule boundary: static SVG artwork/brand logos and homepage demo-window/terminal
    // mockups intentionally own fixed palettes outside app theme tokens.
    files: [
      "src/components/home-pet/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}",
      "src/components/brand/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}",
      "src/components/provider-logo.tsx",
      "src/components/community/bots/webhook-provider-icon.tsx",
      "src/components/community/shell/animated-alook-logo.tsx",
      "src/components/community/onboarding-tiles/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}",
      "src/components/home/landing-sky.tsx",
      "src/components/home/demo-pad/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}",
      "src/components/home/demo-window.tsx",
      "src/components/home/architecture-overview.tsx",
    ],
    rules: {
      "shadcn/no-raw-colors": "off",
    },
  },
  {
    files: viewEffectGuardFiles,
    ignores: [
      "**/*.test.{ts,tsx}",
      "**/*.spec.{ts,tsx}",
      "**/__tests__/**",
      "**/test/**",
      "**/tests/**",
      "**/test-harness.ts",
    ],
    plugins: { alook: alookPlugin },
    rules: {
      "alook/no-view-raw-effect": "error",
    },
  },
  {
    files: [
      "src/components/**/*.{ts,tsx}",
      "src/app/**/*.{ts,tsx}",
    ],
    ignores: [
      "**/*.test.{ts,tsx}",
      "**/*.spec.{ts,tsx}",
      "**/*.stories.{ts,tsx}",
      "**/__tests__/**",
      "**/test/**",
      "**/tests/**",
      "**/test-runtime/**",
      "**/test-harness.ts",
      "src/components/ui/scroll-area.tsx",
    ],
    plugins: { alook: alookPlugin },
    rules: {
      "alook/no-raw-overflow-scroll": "error",
    },
  },
  {
    files: ["src/**/*.{tsx,jsx}"],
    ignores: [
      "**/*.test.*",
      "**/*.spec.*",
      "**/*.stories.*",
      "src/test/**",
      "**/test-runtime/**",
      "src/components/ui/icon-button.tsx",
    ],
    plugins: { alook: alookPlugin },
    rules: {
      "alook/require-icon-button-tooltip": "error",
    },
  },
  {
    files: ["src/**/*.{tsx,jsx}"],
    ignores: [
      "**/*.test.*",
      "**/*.spec.*",
      "**/*.stories.*",
      "src/test/**",
      "**/test-runtime/**",
      "src/components/ui/**",
    ],
    plugins: { alook: alookPlugin },
    rules: {
      "alook/no-custom-divider": "error",
    },
  },
]);

export default eslintConfig;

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
const viewEffectGuardFiles = viewEffectRatchet.guardedRoots.map(
  (root) => `${root.replace(/^src\/web\//, "")}/**/*.{ts,tsx}`,
);

const OVERFLOW_SCROLL_TOKEN_RE = /(?:^|:)!?overflow-(?:(x|y)-)?(auto|scroll)$/;
const SCROLLBAR_NONE_TOKEN_RE = /(?:^|:)scrollbar-none$/;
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
]);

export default eslintConfig;

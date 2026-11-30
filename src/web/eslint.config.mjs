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

const alookViewEffectPlugin = {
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
    plugins: { alook: alookViewEffectPlugin },
    rules: {
      "alook/no-view-raw-effect": "error",
    },
  },
]);

export default eslintConfig;

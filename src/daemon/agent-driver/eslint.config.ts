import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

// Standard TS & type-aware rules are enforced by oxlint (--type-aware) via .oxlintrc.json.
// ESLint remains solely for the adapter process-spawn authority AST guard (no-restricted-syntax).
export default defineConfig([
  globalIgnores(["dist/**", "coverage/**"]),
  {
    files: ["src/adapters/**/*.ts"],
    ignores: ["src/adapters/**/*.test.ts"],
    languageOptions: {
      parser: tseslint.parser,
    },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: ["child_process", "node:child_process"].map((name) => ({
            name,
            message:
              "Do not import child_process in production adapters. Use the agent-driver process helpers so every agent CLI retains the shared process-tree teardown contract.",
          })),
        },
      ],
      "no-restricted-syntax": [
        "error",
        ...["child_process", "node:child_process"].flatMap((name) => [
          {
            selector: `ImportExpression[source.value='${name}']`,
            message:
              "Do not dynamically import child_process in production adapters. Use the agent-driver process helpers.",
          },
          {
            selector: `CallExpression[callee.name='require'][arguments.0.value='${name}']`,
            message:
              "Do not require child_process in production adapters. Use the agent-driver process helpers.",
          },
        ]),
      ],
    },
  },
]);

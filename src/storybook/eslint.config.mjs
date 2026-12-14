import webConfig from "../web/eslint.config.mjs"

const config = [
  ...webConfig,
  { ignores: ["storybook-static/**", ".audit-report/**", "public/mockServiceWorker.js"] },
  { settings: { next: { rootDir: "../web/" } } },
  { rules: { "tailwind-canonical-classes/tailwind-canonical-classes": ["warn", { cssPath: "../web/src/app/globals.css" }] } },
]

export default config

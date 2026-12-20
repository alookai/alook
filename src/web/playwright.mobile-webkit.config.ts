import { defineConfig, devices } from "@playwright/test"
import ordinary from "./playwright.config"

export default defineConfig({
  ...ordinary,
  testDir: "./src/test/e2e-ui/_mobile-webkit",
  testMatch: "**/*.webkit.ts",
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  projects: [
    {
      name: "mobile-webkit",
      use: { ...devices["iPhone 14"] },
    },
  ],
})

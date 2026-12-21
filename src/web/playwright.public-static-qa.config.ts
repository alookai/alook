import { defineConfig, devices } from "@playwright/test"
import ordinary from "./playwright.config"

process.env.ALOOK_PUBLIC_STATIC_QA = "1"

const updateGateShard = process.env.ALOOK_UPDATE_GATE_SHARD

export default defineConfig({
  ...ordinary,
  testDir: "./src/test/e2e-ui/_qa/public-static",
  testMatch: "**/*.qa.ts",
  timeout: 120_000,
  maxFailures: 1,
  projects: [
    ...ordinary.projects!.flatMap(project => [{
      ...project, name: `${project.name}-phase-capability`, grep: /@phase-capability/,
    }, {
      ...project, grepInvert: /@phase-capability/, dependencies: [`${project.name}-phase-capability`],
    }]),
    {
      name: "webkit-mobile",
      use: { ...devices["iPhone 14"] },
      grep: /@update-webkit/,
      ...(updateGateShard === "webkit" ? {} : { dependencies: ["chromium-phase-capability"] }),
    },
  ],
})

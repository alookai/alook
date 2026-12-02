import { afterAll } from "vitest"
import { closeDb } from "@ameyateams/test-utils"
import { DEV_WEB_URL } from "@ameyateams/shared"

if (!process.env.APP_URL) {
  process.env.APP_URL = DEV_WEB_URL
}

afterAll(() => {
  closeDb()
})

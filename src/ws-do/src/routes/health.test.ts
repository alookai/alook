import { describe, expect, it } from "vitest"
import { getRouterSharedMocks, useRouterSuite } from "../__mocks__/router-suite-helper"

const { loggerMocks, mockHashCredential, mockDoNameFromHash, mockGetActiveDoNamesForMachine } = getRouterSharedMocks()

describe("ws-do router", () => {
  const suite = useRouterSuite()

  describe("GET /health", () => {
    it("returns the exact health response", async () => {
      const res = await suite.handler.fetch(new Request("http://localhost/health"), suite.env as any)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ status: "ok" })
    })
  })
})

import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  headers: vi.fn(),
}))

vi.mock("next/headers", () => ({
  cookies: mocks.cookies,
  headers: mocks.headers,
}))
vi.mock("./sign-in-client", () => ({
  default: () => null,
}))

import SignInPage from "./page"

describe("sign-in static page shell", () => {
  it("renders a static Suspense boundary without reading request cookies or headers", () => {
    const page = SignInPage()
    expect(page).toBeTruthy()
    expect(mocks.cookies).not.toHaveBeenCalled()
    expect(mocks.headers).not.toHaveBeenCalled()
  })
})

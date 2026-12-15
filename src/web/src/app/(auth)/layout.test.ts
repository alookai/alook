import { describe, expect, it } from "vitest"
import AuthLayout, { metadata } from "./layout"

describe("(auth) layout", () => {
  it("gives sign-in its own noindex metadata", () => {
    expect(metadata.robots).toEqual({ index: false, follow: true })
    expect(metadata.alternates).toEqual({ canonical: "/sign-in" })
  })

  it("renders children statically without reading request headers or session", () => {
    const result = AuthLayout({ children: "sign in form" })
    expect(result.props.children).toBe("sign in form")
  })
})

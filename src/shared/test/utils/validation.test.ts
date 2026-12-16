import { describe, it, expect } from "vitest"
import { isValidEmail } from "../../src/lib/validation"

describe("isValidEmail", () => {
  it("accepts valid email shapes", () => {
    expect(isValidEmail("u@example.com")).toBe(true)
    expect(isValidEmail("user+tag@sub.example.co.uk")).toBe(true)
    expect(isValidEmail("a@b.c.")).toBe(true)
    expect(isValidEmail("a@.b.c")).toBe(true)
  })

  it("rejects invalid email shapes and oversized inputs linearly", () => {
    expect(isValidEmail("")).toBe(false)
    expect(isValidEmail("notanemail")).toBe(false)
    expect(isValidEmail("@example.com")).toBe(false)
    expect(isValidEmail("u@")).toBe(false)
    expect(isValidEmail("u@localhost")).toBe(false)
    expect(isValidEmail("u@example.")).toBe(false)
    expect(isValidEmail("u@.example")).toBe(false)
    expect(isValidEmail("a@b@c.com")).toBe(false)
    expect(isValidEmail("u@exa mple.com")).toBe(false)
    expect(isValidEmail("u@example.com ")).toBe(false)
    expect(isValidEmail(`${"a".repeat(250)}@b.co`)).toBe(false)
    expect(isValidEmail(`!@!.${"!.".repeat(5000)} `)).toBe(false)
  })
})

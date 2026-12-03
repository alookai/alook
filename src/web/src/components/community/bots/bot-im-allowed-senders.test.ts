import { describe, expect, it } from "vitest"
import { allowedSendersInputInvalid, countAllowedSenders, overlongAllowedSender } from "./bot-im-allowed-senders"

describe("allowed sender input limits", () => {
  it("counts unique non-empty IDs split by lines or commas", () => {
    expect(countAllowedSenders("alice\n\nbob, alice ,carol\n")).toBe(3)
    expect(countAllowedSenders("   ")).toBe(0)
  })

  it("is valid at 200 IDs and invalid at 201", () => {
    const ids = (n: number) => Array.from({ length: n }, (_, index) => `user_${index}`).join("\n")
    expect(allowedSendersInputInvalid(ids(200))).toBe(false)
    expect(allowedSendersInputInvalid(ids(201))).toBe(true)
  })

  it("rejects any single ID over 128 characters and reports it", () => {
    const long = "x".repeat(129)
    expect(overlongAllowedSender(`alice\n${long}`)).toBe(long)
    expect(allowedSendersInputInvalid(`alice\n${long}`)).toBe(true)
    expect(allowedSendersInputInvalid(`alice\n${"x".repeat(128)}`)).toBe(false)
  })
})

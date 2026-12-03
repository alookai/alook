import { describe, expect, it } from "vitest"
import { formatLastSeen, machinePresence } from "./machine-presence"

const now = Date.parse("2026-12-03T12:00:00Z")
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString()

describe("machinePresence", () => {
  it("is online under 45s since the last server renew, stale from 45s and offline from 90s", () => {
    expect(machinePresence("online", ago(10), now)).toBe("online")
    expect(machinePresence("online", ago(44), now)).toBe("online")
    expect(machinePresence("online", ago(45), now)).toBe("stale")
    expect(machinePresence("online", ago(60), now)).toBe("stale")
    expect(machinePresence("online", ago(89), now)).toBe("stale")
    expect(machinePresence("online", ago(90), now)).toBe("offline")
  })

  it("trusts an offline status and reports unknown when status is missing", () => {
    expect(machinePresence("offline", ago(1), now)).toBe("offline")
    expect(machinePresence(undefined, ago(1), now)).toBe("unknown")
    expect(machinePresence("online", null, now)).toBe("online")
  })
})

describe("formatLastSeen", () => {
  it.each([
    [5, "Just now"],
    [14, "Just now"],
    [15, "15s ago"],
    [59, "59s ago"],
    [60, "1m ago"],
    [59 * 60, "59m ago"],
    [60 * 60, "1h ago"],
    [23 * 3600, "23h ago"],
    [24 * 3600, "1d ago"],
    [10 * 24 * 3600, "10d ago"],
  ])("formats %ss as %s", (seconds, label) => {
    expect(formatLastSeen(ago(seconds), now)).toBe(label)
  })

  it("treats clock skew into the future as just now and ignores invalid dates", () => {
    expect(formatLastSeen(new Date(now + 5000).toISOString(), now)).toBe("Just now")
    expect(formatLastSeen("not a date", now)).toBe("")
  })
})

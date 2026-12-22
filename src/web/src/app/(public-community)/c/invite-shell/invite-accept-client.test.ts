import inviteAcceptSource from "./invite-accept-client.tsx?raw"
import inviteFrameSource from "./invite-shell-frame.tsx?raw"
import { describe, expect, it } from "vitest"

describe("InviteAcceptClient loading geometry", () => {
  it("reserves the ready landing title, metadata, CTA, members, and footer stack", () => {
    expect(inviteAcceptSource).toContain("<InviteLoadingSkeleton />")
    expect(inviteFrameSource).toContain('className="mt-1 h-10 w-56 rounded"')
    expect(inviteFrameSource).toContain('className="mt-4 flex h-5 items-center gap-1.5"')
    expect(inviteFrameSource).toContain('className="mt-6 h-11 w-full rounded-xl"')
    expect(inviteFrameSource).toContain('className="mt-4 flex h-5 items-center gap-2"')
    expect(inviteFrameSource).toContain('className="mt-3 h-3 w-32 rounded"')
  })
})

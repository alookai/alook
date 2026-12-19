import { describe, expect, it } from "vitest"
import type { MachineUpdateEntry } from "@/lib/community/ws/machine-update-status-events"
import {
  deriveUserBarUpdateState,
  initialUserBarExtensionState,
  userBarExtensionReducer,
  type UserBarExtensionAction,
  type UserBarExtensionState,
} from "./user-bar-extension-state"

function reduce(
  actions: UserBarExtensionAction[],
  initial: UserBarExtensionState = initialUserBarExtensionState,
) {
  return actions.reduce(userBarExtensionReducer, initial)
}

describe("userBarExtensionReducer", () => {
  it("opens on first eligible sync when not collapsed and stays closed when collapsed", () => {
    expect(reduce([{
      type: "update.sync",
      collapsed: false,
      eligibleMachineIds: ["m1", "m2"],
    }])).toEqual({
      active: "update",
      updateTargetMachineIds: ["m1", "m2"],
    })
    expect(reduce([{
      type: "update.sync",
      collapsed: true,
      eligibleMachineIds: ["m1"],
    }])).toEqual({
      active: "none",
      updateTargetMachineIds: ["m1"],
    })
  })

  it.each(["inbox", "profile"] as const)(
    "lets %s take the slot without dropping eligible targets, and closes cleanly",
    (extension) => {
      const state = reduce([
        { type: "update.sync", collapsed: false, eligibleMachineIds: ["m1"] },
        { type: "extension.open", extension },
      ])
      expect(state).toEqual({ active: extension, updateTargetMachineIds: ["m1"] })
      expect(userBarExtensionReducer(state, { type: "extension.close", extension })).toEqual({
        active: "none",
        updateTargetMachineIds: ["m1"],
      })
    },
  )

  it("does not let a late availability sync steal the active Inbox slot", () => {
    const inbox = reduce([{ type: "extension.open", extension: "inbox" }])
    expect(userBarExtensionReducer(inbox, {
      type: "update.sync",
      collapsed: false,
      eligibleMachineIds: ["m1"],
    })).toEqual({
      active: "inbox",
      updateTargetMachineIds: ["m1"],
    })
  })

  it("preserves active slot across target list updates, clears on empty, and ignores no-op actions", () => {
    const collapsed = reduce([
      { type: "update.sync", collapsed: true, eligibleMachineIds: ["m1"] },
      { type: "update.sync", collapsed: false, eligibleMachineIds: ["m1", "m2"] },
    ])
    expect(collapsed).toEqual({ active: "none", updateTargetMachineIds: ["m1", "m2"] })
    expect(userBarExtensionReducer(collapsed, {
      type: "update.sync",
      collapsed: false,
      eligibleMachineIds: ["m1", "m2"],
    })).toBe(collapsed)

    const opened = userBarExtensionReducer(collapsed, { type: "update.open" })
    expect(opened).toEqual({ active: "update", updateTargetMachineIds: ["m1", "m2"] })
    expect(userBarExtensionReducer(opened, { type: "update.clear" })).toEqual(initialUserBarExtensionState)
    expect(userBarExtensionReducer(initialUserBarExtensionState, { type: "update.open" })).toBe(initialUserBarExtensionState)
    expect(userBarExtensionReducer(initialUserBarExtensionState, { type: "update.collapse" })).toBe(initialUserBarExtensionState)
    expect(userBarExtensionReducer({ active: "inbox", updateTargetMachineIds: [] }, {
      type: "extension.close",
      extension: "profile",
    })).toEqual({ active: "inbox", updateTargetMachineIds: [] })
  })

  it("supports unified app-update open state and preserves active across update null <-> non-null transitions", () => {
    const appOnlyOpen = reduce([{ type: "update.open", allowAppUpdate: true }])
    expect(appOnlyOpen).toEqual({ active: "update", updateTargetMachineIds: [] })

    const bothOpen = userBarExtensionReducer(appOnlyOpen, {
      type: "update.sync",
      collapsed: true,
      eligibleMachineIds: ["m1"],
      preserveActive: true,
    })
    expect(bothOpen).toEqual({ active: "update", updateTargetMachineIds: ["m1"] })

    const backToAppOnly = userBarExtensionReducer(bothOpen, {
      type: "update.sync",
      collapsed: false,
      eligibleMachineIds: [],
      preserveActive: true,
    })
    expect(backToAppOnly).toEqual({ active: "update", updateTargetMachineIds: [] })

    expect(userBarExtensionReducer(bothOpen, { type: "update.clear", preserveActive: true })).toEqual({
      active: "update",
      updateTargetMachineIds: [],
    })
    expect(userBarExtensionReducer(backToAppOnly, { type: "update.collapse" })).toEqual(initialUserBarExtensionState)
    expect(userBarExtensionReducer(backToAppOnly, { type: "extension.open", extension: "inbox" })).toEqual({
      active: "inbox",
      updateTargetMachineIds: [],
    })
  })
})

describe("deriveUserBarUpdateState", () => {
  it("derives available, updating, and retry phases + failure reasons directly from unified store entries", () => {
    expect(deriveUserBarUpdateState([], new Map())).toBeNull()
    expect(deriveUserBarUpdateState(["m1"], new Map())).toEqual({
      phase: "available",
      targetMachineIds: ["m1"],
      acceptedMachineIds: [],
      failedMachineIds: [],
      pendingMachineIds: [],
    })

    const entries = new Map<string, MachineUpdateEntry>([
      ["m1", { phase: "accepted", requestId: "r1", baselineVersion: "0.1.34" }],
      ["m2", { phase: "pending", requestId: "r2", baselineVersion: "0.1.34" }],
    ])
    expect(deriveUserBarUpdateState(["m1", "m2"], entries)).toEqual({
      phase: "updating",
      targetMachineIds: ["m1", "m2"],
      acceptedMachineIds: ["m1"],
      failedMachineIds: [],
      pendingMachineIds: ["m2"],
    })

    entries.set("m2", { phase: "failed", requestId: "r2", baselineVersion: "0.1.34", reason: "Permission denied" })
    expect(deriveUserBarUpdateState(["m1", "m2"], entries)).toEqual({
      phase: "retry",
      targetMachineIds: ["m1", "m2"],
      acceptedMachineIds: ["m1"],
      failedMachineIds: ["m2"],
      pendingMachineIds: [],
      failureReasons: { m2: "Permission denied" },
    })
  })
})

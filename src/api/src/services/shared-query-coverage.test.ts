import { queries } from "@alook/shared/db"
import { describe, expect, it } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"

describe("shared query SQLite coverage", () => {
  it("executes remaining shared read-state and work-thread queries against migrated SQLite", async () => {
    const handle = createMigratedDb()
    try {
      expect(await queries.communityReadState.getReadState(handle.db, { userId: "u_1", channelId: "ch_1" })).toBeNull()
      expect(await queries.communityWorkThread.listWorkThreadAllNotifyBotIds(handle.db, "ch_1", "u_1")).toEqual([])
      expect(await queries.communityWorkThread.getWorkThreadForOwnerWithMachine(handle.db, "u_1", "ch_1")).toBeNull()
    } finally {
      handle.sqlite.close()
    }
  })
})

import type Sqlite from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db/index"
import { claimPendingEvents } from "../../src/db/queries/community/funnel-analytics"
import { transitionMachineSessionEpoch } from "../../src/db/queries/community/machine-session-epoch"
import { createMigratedDb } from "../helpers/migrated-db"

describe("machine ready funnel boundary", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }))
    sqlite.exec("DELETE FROM user_product_plan; DELETE FROM product_plan_entitlement; DELETE FROM product_plan;")
    sqlite.prepare("INSERT INTO user (id, name, email, isBot) VALUES ('owner', 'owner', 'owner@test.local', 0)").run()
    sqlite.prepare("INSERT INTO product_plan (id, display_name, is_default, is_active) VALUES ('free', 'Free', 1, 1)").run()
    sqlite.prepare("INSERT INTO product_plan_entitlement (plan_id, entitlement_key, value_json) VALUES ('free', 'machines.max', '3')").run()
    sqlite.prepare(`
      INSERT INTO community_machine
        (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
      VALUES ('machine', 'owner', '', '', '', '', '', '', '[]', 'offline', '2026-09-14T00:00:00.000Z', '2026-09-14T00:00:00.000Z')
    `).run()
    sqlite.prepare(`
      INSERT INTO community_machine_credential
        (id, user_id, machine_id, credential_hash, do_name, created_at)
      VALUES ('credential', 'owner', 'machine', 'hash', 'do-name', '2026-09-14T00:00:00.000Z')
    `).run()
  })

  afterEach(() => sqlite.close())

  it("records only the first authenticated ready transition for one credential epoch", async () => {
    const epoch = { userId: "owner", machineId: "machine", credentialHash: "hash" }
    const metadata = { hostname: "host", availableRuntimes: [] }

    await expect(transitionMachineSessionEpoch(db, {
      type: "ready",
      epoch,
      metadata,
    })).resolves.toMatchObject({ type: "transitioned", machine: { status: "online" } })
    await expect(transitionMachineSessionEpoch(db, {
      type: "ready",
      epoch,
      metadata,
    })).resolves.toMatchObject({ type: "transitioned" })
    await expect(transitionMachineSessionEpoch(db, {
      type: "renew",
      epoch,
    })).resolves.toMatchObject({ type: "transitioned" })

    await expect(claimPendingEvents(db, "owner")).resolves.toEqual([
      { event: "runtime_connected", surface: "community", connection_type: "local_daemon" },
    ])
  })

  it("does not record a stale credential epoch", async () => {
    await expect(transitionMachineSessionEpoch(db, {
      type: "ready",
      epoch: { userId: "owner", machineId: "machine", credentialHash: "stale" },
      metadata: { hostname: "host" },
    })).resolves.toEqual({ type: "stale_epoch" })
    await expect(claimPendingEvents(db, "owner")).resolves.toEqual([])
  })
})

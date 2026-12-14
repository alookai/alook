import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { queries } from "@alook/shared/db"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, AccountAttentionSnapshotSchema } from "@alook/shared"
import { createCommunitySqliteDb } from "@/test/community-sqlite-db"
import { hydrateAttentionResources, readCommunityResourceBundle } from "./attention-resources.server"
import { readCommunityServerDirectory } from "./server-directory.server"

const attentionHttp = vi.hoisted(() => ({ db: null as unknown }))
vi.mock("@/lib/db", () => ({ getPrimaryDb: () => attentionHttp.db, getDb: () => attentionHttp.db }))
vi.mock("@/lib/middleware/auth", async () => {
  const { protectCommunityJsonResponse } = await import("@/lib/middleware/response-cache")
  return { humanAuthPolicy: {
    resolve: async () => ({ context: { env: { DB: {} } as Env, userId: "viewer", email: "viewer@example.test" } }),
    respond: protectCommunityJsonResponse,
  } }
})
import { GET } from "@/app/api/community/users/me/attention/route"

const fixtures: ReturnType<typeof createCommunitySqliteDb>[] = []
const stamp = "2026-10-28T00:00:00.000Z"
function fixture(count: number) {
  const result = createCommunitySqliteDb()
  fixtures.push(result)
  result.sqlite.prepare('INSERT INTO user (id,email,name,discriminator,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,0,?,?)').run("viewer", "viewer@example.test", "Viewer", "0001", stamp, stamp)
  result.sqlite.prepare("INSERT INTO community_server (id,name,discriminator,description,owner_id,created_at) VALUES (?,?,?,?,?,?)").run("server", "Server", "0002", "", "viewer", stamp)
  result.sqlite.exec("INSERT INTO community_server_member (id,server_id,user_id,role) VALUES ('membership','server','viewer','owner')")
  const insert = result.sqlite.prepare("INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at) VALUES (?,?,?,'text','',0,0,0,?)")
  const ids = Array.from({ length: count }, (_, index) => `channel-${index}`)
  for (const id of ids) insert.run(id, "server", id, stamp)
  return { ...result, ids }
}
afterEach(() => { for (const item of fixtures) item.sqlite.close(); fixtures.length = 0 })

it("orders the real server directory categories and excludes rows from another server", async () => {
  const { db, sqlite, ids } = fixture(2)
  sqlite.prepare("INSERT INTO community_server (id,name,discriminator,description,owner_id,created_at) VALUES (?,?,?,?,?,?)")
    .run("other-server", "Other", "0003", "", "viewer", stamp)
  const insert = sqlite.prepare("INSERT INTO community_category (id,server_id,name,position) VALUES (?,?,?,?)")
  insert.run("later", "server", "Later", 20)
  insert.run("earlier", "server", "Earlier", 10)
  insert.run("foreign", "other-server", "Foreign", 0)
  const assign = sqlite.prepare("UPDATE community_channel SET category_id = ? WHERE id = ?")
  assign.run("earlier", ids[0]!)
  assign.run("later", ids[1]!)

  await expect(readCommunityServerDirectory(db, "viewer", "server")).resolves.toMatchObject({
    id: "server",
    categories: [
      { id: "earlier", channels: [{ id: ids[0] }] },
      { id: "later", channels: [{ id: ids[1] }] },
    ],
  })
  await expect(readCommunityServerDirectory(db, "viewer", "other-server")).resolves.toBeUndefined()
})

async function blockDm(store: ReturnType<typeof createCommunitySqliteDb>, by: "viewer" | "peer") {
  const blockerId = by === "viewer" ? "viewer" : "peer", targetId = by === "viewer" ? "peer" : "viewer"
  const result = await queries.communityFriendship.block(store.db, { blockerId, targetId })
  expect(result.row).toMatchObject({ requesterId: blockerId, addresseeId: targetId, status: "blocked", blockerId })
  expect(result.row.createdAt).toEqual(expect.any(String))
  expect(result.row.updatedAt).toEqual(expect.any(String))
}

async function dmFixture(block: "none" | "viewer" | "peer") {
  const store = createCommunitySqliteDb(); fixtures.push(store); attentionHttp.db = store.db
  for (const id of ["viewer", "peer", "other"]) store.sqlite.prepare('INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?)').run(id, `${id}@example.test`, id, "0042", stamp, stamp)
  for (const [id, peer] of [["blocked-dm", "peer"], ["allowed-dm", "other"]]) {
    store.sqlite.prepare("INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,last_message_at) VALUES (?,null,null,'dm','',0,0,1,?,?)").run(id, stamp, stamp)
    for (const user of ["viewer", peer]) store.sqlite.prepare("INSERT INTO community_channel_member (id,channel_id,user_id,relation,source,added_by,added_at) VALUES (?,?,?,'access','added','viewer',?)").run(`${id}:${user}`, id, user, stamp)
    store.sqlite.prepare("INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES (?,?,?,'default',?,1,?)").run(`${id}:message`, peer, `${id} body`, id, stamp)
  }
  if (block !== "none") await blockDm(store, block)
  return store
}

it.each(["none", "viewer", "peer"] as const)("keeps an already-existing %s block consistent between eligible and complete read SQL", async block => {
  const { db } = await dmFixture(block)
  const expected = new Set(block === "none" ? ["blocked-dm", "allowed-dm"] : ["allowed-dm"])
  const readable = await queries.communityChannel.listReadableMessageChannelsForUser(db, "viewer", ["blocked-dm", "allowed-dm"])
  expect(new Set(readable.map(row => row.id))).toEqual(expected)
  const eligible = await queries.communityInbox.listEligibleUnreadDms(db, "viewer")
  expect(new Set(eligible.map(row => row.channelId))).toEqual(expected)
})

it.each(["none", "viewer", "peer"] as const)("returns the complete current attention HTTP resource for an already-existing %s block", async block => {
  await dmFixture(block)
  const response = await GET(new NextRequest("http://localhost/api/community/users/me/attention", { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } }), {} as never)
  expect(response.status).toBe(200)
  expect(response.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
  const snapshot = AccountAttentionSnapshotSchema.parse(await response.json())
  const expected = new Set(block === "none" ? ["blocked-dm", "allowed-dm"] : ["allowed-dm"])
  expect(new Set(snapshot.scopes.map(row => row.channelId))).toEqual(expected)
  expect(new Set(snapshot.resources.channels.map(row => row.id))).toEqual(expected)
})

it("projects a saved DM's peer from that readable channel without loading other peers", async () => {
  const store = await dmFixture("none")
  const { db } = store
  const bundle = await readCommunityResourceBundle(db, "viewer", {
    channelIds: ["allowed-dm"], includeDmPeers: true,
  })
  expect(bundle.dmPeers).toEqual([{ channelId: "allowed-dm", userId: "other" }])
  expect(bundle.profiles.map(profile => profile.id).sort()).toEqual(["other", "viewer"])
  await blockDm(store, "peer")
  await expect(readCommunityResourceBundle(db, "viewer", {
    channelIds: ["blocked-dm"], includeDmPeers: true,
  })).rejects.toThrow("Attention access changed")
})

it("still rejects hydration when a real block happens after the earlier projection", async () => {
  const store = await dmFixture("none")
  const projection = await queries.communityAttention.getAccountAttentionProjection(store.db, "viewer")
  expect(projection.included.dms.some(row => row.id === "blocked-dm")).toBe(true)
  await blockDm(store, "peer")
  await expect(hydrateAttentionResources(store.db, "viewer", projection)).rejects.toThrow("Attention access changed")
})

describe("full resource hydrator with actual scoped SQL", () => {
  it.each([250, 500])("hydrates all %i public channels within the existing D1 invocation limit", async count => {
    const { db, record, ids } = fixture(count)
    const result = await readCommunityResourceBundle(db, "viewer", { channelIds: ids })
    expect(result.channels.map(row => row.id)).toEqual(ids)
    expect(result.memberships).toHaveLength(count)
    expect(result.profiles).toEqual([expect.objectContaining({ id: "viewer", name: "Viewer", avatar: null, avatarVersion: 0 })])
    console.info(JSON.stringify({ case: "actual-full-resource-sql", channels: count, invocations: record.invocations, statements: record.statements.length, batches: record.batches, maxBindings: Math.max(...record.statements.map(row => row.bindings.length)) }))
    expect(record.invocations).toBeLessThanOrEqual(1000)
    expect(record.statements.every(row => row.bindings.length <= 100)).toBe(true)
  })
})

it("returns opted-in category data only for the readable resource window", async () => {
  const { db, record, sqlite, ids } = fixture(3)
  const insert = sqlite.prepare("INSERT INTO community_category (id,server_id,name,position) VALUES (?,'server',?,?)")
  insert.run("release", "Release", 0)
  for (let index = 0; index < 250; index++) insert.run(`unrelated-${index}`, `Unrelated ${index}`, index + 1)
  const assign = sqlite.prepare("UPDATE community_channel SET category_id = ? WHERE id = ?")
  assign.run("release", ids[0]!)
  assign.run("release", ids[1]!)
  assign.run("unrelated-0", ids[2]!)
  const channelIds = ids.slice(0, 2)
  const original = await readCommunityResourceBundle(db, "viewer", { channelIds })
  expect(original).not.toHaveProperty("categories")

  const statementCount = record.statements.length
  const bundle = await readCommunityResourceBundle(db, "viewer", { channelIds, includeCategories: true })
  expect(bundle.categories).toEqual([
    { id: "release", serverId: "server", name: "Release", position: 0, private: false, creatorId: null },
  ])
  const categoryReads = record.statements.slice(statementCount)
    .filter(statement => /from "community_category" where /i.test(statement.sql))
  expect(categoryReads).toHaveLength(1)
  const categoryRead = categoryReads[0]!
  const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + categoryRead.sql).all(...categoryRead.bindings)
  expect(plan.map(row => row.detail).join("\n")).toMatch(/SEARCH community_category USING INDEX .*\(id=\?\)/)
})

it("uses one scoped SQL statement for a deduplicated collection, without hiding fanout in batch", async () => {
  const { queries } = await import("@alook/shared/db")
  const { db, record, ids } = fixture(500)
  expect(await queries.communityChannel.listReadableMessageChannelsForUser(db, "viewer", [])).toEqual([])
  expect(record.statements).toHaveLength(0)
  const result = await queries.communityChannel.listReadableMessageChannelsForUser(db, "viewer", [...ids, ids[0]!])
  expect(new Set(result.map(row => row.id))).toEqual(new Set(ids))
  expect(record.invocations).toBe(1)
  expect(record.statements).toHaveLength(1)
  expect(record.batches).toEqual([])
})

it.each([
  { name: "server owner has no private bypass", allowed: false },
  { name: "private creator", creator: "viewer", allowed: true },
  { name: "private access", relation: "access", allowed: true },
  { name: "private notify is not access", relation: "notify", allowed: false },
  { name: "creator still needs server membership", creator: "viewer", outsider: true, allowed: false },
  { name: "foreign server", foreign: true, allowed: false },
  { name: "child creator has no inherited access", child: true, creator: "viewer", allowed: false },
  { name: "child inherits anchor creator", child: true, parentCreator: "viewer", allowed: true },
  { name: "child inherits anchor access", child: true, parentRelation: "access", allowed: true },
  { name: "child notify is not anchor access", child: true, parentRelation: "notify", allowed: false },
  { name: "missing anchor", child: true, missingParent: true, allowed: false },
])("preserves scoped collection permissions: $name", async scenario => {
  const { sqlite, db } = fixture(1)
  sqlite.exec("INSERT INTO community_category (id,server_id,name,private) VALUES ('private','server','Private',1)")
  sqlite.prepare("INSERT INTO community_channel (id,server_id,category_id,name,type,topic,position,archived,message_count,created_at,creator_id,parent_channel_id) VALUES ('private-channel',?,'private','Private',?,'',0,0,0,?,?,?)")
    .run(scenario.foreign ? "other-server" : "server", scenario.child ? "thread" : "text", stamp, scenario.creator ?? null, scenario.child ? "anchor" : null)
  if (scenario.child && !scenario.missingParent) sqlite.prepare("INSERT INTO community_channel (id,server_id,category_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('anchor','server','private','Anchor','text','',0,0,0,?,?)").run(stamp, scenario.parentCreator ?? null)
  if (scenario.relation) sqlite.prepare("INSERT INTO community_channel_member (id,channel_id,user_id,relation,source) VALUES ('private-roster','private-channel','viewer',?,'added')").run(scenario.relation)
  if (scenario.parentRelation) sqlite.prepare("INSERT INTO community_channel_member (id,channel_id,user_id,relation,source) VALUES ('anchor-roster','anchor','viewer',?,'added')").run(scenario.parentRelation)
  if (scenario.outsider) sqlite.exec("DELETE FROM community_server_member WHERE user_id='viewer'")
  const operation = readCommunityResourceBundle(db, "viewer", { channelIds: ["channel-0", "private-channel"] })
  if (scenario.allowed) {
    const result = await operation
    expect(result.channels.map(row => row.id)).toEqual(scenario.child ? ["channel-0", "private-channel", "anchor"] : ["channel-0", "private-channel"])
  } else await expect(operation).rejects.toThrow("Attention access changed")
})

it.each([
  { name: "valid pair", allowed: true },
  { name: "blocked by viewer", block: "viewer", allowed: false },
  { name: "blocked by peer", block: "peer", allowed: false },
  { name: "no peer access", noPeer: true, allowed: false },
  { name: "peer notify only", peerRelation: "notify", allowed: false },
  { name: "viewer notify only", viewerRelation: "notify", allowed: false },
])("retains DM message access: $name", async scenario => {
  const { sqlite, db } = fixture(1)
  sqlite.prepare("INSERT INTO community_channel (id,name,type,topic,position,archived,message_count,created_at) VALUES ('dm',NULL,'dm','',0,0,0,?)").run(stamp)
  const member = sqlite.prepare("INSERT INTO community_channel_member (id,channel_id,user_id,relation,source) VALUES (?,'dm',?,?,'added')")
  member.run("dm-viewer", "viewer", scenario.viewerRelation ?? "access")
  if (!scenario.noPeer) member.run("dm-peer", "peer", scenario.peerRelation ?? "access")
  if (scenario.block) sqlite.prepare("INSERT INTO community_friendship (id,requester_id,addressee_id,status) VALUES ('block',?,?,'blocked')").run(scenario.block, scenario.block === "viewer" ? "peer" : "viewer")
  const operation = readCommunityResourceBundle(db, "viewer", { channelIds: ["channel-0", "dm"] })
  if (scenario.allowed) expect((await operation).channels.map(row => row.id)).toEqual(["channel-0", "dm"])
  else await expect(operation).rejects.toThrow("Attention access changed")
})

it("rejects a missing item after valid items and preserves request order without duplicate resources", async () => {
  const { db } = fixture(2)
  await expect(readCommunityResourceBundle(db, "foreign-viewer", { channelIds: ["channel-0"] })).rejects.toThrow("Attention access changed")
  await expect(readCommunityResourceBundle(db, "viewer", { channelIds: ["channel-0", "missing"] })).rejects.toThrow("Attention access changed")
  expect((await readCommunityResourceBundle(db, "viewer", { channelIds: ["channel-1", "channel-0", "channel-1"] })).channels.map(row => row.id)).toEqual(["channel-1", "channel-0"])
})

it("hydrates unread actionable question cards as type=question resources in GET /attention", async () => {
  const { buildDecisionCardEmbed, DecisionCardInputSchema, extractDecisionCardFromEmbeds } = await import("@alook/shared")
  const store = await dmFixture("none")
  const embed = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary: "Pick rollout timing",
      questions: [{
        id: "q1",
        question: "Ship tonight?",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
      }],
    }),
    [{ userId: "viewer", handle: "viewer#0042" }],
  )
  store.sqlite.prepare(
    "INSERT INTO community_message (id,author_id,content,type,embeds,channel_id,seq,created_at) VALUES (?,?,?,'question',?,?,2,?)",
  ).run("allowed-dm:q1", "other", "Pick rollout timing", JSON.stringify([embed]), "allowed-dm", stamp)
  store.sqlite.prepare(
    "INSERT INTO community_question_todo (user_id,message_id,channel_id,created_at,dismissed_at) VALUES (?,?,?,?,NULL)",
  ).run("viewer", "allowed-dm:q1", "allowed-dm", stamp)

  const response = await GET(
    new NextRequest("http://localhost/api/community/users/me/attention", {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    }),
    {} as never,
  )
  expect(response.status).toBe(200)
  const snapshot = AccountAttentionSnapshotSchema.parse(await response.json())
  const questionItem = snapshot.items.find(item => item.kind === "question")
  expect(questionItem).toMatchObject({
    id: "question:allowed-dm:q1",
    kind: "question",
    messageId: "allowed-dm:q1",
    scopeId: "allowed-dm",
    actorUserId: "other",
  })
  const questionResource = snapshot.resources.messages.find(message => message.id === "allowed-dm:q1")
  expect(questionResource?.type).toBe("question")
  expect(extractDecisionCardFromEmbeds(questionResource?.embeds).card).toMatchObject({
    summary: "Pick rollout timing",
    respondedUserIds: [],
  })
})

async function groupDmAttentionFixture() {
  const store = createCommunitySqliteDb(); fixtures.push(store); attentionHttp.db = store.db
  for (const [id, name, disc] of [
    ["viewer", "Viewer", "0001"],
    ["alice", "Alice", "0002"],
    ["bob", "Bob", "0003"],
  ]) {
    store.sqlite.prepare(
      'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?)',
    ).run(id, `${id}@example.test`, name, disc, stamp, stamp)
  }
  store.sqlite.prepare(
    "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,creator_id,created_at,last_message_at) VALUES (?,null,?,'group_dm','',0,0,1,'alice',?,?)",
  ).run("grp12345", "Launch Crew", stamp, stamp)
  for (const uid of ["viewer", "alice", "bob"]) {
    store.sqlite.prepare(
      "INSERT INTO community_channel_member (id,channel_id,user_id,relation,source,added_by,added_at) VALUES (?,'grp12345',?,'access','added','alice',?)",
    ).run(`grp:${uid}`, uid, stamp)
  }
  store.sqlite.prepare(
    "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('grp:m1','alice','hello team','default','grp12345',1,?)",
  ).run(stamp)
  // Unrelated group the viewer does not belong to — must never leak.
  store.sqlite.prepare(
    "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,creator_id,created_at,last_message_at) VALUES ('grpother',null,'Secret','group_dm','',0,0,1,'alice',?,?)",
  ).run(stamp, stamp)
  for (const uid of ["alice", "bob"]) {
    store.sqlite.prepare(
      "INSERT INTO community_channel_member (id,channel_id,user_id,relation,source,added_by,added_at) VALUES (?,'grpother',?,'access','added','alice',?)",
    ).run(`grpother:${uid}`, uid, stamp)
  }
  store.sqlite.prepare(
    "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('grpother:m1','alice','secret','default','grpother',1,?)",
  ).run(stamp)
  return store
}

it("enforces notification levels (all/mentions/nothing) for group_dm in GET /attention and clears via markAllDmsRead", async () => {
  const store = await groupDmAttentionFixture()
  const fetchAttention = async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/community/users/me/attention", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      }),
      {} as never,
    )
    expect(response.status).toBe(200)
    return AccountAttentionSnapshotSchema.parse(await response.json())
  }

  // 1) Default level ("all"): plain group_dm message produces unread scope + groupDms closure.
  const stmtBefore = store.record.statements.length
  const allSnapshot = await fetchAttention()
  const groupSummaryReads = store.record.statements.slice(stmtBefore)
    .filter((statement) => /from "community_channel" where /i.test(statement.sql) && /"type" = \?/i.test(statement.sql))
  expect(groupSummaryReads.length).toBeGreaterThanOrEqual(1)
  for (const read of groupSummaryReads) {
    const plan = store.sqlite.prepare("EXPLAIN QUERY PLAN " + read.sql).all(...read.bindings) as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join("\n")).toMatch(/SEARCH community_channel USING INDEX .*\(id=\?\)/)
  }
  expect(allSnapshot.scopes).toEqual([expect.objectContaining({
    scopeId: "grp12345",
    channelId: "grp12345",
    serverId: null,
    ordinaryUnread: true,
    lastUnreadSeq: 1,
    unreadCount: 1,
    attentionCount: 0,
  })])
  expect(allSnapshot.included.groupDms).toEqual([expect.objectContaining({
    id: "grp12345",
    name: "Launch Crew",
    memberCount: 3,
    memberPreviewIds: expect.arrayContaining(["viewer", "alice", "bob"]),
    lastUnreadSeq: 1,
  })])
  expect(allSnapshot.resources.channels.map((ch) => ch.id)).toEqual(["grp12345"])

  // 2) Notification level "nothing": plain message produces passive-only scope (no active unread/mentions).
  await queries.communityNotificationSetting.setChannelLevel(store.db, {
    userId: "viewer",
    channelId: "grp12345",
    level: "nothing",
    actorKind: "human",
  })
  const mutedSnapshot = await fetchAttention()
  expect(mutedSnapshot.scopes).toEqual([expect.objectContaining({
    scopeId: "grp12345",
    ordinaryUnread: false,
    passiveUnread: true,
    lastUnreadSeq: 1,
    attentionCount: 0,
    lastAttentionSeq: null,
  })])
  expect(mutedSnapshot.included.groupDms?.map((group) => group.id)).toEqual(["grp12345"])

  // 3) Notification level "mentions": plain message produces passive-only scope; mention promotes it to active.
  await queries.communityNotificationSetting.setChannelLevel(store.db, {
    userId: "viewer",
    channelId: "grp12345",
    level: "mentions",
    actorKind: "human",
  })
  expect((await fetchAttention()).scopes).toEqual([expect.objectContaining({
    scopeId: "grp12345",
    ordinaryUnread: false,
    passiveUnread: true,
    lastUnreadSeq: 1,
    attentionCount: 0,
  })])

  store.sqlite.prepare(
    "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('grp:m2','bob','ping @Viewer#0001','default','grp12345',2,?)",
  ).run("2026-10-28T00:01:00.000Z")
  store.sqlite.prepare(
    "INSERT INTO community_mention (id,user_id,message_id,kind,read,created_at) VALUES ('ment:grp:m2','viewer','grp:m2','mention',0,?)",
  ).run("2026-10-28T00:01:00.000Z")
  const mentionSnapshot = await fetchAttention()
  expect(mentionSnapshot.scopes).toEqual([expect.objectContaining({
    scopeId: "grp12345",
    ordinaryUnread: true,
    lastUnreadSeq: 2,
    unreadCount: 1,
    lastAttentionSeq: 2,
    attentionCount: 1,
  })])
  expect(mentionSnapshot.items.map((item) => item.id)).toEqual(["mention:ment:grp:m2"])

  // 4) markAllDmsRead advances group_dm read state so ordinary unread clears.
  await queries.communityNotificationSetting.setChannelLevel(store.db, {
    userId: "viewer",
    channelId: "grp12345",
    level: "all",
    actorKind: "human",
  })
  await queries.communityMention.markAllMentionsReadWithRevision(store.db, "viewer")
  const readAll = await queries.communityReadState.markAllDmsRead(store.db, "viewer")
  expect(readAll.changed).toBe(true)
  expect((await fetchAttention()).scopes).toEqual([])

  // 5) Subsequent system events in group_dm never produce human unread scopes or NewDivider targets.
  store.sqlite.prepare(
    "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('grp:sys3','alice','Added Bryan to the group','system','grp12345',3,?)",
  ).run("2026-10-28T00:02:00.000Z")
  store.sqlite.prepare(
    "UPDATE community_message_seq SET next_seq = 3 WHERE channel_id = 'grp12345'",
  ).run()
  expect((await fetchAttention()).scopes).toEqual([])
  await expect(
    queries.communityMessage.getFirstPeerMessageAfterSeq(store.db, {
      channelId: "grp12345",
      viewerId: "viewer",
      afterSeq: 2,
      throughSeq: 3,
    }),
  ).resolves.toBeNull()
})

it("hydrates unread completed and waiting_input work_threads into attention with strict owner isolation and markAllDmsRead semantics", async () => {
  const store = createCommunitySqliteDb(); fixtures.push(store); attentionHttp.db = store.db
  const { db } = store
  for (const [id, name, disc] of [
    ["viewer", "Viewer", "0001"],
    ["other", "Other", "0002"],
  ]) {
    store.sqlite.prepare(
      'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?)',
    ).run(id, `${id}@example.test`, name, disc, stamp, stamp)
  }
  const fetchAttention = async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/community/users/me/attention", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      }),
      {} as never,
    )
    expect(response.status).toBe(200)
    return AccountAttentionSnapshotSchema.parse(await response.json())
  }
  store.sqlite.prepare(
    "INSERT INTO community_machine (id, user_id, display_name, status, available_runtimes) VALUES ('mach-wt-1', 'viewer', 'MacBook', 'online', '[]')",
  ).run()
  store.sqlite.prepare(
    "INSERT INTO community_machine (id, user_id, display_name, status, available_runtimes) VALUES ('mach-wt-other', 'other', 'OtherMac', 'online', '[]')",
  ).run()

  // Another user's unread work_thread must NEVER leak into viewer's attention
  const otherWt = await queries.communityWorkThread.createWorkThread(db, "other", {
    machineId: "mach-wt-other",
    runtime: "claude",
    title: "Other secret thread",
  })
  await queries.communityWorkThread.startWorkTurn(db, {
    channelId: otherWt.channelId,
    ownerUserId: "other",
    turnId: "t-other-1",
  })
  await queries.communityWorkThread.completeWorkTurn(db, {
    channelId: otherWt.channelId,
    machineId: "mach-wt-other",
    turnId: "t-other-1",
    status: "completed",
    finalText: "Secret output",
    blocks: [{ kind: "text", text: "Secret output" }],
  })

  const wtDone = await queries.communityWorkThread.createWorkThread(db, "viewer", {
    machineId: "mach-wt-1",
    runtime: "claude",
    title: "Build dashboard",
  })
  await queries.communityMessage.createMessage(db, {
    id: "wt-sql-u1",
    channelId: wtDone.channelId,
    authorId: "viewer",
    content: "Ship it",
  })
  await queries.communityWorkThread.startWorkTurn(db, {
    channelId: wtDone.channelId,
    ownerUserId: "viewer",
    turnId: "t-sql-1",
  })
  const completed = await queries.communityWorkThread.completeWorkTurn(db, {
    channelId: wtDone.channelId,
    machineId: "mach-wt-1",
    turnId: "t-sql-1",
    status: "completed",
    finalText: "Dashboard shipped",
    blocks: [{ kind: "text", text: "Dashboard shipped" }],
  })
  expect(completed && !completed.isDuplicate).toBe(true)

  const wtWait = await queries.communityWorkThread.createWorkThread(db, "viewer", {
    machineId: "mach-wt-1",
    runtime: "claude",
    title: "Needs approval",
  })
  await queries.communityWorkThread.startWorkTurn(db, {
    channelId: wtWait.channelId,
    ownerUserId: "viewer",
    turnId: "t-sql-2",
  })
  await queries.communityWorkThread.setWorkThreadWaitingInput(db, {
    channelId: wtWait.channelId,
    machineId: "mach-wt-1",
    turnId: "t-sql-2",
    waiting: true,
  })

  const snapshot = await fetchAttention()
  expect(snapshot.included.workThreads).toEqual(expect.arrayContaining([
    expect.objectContaining({
      channelId: wtDone.channelId,
      title: "Build dashboard",
      status: "idle",
      unreadCount: 1,
      lastUnreadSeq: completed!.message.seq,
      pendingInput: null,
    }),
    expect.objectContaining({
      channelId: wtWait.channelId,
      title: "Needs approval",
      status: "waiting_input",
      unreadCount: 0,
      lastUnreadSeq: 0,
      pendingInput: null,
    }),
  ]))
  expect(snapshot.resources.channels.map((ch) => ch.id)).toEqual(
    expect.arrayContaining([wtDone.channelId, wtWait.channelId]),
  )
  expect(snapshot.resources.channels.find((ch) => ch.id === wtDone.channelId)?.type).toBe("work_thread")
  expect(snapshot.scopes).toEqual(expect.arrayContaining([
    expect.objectContaining({
      scopeId: wtDone.channelId,
      kind: "work_thread",
      ordinaryUnread: true,
      lastUnreadSeq: completed!.message.seq,
    }),
    expect.objectContaining({
      scopeId: wtWait.channelId,
      kind: "work_thread",
      ordinaryUnread: false,
      needsInput: true,
      lastUnreadSeq: 0,
    }),
  ]))

  // Mark all read clears completed work_thread while preserving waiting_input
  const readAll = await queries.communityReadState.markAllDmsRead(db, "viewer")
  expect(readAll.changed).toBe(true)
  const afterMarkAll = await fetchAttention()
  expect(afterMarkAll.included.workThreads?.map((w) => w.channelId)).toEqual([wtWait.channelId])
  expect(afterMarkAll.scopes.map((s) => s.channelId)).toEqual([wtWait.channelId])
})

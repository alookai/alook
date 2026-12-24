import { describe, expect, it } from "vitest"
import {
  AccountAttentionSnapshotSchema,
  AttentionItemSchema,
} from "./attention"

const scope = {
  scopeId: "c1",
  channelId: "c1",
  serverId: "s1",
  parentChannelId: null,
  ordinaryUnread: true,
  lastUnreadSeq: 7,
  lastAttentionSeq: 7,
  attentionCount: 1,
}

const item = {
  id: "mention:a1",
  kind: "mention" as const,
  sourceId: "a1",
  scopeId: "c1",
  messageId: "m7",
  actorUserId: "u2",
  createdAt: "2026-09-27T00:00:00.000Z",
}

const included = {
  servers: [{ id: "s1", name: "One", discriminator: "0001" }],
  channels: [{
    id: "c1",
    serverId: "s1",
    name: "general",
    type: "text" as const,
    parentChannelId: null,
    parentMessageId: null,
    creatorId: "u1",
    archived: false,
    lastMessageAt: "2026-09-27T00:00:00.000Z",
  }],
  dms: [],
  profiles: [{
    userId: "u2",
    name: "Alice",
    discriminator: "0002",
    avatar: "",
    avatarVersion: 1,
  }],
  messages: [{
    id: "m7",
    channelId: "c1",
    type: "chat" as const,
    authorId: "u2",
    authorName: "Alice",
    seq: 7,
    createdAt: "2026-09-27T00:00:00.000Z",
    content: "hello",
  }],
}

const fullChannel = { id: "c1", type: "text" as const, serverId: "s1", categoryId: null, name: "general", topic: "", parentChannelId: null, parentMessageId: null, creatorId: "u1", position: 0, archived: false, createdAt: "2026-09-27T00:00:00.000Z", lastMessageAt: null, messageCount: 0 }
const fullMessage = { id: "m7", channelId: "c1", seq: 7, authorId: "u2", type: "chat" as const, createdAt: "2026-09-27T00:00:00.000Z", content: "hello", replyToId: null, clientNonce: null, attachments: [] }
const currentChannels = [
  { ...fullChannel, id: "c1", serverId: "s1", name: "general" },
  { ...fullChannel, id: "forum", serverId: "s1", name: "Ideas", type: "forum" as const },
  { ...fullChannel, id: "post", serverId: "s1", name: "Launch", type: "thread" as const, parentChannelId: "forum", parentMessageId: "opener" },
  { ...fullChannel, id: "dm", serverId: null, name: null, type: "dm" as const },
]
const currentResources = {
  viewerId: "u1", servers: [{ id: "s1", name: "One", discriminator: "0001", description: "", ownerId: "u1", position: 0, icon: null, official: false, isOwner: true }],
  serverMemberships: [{ serverId: "s1", userId: "u1", memberId: "member-u1", role: "owner" }],
  channels: currentChannels, memberships: currentChannels.map(channel => ({ channelId: channel.id, userId: "u1", relation: "access" as const, source: "explicit" as const })),
  profiles: [{ id: "u2", name: "Alice", discriminator: "0002", avatar: "", avatarVersion: 1 }, { id: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 1 }],
  messages: [{ ...fullMessage, id: "m7", channelId: "c1", authorId: "u2", seq: 7, content: "hello" }, { ...fullMessage, id: "opener", channelId: "forum", authorId: "u2", seq: 7, content: "Launch" }],
}

function childThreadSnapshot() {
  return {
    scopes: [{
      ...scope,
      scopeId: "post",
      channelId: "post",
      parentChannelId: "forum",
    }],
    items: [],
    limit: 100,
    truncated: false,
    included: {
      servers: included.servers,
      channels: [{
        ...included.channels[0],
        id: "forum",
        name: "Ideas",
        type: "forum" as const,
      }, {
        ...included.channels[0],
        id: "post",
        name: "Launch",
        type: "thread" as const,
        parentChannelId: "forum",
        parentMessageId: "opener",
        openerSeq: 7,
        openerUnread: false,
      }],
      dms: [],
      profiles: [],
      messages: [{
        id: "opener",
        channelId: "forum",
        type: "chat" as const,
        seq: 7,
        createdAt: "2026-09-27T00:00:00.000Z",
        content: "Launch",
      }],
    },
  }
}

function dmSnapshot() {
  return {
    scopes: [{
      ...scope,
      scopeId: "dm",
      channelId: "dm",
      serverId: null,
      parentChannelId: null,
      attentionCount: 0,
      lastAttentionSeq: null,
    }],
    items: [],
    limit: 100,
    truncated: false,
    included: {
      servers: [],
      channels: [],
      dms: [{
        id: "dm",
        userId: "peer",
        name: "Peer",
        discriminator: "0002",
        avatar: "P",
        avatarVersion: 1,
        lastMessageAt: "2026-09-27T00:00:00.000Z",
        lastUnreadSeq: 7,
      }],
      profiles: [{
        userId: "peer",
        name: "Peer",
        discriminator: "0002",
        avatar: "P",
        avatarVersion: 1,
      }],
      messages: [],
    },
  }
}

describe("account attention wire schemas", () => {
  it("rejects invalid attention-item reference shapes", () => {
    expect(AttentionItemSchema.safeParse({
      ...item,
      kind: "friend_request",
    }).success).toBe(false)
    expect(AttentionItemSchema.safeParse({
      ...item,
      scopeId: null,
      messageId: null,
    }).success).toBe(false)
    expect(AttentionItemSchema.safeParse({
      id: "friend_request:f1",
      kind: "friend_request",
      sourceId: "f1",
      scopeId: null,
      messageId: null,
      actorUserId: "u2",
      childChannelId: "post",
      createdAt: item.createdAt,
    }).success).toBe(false)
    expect(AttentionItemSchema.safeParse({ ...item, actorUserId: null }).success).toBe(false)
    expect(AttentionItemSchema.safeParse({
      ...item,
      childChannelId: "post",
    }).success).toBe(false)
  })

  it("accepts self-contained snapshots and the existing reply kind", () => {
    expect(AccountAttentionSnapshotSchema.parse({ resources: currentResources, ...({
      scopes: [scope],
      items: [item, { ...item, id: "mention:a2", sourceId: "a2", kind: "reply" }],
      limit: 100,
      truncated: false,
      included,
    }) }).items).toHaveLength(2)
  })

  it("rejects display identity and message content inside fact rows", () => {
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [{ ...scope, channelName: "general" }],
      items: [{ ...item, actorName: "Alice", content: "hello" }],
      limit: 100,
      truncated: false,
      included,
    }) }).success).toBe(false)
  })

  it("rejects duplicate ids and dangling scope references", () => {
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [scope, scope],
      items: [item, item],
      limit: 100,
      truncated: false,
      included,
    }) }).success).toBe(false)
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [],
      items: [item],
      limit: 100,
      truncated: false,
      included,
    }) }).success).toBe(false)
  })

  it("rejects a scope whose canonical owner graph is incomplete", () => {
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [scope],
      items: [item],
      limit: 100,
      truncated: false,
      included: { ...included, servers: [] },
    }) }).success).toBe(false)
  })

  it("validates every child-thread parent and opener edge", () => {
    const valid = childThreadSnapshot()
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...(valid) }).success).toBe(true)

    const broken = [
      (candidate: ReturnType<typeof childThreadSnapshot>) => {
        candidate.included.channels[1]!.parentChannelId = null
      },
      (candidate: ReturnType<typeof childThreadSnapshot>) => {
        candidate.included.channels.splice(0, 1)
      },
      (candidate: ReturnType<typeof childThreadSnapshot>) => {
        candidate.included.channels[0]!.serverId = "other-server"
      },
      (candidate: ReturnType<typeof childThreadSnapshot>) => {
        candidate.included.channels[1]!.parentMessageId = null
      },
      (candidate: ReturnType<typeof childThreadSnapshot>) => {
        candidate.included.messages[0]!.channelId = "post"
      },
      (candidate: ReturnType<typeof childThreadSnapshot>) => {
        Object.assign(candidate.included.channels[1]!, { openerSeq: 6 })
      },
      (candidate: ReturnType<typeof childThreadSnapshot>) => {
        Reflect.deleteProperty(candidate.included.channels[1]!, "openerUnread")
      },
    ]
    for (const mutate of broken) {
      const candidate = structuredClone(valid)
      mutate(candidate)
      expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...(candidate) }).success).toBe(false)
    }

    const topLevelMismatch = childThreadSnapshot()
    Object.assign(topLevelMismatch.scopes[0]!, { parentChannelId: null })
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...(topLevelMismatch) }).success).toBe(false)
  })

  it("requires a DM scope to carry both its DM and profile owners", () => {
    const valid = dmSnapshot()
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...(valid) }).success).toBe(true)

    const missingDm = dmSnapshot()
    missingDm.included.dms = []
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...(missingDm) }).success).toBe(false)

    const missingProfile = dmSnapshot()
    missingProfile.included.profiles = []
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...(missingProfile) }).success).toBe(false)
  })

  it("rejects friend and message items without their canonical owners", () => {
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [],
      items: [{
        id: "friend_request:f1",
        kind: "friend_request",
        sourceId: "f1",
        scopeId: null,
        messageId: null,
        actorUserId: "missing",
        createdAt: item.createdAt,
      }],
      limit: 100,
      truncated: false,
      included: { ...included, profiles: [] },
    }) }).success).toBe(false)

    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [scope],
      items: [{ ...item, scopeId: null }],
      limit: 100,
      truncated: false,
      included,
    }) }).success).toBe(false)

    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [scope],
      items: [item],
      limit: 100,
      truncated: false,
      included: {
        ...included,
        messages: [{ ...included.messages[0], channelId: "other" }],
      },
    }) }).success).toBe(false)
  })

  it("requires exact forum-post parent, child, opener, and read-target refs", () => {
    const forumScope = { ...scope, scopeId: "forum", channelId: "forum" }
    const forumIncluded = {
      ...included,
      channels: [{
        ...included.channels[0],
        id: "forum",
        name: "ideas",
        type: "forum" as const,
      }, {
        ...included.channels[0],
        id: "post",
        name: "Launch",
        type: "thread" as const,
        parentChannelId: "forum",
        parentMessageId: "opener",
      }],
      messages: [{
        id: "opener",
        channelId: "forum",
        type: "chat" as const,
        seq: 7,
        createdAt: "2026-09-27T00:00:00.000Z",
        content: "Launch",
      }],
    }
    const forumPost = {
      id: "forum_post:post",
      kind: "forum_post" as const,
      sourceId: "post",
      scopeId: "forum",
      messageId: "opener",
      actorUserId: null,
      childChannelId: "post",
      openerSeq: 7,
      readTarget: { channelId: "forum", seq: 7 },
      createdAt: "2026-09-27T00:00:00.000Z",
    }

    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [forumScope],
      items: [forumPost],
      limit: 100,
      truncated: false,
      included: forumIncluded,
    }) }).success).toBe(true)
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [forumScope],
      items: [{ ...forumPost, readTarget: { channelId: "forum", seq: 6 } }],
      limit: 100,
      truncated: false,
      included: forumIncluded,
    }) }).success).toBe(false)
    expect(AccountAttentionSnapshotSchema.safeParse({ resources: currentResources, ...({
      scopes: [forumScope],
      items: [{ ...forumPost, readTarget: { channelId: "wrong", seq: 7 } }],
      limit: 100,
      truncated: false,
      included: forumIncluded,
    }) }).success).toBe(false)
  })

  it("accepts a question attention item with a question message and rejects forum refs on it", () => {
    const questionItem = {
      id: "question:m7",
      kind: "question" as const,
      sourceId: "m7",
      scopeId: "c1",
      messageId: "m7",
      actorUserId: "u2",
      createdAt: "2026-09-27T00:00:00.000Z",
    }
    const questionIncluded = {
      ...included,
      messages: [{ ...included.messages[0]!, type: "question" as const }],
    }
    const questionResources = {
      ...currentResources,
      messages: [
        { ...currentResources.messages[0]!, type: "question" as const },
        currentResources.messages[1]!,
      ],
    }

    expect(AccountAttentionSnapshotSchema.safeParse({
      resources: questionResources,
      scopes: [scope],
      items: [questionItem],
      limit: 100,
      truncated: false,
      included: questionIncluded,
    }).success).toBe(true)
    // A pending question in an already-read channel does not need an unread scope.
    expect(AccountAttentionSnapshotSchema.safeParse({
      resources: questionResources,
      scopes: [],
      items: [questionItem],
      limit: 100,
      truncated: false,
      included: questionIncluded,
    }).success).toBe(true)
    const missingActor = AccountAttentionSnapshotSchema.safeParse({
      resources: questionResources,
      scopes: [],
      items: [{ ...questionItem, actorUserId: "unavailable" }],
      limit: 100,
      truncated: false,
      included: questionIncluded,
    })
    expect(missingActor.error?.issues).toContainEqual(expect.objectContaining({
      message: "question attention references incomplete owners: question:m7",
    }))
    expect(AttentionItemSchema.safeParse({ ...questionItem, childChannelId: "post" }).success).toBe(false)
    expect(AttentionItemSchema.safeParse({ ...questionItem, actorUserId: null }).success).toBe(false)
  })

  it("validates work_thread scopes, slim included.workThreads, and waiting_input invariants", () => {
    const wtDoneChannel = {
      ...fullChannel,
      id: "wt-done",
      type: "work_thread" as const,
      serverId: null,
      name: "Refactor attention",
    }
    const wtWaitingChannel = {
      ...fullChannel,
      id: "wt-wait",
      type: "work_thread" as const,
      serverId: null,
      name: "Needs approval",
    }
    const wtResources = {
      ...currentResources,
      channels: [...currentChannels, wtDoneChannel, wtWaitingChannel],
      memberships: [
        ...currentResources.memberships,
        { channelId: "wt-done", userId: "u1", relation: "access" as const, source: "explicit" as const },
        { channelId: "wt-wait", userId: "u1", relation: "access" as const, source: "explicit" as const },
      ],
    }
    const valid = {
      resources: wtResources,
      scopes: [
        {
          scopeId: "wt-done",
          channelId: "wt-done",
          serverId: null,
          parentChannelId: null,
          kind: "work_thread" as const,
          ordinaryUnread: true,
          lastUnreadSeq: 5,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
        {
          scopeId: "wt-wait",
          channelId: "wt-wait",
          serverId: null,
          parentChannelId: null,
          kind: "work_thread" as const,
          ordinaryUnread: false,
          needsInput: true,
          lastUnreadSeq: 0,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
      ],
      items: [],
      limit: 100,
      truncated: false,
      included: {
        servers: [],
        channels: [],
        dms: [],
        workThreads: [
          {
            channelId: "wt-done",
            projectId: "proj-1",
            machineId: "mach-1",
            title: "Refactor attention",
            status: "idle" as const,
            lastMessageAt: "2026-09-27T00:00:00.000Z",
            lastUnreadSeq: 5,
            unreadCount: 2,
            pendingInput: null,
          },
          {
            channelId: "wt-wait",
            projectId: null,
            machineId: "mach-1",
            title: "Needs approval",
            status: "waiting_input" as const,
            lastMessageAt: "2026-09-27T00:01:00.000Z",
            lastUnreadSeq: 0,
            unreadCount: 0,
            pendingInput: {
              requestId: "req-1",
              turnId: "turn-1",
              kind: "approval" as const,
              title: "Allow Bash",
            },
          },
        ],
        profiles: [],
        messages: [],
      },
    }

    expect(AccountAttentionSnapshotSchema.parse(valid).included.workThreads).toHaveLength(2)

    // Strict object rejects oversized/unknown fields on included.workThreads entries
    const withExtraField = structuredClone(valid)
    Object.assign(withExtraField.included.workThreads[0]!, { transcript: "huge blob" })
    expect(AccountAttentionSnapshotSchema.safeParse(withExtraField).success).toBe(false)

    // Missing workThreads owner row for work_thread scope
    const missingIncluded = structuredClone(valid)
    missingIncluded.included.workThreads.splice(0, 1)
    expect(AccountAttentionSnapshotSchema.safeParse(missingIncluded).success).toBe(false)

    // Missing or wrong-type resources.channels entry
    const wrongChannelType = structuredClone(valid)
    const targetCh = wrongChannelType.resources.channels.find((c) => c.id === "wt-done")!
    ;(targetCh as { type: string }).type = "dm"
    expect(AccountAttentionSnapshotSchema.safeParse(wrongChannelType).success).toBe(false)

    // Duplicate workThreads entry
    const duplicateWorkThread = structuredClone(valid)
    duplicateWorkThread.included.workThreads.push(structuredClone(valid.included.workThreads[0]!))
    expect(AccountAttentionSnapshotSchema.safeParse(duplicateWorkThread).success).toBe(false)

    // work_thread scope with non-null serverId
    const withServerId = structuredClone(valid)
    ;(withServerId.scopes[0] as { serverId: string | null }).serverId = "s1"
    expect(AccountAttentionSnapshotSchema.safeParse(withServerId).success).toBe(false)

    // needsInput: true when work_thread is not waiting_input
    const invalidNeedsInputStatus = structuredClone(valid)
    ;(invalidNeedsInputStatus.scopes[0] as { needsInput?: boolean }).needsInput = true
    expect(AccountAttentionSnapshotSchema.safeParse(invalidNeedsInputStatus).success).toBe(false)

    // needsInput: true on non-work_thread scope
    expect(AccountAttentionSnapshotSchema.safeParse({
      resources: currentResources,
      scopes: [{ ...scope, needsInput: true }],
      items: [item],
      limit: 100,
      truncated: false,
      included,
    }).success).toBe(false)

    // Colliding channelId across dms and workThreads
    const dmCollision = structuredClone(valid)
    dmCollision.included.workThreads[0]!.channelId = "dm"
    dmCollision.scopes[0]!.scopeId = "dm"
    dmCollision.scopes[0]!.channelId = "dm"
    expect(AccountAttentionSnapshotSchema.safeParse({
      ...dmCollision,
      included: {
        ...dmCollision.included,
        dms: [{
          id: "dm",
          userId: "peer",
          name: "Peer",
          discriminator: "0002",
          avatar: "P",
          avatarVersion: 1,
          lastMessageAt: "2026-09-27T00:00:00.000Z",
          lastUnreadSeq: 5,
        }],
      },
    }).success).toBe(false)
  })
})

it("requires a resource bundle on the HTTP snapshot even for an empty projection", () => {
  expect(AccountAttentionSnapshotSchema.safeParse({ scopes: [], items: [], limit: 100, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }).success).toBe(false)
})

it("accepts optional readState (full/delta) and strictly rejects unknown fields inside readState", () => {
  const base = {
    resources: currentResources,
    scopes: [scope],
    items: [item],
    limit: 100,
    truncated: false,
    included,
  }
  const withoutReadState = AccountAttentionSnapshotSchema.parse(base)
  expect(Object.hasOwn(withoutReadState, "readState")).toBe(false)

  const fullReadState = {
    revision: 7,
    readStates: [{
      channelId: "c1",
      lastReadMessageId: "m7",
      lastReadAt: "2026-09-27T00:00:00.000Z",
      lastReadSeq: 7,
    }],
  }
  expect(AccountAttentionSnapshotSchema.parse({ ...base, readState: fullReadState }).readState).toEqual(fullReadState)
  expect(AccountAttentionSnapshotSchema.parse({
    ...base,
    readState: { ...fullReadState, mode: "delta" as const },
  }).readState?.mode).toBe("delta")
  expect(AccountAttentionSnapshotSchema.safeParse({
    ...base,
    readState: { ...fullReadState, unexpected: true },
  }).success).toBe(false)
})

it("validates DM sidechat threads and question items in AccountAttentionSnapshotSchema and rejects missing DM parent/profile", () => {
  const dmSidechatResources = {
    ...currentResources,
    channels: [
      ...currentChannels,
      { ...fullChannel, id: "dm-1", serverId: null, name: null, type: "dm" as const },
      { ...fullChannel, id: "dm-sc-1", serverId: null, name: "Sidechat", type: "thread" as const, parentChannelId: "dm-1", parentMessageId: "m-open" },
    ],
    memberships: [
      ...currentResources.memberships,
      { channelId: "dm-1", userId: "u1", relation: "access" as const, source: "explicit" as const },
      { channelId: "dm-sc-1", userId: "u1", relation: "access" as const, source: "explicit" as const },
    ],
    profiles: [
      ...currentResources.profiles,
      { id: "u1", name: "Owner", discriminator: "0001", avatar: "O", avatarVersion: 1 },
      { id: "u-bot", name: "Bot", discriminator: "0002", avatar: "B", avatarVersion: 1 },
    ],
    messages: [
      ...currentResources.messages,
      { ...fullMessage, id: "m-open", channelId: "dm-1", type: "system" as const, authorId: "u1", seq: 1, content: "Started sidechat" },
      { ...fullMessage, id: "m-q1", channelId: "dm-sc-1", type: "question" as const, authorId: "u-bot", seq: 2, content: "Need decision" },
    ],
  }
  const validDmSidechat = {
    resources: dmSidechatResources,
    scopes: [{
      scopeId: "dm-sc-1",
      serverId: null,
      channelId: "dm-sc-1",
      parentChannelId: "dm-1",
      attentionCount: 1,
      ordinaryUnread: true,
      lastUnreadSeq: 2,
      lastAttentionSeq: 2,
    }],
    items: [{
      id: "question:m-q1",
      kind: "question" as const,
      sourceId: "m-q1",
      scopeId: "dm-sc-1",
      messageId: "m-q1",
      actorUserId: "u-bot",
      createdAt: "2026-09-27T00:01:00.000Z",
    }],
    limit: 50,
    truncated: false,
    included: {
      servers: [],
      channels: [{
        id: "dm-sc-1",
        serverId: null,
        name: "Sidechat",
        type: "thread" as const,
        parentChannelId: "dm-1",
        parentMessageId: "m-open",
        openerSeq: 1,
        openerUnread: false,
        creatorId: "u1",
        archived: false,
        lastMessageAt: "2026-09-27T00:01:00.000Z",
      }],
      dms: [{
        id: "dm-1",
        userId: "u-bot",
        name: "Bot",
        discriminator: "0002",
        avatar: "B",
        avatarVersion: 1,
        lastMessageAt: "2026-09-27T00:00:00.000Z",
        lastUnreadSeq: 1,
      }],
      profiles: [{
        userId: "u-bot",
        name: "Bot",
        discriminator: "0002",
        avatar: "B",
        avatarVersion: 1,
      }],
      messages: [
        {
          id: "m-open",
          channelId: "dm-1",
          type: "system" as const,
          authorId: "u1",
          authorName: "Owner",
          seq: 1,
          content: "Started sidechat",
          createdAt: "2026-09-27T00:00:00.000Z",
        },
        {
          id: "m-q1",
          channelId: "dm-sc-1",
          type: "question" as const,
          authorId: "u-bot",
          authorName: "Bot",
          seq: 2,
          content: "Need decision",
          createdAt: "2026-09-27T00:01:00.000Z",
        },
      ],
    },
  }
  expect(AccountAttentionSnapshotSchema.safeParse(validDmSidechat).success).toBe(true)

  // Missing parent DM in included.dms must fail validation
  const missingParentDm = structuredClone(validDmSidechat)
  missingParentDm.included.dms = []
  expect(AccountAttentionSnapshotSchema.safeParse(missingParentDm).success).toBe(false)

  // Missing parent DM peer profile must fail validation on both scope and question item
  const missingPeerProfile = structuredClone(validDmSidechat)
  missingPeerProfile.included.profiles = []
  expect(AccountAttentionSnapshotSchema.safeParse(missingPeerProfile).success).toBe(false)

  // Group DM side-thread scope + question item (valid and missing memberPreview profile)
  const groupDmResources = {
    ...currentResources,
    channels: [
      ...currentChannels,
      { ...fullChannel, id: "grp-1", serverId: null, name: "Squad", type: "group_dm" as const },
      { ...fullChannel, id: "grp-th-1", serverId: null, name: "Thread", type: "thread" as const, parentChannelId: "grp-1", parentMessageId: "m-grp-open" },
    ],
    memberships: [
      ...currentResources.memberships,
      { channelId: "grp-1", userId: "u1", relation: "access" as const, source: "explicit" as const },
      { channelId: "grp-th-1", userId: "u1", relation: "access" as const, source: "explicit" as const },
    ],
    profiles: [
      ...currentResources.profiles,
      { id: "u1", name: "Owner", discriminator: "0001", avatar: "O", avatarVersion: 1 },
      { id: "u-bot", name: "Bot", discriminator: "0002", avatar: "B", avatarVersion: 1 },
    ],
    messages: [
      ...currentResources.messages,
      { ...fullMessage, id: "m-grp-open", channelId: "grp-1", type: "chat" as const, authorId: "u1", seq: 1, content: "Open" },
      { ...fullMessage, id: "m-grp-q1", channelId: "grp-th-1", type: "question" as const, authorId: "u-bot", seq: 2, content: "Pick one" },
    ],
  }
  const validGroupThread = {
    resources: groupDmResources,
    scopes: [{
      scopeId: "grp-th-1",
      serverId: null,
      channelId: "grp-th-1",
      parentChannelId: "grp-1",
      attentionCount: 1,
      ordinaryUnread: true,
      lastUnreadSeq: 2,
      lastAttentionSeq: 2,
    }],
    items: [{
      id: "question:m-grp-q1",
      kind: "question" as const,
      sourceId: "m-grp-q1",
      scopeId: "grp-th-1",
      messageId: "m-grp-q1",
      actorUserId: "u-bot",
      createdAt: "2026-09-27T00:01:00.000Z",
    }],
    limit: 50,
    truncated: false,
    included: {
      servers: [],
      channels: [{
        id: "grp-th-1",
        serverId: null,
        name: "Thread",
        type: "thread" as const,
        parentChannelId: "grp-1",
        parentMessageId: "m-grp-open",
        openerSeq: 1,
        openerUnread: false,
        creatorId: "u1",
        archived: false,
        lastMessageAt: "2026-09-27T00:01:00.000Z",
      }],
      dms: [],
      groupDms: [{
        id: "grp-1",
        name: "Squad",
        creatorId: "u1",
        memberCount: 2,
        memberPreviewIds: ["u-bot"],
        lastMessageAt: "2026-09-27T00:00:00.000Z",
        lastUnreadSeq: 1,
      }],
      profiles: [{
        userId: "u-bot",
        name: "Bot",
        discriminator: "0002",
        avatar: "B",
        avatarVersion: 1,
      }],
      messages: [
        {
          id: "m-grp-open",
          channelId: "grp-1",
          type: "chat" as const,
          authorId: "u1",
          authorName: "Owner",
          seq: 1,
          content: "Open",
          createdAt: "2026-09-27T00:00:00.000Z",
        },
        {
          id: "m-grp-q1",
          channelId: "grp-th-1",
          type: "question" as const,
          authorId: "u-bot",
          authorName: "Bot",
          seq: 2,
          content: "Pick one",
          createdAt: "2026-09-27T00:01:00.000Z",
        },
      ],
    },
  }
  expect(AccountAttentionSnapshotSchema.safeParse(validGroupThread).success).toBe(true)
  const missingGroupMemberProfile = structuredClone(validGroupThread)
  missingGroupMemberProfile.included.groupDms[0]!.memberPreviewIds = ["u-missing"]
  expect(AccountAttentionSnapshotSchema.safeParse(missingGroupMemberProfile).success).toBe(false)
})

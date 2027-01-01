import {
  BOT_CREATION_BODY_MAX_BYTES,
  BotCreationError,
  DEFAULT_BOT_IM_CONFIG,
} from "@alook/shared"

const WORK_THREAD_HEADER = "X-Work-Thread-Id"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  makeSampleOwnerAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    findActiveCredentialByBearer: vi.fn(),
    getMachineByIdForUser: vi.fn(),
    getBotPresenceStates: vi.fn(),
  },
  user: {
    getUserPublic: vi.fn(),
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
    getBotWakeContext: vi.fn(),
  },
  communityFriendship: {
    ensureNewSiblingBotFriendships: vi.fn(),
    listDirectPresencePeersForUsers: vi.fn(),
  },
  communityMember: {
    listServerIdsForUsers: vi.fn(),
  },
  communityDm: {
    createOrGetDM: vi.fn(),
  },
  communityBotWebhook: {
    allowBotImTriggerSender: vi.fn(),
    createBotWebhook: vi.fn(),
    createEmailSendApprovalDmCard: vi.fn(),
    deleteBotWebhook: vi.fn(),
    getBotWebhookById: vi.fn(),
    updateBotWebhook: vi.fn(),
    getLatestDeliveryForWebhook: vi.fn(),
  },
  communityBotCreation: {
    submitCreationRequest: vi.fn(),
    decideCreationRequest: vi.fn(),
    projectCreationRequest: vi.fn(),
    getCreationRequest: vi.fn(),
  },
  communityBotTriggerRequest: {
    submitBotTriggerRequest: vi.fn(),
    declineBotTriggerRequest: vi.fn(),
    claimBotTriggerRequestForApproval: vi.fn(),
    releaseBotTriggerRequestClaim: vi.fn(),
    finalizeBotTriggerRequestApproval: vi.fn(),
    projectBotTriggerRequest: vi.fn(),
    getBotTriggerRequest: vi.fn(),
  },
}))
const mockDispatchCommittedMessage = vi.fn()

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("../../services/message-dispatcher", () => ({
  dispatchCommittedMessage: (...args: unknown[]) => mockDispatchCommittedMessage(...args),
}))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "bots-requests-test-secret"
const makeEnv = (wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
  makeApiEnv(SECRET, { wsFetch, overrides: { ENCRYPTION_KEY: "requests-enc-key-secret" } })
const req = createRouteRequester(app, SECRET, { token: "tok_req", makeEnv })

function makeStoredWebhook(overrides: Record<string, unknown> = {}) {
  return {
    id: "wh-new",
    ownerUserId: "owner-1",
    botUserId: "bot-1",
    name: "GH",
    provider: "github",
    category: "webhook",
    transport: "cloud_webhook",
    tokenHash: "hash",
    signingSecretEnc: "v1:aa:bb",
    outboundCredsEnc: null,
    config: { ...DEFAULT_BOT_IM_CONFIG },
    eventFilter: null,
    payloadFilter: null,
    coalesce: null,
    instruction: "Watch PRs",
    enabled: true,
    lastTriggeredAtMs: null,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  }
}

const ONLINE_MACHINE = { id: "mach-1", displayName: "Mac", hostname: "mac.local", status: "online" }

describe("community bots creation-requests and trigger-requests routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "owner-1", email: "owner@example.com" }),
    )
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ agentId: "bot-1", userId: "owner-1", machineId: "mach-1" }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "bot-1", isBot: true, ownerUserId: "owner-1", deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ botUserId: "bot-1", machineId: "mach-1", isActive: true })
    q.user.getUserPublic.mockResolvedValue({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityBot.getBotWakeContext.mockResolvedValue({
      state: "ready",
      machineId: "mach-1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      name: "Alpha",
      discriminator: "1234",
    })
  })

  it("enforces actor 403 before body parse on creation-requests and handles submit + approve", async () => {
    const humanPost = await req.human("POST", "/api/community/bots/creation-requests", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(humanPost.status).toBe(403)

    const botPatch = await req.bot("PATCH", "/api/community/bots/creation-requests/cr-1", {
      bearer: "crk_runner",
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(botPatch.status).toBe(403)

    q.communityBotCreation.submitCreationRequest.mockResolvedValueOnce({
      isNew: true,
      row: { id: "cr-1", status: "pending", messageId: "msg-card-1", bots: [{ name: "Helper" }] },
    })
    const submitted = await req.bot("POST", "/api/community/bots/creation-requests", {
      bearer: "crk_runner",
      body: {
        requestId: "req-cr-1",
        bots: [{ name: "Reviewer", machineId: "mach-1", backendId: "claude", model: "claude-sonnet-4-6", reason: "Need a dedicated review bot" }],
      },
    })
    expect(submitted.status).toBe(201)
    expect(mockDispatchCommittedMessage).toHaveBeenCalledOnce()

    q.communityBotCreation.decideCreationRequest.mockResolvedValueOnce({
      changed: true,
      row: {
        id: "cr-1",
        status: "approved",
        channelId: "dm-1",
        messageId: "msg-card-1",
        bots: [{ description: "Reviews PRs", machineId: "mach-1", createdBot: { id: "bot-2", name: "Reviewer", discriminator: "2222" } }],
      },
    })
    q.communityBotCreation.projectCreationRequest.mockReturnValueOnce({ id: "cr-1", status: "approved" })
    q.communityDm.createOrGetDM.mockResolvedValueOnce({ id: "dm-2" })
    q.communityFriendship.listDirectPresencePeersForUsers.mockResolvedValue(new Map())
    q.communityMember.listServerIdsForUsers.mockResolvedValue(new Map())
    q.communityMachine.getBotPresenceStates.mockResolvedValue({
      botUserIds: new Set(["bot-2"]),
      onlineBotUserIds: new Set(["bot-2"]),
      botStatuses: [],
    })

    const approvalWsBodies: unknown[] = []
    const approvalWsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === "string") approvalWsBodies.push(JSON.parse(init.body))
      return Response.json({ sent: 1 })
    })
    const approved = await req.human("PATCH", "/api/community/bots/creation-requests/cr-1", {
      body: { decision: "approve" },
      env: makeEnv(approvalWsFetch),
    })
    expect(approved.status).toBe(200)
    await expect(approved.json()).resolves.toEqual({
      botCreation: { id: "cr-1", status: "approved" },
    })
    expect(approvalWsBodies).toContainEqual(expect.objectContaining({
      deliveries: expect.arrayContaining([
        expect.objectContaining({
          userId: "owner-1",
          event: expect.objectContaining({
            type: "community:bot.runtime_update",
            bots: [{ botId: "bot-2", machineId: "mach-1", online: true, state: "idle", clones: [] }],
          }),
        }),
      ]),
    }))

    // R3-P1-1: Multi-bot creation-request approval forwards distinct ownerAuthByBotId[botId] on bot:added
    const authA = makeSampleOwnerAuth({ scope: "bot:bind", nonce: "A".repeat(24) })
    const authB = makeSampleOwnerAuth({ scope: "bot:bind", nonce: "B".repeat(24) })
    const makeCreatedBot = (description: string, id: string, name: string, discriminator: string) => ({
      description,
      machineId: "mach-1",
      createdBot: {
        id, name, discriminator, runtime: "claude",
        modelName: null, reasoningEffort: null, runtimeConfigRevision: 0,
      },
    })
    q.communityBotCreation.decideCreationRequest.mockResolvedValueOnce({
      changed: true,
      row: {
        id: "cr-multi", status: "approved", channelId: "dm-owner", messageId: "msg-multi",
        bots: [makeCreatedBot("First", "bot-a", "Alpha", "1111"), makeCreatedBot("Second", "bot-b", "Beta", "2222")],
      },
    })
    q.communityBotCreation.projectCreationRequest.mockReturnValueOnce({ id: "cr-multi", status: "approved" })
    const multiWsBodies: unknown[] = []
    const multiWsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === "string") multiWsBodies.push(JSON.parse(init.body))
      return Response.json({ sent: 1 })
    })
    const multiRes = await req.human("PATCH", "/api/community/bots/creation-requests/cr-multi", {
      body: { decision: "approve", ownerAuthByBotId: { "bot-a": authA, "bot-b": authB } },
      env: makeEnv(multiWsFetch),
    })
    expect(multiRes.status).toBe(200)
    expect(multiWsBodies).toContainEqual(expect.objectContaining({
      type: "bot:added",
      botId: "bot-a",
      ownerAuth: authA,
    }))
    expect(multiWsBodies).toContainEqual(expect.objectContaining({
      type: "bot:added",
      botId: "bot-b",
      ownerAuth: authB,
    }))
  })

  it("rejects forbidden secret fields on POST trigger-requests and releases claim if approval fails", async () => {
    const humanPost = await req.human("POST", "/api/community/bots/trigger-requests", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(humanPost.status).toBe(403)

    const forbidden = await req.bot("POST", "/api/community/bots/trigger-requests", {
      bearer: "crk_runner",
      body: { action: "create", provider: "telegram", reason: "Connect telegram", botToken: "12345:SECRET" },
    })
    expect(forbidden.status).toBe(400)
    await expect(forbidden.json()).resolves.toMatchObject({
      code: "SECRETS_ENTERED_BY_OWNER_ON_APPROVAL",
    })

    const botPatch = await req.bot("PATCH", "/api/community/bots/trigger-requests/tr-1", {
      bearer: "crk_runner",
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(botPatch.status).toBe(403)

    const ghCreateRow = {
      id: "tr-1",
      requesterId: "bot-1",
      channelId: "dm-1",
      messageId: "msg-tr-1",
      spec: {
        action: "create",
        provider: "github",
        targetName: "GH",
        create: { name: "GH", instruction: "Watch PRs" },
      },
    }
    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({ kind: "claimed", decisionNonce: "nonce-1", row: ghCreateRow })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)

    const missingBot = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-1", {
      body: { decision: "approve" },
    })
    expect(missingBot.status).toBe(404)
    expect(q.communityBotTriggerRequest.releaseBotTriggerRequestClaim).toHaveBeenCalledWith(expect.anything(), "owner-1", "tr-1", "nonce-1")

    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({ kind: "claimed", decisionNonce: "nonce-2", row: ghCreateRow })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(ONLINE_MACHINE)
    q.communityBotWebhook.createBotWebhook.mockResolvedValueOnce({ ok: true, webhook: makeStoredWebhook() })
    q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: { id: "tr-1", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-tr-1", spec: { action: "create", provider: "github", targetName: "GH" } },
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({ id: "tr-1", status: "approved" })

    const approved = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-1", {
      body: { decision: "approve" },
    })
    expect(approved.status).toBe(200)
    await expect(approved.json()).resolves.toMatchObject({
      botTrigger: { id: "tr-1", status: "approved" },
      webhook: { id: "wh-new" },
    })
  })

  it("fails closed with 403 for machine credentials on POST /api/community/bots/creation-requests", async () => {
    const res = await req.bot("POST", "/api/community/bots/creation-requests", {
      bearer: "cmk_valid",
      headers: { [WORK_THREAD_HEADER]: "wt-99" },
      body: {
        requestId: "req-cr-wt-1",
        bots: [{ name: "Helper", machineId: "mach-1", backendId: "claude", model: "claude-sonnet-4-6", reason: "Need a dedicated bot for nightly checks" }],
      },
    })

    expect(res.status).toBe(403)
    expect(q.communityBotCreation.submitCreationRequest).not.toHaveBeenCalled()
  })

  it("round-trips payloadFilter and coalesce through trigger-request approval (create & update clear)", async () => {
    const payloadFilter = {
      match: "all" as const,
      rules: [{ path: "workflow_run.conclusion", op: "eq" as const, value: "failure" }],
    }
    const coalesce = { windowSec: 60, keyPath: "workflow_run.name" }

    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-pf-1",
      row: {
        id: "tr-pf-1",
        requesterId: "bot-1",
        channelId: "dm-1",
        messageId: "msg-tr-pf-1",
        spec: {
          action: "create",
          provider: "github",
          targetName: "GH Filtered",
          create: { name: "GH Filtered", eventFilter: ["workflow_run.completed"], payloadFilter, coalesce, instruction: "Watch CI" },
        },
      },
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(ONLINE_MACHINE)
    q.communityBotWebhook.createBotWebhook.mockImplementationOnce(async (_db, input) => ({
      ok: true,
      webhook: makeStoredWebhook({
        id: "wh-pf-new",
        name: input.name,
        eventFilter: input.eventFilter,
        payloadFilter: input.payloadFilter ?? null,
        coalesce: input.coalesce ?? null,
        instruction: input.instruction,
      }),
    }))
    q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: { id: "tr-pf-1", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-tr-pf-1", spec: { action: "create", provider: "github", targetName: "GH Filtered" } },
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({ id: "tr-pf-1", status: "approved" })

    const createApproved = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-pf-1", {
      body: { decision: "approve" },
    })
    expect(createApproved.status).toBe(200)
    await expect(createApproved.json()).resolves.toMatchObject({
      webhook: { id: "wh-pf-new", payloadFilter, coalesce },
    })

    // Update approval clearing payloadFilter to null
    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-pf-2",
      row: {
        id: "tr-pf-2",
        requesterId: "bot-1",
        channelId: "dm-1",
        messageId: "msg-tr-pf-2",
        spec: {
          action: "update",
          provider: "github",
          targetTriggerId: "wh-pf-new",
          targetName: "GH Filtered",
          update: { payloadFilter: null, coalesce: null },
        },
      },
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.getLatestDeliveryForWebhook.mockResolvedValueOnce(null)
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(ONLINE_MACHINE)
    const filteredWebhook = makeStoredWebhook({
      id: "wh-pf-new",
      name: "GH Filtered",
      eventFilter: ["workflow_run.completed"],
      payloadFilter,
      coalesce,
      instruction: "Watch CI",
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(filteredWebhook)
    q.communityBotWebhook.updateBotWebhook.mockImplementationOnce(async (_db, _o, _b, _id, patch) => ({
      ...filteredWebhook,
      payloadFilter: patch.runtimeConfig?.payloadFilter ?? null,
      coalesce: patch.runtimeConfig?.coalesce ?? null,
    }))
    q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: { id: "tr-pf-2", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-tr-pf-2", spec: { action: "update", provider: "github", targetName: "GH Filtered" } },
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({ id: "tr-pf-2", status: "approved" })

    const updateApproved = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-pf-2", {
      body: { decision: "approve" },
    })
    expect(updateApproved.status).toBe(200)
    await expect(updateApproved.json()).resolves.toMatchObject({
      webhook: { id: "wh-pf-new", payloadFilter: null, coalesce: null },
    })
  })

  it("approves email updateCredentials-only requests (P0-1) and returns real Alook msg_ref in approvalRef (P1-9)", async () => {
    const gmailWebhook = makeStoredWebhook({
      id: "wh-gm-1",
      name: "Work Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      config: {
        accessPolicy: "allowlist",
        allowedSenders: ["owner@gmail.com"],
        requireMentionInGroups: false,
        accountEmail: "owner@gmail.com",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required",
        readScope: "allowed_senders",
      },
    })

    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-gm-upd",
      row: {
        id: "tr-gm-upd",
        requesterId: "bot-1",
        channelId: "dm-1",
        messageId: "msg-tr-gm-upd",
        spec: {
          action: "update",
          provider: "gmail",
          category: "email",
          targetTriggerId: "wh-gm-1",
          targetName: "Work Gmail",
          update: { updateCredentials: true },
        },
      },
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(gmailWebhook)
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(ONLINE_MACHINE)
    q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: { id: "tr-gm-upd", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-tr-gm-upd", spec: { action: "update", provider: "gmail", category: "email", targetName: "Work Gmail" } },
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({ id: "tr-gm-upd", status: "approved" })

    const approved = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-gm-upd", {
      body: { decision: "approve" },
    })
    expect(approved.status).toBe(200)
    await expect(approved.json()).resolves.toMatchObject({
      webhook: { id: "wh-gm-1", provider: "gmail", category: "email" },
    })

    // P1-9: POST /api/community/bots/email-approvals returns real Alook msg_ref in approvalRef
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(gmailWebhook)
    q.communityBotWebhook.createEmailSendApprovalDmCard.mockResolvedValueOnce({
      messageId: "msg_card_99",
      channelId: "dm-1",
      seq: 92,
    })
    q.user.getUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "gus", discriminator: "1813" })

    const makeEmailApprovalBody = (overrides: { approvalId: string; triggerId?: string; subject?: string; snippet?: string } ) => ({
      approvalId: overrides.approvalId,
      triggerId: overrides.triggerId ?? "wh-gm-1",
      accountEmail: "owner@gmail.com",
      digest: "a".repeat(64),
      expiresAt: "2026-12-22T12:00:00.000Z",
      summary: {
        to: ["bob@example.com"],
        cc: [],
        bcc: [],
        subject: overrides.subject ?? "Hi",
        attachmentCount: 0,
        attachments: [],
        snippet: overrides.snippet ?? "Hi",
        bodyTruncated: false,
        bodyCharLength: (overrides.snippet ?? "Hi").length,
      },
    })

    const cardRes = await req.bot("POST", "/api/community/bots/email-approvals", {
      body: makeEmailApprovalBody({ approvalId: "emap_99", subject: "Hello", snippet: "Body preview" }),
    })
    expect(cardRes.status).toBe(201)
    await expect(cardRes.json()).resolves.toMatchObject({
      cardMessageId: "msg_card_99",
      dmRef: "/.dm/gus#1813",
      approvalRef: "/.dm/gus#1813#92",
    })

    // Missing trigger on updateCredentials-only approval -> 404
    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-gm-miss",
      row: {
        id: "tr-gm-miss",
        requesterId: "bot-1",
        channelId: "dm-1",
        messageId: "msg-tr-gm-miss",
        spec: { action: "update", provider: "gmail", category: "email", targetTriggerId: "wh-missing", targetName: "Work Gmail", update: { updateCredentials: true } },
      },
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(null)
    const missUpd = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-gm-miss", { body: { decision: "approve" } })
    expect(missUpd.status).toBe(404)

    // Decline email trigger request (hits decline + v26 broadcast guard)
    q.communityBotTriggerRequest.declineBotTriggerRequest.mockResolvedValueOnce({
      changed: true,
      row: { id: "tr-gm-dec", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-tr-gm-dec", spec: { action: "create", provider: "gmail", category: "email", targetName: "Work Gmail" } },
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({ id: "tr-gm-dec", status: "declined" })
    const declinedRes = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-gm-dec", { body: { decision: "decline" } })
    expect(declinedRes.status).toBe(200)

    // POST /email-approvals edge cases: human caller rejected (403), missing/non-email trigger (404), and owner lookup null fallback
    const humanCardRes = await req.human("POST", "/api/community/bots/email-approvals", {
      body: makeEmailApprovalBody({ approvalId: "emap_h" }),
    })
    expect(humanCardRes.status).toBe(403)

    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(null)
    const notFoundCardRes = await req.bot("POST", "/api/community/bots/email-approvals", {
      body: makeEmailApprovalBody({ approvalId: "emap_nf", triggerId: "wh-missing" }),
    })
    expect(notFoundCardRes.status).toBe(404)

    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(gmailWebhook)
    q.communityBotWebhook.createEmailSendApprovalDmCard.mockResolvedValueOnce({ messageId: "msg_card_fb", channelId: "dm-1", seq: 93 })
    q.user.getUserPublic.mockResolvedValueOnce(null)
    const fallbackCardRes = await req.bot("POST", "/api/community/bots/email-approvals", {
      body: makeEmailApprovalBody({ approvalId: "emap_fb" }),
    })
    expect(fallbackCardRes.status).toBe(201)
    await expect(fallbackCardRes.json()).resolves.toMatchObject({ cardMessageId: "msg_card_fb", approvalRef: null })
  })

  it(
    "rotates generated webhook credentials once on updateCredentials (github/gitlab) and omits secrets on replay",
    async () => {
    for (const provider of ["github", "gitlab"] as const) {
      const targetId = `wh-${provider}-1`
      const reqId = `tr-${provider}-rot`
      const existing = makeStoredWebhook({ id: targetId, provider, name: `${provider} CI` })
      const spec = {
        action: "update" as const,
        provider,
        category: "webhook" as const,
        transport: "cloud_webhook" as const,
        targetTriggerId: targetId,
        targetName: `${provider} CI`,
        update: { updateCredentials: true, ...(provider === "gitlab" ? { name: "GitLab CI v2" } : {}) },
      }
      q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
        kind: "claimed",
        decisionNonce: `nonce-${provider}`,
        row: { id: reqId, requesterId: "bot-1", channelId: "dm-1", messageId: `msg-${reqId}`, spec },
      })
      q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(existing)
      q.communityBotWebhook.updateBotWebhook.mockImplementationOnce(
        async (_db, _o, _b, _id, patch) => ({
          ...existing,
          ...(patch.name ? { name: patch.name } : {}),
          tokenHash: patch.tokenHash ?? existing.tokenHash,
          signingSecretEnc: patch.signingSecretEnc ?? existing.signingSecretEnc,
        }),
      )
      q.communityBotWebhook.getLatestDeliveryForWebhook.mockResolvedValueOnce(null)
      q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(ONLINE_MACHINE)
      q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
        changed: true,
        row: { id: reqId, requesterId: "bot-1", channelId: "dm-1", messageId: `msg-${reqId}`, spec },
      })
      const projected = {
        requestId: reqId,
        status: "approved",
        requesterId: "bot-1",
        ownerUserId: "owner-1",
        createdAt: "2026-12-31T10:00:00.000Z",
        resolvedAt: "2026-12-31T10:01:00.000Z",
        action: "update",
        provider,
        category: "webhook",
        transport: "cloud_webhook",
        targetTriggerId: targetId,
        targetName: `${provider} CI`,
        reason: "Rotate webhook secret",
        result: {
          triggerId: targetId,
          name: provider === "gitlab" ? "GitLab CI v2" : `${provider} CI`,
          provider,
          category: "webhook",
          transport: "cloud_webhook",
        },
      }
      q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce(projected)

      const res = await req.human("PATCH", `/api/community/bots/trigger-requests/${reqId}`, {
        body: { decision: "approve" },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("Cache-Control")).toContain("no-store")
      const json = (await res.json()) as {
        webhookUrl?: string
        signingSecret?: string | null
        webhook?: { name: string }
      }
      expect(json.webhookUrl).toMatch(/\/api\/webhooks\/bot\/bwh_/)
      expect(json.signingSecret).toMatch(/^whsec_/)
      if (provider === "gitlab") expect(json.webhook?.name).toBe("GitLab CI v2")

      const storedResult = q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mock.calls.at(-1)?.[4]
      expect(JSON.stringify(storedResult)).not.toContain(json.signingSecret!)

      // Replay after decision returns 200 with no rotated secret or URL
      q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
        kind: "already_decided",
        row: { id: reqId, requesterId: "bot-1", channelId: "dm-1", messageId: `msg-${reqId}`, spec },
      })
      q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce(projected)
      const replay = await req.human("PATCH", `/api/community/bots/trigger-requests/${reqId}`, {
        body: { decision: "approve" },
      })
      expect(replay.status).toBe(200)
      const replayJson = (await replay.json()) as Record<string, unknown>
      expect(replayJson.signingSecret).toBeUndefined()
      expect(replayJson.webhookUrl).toBeUndefined()
    }
  })

  it("approves wechat updateCredentials-only requests and rejects blank external/optional/IM updates", async () => {
    const wechatWebhook = makeStoredWebhook({
      id: "wh-wx-1",
      name: "WeChat Personal",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      signingSecretEnc: null,
      outboundCredsEnc: null,
      config: { ...DEFAULT_BOT_IM_CONFIG, daemonStatus: "session_expired" },
    })
    const wxSpec = {
      action: "update" as const,
      provider: "wechat" as const,
      category: "im" as const,
      transport: "daemon_poll" as const,
      targetTriggerId: "wh-wx-1",
      targetName: "WeChat Personal",
      update: { updateCredentials: true },
    }
    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-wx-1",
      row: { id: "tr-wx-1", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-wx-1", spec: wxSpec },
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(wechatWebhook)
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(ONLINE_MACHINE)
    q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: { id: "tr-wx-1", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-wx-1", spec: wxSpec },
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({ id: "tr-wx-1", status: "approved" })

    const wxApproved = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-wx-1", {
      body: { decision: "approve" },
    })
    expect(wxApproved.status).toBe(200)
    await expect(wxApproved.json()).resolves.toMatchObject({
      webhook: { id: "wh-wx-1", provider: "wechat", machineOnline: true },
    })

    // Missing WeChat trigger returns 404 and releases claim
    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-wx-miss",
      row: { id: "tr-wx-miss", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-wx-miss", spec: wxSpec },
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(null)
    const wxMissing = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-wx-miss", {
      body: { decision: "approve" },
    })
    expect(wxMissing.status).toBe(404)
    expect(q.communityBotTriggerRequest.releaseBotTriggerRequestClaim).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "tr-wx-miss",
      "nonce-wx-miss",
    )

    // Blank credentials on updateCredentials-only for external/optional/slack fail closed with 400
    for (const [provider, category] of [
      ["stripe", "webhook"],
      ["generic", "webhook"],
      ["slack", "im"],
    ] as const) {
      const id = `tr-blank-${provider}`
      q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
        kind: "claimed",
        decisionNonce: `nonce-${id}`,
        row: {
          id,
          requesterId: "bot-1",
          channelId: "dm-1",
          messageId: `msg-${id}`,
          spec: {
            action: "update",
            provider,
            category,
            transport: "cloud_webhook",
            targetTriggerId: `wh-${provider}`,
            targetName: provider,
            update: { updateCredentials: true },
          },
        },
      })
      q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
      const blankRes = await req.human("PATCH", `/api/community/bots/trigger-requests/${id}`, {
        body: { decision: "approve" },
      })
      expect(blankRes.status).toBe(400)
      expect(q.communityBotTriggerRequest.releaseBotTriggerRequestClaim).toHaveBeenCalledWith(
        expect.anything(),
        "owner-1",
        id,
        `nonce-${id}`,
      )
    }

    // Valid external secret rotation on stripe succeeds and preserves non-secret fields
    const stripeWebhook = makeStoredWebhook({
      id: "wh-stripe-1",
      name: "Billing alerts",
      provider: "stripe",
      instruction: "Keep existing instruction",
    })
    const stripeSpec = {
      action: "update" as const,
      provider: "stripe" as const,
      category: "webhook" as const,
      transport: "cloud_webhook" as const,
      targetTriggerId: "wh-stripe-1",
      targetName: "Billing alerts",
      update: { updateCredentials: true },
    }
    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-stripe-ok",
      row: { id: "tr-stripe-ok", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-st-ok", spec: stripeSpec },
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(stripeWebhook)
    q.communityBotWebhook.updateBotWebhook.mockImplementationOnce(async (_db, _o, _b, _id, patch) => ({
      ...stripeWebhook,
      signingSecretEnc: patch.signingSecretEnc ?? stripeWebhook.signingSecretEnc,
    }))
    q.communityBotWebhook.getLatestDeliveryForWebhook.mockResolvedValueOnce(null)
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(ONLINE_MACHINE)
    q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: { id: "tr-stripe-ok", requesterId: "bot-1", channelId: "dm-1", messageId: "msg-st-ok", spec: stripeSpec },
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({
      id: "tr-stripe-ok",
      status: "approved",
    })
    const stripeRes = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-stripe-ok", {
      body: { decision: "approve", signingSecret: "whsec_rotated_external_999" },
    })
    expect(stripeRes.status).toBe(200)
    await expect(stripeRes.json()).resolves.toMatchObject({
      webhook: { id: "wh-stripe-1", instruction: "Keep existing instruction", hasSigningSecret: true },
    })
  })

  it("handles oversized/invalid submits, approval error formatting, delete, and allow_sender approvals", async () => {
    const oversized = await req.bot("POST", "/api/community/bots/creation-requests", {
      bearer: "crk_runner",
      headers: { "Content-Type": "application/json" },
      rawBody: `"${"x".repeat(BOT_CREATION_BODY_MAX_BYTES + 16)}"`,
    })
    expect(oversized.status).toBe(413)
    await expect(oversized.json()).resolves.toMatchObject({ code: "REQUEST_TOO_LARGE" })

    const missingReason = await req.bot("POST", "/api/community/bots/creation-requests", {
      bearer: "crk_runner",
      body: {
        requestId: "req-no-reason",
        bots: [{ name: "Helper", machineId: "mach-1", backendId: "claude", reason: "" }],
      },
    })
    expect(missingReason.status).toBe(400)
    await expect(missingReason.json()).resolves.toMatchObject({ code: "REASON_REQUIRED", itemIndex: 1 })

    q.communityBotTriggerRequest.submitBotTriggerRequest.mockResolvedValueOnce({
      isNew: true,
      row: {
        id: "tr-sub-1",
        status: "pending",
        messageId: "msg-tr-sub-1",
        spec: { action: "delete", provider: "github", targetName: "GH", targetTriggerId: "wh-del-1" },
      },
    })
    const trSubmit = await req.bot("POST", "/api/community/bots/trigger-requests", {
      bearer: "crk_runner",
      body: { requestId: "tr-sub-1", action: "delete", targetTriggerId: "wh-del-1", reason: "Retire hook" },
    })
    expect(trSubmit.status).toBe(201)
    await expect(trSubmit.json()).resolves.toMatchObject({ requestId: "tr-sub-1", targetTriggerId: "wh-del-1" })

    q.communityBotCreation.decideCreationRequest.mockRejectedValueOnce(
      new BotCreationError("BOT_LIMIT_REACHED", "Not enough bot slots", 409, { available: 0 }),
    )
    q.communityBotCreation.getCreationRequest.mockResolvedValueOnce({ id: "cr-err", status: "pending" })
    const limitErr = await req.human("PATCH", "/api/community/bots/creation-requests/cr-err", {
      body: { decision: "decline" },
    })
    expect(limitErr.status).toBe(409)
    await expect(limitErr.json()).resolves.toMatchObject({
      error: { message: "Not enough bot slots" },
    })
    expect(q.communityBotCreation.getCreationRequest).toHaveBeenCalledWith(
      expect.anything(),
      "cr-err",
      { ownerId: "owner-1" },
    )

    // Trigger delete approval
    const delRow = {
      id: "tr-del-1",
      requesterId: "bot-1",
      channelId: "dm-1",
      messageId: "msg-tr-del-1",
      spec: { action: "delete", provider: "github", targetName: "GH", targetTriggerId: "wh-del-1" },
    }
    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-del-1",
      row: delRow,
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeStoredWebhook({ id: "wh-del-1" }))
    q.communityBotWebhook.deleteBotWebhook.mockResolvedValueOnce(true)
    q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: delRow,
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({
      id: "tr-del-1",
      status: "approved",
    })
    const delApproved = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-del-1", {
      body: { decision: "approve" },
    })
    expect(delApproved.status).toBe(200)
    await expect(delApproved.json()).resolves.toMatchObject({ deleted: true })

    // Trigger allow_sender approval
    const allowRow = {
      id: "tr-allow-1",
      requesterId: "bot-1",
      channelId: "dm-1",
      messageId: "msg-tr-allow-1",
      spec: {
        action: "allow_sender",
        provider: "telegram",
        targetName: "TG",
        targetTriggerId: "wh-tg-1",
        allowSender: { senderId: "sender-42" },
      },
    }
    const tgHook = makeStoredWebhook({
      id: "wh-tg-1",
      name: "TG",
      provider: "telegram",
      category: "im",
      config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "allowlist", allowedSenders: [] },
    })
    q.communityBotTriggerRequest.claimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-allow-1",
      row: allowRow,
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({
      ok: true,
      added: true,
      webhook: {
        ...tgHook,
        config: { ...tgHook.config, allowedSenders: ["sender-42"] },
      },
    })
    q.communityBotWebhook.getLatestDeliveryForWebhook.mockResolvedValueOnce(null)
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(ONLINE_MACHINE)
    q.communityBotTriggerRequest.finalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: allowRow,
    })
    q.communityBotTriggerRequest.projectBotTriggerRequest.mockReturnValueOnce({
      id: "tr-allow-1",
      status: "approved",
    })
    const allowApproved = await req.human("PATCH", "/api/community/bots/trigger-requests/tr-allow-1", {
      body: { decision: "approve" },
    })
    expect(allowApproved.status).toBe(200)
    await expect(allowApproved.json()).resolves.toMatchObject({ added: true })
  })
})

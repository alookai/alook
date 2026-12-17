import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  DEFAULT_BOT_IM_CONFIG,
  WORK_THREAD_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockSubmitCreationRequest = vi.fn()
const mockDecideCreationRequest = vi.fn()
const mockProjectCreationRequest = vi.fn()
const mockGetCreationRequest = vi.fn()
const mockSubmitBotTriggerRequest = vi.fn()
const mockDeclineBotTriggerRequest = vi.fn()
const mockClaimBotTriggerRequestForApproval = vi.fn()
const mockReleaseBotTriggerRequestClaim = vi.fn()
const mockFinalizeBotTriggerRequestApproval = vi.fn()
const mockProjectBotTriggerRequest = vi.fn()
const mockGetBotTriggerRequest = vi.fn()
const mockGetUserPublic = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBotWakeContext = vi.fn()
const mockCreateBotWebhook = vi.fn()
const mockGetBotWebhookById = vi.fn()
const mockUpdateBotWebhook = vi.fn()
const mockGetLatestDeliveryForWebhook = vi.fn()
const mockGetMachineByIdForUser = vi.fn()
const mockEnsureNewSiblingBotFriendships = vi.fn()
const mockCreateOrGetDM = vi.fn()
const mockDispatchCommittedMessage = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../../services/message-dispatcher", () => ({
  dispatchCommittedMessage: (...args: unknown[]) => mockDispatchCommittedMessage(...args),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
        findActiveCredentialByBearer: (...args: unknown[]) =>
          mockFindActiveCredentialByBearer(...args),
        getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args),
      },
      user: {
        ...actual.queries.user,
        getUserPublic: (...args: unknown[]) => mockGetUserPublic(...args),
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
        getBotWakeContext: (...args: unknown[]) => mockGetBotWakeContext(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        ensureNewSiblingBotFriendships: (...args: unknown[]) =>
          mockEnsureNewSiblingBotFriendships(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        createOrGetDM: (...args: unknown[]) => mockCreateOrGetDM(...args),
      },
      communityBotWebhook: {
        ...actual.queries.communityBotWebhook,
        createBotWebhook: (...args: unknown[]) => mockCreateBotWebhook(...args),
        getBotWebhookById: (...args: unknown[]) => mockGetBotWebhookById(...args),
        updateBotWebhook: (...args: unknown[]) => mockUpdateBotWebhook(...args),
        getLatestDeliveryForWebhook: (...args: unknown[]) =>
          mockGetLatestDeliveryForWebhook(...args),
      },
      communityBotCreation: {
        ...actual.queries.communityBotCreation,
        submitCreationRequest: (...args: unknown[]) => mockSubmitCreationRequest(...args),
        decideCreationRequest: (...args: unknown[]) => mockDecideCreationRequest(...args),
        projectCreationRequest: (...args: unknown[]) => mockProjectCreationRequest(...args),
        getCreationRequest: (...args: unknown[]) => mockGetCreationRequest(...args),
      },
      communityBotTriggerRequest: {
        ...actual.queries.communityBotTriggerRequest,
        submitBotTriggerRequest: (...args: unknown[]) => mockSubmitBotTriggerRequest(...args),
        declineBotTriggerRequest: (...args: unknown[]) => mockDeclineBotTriggerRequest(...args),
        claimBotTriggerRequestForApproval: (...args: unknown[]) =>
          mockClaimBotTriggerRequestForApproval(...args),
        releaseBotTriggerRequestClaim: (...args: unknown[]) =>
          mockReleaseBotTriggerRequestClaim(...args),
        finalizeBotTriggerRequestApproval: (...args: unknown[]) =>
          mockFinalizeBotTriggerRequestApproval(...args),
        projectBotTriggerRequest: (...args: unknown[]) => mockProjectBotTriggerRequest(...args),
        getBotTriggerRequest: (...args: unknown[]) => mockGetBotTriggerRequest(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "bots-requests-test-secret"

function makeCookie(token = "tok_req"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(wsFetch = vi.fn(async () => Response.json({ sent: 1 }))): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
    ENCRYPTION_KEY: "requests-enc-key-secret",
  } as ApiEnv
}

describe("community bots creation-requests and trigger-requests routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess-1",
      userId: "owner-1",
      email: "owner@example.com",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      agentId: "bot-1",
      userId: "owner-1",
      machineId: "mach-1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "mach-1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({
      id: "bot-1",
      isBot: true,
      ownerUserId: "owner-1",
      deletedAt: null,
    })
    mockGetBotBinding.mockResolvedValue({
      botUserId: "bot-1",
      machineId: "mach-1",
      isActive: true,
    })
    mockGetUserPublic.mockResolvedValue({ id: "owner-1", name: "Alice", discriminator: "0001" })
    mockGetBotWakeContext.mockResolvedValue({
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
    const humanPost = await app.request(
      "https://alook.ai/api/community/bots/creation-requests",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: "{bad",
      },
      makeEnv(),
    )
    expect(humanPost.status).toBe(403)

    const botPatch = await app.request(
      "https://alook.ai/api/community/bots/creation-requests/cr-1",
      {
        method: "PATCH",
        headers: {
          Authorization: "Bearer crk_runner",
          "Content-Type": "application/json",
        },
        body: "{bad",
      },
      makeEnv(),
    )
    expect(botPatch.status).toBe(403)

    mockSubmitCreationRequest.mockResolvedValueOnce({
      isNew: true,
      row: {
        id: "cr-1",
        status: "pending",
        messageId: "msg-card-1",
        bots: [{ name: "Helper" }],
      },
    })
    const submitted = await app.request(
      "https://alook.ai/api/community/bots/creation-requests",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_runner",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          requestId: "req-cr-1",
          bots: [
            {
              name: "Reviewer",
              machineId: "mach-1",
              backendId: "claude",
              model: "claude-sonnet-4-6",
              reason: "Need a dedicated review bot",
            },
          ],
        }),
      },
      makeEnv(),
    )
    expect(submitted.status).toBe(201)
    expect(mockDispatchCommittedMessage).toHaveBeenCalledOnce()

    mockDecideCreationRequest.mockResolvedValueOnce({
      changed: true,
      row: {
        id: "cr-1",
        status: "approved",
        channelId: "dm-1",
        messageId: "msg-card-1",
        bots: [
          {
            description: "Reviews PRs",
            machineId: "mach-1",
            createdBot: { id: "bot-2", name: "Reviewer", discriminator: "2222" },
          },
        ],
      },
    })
    mockProjectCreationRequest.mockReturnValueOnce({ id: "cr-1", status: "approved" })
    mockCreateOrGetDM.mockResolvedValueOnce({ id: "dm-2" })

    const approved = await app.request(
      "https://alook.ai/api/community/bots/creation-requests/cr-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ decision: "approve" }),
      },
      makeEnv(),
    )
    expect(approved.status).toBe(200)
    await expect(approved.json()).resolves.toEqual({
      botCreation: { id: "cr-1", status: "approved" },
    })
  })

  it("rejects forbidden secret fields on POST trigger-requests and releases claim if approval fails", async () => {
    const humanPost = await app.request(
      "https://alook.ai/api/community/bots/trigger-requests",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: "{bad",
      },
      makeEnv(),
    )
    expect(humanPost.status).toBe(403)

    const forbidden = await app.request(
      "https://alook.ai/api/community/bots/trigger-requests",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_runner",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "create",
          provider: "telegram",
          reason: "Connect telegram",
          botToken: "12345:SECRET",
        }),
      },
      makeEnv(),
    )
    expect(forbidden.status).toBe(400)
    await expect(forbidden.json()).resolves.toMatchObject({
      code: "SECRETS_ENTERED_BY_OWNER_ON_APPROVAL",
    })

    const botPatch = await app.request(
      "https://alook.ai/api/community/bots/trigger-requests/tr-1",
      {
        method: "PATCH",
        headers: {
          Authorization: "Bearer crk_runner",
          "Content-Type": "application/json",
        },
        body: "{bad",
      },
      makeEnv(),
    )
    expect(botPatch.status).toBe(403)

    mockClaimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-1",
      row: {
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
      },
    })
    mockGetBotOwnedBy.mockResolvedValueOnce(null)

    const missingBot = await app.request(
      "https://alook.ai/api/community/bots/trigger-requests/tr-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ decision: "approve" }),
      },
      makeEnv(),
    )
    expect(missingBot.status).toBe(404)
    expect(mockReleaseBotTriggerRequestClaim).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "tr-1",
      "nonce-1",
    )

    mockClaimBotTriggerRequestForApproval.mockResolvedValueOnce({
      kind: "claimed",
      decisionNonce: "nonce-2",
      row: {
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
      },
    })
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    mockGetMachineByIdForUser.mockResolvedValueOnce({
      id: "mach-1",
      displayName: "Mac",
      hostname: "mac.local",
      status: "online",
    })
    mockCreateBotWebhook.mockResolvedValueOnce({
      ok: true,
      webhook: {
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
      },
    })
    mockFinalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: {
        id: "tr-1",
        requesterId: "bot-1",
        channelId: "dm-1",
        messageId: "msg-tr-1",
        spec: { action: "create", provider: "github", targetName: "GH" },
      },
    })
    mockProjectBotTriggerRequest.mockReturnValueOnce({ id: "tr-1", status: "approved" })

    const approved = await app.request(
      "https://alook.ai/api/community/bots/trigger-requests/tr-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ decision: "approve" }),
      },
      makeEnv(),
    )
    expect(approved.status).toBe(200)
    await expect(approved.json()).resolves.toMatchObject({
      botTrigger: { id: "tr-1", status: "approved" },
      webhook: { id: "wh-new" },
    })
  })

  it("allows work-thread machine actors on POST /api/community/bots/creation-requests with work-thread targeting", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValue({
      userId: "owner-1",
      machineId: "mach-1",
    })
    mockGetWorkThreadByChannelId.mockResolvedValue({
      channelId: "wt-99",
      ownerUserId: "owner-1",
      machineId: "mach-1",
    })
    mockSubmitCreationRequest.mockResolvedValueOnce({
      isNew: true,
      row: {
        id: "cr-wt-1",
        status: "pending",
        bots: [{ name: "Helper" }],
        messageId: "msg-cr-wt-1",
      },
    })

    const res = await app.request(
      "https://alook.ai/api/community/bots/creation-requests",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt-99",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          requestId: "req-cr-wt-1",
          bots: [
            {
              name: "Helper",
              machineId: "mach-1",
              backendId: "claude",
              model: "claude-sonnet-4-6",
              reason: "Need a dedicated bot for nightly checks",
            },
          ],
        }),
      },
      makeEnv(),
    )

    expect(res.status).toBe(201)
    expect(mockSubmitCreationRequest).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "owner-1",
      expect.objectContaining({ requestId: "req-cr-wt-1" }),
      { targetChannelId: "wt-99" },
    )
    expect(mockGetUserPublic).not.toHaveBeenCalled()
    await expect(res.json()).resolves.toEqual({
      kind: "bot_creation_request",
      requestId: "cr-wt-1",
      status: "pending",
      count: 1,
      cardMessageId: "msg-cr-wt-1",
      dmRef: null,
      hint: "Your owner must approve this request in the work thread before any bots are created.",
    })
  })

  it("round-trips payloadFilter and coalesce through trigger-request approval (create & update clear)", async () => {
    const payloadFilter = {
      match: "all" as const,
      rules: [{ path: "workflow_run.conclusion", op: "eq" as const, value: "failure" }],
    }
    const coalesce = { windowSec: 60, keyPath: "workflow_run.name" }

    mockClaimBotTriggerRequestForApproval.mockResolvedValueOnce({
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
          create: {
            name: "GH Filtered",
            eventFilter: ["workflow_run.completed"],
            payloadFilter,
            coalesce,
            instruction: "Watch CI",
          },
        },
      },
    })
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    mockGetMachineByIdForUser.mockResolvedValueOnce({
      id: "mach-1",
      displayName: "Mac",
      hostname: "mac.local",
      status: "online",
    })
    mockCreateBotWebhook.mockImplementationOnce(async (_db, input) => ({
      ok: true,
      webhook: {
        id: "wh-pf-new",
        ownerUserId: "owner-1",
        botUserId: "bot-1",
        name: input.name,
        provider: "github",
        category: "webhook",
        transport: "cloud_webhook",
        tokenHash: "hash",
        signingSecretEnc: "v1:aa:bb",
        outboundCredsEnc: null,
        config: { ...DEFAULT_BOT_IM_CONFIG },
        eventFilter: input.eventFilter,
        payloadFilter: input.payloadFilter ?? null,
        coalesce: input.coalesce ?? null,
        instruction: input.instruction,
        enabled: true,
        lastTriggeredAtMs: null,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_000,
      },
    }))
    mockFinalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: {
        id: "tr-pf-1",
        requesterId: "bot-1",
        channelId: "dm-1",
        messageId: "msg-tr-pf-1",
        spec: { action: "create", provider: "github", targetName: "GH Filtered" },
      },
    })
    mockProjectBotTriggerRequest.mockReturnValueOnce({ id: "tr-pf-1", status: "approved" })

    const createApproved = await app.request(
      "https://alook.ai/api/community/bots/trigger-requests/tr-pf-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ decision: "approve" }),
      },
      makeEnv(),
    )
    expect(createApproved.status).toBe(200)
    await expect(createApproved.json()).resolves.toMatchObject({
      webhook: { id: "wh-pf-new", payloadFilter, coalesce },
    })

    // Update approval clearing payloadFilter to null
    mockClaimBotTriggerRequestForApproval.mockResolvedValueOnce({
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
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    mockGetLatestDeliveryForWebhook.mockResolvedValueOnce(null)
    mockGetMachineByIdForUser.mockResolvedValueOnce({
      id: "mach-1",
      displayName: "Mac",
      hostname: "mac.local",
      status: "online",
    })
    mockGetBotWebhookById.mockResolvedValueOnce({
      id: "wh-pf-new",
      ownerUserId: "owner-1",
      botUserId: "bot-1",
      name: "GH Filtered",
      provider: "github",
      category: "webhook",
      transport: "cloud_webhook",
      tokenHash: "hash",
      signingSecretEnc: "v1:aa:bb",
      outboundCredsEnc: null,
      config: { ...DEFAULT_BOT_IM_CONFIG },
      eventFilter: ["workflow_run.completed"],
      payloadFilter,
      coalesce,
      instruction: "Watch CI",
      enabled: true,
      lastTriggeredAtMs: null,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    })
    mockUpdateBotWebhook.mockImplementationOnce(async (_db, _o, _b, _id, patch) => ({
      id: "wh-pf-new",
      ownerUserId: "owner-1",
      botUserId: "bot-1",
      name: "GH Filtered",
      provider: "github",
      category: "webhook",
      transport: "cloud_webhook",
      tokenHash: "hash",
      signingSecretEnc: "v1:aa:bb",
      outboundCredsEnc: null,
      config: { ...DEFAULT_BOT_IM_CONFIG },
      eventFilter: ["workflow_run.completed"],
      payloadFilter: patch.runtimeConfig?.payloadFilter ?? null,
      coalesce: patch.runtimeConfig?.coalesce ?? null,
      instruction: "Watch CI",
      enabled: true,
      lastTriggeredAtMs: null,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    }))
    mockFinalizeBotTriggerRequestApproval.mockResolvedValueOnce({
      changed: true,
      row: {
        id: "tr-pf-2",
        requesterId: "bot-1",
        channelId: "dm-1",
        messageId: "msg-tr-pf-2",
        spec: { action: "update", provider: "github", targetName: "GH Filtered" },
      },
    })
    mockProjectBotTriggerRequest.mockReturnValueOnce({ id: "tr-pf-2", status: "approved" })

    const updateApproved = await app.request(
      "https://alook.ai/api/community/bots/trigger-requests/tr-pf-2",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ decision: "approve" }),
      },
      makeEnv(),
    )
    expect(updateApproved.status).toBe(200)
    await expect(updateApproved.json()).resolves.toMatchObject({
      webhook: { id: "wh-pf-new", payloadFilter: null, coalesce: null },
    })
  })
})

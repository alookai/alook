import { describe, expect, it } from "vitest"
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  extractMachineOwnerSecurity,
  isBotMessageCertScopes,
  isScopeAllowedByCert,
  unpackStoredBotProfileOwnerAuth,
  type OwnerAuthEnvelope,
} from "./owner-auth-envelope"
import {
  CommunityMachineRuntimeListSchema,
  RuntimeReasoningCatalogSchema,
} from "../models/machine-summary-schemas"

describe("owner-auth-envelope helpers", () => {
  it("evaluates cert scope helpers for root-only, bot-message, and delegatable scopes", () => {
    expect(isBotMessageCertScopes(["bot:message"])).toBe(true)
    expect(isBotMessageCertScopes(OWNER_ALL_DELEGATABLE_SCOPES)).toBe(false)

    expect(isScopeAllowedByCert(OWNER_ALL_DELEGATABLE_SCOPES, "owner:rebind")).toBe(false)
    expect(isScopeAllowedByCert(OWNER_ALL_DELEGATABLE_SCOPES, "bot:message")).toBe(false)
    expect(isScopeAllowedByCert(["bot:message"], "bot:message")).toBe(true)
    expect(isScopeAllowedByCert(["bot:message"], "message:send")).toBe(false)
    expect(isScopeAllowedByCert(OWNER_ALL_DELEGATABLE_SCOPES, "message:send")).toBe(true)
    expect(isScopeAllowedByCert(["message:send"], "message:send")).toBe(true)
    expect(isScopeAllowedByCert(["message:send"], "pii:manage")).toBe(false)
  })

  it("unpacks bare and wrapped stored bot profile owner auth payloads", () => {
    const envelope = { v: 1 } as unknown as OwnerAuthEnvelope
    expect(unpackStoredBotProfileOwnerAuth(null)).toBeNull()
    expect(unpackStoredBotProfileOwnerAuth(envelope)).toEqual({ profileOwnerAuth: envelope })
    expect(unpackStoredBotProfileOwnerAuth({ envelope, seedMemoryMd: "# Memory" })).toEqual({
      profileOwnerAuth: envelope,
      seedMemoryMd: "# Memory",
    })
  })

  it("extracts validated ownerSecurity metadata and rejects malformed JSON", () => {
    expect(extractMachineOwnerSecurity(null)).toBeUndefined()
    expect(extractMachineOwnerSecurity('{"other":1}')).toBeUndefined()
    expect(extractMachineOwnerSecurity('{"ownerSecurity":')).toBeUndefined()
    expect(extractMachineOwnerSecurity('{"ownerSecurity":{"ownerSig":"bad"}}')).toBeUndefined()
    expect(extractMachineOwnerSecurity(JSON.stringify({
      ownerSecurity: { ownerSig: true, ownerSigEnforced: false, ownerMsgSig: true },
    }))).toEqual({
      ownerSig: true,
      ownerSigEnforced: false,
      ownerMsgSig: true,
    })
  })
})

describe("machine-summary-schemas transforms", () => {
  it("deduplicates runtime entries, reasoning models, and reasoning effort options", () => {
    const catalog = RuntimeReasoningCatalogSchema.parse({
      updateMode: "live_next_turn",
      models: [
        "invalid-model",
        {
          id: "m1",
          supportedReasoningEfforts: [
            "bad-opt",
            { value: "low", label: "Low" },
            { value: "low", label: "Low dup" },
            { value: "high", label: "High" },
          ],
          defaultReasoningEffort: "high",
        },
        { id: "m1", supportedReasoningEfforts: [] },
        {
          id: "m2",
          supportedReasoningEfforts: [{ value: "low", label: "Low" }],
          defaultReasoningEffort: "high",
        },
      ],
    })
    expect(catalog.models).toHaveLength(2)
    expect(catalog.models[0]?.supportedReasoningEfforts).toHaveLength(2)
    expect(catalog.models[0]).toMatchObject({ defaultReasoningEffort: "high" })
    expect(catalog.models[1]).not.toHaveProperty("defaultReasoningEffort")

    const runtimes = CommunityMachineRuntimeListSchema.parse([
      { id: "claude", status: "healthy", reasoning: catalog },
      { id: "claude", status: "unhealthy" },
      { id: "codex", status: "healthy" },
    ])
    expect(runtimes.map((r) => r.id)).toEqual(["claude", "codex"])
  })
})

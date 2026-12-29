import { describe, expect, it } from "vitest"
import {
  isReactiveOnlyAccountPool,
  MACHINE_ACCOUNTS_CAPABILITY,
  MACHINE_ACCOUNTS_REACTIVE_CAPABILITY,
  MACHINE_ACCOUNTS_ERROR_CODES,
  MACHINE_ACCOUNTS_MAX_PER_POOL,
  MachineAccountLoginFlowSchema,
  MachineAccountPoolIdSchema,
  MachineAccountPoolStateSchema,
  MachineAccountSummarySchema,
  MachineAccountsErrorCodeSchema,
  MachineAccountsManageCommandSchema,
  MachineAccountsOperationSchema,
  MachineAccountsRequestSchema,
  MachineAccountsResultFrameSchema,
  MachineAccountsSnapshotSchema,
  resolveMachineAccountPoolId,
} from "../src/contracts/machine-accounts-contract"
import { HostCommandSchema } from "../src/community/cli-contract"

const sampleQuota = {
  status: "available" as const,
  sourceEpoch: "A".repeat(22),
  planName: "Max",
  freshForSeconds: 300,
  limits: [
    {
      bucket: {
        limitId: "five-hour",
        product: { kind: "reported" as const, id: "claude", displayName: "Claude" },
        model: { kind: "not_applicable" as const },
        window: { kind: "rolling" as const, durationSeconds: 18_000, displayName: "5h limit" },
      },
      usedPercent: 42,
      resetsAt: "2026-12-22T12:00:00.000Z",
    },
  ],
}

const sampleSnapshot = {
  revision: 3,
  pools: [
    {
      poolId: "claude" as const,
      activeAccountId: "acct_1",
      autoSwitchEnabled: true,
      switchThresholdPercent: 15,
      accounts: [
        {
          id: "acct_1",
          label: "Work",
          isDefault: true,
          order: 0,
          status: "ready" as const,
          cooldownUntil: "2026-12-22T12:30:00.000Z",
          quota: sampleQuota,
        },
      ],
      loginFlow: {
        flowId: "flow_1",
        status: "awaiting_code" as const,
        verificationUrl: "https://auth.example.com/device",
        userCode: "ABCD-1234",
      },
    },
  ],
}

describe("machine-accounts-contract", () => {
  it("exports capability, exact 22 error codes, and resolves backend ids to pool ids", () => {
    expect(MACHINE_ACCOUNTS_CAPABILITY).toBe("accounts-v1")
    expect(MACHINE_ACCOUNTS_REACTIVE_CAPABILITY).toBe("accounts-v1-reactive")
    expect(MACHINE_ACCOUNTS_MAX_PER_POOL).toBe(32)
    expect(MACHINE_ACCOUNTS_ERROR_CODES).toHaveLength(22)
    expect(MachineAccountsErrorCodeSchema.options).toEqual([...MACHINE_ACCOUNTS_ERROR_CODES])
    expect(MachineAccountPoolIdSchema.options).toEqual(["claude", "codex", "agy", "devin", "opencode"])
    expect(resolveMachineAccountPoolId("claude")).toBe("claude")
    expect(resolveMachineAccountPoolId("codex-cli")).toBe("codex")
    expect(resolveMachineAccountPoolId("codex-app")).toBe("codex")
    expect(resolveMachineAccountPoolId("agy")).toBe("agy")
    expect(resolveMachineAccountPoolId("devin")).toBe("devin")
    expect(resolveMachineAccountPoolId("opencode")).toBe("opencode")
    expect(isReactiveOnlyAccountPool("devin")).toBe(true)
    expect(isReactiveOnlyAccountPool("opencode")).toBe(true)
    expect(isReactiveOnlyAccountPool("claude")).toBe(false)
    expect(isReactiveOnlyAccountPool("codex")).toBe(false)
    expect(isReactiveOnlyAccountPool("agy")).toBe(false)
    for (const unsupported of ["codex", "cursor", "grok", "pi", "", "CLAUDE", "toString"]) {
      expect(resolveMachineAccountPoolId(unsupported)).toBeNull()
    }
  })

  it("enforces trimmed safe IDs and Windows reserved device name rejections", () => {
    const valid = sampleSnapshot.pools[0]!.accounts[0]!
    expect(MachineAccountSummarySchema.parse({ ...valid, id: "  acct-01_A  " }).id).toBe("acct-01_A")
    expect(
      MachineAccountSummarySchema.safeParse({
        id: "acct_2",
        label: "Personal",
        isDefault: false,
        order: 100,
        status: "auth_required",
      }).success,
    ).toBe(true)

    for (const badId of [
      "", "   ", "../etc", "a/b", "a.b", "a b", "x".repeat(65),
      "CON", "con", "PRN", "AUX", "NUL", "COM1", "com9", "LPT1", "lpt9",
    ]) {
      expect(MachineAccountSummarySchema.safeParse({ ...valid, id: badId }).success).toBe(false)
      expect(
        MachineAccountsOperationSchema.safeParse({
          type: "remove",
          poolId: "claude",
          accountId: badId,
          expectedRevision: 0,
        }).success,
      ).toBe(false)
    }

    for (const allowedId of ["console", "company", "default", "COM0", "LPT0", "acct-1"]) {
      expect(MachineAccountSummarySchema.safeParse({ ...valid, id: allowedId }).success).toBe(true)
    }

    for (const invalid of [
      { ...valid, label: "x".repeat(65) },
      { ...valid, email: "" },
      { ...valid, email: "   " },
      { ...valid, email: "not-an-email" },
      { ...valid, email: "a b@example.com" },
      { ...valid, email: "a\n@example.com" },
      { ...valid, email: "@example.com" },
      { ...valid, email: "user@" },
      { ...valid, email: "a".repeat(321) },
      { ...valid, order: -1 },
      { ...valid, order: 101 },
      { ...valid, status: "expired" },
      { ...valid, cooldownUntil: "not-a-date" },
    ]) {
      expect(MachineAccountSummarySchema.safeParse(invalid).success).toBe(false)
    }
  })

  it("validates login flows, blocks non-http(s) URLs, and strips N+1 unknown uplink fields", () => {
    expect(
      MachineAccountLoginFlowSchema.safeParse({
        flowId: "  flow-1_A  ",
        status: "pending",
        verificationUrl: "http://127.0.0.1:8787/callback",
      }).success,
    ).toBe(true)

    const strippedSummary = MachineAccountSummarySchema.parse({
      ...sampleSnapshot.pools[0]!.accounts[0]!,
      email: "  user@example.com  ",
      accessToken: "must-strip",
      futureSummaryField: "strip-me",
    })
    expect(strippedSummary.email).toBe("user@example.com")
    expect(strippedSummary).not.toHaveProperty("accessToken")
    expect(strippedSummary).not.toHaveProperty("futureSummaryField")

    const strippedFlow = MachineAccountLoginFlowSchema.parse({
      flowId: "flow_1",
      status: "pending",
      needsCodeInput: true,
    })
    expect(strippedFlow).not.toHaveProperty("needsCodeInput")

    for (const invalid of [
      { flowId: "   ", status: "pending" },
      { flowId: "bad/flow", status: "pending" },
      { flowId: "f", status: "pending", verificationUrl: "javascript:alert(1)" },
      { flowId: "f", status: "pending", verificationUrl: "file:///etc/passwd" },
      { flowId: "f", status: "pending", verificationUrl: `https://example.com/${"a".repeat(2040)}` },
      { flowId: "f", status: "unknown" },
      { flowId: "f", status: "failed", error: "e".repeat(301) },
    ]) {
      expect(MachineAccountLoginFlowSchema.safeParse(invalid).success).toBe(false)
    }
  })

  it("bounds pools (max 5, unique poolId) and accounts (max 32, unique id)", () => {
    expect(MachineAccountsSnapshotSchema.safeParse(sampleSnapshot).success).toBe(true)
    expect(
      MachineAccountPoolStateSchema.safeParse({
        ...sampleSnapshot.pools[0],
        activeAccountId: null,
        switchThresholdPercent: 1,
        accounts: [],
      }).success,
    ).toBe(true)

    const mkAcct = (id: string, order: number) => ({ id, label: id, isDefault: false, order, status: "ready" as const })
    for (const invalidPool of [
      { ...sampleSnapshot.pools[0], switchThresholdPercent: 0 },
      { ...sampleSnapshot.pools[0], switchThresholdPercent: 51 },
      { ...sampleSnapshot.pools[0], accounts: [mkAcct("dup", 0), mkAcct("dup", 1)] },
      { ...sampleSnapshot.pools[0], accounts: Array.from({ length: 33 }, (_, i) => mkAcct(`a${i}`, i)) },
    ]) {
      expect(MachineAccountPoolStateSchema.safeParse(invalidPool).success).toBe(false)
    }

    expect(MachineAccountsSnapshotSchema.safeParse({ revision: -1, pools: [] }).success).toBe(false)
    expect(
      MachineAccountsSnapshotSchema.safeParse({
        revision: 0,
        pools: [sampleSnapshot.pools[0], sampleSnapshot.pools[0]],
      }).success,
    ).toBe(false)
    expect(
      MachineAccountsSnapshotSchema.safeParse({
        revision: 0,
        pools: [
          sampleSnapshot.pools[0],
          { ...sampleSnapshot.pools[0], poolId: "codex" },
          { ...sampleSnapshot.pools[0], poolId: "agy" },
          { ...sampleSnapshot.pools[0], poolId: "devin" },
          { ...sampleSnapshot.pools[0], poolId: "opencode" },
        ],
      }).success,
    ).toBe(true)
    expect(
      MachineAccountsSnapshotSchema.safeParse({
        revision: 0,
        pools: [
          sampleSnapshot.pools[0],
          { ...sampleSnapshot.pools[0], poolId: "codex" },
          { ...sampleSnapshot.pools[0], poolId: "agy" },
          { ...sampleSnapshot.pools[0], poolId: "devin" },
          { ...sampleSnapshot.pools[0], poolId: "opencode" },
          { ...sampleSnapshot.pools[0], poolId: "claude" },
        ],
      }).success,
    ).toBe(false)
  })

  it("validates all 9 strict inbound operations including login_start.accountId and rejects mode/unknown keys", () => {
    const validOps = [
      { type: "list" },
      { type: "list", refreshQuota: true },
      { type: "switch", poolId: "claude", accountId: "acct_1", expectedRevision: 0 },
      { type: "switch", poolId: "codex", accountId: null, expectedRevision: 5 },
      { type: "set_policy", poolId: "agy", autoSwitchEnabled: false, switchThresholdPercent: 50, expectedRevision: 1 },
      { type: "reorder", poolId: "claude", accountIds: ["a", "b"], expectedRevision: 2 },
      { type: "rename", poolId: "codex", accountId: "a", label: "  Team Codex  ", expectedRevision: 2 },
      { type: "remove", poolId: "agy", accountId: "a", expectedRevision: 3 },
      { type: "login_start", poolId: "claude", accountId: "  acct_1  ", label: "  Backup  " },
      { type: "login_start", poolId: "codex" },
      { type: "login_start", poolId: "devin", label: "  Devin Alt  " },
      { type: "login_start", poolId: "opencode", label: "  OpenCode Team  " },
      { type: "login_submit_code", poolId: "claude", flowId: "  flow_1  ", code: "  oauth-code-123  " },
      { type: "login_submit_code", poolId: "agy", flowId: "flow_cb", code: `https://antigravity.google/oauth-callback?code=${"a".repeat(1200)}` },
      { type: "login_cancel", poolId: "claude", flowId: "flow_1" },
    ] as const

    for (const op of validOps) {
      expect(MachineAccountsOperationSchema.safeParse(op).success).toBe(true)
    }

    expect(
      MachineAccountsOperationSchema.parse({
        type: "login_start",
        poolId: "claude",
        accountId: "  acct_1  ",
        label: "  Reauth  ",
      }),
    ).toEqual({
      type: "login_start",
      poolId: "claude",
      accountId: "acct_1",
      label: "Reauth",
    })

    for (const invalidOp of [
      { type: "list", extra: 1 },
      { type: "switch", poolId: "claude", accountId: "acct_1", expectedRevision: 0, extra: true },
      { type: "switch", poolId: "claude", accountId: "", expectedRevision: 0 },
      { type: "switch", poolId: "claude", accountId: "a", expectedRevision: -1 },
      { type: "set_policy", poolId: "claude", autoSwitchEnabled: true, switchThresholdPercent: 0, expectedRevision: 0 },
      { type: "set_policy", poolId: "claude", autoSwitchEnabled: true, switchThresholdPercent: 51, expectedRevision: 0 },
      { type: "reorder", poolId: "claude", accountIds: [], expectedRevision: 0 },
      { type: "reorder", poolId: "claude", accountIds: ["a", "a"], expectedRevision: 0 },
      { type: "reorder", poolId: "claude", accountIds: Array.from({ length: 33 }, (_, i) => `a${i}`), expectedRevision: 0 },
      { type: "rename", poolId: "claude", accountId: "a", label: "   ", expectedRevision: 0 },
      { type: "rename", poolId: "claude", accountId: "a", label: "x".repeat(65), expectedRevision: 0 },
      { type: "remove", poolId: "unknown", accountId: "a", expectedRevision: 0 },
      { type: "login_start", poolId: "claude", mode: "device" },
      { type: "login_start", poolId: "claude", accountId: "CON" },
      { type: "login_start", poolId: "claude", label: "   " },
      { type: "login_submit_code", poolId: "claude", flowId: "   ", code: "abc" },
      { type: "login_submit_code", poolId: "claude", flowId: "flow_1", code: "   " },
      { type: "login_submit_code", poolId: "claude", flowId: "flow_1", code: "c".repeat(4097) },
      { type: "login_cancel", poolId: "claude", flowId: "" },
    ]) {
      expect(MachineAccountsOperationSchema.safeParse(invalidOp).success).toBe(false)
    }
  })

  it("keeps inbound request/command strict while stripping N+1 fields on uplink frames", () => {
    const req = MachineAccountsRequestSchema.parse({
      requestId: "  req_1  ",
      operation: { type: "list", refreshQuota: false },
    })
    expect(req.requestId).toBe("req_1")
    expect(MachineAccountsRequestSchema.safeParse({ requestId: "   ", operation: { type: "list" } }).success).toBe(false)
    expect(MachineAccountsRequestSchema.safeParse({ requestId: "r", operation: { type: "list" }, machineId: "m" }).success).toBe(false)

    const cmd = { type: "accounts:manage" as const, requestId: "req_1", operation: { type: "list" as const } }
    expect(MachineAccountsManageCommandSchema.safeParse(cmd).success).toBe(true)
    expect(HostCommandSchema.safeParse(cmd).success).toBe(true)
    expect(MachineAccountsManageCommandSchema.safeParse({ ...cmd, extra: true }).success).toBe(false)

    const futureFrame = MachineAccountsResultFrameSchema.parse({
      type: "accounts_result",
      requestId: "req_1",
      snapshot: { ...sampleSnapshot, futureSnapshotField: 1 },
      event: {
        kind: "auto_switched",
        poolId: "claude",
        fromAccountId: "acct_1",
        toAccountId: "acct_2",
        reason: "5h quota below 10%",
        futureEventField: "strip-me",
      },
      error: { code: "  FUTURE_N_PLUS_1_CODE  ", message: "tolerant code", extraErr: true },
      futureTopField: "strip-me",
    })
    expect(futureFrame).not.toHaveProperty("futureTopField")
    expect(futureFrame.snapshot).not.toHaveProperty("futureSnapshotField")
    expect(futureFrame.event).not.toHaveProperty("futureEventField")
    expect(futureFrame.error).toEqual({ code: "FUTURE_N_PLUS_1_CODE", message: "tolerant code" })

    for (const invalidFrame of [
      { type: "accounts_result", snapshot: sampleSnapshot, requestId: "   " },
      { type: "accounts_result", snapshot: sampleSnapshot, event: { kind: "unknown", poolId: "claude" } },
      { type: "accounts_result", snapshot: sampleSnapshot, error: { code: "   ", message: "x" } },
      { type: "accounts_result", snapshot: sampleSnapshot, error: { code: "E", message: "m".repeat(301) } },
    ]) {
      expect(MachineAccountsResultFrameSchema.safeParse(invalidFrame).success).toBe(false)
    }
  })
})

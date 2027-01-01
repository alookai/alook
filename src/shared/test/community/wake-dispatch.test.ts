import { describe, it, expect, vi } from "vitest";
import {
  buildUnreadWakeCommandFromResolved,
  sendWakeBatchToMachine,
  sendWakeToMachine,
} from "../../src/community/wake-dispatch";
import { UnreadNoticeSchema, type HostCommand } from "../../src/community/cli-contract";

const dummyCommand = {
  type: "agent:wake",
  agentId: "bot-1",
  config: { version: 1, runtime: "claude" },
  launchId: "launch-1",
  unreadNotice: { kind: "unread_notice", channel: "/demo/general", latestSeq: 1 },
} as unknown as HostCommand;

function makeEnv(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  return { WS_DO_WORKER: { fetch: vi.fn(fetchImpl) } as unknown as Fetcher };
}

describe("sendWakeToMachine", () => {
  it("POSTs the command verbatim to the ws-do forward-agent-wake route", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://internal/community-machine/by-id/machine-1/forward-agent-wake");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(init!.body as string)).toEqual(dummyCommand);
      return new Response(JSON.stringify({ attempted: 1, sent: 1 }), { status: 200 });
    });
    const env = makeEnv(fetchMock);

    const result = await sendWakeToMachine(env, "machine-1", dummyCommand);

    expect(result).toEqual({ attempted: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("normalizes { attempted: 0 } to { attempted: false }", async () => {
    const env = makeEnv(async () => new Response(JSON.stringify({ attempted: 0 }), { status: 200 }));

    const result = await sendWakeToMachine(env, "machine-1", dummyCommand);

    expect(result).toEqual({ attempted: false });
  });

  it("normalizes any positive attempted count to { attempted: true }", async () => {
    const env = makeEnv(async () => new Response(JSON.stringify({ attempted: 3 }), { status: 200 }));

    const result = await sendWakeToMachine(env, "machine-1", dummyCommand);

    expect(result).toEqual({ attempted: true });
  });

  it("accepts a valid legacy sent-only receipt during rolling deployment", async () => {
    const env = makeEnv(async () => new Response(JSON.stringify({ sent: 1 }), { status: 200 }));

    await expect(sendWakeToMachine(env, "machine-1", dummyCommand)).resolves.toEqual({ attempted: true });
  });

  it.each([
    ["missing fields", {}],
    ["wrong attempted type", { attempted: "1" }],
    ["negative attempted", { attempted: -1 }],
    ["fractional attempted", { attempted: 0.5 }],
    ["unsafe attempted", { attempted: Number.MAX_SAFE_INTEGER + 1 }],
    ["invalid legacy sent", { sent: -1 }],
    ["mismatched dual receipt", { attempted: 1, sent: 0 }],
    ["invalid sent alias", { attempted: 1, sent: "1" }],
  ])("throws on %s so the queue retries", async (_name, receipt) => {
    const env = makeEnv(async () => new Response(JSON.stringify(receipt), { status: 200 }));

    await expect(sendWakeToMachine(env, "machine-1", dummyCommand)).rejects.toThrow();
  });

  it("throws on non-2xx response (transient — consumer must retry)", async () => {
    const env = makeEnv(async () => new Response("boom", { status: 500 }));

    await expect(sendWakeToMachine(env, "machine-1", dummyCommand)).rejects.toThrow();
  });

  it("throws when the underlying fetch itself rejects (network error)", async () => {
    const env = makeEnv(async () => {
      throw new Error("network unreachable");
    });

    await expect(sendWakeToMachine(env, "machine-1", dummyCommand)).rejects.toThrow("network unreachable");
  });

  it("encodes the machineId in the URL path", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe("http://internal/community-machine/by-id/machine%2Fwith%2Fslash/forward-agent-wake");
      return new Response(JSON.stringify({ attempted: 0 }), { status: 200 });
    });
    const env = makeEnv(fetchMock);

    await sendWakeToMachine(env, "machine/with/slash", dummyCommand);
  });
});

describe("sendWakeBatchToMachine", () => {
  const secondCommand = {
    type: "agent:wake",
    agentId: "bot-2",
    config: { version: 1, runtime: "codex" },
    launchId: "launch-2",
    unreadNotice: { kind: "unread_notice", channel: "/demo/general", latestSeq: 1 },
  } as unknown as HostCommand;

  it("no-ops on empty command list", async () => {
    const fetchMock = vi.fn();
    const result = await sendWakeBatchToMachine(makeEnv(fetchMock), "machine-1", []);
    expect(result).toEqual({ attempted: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("delegates single-command batches to the existing /forward-agent-wake route for rolling-deploy compatibility", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://internal/community-machine/by-id/machine-1/forward-agent-wake");
      expect(JSON.parse(init!.body as string)).toEqual(dummyCommand);
      return new Response(JSON.stringify({ attempted: 1, sent: 1 }), { status: 200 });
    });
    const result = await sendWakeBatchToMachine(makeEnv(fetchMock), "machine-1", [dummyCommand]);
    expect(result).toEqual({ attempted: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("POSTs multi-command batches to /forward-agent-wake-batch and normalizes offline attempted=0", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://internal/community-machine/by-id/machine-1/forward-agent-wake-batch");
      expect(JSON.parse(init!.body as string)).toEqual({ commands: [dummyCommand, secondCommand] });
      return new Response(JSON.stringify({ attempted: 0, sent: 0 }), { status: 200 });
    });
    const result = await sendWakeBatchToMachine(makeEnv(fetchMock), "machine-1", [dummyCommand, secondCommand]);
    expect(result).toEqual({ attempted: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([400, 404, 503])("throws on HTTP %d so callers fall back to queue during rolling deploys or outages", async (status) => {
    const env = makeEnv(async () => new Response("err", { status }));
    await expect(sendWakeBatchToMachine(env, "machine-1", [dummyCommand, secondCommand])).rejects.toThrow();
  });
});

describe("buildUnreadWakeCommandFromResolved", () => {
  it("builds a deterministic launchId and canonical HostCommand shape", async () => {
    const first = await buildUnreadWakeCommandFromResolved({
      botUserId: "bot-1",
      name: "Maia",
      discriminator: "6751",
      ownerUserId: "owner-1",
      machineId: "machine-1",
      runtime: "claude",
      modelName: "claude-opus-4-6",
      reasoningEffort: "high",
      runtimeConfigRevision: 3,
      messageId: "msg-42",
      channelId: "ch-1",
      channel: "/Alook#5620/gus-infra",
      seq: 42,
      authorId: "user-1",
      isMention: true,
    });
    const second = await buildUnreadWakeCommandFromResolved({
      botUserId: "bot-1",
      name: "Maia",
      discriminator: "6751",
      ownerUserId: "owner-1",
      machineId: "machine-1",
      runtime: "claude",
      modelName: "claude-opus-4-6",
      reasoningEffort: "high",
      runtimeConfigRevision: 3,
      messageId: "msg-42",
      channelId: "ch-1",
      channel: "/Alook#5620/gus-infra",
      seq: 42,
      authorId: "user-1",
      isMention: true,
    });
    expect(first.command).toEqual(second.command);
    expect(first.command.type).toBe("agent:wake");
    expect((first.command as { launchId: string }).launchId).toMatch(/^wake_[0-9a-f]{64}$/);
    expect(first.audit).toMatchObject({
      botUserId: "bot-1",
      ownerUserId: "owner-1",
      messageId: "msg-42",
      channel: "/Alook#5620/gus-infra",
      seq: 42,
      authorId: "user-1",
      isMention: true,
    });
  });

  it("includes trimmed channelName when supplied and stays N-1 compatible when omitted", async () => {
    const withTitle = await buildUnreadWakeCommandFromResolved({
      botUserId: "bot-1",
      name: "Maia",
      discriminator: "6751",
      ownerUserId: "owner-1",
      machineId: "machine-1",
      runtime: "claude",
      messageId: "msg-43",
      channelId: "ch-thread",
      channel: "/.dm/owner#0001/#1",
      channelName: "  Release check  ",
      seq: 2,
      authorId: "user-1",
    });
    if (withTitle.command.type !== "agent:wake") throw new Error("expected agent:wake");
    expect(withTitle.command.unreadNotice.channelName).toBe("Release check");
    expect(UnreadNoticeSchema.parse(withTitle.command.unreadNotice)).toEqual(withTitle.command.unreadNotice);

    const legacyNotice = { kind: "unread_notice", channel: "/.dm/owner#0001/#1", latestSeq: 2, channelId: "ch-thread" };
    expect(UnreadNoticeSchema.parse(legacyNotice)).toEqual(legacyNotice);
  });

  it("populates unreadNotice.direct for mentions/DMs, false for plain channels, and omits when isMention is undefined", async () => {
    const base = {
      botUserId: "bot-1",
      name: "Maia",
      discriminator: "6751",
      ownerUserId: "owner-1",
      machineId: "machine-1",
      runtime: "claude",
      messageId: "msg-44",
      channelId: "ch-1",
      seq: 3,
      authorId: "user-1",
    };
    const [plain, mention, dm, dmThread, unspecified] = await Promise.all([
      buildUnreadWakeCommandFromResolved({ ...base, channel: "/srv#1/general", isMention: false }),
      buildUnreadWakeCommandFromResolved({ ...base, channel: "/srv#1/general", isMention: true }),
      buildUnreadWakeCommandFromResolved({ ...base, channel: "/.dm/owner#0001", isMention: false }),
      buildUnreadWakeCommandFromResolved({ ...base, channel: "/.dm/owner#0001/#9", isMention: false }),
      buildUnreadWakeCommandFromResolved({ ...base, channel: "/srv#1/general" }),
    ]);
    const directOf = (r: typeof plain) => (r.command.type === "agent:wake" ? r.command.unreadNotice.direct : undefined);
    expect(directOf(plain)).toBe(false);
    expect(directOf(mention)).toBe(true);
    expect(directOf(dm)).toBe(true);
    expect(directOf(dmThread)).toBe(true);
    expect(directOf(unspecified)).toBeUndefined();
  });
});

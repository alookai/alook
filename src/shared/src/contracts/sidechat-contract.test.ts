import { describe, expect, it } from "vitest";
import {
  BotCloneSummarySchema,
  BotSidechatCreateRequestSchema,
  BotSidechatRuntimeBindingSchema,
  CommunityAgentInboxPullRequestSchema,
  HostAgentCloneSnapshotSchema,
  SidechatAttachCommandSchema,
  WS_EVENTS,
  formatCanonicalRef,
  parseRef,
  validateCommunityWsEvent,
} from "../index";
import { HostCommandSchema } from "../community/cli-contract";

describe("sidechat & clone summary contracts", () => {
  it("keeps BotCloneSummarySchema strictly v26 while HostAgentCloneSnapshotSchema and community:bot.sidechat_runtime carry optional sidechat fields", () => {
    const legacySummary = {
      id: "c_0123456789abcdef",
      purpose: "Investigate prod latency",
      status: "working" as const,
      createdAt: "2026-12-25T00:00:00.000Z",
    };
    expect(BotCloneSummarySchema.safeParse(legacySummary).success).toBe(true);

    // Pre-reload v26 browsers parse BotCloneSummarySchema with z.strictObject: must NOT carry sidechat fields.
    expect(
      BotCloneSummarySchema.safeParse({
        ...legacySummary,
        dmChannelId: "ch_sidechat_1",
        dmChannelRef: "/.dm/gus#1813/#42",
        origin: "owner" as const,
      }).success,
    ).toBe(false);

    const binding = {
      cloneId: legacySummary.id,
      dmChannelId: "ch_sidechat_1",
      dmChannelRef: "/.dm/gus#1813/#42",
      origin: "owner" as const,
    };
    expect(BotSidechatRuntimeBindingSchema.parse(binding)).toEqual(binding);
    expect(
      BotSidechatRuntimeBindingSchema.safeParse({ ...binding, origin: "third_party" }).success,
    ).toBe(false);
    expect(
      BotSidechatRuntimeBindingSchema.safeParse({ ...binding, cloneHandle: "leak" }).success,
    ).toBe(false);

    const sidechatEvent = {
      type: WS_EVENTS.BOT_SIDECHAT_RUNTIME,
      mode: "snapshot" as const,
      bots: [{ botId: "bot-1", bindings: [binding] }],
    };
    expect(validateCommunityWsEvent(sidechatEvent)).toEqual({ ok: true, event: sidechatEvent });

    const snapshot = {
      handle: "Cecilia#7971#8888",
      purpose: "Implement Track 1",
      status: "idle" as const,
      createdAt: "2026-12-25T00:00:00.000Z",
      dmChannelId: "ch_sidechat_1",
      dmChannelRef: "/.dm/gus#1813/#42",
      origin: "bot" as const,
    };
    expect(HostAgentCloneSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });

  it("strictly validates SidechatAttachCommandSchema inside HostCommandSchema", () => {
    const ownerOrigin = {
      type: "sidechat.attach" as const,
      botId: "bot-1",
      channelId: "ch-sc-1",
      channelRef: "/.dm/Alice#0001/#2",
      title: "Deploy Audit",
      origin: "owner" as const,
    };
    expect(SidechatAttachCommandSchema.parse(ownerOrigin)).toEqual(ownerOrigin);
    expect(HostCommandSchema.parse(ownerOrigin)).toEqual(ownerOrigin);

    const botOrigin = { ...ownerOrigin, cloneId: "c_abcdef0123456789", origin: "bot" as const };
    expect(SidechatAttachCommandSchema.parse(botOrigin)).toEqual(botOrigin);

    expect(SidechatAttachCommandSchema.safeParse({ ...ownerOrigin, cloneHandle: "x" }).success).toBe(false);
    expect(SidechatAttachCommandSchema.safeParse({ ...ownerOrigin, title: "" }).success).toBe(false);
  });

  it("validates BotSidechatCreateRequestSchema and CommunityAgentInboxPullRequestSchema.channelId", () => {
    expect(BotSidechatCreateRequestSchema.parse({})).toEqual({});
    expect(
      BotSidechatCreateRequestSchema.parse({ cloneId: "c_1234", title: "Review PR" }),
    ).toEqual({ cloneId: "c_1234", title: "Review PR" });
    expect(BotSidechatCreateRequestSchema.safeParse({ cloneHandle: "bad" }).success).toBe(false);

    expect(CommunityAgentInboxPullRequestSchema.parse({ channelId: "ch-sc-1", ackPulled: true })).toEqual({
      channelId: "ch-sc-1",
      ackPulled: true,
    });
  });

  it("formats and parses canonical DM child thread refs (/.dm/<peer>/#N)", () => {
    const ref = formatCanonicalRef({ type: "thread", peerSegment: "Alice#0001", rootSeq: 42 });
    expect(ref).toBe("/.dm/Alice#0001/#42");
    expect(parseRef(ref!)).toEqual({ server: ".dm", channel: "Alice#0001", threadRootSeq: 42 });

    const msgRef = formatCanonicalRef({
      type: "thread",
      peerSegment: "Alice#0001",
      rootSeq: 42,
      seq: 7,
    });
    expect(msgRef).toBe("/.dm/Alice#0001/#42#7");
    expect(parseRef(msgRef!)).toEqual({
      server: ".dm",
      channel: "Alice#0001",
      threadRootSeq: 42,
      seq: 7,
    });
  });
});

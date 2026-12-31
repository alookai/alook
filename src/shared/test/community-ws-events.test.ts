import { describe, it, expect } from "vitest";
import {
  CommunityWsEventSchema,
  isCommunityEventType,
  isValidCommunityUserTarget,
  utf8ByteLength,
  WS_EVENTS,
} from "../src/community/ws-events";
import type {
  CommunityChannelDelete,
  CommunityMachineCreated,
  CommunityMachineUpdated,
} from "../src/community/ws-events";
import type { CommunityMachineSummary } from "../src/schemas";

describe("CommunityChannelDelete post-unit address contract", () => {
  it("accepts canonical post identity while preserving current top-level addressing", () => {
    const canonical: CommunityChannelDelete = {
      type: "community:channel.delete",
      serverId: "server_1",
      channelId: "child_1",
      parentChannelId: "forum_1",
      parentMessageId: "opener_1",
    };
    expect(CommunityWsEventSchema.parse(canonical)).toEqual(canonical);
    expect(CommunityWsEventSchema.safeParse({
      type: "community:channel.delete",
      serverId: "server_1",
      channelId: "channel_1",
    }).success).toBe(true);
  });

  it("keeps the frame strict", () => {
    expect(CommunityWsEventSchema.safeParse({
      type: "community:channel.delete",
      serverId: "server_1",
      channelId: "child_1",
      parentChannelId: "forum_1",
      parentMessageId: 42,
    }).success).toBe(false);
    for (const parentChannelId of [undefined, null, ""]) {
      expect(CommunityWsEventSchema.safeParse({
        type: "community:channel.delete",
        serverId: "server_1",
        channelId: "child_1",
        ...(parentChannelId !== undefined ? { parentChannelId } : {}),
        parentMessageId: "opener_1",
      }).success).toBe(false);
    }
    expect(CommunityWsEventSchema.safeParse({
      type: "community:channel.delete",
      serverId: "server_1",
      channelId: "child_1",
      parentChannelId: "forum_1",
    }).success).toBe(true);
  });
});

describe("isCommunityEventType", () => {
  it("accepts every exact event declared by WS_EVENTS", () => {
    expect(Object.values(WS_EVENTS)).toHaveLength(64);
    for (const type of Object.values(WS_EVENTS)) {
      expect(isCommunityEventType(type)).toBe(true);
    }
  });

  it("rejects unknown, approximate, and non-community event names", () => {
    expect(isCommunityEventType("community:unknown")).toBe(false);
    expect(isCommunityEventType("community:message.edited")).toBe(false);
    expect(isCommunityEventType("community:message.create.extra")).toBe(false);
    expect(isCommunityEventType("foo:bar")).toBe(false);
    expect(isCommunityEventType("runtime.status")).toBe(false);
  });
});

describe("CommunityMachineSummary.availableRuntimes", () => {
  it("is typed and JSON-serializable on machine.created", () => {
    const summary: CommunityMachineSummary = {
      id: "cm_1",
      hostname: "host",
      displayName: "host",
      platform: "darwin",
      arch: "arm64",
      osRelease: "23",
      daemonVersion: "0.1.0",
      lastSeenAt: null,
      status: "offline",
      availableRuntimes: [{ id: "claude", version: "1.0.0", status: "healthy" }, { id: "codex", status: "healthy" }],
      createdAt: "t",
      updatedAt: "t",
    };
    const event: CommunityMachineCreated = {
      type: "community:machine.created",
      machine: summary,
      tokenId: "cmt_x",
    };
    const round = JSON.parse(JSON.stringify(event)) as CommunityMachineCreated;
    expect(round.machine.availableRuntimes).toEqual([
      { id: "claude", version: "1.0.0", status: "healthy" },
      { id: "codex", status: "healthy" },
    ]);
  });

  it("carries availableRuntimes on machine.updated", () => {
    const updated: CommunityMachineUpdated = {
      type: "community:machine.updated",
      machine: {
        id: "cm_1",
        hostname: "host",
        displayName: "host",
        platform: "darwin",
        arch: "arm64",
        osRelease: "23",
        daemonVersion: "0.1.0",
        lastSeenAt: null,
        status: "offline",
        availableRuntimes: [{ id: "claude", status: "healthy" }],
        createdAt: "t",
        updatedAt: "t",
      },
    };
    expect(updated.machine.availableRuntimes).toHaveLength(1);
  });
});

describe("utf8ByteLength and isValidCommunityUserTarget", () => {
  it("matches TextEncoder byte lengths across ASCII, multi-byte UTF-8, surrogate pairs, and lone surrogates", () => {
    const encoder = new TextEncoder();
    const cases = [
      "",
      "usr_abc123",
      "caf\u00e9 na\u00efve r\u00e9sum\u00e9",
      "\u4f60\u597d\u4e16\u754c\u3053\u3093\u306b\u3061\u306f",
      "\ud83d\ude80\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67\u200d\ud83d\udc66\ud83c\udf89",
      "\ud800",
      "\udc00",
      "a\ud800b\udc00c",
      "\udc00\ud800",
      "mix-\u00e9-\u6c49-\ud83d\ude80-\ud83d",
    ];
    for (const sample of cases) {
      expect(utf8ByteLength(sample), JSON.stringify(sample)).toBe(encoder.encode(sample).byteLength);
    }
  });

  it("enforces well-formed Unicode and 128-byte UTF-8 target bounds", () => {
    expect(isValidCommunityUserTarget("")).toBe(false);
    expect(isValidCommunityUserTarget("a".repeat(128))).toBe(true);
    expect(isValidCommunityUserTarget("a".repeat(129))).toBe(false);
    expect(isValidCommunityUserTarget("\u00e9".repeat(64))).toBe(true);
    expect(isValidCommunityUserTarget("\u00e9".repeat(65))).toBe(false);
    expect(isValidCommunityUserTarget("\u6c49".repeat(42))).toBe(true);
    expect(isValidCommunityUserTarget("\u6c49".repeat(43))).toBe(false);
    expect(isValidCommunityUserTarget("\ud83d\ude80".repeat(32))).toBe(true);
    expect(isValidCommunityUserTarget("\ud83d\ude80".repeat(33))).toBe(false);
    expect(isValidCommunityUserTarget("bad\ud800id")).toBe(false);
    expect(isValidCommunityUserTarget("bad\udc00id")).toBe(false);
    expect(isValidCommunityUserTarget("bad\ud800")).toBe(false);
  });
});

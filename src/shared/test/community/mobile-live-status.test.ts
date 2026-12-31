import { describe, expect, it } from "vitest";
import {
  LIVE_STATUS_MAX_BYTES,
  LIVE_STATUS_MAX_ITEMS,
  LIVE_STATUS_MAX_LIVE_BOTS,
  LIVE_STATUS_MAX_SUBTITLE_CHARS,
  LIVE_STATUS_MAX_TITLE_CHARS,
  buildLiveStatusSnapshot,
  formatLiveStatusRowCopy,
  hashLiveStatusSnapshot,
  isValidLiveStatusAvatarUrl,
  isValidLiveStatusDeepLink,
  parseLiveStatusSnapshot,
  resolveLiveStatusPhase,
  resolveLiveStatusTasksGlyphState,
  sanitizeLiveStatusText,
  serializeLiveStatusSnapshot,
  utf8ByteLength,
  type LiveStatusBotV1,
  type LiveStatusRowV1,
} from "../../src/community/mobile-live-status";

function sampleRow(overrides: Partial<LiveStatusRowV1> = {}): LiveStatusRowV1 {
  return {
    kind: "needs_you",
    title: "Approve deploy",
    subtitle: "#release · Alli",
    deepLink: "/c/channels/srv_1/ch_1?seq=42",
    accent: "amber",
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function sampleBot(overrides: Partial<LiveStatusBotV1> = {}): LiveStatusBotV1 {
  return {
    id: "bot_alli",
    name: "Alli",
    avatarUrl: "/api/community/users/bot_alli/avatar?v=2",
    ...overrides,
  };
}

describe("mobile live status projection contract", () => {
  it("resolves auto-dismiss phase centrally and excludes hold tasks", () => {
    expect(resolveLiveStatusPhase({ liveCount: 0, tasksCount: 0, needsYouCount: 0 })).toBe("ended");
    expect(resolveLiveStatusPhase({ liveCount: 1, tasksCount: 0, needsYouCount: 0 })).toBe("active");
    expect(resolveLiveStatusPhase({ liveCount: 0, tasksCount: 1, needsYouCount: 0 })).toBe("active");
    expect(resolveLiveStatusPhase({ liveCount: 0, tasksCount: 1, needsYouCount: 1 })).toBe("active");

    const holdOnly = buildLiveStatusSnapshot({
      revision: 3,
      updatedAtMs: 1_700_000_000_100,
      liveCount: 0,
      activeTasksCount: 0,
      needsYouCount: 0,
      holdTasksCount: 4,
      liveBots: [sampleBot()],
      items: [sampleRow()],
    });
    expect(holdOnly).toEqual({
      version: 1,
      revision: 3,
      updatedAtMs: 1_700_000_000_100,
      liveCount: 0,
      tasksCount: 0,
      needsYouCount: 0,
      tasksGlyphState: "idle",
      phase: "ended",
      liveBots: [],
      items: [],
    });

    // Live=0 && Needs you > 0 stays active with amber glyph cue and empty liveBots.
    const needsYouOnly = buildLiveStatusSnapshot({
      revision: 4,
      updatedAtMs: 1_700_000_000_200,
      liveCount: 0,
      activeTasksCount: 0,
      needsYouCount: 1,
      liveBots: [sampleBot()],
      items: [sampleRow()],
    });
    expect(needsYouOnly.phase).toBe("active");
    expect(needsYouOnly.tasksGlyphState).toBe("blocked_by_you");
    expect(needsYouOnly.liveBots).toEqual([]);
    expect(needsYouOnly.items).toHaveLength(1);
    expect(parseLiveStatusSnapshot(serializeLiveStatusSnapshot(needsYouOnly))).toEqual(needsYouOnly);
  });

  it("derives tasks glyph state with blocked_by_you > running > blocked > idle priority", () => {
    expect(
      resolveLiveStatusTasksGlyphState({ blockedByYouCount: 1, runningCount: 2, blockedOtherCount: 1 }),
    ).toBe("blocked_by_you");
    expect(
      resolveLiveStatusTasksGlyphState({ blockedByYouCount: 0, runningCount: 1, blockedOtherCount: 2 }),
    ).toBe("running");
    expect(
      resolveLiveStatusTasksGlyphState({ blockedByYouCount: 0, runningCount: 0, blockedOtherCount: 2 }),
    ).toBe("blocked");
    expect(
      resolveLiveStatusTasksGlyphState({ blockedByYouCount: 0, runningCount: 0, blockedOtherCount: 0 }),
    ).toBe("idle");
  });

  it("sanitizes #NNNN discriminators, control/bidi chars, and clips titles/subtitles safely", () => {
    expect(sanitizeLiveStatusText("  @Alice#1234\u202E\n\tneeds   review  ", 48)).toBe("@Alice needs review");
    const clipped = sanitizeLiveStatusText("a".repeat(80), LIVE_STATUS_MAX_TITLE_CHARS);
    expect(Array.from(clipped).length).toBe(LIVE_STATUS_MAX_TITLE_CHARS);
    expect(clipped.endsWith("…")).toBe(true);
    expect(sanitizeLiveStatusText("   \u0000  ", 12)).toBe("");

    // Concise Bot + progress formatter: bot attribution in title, sanitized note or locked fallback.
    expect(
      formatLiveStatusRowCopy({
        kind: "needs_you",
        botNames: ["Alli#1234"],
        note: null,
      }),
    ).toEqual({ title: "Alli", subtitle: "Review ready" });

    expect(
      formatLiveStatusRowCopy({
        kind: "needs_you",
        botNames: ["Alli#1234", "alli#9999", "Cecilia#5678"],
        note: "Waiting on you",
      }),
    ).toEqual({ title: "Alli +1", subtitle: "Review ready" });

    expect(
      formatLiveStatusRowCopy({
        kind: "blocked",
        botNames: ["Milo"],
        note: "",
      }),
    ).toEqual({ title: "Milo", subtitle: "Blocked" });

    expect(
      formatLiveStatusRowCopy({
        kind: "running",
        botNames: [],
        note: "Check [build log](https://example.com/run/1) **now** and verify android shade output",
      }),
    ).toEqual({ title: "Alook", subtitle: "Check build log now and verify…" });

    // Linear-time markdown link stripping: http, mailto, malformed links, and 20k-char ReDoS probes.
    expect(
      formatLiveStatusRowCopy({
        kind: "running",
        botNames: ["Alli"],
        note: "Ping [ops](mailto:ops@example.com) or [docs](http://example.com/a)",
      }),
    ).toEqual({ title: "Alli", subtitle: "Ping ops or docs" });
    expect(
      formatLiveStatusRowCopy({
        kind: "running",
        botNames: ["Alli"],
        note: "[broken](https://a.co b) [empty](https://) [unclosed](https://a.co",
      }),
    ).toEqual({ title: "Alli", subtitle: "[broken]( b) [empty]( [unclosed](" });
    expect(
      formatLiveStatusRowCopy({
        kind: "running",
        botNames: ["Alli"],
        note: "a\n[ok](https://example.com/x) [rel](/c/me)",
      }),
    ).toEqual({ title: "Alli", subtitle: "a ok [rel](/c/me)" });
    const startMs = Date.now();
    const redosOut = formatLiveStatusRowCopy({
      kind: "running",
      botNames: ["Alli"],
      note: `${"[a".repeat(10_000)}](https://example.com/x) ${"[b".repeat(10_000)}`,
    });
    expect(Date.now() - startMs).toBeLessThan(200);
    expect(redosOut.title).toBe("Alli");
    expect(redosOut.subtitle.length).toBeLessThanOrEqual(LIVE_STATUS_MAX_SUBTITLE_CHARS);

    expect(
      formatLiveStatusRowCopy({
        kind: "running",
        botNames: ["Alli"],
        note: null,
      }),
    ).toEqual({ title: "Alli", subtitle: "Working" });

    expect(
      formatLiveStatusRowCopy({
        kind: "live_bot",
        botNames: ["Alli#1234"],
        activeSessions: 1,
      }),
    ).toEqual({ title: "Alli", subtitle: "Live" });

    expect(
      formatLiveStatusRowCopy({
        kind: "live_bot",
        botNames: ["Alli#1234"],
        activeSessions: 3,
      }),
    ).toEqual({ title: "Alli", subtitle: "3 active" });
  });

  it("validates canonical Alook deep-link and user-scoped avatar URLs fail-closed", () => {
    expect(isValidLiveStatusDeepLink("/c/me/bots")).toBe(true);
    expect(isValidLiveStatusDeepLink("/c/me?panel=tasks")).toBe(true);
    expect(isValidLiveStatusDeepLink("/c/me/dm_123")).toBe(true);
    expect(isValidLiveStatusDeepLink("/c/me/dm_123?seq=9")).toBe(true);
    expect(isValidLiveStatusDeepLink("/c/channels/srv_1/ch_2?seq=15")).toBe(true);

    for (const bad of [
      "",
      "https://alook.ai/c/me/bots",
      "//evil.example/c/me/bots",
      "/c/me/../admin",
      "/c/me",
      "/c/me?panel=unknown",
      "/c/me?panel=tasks&extra=1",
      "/c/me?panel=tasks|pipe",
      "/c/me?panel=tasks#frag",
      "/c/channels/srv_1/ch_2?seq=0",
      "/c/channels/srv_1/ch_2?msg=raw",
      "/settings",
      `/c/me/${"a".repeat(301)}`,
    ]) {
      expect(isValidLiveStatusDeepLink(bad)).toBe(false);
    }

    expect(isValidLiveStatusAvatarUrl("/api/community/users/usr_1/avatar")).toBe(true);
    expect(isValidLiveStatusAvatarUrl("/api/community/users/bot_alli/avatar?v=7")).toBe(true);

    for (const badAvatar of [
      "",
      "/api/community/bots/bot_alli/avatar",
      "/api/community/bots/bot_alli/avatar?v=1",
      "https://cdn.example/avatar.png",
      "/api/community/users/usr_1/avatar?v=0",
      "/api/community/users/../bots/avatar",
      `/api/community/users/${"u".repeat(160)}/avatar`,
    ]) {
      expect(isValidLiveStatusAvatarUrl(badAvatar)).toBe(false);
    }
  });

  it("bounds liveBots to 4 deduplicated Hide-My-Bots-safe entries for avatar stacks and +N overflow", () => {
    const built = buildLiveStatusSnapshot({
      revision: 5,
      updatedAtMs: 1_700_000_000_300,
      liveCount: 6,
      activeTasksCount: 0,
      needsYouCount: 0,
      liveBots: [
        sampleBot({ id: "bot_1", name: "Alli#1234", avatarUrl: "/api/community/users/bot_1/avatar?v=3" }),
        sampleBot({ id: "bot_1", name: "Duplicate", avatarUrl: "/api/community/users/bot_1/avatar?v=4" }),
        sampleBot({ id: "bot_2", name: "Cecilia#9876", avatarUrl: "/api/community/bots/bot_2/avatar" }),
        sampleBot({ id: "bot_3", name: "Milo", avatarUrl: undefined }),
        sampleBot({ id: "bot_4", name: "Nova", avatarUrl: "/api/community/users/bot_4/avatar?v=2" }),
        sampleBot({ id: "bot_5", name: "Overflow" }),
        sampleBot({ id: "bad/id", name: "Invalid" }),
      ],
      items: [
        sampleRow({
          kind: "live_bot",
          title: "Alli",
          subtitle: "claude-opus",
          deepLink: "/c/me/bots",
          accent: "green",
        }),
      ],
    });

    expect(built.liveCount).toBe(6);
    expect(built.liveBots).toHaveLength(LIVE_STATUS_MAX_LIVE_BOTS);
    expect(built.liveCount - built.liveBots.length).toBe(2);
    expect(built.liveBots).toEqual([
      { id: "bot_1", name: "Alli", avatarUrl: "/api/community/users/bot_1/avatar?v=3" },
      // Bot-scoped avatar URL stripped fail-closed to protect Hide My Bots
      { id: "bot_2", name: "Cecilia" },
      { id: "bot_3", name: "Milo" },
      { id: "bot_4", name: "Nova", avatarUrl: "/api/community/users/bot_4/avatar?v=2" },
    ]);
    expect(parseLiveStatusSnapshot(serializeLiveStatusSnapshot(built))).toEqual(built);

    // liveBots length never exceeds liveCount so liveCount - liveBots.length is never negative.
    const singleLive = buildLiveStatusSnapshot({
      revision: 6,
      updatedAtMs: 1_700_000_000_400,
      liveCount: 1,
      activeTasksCount: 0,
      needsYouCount: 0,
      liveBots: [sampleBot({ id: "bot_1" }), sampleBot({ id: "bot_2", name: "Cecilia" })],
    });
    expect(singleLive.liveBots).toHaveLength(1);
  });

  it("enforces zero mixed rows invariant in both builder and parser", () => {
    // When tasksCount > 0 || needsYouCount > 0: items are 100% pure Tasks rows,
    // with needs_you pinned above task and live_bot rows dropped.
    const tasksMode = buildLiveStatusSnapshot({
      revision: 7,
      updatedAtMs: 1_700_000_000_500,
      liveCount: 2,
      activeTasksCount: 2,
      needsYouCount: 1,
      blockedOtherCount: 1,
      liveBots: [
        sampleBot({ id: "bot_1", name: "Alli" }),
        sampleBot({ id: "bot_2", name: "Cecilia", avatarUrl: "/api/community/users/bot_2/avatar" }),
      ],
      items: [
        sampleRow({
          kind: "live_bot",
          title: "Alli",
          subtitle: "Running",
          deepLink: "/c/me/bots",
          accent: "green",
        }),
        sampleRow({
          kind: "task",
          title: "Build release",
          subtitle: "#release · Cecilia",
          deepLink: "/c/channels/srv_1/ch_2",
          accent: "green",
        }),
        sampleRow({
          kind: "needs_you",
          title: "Approve deploy for @Alli#1234",
          subtitle: "#release · Alli#5678",
          accent: "amber",
        }),
        sampleRow({ kind: "task", title: "Third overflow task", deepLink: "/c/me/dm_9", accent: "neutral" }),
        sampleRow({ kind: "task", title: "Invalid link", deepLink: "https://evil.test", accent: "neutral" }),
      ],
    });

    expect(tasksMode.tasksCount).toBe(3);
    expect(tasksMode.tasksGlyphState).toBe("blocked_by_you");
    expect(tasksMode.phase).toBe("active");
    expect(tasksMode.items).toHaveLength(LIVE_STATUS_MAX_ITEMS);
    expect(tasksMode.items.map((item) => item.kind)).toEqual(["needs_you", "task"]);
    expect(tasksMode.items[0]?.title).toBe("Approve deploy for @Alli");
    expect(tasksMode.items[0]?.subtitle).toBe("#release · Alli");
    expect(parseLiveStatusSnapshot(serializeLiveStatusSnapshot(tasksMode))).toEqual(tasksMode);

    // When liveCount > 0 && tasksCount === 0 && needsYouCount === 0: items are 100% live_bot rows.
    const liveOnlyMode = buildLiveStatusSnapshot({
      revision: 8,
      updatedAtMs: 1_700_000_000_600,
      liveCount: 2,
      activeTasksCount: 0,
      needsYouCount: 0,
      liveBots: [sampleBot({ id: "bot_1", name: "Alli" }), sampleBot({ id: "bot_2", name: "Cecilia" })],
      items: [
        sampleRow({ kind: "needs_you", title: "Stale task row", accent: "amber" }),
        sampleRow({
          kind: "live_bot",
          title: "Alli",
          subtitle: "Editing spec",
          deepLink: "/c/me/bots",
          accent: "green",
        }),
        sampleRow({
          kind: "live_bot",
          title: "Cecilia",
          subtitle: "Running tests",
          deepLink: "/c/me/bots",
          accent: "green",
        }),
      ],
    });

    expect(liveOnlyMode.items.map((item) => item.kind)).toEqual(["live_bot", "live_bot"]);
    expect(parseLiveStatusSnapshot(serializeLiveStatusSnapshot(liveOnlyMode))).toEqual(liveOnlyMode);

    // Parser rejects mixed rows and out-of-order task rows.
    expect(
      parseLiveStatusSnapshot({
        ...tasksMode,
        items: [
          sampleRow({ kind: "needs_you", accent: "amber" }),
          sampleRow({ kind: "live_bot", title: "Alli", deepLink: "/c/me/bots", accent: "green" }),
        ],
      }),
    ).toBeNull();
    expect(
      parseLiveStatusSnapshot({
        ...tasksMode,
        items: [
          sampleRow({ kind: "task", title: "Task first", accent: "green" }),
          sampleRow({ kind: "needs_you", title: "Needs you second", accent: "amber" }),
        ],
      }),
    ).toBeNull();
    expect(
      parseLiveStatusSnapshot({
        ...liveOnlyMode,
        items: [
          sampleRow({ kind: "live_bot", title: "Alli", deepLink: "/c/me/bots", accent: "green" }),
          sampleRow({ kind: "task", title: "Unexpected task", accent: "green" }),
        ],
      }),
    ).toBeNull();
  });

  it("enforces the 1.5 KiB byte budget even with max multibyte CJK/emoji strings and 4 liveBots", () => {
    const heavy = buildLiveStatusSnapshot({
      revision: 9,
      updatedAtMs: 1_700_000_000_999,
      liveCount: 12,
      activeTasksCount: 5,
      needsYouCount: 2,
      liveBots: [
        sampleBot({
          id: "b".repeat(120),
          name: "🤖".repeat(32),
          avatarUrl: `/api/community/users/${"b".repeat(120)}/avatar?v=99`,
        }),
        sampleBot({
          id: "c".repeat(120),
          name: "🧠".repeat(32),
          avatarUrl: `/api/community/users/${"c".repeat(120)}/avatar?v=99`,
        }),
        sampleBot({
          id: "d".repeat(120),
          name: "⚡".repeat(32),
          avatarUrl: `/api/community/users/${"d".repeat(120)}/avatar?v=99`,
        }),
        sampleBot({
          id: "e".repeat(120),
          name: "✨".repeat(32),
          avatarUrl: `/api/community/users/${"e".repeat(120)}/avatar?v=99`,
        }),
      ],
      items: [
        sampleRow({
          title: "🚀".repeat(LIVE_STATUS_MAX_TITLE_CHARS),
          // cjk-fixture
          subtitle: "漢".repeat(LIVE_STATUS_MAX_SUBTITLE_CHARS),
          deepLink: `/c/channels/${"s".repeat(120)}/${"c".repeat(120)}?seq=999999`,
        }),
        sampleRow({
          title: "🔥".repeat(LIVE_STATUS_MAX_TITLE_CHARS),
          // cjk-fixture
          subtitle: "字".repeat(LIVE_STATUS_MAX_SUBTITLE_CHARS),
          deepLink: `/c/channels/${"t".repeat(120)}/${"d".repeat(120)}?seq=888888`,
        }),
      ],
    });
    const wire = serializeLiveStatusSnapshot(heavy);
    expect(utf8ByteLength(wire)).toBeLessThanOrEqual(LIVE_STATUS_MAX_BYTES);
    expect(parseLiveStatusSnapshot(wire)).toEqual(heavy);
  });

  it("computes deterministic content hashes ignoring volatile revision/updatedAtMs and reflecting liveBots", () => {
    const a = buildLiveStatusSnapshot({
      revision: 1,
      updatedAtMs: 1_700_000_001_000,
      liveCount: 2,
      activeTasksCount: 1,
      needsYouCount: 1,
      liveBots: [sampleBot({ id: "bot_1", name: "Alli" })],
      items: [sampleRow({ updatedAtMs: 1_700_000_001_000 })],
    });
    const b = buildLiveStatusSnapshot({
      revision: 99,
      updatedAtMs: 1_700_000_999_000,
      liveCount: 2,
      activeTasksCount: 1,
      needsYouCount: 1,
      liveBots: [sampleBot({ id: "bot_1", name: "Alli" })],
      items: [sampleRow({ updatedAtMs: 1_700_000_999_000 })],
    });
    const c = buildLiveStatusSnapshot({
      revision: 99,
      updatedAtMs: 1_700_000_999_000,
      liveCount: 2,
      activeTasksCount: 1,
      needsYouCount: 1,
      liveBots: [sampleBot({ id: "bot_2", name: "Cecilia" })],
      items: [sampleRow({ updatedAtMs: 1_700_000_999_000 })],
    });
    expect(hashLiveStatusSnapshot(a)).toBe(hashLiveStatusSnapshot(b));
    expect(hashLiveStatusSnapshot(a)).not.toBe(hashLiveStatusSnapshot(c));
    expect(hashLiveStatusSnapshot(a)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("rejects malformed, inconsistent, Hide-My-Bots-leaking, or oversized live status payloads", () => {
    const valid = buildLiveStatusSnapshot({
      revision: 2,
      updatedAtMs: 1_700_000_000_000,
      liveCount: 1,
      activeTasksCount: 1,
      needsYouCount: 0,
      liveBots: [sampleBot({ id: "bot_1", name: "Alli" })],
      items: [sampleRow({ kind: "task", accent: "green" })],
    });

    for (const invalid of [
      "not-json",
      "{".repeat(LIVE_STATUS_MAX_BYTES + 1),
      null,
      [],
      { ...valid, version: 2 },
      { ...valid, extra: true },
      { ...valid, revision: 0 },
      { ...valid, liveCount: -1 },
      { ...valid, needsYouCount: 5, tasksCount: 1 },
      { ...valid, phase: "ended" },
      { ...valid, liveCount: 0, tasksCount: 0, needsYouCount: 0, phase: "ended", liveBots: [], items: [sampleRow()] },
      { ...valid, liveCount: 0, tasksCount: 0, needsYouCount: 0, phase: "ended", liveBots: [sampleBot()], items: [] },
      { ...valid, liveCount: 1, liveBots: [sampleBot({ id: "b1" }), sampleBot({ id: "b2" })] },
      {
        ...valid,
        liveCount: 5,
        liveBots: [
          sampleBot({ id: "b1" }),
          sampleBot({ id: "b2" }),
          sampleBot({ id: "b3" }),
          sampleBot({ id: "b4" }),
          sampleBot({ id: "b5" }),
        ],
      },
      { ...valid, liveCount: 2, liveBots: [sampleBot({ id: "b1" }), sampleBot({ id: "b1" })] },
      { ...valid, liveBots: [{ id: "b1", name: "Alli#1234" }] },
      { ...valid, liveBots: [{ id: "b1", name: "Alli", avatarUrl: "/api/community/bots/b1/avatar" }] },
      { ...valid, liveBots: [{ id: "b1", name: "Alli", extra: 1 }] },
      { ...valid, tasksGlyphState: "unknown" },
      { ...valid, items: [sampleRow({ kind: "task" }), sampleRow({ kind: "task" }), sampleRow({ kind: "task" })] },
      { ...valid, items: [{ ...sampleRow({ kind: "task" }), deepLink: "javascript:alert(1)" }] },
      { ...valid, items: [{ ...sampleRow({ kind: "task" }), title: "bad\u0000char" }] },
      { ...valid, items: [{ ...sampleRow({ kind: "task" }), title: "Alli#1234" }] },
      { ...valid, items: [{ ...sampleRow({ kind: "task" }), title: "" }] },
      { ...valid, items: [{ ...sampleRow(), kind: "other" }] },
    ]) {
      expect(parseLiveStatusSnapshot(invalid)).toBeNull();
    }
  });
});

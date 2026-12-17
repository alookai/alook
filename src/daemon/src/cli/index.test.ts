import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockDaemonStart = vi.hoisted(() => vi.fn(async () => {}));
const mockDaemonStartById = vi.hoisted(() => vi.fn(async () => {}));
const mockDaemonReconnect = vi.hoisted(() => vi.fn(async () => {}));
const mockSavedDaemonMachineIds = vi.hoisted(() => vi.fn(() => ["cm_saved_machine"]));
const mockDaemonList = vi.hoisted(() => vi.fn(() => [{ id: "cm_saved_machine", pid: 42, alive: true, agents: 1, running: 0, lastActiveMs: 1 }]));
const mockDaemonRunFromIpc = vi.hoisted(() => vi.fn(async () => new Promise<never>(() => {})));
const mockDaemonRefreshFromIpc = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./daemon-start", async (importOriginal) => ({
  ...await importOriginal<typeof import("./daemon-start")>(),
  daemonStart: mockDaemonStart,
  daemonStartById: mockDaemonStartById,
  daemonReconnect: mockDaemonReconnect,
  daemonList: mockDaemonList,
  daemonRunFromIpc: mockDaemonRunFromIpc,
}));
vi.mock("./daemon-state.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./daemon-state.js")>(),
  savedDaemonMachineIds: mockSavedDaemonMachineIds,
}));
vi.mock("./daemon-refresh.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./daemon-refresh.js")>(),
  daemonRefreshFromIpc: mockDaemonRefreshFromIpc,
}));
import { main, setApiForTesting, setLocalPageCoverCapturerForTesting, decodeTextEscapes, type CliInputStream } from "./index";
import { setLocalSlidesCoverCapturerForTesting } from "./cli-page-commands";
import type { ServerApi } from "../server/contract";
import { MAX_ICON_SOURCE_FILE_SIZE_BYTES } from "@alook/shared/constants/community";
import { MESSAGE_SEND_STDIN_POLICY } from "../drivers/system-prompt";

/** Capture exactly the JSON object the CLI prints to stdout. */
function captureStdout(): { lines: () => string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  return { lines: () => lines, restore: () => spy.mockRestore() };
}

function parseEnvelope(lines: string[]): Record<string, unknown> {
  expect(lines.length).toBe(1); // exactly one JSON object
  return JSON.parse(lines[0]);
}

function testStdin(text: string, isTTY = false): CliInputStream {
  const input = Readable.from([Buffer.from(text, "utf8")]) as CliInputStream;
  Object.defineProperty(input, "isTTY", { value: isTTY });
  return input;
}

function mainWithStdin(argv: string[], text = "hi", isTTY = false): Promise<number> {
  return main(argv, { stdin: testStdin(text, isTTY) });
}

/** Minimal ServerApi stub; override per test. */
function stubApi(over: Partial<ServerApi> = {}): ServerApi {
  return {
    listServers: async () => ({ servers: [] }),
    listChannels: async () => ({ groups: [] }),
    channelMember: async () => ({ visibility: "public", hint: "" }),
    leaveChannel: async (req) => ({ left: req.channel, scope: "channel" }),
    renameChannel: async (req) => ({ channel: req.channel, name: req.name }),
    inboxPull: async () => ({ messages: [], hasMore: false, markedCount: 0 }),
    inboxSnapshot: async () => ({ rows: [], pendingChannels: 0, pendingMessages: 0 }),
    ack: async (req) => ({ ok: true, applied: req.cursors, failed: [] }),
    send: async () => ({ state: "sent", message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" } }),
    read: async () => ({ items: [], hasMore: false }),
    resolve: async () => null,
    listMembers: async () => ({ members: [], hasMore: false }),
    joinServer: async () => ({ server: { handle: "s#0042" } }),
    leaveServer: async (req) => ({ left: req.server, scope: "server" }),
    messagePropertySet: async () => ({ type: "emoji", value: "👍", changed: true }),
    messagePropertyList: async () => ({ capabilities: ["emoji"], properties: [{ type: "emoji", value: [] }] }),
    messagePropertyRemove: async () => ({ type: "emoji", value: "👍", changed: true }),
    listMarks: async () => ({ marked: [] }),
    friendRequest: async () => ({ friendshipId: "fr_1", status: "pending", hint: "Your owner needs to approve this request in DM." }),
    friendRemove: async () => ({ removed: true, friendshipId: "fr_1", username: "Alice#0042", previousStatus: "accepted" }),
    listFriends: async () => ({ accepted: [], pendingOutgoing: [], pendingIncoming: [] }),
    updateProfile: async (req) => ({
      updated: [req.avatar ? "avatar" as const : undefined, req.bio !== undefined ? "bio" as const : undefined]
        .filter((value): value is "avatar" | "bio" => value !== undefined),
      ...(req.bio !== undefined ? { bio: req.bio } : {}),
      ...(req.avatar ? { avatarUrl: "/api/community/bots/agent_test/avatar" } : {}),
    }),
    commit: async (req) => ({ committed: true, no: 0, reset: req.reset }),
    ...over,
  } as ServerApi;
}

let cap: ReturnType<typeof captureStdout>;

it("routes the hidden refresh helper command to its local IPC entry without an API call", async () => {
  mockDaemonRefreshFromIpc.mockClear();
  expect(await main(["daemon", "refresh-run"])).toBe(0);
  expect(mockDaemonRefreshFromIpc).toHaveBeenCalledOnce();
  expect(await main(["daemon", "refresh-run", "--help"])).toBe(1);
  expect(await main(["daemon", "refresh-run", "--unexpected"])).toBe(1);
  mockDaemonRefreshFromIpc.mockRejectedValueOnce(new Error("local helper failed"));
  expect(await main(["daemon", "refresh-run"])).toBe(1);
});

// Env `getApi`/`proxyServerApiFromEnv` reads to build a proxy-routed ServerApi
// when no API is injected. The daemon INJECTS these into every agent's process
// (credential-proxy handoff), so when an agent runs this suite from inside a
// live daemon they leak into the test and make the "no ServerApi available"
// case silently take the proxy branch instead. The test must isolate its own
// preconditions — unset the whole set here (mirror `proxyServerApiFromEnv`; add
// any new `<PREFIX>_` var it reads to this list) and restore after.
const PROXY_ENV_KEYS = ["ALOOK_PROXY_URL", "ALOOK_PROXY_TOKEN_FILE"] as const;
let savedProxyEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  cap = captureStdout();
  mockDaemonStart.mockClear();
  mockDaemonStartById.mockClear();
  mockDaemonReconnect.mockClear();
  mockDaemonRunFromIpc.mockClear();
  mockDaemonList.mockClear();
  mockSavedDaemonMachineIds.mockClear();
  process.env.ALOOK_AGENT_ID = "agent_test";
  savedProxyEnv = {};
  for (const k of PROXY_ENV_KEYS) {
    savedProxyEnv[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  cap.restore();
  setApiForTesting(null);
  delete process.env.ALOOK_AGENT_ID;
  for (const k of PROXY_ENV_KEYS) {
    if (savedProxyEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedProxyEnv[k];
  }
});

describe("daemon command contract", () => {
  it("starts in background by default and forwards foreground explicitly", async () => {
    await main(["daemon", "start", "--machine-key", "cmk_test", "--server-url", "http://server", "--ws-url", "ws://server"]);
    expect(mockDaemonStart).toHaveBeenLastCalledWith(expect.objectContaining({
      machineKey: "cmk_test",
      foreground: false,
    }));
    await main(["daemon", "start", "--foreground", "--machine-key", "cmk_test", "--server-url", "http://server", "--ws-url", "ws://server"]);
    expect(mockDaemonStart).toHaveBeenLastCalledWith(expect.objectContaining({
      machineKey: "cmk_test",
      foreground: true,
    }));
  });

  it("accepts and immediately scrubs ALOOK_MACHINE_KEY on start (--foreground, --id) and reconnect", async () => {
    const prev = process.env.ALOOK_MACHINE_KEY;
    process.env.ALOOK_MACHINE_KEY = "cmt_from_env";
    try {
      await main(["daemon", "start", "--foreground", "--server-url", "http://server", "--ws-url", "ws://server"]);
      expect(mockDaemonStart).toHaveBeenLastCalledWith(expect.objectContaining({
        machineKey: "cmt_from_env",
        foreground: true,
      }));
      expect(process.env.ALOOK_MACHINE_KEY).toBeUndefined();

      process.env.ALOOK_MACHINE_KEY = "cmt_should_scrub_on_id";
      await main(["daemon", "start", "--id", "cm_saved_machine", "--base-dir", "/tmp/alook-daemon"]);
      expect(mockDaemonStartById).toHaveBeenLastCalledWith(expect.objectContaining({ id: "cm_saved_machine" }));
      expect(process.env.ALOOK_MACHINE_KEY).toBeUndefined();

      process.env.ALOOK_MACHINE_KEY = "cmt_reconnect_env";
      await main(["daemon", "reconnect", "--id", "cm_saved_machine", "--base-dir", "/tmp/alook-daemon"]);
      expect(mockDaemonReconnect).toHaveBeenLastCalledWith(expect.objectContaining({
        id: "cm_saved_machine",
        machineKey: "cmt_reconnect_env",
      }));
      expect(process.env.ALOOK_MACHINE_KEY).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.ALOOK_MACHINE_KEY;
      else process.env.ALOOK_MACHINE_KEY = prev;
    }
  });

  it("restarts a paired machine by id without accepting a machine key", async () => {
    await main(["daemon", "start", "--id", "cm_saved_machine", "--base-dir", "/tmp/alook-daemon"]);
    expect(mockDaemonStartById).toHaveBeenCalledWith({
      id: "cm_saved_machine",
      baseDir: "/tmp/alook-daemon",
      foreground: false,
    });
    expect(mockDaemonStart).not.toHaveBeenCalled();
  });

  it("reconnects only with an explicit machine id and cmt token", async () => {
    await main([
      "daemon",
      "reconnect",
      "--id",
      "cm_saved_machine",
      "--machine-key",
      "cmt_reconnect",
      "--base-dir",
      "/tmp/alook-daemon",
    ]);
    expect(mockDaemonReconnect).toHaveBeenCalledWith({
      id: "cm_saved_machine",
      machineKey: "cmt_reconnect",
      baseDir: "/tmp/alook-daemon",
      serverUrl: undefined,
      wsUrl: undefined,
    });
  });

  it("keeps missing and unknown arguments in the canonical Commander parser", async () => {
    await main(["daemon", "start"]);
    expect(parseEnvelope(cap.lines())).toEqual(expect.objectContaining({ error: expect.stringContaining("exactly one") }));
    cap.restore();
    cap = captureStdout();
    await main(["daemon", "start", "--machine-key", "cmk_test", "--id", "cm_saved_machine"]);
    expect(parseEnvelope(cap.lines())).toEqual(expect.objectContaining({ error: expect.stringContaining("exactly one") }));
    cap.restore();
    cap = captureStdout();
    await main(["daemon", "wat"]);
    expect(parseEnvelope(cap.lines())).toEqual(expect.objectContaining({ error: expect.stringContaining("unknown command") }));
  });

  it("lists daemons in a machine-readable envelope when requested", async () => {
    await main(["daemon", "list", "--json", "--base-dir", "/tmp/alook-daemon"]);
    expect(mockDaemonList).toHaveBeenCalledWith({ baseDir: "/tmp/alook-daemon" });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: {
        daemons: [{ id: "cm_saved_machine", pid: 42, alive: true, agents: 1, running: 0, lastActiveMs: 1 }],
      },
    });
  });
});

describe("envelope contract", () => {
  it("prints exactly one JSON object with only `success` on success", async () => {
    setApiForTesting(
      stubApi({
        send: async () => ({
          state: "sent",
          message: { seq: "#7", channel: "/s#0042/general", sender: "@a", content: { text: "hi" }, time: "" },
        }),
      }),
    );
    const code = await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"]);
    const env = parseEnvelope(cap.lines());
    expect(code).toBe(0);
    expect(env).toEqual({
      success: {
        sent: "/s#0042/general#7",
      },
    });
    expect("error" in env).toBe(false);
    expect("hint" in env).toBe(false); // null fields omitted
  });

  it("prints only `error` on failure (with hint when available)", async () => {
    setApiForTesting(stubApi());
    // Property target without a seq → error carries a recovery hint
    await main(["message", "property", "list", "--target", "/s#0042/general"]);
    const env = parseEnvelope(cap.lines());
    expect(typeof env.error).toBe("string");
    expect("success" in env).toBe(false);
    expect("hint" in env).toBe(true);
  });

  it("always exits 0 even on error", async () => {
    setApiForTesting(stubApi());
    const code = await main(["bogus", "command"]);
    expect(code).toBe(0);
    expect(parseEnvelope(cap.lines()).error).toContain("unknown command");
  });

  it("surfaces a readable error when no API is available", async () => {
    // No setApiForTesting + no proxy env → getApi throws a CliError.
    await main(["inbox", "pull"]);
    expect(parseEnvelope(cap.lines()).error).toContain("no ServerApi available");
  });

  it("`-h` prints PLAIN TEXT usage, NOT a JSON envelope", async () => {
    const code = await main(["-h"]);
    expect(code).toBe(0);
    const out = cap.lines().join("");
    // Human usage text — commander's help, not `{"success":{"usage":…}}`.
    expect(out).toContain("Usage:");
    expect(out.trimStart().startsWith("{")).toBe(false); // not JSON
    expect(() => JSON.parse(out)).toThrow(); // definitively not the envelope
  });

  it("a subcommand `-h` is also plain text", async () => {
    await main(["message", "-h"]);
    const out = cap.lines().join("");
    expect(out).toContain("Usage:");
    expect(out.trimStart().startsWith("{")).toBe(false);
    expect(out).not.toMatch(/^\s+post\b/m);
  });

  it("BOUNDARY: normal commands + errors still emit JSON (only -h is text)", async () => {
    // Guard Gus's caveat (#477): the -h→text change must NOT bleed into the
    // JSON output every other command/agent path depends on.
    setApiForTesting(stubApi());
    await main(["bogus", "command"]); // unknownCommand → still JSON
    const env = parseEnvelope(cap.lines()); // parseEnvelope asserts exactly one JSON line
    expect(env.error).toContain("unknown command");
  });
});

describe("CLI ref path validation", () => {
  it.each([
    ["/studio#0042/general/#12/#34"],
    ["/.dm/gusye#1231/#12/#34"],
    ["/.dm/gusye#1231/ignored"],
  ])("rejects malformed send targets before API calls: %s", async (target) => {
    const send = vi.fn();
    setApiForTesting(stubApi({ send }));
    expect(await mainWithStdin(["message", "send", "--target", target, "--stdin"])).toBe(0);
    expect(parseEnvelope(cap.lines()).error).toContain("ref has too many segments");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["history", "member"])("rejects malformed channel %s before API calls", async (command) => {
    const read = vi.fn();
    const channelMember = vi.fn();
    setApiForTesting(stubApi({ read, channelMember }));
    expect(await main(["channel", command, "--channel", "/studio#0042/general/#12/#34"])).toBe(0);
    expect(parseEnvelope(cap.lines()).error).toContain("ref has too many segments");
    expect(read).not.toHaveBeenCalled();
    expect(channelMember).not.toHaveBeenCalled();
  });
});

describe("channel alignment (message send)", () => {
  it("blocked send requires reading new messages before deciding whether to resend", async () => {
    setApiForTesting(
      stubApi({ send: async () => ({ state: "blocked", reason: "unaligned", unreadCount: 3, latestSeq: 12 }) }),
    );
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"]);
    const env = parseEnvelope(cap.lines());
    expect("success" in env).toBe(false);
    expect(env.error).toContain("not aligned");
    expect(env.error).toContain("3 unread");
    expect(env.error).toContain("#12");
    expect(env.error).toContain("inbox pull");
    expect(env.error).toContain("READ the new messages");
    expect(env.error).toContain("before deciding");
    expect(env.error).toContain("resend, adjust, or skip");
  });
});

describe("message send without follow flags & mark-based follow hints", () => {
  const ok = {
    state: "sent" as const,
    message: { seq: "#7", channel: "/s#0042/general/#3", sender: "@a", content: { text: "hi" }, time: "" },
  };

  it("sends cleanly without any follow fields", async () => {
    const send = vi.fn(async () => ok);
    setApiForTesting(stubApi({ send }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general/#3", "--stdin"]);
    expect(send).toHaveBeenCalledWith(expect.not.objectContaining({ follow: expect.anything() }));
    expect(parseEnvelope(cap.lines())).toEqual({
      success: { sent: "/s#0042/general/#3#7" },
    });
  });

  it.each(["--follow", "--unfollow", "--remind-after"])("returns a migration hint if an older session passes removed %s", async (removedFlag) => {
    const send = vi.fn(async () => ok);
    setApiForTesting(stubApi({ send }));
    const args = removedFlag === "--remind-after"
      ? ["message", "send", "--target", "/s#0042/general", removedFlag, "0", "--stdin"]
      : ["message", "send", "--target", "/s#0042/general", removedFlag, "--stdin"];
    await mainWithStdin(args);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain(removedFlag);
    expect(env.hint).toContain("message property set");
    expect(env.hint).toContain('"follow":false');
    expect(send).not.toHaveBeenCalled();
  });

  it("omits --follow, --unfollow, and --remind-after from message send help and documents mark follow in property set help", async () => {
    await main(["message", "send", "-h"]);
    const sendHelp = cap.lines().join("");
    expect(sendHelp).not.toContain("--follow");
    expect(sendHelp).not.toContain("--unfollow");
    expect(sendHelp).not.toContain("--remind-after");

    cap.lines().length = 0;
    await main(["message", "property", "set", "-h"]);
    const propHelp = cap.lines().join("");
    expect(propHelp).toContain('"follow":true|false');
    expect(propHelp).toContain("pause reminders");
    expect(propHelp).toContain("resume reminders");
  });

  it.each([
    { argv: ["-h"], match: /message.*property.*mark.*attachment/s },
    { argv: ["-h"], match: /channel.*list.*history.*member.*leave/s },
    { argv: ["-h"], match: /platform.*machine.*bot.*server.*trigger.*feedback/s },
    { argv: ["-h"], match: /setting.*profile.*notification/s },
    { argv: ["-h"], match: /inbox.*pull/s },
    { argv: ["-h"], match: /server.*list.*member.*join.*leave/s },
    { argv: ["-h"], match: /friend.*request.*list.*remove/s },
    { argv: ["message", "send", "-h"], match: /--stdin.*--ack.*channel not aligned.*Examples:/s },
    { argv: ["message", "property", "-h"], match: /shared across bots.*Examples:/s },
    { argv: ["message", "property", "set", "-h"], match: /"type":"mark".*10\s+KiB/s },
    { argv: ["message", "attachment", "upload", "-h"], match: /25\s+MiB.*reusing/s },
    { argv: ["inbox", "pull", "-h"], match: /channel not aligned.*Never chain/s },
    { argv: ["channel", "history", "-h"], match: /monotonic.*--after.*Examples:/s },
    { argv: ["channel", "member", "-h"], match: /\/\.local\/clones.*private channel/s },
    { argv: ["platform", "bot", "-h"], match: /repeat up to 20.*machineId.*backendId.*reason/s },
    { argv: ["pii", "add", "-h"], match: /pure sync TS default export.*boolean.*return true.*immutable copy/s },
    { argv: ["schedule", "-h"], match: /Home -> Schedule.*--message.*--ack/s },
    { argv: ["schedule", "list", "-h"], match: /62 days.*ackResult/s },
    { argv: ["page", "-h"], match: /preview.*upload.*list.*delete.*@alook-rich-format\.md/s },
    { argv: ["page", "upload", "-h"], match: /16\s+MiB\s+compressed.*32\s+MiB\s+unpacked.*2,000\s+files/s },
    { argv: ["commit", "-h"], match: /10\s+KiB.*--no-reset.*@alook-memory\.md/s },
    { argv: ["clone", "-h"], match: /max 32 active.*@alook-local-clones\.md.*One clone per task/s },
  ])("documents exact JSON schemas, scenarios, limits, and examples in $argv", async ({ argv, match }) => {
    await main(argv);
    expect(cap.lines().join("")).toMatch(match);
  });
});

describe("message send --reply", () => {
  it("strips a leading # from --reply and forwards replyToSeq", async () => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#8", channel: "/s#0042/general", sender: "@a", content: { text: "on it" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "#37"], "on it");
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ replyToSeq: 37 }));
  });

  it("accepts a bare numeric --reply", async () => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#8", channel: "/s#0042/general", sender: "@a", content: { text: "on it" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "37"], "on it");
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ replyToSeq: 37 }));
  });

  it("omits replyToSeq (undefined) when --reply is absent", async () => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#8", channel: "/s#0042/general", sender: "@a", content: { text: "hi" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"]);
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ replyToSeq: undefined }));
  });

  it("rejects a non-numeric --reply with a CliError, never calling send", async () => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#8", channel: "/s#0042/general", sender: "@a", content: { text: "" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "x"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("--reply must be a message seq");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects --reply 0 (not a real seq) with a CliError", async () => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#8", channel: "/s#0042/general", sender: "@a", content: { text: "" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "0"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("--reply must be a message seq");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["/s#0042/general", "/s#0042/general#37", 37],
    ["/s#0042/general/#10", "/s#0042/general/#10#4", 4],
    ["/.dm/gus#1813", "/.dm/gus#1813#26", 26],
  ])("accepts a same-conversation msg_ref in --reply (%s -> %s)", async (target, replyRef, expectedSeq) => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#8", channel: target, sender: "@a", content: { text: "on it" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", target, "--stdin", "--reply", replyRef], "on it");
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: target, replyToSeq: expectedSeq }));
  });

  it("rejects a cross-channel msg_ref in --reply without calling send", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "/s#0042/other#37"],
      "on it",
    );
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("belongs to /s#0042/other, not --target /s#0042/general");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects a channel ref without trailing seq in --reply", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "/s#0042/general"],
      "on it",
    );
    expect(parseEnvelope(cap.lines()).error).toContain("--reply must be a message seq");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["/s#0042/general#42", "/s#0042/general", "#42"],
    ["/s#0042/general/#10#4", "/s#0042/general/#10", "#4"],
    ["/.dm/gus#1813#26", "/.dm/gus#1813", "#26"],
  ])("rejects a msg_ref passed as --target (%s) with an actionable hint", async (badTarget, strippedTarget, seqToken) => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", badTarget, "--stdin"], "hi");
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain(`without trailing ${seqToken}`);
    expect(env.hint).toContain(`--target "${strippedTarget}"`);
    expect(env.hint).toContain(`--reply "${badTarget}"`);
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe("message send --ask", () => {
  it("parses stdin JSON with string option shorthand and forwards question payload", async () => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#9", channel: "/s#0042/general", sender: "@a", content: { text: "@gus#1813" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));
    const payload = JSON.stringify({
      mentions: ["@gus#1813"],
      summary: "Confirm timing",
      questions: [
        {
          header: "Release",
          question: "When should we publish?",
          options: ["Today", { label: "Next week", description: "Hold for next batch", recommended: true }],
        },
      ],
    });
    await mainWithStdin(
      ["message", "send", "--ask", "--target", "/s#0042/general", "--reply", "#4", "--stdin"],
      payload,
    );
    const env = parseEnvelope(cap.lines());
    expect(env.success).toMatchObject({ sent: "/s#0042/general#9" });
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "/s#0042/general",
        content: { text: "" },
        replyToSeq: 4,
        nonce: expect.any(String),
        question: {
          mentions: ["@gus#1813"],
          summary: "Confirm timing",
          questions: [
            {
              header: "Release",
              question: "When should we publish?",
              options: [
                { label: "Today" },
                { label: "Next week", description: "Hold for next batch", recommended: true },
              ],
            },
          ],
        },
      }),
    );
  });

  it("rejects malformed JSON without calling send", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--ask", "--target", "/s#0042/general", "--stdin"],
      "{not json",
    );
    expect(parseEnvelope(cap.lines()).error).toContain("valid UTF-8 JSON");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects missing summary without calling send", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--ask", "--target", "/s#0042/general", "--stdin"],
      JSON.stringify({ questions: [{ question: "Ship today?", options: ["Yes", "No"] }] }),
    );
    expect(parseEnvelope(cap.lines()).error).toContain("summary:");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects whitespace-only summary without calling send", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--ask", "--target", "/s#0042/general", "--stdin"],
      JSON.stringify({ summary: "   ", questions: [{ question: "Ship today?", options: ["Yes", "No"] }] }),
    );
    expect(parseEnvelope(cap.lines()).error).toContain("summary:");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid question schema and --attachment combination without calling send", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--ask", "--target", "/s#0042/general", "--stdin"],
      JSON.stringify({ summary: "Confirm choice", questions: [{ question: "Only one option", options: ["Yes"] }] }),
    );
    expect(parseEnvelope(cap.lines()).error).toContain("invalid decision card payload");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects combining --ask with --attachment before calling send", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--ask", "--target", "/s#0042/general", "--attachment", "att-1", "--stdin"],
      JSON.stringify({ summary: "Confirm ship", questions: [{ question: "Ship?", options: ["Yes", "No"] }] }),
    );
    expect(parseEnvelope(cap.lines()).error).toContain("cannot combine --ask with --attachment");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid UTF-8 raw bytes inside --ask stdin before calling send", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));
    const rawBytes = Buffer.concat([
      Buffer.from('{"questions":[{"question":"Ship '),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('?","options":["Yes","No"]}]}'),
    ]);
    const stdin = Readable.from([rawBytes]) as CliInputStream;

    await main(
      ["message", "send", "--ask", "--target", "/s#0042/general", "--stdin"],
      { stdin },
    );
    expect(parseEnvelope(cap.lines()).error).toContain("valid UTF-8 JSON");
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe("inbox pull", () => {
  it("never partially acks a non-JSON 500 and advances the rich batch once after repair", async () => {
    const ackSpy = vi.fn(async (req: { cursors: Array<{ channel: string; seq: number }> }) => ({
      ok: true, applied: req.cursors, failed: [],
    }));
    const pullSpy = vi.fn()
      .mockRejectedValueOnce(new Error("upstream returned 500 with non-JSON body during inboxPull"))
      .mockResolvedValueOnce({
        messages: [
          {
            seq: "#152",
            channel: "/.dm/Alice#0042",
            sender: "@Alice#0042",
            content: {
              text: "see attached",
              replyTo: { seq: "#147", sender: "@Alice#0042" },
              attachments: [{ id: "att_1", filename: "proof.png", contentType: "image/png", size: 12544 }],
            },
            time: "",
          },
          { seq: "#3", channel: "/Demo#1234/support/#29", sender: "@Bob#0043", content: { text: "thread update" }, time: "" },
          { seq: "#29", channel: "/Demo#1234/support", sender: "@Bob#0043", content: { text: "forum title" }, time: "" },
        ],
        hasMore: false,
        markedCount: 0,
      });
    setApiForTesting(stubApi({ inboxPull: pullSpy, ack: ackSpy }));

    await main(["inbox", "pull"]);
    expect(parseEnvelope(cap.lines()).error).toContain("upstream returned 500 with non-JSON body during inboxPull");
    expect(ackSpy).not.toHaveBeenCalled();

    cap.lines().length = 0;
    await main(["inbox", "pull"]);
    const repaired = parseEnvelope(cap.lines()) as {
      success: { messages: Array<{ msg_ref: string; content: Record<string, unknown> } & Record<string, unknown>> };
    };
    expect(repaired.success.messages[0]).toMatchObject({
      msg_ref: "/.dm/Alice#0042#152",
      content: {
        replyTo: { msg_ref: "/.dm/Alice#0042#147", sender: "@Alice#0042" },
        attachments: [{ id: "att_1", filename: "proof.png" }],
      },
    });
    expect("seq" in repaired.success.messages[0]!).toBe(false);
    expect("channel" in repaired.success.messages[0]!).toBe(false);
    expect(repaired.success.messages[1]?.msg_ref).toBe("/Demo#1234/support/#29#3");
    expect(repaired.success.messages[2]?.msg_ref).toBe("/Demo#1234/support#29");
    expect(ackSpy).toHaveBeenCalledOnce();
    expect(ackSpy).toHaveBeenCalledWith({
      agentId: expect.any(String),
      cursors: [
        { channel: "/.dm/Alice#0042", seq: 152 },
        { channel: "/Demo#1234/support/#29", seq: 3 },
        { channel: "/Demo#1234/support", seq: 29 },
      ],
    });
  });

  it("acks by default and returns messages in success", async () => {
    const ackSpy = vi.fn(async (req: { cursors: Array<{ channel: string; seq: number }> }) => ({
      ok: true, applied: req.cursors, failed: [],
    }));
    setApiForTesting(
      stubApi({
        inboxPull: async () => ({
          messages: [{ seq: "#2", channel: "/s#0042/general", sender: "@x", content: { text: "yo" }, time: "" }],
          hasMore: false,
          markedCount: 0,
        }),
        ack: ackSpy,
      }),
    );
    await main(["inbox", "pull"]);
    const env = parseEnvelope(cap.lines()) as {
      success: { acked: number; messages: unknown[]; pulledAt: string };
    };
    expect(ackSpy).toHaveBeenCalledOnce();
    expect(env.success.acked).toBe(1);
    expect(env.success.messages).toHaveLength(1);
    expect(env.success.pulledAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
  });

  it("forwards channelId from server ackCursors into ack fast path", async () => {
    const ackSpy = vi.fn(async (req: { cursors: Array<{ channel: string; channelId?: string; seq: number }> }) => ({
      ok: true, applied: req.cursors, failed: [],
    }));
    setApiForTesting(
      stubApi({
        inboxPull: async () => ({
          messages: [
            { seq: "#2", channel: "/s#0042/general", sender: "@x", content: { text: "one" }, time: "" },
            { seq: "#4", channel: "/s#0042/general", sender: "@x", content: { text: "two" }, time: "" },
          ],
          hasMore: false,
          markedCount: 0,
          ackCursors: [{ channel: "/s#0042/general", channelId: "ch_fast_1", seq: 4 }],
        }),
        ack: ackSpy,
      }),
    );
    await main(["inbox", "pull"]);
    expect(ackSpy).toHaveBeenCalledOnce();
    expect(ackSpy).toHaveBeenCalledWith({
      agentId: expect.any(String),
      cursors: [{ channel: "/s#0042/general", channelId: "ch_fast_1", seq: 4 }],
    });
  });

  it("leaves a pull near the outer 10s wait unread so a fast retry can replay and acknowledge it", async () => {
    const message = {
      seq: "#7",
      channel: "/s#0042/general",
      sender: "@x",
      content: { text: "replay me" },
      time: "",
    };
    let readSeq = 0;
    const ackSpy = vi.fn(async (req: { cursors: Array<{ channel: string; seq: number }> }) => {
      readSeq = Math.max(readSeq, ...req.cursors.map((cursor) => cursor.seq));
      return { ok: true, applied: req.cursors, failed: [] };
    });
    const nowSpy = vi.spyOn(performance, "now")
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(9_900)
      .mockReturnValueOnce(20_000)
      .mockReturnValueOnce(20_001);
    setApiForTesting(
      stubApi({
        inboxPull: async () => ({
          messages: readSeq >= 7 ? [] : [message],
          hasMore: false,
          markedCount: 0,
        }),
        ack: ackSpy,
      }),
    );

    const expectedMessage = {
      msg_ref: "/s#0042/general#7",
      sender: "@x",
      content: { text: "replay me" },
      time: "",
    };
    try {
      await main(["inbox", "pull"]);
      expect(ackSpy).not.toHaveBeenCalled();
      const slow = parseEnvelope(cap.lines()) as {
        success: {
          acked: number;
          messages: unknown[];
          ackDeferred?: { reason: string; thresholdMs: number; elapsedMs: number };
        };
      };
      expect(slow.success.messages).toEqual([expectedMessage]);
      expect(slow.success.acked).toBe(0);
      expect(slow.success.ackDeferred).toEqual({
        reason: "slow_pull",
        thresholdMs: 9_000,
        elapsedMs: 9_800,
      });

      cap.lines().length = 0;
      await main(["inbox", "pull"]);
    } finally {
      nowSpy.mockRestore();
    }

    const retry = parseEnvelope(cap.lines()) as {
      success: { acked: number; messages: unknown[]; ackDeferred?: unknown };
    };
    expect(ackSpy).toHaveBeenCalledOnce();
    expect(retry.success.messages).toEqual([expectedMessage]);
    expect(retry.success.acked).toBe(1);
    expect(retry.success.ackDeferred).toBeUndefined();
  });

  it("does not report deferred acknowledgement for an empty slow pull", async () => {
    const ackSpy = vi.fn();
    const nowSpy = vi.spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(20_000);
    setApiForTesting(stubApi({
      inboxPull: async () => ({ messages: [], hasMore: false, markedCount: 0 }),
      ack: ackSpy,
    }));

    try {
      await main(["inbox", "pull"]);
    } finally {
      nowSpy.mockRestore();
    }

    const env = parseEnvelope(cap.lines()) as {
      success: { acked: number; ackDeferred?: unknown };
    };
    expect(ackSpy).not.toHaveBeenCalled();
    expect(env.success.acked).toBe(0);
    expect(env.success.ackDeferred).toBeUndefined();
  });

  it("removes --no-ack from inbox pull help", async () => {
    await main(["inbox", "pull", "-h"]);
    expect(cap.lines().join("")).not.toContain("--no-ack");
  });

  it("rejects --no-ack before calling inbox APIs", async () => {
    const pullSpy = vi.fn(async () => ({
      messages: [{ seq: "#2", channel: "/s#0042/general", sender: "@x", content: { text: "yo" }, time: "" }],
      hasMore: false,
      markedCount: 0,
    }));
    const ackSpy = vi.fn();
    setApiForTesting(
      stubApi({
        inboxPull: pullSpy,
        ack: ackSpy,
      }),
    );
    await main(["inbox", "pull", "--no-ack"]);
    expect(parseEnvelope(cap.lines()).error).toContain("unknown option '--no-ack'");
    expect(pullSpy).not.toHaveBeenCalled();
    expect(ackSpy).not.toHaveBeenCalled();
  });

  it("surfaces ackError instead of poisoning the whole pull when ack throws", async () => {
    // Regression guard for Mellicent's dead-loop: ack failing on ONE cursor
    // used to collapse the whole envelope to `{"error":"forbidden"}`, wiping
    // the messages the agent needed to see. The pull envelope must retain
    // its messages AND report `ackError` distinctly.
    const ackSpy = vi.fn(async () => {
      throw new Error("forbidden");
    });
    setApiForTesting(
      stubApi({
        inboxPull: async () => ({
          messages: [
            { seq: "#2", channel: "/s#0042/general", sender: "@x", content: { text: "hi" }, time: "" },
            { seq: "#3", channel: "/s#0042/general", sender: "@x", content: { text: "bye" }, time: "" },
          ],
          hasMore: false,
          markedCount: 2,
        }),
        ack: ackSpy,
      }),
    );
    await main(["inbox", "pull"]);
    const env = parseEnvelope(cap.lines()) as {
      success: { acked: number; messages: unknown[]; ackError?: string };
    };
    expect(ackSpy).toHaveBeenCalledOnce();
    expect(env.success.messages).toHaveLength(2);
    expect(env.success.acked).toBe(0);
    expect(env.success.ackError).toBe("forbidden");
    expect(Object.keys(env.success)).toEqual([
      "messages",
      "hasMore",
      "acked",
      "pulledAt",
      "ackError",
      "markedReminder",
    ]);
  });

  it("does NOT include ackError when the ack succeeds", async () => {
    setApiForTesting(
      stubApi({
        inboxPull: async () => ({
          messages: [{ seq: "#2", channel: "/s#0042/general", sender: "@x", content: { text: "yo" }, time: "" }],
          hasMore: false,
          markedCount: 0,
        }),
        ack: async (req) => ({ ok: true, applied: req.cursors, failed: [] }),
      }),
    );
    await main(["inbox", "pull"]);
    const env = parseEnvelope(cap.lines()) as {
      success: { acked: number; ackError?: string };
    };
    expect(env.success.acked).toBe(1);
    expect(env.success.ackError).toBeUndefined();
  });

  it("reports only applied cursors as acked and preserves partial failures", async () => {
    setApiForTesting(
      stubApi({
        inboxPull: async () => ({
          messages: [
            { seq: "#2", channel: "/s#0042/general", sender: "@x", content: { text: "ok" }, time: "" },
            { seq: "#4", channel: "/s#0042/private", sender: "@x", content: { text: "blocked" }, time: "" },
          ],
          hasMore: false,
          markedCount: 0,
        }),
        ack: async () => ({
          ok: false,
          applied: [{ channel: "/s#0042/general", seq: 2 }],
          failed: [{
            channel: "/s#0042/private",
            seq: 4,
            code: "forbidden",
            error: "forbidden",
          }],
        }),
      }),
    );

    await main(["inbox", "pull"]);
    const env = parseEnvelope(cap.lines()) as {
      success: { acked: number; failed: Array<{ channel: string; seq: number; code: string; error: string }> };
    };
    expect(env.success.acked).toBe(1);
    expect(env.success.failed).toEqual([{
      channel: "/s#0042/private",
      seq: 4,
      code: "forbidden",
      error: "forbidden",
    }]);
  });

  it.each([
    [0, undefined],
    [1, "You have 1 marked message. Resolve it before going dark unless blocked."],
    [3, "You have 3 marked messages. Resolve them before going dark unless blocked."],
  ])("projects markedCount=%i without fabricating a message", async (markedCount, expected) => {
    setApiForTesting(stubApi({
      inboxPull: async () => ({ messages: [], hasMore: false, markedCount }),
    }));
    await main(["inbox", "pull"]);
    const env = parseEnvelope(cap.lines()) as {
      success: { messages: unknown[]; markedReminder?: string };
    };
    expect(env.success.messages).toEqual([]);
    expect(env.success.markedReminder).toBe(expected);
  });
});

describe("message send — idempotent retry (mutation-idempotency ②)", () => {
  const okRes = {
    state: "sent" as const,
    message: { seq: "#8", channel: "/s#0042/general", sender: "@a", content: { text: "hi" }, time: "" },
  };

  it("attaches a nonce to the send request", async () => {
    const sendSpy = vi.fn(async () => okRes);
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"]);
    const arg = sendSpy.mock.calls[0]![0] as { nonce?: string };
    expect(typeof arg.nonce).toBe("string");
    expect((arg.nonce ?? "").length).toBeGreaterThan(0);
  });

  it("retries a transient upstream 5xx and reuses the SAME nonce, then succeeds (no duplicate surfaced)", async () => {
    let calls = 0;
    const nonces: (string | undefined)[] = [];
    const sendSpy = vi.fn(async (req: { nonce?: string }) => {
      nonces.push(req.nonce);
      calls++;
      if (calls === 1) throw new Error("upstream returned 502 with non-JSON body during send");
      return okRes;
    });
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"]);
    const env = parseEnvelope(cap.lines());
    expect(env.success.sent).toBe("/s#0042/general#8"); // succeeded, not an error
    expect(calls).toBe(2); // retried once
    expect(nonces[0]).toBe(nonces[1]); // SAME nonce across the retry — server can dedupe
  });

  it("treats a `deduped` success (same-nonce retry matched the committed message) as sent, not an error", async () => {
    const sendSpy = vi.fn(async () => ({ ...okRes, deduped: true }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"]);
    const env = parseEnvelope(cap.lines());
    expect(env.success.sent).toBe("/s#0042/general#8");
    expect(env.error).toBeUndefined();
  });

  it("does NOT retry a blocked/unaligned business outcome (it's a return, not transient)", async () => {
    const sendSpy = vi.fn(async () => ({ state: "blocked" as const, reason: "unaligned" as const, unreadCount: 2, latestSeq: 9 }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("channel not aligned");
    expect(sendSpy).toHaveBeenCalledTimes(1); // no retry on a business outcome
  });

  it("does NOT retry a non-transient thrown error (e.g. 4xx), surfaces it once", async () => {
    const sendSpy = vi.fn(async () => { throw new Error("reply target #5 not found in /s#0042/general"); });
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("reply target");
    expect(sendSpy).toHaveBeenCalledTimes(1); // deterministic business error — not retried
  });
});

describe("message send PII receipt", () => {
  const args = ["message", "send", "--target", "/s#0042/general", "--stdin"];
  const message = { seq: "#8", channel: "/s#0042/general", sender: "@a", content: { text: "filtered" }, time: "" };
  const pii = { triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }] };

  it.each([false, true])("preserves local hit metadata in final success output, including deduped=%s", async deduped => {
    setApiForTesting(stubApi({ send: async () => ({ state: "sent", message, deduped, pii }) }));
    await mainWithStdin(args);
    expect(parseEnvelope(cap.lines()).success).toMatchObject({ sent: "/s#0042/general#8", pii });
  });

  it("does not add PII information for no hit", async () => {
    setApiForTesting(stubApi({ send: async () => ({ state: "sent", message }) }));
    await mainWithStdin(args);
    expect(parseEnvelope(cap.lines()).success).not.toHaveProperty("pii");
  });

  it("does not turn a blocked send into success or expose PII metadata", async () => {
    setApiForTesting(stubApi({ send: async () => ({ state: "blocked", reason: "unaligned", unreadCount: 1, latestSeq: 9 }) }));
    await mainWithStdin(args);
    const result = parseEnvelope(cap.lines());
    expect(result).not.toHaveProperty("success");
    expect(result).not.toHaveProperty("pii");
    expect(result.error).toContain("channel not aligned");
  });
});

describe("message send --force", () => {
  const args = ["message", "send", "--target", "/s#0042/general", "--stdin"];
  it.each([false, true])("forwards only an explicit force flag (%s)", async (force) => {
    const send = vi.fn(async () => ({ state: "sent" as const, message: { seq: "#8", channel: "/s#0042/general", sender: "@a", content: { text: "hi" }, time: "" } }));
    setApiForTesting(stubApi({ send }));
    await mainWithStdin([...args, ...(force ? ["--force"] : [])]);
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0][0] as { force?: boolean }).force).toBe(force ? true : undefined);
    expect(parseEnvelope(cap.lines()).hint).toBeUndefined();
  });
  it.each(["duplicate_message", "other_422", undefined])("adds local hint only for duplicate code %s, without retry", async (code) => {
    const send = vi.fn(async () => { throw Object.assign(new Error("server rejection"), { status: 422, code }); });
    setApiForTesting(stubApi({ send }));
    await mainWithStdin(args);
    const result = parseEnvelope(cap.lines());
    expect(result.error).toBe("server rejection");
    expect(result.code).toBe(code);
    if (code === "duplicate_message") expect(result.hint).toContain("retry with --force");
    else expect(result.hint).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0][0] as { force?: boolean }).force).toBeUndefined();
  });
  it("still reports alignment errors without a force hint", async () => {
    const send = vi.fn(async () => ({ state: "blocked" as const, reason: "unaligned" as const, unreadCount: 2, latestSeq: 9 }));
    setApiForTesting(stubApi({ send }));
    await mainWithStdin([...args, "--force"]);
    const result = parseEnvelope(cap.lines());
    expect(result.error).toContain("channel not aligned");
    expect(result.hint).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("server list", () => {
  it("prints {success:{servers:[...]}} from a stubbed listServers", async () => {
    setApiForTesting(
      stubApi({ listServers: async () => ({ servers: [{ handle: "Design Studio#0042" }] }) }),
    );
    await main(["server", "list"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ success: { servers: [{ handle: "Design Studio#0042" }] } });
  });

  it("prints an empty array when the bot is in no servers", async () => {
    setApiForTesting(stubApi({ listServers: async () => ({ servers: [] }) }));
    await main(["server", "list"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ success: { servers: [] } });
  });
});

describe("server member", () => {
  it("prints {success:{members, cursor, hasMore}} from a stubbed listMembers", async () => {
    const listMembersSpy = vi.fn(async () => ({
      members: [{ handle: "gustavo#4821", role: "owner", online: true, status: { emoji: "🍜", text: "lunch" } }],
      cursor: "2026-01-01T00:00:00Z|sm_1",
      hasMore: true,
    }));
    setApiForTesting(stubApi({ listMembers: listMembersSpy }));
    await main(["server", "member", "--server", "Design Studio", "--limit", "1", "--cursor", "c0"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({
      success: {
        members: [{ handle: "gustavo#4821", role: "owner", online: true, status: { emoji: "🍜", text: "lunch" } }],
        cursor: "2026-01-01T00:00:00Z|sm_1",
        hasMore: true,
      },
    });
    // limit coerced to a number; opaque cursor round-tripped verbatim.
    expect(listMembersSpy).toHaveBeenCalledWith(
      expect.objectContaining({ server: "Design Studio", limit: 1, cursor: "c0" }),
    );
  });

  it("rejects a non-positive-integer --limit with a clear error, listMembers never called", async () => {
    const listMembersSpy = vi.fn(async () => ({ members: [], hasMore: false }));
    setApiForTesting(stubApi({ listMembers: listMembersSpy }));
    await main(["server", "member", "--server", "Design Studio#0042", "--limit", "abc"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: "server member: --limit must be a positive integer" });
    expect(listMembersSpy).not.toHaveBeenCalled();
  });

  it("missing --server → error, listMembers never called", async () => {
    const listMembersSpy = vi.fn(async () => ({ members: [], hasMore: false }));
    setApiForTesting(stubApi({ listMembers: listMembersSpy }));
    await main(["server", "member"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: "server member: --server <name#discriminator> is required" });
    expect(listMembersSpy).not.toHaveBeenCalled();
  });

  it("surfaces an invalid-handle error verbatim as {error: <message>}", async () => {
    const message = "invalid server handle, expected name#0042";
    setApiForTesting(
      stubApi({
        listMembers: async () => {
          throw new Error(message);
        },
      }),
    );
    await main(["server", "member", "--server", "studio"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: message });
    expect("hint" in env).toBe(false);
  });
});

describe("server join", () => {
  it("extracts the token from a full URL and calls joinServer with the bare token only", async () => {
    const joinServerSpy = vi.fn(async () => ({ server: { handle: "Design Studio#0042" } }));
    setApiForTesting(stubApi({ joinServer: joinServerSpy }));
    await main(["server", "join", "--invite", "https://alook.dev/c/invite/AbC123XyZ0"]);
    expect(joinServerSpy).toHaveBeenCalledWith(expect.objectContaining({ invite: "AbC123XyZ0" }));
  });

  it("passes a bare token through unchanged", async () => {
    const joinServerSpy = vi.fn(async () => ({ server: { handle: "Design Studio#0042" } }));
    setApiForTesting(stubApi({ joinServer: joinServerSpy }));
    await main(["server", "join", "--invite", "AbC123XyZ0"]);
    expect(joinServerSpy).toHaveBeenCalledWith(expect.objectContaining({ invite: "AbC123XyZ0" }));
  });

  it("missing --invite → error", async () => {
    setApiForTesting(stubApi());
    await main(["server", "join"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: "server join: --invite <link> is required" });
  });

  it("unparseable --invite value → descriptive error, joinServer never called", async () => {
    const joinServerSpy = vi.fn(async () => ({ server: { handle: "Design Studio#0042" } }));
    setApiForTesting(stubApi({ joinServer: joinServerSpy }));
    await main(["server", "join", "--invite", "not an invite at all"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("could not find an invite token");
    expect(joinServerSpy).not.toHaveBeenCalled();
  });

  it("a thrown rejection (not found / expired / already a member / owner mismatch) surfaces as {error: <message>}", async () => {
    setApiForTesting(
      stubApi({
        joinServer: async () => {
          throw new Error("Already a member");
        },
      }),
    );
    await main(["server", "join", "--invite", "AbC123XyZ0"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: "Already a member" });
  });

  it("a thrown error carrying .hint prints {error, hint}", async () => {
    setApiForTesting(
      stubApi({
        joinServer: async () => {
          const err = new Error("This invite was not created by your owner — refusing to join.");
          (err as { hint?: string }).hint = "Ask your owner to send an invite link they created themselves.";
          throw err;
        },
      }),
    );
    await main(["server", "join", "--invite", "AbC123XyZ0"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({
      error: "This invite was not created by your owner — refusing to join.",
      hint: "Ask your owner to send an invite link they created themselves.",
    });
  });

  it("success prints {success:{server:{handle}}} (no `joined` key)", async () => {
    setApiForTesting(
      stubApi({ joinServer: async () => ({ server: { handle: "Design Studio#0042" } }) }),
    );
    await main(["server", "join", "--invite", "AbC123XyZ0"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ success: { server: { handle: "Design Studio#0042" } } });
    expect(env.success as object).not.toHaveProperty("joined");
  });
});

describe("server leave", () => {
  it("prints the exact success envelope and forwards the handle", async () => {
    const leaveServer = vi.fn(async (req: { server: string }) => ({
      left: req.server,
      scope: "server" as const,
    }));
    setApiForTesting(stubApi({ leaveServer: leaveServer as ServerApi["leaveServer"] }));
    await main(["server", "leave", "--server", "Alook#5620"]);
    expect(parseEnvelope(cap.lines())).toEqual({
      success: { left: "Alook#5620", scope: "server" },
    });
    expect(leaveServer).toHaveBeenCalledWith(expect.objectContaining({ server: "Alook#5620" }));
  });

  it("requires --server before calling the API", async () => {
    const leaveServer = vi.fn();
    setApiForTesting(stubApi({ leaveServer }));
    await main(["server", "leave"]);
    expect(parseEnvelope(cap.lines())).toEqual({
      error: "server leave: --server <name#NNNN> is required",
    });
    expect(leaveServer).not.toHaveBeenCalled();
  });

  it("renders leaf help through the leave command output callback", async () => {
    await main(["server", "leave", "--help"]);
    const out = cap.lines().join("");
    expect(out).toContain("Usage: alook server leave");
    expect(out).toContain("--server <handle>");
  });
});

describe("channel list", () => {
  it("prints {success:{groups:[...]}} from a stubbed listChannels", async () => {
    const listChannelsSpy = vi.fn(async () => ({
      groups: [
        {
          category: null,
          channels: [
            { ref: "/demo-workspace#1234/announcements", name: "announcements", type: "text" as const, visibility: "public" as const },
          ],
        },
        {
          category: { name: "Ops", private: false },
          channels: [
            { ref: "/demo-workspace#1234/general", name: "general", type: "text" as const, visibility: "public" as const },
            { ref: "/demo-workspace#1234/help", name: "help", type: "forum" as const, visibility: "public" as const },
          ],
        },
      ],
    }));
    setApiForTesting(stubApi({ listChannels: listChannelsSpy }));
    await main(["channel", "list", "--server", "srv_8fk2"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({
      success: {
        groups: [
          {
            category: null,
            channels: [
              { ref: "/demo-workspace#1234/announcements", name: "announcements", type: "text", visibility: "public" },
            ],
          },
          {
            category: { name: "Ops", private: false },
            channels: [
              { ref: "/demo-workspace#1234/general", name: "general", type: "text", visibility: "public" },
              { ref: "/demo-workspace#1234/help", name: "help", type: "forum", visibility: "public" },
            ],
          },
        ],
      },
    });
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ server: "srv_8fk2" }));
  });

  it("--server accepts a handle and passes it straight through unmodified", async () => {
    const listChannelsSpy = vi.fn(async () => ({ groups: [] }));
    setApiForTesting(stubApi({ listChannels: listChannelsSpy }));
    await main(["channel", "list", "--server", "Design Studio#0042"]);
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ server: "Design Studio#0042" }));
  });

  it("surfaces an invalid-handle error verbatim as {error: <message>}", async () => {
    const message = "invalid server handle, expected name#0042";
    setApiForTesting(
      stubApi({
        listChannels: async () => {
          throw new Error(message);
        },
      }),
    );
    await main(["channel", "list", "--server", "studio"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: message });
  });

  it("--server matching no server surfaces a readable error", async () => {
    setApiForTesting(
      stubApi({
        listChannels: async () => {
          throw new Error("server not found: Nope");
        },
      }),
    );
    await main(["channel", "list", "--server", "Nope"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("server not found");
  });

  it("no --server and no --channel → calls global recent list (with optional --limit)", async () => {
    const listChannelsSpy = vi.fn(async () => ({
      channels: [
        { ref: "/.dm/Alice#0001", name: "Alice#0001", type: "dm" as const, visibility: "private" as const, unread: 1 },
      ],
    }));
    setApiForTesting(stubApi({ listChannels: listChannelsSpy }));
    await main(["channel", "list", "--limit", "10"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({
      success: {
        channels: [
          { ref: "/.dm/Alice#0001", name: "Alice#0001", type: "dm", visibility: "private", unread: 1 },
        ],
      },
    });
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 10 }));
  });

  it("supports --server .dm and --channel <ref>", async () => {
    const listChannelsSpy = vi.fn(async () => ({ channels: [] }));
    setApiForTesting(stubApi({ listChannels: listChannelsSpy }));

    await main(["channel", "list", "--server", ".dm"]);
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ server: ".dm" }));

    await main(["channel", "list", "--channel", "/demo#1234/issues", "--limit", "25"]);
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/demo#1234/issues", limit: 25 }));
  });

  it("rejects mutually exclusive, empty, or invalid --server / --channel / --limit flags without an API call", async () => {
    const listChannelsSpy = vi.fn(async () => ({ channels: [] }));
    setApiForTesting(stubApi({ listChannels: listChannelsSpy }));
    for (const [args, expectedError] of [
      [["channel", "list", "--server", ".dm", "--channel", "/demo#1234/issues"], "channel list: --server and --channel are mutually exclusive"],
      [["channel", "list", "--server", ""], "channel list: --server cannot be empty"],
      [["channel", "list", "--channel", ""], "channel list: --channel cannot be empty"],
      [["channel", "list", "--server", ".dm", "--limit", "5"], "channel list: --limit cannot be combined with --server"],
      [["channel", "list", "--limit", "500"], "channel list: --limit must be an integer between 1 and 100"],
    ] as const) {
      const before = cap.lines().length;
      await main([...args]);
      expect(parseEnvelope(cap.lines().slice(before))).toEqual({ error: expectedError });
    }
    expect(listChannelsSpy).not.toHaveBeenCalled();
  });

  it("--server .group passes through to list temporary group chats only", async () => {
    const listChannelsSpy = vi.fn(async () => ({
      groups: [
        {
          category: null,
          channels: [
            { ref: "/.group/ab12cd34", name: "Launch Crew", type: "group_dm" as const, visibility: "private" as const, memberCount: 3 },
          ],
        },
      ],
    }));
    setApiForTesting(stubApi({ listChannels: listChannelsSpy }));
    await main(["channel", "list", "--server", ".group"]);
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ server: ".group" }));
  });

  it("supports /.group/<id> across message send, channel history, channel member, channel leave, and message property", async () => {
    const sendSpy = vi.fn(async () => ({ sent: "/.group/ab12cd34#1", channel: "/.group/ab12cd34", seq: 1 }));
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false, latestSeq: 1 }));
    const memberSpy = vi.fn(async () => ({ visibility: "private" as const, members: [], hasMore: false }));
    const leaveSpy = vi.fn(async () => ({ left: "/.group/ab12cd34", scope: "channel" as const }));
    const propSpy = vi.fn(async () => ({ type: "mark" as const, value: true, changed: true }));
    setApiForTesting(stubApi({ send: sendSpy, read: readSpy, channelMember: memberSpy, leaveChannel: leaveSpy, messagePropertySet: propSpy }));

    await mainWithStdin(["message", "send", "--target", "/.group/ab12cd34", "--stdin"], "hello");
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/.group/ab12cd34" }));

    await main(["channel", "history", "--channel", "/.group/ab12cd34"]);
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/.group/ab12cd34" }));

    await main(["channel", "member", "--channel", "/.group/ab12cd34"]);
    expect(memberSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/.group/ab12cd34" }));

    await main(["channel", "leave", "--channel", "/.group/ab12cd34"]);
    expect(leaveSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/.group/ab12cd34" }));

    await main(["message", "property", "set", "--target", "/.group/ab12cd34#1", "--json", '{"type":"mark","value":true}']);
    expect(propSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/.group/ab12cd34", seq: 1 }));
  });

  it("empty channel list → {success:{groups:[]}}, not an error", async () => {
    setApiForTesting(stubApi({ listChannels: async () => ({ groups: [] }) }));
    await main(["channel", "list", "--server", "srv_1"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ success: { groups: [] } });
  });
});

describe("channel member", () => {
  it("prints {success:{visibility:'public',hint:'...'}} for a public channel", async () => {
    const channelMemberSpy = vi.fn(async () => ({
      visibility: "public" as const,
      hint: "This channel is public. Use `alook server member --server demo` to list who can see it.",
    }));
    setApiForTesting(stubApi({ channelMember: channelMemberSpy }));
    await main(["channel", "member", "--channel", "/demo#0042/general"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({
      success: {
        visibility: "public",
        hint: "This channel is public. Use `alook server member --server demo` to list who can see it.",
      },
    });
    expect(channelMemberSpy).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "/demo#0042/general" }),
    );
  });

  it("prints {success:{visibility:'private',members:[...]}} for a private channel", async () => {
    const channelMemberSpy = vi.fn(async () => ({
      visibility: "private" as const,
      members: [
        { handle: "gustavo#4821", role: "owner", nickname: "Gus" },
        { handle: "alice#0193", role: "member" },
      ],
    }));
    setApiForTesting(stubApi({ channelMember: channelMemberSpy }));
    await main(["channel", "member", "--channel", "/demo#0042/leadership"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({
      success: {
        visibility: "private",
        members: [
          { handle: "gustavo#4821", role: "owner", nickname: "Gus" },
          { handle: "alice#0193", role: "member" },
        ],
      },
    });
  });

  it("thread ref passes through unchanged", async () => {
    const channelMemberSpy = vi.fn(async () => ({ visibility: "private" as const, members: [] }));
    setApiForTesting(stubApi({ channelMember: channelMemberSpy }));
    await main(["channel", "member", "--channel", "/demo#0042/general/#12"]);
    expect(channelMemberSpy).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "/demo#0042/general/#12" }),
    );
  });

  it("missing --channel → CLI error, no API call made", async () => {
    const channelMemberSpy = vi.fn(async () => ({ visibility: "public" as const, hint: "" }));
    setApiForTesting(stubApi({ channelMember: channelMemberSpy }));
    await main(["channel", "member"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: "channel member: --channel <ref> is required" });
    expect(channelMemberSpy).not.toHaveBeenCalled();
  });

  it("DM ref rejected server-side surfaces as {error: <message>}", async () => {
    setApiForTesting(
      stubApi({
        channelMember: async () => {
          throw new Error("channel member is channel-scoped — DM refs are not supported");
        },
      }),
    );
    await main(["channel", "member", "--channel", "/.dm/peer#0042"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: "channel member is channel-scoped — DM refs are not supported" });
  });
});

describe("channel leave", () => {
  it.each([
    ["private channel", "/Alook#5620/team", "channel"],
    ["thread", "/Alook#5620/general/#42", "thread"],
  ])("leaves an exact %s ref", async (_label, channel, scope) => {
    const leaveChannel = vi.fn(async (req: { channel: string }) => ({
      left: req.channel,
      scope: scope as "channel" | "thread",
    }));
    setApiForTesting(stubApi({ leaveChannel: leaveChannel as ServerApi["leaveChannel"] }));
    await main(["channel", "leave", "--channel", channel]);
    expect(parseEnvelope(cap.lines())).toEqual({ success: { left: channel, scope } });
    expect(leaveChannel).toHaveBeenCalledWith(expect.objectContaining({ channel }));
  });

  it("requires --channel before calling the API", async () => {
    const leaveChannel = vi.fn();
    setApiForTesting(stubApi({ leaveChannel }));
    await main(["channel", "leave"]);
    expect(parseEnvelope(cap.lines())).toEqual({
      error: "channel leave: --channel <ref> is required",
    });
    expect(leaveChannel).not.toHaveBeenCalled();
  });

  it.each([
    ["/.dm/alice#0042", "channel leave: DMs cannot be left"],
    ["/Alook#5620/general#12", "channel leave: message refs cannot be left; use a channel or thread-root ref"],
    ["/Alook#5620/general/#12#3", "channel leave: message refs cannot be left; use a channel or thread-root ref"],
    ["not-a-ref", "channel leave: malformed channel ref"],
  ])("rejects %s before mutation", async (channel, error) => {
    const leaveChannel = vi.fn();
    setApiForTesting(stubApi({ leaveChannel }));
    await main(["channel", "leave", "--channel", channel]);
    expect(parseEnvelope(cap.lines())).toEqual({ error });
    expect(leaveChannel).not.toHaveBeenCalled();
  });

  it("renders leaf option errors through the leave command output callback", async () => {
    await main(["channel", "leave", "--unknown-option"]);
    expect(parseEnvelope(cap.lines())).toEqual({
      error: "error: unknown option '--unknown-option'",
    });
  });
});

describe("channel rename", () => {
  it.each([
    ["text side thread", "/demo#1234/general/#42", "  Auth timeout investigation  ", "Auth timeout investigation"],
    ["group side thread", "/.group/ab12cd34/#7", "Release checklist", "Release checklist"],
  ])("renames a %s ref with trimmed name", async (_label, channel, rawName, expectedName) => {
    const renameChannel = vi.fn(async (req: { channel: string; name: string }) => ({
      channel: req.channel,
      name: req.name,
    }));
    setApiForTesting(stubApi({ renameChannel: renameChannel as ServerApi["renameChannel"] }));
    await main(["channel", "rename", "--channel", channel, "--name", rawName]);
    expect(parseEnvelope(cap.lines())).toEqual({ success: { channel, name: expectedName } });
    expect(renameChannel).toHaveBeenCalledWith(expect.objectContaining({ channel, name: expectedName }));
  });

  it.each([
    [["--name", "Topic"], "channel rename: --channel <ref> is required"],
    [["--channel", "/demo#1234/general/#10"], "channel rename: --name <name> is required"],
    [["--channel", "/demo#1234/general/#10", "--name", "   "], "channel rename: --name must be 1-100 characters"],
    [["--channel", "/demo#1234/general/#10", "--name", "a".repeat(101)], "channel rename: --name must be 1-100 characters"],
  ])("validates required flags and bounds for %j before calling the API", async (args, error) => {
    const renameChannel = vi.fn();
    setApiForTesting(stubApi({ renameChannel }));
    await main(["channel", "rename", ...args]);
    expect(parseEnvelope(cap.lines())).toEqual({ error });
    expect(renameChannel).not.toHaveBeenCalled();
  });

  it.each([
    ["/demo#1234/general", "channel rename: only /#N side threads can be renamed (not top-level channels or group chats)"],
    ["/.group/ab12cd34", "channel rename: only /#N side threads can be renamed (not top-level channels or group chats)"],
    ["/.dm/alice#0042", "channel rename: DMs cannot be renamed; use a /#N side thread ref"],
    ["/.local/clones", "channel rename: local clone threads cannot be renamed"],
    ["/.local/clones/#1", "channel rename: local clone threads cannot be renamed"],
    ["/demo#1234/general#12", "channel rename: message refs cannot be renamed; use the /#N side thread ref without trailing #12"],
    ["not-a-ref", "channel rename: malformed channel ref"],
  ])("rejects %s before mutation", async (channel, error) => {
    const renameChannel = vi.fn();
    setApiForTesting(stubApi({ renameChannel }));
    await main(["channel", "rename", "--channel", channel, "--name", "Topic"]);
    expect(parseEnvelope(cap.lines())).toEqual({ error });
    expect(renameChannel).not.toHaveBeenCalled();
  });

  it("includes strip hint when given a thread message ref", async () => {
    const renameChannel = vi.fn();
    setApiForTesting(stubApi({ renameChannel }));
    await main(["channel", "rename", "--channel", "/demo#1234/general/#12#3", "--name", "Topic"]);
    expect(parseEnvelope(cap.lines())).toEqual({
      error: "channel rename: message refs cannot be renamed; use the /#N side thread ref without trailing #3",
      hint: 'strip the trailing #3: use --channel "/demo#1234/general/#12"',
    });
    expect(renameChannel).not.toHaveBeenCalled();
  });
});

describe("channel history", () => {
  it("missing --channel → CLI error, no API call made", async () => {
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false }));
    setApiForTesting(stubApi({ read: readSpy }));
    await main(["channel", "history"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: "channel history: --channel <ref> is required" });
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("passes --before/--after/--around/--limit through to api.read() untouched", async () => {
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false }));
    setApiForTesting(stubApi({ read: readSpy }));
    await main([
      "channel", "history", "--channel", "/demo-workspace#1234/general",
      "--before", "42", "--after", "1", "--around", "20", "--limit", "5",
    ]);
    expect(readSpy).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "/demo-workspace#1234/general", before: 42, after: 1, around: 20, limit: 5 }),
    );
  });

  it("response shape is {items,hasMore,latestSeq?} — omits latestSeq when absent", async () => {
    setApiForTesting(
      stubApi({
        read: async () => ({
          items: [{ seq: "#37", channel: "/s#0042/general", sender: "@a", content: { text: "hi" }, time: "" }],
          hasMore: true,
        }),
      }),
    );
    await main(["channel", "history", "--channel", "/s#0042/general"]);
    const env = parseEnvelope(cap.lines()) as { success: { items: Array<Record<string, unknown>>; hasMore: boolean } };
    expect(env.success.hasMore).toBe(true);
    expect(env.success.items).toHaveLength(1);
    expect(env.success.items[0]).toMatchObject({ msg_ref: "/s#0042/general#37", sender: "@a", content: { text: "hi" } });
    expect("seq" in env.success.items[0]!).toBe(false);
    expect("channel" in env.success.items[0]!).toBe(false);
    expect("latestSeq" in env.success).toBe(false);
  });

  it("rejects a msg_ref passed as --channel with a hint pointing to the channel ref", async () => {
    const readSpy = vi.fn();
    setApiForTesting(stubApi({ read: readSpy }));
    await main(["channel", "history", "--channel", "/s#0042/general#37"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("without trailing #37");
    expect(env.hint).toContain('--channel "/s#0042/general"');
    expect(env.hint).toContain("--around 37");
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("includes latestSeq when the API returns one", async () => {
    setApiForTesting(stubApi({ read: async () => ({ items: [], hasMore: false, latestSeq: 41 }) }));
    await main(["channel", "history", "--channel", "/s#0042/general"]);
    const env = parseEnvelope(cap.lines()) as { success: { latestSeq: number } };
    expect(env.success.latestSeq).toBe(41);
  });

  it("works for a thread ref — passes it through to api.read() unmodified", async () => {
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false }));
    setApiForTesting(stubApi({ read: readSpy }));
    await main(["channel", "history", "--channel", "/demo-workspace#1234/general/#12"]);
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/demo-workspace#1234/general/#12" }));
  });

  it("works for a DM ref — passes it through to api.read() unmodified", async () => {
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false }));
    setApiForTesting(stubApi({ read: readSpy }));
    await main(["channel", "history", "--channel", "/.dm/gustavo#4821", "--limit", "20"]);
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/.dm/gustavo#4821", limit: 20 }));
  });

  it("API error (e.g. channel not found) surfaces as {error, hint?}", async () => {
    setApiForTesting(
      stubApi({
        read: async () => {
          throw new Error("channel not found: /studio#0042/nope");
        },
      }),
    );
    await main(["channel", "history", "--channel", "/studio#0042/nope"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ error: "channel not found: /studio#0042/nope" });
  });
});

describe("message property", () => {
  it("preserves other bots' mark notes in set and property list", async () => {
    const otherBotMarks = [{ handle: "@Peer#0002", note: "QA", updatedAt: "2026-11-11T12:00:00.000Z" }];
    setApiForTesting(stubApi({
      messagePropertySet: async () => ({ type: "mark", value: true, changed: false, otherBotMarks }),
      messagePropertyList: async () => ({ capabilities: ["mark"], properties: [{ type: "mark", value: false, note: null, otherBotMarks }] }),
    }));
    await main(["message", "property", "set", "--target", "/demo#0042/general#42", "--json", '{"type":"mark","value":true}']);
    expect(parseEnvelope(cap.lines())).toMatchObject({ success: { changed: false, otherBotMarks } });
    cap.lines().length = 0;
    await main(["message", "property", "list", "--target", "/demo#0042/general#42"]);
    expect(parseEnvelope(cap.lines())).toMatchObject({ success: { properties: [{ type: "mark", value: false, otherBotMarks }] } });
  });

  it("set parses the full message ref and forwards parsed JSON without business filtering", async () => {
    const messagePropertySet = vi.fn(async () => ({ type: "emoji" as const, value: "👍", changed: true }));
    setApiForTesting(stubApi({ messagePropertySet }));
    await main([
      "message", "property", "set",
      "--target", "/demo#0042/general/#5#42",
      "--json", '{"type":"emoji","value":"👍","future":true}',
    ]);
    expect(messagePropertySet).toHaveBeenCalledWith({
      channel: "/demo#0042/general/#5",
      seq: 42,
      property: { type: "emoji", value: "👍", future: true },
    });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: { target: "/demo#0042/general/#5#42", type: "emoji", value: "👍", changed: true },
    });
  });

  it("list returns the server's capabilities and values with the original target", async () => {
    const messagePropertyList = vi.fn(async () => ({
      capabilities: ["tag" as const],
      properties: [{ type: "tag" as const, value: ["bug"] }],
    }));
    setApiForTesting(stubApi({ messagePropertyList }));
    await main(["message", "property", "list", "--target", "/demo#0042/ideas#7"]);
    expect(messagePropertyList).toHaveBeenCalledWith({ channel: "/demo#0042/ideas", seq: 7 });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: {
        target: "/demo#0042/ideas#7",
        capabilities: ["tag"],
        properties: [{ type: "tag", value: ["bug"] }],
      },
    });
  });

  it("remove supports DM refs and preserves changed:false", async () => {
    const messagePropertyRemove = vi.fn(async () => ({ type: "emoji" as const, value: "🙏", changed: false }));
    setApiForTesting(stubApi({ messagePropertyRemove }));
    await main([
      "message", "property", "remove",
      "--target", "/.dm/peer#0001#7",
      "--json", '{"type":"emoji","value":"🙏"}',
    ]);
    expect(messagePropertyRemove).toHaveBeenCalledWith({
      channel: "/.dm/peer#0001",
      seq: 7,
      property: { type: "emoji", value: "🙏" },
    });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: { target: "/.dm/peer#0001#7", type: "emoji", value: "🙏", changed: false },
    });
  });

  it.each([
    ["set", "messagePropertySet"],
    ["remove", "messagePropertyRemove"],
  ] as const)("uses message property %s for the universal mark", async (command, method) => {
    const messagePropertySet = vi.fn(async () => ({ type: "mark" as const, value: true as const, changed: true }));
    const messagePropertyRemove = vi.fn(async () => ({ type: "mark" as const, value: true as const, changed: true }));
    setApiForTesting(stubApi({ messagePropertySet, messagePropertyRemove }));
    const target = "/demo#0042/general#42";

    await main([
      "message", "property", command, "--target", target,
      "--json", '{"type":"mark","value":true}',
    ]);
    const mutation = method === "messagePropertySet" ? messagePropertySet : messagePropertyRemove;
    expect(mutation).toHaveBeenCalledWith({
      channel: "/demo#0042/general",
      seq: 42,
      property: { type: "mark", value: true },
    });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: { target, type: "mark", value: true, changed: true },
    });
  });

  it("rejects invalid JSON locally but leaves property shape validation to the server", async () => {
    const messagePropertySet = vi.fn();
    setApiForTesting(stubApi({ messagePropertySet }));
    await main([
      "message", "property", "set",
      "--target", "/demo#0042/general#42",
      "--json", "{bad",
    ]);
    expect(parseEnvelope(cap.lines()).error).toMatch(/valid JSON/);
    expect(messagePropertySet).not.toHaveBeenCalled();
  });

  it("requires a message seq before calling the API", async () => {
    const messagePropertyList = vi.fn();
    setApiForTesting(stubApi({ messagePropertyList }));
    await main(["message", "property", "list", "--target", "/demo#0042/general"]);
    expect(parseEnvelope(cap.lines()).error).toMatch(/needs a ref with a seq/);
    expect(messagePropertyList).not.toHaveBeenCalled();
  });

  it("surfaces server error hints unchanged", async () => {
    setApiForTesting(stubApi({
      messagePropertySet: async () => {
        const error = new Error("property type 'tag' is not supported for thread messages");
        (error as { hint?: string }).hint = "supported property types: emoji, mark";
        throw error;
      },
    }));
    await main([
      "message", "property", "set",
      "--target", "/demo#0042/general/#5#42",
      "--json", '{"type":"tag","value":["bug"]}',
    ]);
    expect(parseEnvelope(cap.lines())).toEqual({
      error: "property type 'tag' is not supported for thread messages",
      hint: "supported property types: emoji, mark",
    });
  });

  it("does not register the old message emoji command", async () => {
    await main(["message", "emoji", "--target", "/demo#0042/general#42", "--emoji", "👍"]);
    expect(parseEnvelope(cap.lines()).error).toBeDefined();
  });
});

describe("mark note JSON", () => {
  it.each(["进度：等待 QA\n下一步：评审", "", null])("passes nullable note through property set: %j", async (note) => {
    const messagePropertySet = vi.fn(async () => ({ type: "mark" as const, value: true as const, changed: true }));
    setApiForTesting(stubApi({ messagePropertySet }));
    await main(["message", "property", "set", "--target", "/demo#0042/general#42", "--json", JSON.stringify({ type: "mark", value: true, note })]);
    expect(messagePropertySet).toHaveBeenCalledWith({ channel: "/demo#0042/general", seq: 42, property: { type: "mark", value: true, note } });
  });
});

describe("message mark", () => {
  it.each(["set", "remove"])("does not expose standalone message mark %s", async (command) => {
    await main(["message", "mark", command, "--target", "/demo#0042/general#42"]);
    expect(parseEnvelope(cap.lines()).error).toBeDefined();
  });

  it.each(["已完成接口，等待验收", null])("list preserves note %j through the local-time projection", async (note) => {
    setApiForTesting(stubApi({
      listMarks: async () => ({
        marked: [{
          seq: "#42",
          channel: "/demo#0042/general",
          sender: "@alice#0001",
          content: { text: "task" },
          note,
          updatedAt: "2026-11-11T13:00:00.000Z",
          otherBotMarks: [{ handle: "@Peer#0002", note: "QA", updatedAt: "2026-11-11T12:00:00.000Z" }],
          time: "2026-08-13T04:00:00.000Z",
        }],
      }),
    }));
    await main(["message", "mark", "list"]);
    const env = parseEnvelope(cap.lines()) as {
      success: { marked: Array<{ msg_ref: string; time: string; note: string | null } & Record<string, unknown>> };
    };
    expect(env.success.marked).toHaveLength(1);
    expect(env.success.marked[0].msg_ref).toBe("/demo#0042/general#42");
    expect("seq" in env.success.marked[0]!).toBe(false);
    expect("channel" in env.success.marked[0]!).toBe(false);
    expect(env.success.marked[0].time).toMatch(/[+-]\d{2}:\d{2}$/);
    expect(env.success.marked[0].note).toBe(note);
    expect(env.success.marked[0]).toHaveProperty("updatedAt", "2026-11-11T13:00:00.000Z");
    expect(env.success.marked[0]).toHaveProperty("otherBotMarks", [{ handle: "@Peer#0002", note: "QA", updatedAt: "2026-11-11T12:00:00.000Z" }]);
  });
});

describe("message attachment upload", () => {
  it.each([undefined, "/demo#0042/general"])("uploads with optional legacy target %s and no unnecessary thumbnail", async (target) => {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const { encodeRasterPng } = await import("./raster-image.js")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-thumbnail-upload-"))
    const file = path.join(dir, "source.png")
    const pixels = new Uint8ClampedArray(640 * 480 * 4)
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 0x33; pixels[i + 1] = 0x66; pixels[i + 2] = 0x99; pixels[i + 3] = 0xff
    }
    fs.writeFileSync(file, await encodeRasterPng({ width: 640, height: 480, data: pixels }))
    const uploadSpy = vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att_image",
      filename: req.file.filename,
      contentType: req.file.contentType ?? "application/octet-stream",
      size: req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size,
      hasThumbnail: req.thumbnail !== undefined,
    }))
    setApiForTesting(stubApi({ attachmentUpload: uploadSpy }))
    try {
      await main(["message", "attachment", "upload", ...(target !== undefined ? ["--target", target] : []), "--file", file])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    const request = uploadSpy.mock.calls[0]![0]
    expect(request).toMatchObject({ width: 640, height: 480 })
    expect(request.target).toBe(target)
    expect(request.thumbnail).toBeUndefined()
    expect(parseEnvelope(cap.lines())).toMatchObject({ success: { hasThumbnail: false } })
  })

  it.each(["jpg", "webp", "gif"])("generates a thumbnail for dimension-oversized .%s raster input", async (extension) => {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const { encodeRasterJpeg, encodeRasterWebp } = await import("./raster-image.js")
    const { GifWriter } = await import("omggif")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-raster-matrix-"))
    const file = path.join(dir, `source.${extension}`)
    const pixels = new Uint8ClampedArray(721 * 24 * 4)
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 0x12; pixels[i + 1] = 0x34; pixels[i + 2] = 0x56; pixels[i + 3] = 0xff
    }
    let bytes: Uint8Array
    if (extension === "jpg") {
      bytes = await encodeRasterJpeg({ width: 721, height: 24, data: pixels }, 80)
    } else if (extension === "webp") {
      bytes = await encodeRasterWebp({ width: 721, height: 24, data: pixels }, 80)
    } else {
      const buf = new Uint8Array(721 * 24 * 2 + 1024)
      const writer = new GifWriter(buf, 721, 24, { palette: [0x123456, 0xffffff] })
      writer.addFrame(0, 0, 721, 24, new Uint8Array(721 * 24))
      bytes = buf.subarray(0, writer.end())
    }
    fs.writeFileSync(file, bytes)
    const uploadSpy = vi.fn(async () => ({
      id: "att", filename: `source.${extension}`, contentType: "image/test", size: 1, hasThumbnail: true,
    }))
    setApiForTesting(stubApi({ attachmentUpload: uploadSpy }))
    try {
      await main(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    const request = uploadSpy.mock.calls[0]![0]
    expect(request).toMatchObject({ width: 721, height: 24 })
    expect(request.thumbnail?.contentType).toBe("image/jpeg")
    expect((request.thumbnail?.data as Uint8Array).byteLength).toBeLessThanOrEqual(256 * 1024)
  })

  it("uploads a valid GIF/WebP sticker with --sticker and rejects non-image files locally", async () => {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-sticker-upload-"))
    const webpFile = path.join(dir, "wave.webp")
    const badFile = path.join(dir, "notes.txt")
    const vp8x = new Uint8Array(30)
    vp8x.set([0x52, 0x49, 0x46, 0x46], 0)
    vp8x[4] = 22
    vp8x.set([0x57, 0x45, 0x42, 0x50], 8)
    vp8x.set([0x56, 0x50, 0x38, 0x58], 12)
    vp8x[16] = 10
    vp8x[20] = 0x02
    vp8x[24] = 159 // 160 - 1
    vp8x[27] = 119 // 120 - 1
    fs.writeFileSync(webpFile, vp8x)
    fs.writeFileSync(badFile, "not an image")

    const uploadSpy = vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att_sticker_cli",
      filename: req.file.filename,
      contentType: req.file.contentType ?? "application/octet-stream",
      size: req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size,
      displayMode: req.displayMode,
    }))
    setApiForTesting(stubApi({ attachmentUpload: uploadSpy }))
    try {
      await main(["message", "attachment", "upload", "--file", webpFile, "--sticker"])
      const req = uploadSpy.mock.calls[0]![0]
      expect(req.displayMode).toBe("sticker")
      expect(req.file.contentType).toBe("image/webp")
      expect(req.width).toBe(160)
      expect(req.height).toBe(120)
      expect(parseEnvelope(cap.lines())).toMatchObject({
        success: { id: "att_sticker_cli", displayMode: "sticker" },
      })

      await main(["message", "attachment", "upload", "--file", badFile, "--sticker"])
      expect(parseEnvelope([cap.lines().at(-1)!])).toMatchObject({
        error: expect.stringContaining("--sticker requires a valid webp, gif, png, or jpeg image"),
      })
      expect(uploadSpy).toHaveBeenCalledTimes(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("generates a bounded JPEG when only the original byte limit is exceeded", async () => {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const { randomBytes } = await import("node:crypto")
    const { encodeRasterPng } = await import("./raster-image.js")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-byte-thumbnail-"))
    const file = path.join(dir, "source.png")
    const noise = randomBytes(640 * 480 * 4)
    const pixels = new Uint8ClampedArray(noise.buffer, noise.byteOffset, noise.byteLength)
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0xff
    const source = await encodeRasterPng({ width: 640, height: 480, data: pixels })
    expect(source.byteLength).toBeGreaterThan(256 * 1024)
    fs.writeFileSync(file, source)
    const uploadSpy = vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att", filename: "source.png", contentType: "image/png", size: source.byteLength,
      hasThumbnail: req.thumbnail !== undefined,
    }))
    setApiForTesting(stubApi({ attachmentUpload: uploadSpy }))
    try {
      await main(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    const request = uploadSpy.mock.calls[0]![0]
    expect(request).toMatchObject({ width: 640, height: 480 })
    expect((request.thumbnail?.data as Uint8Array).byteLength).toBeLessThanOrEqual(256 * 1024)
  })

  it("uploads corrupt declared raster input without thumbnail or dimensions", async () => {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-corrupt-image-"))
    const file = path.join(dir, "corrupt.png")
    fs.writeFileSync(file, "not an image")
    const uploadSpy = vi.fn(async () => ({
      id: "att", filename: "corrupt.png", contentType: "image/png", size: 12, hasThumbnail: false,
    }))
    setApiForTesting(stubApi({ attachmentUpload: uploadSpy }))
    try {
      await main(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    const request = uploadSpy.mock.calls[0]![0]
    expect(request.thumbnail).toBeUndefined()
    expect(request.width).toBeUndefined()
    expect(request.height).toBeUndefined()
    expect(parseEnvelope(cap.lines())).toMatchObject({ success: { hasThumbnail: false } })
  })

  it("rejects corrupt declared raster input when its byte size requires a thumbnail", async () => {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-corrupt-large-image-"))
    const file = path.join(dir, "corrupt.png")
    fs.writeFileSync(file, new Uint8Array(256 * 1024 + 1))
    const uploadSpy = vi.fn()
    setApiForTesting(stubApi({ attachmentUpload: uploadSpy }))
    try {
      await main(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    expect(uploadSpy).not.toHaveBeenCalled()
    expect(parseEnvelope(cap.lines())).toMatchObject({ error: expect.stringContaining("required image preview") })
  })

  it.each([
    { extension: "html", contentType: "text/html" },
    { extension: "htm", contentType: "text/html" },
    { extension: "blend", contentType: "application/octet-stream" },
  ])("uploads .$extension files as $contentType", async ({ extension, contentType }) => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-attachment-upload-"));
    const file = path.join(dir, `prototype.${extension}`);
    const body = "<!doctype html><title>Motion prototype</title>";
    fs.writeFileSync(file, body);

    const uploadSpy = vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att_file",
      filename: req.file.filename,
      contentType: req.file.contentType ?? "application/octet-stream",
      size: req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size,
    }));
    setApiForTesting(stubApi({ attachmentUpload: uploadSpy }));

    try {
      await main([
        "message",
        "attachment",
        "upload",
        "--target",
        "/demo#0042/general",
        "--file",
        file,
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith({
      agentId: "agent_test",
      target: "/demo#0042/general",
      file: {
        data: new Uint8Array(Buffer.from(body)),
        filename: `prototype.${extension}`,
        contentType,
      },
    });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: {
        id: "att_file",
        filename: `prototype.${extension}`,
        contentType,
        size: Buffer.byteLength(body),
      },
    });
  });
});

describe("channel subscribe removed", () => {
  it("`channel subscribe ...` is no longer a recognized command", async () => {
    setApiForTesting(stubApi());
    await main(["channel", "subscribe", "mentions", "--channel", "/x/y"]);
    const env = parseEnvelope(cap.lines());
    expect("error" in env).toBe(true);
    expect(env.error).toContain("unknown command");
  });
});

describe("import side effects", () => {
  it("importing ./index does not invoke main() — guard evaluates false under vitest", async () => {
    const commander = await import("commander");
    const parseSpy = vi.spyOn(commander.Command.prototype, "parseAsync");
    vi.resetModules();
    try {
      await import("./index");
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });
});

describe("friend request", () => {
  it("prints the pending variant of the discriminated union verbatim", async () => {
    const friendRequestSpy = vi.fn(async () => ({
      friendshipId: "fr_1",
      status: "pending" as const,
      hint: "Your owner Bob needs to approve this request in DM.",
    }));
    setApiForTesting(stubApi({ friendRequest: friendRequestSpy }));
    await main(["friend", "request", "--username", "Alice#0042"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({
      success: {
        friendshipId: "fr_1",
        status: "pending",
        hint: "Your owner Bob needs to approve this request in DM.",
      },
    });
    expect(friendRequestSpy).toHaveBeenCalledWith(
      expect.objectContaining({ username: "Alice#0042" }),
    );
  });

  it("passes the sibling-accept variant through untouched (hint: null not collapsed)", async () => {
    setApiForTesting(
      stubApi({
        friendRequest: async () => ({ friendshipId: "fr_2", status: "accepted" as const, hint: null }),
      }),
    );
    await main(["friend", "request", "--username", "Yara#0042"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ success: { friendshipId: "fr_2", status: "accepted", hint: null } });
  });

  it("missing --username → error envelope, friendRequest never called", async () => {
    const friendRequestSpy = vi.fn(async () => ({ friendshipId: "x", status: "pending" as const, hint: "h" }));
    setApiForTesting(stubApi({ friendRequest: friendRequestSpy }));
    await main(["friend", "request"]);
    const env = parseEnvelope(cap.lines());
    expect(typeof env.error).toBe("string");
    expect(env.error).toContain("--username");
    expect(friendRequestSpy).not.toHaveBeenCalled();
  });

  it("surfaces code on an already_friends rejection, still one JSON line", async () => {
    const err = new Error("already friends") as Error & { code?: string };
    err.code = "already_friends";
    setApiForTesting(stubApi({ friendRequest: async () => { throw err; } }));
    await main(["friend", "request", "--username", "Bob#0042"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toBeDefined();
    expect(env.code).toBe("already_friends");
    expect("success" in env).toBe(false);
  });

  it("surfaces code on a blocked rejection, still one JSON line", async () => {
    const err = new Error("blocked") as Error & { code?: string };
    err.code = "blocked";
    setApiForTesting(stubApi({ friendRequest: async () => { throw err; } }));
    await main(["friend", "request", "--username", "Yara#0042"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toBeDefined();
    expect(env.code).toBe("blocked");
  });
});

describe("friend remove", () => {
  it("delegates --username to api.friendRemove and prints the result envelope", async () => {
    const friendRemoveSpy = vi.fn(async () => ({
      removed: true as const,
      friendshipId: "fr_ext_1",
      username: "Alice#0042",
      previousStatus: "accepted" as const,
    }));
    setApiForTesting(stubApi({ friendRemove: friendRemoveSpy }));
    await main(["friend", "remove", "--username", "Alice#0042"]);
    expect(friendRemoveSpy).toHaveBeenCalledWith({ agentId: "agent_test", username: "Alice#0042" });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: {
        removed: true,
        friendshipId: "fr_ext_1",
        username: "Alice#0042",
        previousStatus: "accepted",
      },
    });
  });

  it("missing --username → error envelope, friendRemove never called", async () => {
    const friendRemoveSpy = vi.fn(async () => ({
      removed: true as const,
      friendshipId: "fr_1",
      username: "Alice#0042",
      previousStatus: "accepted" as const,
    }));
    setApiForTesting(stubApi({ friendRemove: friendRemoveSpy }));
    await main(["friend", "remove"]);
    expect(friendRemoveSpy).not.toHaveBeenCalled();
    expect(parseEnvelope(cap.lines()).error).toMatch(/--username/);
  });
});

describe("daemon saved-machines", () => {
  it("returns the daemon-owned saved IDs in one envelope", async () => {
    await main(["daemon", "saved-machines", "--base-dir", "/saved/base"]);
    expect(parseEnvelope(cap.lines())).toEqual({ success: { machineIds: ["cm_saved_machine"] } });
    expect(mockSavedDaemonMachineIds).toHaveBeenCalledWith({ baseDir: "/saved/base" });
  });
});

describe("friend list", () => {
  it("prints the three buckets from a stubbed listFriends", async () => {
    const listFriendsSpy = vi.fn(async () => ({
      accepted: [
        {
          userId: "u_alice",
          handle: "Alice#0042",
          name: "Alice",
          bio: null,
          statusText: null,
          statusEmoji: null,
          presence: "online" as const,
        },
      ],
      pendingOutgoing: [],
      pendingIncoming: [],
    }));
    setApiForTesting(stubApi({ listFriends: listFriendsSpy }));
    await main(["friend", "list"]);
    const env = parseEnvelope(cap.lines());
    expect(env.success).toMatchObject({
      accepted: [expect.objectContaining({ handle: "Alice#0042", presence: "online" })],
      pendingOutgoing: [],
      pendingIncoming: [],
    });
  });

  it("prints empty buckets as [] (not null) so the parser sees a stable shape", async () => {
    setApiForTesting(
      stubApi({
        listFriends: async () => ({ accepted: [], pendingOutgoing: [], pendingIncoming: [] }),
      }),
    );
    await main(["friend", "list"]);
    const env = parseEnvelope(cap.lines());
    expect(env).toEqual({ success: { accepted: [], pendingOutgoing: [], pendingIncoming: [] } });
  });
});

describe("setting notification", () => {
  it("inspects and updates server, channel, thread, and DM notification levels and validates flags", async () => {
    const getNotificationSetting = vi.fn(async ({ target }: { target: string }) => ({
      target,
      scope: "server" as const,
      override: null,
      effective: "mentions" as const,
      serverDefault: "mentions" as const,
    }));
    const setNotificationSetting = vi.fn(async ({ target, level }: { target: string; level: "all" | "mentions" | "nothing" | "default" }) => ({
      target,
      scope: target.split("/").length > 2 ? ("channel" as const) : ("server" as const),
      override: level === "default" ? null : level,
      effective: level === "default" ? ("mentions" as const) : level,
      serverDefault: "mentions" as const,
    }));
    setApiForTesting(stubApi({ getNotificationSetting, setNotificationSetting }));

    await main(["setting", "notification", "--target", "/Studio#0042"]);
    expect(getNotificationSetting).toHaveBeenCalledWith({ target: "/Studio#0042" });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: {
        target: "/Studio#0042",
        scope: "server",
        override: null,
        effective: "mentions",
        serverDefault: "mentions",
      },
    });

    cap.lines().length = 0;
    await main(["setting", "notification", "--target", "/Studio#0042/general", "--level", "all"]);
    expect(setNotificationSetting).toHaveBeenCalledWith({ target: "/Studio#0042/general", level: "all" });

    cap.lines().length = 0;
    await main(["setting", "notification", "--target", "/Studio#0042/general/#12", "--level", "default"]);
    expect(setNotificationSetting).toHaveBeenLastCalledWith({ target: "/Studio#0042/general/#12", level: "default" });

    cap.lines().length = 0;
    await main(["setting", "notification", "--target", "/.dm/Alice#0001", "--level", "mentions"]);
    expect(setNotificationSetting).toHaveBeenLastCalledWith({ target: "/.dm/Alice#0001", level: "mentions" });

    cap.lines().length = 0;
    await main(["setting", "notification"]);
    expect(parseEnvelope(cap.lines()).error).toContain("--target");

    cap.lines().length = 0;
    await main(["setting", "notification", "--target", "/Studio#0042", "--level", "bogus"]);
    expect(parseEnvelope(cap.lines()).error).toContain("--level");

    cap.lines().length = 0;
    await main(["setting", "notification", "--target", "/Studio#0042/general#5", "--level", "all"]);
    expect(parseEnvelope(cap.lines()).error).toContain("message ref");

    cap.lines().length = 0;
    await main(["setting", "notification", "--target", "/Studio"]);
    expect(parseEnvelope(cap.lines()).error).toContain("name#0042");

    cap.lines().length = 0;
    await main(["setting", "notification", "--target", "/Studio#0042/"]);
    expect(parseEnvelope(cap.lines()).error).toContain("non-empty channel name");
  });
});

describe("setting profile", () => {
  it("rejects an empty command before calling ServerApi", async () => {
    const updateProfile = vi.fn();
    setApiForTesting(stubApi({ updateProfile }));
    await main(["setting", "profile"]);
    const env = parseEnvelope(cap.lines());
    expect(env.error).toContain("--set-bio")
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("accepts an empty bio as an explicit clear", async () => {
    const updateProfile = vi.fn(async () => ({ updated: ["bio" as const], bio: "" }));
    setApiForTesting(stubApi({ updateProfile }));
    await main(["setting", "profile", "--set-bio", ""]);
    expect(parseEnvelope(cap.lines())).toEqual({ success: { updated: ["bio"], bio: "" } });
    expect(updateProfile).toHaveBeenCalledWith({ bio: "" });
  });

  it("updates a non-empty bio without an avatar", async () => {
    const updateProfile = vi.fn(async () => ({ updated: ["bio" as const], bio: "Backend and infrastructure" }));
    setApiForTesting(stubApi({ updateProfile }));
    await main(["setting", "profile", "--set-bio", "Backend and infrastructure"]);
    expect(parseEnvelope(cap.lines())).toEqual({
      success: { updated: ["bio"], bio: "Backend and infrastructure" },
    });
    expect(updateProfile).toHaveBeenCalledWith({ bio: "Backend and infrastructure" });
  });

  it("updates an avatar without a bio", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const { encodeRasterWebp } = await import("./raster-image.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
    const file = path.join(dir, "avatar.webp");
    const pixels = new Uint8ClampedArray(64 * 64 * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 0x12; pixels[i + 1] = 0x34; pixels[i + 2] = 0x56; pixels[i + 3] = 0xff;
    }
    fs.writeFileSync(
      file,
      await encodeRasterWebp({ width: 64, height: 64, data: pixels }, 80),
    );
    const updateProfile = vi.fn(async () => ({
      updated: ["avatar" as const],
      avatarUrl: "/api/community/bots/agent_test/avatar",
    }));
    setApiForTesting(stubApi({ updateProfile }));
    await main(["setting", "profile", "--set-avatar", file]);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: {
        updated: ["avatar"],
        avatarUrl: "/api/community/bots/agent_test/avatar",
      },
    });
    expect(updateProfile).toHaveBeenCalledWith({
      avatar: expect.objectContaining({ filename: "avatar.webp", contentType: "image/webp" }),
    });
  });

  it("preflights and sends bio plus avatar in one logical request", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const { encodeRasterPng, readRasterMetadata } = await import("./raster-image.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
    const file = path.join(dir, "avatar.png");
    const pixels = new Uint8ClampedArray(512 * 512 * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 0x65; pixels[i + 1] = 0x43; pixels[i + 2] = 0x21; pixels[i + 3] = 0xff;
    }
    fs.writeFileSync(
      file,
      await encodeRasterPng({ width: 512, height: 512, data: pixels }),
    );
    const updateProfile = vi.fn(async () => ({
      updated: ["avatar" as const, "bio" as const],
      avatarUrl: "/api/community/bots/agent_test/avatar",
      bio: "infra",
    }));
    setApiForTesting(stubApi({ updateProfile }));
    await main(["setting", "profile", "--set-bio", "infra", "--set-avatar", file]);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: {
        updated: ["avatar", "bio"],
        avatarUrl: "/api/community/bots/agent_test/avatar",
        bio: "infra",
      },
    });
    expect(updateProfile).toHaveBeenCalledWith({
      bio: "infra",
      avatar: expect.objectContaining({ filename: "avatar.webp", contentType: "image/webp" }),
    });
    const uploaded = updateProfile.mock.calls[0]![0].avatar.data as Uint8Array;
    const meta = await readRasterMetadata(uploaded);
    expect(meta.width).toBe(256);
    expect(meta.height).toBe(256);
  });

  it("rejects an unsupported avatar before calling ServerApi", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
    const file = path.join(dir, "avatar.svg");
    fs.writeFileSync(file, "<svg/>");
    const updateProfile = vi.fn();
    setApiForTesting(stubApi({ updateProfile }));
    await main(["setting", "profile", "--set-avatar", file]);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(parseEnvelope(cap.lines()).error).toContain("png / jpeg / webp / gif");
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("rejects a missing avatar before calling ServerApi", async () => {
    const os = await import("os");
    const path = await import("path");
    const updateProfile = vi.fn();
    setApiForTesting(stubApi({ updateProfile }));
    const missing = path.join(os.tmpdir(), `missing-avatar-${Date.now()}.png`);
    await main(["setting", "profile", "--set-avatar", missing]);
    expect(parseEnvelope(cap.lines()).error).toContain("cannot read avatar");
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("rejects an oversize avatar before calling ServerApi", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
    const file = path.join(dir, "avatar.png");
    fs.writeFileSync(file, new Uint8Array(MAX_ICON_SOURCE_FILE_SIZE_BYTES + 1));
    const updateProfile = vi.fn();
    setApiForTesting(stubApi({ updateProfile }));
    await main(["setting", "profile", "--set-avatar", file]);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(parseEnvelope(cap.lines()).error).toContain("avatar too large");
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("rejects an empty avatar before calling ServerApi", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
    const file = path.join(dir, "avatar.png");
    fs.writeFileSync(file, "");
    const updateProfile = vi.fn();
    setApiForTesting(stubApi({ updateProfile }));
    await main(["setting", "profile", "--set-avatar", file]);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(parseEnvelope(cap.lines()).error).toContain("empty");
    expect(updateProfile).not.toHaveBeenCalled();
  });
});

describe("decodeTextEscapes", () => {
  it("decodes \\n to a real newline", () => {
    expect(decodeTextEscapes("a\\nb")).toBe("a\nb");
  });

  it("decodes \\n\\n to two newlines (the reported case)", () => {
    expect(decodeTextEscapes("a\\n\\nb")).toBe("a\n\nb");
  });

  it("decodes \\t and \\r", () => {
    expect(decodeTextEscapes("a\\tb\\rc")).toBe("a\tb\rc");
  });

  it("treats an escaped backslash as literal — \\\\n is NOT a newline (single-pass correctness)", () => {
    // Input chars: backslash, backslash, n  →  backslash, n (literal), no LF.
    expect(decodeTextEscapes("a\\\\nb")).toBe("a\\nb");
    expect(decodeTextEscapes("a\\\\nb")).not.toContain("\n");
  });

  it("passes an unknown escape through unchanged (backslash kept)", () => {
    expect(decodeTextEscapes("a\\qb")).toBe("a\\qb");
  });

  it("leaves a trailing lone backslash unchanged", () => {
    expect(decodeTextEscapes("ab\\")).toBe("ab\\");
  });

  it("leaves plain text (incl. UTF-8/emoji) untouched", () => {
    expect(decodeTextEscapes("€€ 🎉 no escapes")).toBe("€€ 🎉 no escapes");
  });
});

describe("message send — required bounded stdin body contract", () => {
  it("forwards stdin byte-for-byte without shell expansion or escape decoding", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const marker = path.join(os.tmpdir(), `alook-stdin-marker-${Date.now()}-${Math.random()}`);
    let sentText: string | undefined;
    setApiForTesting(
      stubApi({
        send: async (input: Parameters<ServerApi["send"]>[0]) => {
          sentText = input.content.text;
          return { state: "sent", message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" } };
        },
      }),
    );
    const literal = `  \`marker\` $(touch ${marker}) \${HOME} ' \\\" \\\\ a\\\\nb\n# markdown\n€€ 🎉  \n`;
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"], literal);
    expect(sentText).toBe(literal);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.each([
    ["body\nALOOK_MESSAGE_5211_MERGE_POLICY_2'\n", "body\n"],
    ['body\r\nALOOK_MESSAGE_7F3C"\r\n', "body\r\n"],
    ["body\n'ALOOK_MESSAGE_7F3C'\n", "body\n"],
  ])("removes a malformed final Alook heredoc marker from stdin", async (input, expected) => {
    let sentText: string | undefined;
    setApiForTesting(stubApi({
      send: async (request: Parameters<ServerApi["send"]>[0]) => {
        sentText = request.content.text;
        return { state: "sent", message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" } };
      },
    }));

    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin"],
      input,
    );

    expect(sentText).toBe(expected);
  });

  it("repairs the malformed heredoc tail before enforcing the 1 KiB boundary", async () => {
    const body = `${"a".repeat(1023)}\n`;
    let sentText: string | undefined;
    setApiForTesting(stubApi({
      send: async (request: Parameters<ServerApi["send"]>[0]) => {
        sentText = request.content.text;
        return { state: "sent", message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" } };
      },
    }));

    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin"],
      `${body}ALOOK_MESSAGE_BOUNDARY'\n`,
    );

    expect(Buffer.byteLength(body, "utf8")).toBe(1024);
    expect(sentText).toBe(body);
  });

  it.each([
    ["body\nALOOK_MESSAGE_7F3C\n"],
    ["body\nALOOK_MESSAGE_7F3C'\nmore\n"],
  ])("preserves marker-like stdin outside the malformed terminal boundary", async (input) => {
    let sentText: string | undefined;
    setApiForTesting(stubApi({
      send: async (request: Parameters<ServerApi["send"]>[0]) => {
        sentText = request.content.text;
        return { state: "sent", message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" } };
      },
    }));

    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin"],
      input,
    );

    expect(sentText).toBe(input);
  });

  it("decodes UTF-8 once after joining split stdin byte chunks", async () => {
    const literal = "€€ 🎉";
    const bytes = Buffer.from(literal, "utf8");
    const input = Readable.from([bytes.subarray(0, 1), bytes.subarray(1, 4), bytes.subarray(4)]) as CliInputStream;
    let sentText: string | undefined;
    setApiForTesting(stubApi({
      send: async (request: Parameters<ServerApi["send"]>[0]) => {
        sentText = request.content.text;
        return { state: "sent", message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" } };
      },
    }));
    await main(["message", "send", "--target", "/s#0042/general", "--stdin"], { stdin: input });
    expect(sentText).toBe(literal);
  });

  it("accepts an exact 1024-byte stdin body", async () => {
    const body = "a".repeat(1024);
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin"],
      body,
    );

    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: body } }));
  });

  it.each([
    ["ASCII", "a".repeat(1025), 1025],
    ["multibyte UTF-8", "€".repeat(342), 1026],
  ])("rejects an oversized %s stdin body before sending", async (_label, body, expectedBytes) => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin"],
      body,
    );

    expect(parseEnvelope(cap.lines()).error).toBe(
      `message send: --stdin body is ${expectedBytes} bytes; max 1024. Rewrite it before retrying.\n\n` +
      MESSAGE_SEND_STDIN_POLICY,
    );
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("caps plain message send --stdin reading at 64 KiB to prevent unbounded memory buffering", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin"],
      "x".repeat(64 * 1024 + 1),
    );

    expect(parseEnvelope(cap.lines()).error).toBe(
      `message send: --stdin body exceeds 1024 bytes (read stopped at 65536 bytes). Rewrite it before retrying.\n\n` +
      MESSAGE_SEND_STDIN_POLICY,
    );
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("surfaces CliError cleanly without double-wrapping when --file exceeds maxBytes", async () => {
    const fs = await import("node:fs");
    const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
    const tmp = fs.mkdtempSync(join(tmpdir(), "alook-cli-file-limit-"));
    const oversized = join(tmp, "huge.md");
    try {
      fs.writeFileSync(oversized, "b".repeat(ALOOK_DOC_MAX_BYTES + 1), "utf8");
      const pageWriteSpy = vi.fn();
      setApiForTesting(stubApi({ pageDocWrite: pageWriteSpy }));

      await main(["page", "write", "--id", "page_001", "--if-match", '"v1"', "--file", oversized]);

      const error = parseEnvelope(cap.lines()).error ?? "";
      expect(error).toContain(`input exceeds ${ALOOK_DOC_MAX_BYTES} UTF-8 bytes`);
      expect(error).not.toContain("cannot read file:");
      expect(pageWriteSpy).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails fast when --stdin is attached to a TTY", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"], "", true);
    expect(parseEnvelope(cap.lines()).error).toContain("requires piped input");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("allows whitespace-only stdin only when an attachment is present", async () => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"], "   \n");
    expect(parseEnvelope(cap.lines()).error).toContain("--stdin");
    expect(sendSpy).not.toHaveBeenCalled();

    cap.lines().length = 0;
    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin", "--attachment", "att_1"],
      "   \n",
    );
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: "   \n" } }));
  });

  it("validates the repaired body before sending", async () => {
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" },
    }));
    setApiForTesting(stubApi({ send: sendSpy }));

    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--stdin"],
      "ALOOK_MESSAGE_ONLY'\n",
    );
    expect(parseEnvelope(cap.lines()).error).toContain("--stdin");
    expect(sendSpy).not.toHaveBeenCalled();

    cap.lines().length = 0;
    await mainWithStdin(
      [
        "message", "send", "--target", "/s#0042/general", "--stdin",
        "--attachment", "att_1",
      ],
      "ALOOK_MESSAGE_ONLY'\n",
    );
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: "" } }));
  });

  it("requires --stdin even when an attachment is present", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));
    await main(["message", "send", "--target", "/s#0042/general", "--attachment", "att_1"]);
    expect(parseEnvelope(cap.lines()).error).toContain("required option '--stdin'");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects empty EOF without an attachment", async () => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--stdin"], "");
    expect(parseEnvelope(cap.lines()).error).toContain("--stdin");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("documents required bounded stdin and removes file/text body inputs from send help", async () => {
    await main(["message", "send", "-h"]);
    const help = cap.lines().join("");
    expect(help).toContain("--stdin");
    expect(help).toContain("max 1 KiB");
    expect(help).not.toContain("--file");
    expect(help).not.toContain("--text");
  });

  it.each(["--file", "--text"])("removes %s from the public parser", async (removedOption) => {
    const sendSpy = vi.fn();
    setApiForTesting(stubApi({ send: sendSpy }));
    await mainWithStdin([
      "message", "send", "--target", "/s#0042/general", "--stdin", removedOption, "legacy",
    ]);
    expect(parseEnvelope(cap.lines()).error).toContain(`unknown option '${removedOption}'`);
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe("commit", () => {
  it.each([false, true])("records the literal piped log with no-reset=%s", async (noReset) => {
    const commit = vi.fn(async (req: Parameters<ServerApi["commit"]>[0]) => ({ committed: true as const, no: 3, reset: req.reset }));
    setApiForTesting(stubApi({ commit }));
    const log = "  I reviewed corrections.\nNext: finish the remaining source. 🎉\n";
    await mainWithStdin(["commit", "--stdin", ...(noReset ? ["--no-reset"] : [])], log);
    expect(commit).toHaveBeenCalledWith({ log, reset: !noReset });
    expect(parseEnvelope(cap.lines())).toEqual({ success: { committed: true, no: 3, reset: !noReset } });
  });
  it("reads a literal file and rejects conflicting sources", async () => {
    const fs = await import("node:fs");
    const dir = fs.mkdtempSync(join(tmpdir(), "commit-cli-"));
    const file = `${dir}/log.md`;
    const log = "  I checked € and emoji 🎉.\n";
    fs.writeFileSync(file, log);
    const commit = vi.fn(async (req: Parameters<ServerApi["commit"]>[0]) => ({ committed: true as const, no: 0, reset: req.reset }));
    setApiForTesting(stubApi({ commit }));
    try {
      await main(["commit", "--file", file]);
      expect(commit).toHaveBeenCalledWith({ log, reset: true });
      cap.lines().length = 0;
      commit.mockClear();
      await mainWithStdin(["commit", "--file", file, "--stdin"], log);
      expect(parseEnvelope(cap.lines()).error).toContain("mutually exclusive");
      expect(commit).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it.each(["", " \n", "x".repeat(10241), "🎉".repeat(2561)])("rejects an invalid log without invoking the daemon (%#)", async (log) => {
    const commit = vi.fn();
    setApiForTesting(stubApi({ commit }));
    await mainWithStdin(["commit", "--stdin"], log);
    expect(parseEnvelope(cap.lines()).error).toBeTypeOf("string");
    expect(commit).not.toHaveBeenCalled();
  });
  it("accepts exactly 10240 UTF-8 bytes", async () => {
    const commit = vi.fn(async () => ({ committed: true as const, no: 0, reset: false }));
    setApiForTesting(stubApi({ commit }));
    await mainWithStdin(["commit", "--stdin", "--no-reset"], "🎉".repeat(2560));
    expect(commit).toHaveBeenCalledOnce();
  });
  it.each([["commit"], ["commit", "--file", "/nonexistent/commit-log"], ["commit", "--handoff", "legacy"], ["nap"]])("rejects missing input, unavailable files and removed commands: %j", async (args) => {
    const commit = vi.fn(); setApiForTesting(stubApi({ commit }));
    await main(args);
    expect(parseEnvelope(cap.lines()).error).toBeTypeOf("string");
    expect(commit).not.toHaveBeenCalled();
  });
  it("documents commit and its input limit without the old command", async () => {
    await main(["commit", "-h"]);
    expect(cap.lines().join("")).toContain("--no-reset");
    expect(cap.lines().join("")).toContain("10 KiB");
    expect(cap.lines().join("")).not.toContain("--handoff");
    cap.lines().length = 0;
    await main(["-h"]);
    expect(cap.lines().join("")).not.toMatch(/\bnap\b/);
  });
});

describe("platform main CLI envelopes", () => {
  it("prints batch field errors as one JSON line through main", async () => {
    setApiForTesting(stubApi({ platformBot: async () => { throw Object.assign(new Error("Unsupported effort"), { code: "INVALID_REASONING_EFFORT", platformDetails: { itemIndex: 2, field: "reasoningEffort", allowedValues: ["low"] } }) } }))
    await main(["platform", "bot", "--create", JSON.stringify({ name: "Reviewer", machineId: "machine", backendId: "codex", reason: "Independent check" })])
    expect(parseEnvelope(cap.lines())).toEqual({ error: "Unsupported effort", code: "INVALID_REASONING_EFFORT", itemIndex: 2, field: "reasoningEffort", allowedValues: ["low"] })
  })
  it("prints refresh failures directly through the real main error path", async () => {
    setApiForTesting(stubApi({ platformMachine: async () => { throw Object.assign(new Error("Target machine is offline"), { code: "MACHINE_OFFLINE", platformDetails: { machineId: "machine" } }) } }))
    await main(["platform", "machine", "--models", "--id", "machine", "--backend", "codex", "--refresh"])
    expect(parseEnvelope(cap.lines())).toEqual({ error: "Target machine is offline", code: "MACHINE_OFFLINE", machineId: "machine" })
  })
})


describe("platform feedback stdin", () => {
  it("preserves split Unicode bytes and literal whitespace", async () => {
    const text = "  中文😀\n\\n  ";
    const bytes = Buffer.from(text);
    const platformFeedback = vi.fn(async () => ({ id: "feedback", createdAt: "now" }));
    setApiForTesting(stubApi({ platformFeedback }));
    const stdin = Readable.from([bytes.subarray(0, 4), bytes.subarray(4, 9), bytes.subarray(9)]) as CliInputStream;
    await main(["platform", "feedback", "--stdin"], { stdin });
    expect(platformFeedback).toHaveBeenCalledWith({ text });
    expect(parseEnvelope(cap.lines())).toEqual({ success: { id: "feedback", createdAt: "now" } });
  });
  it.each([["", false], [" \n", false], ["😀".repeat(2560) + "a", false], ["feedback", true]])("rejects invalid stdin before transport", async (text, tty) => {
    const platformFeedback = vi.fn();
    setApiForTesting(stubApi({ platformFeedback }));
    await mainWithStdin(["platform", "feedback", "--stdin"], text, tty);
    expect(platformFeedback).not.toHaveBeenCalled();
    expect(parseEnvelope(cap.lines()).error).toBeTypeOf("string");
  });
});

it("uploads a Page via page upload and attaches only its id on message send, retaining reminder behavior", async () => {
  const fs = await import("node:fs/promises");
  const folder = await fs.mkdtemp(join(tmpdir(), "page-cli-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64");
  const coverPath = join(folder, "cover.png");
  await fs.writeFile(join(folder, ".artifact.json"), JSON.stringify({ type: "page", title: "Test" }));
  await fs.writeFile(join(folder, "index.html"), "<title>Test</title>");
  await fs.writeFile(coverPath, png);
  const upload = vi.fn(async () => ({ id: "archive-id", filename: "page.zip", contentType: "application/zip", size: 17 }));
  const send = vi.fn(stubApi().send);
  const pageCreate = vi.fn(async () => ({ kind: "alook_page" as const, id: "page_existing", type: "page", title: "Test" }));
  const pageCover = vi.fn(async () => ({ id: "page_existing", etag: "revision" }));
  setApiForTesting(stubApi({ attachmentUpload: upload, pageCreate, pageCover, send }));
  try {
    await mainWithStdin(["message", "send", "--page", folder, "--target", "/s#0042/general", "--stdin"], "Review this Page");
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ error: expect.stringContaining("Page id") });
    expect(upload).not.toHaveBeenCalled();
    expect(pageCreate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    expect(await main(["page", "upload", "--dir", folder, "--title", "Custom Title", "--cover", coverPath])).toBe(0);
    expect(upload).toHaveBeenCalledOnce();
    expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "archive-id", title: "Custom Title" });
    expect(pageCover).toHaveBeenCalledWith({ id: "page_existing", data: new Uint8Array(png), contentType: "image/png" });
    expect(await mainWithStdin(["message", "send", "--page", "page_existing", "--target", "/s#0042/general", "--stdin"], "Review this Page")).toBe(0);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ page: { id: "page_existing" }, content: { text: "Review this Page" }, nonce: expect.any(String) }));
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
});

it("reuses a live Page id without a file upload or resource creation", async () => {
  const upload = vi.fn(); const pageCreate = vi.fn(); const send = vi.fn(stubApi().send);
  setApiForTesting(stubApi({ attachmentUpload: upload, pageCreate, send }));
  await mainWithStdin(["message", "send", "--page", "page_shared", "--target", "/s#0042/general", "--stdin"], "Shared");
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ page: { id: "page_shared" } }));
  expect(upload).not.toHaveBeenCalled(); expect(pageCreate).not.toHaveBeenCalled();
});

it("page upload auto-captures a local cover before any network call when --cover is omitted, fails pre-network on capture error, and supports --cover override", async () => {
  const fs = await import("node:fs/promises"); const folder = await fs.mkdtemp(join(tmpdir(), "page-upload-cli-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64");
  const coverPath = join(folder, "cover.png");
  const upload = vi.fn(async () => ({ id: "archive-id", filename: "page.zip", contentType: "application/zip", size: 17 }));
  const pageCreate = vi.fn(async () => ({ kind: "alook_page" as const, id: "page_uploaded", type: "page", title: "Test" }));
  const pageCover = vi.fn(async () => ({ id: "page_uploaded", etag: "revision" }));
  const localCapture = vi.fn(async () => ({ data: new Uint8Array(png), contentType: "image/png" as const, type: "page", width: 1280, height: 800 }));
  setApiForTesting(stubApi({ attachmentUpload: upload, pageCreate, pageCover }));
  setLocalPageCoverCapturerForTesting(localCapture);
  try {
    await fs.writeFile(coverPath, png);
    await main(["page", "upload", "--dir", folder]);
    expect(upload).not.toHaveBeenCalled(); expect(pageCreate).not.toHaveBeenCalled(); expect(localCapture).not.toHaveBeenCalled();

    await fs.writeFile(join(folder, ".artifact.json"), JSON.stringify({ type: "page" }));
    await fs.writeFile(join(folder, "index.html"), "<title>Test</title>");

    localCapture.mockRejectedValueOnce(new Error("no local browser found"));
    await main(["page", "upload", "--dir", folder]);
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ error: expect.stringContaining("no local browser") });
    expect(upload).not.toHaveBeenCalled(); expect(pageCreate).not.toHaveBeenCalled();

    expect(await main(["page", "upload", "--dir", folder])).toBe(0);
    expect(localCapture).toHaveBeenCalledTimes(2);
    expect(localCapture.mock.invocationCallOrder[1]).toBeLessThan(upload.mock.invocationCallOrder[0]!);
    expect(upload).toHaveBeenCalledOnce(); expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "archive-id" });
    expect(pageCover).toHaveBeenCalledWith({ id: "page_uploaded", data: new Uint8Array(png), contentType: "image/png" });
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ success: { id: "page_uploaded" } });

    expect(await main(["page", "upload", "--dir", folder, "--cover", coverPath])).toBe(0);
    expect(localCapture).toHaveBeenCalledTimes(2);
    expect(pageCover).toHaveBeenCalledTimes(2);
  } finally {
    setLocalPageCoverCapturerForTesting(null);
    await fs.rm(folder, { recursive: true, force: true });
  }
});

it("lists the bot's own Page total and deletes by id through the canonical resource APIs", async () => {
  const pageList = vi.fn(async () => ({ total: 3, pages: [] })); const pageDelete = vi.fn(async () => ({ deleted: true as const }));
  setApiForTesting(stubApi({ pageList, pageDelete }));
  await main(["page", "list", "--limit", "100", "--cursor", "next-page"]);
  expect(pageList).toHaveBeenCalledWith({ limit: 100, cursor: "next-page" });
  expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ success: { total: 3 } });
  await main(["page", "list", "--limit", "101"]);
  expect(pageList).toHaveBeenCalledTimes(1);
  await main(["page", "delete", "--id", "page_owned"]);
  expect(pageDelete).toHaveBeenCalledWith({ id: "page_owned" });
  expect(JSON.parse(cap.lines().at(-1)!)).toEqual({ success: { deleted: true } });
});

it("uploads, reads, and writes Markdown Docs with ETag optimistic locking without local preview capture", async () => {
  const fs = await import("node:fs/promises");
  const folder = await fs.mkdtemp(join(tmpdir(), "doc-cli-"));
  const docPath = join(folder, "spec.md");
  await fs.writeFile(docPath, "# Launch Spec\n\nPlain Markdown in R2.\n");
  const upload = vi.fn(async () => ({ id: "md-att-1", filename: "spec.md", contentType: "text/markdown", size: 36 }));
  const pageCreate = vi.fn(async () => ({
    kind: "alook_page" as const,
    id: "page_doc_1",
    type: "docs",
    title: "Launch Spec",
    excerpt: "Plain Markdown in R2.",
  }));
  const pageDocRead = vi.fn(async () => ({
    id: "page_doc_1",
    type: "docs" as const,
    title: "Launch Spec",
    markdown: "# Launch Spec\n\nPlain Markdown in R2.\n",
    etag: "etag_v1",
    updatedAt: "2026-12-10T12:00:00.000Z",
    canEdit: true,
    canManageShare: false,
  }));
  const pageDocWrite = vi.fn(async () => ({
    id: "page_doc_1",
    type: "docs" as const,
    title: "Updated Spec",
    markdown: "# Updated Spec\n\nShipped.\n",
    etag: "etag_v2",
    updatedAt: "2026-12-10T12:05:00.000Z",
    canEdit: true,
    canManageShare: false,
  }));
  const localCapture = vi.fn();
  setApiForTesting(stubApi({ attachmentUpload: upload, pageCreate, pageDocRead, pageDocWrite }));
  setLocalPageCoverCapturerForTesting(localCapture);
  try {
    expect(await main(["page", "upload", "--file", docPath, "--title", "Launch Spec"])).toBe(0);
    expect(localCapture).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({
      file: expect.objectContaining({ filename: "spec.md", contentType: "text/markdown" }),
    }));
    expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "md-att-1", type: "docs", title: "Launch Spec" });

    expect(await main(["page", "read", "--id", "page_doc_1"])).toBe(0);
    expect(pageDocRead).toHaveBeenCalledWith({ id: "page_doc_1" });
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ success: { id: "page_doc_1", etag: "etag_v1" } });

    expect(await mainWithStdin(["page", "write", "--id", "page_doc_1", "--if-match", "etag_v1", "--title", "Updated Spec", "--stdin"], "# Updated Spec\n\nShipped.\n")).toBe(0);
    expect(pageDocWrite).toHaveBeenCalledWith({
      id: "page_doc_1",
      markdown: "# Updated Spec\n\nShipped.\n",
      ifMatch: "etag_v1",
      title: "Updated Spec",
    });
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ success: { etag: "etag_v2" } });
  } finally {
    setLocalPageCoverCapturerForTesting(null);
    await fs.rm(folder, { recursive: true, force: true });
  }
});

it("uploads Alook Slides via page upload --slides (auto-capturing Slide 1 cover, supporting --cover override & rollback) and uploads assets via page asset upload", async () => {
  const fs = await import("node:fs/promises");
  const folder = await fs.mkdtemp(join(tmpdir(), "alook-slides-cli-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64");
  const capturedPng = new Uint8Array(png);
  const upload = vi.fn(async () => ({ id: "att_slides_1" }));
  const pageCreate = vi.fn(async () => ({ kind: "alook_page" as const, id: "page_slides_1", type: "slides", title: "Deck" }));
  const pageCover = vi.fn(async () => ({ id: "page_slides_1", etag: "cov_1" }));
  const pageDelete = vi.fn(async () => ({ deleted: true as const }));
  const slidesCapture = vi.fn(async () => ({
    data: capturedPng,
    contentType: "image/png" as const,
    type: "slides",
    width: 1280,
    height: 800,
  }));
  const pageAssetUpload = vi.fn(async () => ({
    path: "./assets/abc123.png",
    name: "abc123.png",
    contentType: "image/png",
    size: png.byteLength,
    url: "/api/community/pages/page_slides_1/assets/abc123.png",
  }));
  setApiForTesting(stubApi({ attachmentUpload: upload, pageCreate, pageCover, pageDelete, pageAssetUpload }));
  setLocalSlidesCoverCapturerForTesting(slidesCapture);

  try {
    // 1. Single markdown file auto-captures Slide 1 cover and uploads via pageCover
    const mdFile = join(folder, "deck.md");
    await fs.writeFile(mdFile, "# Deck\n\n---\n\n## Slide 2\n");
    expect(await main(["page", "upload", "--slides", mdFile])).toBe(0);
    expect(slidesCapture).toHaveBeenCalledWith({ markdown: "# Deck\n\n---\n\n## Slide 2\n", title: undefined });
    expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "att_slides_1", type: "slides" });
    expect(pageCover).toHaveBeenCalledWith({ id: "page_slides_1", data: capturedPng, contentType: "image/png" });

    // 2. Directory deck with theme.css + assets passes both to slidesCapture and uploads zip + cover
    const deckDir = join(folder, "deck-dir");
    await fs.mkdir(join(deckDir, "assets"), { recursive: true });
    await fs.writeFile(join(deckDir, "slides.md"), "# Deck Dir\n\n![Hero](./assets/hero.png)\n");
    await fs.writeFile(join(deckDir, "theme.css"), ":root { --slide-accent: #C84B31; }\n");
    await fs.writeFile(join(deckDir, "assets", "hero.png"), png);
    expect(await main(["page", "upload", "--slides", deckDir, "--title", "Custom Deck"])).toBe(0);
    expect(slidesCapture).toHaveBeenLastCalledWith({
      markdown: "# Deck Dir\n\n![Hero](./assets/hero.png)\n",
      themeCss: ":root { --slide-accent: #C84B31; }\n",
      title: "Custom Deck",
      assetsDir: join(deckDir, "assets"),
    });
    expect(upload).toHaveBeenLastCalledWith(expect.objectContaining({
      file: expect.objectContaining({ filename: "slides.zip", contentType: "application/zip" }),
    }));
    expect(pageCreate).toHaveBeenLastCalledWith({ archiveAttachmentId: "att_slides_1", type: "slides", title: "Custom Deck" });
    expect(pageCover).toHaveBeenCalledTimes(2);

    // 3. Explicit --cover override skips auto-capture and uploads provided image
    const imgPath = join(folder, "extra.png");
    await fs.writeFile(imgPath, png);
    slidesCapture.mockClear();
    expect(await main(["page", "upload", "--slides", mdFile, "--cover", imgPath])).toBe(0);
    expect(slidesCapture).not.toHaveBeenCalled();
    expect(pageCover).toHaveBeenCalledTimes(3);
    expect(pageCover).toHaveBeenLastCalledWith({ id: "page_slides_1", data: new Uint8Array(png), contentType: "image/png" });

    // 4. Cover upload failure rolls back newly created Slides page (and reports page delete cmd if rollback fails)
    pageCover.mockRejectedValueOnce(new Error("forbidden"));
    cap.lines().length = 0;
    await main(["page", "upload", "--slides", mdFile, "--cover", imgPath]);
    expect(pageDelete).toHaveBeenCalledWith({ id: "page_slides_1" });
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ error: expect.stringContaining("rolled back Slides creation") });

    pageCover.mockRejectedValueOnce(new Error("forbidden"));
    pageDelete.mockRejectedValueOnce(new Error("delete unavailable"));
    cap.lines().length = 0;
    await main(["page", "upload", "--slides", mdFile, "--cover", imgPath]);
    expect(cap.lines().at(-1)!).toContain("Slides page_slides_1 was created");
    expect(cap.lines().at(-1)!).toContain("page delete --id page_slides_1");

    // 5. page asset upload works cleanly
    expect(await main(["page", "asset", "upload", "--id", "page_slides_1", "--file", imgPath])).toBe(0);
    expect(pageAssetUpload).toHaveBeenCalledWith({
      id: "page_slides_1",
      data: new Uint8Array(png),
      contentType: "image/png",
      filename: "extra.png",
    });
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ success: { path: "./assets/abc123.png" } });

    // 6. Error paths: --cover with --file (Docs), missing slides.md in dir, non-image asset
    cap.lines().length = 0;
    await main(["page", "upload", "--file", mdFile, "--cover", imgPath]);
    expect(JSON.parse(cap.lines().at(-1)!).error).toContain("--cover");

    const emptyDir = join(folder, "no-slides");
    await fs.mkdir(emptyDir, { recursive: true });
    cap.lines().length = 0;
    await main(["page", "upload", "--slides", emptyDir]);
    expect(JSON.parse(cap.lines().at(-1)!).error).toContain("slides.md");

    const badImg = join(folder, "bad.svg");
    await fs.writeFile(badImg, "<svg/>");
    cap.lines().length = 0;
    await main(["page", "asset", "upload", "--id", "page_slides_1", "--file", badImg]);
    expect(JSON.parse(cap.lines().at(-1)!).error).toContain("PNG, JPEG, WebP, or GIF");
  } finally {
    setLocalSlidesCoverCapturerForTesting(null);
    await fs.rm(folder, { recursive: true, force: true });
  }
});

it("uploads required cover only during page upload and rejects removed cover commands/flags", async () => {
 const fs = await import("node:fs/promises"); const dir = await fs.mkdtemp(join(tmpdir(), "page-cli-cover-"));
 const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64");
 const pageCover = vi.fn(async () => ({ id: "page_created", etag: "revision" })); const send = vi.fn(stubApi().send);
 const pageCreate = vi.fn(async () => ({ kind: "alook_page" as const, id: "page_created", type: "page", title: "Test" }));
 const upload = vi.fn(async () => ({ id: "archive" })); setApiForTesting(stubApi({ pageCreate, pageCover, attachmentUpload: upload, send }));
 try {
  const coverPath = join(dir, "cover.png");
  await fs.writeFile(join(dir, ".artifact.json"), JSON.stringify({ type: "page", title: "Test" })); await fs.writeFile(join(dir, "index.html"), "<h1>Hello</h1>"); await fs.writeFile(coverPath, png);
  expect(await main(["page", "upload", "--dir", dir, "--cover", coverPath])).toBe(0);
  expect(pageCover).toHaveBeenCalledWith({ id: "page_created", data: new Uint8Array(png), contentType: "image/png" });
  expect(pageCreate.mock.invocationCallOrder[0]).toBeLessThan(pageCover.mock.invocationCallOrder[0]!);
  expect(await mainWithStdin(["message", "send", "--target", "/demo#0042/general", "--page", "page_created", "--stdin"], "Look")).toBe(0);
  expect(send).toHaveBeenCalledOnce(); expect(upload).toHaveBeenCalledOnce(); expect(pageCover).toHaveBeenCalledOnce();
  await mainWithStdin(["message", "send", "--target", "/demo#0042/general", "--page", "page_created", "--page-cover", coverPath, "--stdin"], "Look");
  expect(JSON.parse(cap.lines().at(-1)!)).toHaveProperty("error");
  await main(["page", "cover", "--id", "page_created", "--file", coverPath]);
  expect(JSON.parse(cap.lines().at(-1)!)).toHaveProperty("error");
  expect(pageCover).toHaveBeenCalledOnce();
 } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
it("rolls back a newly created Page when cover upload fails, and reports page_id if rollback also fails", async () => {
 const fs = await import("node:fs/promises"); const dir = await fs.mkdtemp(join(tmpdir(), "page-cli-cover-"));
 const upload = vi.fn(async () => ({ id: "archive" })); const pageCreate = vi.fn(async () => ({ kind: "alook_page" as const, id: "page_partial", type: "page", title: "Test" }));
 const pageCover = vi.fn(async () => { throw new Error("forbidden"); });
 const pageDelete = vi.fn(async () => ({ deleted: true as const }));
 setApiForTesting(stubApi({ attachmentUpload: upload, pageCreate, pageCover, pageDelete }));
 try {
  const coverPath = join(dir, "cover.png");
  await fs.writeFile(join(dir, ".artifact.json"), JSON.stringify({ type: "page" })); await fs.writeFile(join(dir, "index.html"), "Hello"); await fs.writeFile(coverPath, "<svg/>");
  await main(["page", "upload", "--dir", dir, "--cover", coverPath]); expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ error: expect.stringContaining("PNG") }); expect(upload).not.toHaveBeenCalled();
  await fs.writeFile(coverPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64"));
  await main(["page", "upload", "--dir", dir, "--cover", coverPath]);
  expect(pageDelete).toHaveBeenCalledWith({ id: "page_partial" });
  expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ error: expect.stringContaining("rolled back") });

  pageDelete.mockRejectedValueOnce(new Error("delete unavailable"));
  await main(["page", "upload", "--dir", dir, "--cover", coverPath]);
  expect(cap.lines().at(-1)!).toContain("page_partial was created"); expect(cap.lines().at(-1)!).toContain("page delete --id page_partial");
 } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it("updates an existing static HTML Page in place with page upload --id, preserving cover when omitted and never deleting on cover error", async () => {
  const fs = await import("node:fs/promises");
  const dir = await fs.mkdtemp(join(tmpdir(), "page-cli-update-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64");
  const localCapture = vi.fn(async () => ({ data: new Uint8Array(png), contentType: "image/png" as const, width: 1280, height: 800 }));
  const upload = vi.fn(async () => ({ id: "att_v2" }));
  const pageUpdate = vi.fn(async () => ({ kind: "alook_page" as const, id: "page_existing", type: "page", title: "Updated Title" }));
  const pageCreate = vi.fn();
  const pageCover = vi.fn(async () => ({ id: "page_existing", etag: "rev2" }));
  const pageDelete = vi.fn();
  setLocalPageCoverCapturerForTesting(localCapture);
  setApiForTesting(stubApi({ attachmentUpload: upload, pageCreate, pageUpdate, pageCover, pageDelete }));
  try {
    await fs.writeFile(join(dir, "index.html"), "<h1>v2</h1>");
    const mdPath = join(dir, "note.md");
    await fs.writeFile(mdPath, "# Note");
    const coverPath = join(dir, "cover.png");
    await fs.writeFile(coverPath, png);

    // 1. Update without --cover: preserves cover (does not run local preview capture or pageCover) and does not call pageCreate.
    cap.lines().length = 0;
    expect(await main(["page", "upload", "--id", "page_existing", "--dir", dir])).toBe(0);
    expect(pageCreate).not.toHaveBeenCalled();
    expect(localCapture).not.toHaveBeenCalled();
    expect(pageCover).not.toHaveBeenCalled();
    expect(pageUpdate).toHaveBeenCalledWith({ id: "page_existing", archiveAttachmentId: "att_v2" });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: { kind: "alook_page", id: "page_existing", type: "page", title: "Updated Title" },
    });

    // 2. Update with --title and --cover: updates archive then replaces cover in place.
    cap.lines().length = 0;
    expect(await main(["page", "upload", "--id", "page_existing", "--dir", dir, "--title", "Custom v2", "--cover", coverPath])).toBe(0);
    expect(pageUpdate).toHaveBeenLastCalledWith({ id: "page_existing", archiveAttachmentId: "att_v2", title: "Custom v2" });
    expect(pageCover).toHaveBeenCalledWith({ id: "page_existing", data: new Uint8Array(png), contentType: "image/png" });

    // 3. Cover failure on --id update must NEVER delete the live page.
    pageCover.mockRejectedValueOnce(new Error("r2 timeout"));
    cap.lines().length = 0;
    await main(["page", "upload", "--id", "page_existing", "--dir", dir, "--cover", coverPath]);
    expect(pageDelete).not.toHaveBeenCalled();
    expect(parseEnvelope(cap.lines()).error).toContain("page_existing was updated");

    // 4. Rejects --id with --file, --slides, or empty --id.
    cap.lines().length = 0;
    await main(["page", "upload", "--id", "page_existing", "--file", mdPath]);
    expect(parseEnvelope(cap.lines()).error).toContain("--id is only supported for --dir");

    cap.lines().length = 0;
    await main(["page", "upload", "--id", "page_existing", "--slides", mdPath]);
    expect(parseEnvelope(cap.lines()).error).toContain("--id is only supported for --dir");

    cap.lines().length = 0;
    await main(["page", "upload", "--id", "   ", "--dir", dir]);
    expect(parseEnvelope(cap.lines()).error).toContain("--id cannot be empty");

    // 5. Missing pageUpdate method on stub client fails cleanly before upload.
    setApiForTesting(stubApi({ attachmentUpload: upload, pageCreate, pageCover, pageDelete }));
    cap.lines().length = 0;
    await main(["page", "upload", "--id", "page_existing", "--dir", dir]);
    expect(parseEnvelope(cap.lines()).error).toContain("not supported by current API client");
  } finally {
    setLocalPageCoverCapturerForTesting(null);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("page preview requires --out and rejects removed legacy page guide / page local subcommands", async () => {
  const fs = await import("node:fs/promises");
  const tmp = await fs.mkdtemp(join(tmpdir(), "page-static-cli-"));
  try {
    await fs.writeFile(join(tmp, "index.html"), "<h1>Static</h1>");
    cap.lines().length = 0;
    await main(["page", "preview", "--dir", tmp]);
    expect(parseEnvelope(cap.lines()).error).toContain("--out <path> is required");

    cap.lines().length = 0;
    await main(["page", "guide", "--type", "docs"]);
    expect(parseEnvelope(cap.lines()).error).toBeDefined();

    cap.lines().length = 0;
    await main(["page", "local", "check", tmp]);
    expect(parseEnvelope(cap.lines()).error).toBeDefined();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

describe("message send --external-ref", () => {
  it("sends an external IM reply via api.externalSend without requiring --remind-after", async () => {
    const externalSend = vi.fn(async () => ({
      state: "sent" as const,
      externalRef: "ext_tg_abc123",
      platform: "telegram" as const,
      messageId: "99",
      pii: { triggeredFilters: [{ id: "f1", name: "phone" }] },
    }));
    setApiForTesting(stubApi({ externalSend }));

    const code = await mainWithStdin(["message", "send", "--external-ref", "ext_tg_abc123", "--stdin"], "Reply body");
    expect(code).toBe(0);
    expect(externalSend).toHaveBeenCalledWith({
      externalRef: "ext_tg_abc123",
      text: "Reply body",
    });
    expect(parseEnvelope(cap.lines())).toEqual({
      success: {
        sent: "ext_tg_abc123",
        platform: "telegram",
        messageId: "99",
        pii: { triggeredFilters: [{ id: "f1", name: "phone" }] },
      },
    });
  });

  it("rejects combining --external-ref with --target or Alook-only message flags", async () => {
    const externalSend = vi.fn();
    setApiForTesting(stubApi({ externalSend }));

    await mainWithStdin(["message", "send", "--target", "/s#0042/general", "--external-ref", "ext_tg_1", "--stdin"], "hi");
    expect(parseEnvelope(cap.lines()).error).toContain("mutually exclusive");

    cap.lines().length = 0;
    await mainWithStdin(["message", "send", "--external-ref", "ext_tg_1", "--reply", "#3", "--stdin"], "hi");
    expect(parseEnvelope(cap.lines()).error).toContain("--external-ref");

    cap.lines().length = 0;
    await mainWithStdin(["message", "send", "--external-ref", "ext_tg_1", "--ask", "--stdin"], '{"summary":"x","questions":[]}');
    expect(parseEnvelope(cap.lines()).error).toContain("--external-ref");

    cap.lines().length = 0;
    await mainWithStdin(
      ["message", "send", "--external-ref", "ext_tg_1", "-a", "a1", "-a", "a2", "-a", "a3", "-a", "a4", "-a", "a5", "--stdin"],
      "too many",
    );
    expect(parseEnvelope(cap.lines()).error).toContain("at most 4");

    expect(externalSend).not.toHaveBeenCalled();
  });

  it("supports --attachment with --external-ref (with caption or attachment-only)", async () => {
    const externalSend = vi.fn(async (req) => ({
      state: "sent" as const,
      externalRef: req.externalRef,
      platform: "telegram" as const,
      messageId: "101",
      attachmentCount: req.attachments?.length ?? 0,
    }));
    setApiForTesting(stubApi({ externalSend }));

    const code1 = await mainWithStdin(
      ["message", "send", "--external-ref", "ext_tg_att", "--attachment", "att_1", "--stdin"],
      "See attached",
    );
    expect(code1).toBe(0);
    expect(externalSend).toHaveBeenCalledWith({
      externalRef: "ext_tg_att",
      text: "See attached",
      attachments: ["att_1"],
    });
    expect(parseEnvelope(cap.lines())).toMatchObject({
      success: { sent: "ext_tg_att", platform: "telegram", attachmentCount: 1 },
    });

    cap.lines().length = 0;
    const code2 = await mainWithStdin(
      ["message", "send", "--external-ref", "ext_wx_att", "-a", "att_1", "-a", "att_2", "--stdin"],
      "",
    );
    expect(code2).toBe(0);
    expect(externalSend).toHaveBeenLastCalledWith({
      externalRef: "ext_wx_att",
      text: "",
      attachments: ["att_1", "att_2"],
    });
  });

  it("supports --ack <id> on inbox pull (single-request ackPulled:true with zero separate ack call) and message send", async () => {
    const inboxPull = vi.fn(async () => ({
      messages: [],
      hasMore: false,
      markedCount: 0,
      ackApplied: [{ channel: "/s#0042/general", seq: 10 }],
      ackFailed: [],
    }));
    const ack = vi.fn();
    const send = vi.fn(async (req) => ({
      state: "sent" as const,
      message: {
        seq: "#11",
        channel: req.channel,
        sender: "@bot#0001",
        content: { text: req.content.text },
        time: "2026-12-10T00:00:00Z",
      },
    }));
    setApiForTesting(stubApi({ inboxPull, ack, send }));

    const pullCode = await main(["inbox", "pull", "--ack", "A7F2"]);
    expect(pullCode).toBe(0);
    expect(inboxPull).toHaveBeenCalledWith({
      agentId: expect.any(String),
      max: undefined,
      ack: "a7f2",
      ackPulled: true,
    });
    expect(ack).not.toHaveBeenCalled();
    expect(parseEnvelope(cap.lines())).toMatchObject({
      success: { messages: [], hasMore: false, acked: 1, failed: [] },
    });

    cap.lines().length = 0;
    const sendCode = await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--ack", "A7F2", "--stdin"],
      "reply with beacon",
    );
    expect(sendCode).toBe(0);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      channel: "/s#0042/general",
      ack: "a7f2",
    }));
    expect(parseEnvelope(cap.lines())).toEqual({
      success: { sent: "/s#0042/general#11" },
    });

    cap.lines().length = 0;
    await mainWithStdin(
      ["message", "send", "--external-ref", "ext_tg_1", "--ack", "a7f2", "--stdin"],
      "bad combo",
    );
    expect(parseEnvelope(cap.lines()).error).toContain("--external-ref");

    cap.lines().length = 0;
    const blockedSend = vi.fn(async () => ({
      state: "blocked" as const,
      reason: "unaligned" as const,
      unreadCount: 1,
      latestSeq: 12,
    }));
    setApiForTesting(stubApi({ send: blockedSend }));
    await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--ack", "a7f2", "--stdin"],
      "stale",
    );
    expect(parseEnvelope(cap.lines()).error).toContain("alook inbox pull --ack a7f2");

    // Invalid --ack values rejected cleanly.
    for (const badAck of ["../bad", "too-long-1234567890", "a7_2"]) {
      cap.lines().length = 0;
      await mainWithStdin(
        ["message", "send", "--target", "/s#0042/general", "--ack", badAck, "--stdin"],
        "bad ack",
      );
      expect(parseEnvelope(cap.lines()).error).toContain("--ack <id>");
    }

    // --ack combined with --ask forwards normalized beacon alongside question card.
    cap.lines().length = 0;
    const askSend = vi.fn(async (req) => ({
      state: "sent" as const,
      message: {
        seq: "#12",
        channel: req.channel,
        sender: "@bot#0001",
        content: { text: "" },
        time: "2026-12-10T00:00:00Z",
      },
    }));
    setApiForTesting(stubApi({ send: askSend }));
    const askCode = await mainWithStdin(
      ["message", "send", "--target", "/s#0042/general", "--ask", "--ack", "B1C2", "--stdin"],
      JSON.stringify({ summary: "Ship decision", questions: [{ header: "Ship", question: "Ship it?", options: ["Yes", "No"] }] }),
    );
    expect(askCode).toBe(0);
    expect(askSend).toHaveBeenCalledWith(expect.objectContaining({
      channel: "/s#0042/general",
      ack: "b1c2",
      question: expect.objectContaining({
        questions: [expect.objectContaining({ header: "Ship", question: "Ship it?" })],
      }),
    }));

    // Older-server backward-compat fallback: inbox pull --ack with messages.length > 0 and ackApplied omitted
    // MUST still call inboxAck for the pulled messages!
    cap.lines().length = 0;
    const compatInboxPull = vi.fn(async () => ({
      messages: [
        { channel: "/s#0042/general", seq: "#7", sender: "@u#0001", content: { text: "older" }, time: "2026-12-10T00:00:00Z" },
      ],
      hasMore: false,
      markedCount: 0,
      ackCursors: [{ channel: "/s#0042/general", channelId: "ch_g", seq: 7 }],
    }));
    const compatAck = vi.fn(async () => ({
      ok: true,
      applied: [{ channel: "/s#0042/general", seq: 7 }],
      failed: [],
    }));
    setApiForTesting(stubApi({ inboxPull: compatInboxPull, ack: compatAck }));
    const compatCode = await mainWithStdin(["inbox", "pull", "--ack", "A1B2"], "");
    expect(compatCode).toBe(0);
    expect(compatInboxPull).toHaveBeenCalledWith(expect.objectContaining({ ack: "a1b2", ackPulled: true }));
    expect(compatAck).toHaveBeenCalledWith({
      agentId: "agent_test",
      cursors: [{ channel: "/s#0042/general", channelId: "ch_g", seq: 7 }],
    });

    // Invalid --ack on inbox pull rejects cleanly before any API call.
    cap.lines().length = 0;
    const badPullApi = vi.fn();
    setApiForTesting(stubApi({ inboxPull: badPullApi }));
    const badPullCode = await mainWithStdin(["inbox", "pull", "--ack", "not valid!"], "");
    expect(badPullCode).toBe(0);
    expect(badPullApi).not.toHaveBeenCalled();
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({ error: expect.stringContaining("--ack") });

    // Non-empty ackFailed from single-request inbox pull surfaces cleanly in success.failed!
    cap.lines().length = 0;
    setApiForTesting(stubApi({
      inboxPull: vi.fn(async () => ({
        messages: [],
        hasMore: false,
        markedCount: 0,
        ackApplied: [{ channel: "/s#0042/general", seq: 7 }],
        ackFailed: [{ channel: "/s#0042/denied", seq: 3, code: "forbidden" as const, error: "forbidden" }],
      })),
    }));
    const failedPullCode = await mainWithStdin(["inbox", "pull", "--ack", "a1b2"], "");
    expect(failedPullCode).toBe(0);
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({
      success: {
        acked: 1,
        failed: [{ channel: "/s#0042/denied", seq: 3, code: "forbidden", error: "forbidden" }],
      },
    });
  });

  it("supports /.work/<id> refs in channel history, message send (--reply), and message property set (mark + follow)", async () => {
    const read = vi.fn(async () => ({
      items: [
        { seq: "#3", channel: "/.work/wt_cli_1", sender: "@gus#1813", content: { text: "@Maia#6751 help" }, time: "2026-01-01T00:00:00Z" },
      ],
      hasMore: false,
      latestSeq: 3,
    }));
    const send = vi.fn(async () => ({
      state: "sent" as const,
      message: { seq: "#4", channel: "/.work/wt_cli_1", sender: "@Maia#6751", content: { text: "On it" }, time: "2026-01-01T00:00:01Z" },
    }));
    const messagePropertySet = vi.fn(async () => ({
      property: { type: "mark" as const, value: true, follow: true },
    }));
    setApiForTesting(stubApi({ read, send, messagePropertySet }));

    const histCode = await main(["channel", "history", "--channel", "/.work/wt_cli_1", "--limit", "10"]);
    expect(histCode).toBe(0);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ channel: "/.work/wt_cli_1", limit: 10 }));
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({
      success: {
        items: [expect.objectContaining({ msg_ref: "/.work/wt_cli_1#3", sender: "@gus#1813" })],
        latestSeq: 3,
      },
    });

    cap.lines().length = 0;
    const sendCode = await mainWithStdin(
      ["message", "send", "--target", "/.work/wt_cli_1", "--reply", "/.work/wt_cli_1#3", "--stdin"],
      "On it",
    );
    expect(sendCode).toBe(0);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      channel: "/.work/wt_cli_1",
      content: { text: "On it" },
      replyToSeq: 3,
    }));
    expect(JSON.parse(cap.lines().at(-1)!)).toEqual({ success: { sent: "/.work/wt_cli_1#4" } });

    cap.lines().length = 0;
    const markCode = await main([
      "message", "property", "set",
      "--target", "/.work/wt_cli_1#3",
      "--json", JSON.stringify({ type: "mark", value: true, follow: true }),
    ]);
    expect(markCode).toBe(0);
    expect(messagePropertySet).toHaveBeenCalledWith({
      channel: "/.work/wt_cli_1",
      seq: 3,
      property: { type: "mark", value: true, follow: true },
    });
  });

  it("surfaces ackBeacon on read-only inbox pull and supports --ack <channel-or-msg-ref>", async () => {
    const inboxPull = vi.fn(async () => ({
      messages: [
        { seq: "#12", channel: "/Alook#5620/general", sender: "@alice#0001", content: { text: "ping" }, time: "2026-01-01T00:00:00Z" },
      ],
      hasMore: false,
      markedCount: 0,
      ackBeacon: "b4d2",
      ackApplied: [],
      ackFailed: [],
    }));
    const read = vi.fn(async () => ({ items: [], hasMore: false, latestSeq: 12 }));
    const ack = vi.fn(async ({ cursors }: { cursors: Array<{ channel: string; seq: number }> }) => ({
      ok: true,
      applied: cursors,
      failed: [],
    }));
    setApiForTesting(stubApi({ inboxPull, read, ack }));

    // 1. Read-only pull returns ackBeacon and does NOT trigger fallback api.ack()
    expect(await main(["inbox", "pull"])).toBe(0);
    expect(ack).not.toHaveBeenCalled();
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({
      success: {
        acked: 0,
        ackBeacon: "b4d2",
        messages: [expect.objectContaining({ msg_ref: "/Alook#5620/general#12" })],
      },
    });

    // 2. --ack <channel-ref> resolves latestSeq via api.read and calls api.ack
    cap.lines().length = 0;
    expect(await main(["inbox", "pull", "--ack", "/Alook#5620/general"])).toBe(0);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ channel: "/Alook#5620/general", limit: 1 }));
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({
      cursors: [{ channel: "/Alook#5620/general", seq: 12 }],
    }));
    expect(JSON.parse(cap.lines().at(-1)!)).toMatchObject({
      success: { acked: 1, ackApplied: [{ channel: "/Alook#5620/general", seq: 12 }] },
    });

    // 3. --ack <msg-ref> calls api.ack directly without extra read
    read.mockClear();
    ack.mockClear();
    cap.lines().length = 0;
    expect(await main(["inbox", "pull", "--ack", "/.dm/alice#0001#9"])).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({
      cursors: [{ channel: "/.dm/alice#0001", seq: 9 }],
    }));
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import * as path from "node:path";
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
import { readDaemonVersion } from "../version";
import { setLocalSlidesCoverCapturerForTesting } from "./cli-page-commands";
import type { ServerApi } from "../server/contract";
import { MAX_ICON_SOURCE_FILE_SIZE_BYTES } from "@alook/shared/constants/community";
import { MESSAGE_SEND_STDIN_POLICY } from "../drivers/system-prompt";

type CliEnvelope = Record<string, unknown> & {
  success?: Record<string, unknown>;
  error?: string;
  hint?: string;
  code?: string;
};

const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64");

/** Capture exactly the JSON object the CLI prints to stdout. */
function captureStdout(): { lines: () => string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  return { lines: () => lines, restore: () => spy.mockRestore() };
}

function parseEnvelope(lines: string[]): CliEnvelope {
  expect(lines.length).toBe(1); // exactly one JSON object
  return JSON.parse(lines[0]) as CliEnvelope;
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
    createCategory: async (req) => ({
      server: req.server,
      category: { name: req.name, private: Boolean(req.private) },
    }),
    createChannel: async (req) => ({
      ref: `/${req.server}/${req.name}`,
      name: req.name,
      type: req.type ?? "text",
      visibility: "public",
    }),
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

async function runCli(argv: string[], api?: Partial<ServerApi>): Promise<CliEnvelope> {
  cap.lines().length = 0;
  if (api !== undefined) setApiForTesting(stubApi(api));
  await main(argv);
  return parseEnvelope(cap.lines());
}

async function runCliWithCode(argv: string[], api?: Partial<ServerApi>): Promise<{ code: number; env: CliEnvelope }> {
  cap.lines().length = 0;
  if (api !== undefined) setApiForTesting(stubApi(api));
  const code = await main(argv);
  return { code, env: parseEnvelope(cap.lines()) };
}

async function runStdin(argv: string[], text = "hi", api?: Partial<ServerApi>, isTTY = false): Promise<CliEnvelope> {
  cap.lines().length = 0;
  if (api !== undefined) setApiForTesting(stubApi(api));
  await mainWithStdin(argv, text, isTTY);
  return parseEnvelope(cap.lines());
}

async function runStdinWithCode(argv: string[], text = "hi", api?: Partial<ServerApi>, isTTY = false): Promise<{ code: number; env: CliEnvelope }> {
  cap.lines().length = 0;
  if (api !== undefined) setApiForTesting(stubApi(api));
  const code = await mainWithStdin(argv, text, isTTY);
  return { code, env: parseEnvelope(cap.lines()) };
}

async function runHelp(argv: string[]): Promise<{ code: number; out: string }> {
  cap.lines().length = 0;
  const code = await main(argv);
  return { code, out: cap.lines().join("") };
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeSolidPixels(width: number, height: number, r: number, g: number, b: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = r;
    pixels[i + 1] = g;
    pixels[i + 2] = b;
    pixels[i + 3] = 0xff;
  }
  return pixels;
}

function makeSent(overrides: Partial<{ seq: string; channel: string; sender: string; text: string; time: string }> = {}) {
  return {
    state: "sent" as const,
    message: {
      seq: overrides.seq ?? "#8",
      channel: overrides.channel ?? "/s#0042/general",
      sender: overrides.sender ?? "@a",
      content: { text: overrides.text ?? "hi" },
      time: overrides.time ?? "",
    },
  };
}

function makeBlocked(unreadCount = 2, latestSeq = 9) {
  return { state: "blocked" as const, reason: "unaligned" as const, unreadCount, latestSeq };
}

function makeMsg(seq: string, channel: string, text: string, extra: Partial<{ sender: string; time: string; hint: string }> = {}) {
  return { seq, channel, sender: "@x", content: { text }, time: "", ...extra };
}

function makeAckSpy() {
  return vi.fn(async (req: { cursors: Array<{ channel: string; channelId?: string; seq: number }> }) => ({
    ok: true,
    applied: req.cursors,
    failed: [],
  }));
}

function makeError(message: string, props: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), props);
}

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
const PROXY_ENV_KEYS = ["ALOOK_PROXY_URL", "ALOOK_PROXY_TOKEN_FILE", "ALOOK_PROXY_CONFIG"] as const;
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
    expect(mockDaemonStart).toHaveBeenLastCalledWith(expect.objectContaining({ machineKey: "cmk_test", foreground: false }));
    await main(["daemon", "start", "--foreground", "--machine-key", "cmk_test", "--server-url", "http://server", "--ws-url", "ws://server"]);
    expect(mockDaemonStart).toHaveBeenLastCalledWith(expect.objectContaining({ machineKey: "cmk_test", foreground: true }));
  });

  it("accepts and immediately scrubs ALOOK_MACHINE_KEY on start (--foreground, --id) and reconnect", async () => {
    const prev = process.env.ALOOK_MACHINE_KEY;
    process.env.ALOOK_MACHINE_KEY = "cmt_from_env";
    try {
      await main(["daemon", "start", "--foreground", "--server-url", "http://server", "--ws-url", "ws://server"]);
      expect(mockDaemonStart).toHaveBeenLastCalledWith(expect.objectContaining({ machineKey: "cmt_from_env", foreground: true }));
      expect(process.env.ALOOK_MACHINE_KEY).toBeUndefined();

      process.env.ALOOK_MACHINE_KEY = "cmt_should_scrub_on_id";
      await main(["daemon", "start", "--id", "cm_saved_machine", "--base-dir", "/tmp/alook-daemon"]);
      expect(mockDaemonStartById).toHaveBeenLastCalledWith(expect.objectContaining({ id: "cm_saved_machine" }));
      expect(process.env.ALOOK_MACHINE_KEY).toBeUndefined();

      process.env.ALOOK_MACHINE_KEY = "cmt_reconnect_env";
      await main(["daemon", "reconnect", "--id", "cm_saved_machine", "--base-dir", "/tmp/alook-daemon"]);
      expect(mockDaemonReconnect).toHaveBeenLastCalledWith(expect.objectContaining({ id: "cm_saved_machine", machineKey: "cmt_reconnect_env" }));
      expect(process.env.ALOOK_MACHINE_KEY).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.ALOOK_MACHINE_KEY;
      else process.env.ALOOK_MACHINE_KEY = prev;
    }
  });

  it("restarts a paired machine by id without accepting a machine key", async () => {
    await main(["daemon", "start", "--id", "cm_saved_machine", "--base-dir", "/tmp/alook-daemon"]);
    expect(mockDaemonStartById).toHaveBeenCalledWith({ id: "cm_saved_machine", baseDir: "/tmp/alook-daemon", foreground: false });
    expect(mockDaemonStart).not.toHaveBeenCalled();
  });

  it("forwards --auto-update and --no-auto-update on daemon start and daemon start --id", async () => {
    await main(["daemon", "start", "--auto-update", "--machine-key", "cmk_test"]);
    expect(mockDaemonStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ machineKey: "cmk_test", autoUpdate: true }),
    );
    await main(["daemon", "start", "--no-auto-update", "--machine-key", "cmk_test"]);
    expect(mockDaemonStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ machineKey: "cmk_test", autoUpdate: false }),
    );
    await main(["daemon", "start", "--auto-update", "--id", "cm_saved_machine"]);
    expect(mockDaemonStartById).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "cm_saved_machine", autoUpdate: true }),
    );
    await main(["daemon", "start", "--no-auto-update", "--id", "cm_saved_machine"]);
    expect(mockDaemonStartById).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "cm_saved_machine", autoUpdate: false }),
    );
  });

  it("reconnects only with an explicit machine id and cmt token", async () => {
    await main(["daemon", "reconnect", "--id", "cm_saved_machine", "--machine-key", "cmt_reconnect", "--base-dir", "/tmp/alook-daemon"]);
    expect(mockDaemonReconnect).toHaveBeenCalledWith({
      id: "cm_saved_machine",
      machineKey: "cmt_reconnect",
      baseDir: "/tmp/alook-daemon",
      serverUrl: undefined,
      wsUrl: undefined,
    });
  });

  it("reconnects via --credential-stdin with --install-source and --startup-receipt and rejects invalid combinations", async () => {
    const receiptPath = "/tmp/alook-daemon/run/start-receipt-1.json";
    const stdinJson = JSON.stringify({ type: "machine-key", machineKey: "cmt_stdin_reconnect_key" });
    await mainWithStdin(
      [
        "daemon",
        "reconnect",
        "--id",
        "cm_saved_machine",
        "--credential-stdin",
        "--install-source",
        "managed-slot",
        "--startup-receipt",
        receiptPath,
        "--base-dir",
        "/tmp/alook-daemon",
      ],
      stdinJson,
    );
    expect(mockDaemonReconnect).toHaveBeenLastCalledWith({
      id: "cm_saved_machine",
      machineKey: "cmt_stdin_reconnect_key",
      baseDir: "/tmp/alook-daemon",
      serverUrl: undefined,
      wsUrl: undefined,
      installSource: "managed-slot",
      startupReceiptPath: receiptPath,
    });

    expect(
      await runStdin(
        ["daemon", "reconnect", "--id", "cm_saved_machine", "--machine-key", "cmt_x", "--credential-stdin"],
        stdinJson,
      ),
    ).toEqual(expect.objectContaining({ error: expect.stringContaining("cannot combine") }));

    expect(
      await runStdin(
        ["daemon", "reconnect", "--id", "cm_saved_machine", "--credential-stdin"],
        JSON.stringify({
          type: "unsupported-credential",
          machineKey: "cmt_ignored_123456",
        }),
      ),
    ).toEqual(expect.objectContaining({ error: expect.stringContaining("unsupported stdin credential payload type") }));

    expect(
      await runCli([
        "daemon",
        "reconnect",
        "--id",
        "cm_saved_machine",
        "--machine-key",
        "cmt_x",
        "--install-source",
        "invalid-source",
      ]),
    ).toEqual(expect.objectContaining({ error: expect.stringContaining("invalid --install-source") }));
  });

  it("keeps missing and unknown arguments in the canonical Commander parser", async () => {
    expect(await runCli(["daemon", "start"])).toEqual(expect.objectContaining({ error: expect.stringContaining("exactly one") }));
    expect(await runCli(["daemon", "start", "--machine-key", "cmk_test", "--id", "cm_saved_machine"])).toEqual(
      expect.objectContaining({ error: expect.stringContaining("exactly one") }),
    );
    expect(await runCli(["daemon", "wat"])).toEqual(expect.objectContaining({ error: expect.stringContaining("unknown command") }));
  });

  it("lists daemons in a machine-readable envelope when requested", async () => {
    const env = await runCli(["daemon", "list", "--json", "--base-dir", "/tmp/alook-daemon"]);
    expect(mockDaemonList).toHaveBeenCalledWith({ baseDir: "/tmp/alook-daemon" });
    expect(env).toEqual({
      success: { daemons: [{ id: "cm_saved_machine", pid: 42, alive: true, agents: 1, running: 0, lastActiveMs: 1 }] },
    });
  });
});

describe("envelope contract", () => {
  it("prints exactly one JSON object with only `success` on success", async () => {
    const { code, env } = await runStdinWithCode(["message", "send", "--target", "/s#0042/general", "--stdin"], "hi", {
      send: async () => makeSent({ seq: "#7" }),
    });
    expect(code).toBe(0);
    expect(env).toEqual({ success: { sent: "/s#0042/general#7" } });
    expect("error" in env).toBe(false);
    expect("hint" in env).toBe(false); // null fields omitted
  });

  it("prints only `error` on failure (with hint when available)", async () => {
    // Property target without a seq → error carries a recovery hint
    const env = await runCli(["message", "property", "list", "--target", "/s#0042/general"], {});
    expect(typeof env.error).toBe("string");
    expect("success" in env).toBe(false);
    expect("hint" in env).toBe(true);
  });

  it("always exits 0 even on error", async () => {
    const { code, env } = await runCliWithCode(["bogus", "command"], {});
    expect(code).toBe(0);
    expect(env.error).toContain("unknown command");
  });

  it("surfaces a readable error when no API is available", async () => {
    // No setApiForTesting + no proxy env → getApi throws a CliError.
    const env = await runCli(["inbox", "pull"]);
    expect(env.error).toContain("no ServerApi available");
  });

  it("`-h` prints PLAIN TEXT usage, NOT a JSON envelope", async () => {
    const { code, out } = await runHelp(["-h"]);
    expect(code).toBe(0);
    // Human usage text — commander's help, not `{"success":{"usage":…}}`.
    expect(out).toContain("Usage:");
    expect(out.trimStart().startsWith("{")).toBe(false); // not JSON
    expect(() => JSON.parse(out)).toThrow(); // definitively not the envelope
  });

  it("a subcommand `-h` is also plain text", async () => {
    const { out } = await runHelp(["message", "-h"]);
    expect(out).toContain("Usage:");
    expect(out.trimStart().startsWith("{")).toBe(false);
    expect(out).not.toMatch(/^\s+post\b/m);
  });

  it("`--version` and `-V` print the exact daemon version as plain text with exit code 0", async () => {
    const expected = `${readDaemonVersion()}\n`;
    for (const flag of ["--version", "-V"]) {
      const { code, out } = await runHelp([flag]);
      expect(code).toBe(0);
      expect(out).toBe(expected);
      expect(out.trimStart().startsWith("{")).toBe(false);
    }
  });

  it("BOUNDARY: normal commands + errors still emit JSON (only -h is text)", async () => {
    // Guard Gus's caveat (#477): the -h→text change must NOT bleed into the
    // JSON output every other command/agent path depends on.
    const env = await runCli(["bogus", "command"], {}); // unknownCommand → still JSON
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
    const { code, env } = await runStdinWithCode(["message", "send", "--target", target, "--stdin"], "hi", { send });
    expect(code).toBe(0);
    expect(env.error).toContain("ref has too many segments");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["history", "member"])("rejects malformed channel %s before API calls", async (command) => {
    const read = vi.fn();
    const channelMember = vi.fn();
    const { code, env } = await runCliWithCode(["channel", command, "--channel", "/studio#0042/general/#12/#34"], { read, channelMember });
    expect(code).toBe(0);
    expect(env.error).toContain("ref has too many segments");
    expect(read).not.toHaveBeenCalled();
    expect(channelMember).not.toHaveBeenCalled();
  });
});

describe("channel alignment (message send)", () => {
  it("blocked send requires reading new messages before deciding whether to resend", async () => {
    const env = await runStdin(["message", "send", "--target", "/s#0042/general", "--stdin"], "hi", {
      send: async () => makeBlocked(3, 12),
    });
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
  const ok = makeSent({ seq: "#7", channel: "/s#0042/general/#3" });

  it("sends cleanly without any follow fields", async () => {
    const send = vi.fn(async () => ok);
    const env = await runStdin(["message", "send", "--target", "/s#0042/general/#3", "--stdin"], "hi", { send });
    expect(send).toHaveBeenCalledWith(expect.not.objectContaining({ follow: expect.anything() }));
    expect(env).toEqual({ success: { sent: "/s#0042/general/#3#7" } });
  });

  it.each(["--follow", "--unfollow", "--remind-after"])("returns a migration hint if an older session passes removed %s", async (removedFlag) => {
    const send = vi.fn(async () => ok);
    const args = removedFlag === "--remind-after"
      ? ["message", "send", "--target", "/s#0042/general", removedFlag, "0", "--stdin"]
      : ["message", "send", "--target", "/s#0042/general", removedFlag, "--stdin"];
    const env = await runStdin(args, "hi", { send });
    expect(env.error).toContain(removedFlag);
    expect(env.hint).toContain("message property set");
    expect(env.hint).toContain('"blocked":true');
    expect(env.hint).toContain('"blockedBy"');
    expect(env.hint).toContain('"hold":true');
    expect(send).not.toHaveBeenCalled();
  });

  it("omits --follow, --unfollow, and --remind-after from message send help and documents blocked/hold reminders in property set help", async () => {
    const { out: sendHelp } = await runHelp(["message", "send", "-h"]);
    expect(sendHelp).not.toContain("--follow");
    expect(sendHelp).not.toContain("--unfollow");
    expect(sendHelp).not.toContain("--remind-after");

    const { out: propHelp } = await runHelp(["message", "property", "set", "-h"]);
    const normalizedPropHelp = propHelp.replace(/\s+/g, " ");
    expect(normalizedPropHelp).not.toContain('"follow":true|false');
    expect(normalizedPropHelp).toContain('"blocked":true|false');
    expect(normalizedPropHelp).toContain('"blockedBy":["@handle#NNNN"]');
    expect(normalizedPropHelp).toContain('"hold":true|false');
    expect(normalizedPropHelp).toContain('"holdBy":["@handle#NNNN"]');
    expect(normalizedPropHelp).toContain("pauses reminders");
    expect(normalizedPropHelp).toContain("reminders on; auto-clears `hold`/`holdBy`");
    expect(normalizedPropHelp).toContain("rejected with 400");
    expect(normalizedPropHelp).toContain("resume running with reminders on");
    expect(normalizedPropHelp).toContain("append-only history visible to all conversation readers incl. future members");
    expect(normalizedPropHelp).toContain("All strings in `set` pass through local PII filters, blocking the whole `set` locally on match (`PII_BLOCKED`) or filter error");
    expect(normalizedPropHelp).toContain("no secrets, local paths, clone handles, private refs/details, or scratchpads");

    const { out: groupHelp } = await runHelp(["message", "property", "-h"]);
    const normalizedGroupHelp = groupHelp.replace(/\s+/g, " ");
    expect(normalizedGroupHelp).toContain("visible to everyone with read access to that conversation (including future members) — humans (in the chat message task pill, Tasks board, and task history timeline), other bots, and collaborators");
    expect(normalizedGroupHelp).toContain("local machine paths");
    expect(normalizedGroupHelp).toContain("entire `set` request is blocked locally");
    expect(normalizedGroupHelp).not.toContain("Waiting on owner decision");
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
    expect((await runHelp(argv)).out).toMatch(match);
  });
});

describe("message send --reply", () => {
  it("strips a leading # from --reply and forwards replyToSeq", async () => {
    const sendSpy = vi.fn(async () => makeSent({ text: "on it" }));
    await runStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "#37"], "on it", { send: sendSpy });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ replyToSeq: 37 }));
  });

  it("accepts a bare numeric --reply", async () => {
    const sendSpy = vi.fn(async () => makeSent({ text: "on it" }));
    await runStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "37"], "on it", { send: sendSpy });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ replyToSeq: 37 }));
  });

  it("omits replyToSeq (undefined) when --reply is absent", async () => {
    const sendSpy = vi.fn(async () => makeSent());
    await runStdin(["message", "send", "--target", "/s#0042/general", "--stdin"], "hi", { send: sendSpy });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ replyToSeq: undefined }));
  });

  it("rejects a non-numeric --reply with a CliError, never calling send", async () => {
    const sendSpy = vi.fn(async () => makeSent({ text: "" }));
    const env = await runStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "x"], "hi", { send: sendSpy });
    expect(env.error).toContain("--reply must be a message seq");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects --reply 0 (not a real seq) with a CliError", async () => {
    const sendSpy = vi.fn(async () => makeSent({ text: "" }));
    const env = await runStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "0"], "hi", { send: sendSpy });
    expect(env.error).toContain("--reply must be a message seq");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["/s#0042/general", "/s#0042/general#37", 37],
    ["/s#0042/general/#10", "/s#0042/general/#10#4", 4],
    ["/.dm/gus#1813", "/.dm/gus#1813#26", 26],
  ])("accepts a same-conversation msg_ref in --reply (%s -> %s)", async (target, replyRef, expectedSeq) => {
    const sendSpy = vi.fn(async () => makeSent({ channel: target, text: "on it" }));
    await runStdin(["message", "send", "--target", target, "--stdin", "--reply", replyRef], "on it", { send: sendSpy });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: target, replyToSeq: expectedSeq }));
  });

  it("rejects a cross-channel msg_ref in --reply without calling send", async () => {
    const sendSpy = vi.fn();
    const env = await runStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "/s#0042/other#37"], "on it", { send: sendSpy });
    expect(env.error).toContain("belongs to /s#0042/other, not --target /s#0042/general");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects a channel ref without trailing seq in --reply", async () => {
    const sendSpy = vi.fn();
    const env = await runStdin(["message", "send", "--target", "/s#0042/general", "--stdin", "--reply", "/s#0042/general"], "on it", { send: sendSpy });
    expect(env.error).toContain("--reply must be a message seq");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["/s#0042/general#42", "/s#0042/general", "#42"],
    ["/s#0042/general/#10#4", "/s#0042/general/#10", "#4"],
    ["/.dm/gus#1813#26", "/.dm/gus#1813", "#26"],
  ])("rejects a msg_ref passed as --target (%s) with an actionable hint", async (badTarget, strippedTarget, seqToken) => {
    const sendSpy = vi.fn();
    const env = await runStdin(["message", "send", "--target", badTarget, "--stdin"], "hi", { send: sendSpy });
    expect(env.error).toContain(`without trailing ${seqToken}`);
    expect(env.hint).toContain(`--target "${strippedTarget}"`);
    expect(env.hint).toContain(`--reply "${badTarget}"`);
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe("message send --ask", () => {
  const askArgs = ["message", "send", "--ask", "--target", "/s#0042/general", "--stdin"];

  it("parses stdin JSON with string option shorthand and forwards question payload", async () => {
    const sendSpy = vi.fn(async () => makeSent({ seq: "#9", text: "@gus#1813" }));
    const payload = JSON.stringify({
      mentions: ["@gus#1813"],
      summary: "Confirm timing",
      questions: [{
        header: "Release",
        question: "When should we publish?",
        options: ["Today", { label: "Next week", description: "Hold for next batch", recommended: true }],
      }],
    });
    const env = await runStdin(["message", "send", "--ask", "--target", "/s#0042/general", "--reply", "#4", "--stdin"], payload, { send: sendSpy });
    expect(env.success).toMatchObject({ sent: "/s#0042/general#9" });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
      channel: "/s#0042/general",
      content: { text: "" },
      replyToSeq: 4,
      nonce: expect.any(String),
      question: {
        mentions: ["@gus#1813"],
        summary: "Confirm timing",
        questions: [{
          header: "Release",
          question: "When should we publish?",
          options: [
            { label: "Today" },
            { label: "Next week", description: "Hold for next batch", recommended: true },
          ],
        }],
      },
    }));
  });

  it("rejects malformed JSON without calling send", async () => {
    const sendSpy = vi.fn();
    expect((await runStdin(askArgs, "{not json", { send: sendSpy })).error).toContain("valid UTF-8 JSON");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects missing summary without calling send", async () => {
    const sendSpy = vi.fn();
    const env = await runStdin(askArgs, JSON.stringify({ questions: [{ question: "Ship today?", options: ["Yes", "No"] }] }), { send: sendSpy });
    expect(env.error).toContain("summary:");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects whitespace-only summary without calling send", async () => {
    const sendSpy = vi.fn();
    const env = await runStdin(askArgs, JSON.stringify({ summary: "   ", questions: [{ question: "Ship today?", options: ["Yes", "No"] }] }), { send: sendSpy });
    expect(env.error).toContain("summary:");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid question schema and --attachment combination without calling send", async () => {
    const sendSpy = vi.fn();
    const env = await runStdin(askArgs, JSON.stringify({ summary: "Confirm choice", questions: [{ question: "Only one option", options: ["Yes"] }] }), { send: sendSpy });
    expect(env.error).toContain("invalid decision card payload");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects combining --ask with --attachment before calling send", async () => {
    const sendSpy = vi.fn();
    const env = await runStdin(
      ["message", "send", "--ask", "--target", "/s#0042/general", "--attachment", "att-1", "--stdin"],
      JSON.stringify({ summary: "Confirm ship", questions: [{ question: "Ship?", options: ["Yes", "No"] }] }),
      { send: sendSpy },
    );
    expect(env.error).toContain("cannot combine --ask with --attachment");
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
    await main(askArgs, { stdin: Readable.from([rawBytes]) as CliInputStream });
    expect(parseEnvelope(cap.lines()).error).toContain("valid UTF-8 JSON");
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe("inbox pull", () => {
  it("never partially acks a non-JSON 500 and advances the rich batch once after repair", async () => {
    const ackSpy = makeAckSpy();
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
          makeMsg("#3", "/Demo#1234/support/#29", "thread update", { sender: "@Bob#0043" }),
          makeMsg("#29", "/Demo#1234/support", "forum title", { sender: "@Bob#0043" }),
        ],
        hasMore: false,
        markedCount: 0,
      });

    expect((await runCli(["inbox", "pull"], { inboxPull: pullSpy, ack: ackSpy })).error)
      .toContain("upstream returned 500 with non-JSON body during inboxPull");
    expect(ackSpy).not.toHaveBeenCalled();

    const repaired = await runCli(["inbox", "pull"]) as {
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
    const ackSpy = makeAckSpy();
    const env = await runCli(["inbox", "pull"], {
      inboxPull: async () => ({ messages: [makeMsg("#2", "/s#0042/general", "yo")], hasMore: false, markedCount: 0 }),
      ack: ackSpy,
    }) as { success: { acked: number; messages: unknown[]; pulledAt: string } };
    expect(ackSpy).toHaveBeenCalledOnce();
    expect(env.success.acked).toBe(1);
    expect(env.success.messages).toHaveLength(1);
    expect(env.success.pulledAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
  });

  it("forwards channelId from server ackCursors into ack fast path", async () => {
    const ackSpy = makeAckSpy();
    await runCli(["inbox", "pull"], {
      inboxPull: async () => ({
        messages: [makeMsg("#2", "/s#0042/general", "one"), makeMsg("#4", "/s#0042/general", "two")],
        hasMore: false,
        markedCount: 0,
        ackCursors: [{ channel: "/s#0042/general", channelId: "ch_fast_1", seq: 4 }],
      }),
      ack: ackSpy,
    });
    expect(ackSpy).toHaveBeenCalledOnce();
    expect(ackSpy).toHaveBeenCalledWith({
      agentId: expect.any(String),
      cursors: [{ channel: "/s#0042/general", channelId: "ch_fast_1", seq: 4 }],
    });
  });

  it("leaves a pull near the outer 10s wait unread so a fast retry can replay and acknowledge it", async () => {
    const message = makeMsg("#7", "/s#0042/general", "replay me");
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
    setApiForTesting(stubApi({
      inboxPull: async () => ({ messages: readSeq >= 7 ? [] : [message], hasMore: false, markedCount: 0 }),
      ack: ackSpy,
    }));

    const expectedMessage = { msg_ref: "/s#0042/general#7", sender: "@x", content: { text: "replay me" }, time: "" };
    let retry: { success: { acked: number; messages: unknown[]; ackDeferred?: unknown } };
    try {
      const slow = await runCli(["inbox", "pull"]) as {
        success: { acked: number; messages: unknown[]; ackDeferred?: { reason: string; thresholdMs: number; elapsedMs: number } };
      };
      expect(ackSpy).not.toHaveBeenCalled();
      expect(slow.success.messages).toEqual([expectedMessage]);
      expect(slow.success.acked).toBe(0);
      expect(slow.success.ackDeferred).toEqual({ reason: "slow_pull", thresholdMs: 9_000, elapsedMs: 9_800 });

      retry = await runCli(["inbox", "pull"]) as typeof retry;
    } finally {
      nowSpy.mockRestore();
    }

    expect(ackSpy).toHaveBeenCalledOnce();
    expect(retry.success.messages).toEqual([expectedMessage]);
    expect(retry.success.acked).toBe(1);
    expect(retry.success.ackDeferred).toBeUndefined();
  });

  it("does not report deferred acknowledgement for an empty slow pull", async () => {
    const ackSpy = vi.fn();
    const nowSpy = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(20_000);
    let env: { success: { acked: number; ackDeferred?: unknown } };
    try {
      env = await runCli(["inbox", "pull"], {
        inboxPull: async () => ({ messages: [], hasMore: false, markedCount: 0 }),
        ack: ackSpy,
      }) as typeof env;
    } finally {
      nowSpy.mockRestore();
    }

    expect(ackSpy).not.toHaveBeenCalled();
    expect(env.success.acked).toBe(0);
    expect(env.success.ackDeferred).toBeUndefined();
  });

  it("removes --no-ack from inbox pull help", async () => {
    expect((await runHelp(["inbox", "pull", "-h"])).out).not.toContain("--no-ack");
  });

  it("rejects --no-ack before calling inbox APIs", async () => {
    const pullSpy = vi.fn(async () => ({ messages: [makeMsg("#2", "/s#0042/general", "yo")], hasMore: false, markedCount: 0 }));
    const ackSpy = vi.fn();
    const env = await runCli(["inbox", "pull", "--no-ack"], { inboxPull: pullSpy, ack: ackSpy });
    expect(env.error).toContain("unknown option '--no-ack'");
    expect(pullSpy).not.toHaveBeenCalled();
    expect(ackSpy).not.toHaveBeenCalled();
  });

  it("surfaces ackError instead of poisoning the whole pull when ack throws", async () => {
    // Regression guard for Mellicent's dead-loop: ack failing on ONE cursor
    // used to collapse the whole envelope to `{"error":"forbidden"}`, wiping
    // the messages the agent needed to see. The pull envelope must retain
    // its messages AND report `ackError` distinctly.
    const ackSpy = vi.fn(async () => { throw new Error("forbidden"); });
    const env = await runCli(["inbox", "pull"], {
      inboxPull: async () => ({
        messages: [makeMsg("#2", "/s#0042/general", "hi"), makeMsg("#3", "/s#0042/general", "bye")],
        hasMore: false,
        markedCount: 2,
      }),
      ack: ackSpy,
    }) as { success: { acked: number; messages: unknown[]; ackError?: string } };
    expect(ackSpy).toHaveBeenCalledOnce();
    expect(env.success.messages).toHaveLength(2);
    expect(env.success.acked).toBe(0);
    expect(env.success.ackError).toBe("forbidden");
    expect(Object.keys(env.success)).toEqual(["messages", "hasMore", "acked", "pulledAt", "ackError", "markedReminder"]);
  });

  it("does NOT include ackError when the ack succeeds", async () => {
    const env = await runCli(["inbox", "pull"], {
      inboxPull: async () => ({ messages: [makeMsg("#2", "/s#0042/general", "yo")], hasMore: false, markedCount: 0 }),
      ack: async (req) => ({ ok: true, applied: req.cursors, failed: [] }),
    }) as { success: { acked: number; ackError?: string } };
    expect(env.success.acked).toBe(1);
    expect(env.success.ackError).toBeUndefined();
  });

  it("reports only applied cursors as acked and preserves partial failures", async () => {
    const env = await runCli(["inbox", "pull"], {
      inboxPull: async () => ({
        messages: [makeMsg("#2", "/s#0042/general", "ok"), makeMsg("#4", "/s#0042/private", "blocked")],
        hasMore: false,
        markedCount: 0,
      }),
      ack: async () => ({
        ok: false,
        applied: [{ channel: "/s#0042/general", seq: 2 }],
        failed: [{ channel: "/s#0042/private", seq: 4, code: "forbidden", error: "forbidden" }],
      }),
    }) as { success: { acked: number; failed: Array<{ channel: string; seq: number; code: string; error: string }> } };
    expect(env.success.acked).toBe(1);
    expect(env.success.failed).toEqual([{ channel: "/s#0042/private", seq: 4, code: "forbidden", error: "forbidden" }]);
  });

  it.each([
    [0, undefined],
    [1, "You have 1 marked message. Resolve it before going dark unless on hold."],
    [3, "You have 3 marked messages. Resolve them before going dark unless on hold."],
  ])("projects markedCount=%i without fabricating a message", async (markedCount, expected) => {
    const env = await runCli(["inbox", "pull"], {
      inboxPull: async () => ({ messages: [], hasMore: false, markedCount }),
    }) as { success: { messages: unknown[]; markedReminder?: string } };
    expect(env.success.messages).toEqual([]);
    expect(env.success.markedReminder).toBe(expected);
  });
});

describe("message send — idempotent retry (mutation-idempotency ②)", () => {
  const okRes = makeSent();
  const sendArgs = ["message", "send", "--target", "/s#0042/general", "--stdin"];

  it("attaches a nonce to the send request", async () => {
    const sendSpy = vi.fn(async (_req: unknown) => okRes);
    await runStdin(sendArgs, "hi", { send: sendSpy });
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
    const env = await runStdin(sendArgs, "hi", { send: sendSpy });
    expect(env.success?.sent).toBe("/s#0042/general#8"); // succeeded, not an error
    expect(calls).toBe(2); // retried once
    expect(nonces[0]).toBe(nonces[1]); // SAME nonce across the retry — server can dedupe
  });

  it("treats a `deduped` success (same-nonce retry matched the committed message) as sent, not an error", async () => {
    const sendSpy = vi.fn(async () => ({ ...okRes, deduped: true }));
    const env = await runStdin(sendArgs, "hi", { send: sendSpy });
    expect(env.success?.sent).toBe("/s#0042/general#8");
    expect(env.error).toBeUndefined();
  });

  it("does NOT retry a blocked/unaligned business outcome (it's a return, not transient)", async () => {
    const sendSpy = vi.fn(async () => makeBlocked(2, 9));
    const env = await runStdin(sendArgs, "hi", { send: sendSpy });
    expect(env.error).toContain("channel not aligned");
    expect(sendSpy).toHaveBeenCalledTimes(1); // no retry on a business outcome
  });

  it("does NOT retry a non-transient thrown error (e.g. 4xx), surfaces it once", async () => {
    const sendSpy = vi.fn(async () => { throw new Error("reply target #5 not found in /s#0042/general"); });
    const env = await runStdin(sendArgs, "hi", { send: sendSpy });
    expect(env.error).toContain("reply target");
    expect(sendSpy).toHaveBeenCalledTimes(1); // deterministic business error — not retried
  });
});

describe("message send PII receipt", () => {
  const args = ["message", "send", "--target", "/s#0042/general", "--stdin"];
  const message = makeSent({ text: "filtered" }).message;
  const pii = { triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }] };

  it.each([false, true])("preserves local hit metadata in final success output, including deduped=%s", async (deduped) => {
    const env = await runStdin(args, "hi", { send: async () => ({ state: "sent", message, deduped, pii }) });
    expect(env.success).toMatchObject({ sent: "/s#0042/general#8", pii });
  });

  it("does not add PII information for no hit", async () => {
    const env = await runStdin(args, "hi", { send: async () => ({ state: "sent", message }) });
    expect(env.success).not.toHaveProperty("pii");
  });

  it("does not turn a blocked send into success or expose PII metadata", async () => {
    const result = await runStdin(args, "hi", { send: async () => makeBlocked(1, 9) });
    expect(result).not.toHaveProperty("success");
    expect(result).not.toHaveProperty("pii");
    expect(result.error).toContain("channel not aligned");
  });

  it("prints success.hint when API returns an unreachable-mention hint and omits it when absent", async () => {
    const hint = "@Evan You#6524 is not in this channel and cannot see your message.";
    const withHint = await runStdin(args, "hi @Evan You#6524", {
      send: async () => ({ state: "sent", message, hint }),
    });
    expect(withHint.success).toEqual({ sent: "/s#0042/general#8", hint });

    const withoutHint = await runStdin(args, "hi", {
      send: async () => ({ state: "sent", message }),
    });
    expect(withoutHint.success).toEqual({ sent: "/s#0042/general#8" });
    expect(withoutHint.success).not.toHaveProperty("hint");

    const forwardWithHint = await runStdin(
      ["message", "forward", "--target", "/s#0042/general", "-m", "/s#0042/other#2", "--stdin"],
      "cc @Evan You#6524",
      { forward: async () => ({ state: "sent", message, hint }) },
    );
    expect(forwardWithHint.success).toEqual({ sent: "/s#0042/general#8", hint });
  });
});

describe("message send --force", () => {
  const args = ["message", "send", "--target", "/s#0042/general", "--stdin"];
  it.each([false, true])("forwards only an explicit force flag (%s)", async (force) => {
    const send = vi.fn(async (_req: unknown) => makeSent());
    const env = await runStdin([...args, ...(force ? ["--force"] : [])], "hi", { send });
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0][0] as { force?: boolean }).force).toBe(force ? true : undefined);
    expect(env.hint).toBeUndefined();
  });

  it.each(["duplicate_message", "other_422", undefined])("adds local hint only for duplicate code %s, without retry", async (code) => {
    const send = vi.fn(async (_req: unknown) => { throw makeError("server rejection", { status: 422, code }); });
    const result = await runStdin(args, "hi", { send });
    expect(result.error).toBe("server rejection");
    expect(result.code).toBe(code);
    if (code === "duplicate_message") expect(result.hint).toContain("retry with --force");
    else expect(result.hint).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0][0] as { force?: boolean }).force).toBeUndefined();
  });

  it("still reports alignment errors without a force hint", async () => {
    const send = vi.fn(async () => makeBlocked(2, 9));
    const result = await runStdin([...args, "--force"], "hi", { send });
    expect(result.error).toContain("channel not aligned");
    expect(result.hint).not.toContain("--force");
    expect(result.hint).toContain("--file ");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("server list", () => {
  it("prints {success:{servers:[...]}} from a stubbed listServers", async () => {
    expect(await runCli(["server", "list"], { listServers: async () => ({ servers: [{ handle: "Design Studio#0042" }] }) }))
      .toEqual({ success: { servers: [{ handle: "Design Studio#0042" }] } });
  });

  it("prints an empty array when the bot is in no servers", async () => {
    expect(await runCli(["server", "list"], { listServers: async () => ({ servers: [] }) }))
      .toEqual({ success: { servers: [] } });
  });
});

describe("server member", () => {
  it("prints {success:{members, cursor, hasMore}} and strips optional leading slash on --server", async () => {
    const payload = {
      members: [{ handle: "gustavo#4821", role: "owner", online: true, status: { emoji: "🍜", text: "lunch" } }],
      cursor: "2026-01-01T00:00:00Z|sm_1",
      hasMore: true,
    };
    const listMembersSpy = vi.fn(async () => payload);
    const env = await runCli(
      ["server", "member", "--server", "/Design Studio#0042", "--limit", "1", "--cursor", "c0"],
      { listMembers: listMembersSpy },
    );
    expect(env).toEqual({ success: payload });
    // limit coerced to a number; opaque cursor round-tripped verbatim.
    expect(listMembersSpy).toHaveBeenCalledWith(
      expect.objectContaining({ server: "Design Studio#0042", limit: 1, cursor: "c0" }),
    );
  });

  it("rejects a non-positive-integer --limit with a clear error, listMembers never called", async () => {
    const listMembersSpy = vi.fn(async () => ({ members: [], hasMore: false }));
    expect(
      await runCli(
        ["server", "member", "--server", "Design Studio#0042", "--limit", "abc"],
        { listMembers: listMembersSpy },
      ),
    ).toEqual({ error: "server member: --limit must be a positive integer" });
    expect(listMembersSpy).not.toHaveBeenCalled();
  });

  it("missing --server → error, listMembers never called", async () => {
    const listMembersSpy = vi.fn(async () => ({ members: [], hasMore: false }));
    expect(await runCli(["server", "member"], { listMembers: listMembersSpy }))
      .toEqual({ error: "server member: --server <name#NNNN> is required" });
    expect(listMembersSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid --server handle before calling listMembers", async () => {
    const listMembersSpy = vi.fn(async () => ({ members: [], hasMore: false }));
    expect(await runCli(["server", "member", "--server", "studio"], { listMembers: listMembersSpy }))
      .toEqual({ error: 'server member: invalid --server handle "studio", expected name#NNNN' });
    expect(listMembersSpy).not.toHaveBeenCalled();
  });
});

describe("server join", () => {
  it("extracts the token from a full URL and calls joinServer with the bare token only", async () => {
    const joinServerSpy = vi.fn(async () => ({ server: { handle: "Design Studio#0042" } }));
    await runCli(["server", "join", "--invite", "https://alook.dev/c/invite/AbC123XyZ0"], { joinServer: joinServerSpy });
    expect(joinServerSpy).toHaveBeenCalledWith(expect.objectContaining({ invite: "AbC123XyZ0" }));
  });

  it("passes a bare token through unchanged", async () => {
    const joinServerSpy = vi.fn(async () => ({ server: { handle: "Design Studio#0042" } }));
    await runCli(["server", "join", "--invite", "AbC123XyZ0"], { joinServer: joinServerSpy });
    expect(joinServerSpy).toHaveBeenCalledWith(expect.objectContaining({ invite: "AbC123XyZ0" }));
  });

  it("missing --invite → error", async () => {
    expect(await runCli(["server", "join"], {})).toEqual({ error: "server join: --invite <link> is required" });
  });

  it("unparseable --invite value → descriptive error, joinServer never called", async () => {
    const joinServerSpy = vi.fn(async () => ({ server: { handle: "Design Studio#0042" } }));
    expect((await runCli(["server", "join", "--invite", "not an invite at all"], { joinServer: joinServerSpy })).error)
      .toContain("could not find an invite token");
    expect(joinServerSpy).not.toHaveBeenCalled();
  });

  it("a thrown rejection (not found / expired / already a member / owner mismatch) surfaces as {error: <message>}", async () => {
    expect(await runCli(["server", "join", "--invite", "AbC123XyZ0"], {
      joinServer: async () => { throw new Error("Already a member"); },
    })).toEqual({ error: "Already a member" });
  });

  it("a thrown error carrying .hint prints {error, hint}", async () => {
    const env = await runCli(["server", "join", "--invite", "AbC123XyZ0"], {
      joinServer: async () => {
        throw makeError("This invite was not created by your owner — refusing to join.", {
          hint: "Ask your owner to send an invite link they created themselves.",
        });
      },
    });
    expect(env).toEqual({
      error: "This invite was not created by your owner — refusing to join.",
      hint: "Ask your owner to send an invite link they created themselves.",
    });
  });

  it("success prints {success:{server:{handle}}} (no `joined` key)", async () => {
    const env = await runCli(["server", "join", "--invite", "AbC123XyZ0"], {
      joinServer: async () => ({ server: { handle: "Design Studio#0042" } }),
    });
    expect(env).toEqual({ success: { server: { handle: "Design Studio#0042" } } });
    expect(env.success as object).not.toHaveProperty("joined");
  });
});

describe("server leave", () => {
  it("prints the exact success envelope and normalizes optional leading slash on --server", async () => {
    const leaveServer = vi.fn(async (req: { server: string }) => ({ left: req.server, scope: "server" as const }));
    const env = await runCli(["server", "leave", "--server", "/Alook#5620"], {
      leaveServer: leaveServer as ServerApi["leaveServer"],
    });
    expect(env).toEqual({ success: { left: "Alook#5620", scope: "server" } });
    expect(leaveServer).toHaveBeenCalledWith(expect.objectContaining({ server: "Alook#5620" }));
  });

  it("requires valid --server before calling the API", async () => {
    const leaveServer = vi.fn();
    expect(await runCli(["server", "leave"], { leaveServer }))
      .toEqual({ error: "server leave: --server <name#NNNN> is required" });
    expect(await runCli(["server", "leave", "--server", "bad"], { leaveServer }))
      .toEqual({ error: 'server leave: invalid --server handle "bad", expected name#NNNN' });
    expect(leaveServer).not.toHaveBeenCalled();
  });

  it("renders leaf help through the leave command output callback", async () => {
    const { out } = await runHelp(["server", "leave", "--help"]);
    expect(out).toContain("Usage: alook server leave");
    expect(out).toContain("--server <handle>");
  });
});

describe("channel list", () => {
  it("prints {success:{groups:[...]}} from a stubbed listChannels", async () => {
    const groups = [
      {
        category: null,
        channels: [{ ref: "/demo-workspace#1234/announcements", name: "announcements", type: "text" as const, visibility: "public" as const }],
      },
      {
        category: { name: "Ops", private: false },
        channels: [
          { ref: "/demo-workspace#1234/general", name: "general", type: "text" as const, visibility: "public" as const },
          { ref: "/demo-workspace#1234/help", name: "help", type: "forum" as const, visibility: "public" as const },
        ],
      },
    ];
    const listChannelsSpy = vi.fn(async () => ({ groups }));
    const env = await runCli(["channel", "list", "--server", "demo-workspace#1234"], {
      listChannels: listChannelsSpy,
    });
    expect(env).toEqual({ success: { groups } });
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ server: "demo-workspace#1234" }));
  });

  it("--server accepts handles with or without leading slash", async () => {
    const listChannelsSpy = vi.fn(async () => ({ groups: [] }));
    await runCli(["channel", "list", "--server", "/Design Studio#0042"], { listChannels: listChannelsSpy });
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ server: "Design Studio#0042" }));
  });

  it("rejects invalid --server handle before calling API", async () => {
    const listChannelsSpy = vi.fn(async () => ({ groups: [] }));
    expect(await runCli(["channel", "list", "--server", "studio"], { listChannels: listChannelsSpy }))
      .toEqual({ error: 'channel list: invalid --server handle "studio", expected name#NNNN' });
    expect(listChannelsSpy).not.toHaveBeenCalled();
  });

  it("--server matching no server surfaces a readable error", async () => {
    expect((await runCli(["channel", "list", "--server", "Nope#9999"], {
      listChannels: async () => { throw new Error("server not found: Nope#9999"); },
    })).error).toContain("server not found");
  });

  it("no --server and no --channel → calls global recent list (with optional --limit)", async () => {
    const channels = [{ ref: "/.dm/Alice#0001", name: "Alice#0001", type: "dm" as const, visibility: "private" as const, unread: 1 }];
    const listChannelsSpy = vi.fn(async () => ({ channels }));
    const env = await runCli(["channel", "list", "--limit", "10"], { listChannels: listChannelsSpy });
    expect(env).toEqual({ success: { channels } });
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 10 }));
  });

  it("supports --server .dm, /.dm, and --channel <ref>", async () => {
    const listChannelsSpy = vi.fn(async () => ({ channels: [] }));
    await runCli(["channel", "list", "--server", ".dm"], { listChannels: listChannelsSpy });
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ server: ".dm" }));

    await runCli(["channel", "list", "--server", "/.dm"], { listChannels: listChannelsSpy });
    expect(listChannelsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ server: ".dm" }));

    await runCli(["channel", "list", "--channel", "/demo#1234/issues", "--limit", "25"]);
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
      expect(await runCli([...args])).toEqual({ error: expectedError });
    }
    expect(listChannelsSpy).not.toHaveBeenCalled();
  });

  it("--server .group passes through to list temporary group chats only", async () => {
    const listChannelsSpy = vi.fn(async () => ({
      groups: [{
        category: null,
        channels: [{ ref: "/.group/ab12cd34", name: "Launch Crew", type: "group_dm" as const, visibility: "private" as const, memberCount: 3 }],
      }],
    }));
    await runCli(["channel", "list", "--server", ".group"], { listChannels: listChannelsSpy });
    expect(listChannelsSpy).toHaveBeenCalledWith(expect.objectContaining({ server: ".group" }));
    await runCli(["channel", "list", "--server", "/.group"], { listChannels: listChannelsSpy });
    expect(listChannelsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ server: ".group" }));
  });

  it("supports /.group/<id> across message send, channel history, channel member, channel leave, and message property", async () => {
    const sendSpy = vi.fn(async () => makeSent({
      channel: "/.group/ab12cd34",
      seq: "#1",
    }));
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false, latestSeq: 1 }));
    const memberSpy = vi.fn(async () => ({ visibility: "private" as const, members: [], hasMore: false }));
    const leaveSpy = vi.fn(async () => ({ left: "/.group/ab12cd34", scope: "channel" as const }));
    const propSpy = vi.fn(async () => ({ type: "mark" as const, value: true as const, changed: true }));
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
    expect(
      await runCli(["channel", "list", "--server", "demo#1234"], {
        listChannels: async () => ({ groups: [] }),
      }),
    ).toEqual({ success: { groups: [] } });
  });
});

describe("channel member", () => {
  it("prints {success:{visibility:'public',hint:'...'}} for a public channel", async () => {
    const payload = {
      visibility: "public" as const,
      hint: "This channel is public. Use `alook server member --server demo` to list who can see it.",
    };
    const channelMemberSpy = vi.fn(async () => payload);
    expect(await runCli(["channel", "member", "--channel", "/demo#0042/general"], { channelMember: channelMemberSpy }))
      .toEqual({ success: payload });
    expect(channelMemberSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/demo#0042/general" }));
  });

  it("prints {success:{visibility:'private',members:[...]}} for a private channel", async () => {
    const payload = {
      visibility: "private" as const,
      members: [
        { handle: "gustavo#4821", role: "owner", nickname: "Gus", online: false, status: { emoji: "", text: "" } },
        { handle: "alice#0193", role: "member", online: false, status: { emoji: "", text: "" } },
      ],
      hasMore: false,
    };
    const channelMemberSpy = vi.fn(async () => payload);
    expect(await runCli(["channel", "member", "--channel", "/demo#0042/leadership"], { channelMember: channelMemberSpy }))
      .toEqual({ success: payload });
  });

  it("thread ref passes through unchanged", async () => {
    const channelMemberSpy = vi.fn(async () => ({ visibility: "private" as const, members: [], hasMore: false }));
    await runCli(["channel", "member", "--channel", "/demo#0042/general/#12"], { channelMember: channelMemberSpy });
    expect(channelMemberSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/demo#0042/general/#12" }));
  });

  it("missing --channel → CLI error, no API call made", async () => {
    const channelMemberSpy = vi.fn(async () => ({ visibility: "public" as const, hint: "" }));
    expect(await runCli(["channel", "member"], { channelMember: channelMemberSpy }))
      .toEqual({ error: "channel member: --channel <ref> is required" });
    expect(channelMemberSpy).not.toHaveBeenCalled();
  });

  it("DM ref rejected server-side surfaces as {error: <message>}", async () => {
    expect(await runCli(["channel", "member", "--channel", "/.dm/peer#0042"], {
      channelMember: async () => { throw new Error("channel member is channel-scoped — DM refs are not supported"); },
    })).toEqual({ error: "channel member is channel-scoped — DM refs are not supported" });
  });
});

describe("channel leave", () => {
  it.each([
    ["private channel", "/Alook#5620/team", "channel"],
    ["thread", "/Alook#5620/general/#42", "thread"],
  ])("leaves an exact %s ref", async (_label, channel, scope) => {
    const leaveChannel = vi.fn(async (req: { channel: string }) => ({ left: req.channel, scope: scope as "channel" | "thread" }));
    expect(await runCli(["channel", "leave", "--channel", channel], { leaveChannel: leaveChannel as ServerApi["leaveChannel"] }))
      .toEqual({ success: { left: channel, scope } });
    expect(leaveChannel).toHaveBeenCalledWith(expect.objectContaining({ channel }));
  });

  it("requires --channel before calling the API", async () => {
    const leaveChannel = vi.fn();
    expect(await runCli(["channel", "leave"], { leaveChannel })).toEqual({ error: "channel leave: --channel <ref> is required" });
    expect(leaveChannel).not.toHaveBeenCalled();
  });

  it.each([
    ["/.dm/alice#0042", "channel leave: DMs cannot be left"],
    ["/Alook#5620/general#12", "channel leave: message refs cannot be left; use a channel or thread-root ref"],
    ["/Alook#5620/general/#12#3", "channel leave: message refs cannot be left; use a channel or thread-root ref"],
    ["not-a-ref", "channel leave: malformed channel ref"],
  ])("rejects %s before mutation", async (channel, error) => {
    const leaveChannel = vi.fn();
    expect(await runCli(["channel", "leave", "--channel", channel], { leaveChannel })).toEqual({ error });
    expect(leaveChannel).not.toHaveBeenCalled();
  });

  it("renders leaf option errors through the leave command output callback", async () => {
    expect(await runCli(["channel", "leave", "--unknown-option"])).toEqual({ error: "error: unknown option '--unknown-option'" });
  });
});

describe("channel rename", () => {
  it.each([
    ["text side thread", "/demo#1234/general/#42", "  Auth timeout investigation  ", "Auth timeout investigation"],
    ["group side thread", "/.group/ab12cd34/#7", "Release checklist", "Release checklist"],
    ["owner DM thread", "/.dm/alice#0042/#3", "QA Live Check", "QA Live Check"],
    ["owner DM thread >100 chars", "/.dm/alice#0042/#4", "a".repeat(180), "a".repeat(180)],
  ])("renames a %s ref with trimmed name", async (_label, channel, rawName, expectedName) => {
    const renameChannel = vi.fn(async (req: { channel: string; name: string }) => ({ channel: req.channel, name: req.name }));
    expect(await runCli(["channel", "rename", "--channel", channel, "--name", rawName], { renameChannel: renameChannel as ServerApi["renameChannel"] }))
      .toEqual({ success: { channel, name: expectedName } });
    expect(renameChannel).toHaveBeenCalledWith(expect.objectContaining({ channel, name: expectedName }));
  });

  it.each([
    [["--name", "Topic"], "channel rename: --channel <ref> is required"],
    [["--channel", "/demo#1234/general/#10"], "channel rename: --name <name> is required"],
    [["--channel", "/demo#1234/general/#10", "--name", "   "], "channel rename: --name must be 1-500 characters"],
    [
      ["--channel", "/demo#1234/general/#10", "--name", "a".repeat(501)],
      "channel rename: --name must be 1-500 characters",
    ],
  ])("validates required flags and bounds for %j before calling the API", async (args, error) => {
    const renameChannel = vi.fn();
    expect(await runCli(["channel", "rename", ...args], { renameChannel })).toEqual({ error });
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
    expect(await runCli(["channel", "rename", "--channel", channel, "--name", "Topic"], { renameChannel })).toEqual({ error });
    expect(renameChannel).not.toHaveBeenCalled();
  });

  it("includes strip hint when given a thread message ref", async () => {
    const renameChannel = vi.fn();
    expect(await runCli(["channel", "rename", "--channel", "/demo#1234/general/#12#3", "--name", "Topic"], { renameChannel })).toEqual({
      error: "channel rename: message refs cannot be renamed; use the /#N side thread ref without trailing #3",
      hint: 'strip the trailing #3: use --channel "/demo#1234/general/#12"',
    });
    expect(renameChannel).not.toHaveBeenCalled();
  });
});

describe("category create", () => {
  it("creates public and private categories and normalizes optional leading slash on --server", async () => {
    const createCategory = vi.fn(async (req: { server: string; name: string; private?: boolean }) => ({
      server: req.server,
      category: { name: req.name, private: Boolean(req.private) },
    }));
    expect(
      await runCli(["category", "create", "--server", "/Alook#5620", "--name", "  Engineering  "], {
        createCategory: createCategory as ServerApi["createCategory"],
      }),
    ).toEqual({ success: { server: "Alook#5620", category: { name: "Engineering", private: false } } });
    expect(createCategory).toHaveBeenCalledWith(
      expect.objectContaining({ server: "Alook#5620", name: "Engineering" }),
    );

    expect(
      await runCli(["category", "create", "--server", "Alook#5620", "--name", "Ops", "--private"], {
        createCategory: createCategory as ServerApi["createCategory"],
      }),
    ).toEqual({ success: { server: "Alook#5620", category: { name: "Ops", private: true } } });
    expect(createCategory).toHaveBeenLastCalledWith(
      expect.objectContaining({ server: "Alook#5620", name: "Ops", private: true }),
    );
  });

  it.each([
    [["--name", "Engineering"], "category create: --server <name#NNNN> is required"],
    [
      ["--server", "/demo#1234/general", "--name", "Eng"],
      'category create: --server must be a server handle like "demo#1234", not a channel ref',
    ],
    [["--server", "demo", "--name", "Eng"], 'category create: invalid --server handle "demo", expected name#NNNN'],
    [["--server", "/demo", "--name", "Eng"], 'category create: invalid --server handle "/demo", expected name#NNNN'],
    [["--server", "demo#1234", "--name", "   "], "category create: --name must be 1-100 characters"],
    [["--server", "demo#1234", "--name", "a".repeat(101)], "category create: --name must be 1-100 characters"],
  ])("validates flags for %j before calling API", async (args, error) => {
    const createCategory = vi.fn();
    expect(await runCli(["category", "create", ...args], { createCategory })).toEqual({ error });
    expect(createCategory).not.toHaveBeenCalled();
  });

  it("prints helpful -h output for category create", async () => {
    const { out } = await runHelp(["category", "create", "--help"]);
    expect(out).toContain("Usage: alook category create");
    expect(out).toContain("--private");
    expect(out).toContain("owner");
  });
});

describe("channel create", () => {
  it("creates text and forum channels with category, topic, members, and policies", async () => {
    const createChannel = vi.fn(async (req: Parameters<NonNullable<ServerApi["createChannel"]>>[0]) => ({
      ref: `/${req.server}/${req.name.toLowerCase()}`,
      name: req.name.toLowerCase(),
      type: req.type ?? "text",
      visibility: req.members ? ("private" as const) : ("public" as const),
      ...(req.category ? { category: req.category } : {}),
      ...(req.topic ? { topic: req.topic } : {}),
    }));
    const env = await runCli(
      [
        "channel",
        "create",
        "--server",
        "/Alook#5620",
        "--name",
        "oncall",
        "--type",
        "forum",
        "--category",
        "Ops",
        "--topic",
        "Oncall alerts",
        "--members",
        "@Alice#0001,Bob#0002,Üser#0003",
        "--members",
        "alice#0001,üser#0003",
        "--posting-policy",
        "admins_only",
        "--bot-permission",
        "read",
        "--notifications",
        "mentions",
      ],
      { createChannel: createChannel as ServerApi["createChannel"] },
    );
    expect(env).toEqual({
      success: {
        ref: "/Alook#5620/oncall",
        name: "oncall",
        type: "forum",
        visibility: "private",
        category: "Ops",
        topic: "Oncall alerts",
      },
    });
    expect(createChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        server: "Alook#5620",
        name: "oncall",
        type: "forum",
        category: "Ops",
        topic: "Oncall alerts",
        members: ["Alice#0001", "Bob#0002", "Üser#0003", "üser#0003"],
        postingPolicy: "admins_only",
        botDefaultPermission: "read",
        defaultNotificationLevel: "mentions",
      }),
    );
  });

  it.each([
    [["--name", "dev"], "channel create: --server <name#NNNN> is required"],
    [
      ["--server", "/demo#1234/general", "--name", "dev"],
      'channel create: --server must be a server handle like "demo#1234", not a channel ref',
    ],
    [["--server", "demo#1234", "--name", ""], "channel create: --name must be 1-100 characters"],
    [
      ["--server", "demo#1234", "--name", "dev", "--type", "voice"],
      "channel create: --type must be 'text' or 'forum'",
    ],
    [
      ["--server", "demo#1234", "--name", "dev", "--category", "  "],
      "channel create: --category must be 1-100 characters",
    ],
    [
      ["--server", "demo#1234", "--name", "dev", "--topic", "x".repeat(1025)],
      "channel create: --topic must be ≤ 1024 characters",
    ],
    [
      ["--server", "demo#1234", "--name", "dev", "--members", "bad-handle"],
      'channel create: invalid member handle "bad-handle", expected name#NNNN',
    ],
    [
      ["--server", "demo#1234", "--name", "dev", "--members", ","],
      "channel create: --members entries must be non-empty handles in name#NNNN format",
    ],
    [
      [
        "--server",
        "demo#1234",
        "--name",
        "dev",
        "--members",
        Array.from({ length: 101 }, (_, i) => `U${i}#${String(i).padStart(4, "0")}`).join(","),
      ],
      "channel create: at most 100 initial members can be added at once",
    ],
    [
      ["--server", "demo#1234", "--name", "dev", "--posting-policy", "none"],
      "channel create: --posting-policy must be 'everyone' or 'admins_only'",
    ],
    [
      ["--server", "demo#1234", "--name", "dev", "--bot-permission", "admin"],
      "channel create: --bot-permission must be 'write', 'read', or 'none'",
    ],
    [
      ["--server", "demo#1234", "--name", "dev", "--notifications", "quiet"],
      "channel create: --notifications must be 'all', 'mentions', or 'nothing'",
    ],
  ])("validates flags for %j before calling API", async (args, error) => {
    const createChannel = vi.fn();
    expect(await runCli(["channel", "create", ...args], { createChannel })).toEqual({ error });
    expect(createChannel).not.toHaveBeenCalled();
  });

  it("prints helpful -h output for channel create", async () => {
    const { out } = await runHelp(["channel", "create", "--help"]);
    expect(out).toContain("Usage: alook channel create");
    expect(out).toContain("--category");
    expect(out).toContain("--members");
    expect(out).toContain("max 100");
    expect(out).toContain("default: server default");
  });
});

describe("channel history", () => {
  it("missing --channel → CLI error, no API call made", async () => {
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false }));
    expect(await runCli(["channel", "history"], { read: readSpy })).toEqual({ error: "channel history: --channel <ref> is required" });
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("passes --before/--after/--around/--limit through to api.read() untouched", async () => {
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false }));
    await runCli([
      "channel", "history", "--channel", "/demo-workspace#1234/general",
      "--before", "42", "--after", "1", "--around", "20", "--limit", "5",
    ], { read: readSpy });
    expect(readSpy).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "/demo-workspace#1234/general", before: 42, after: 1, around: 20, limit: 5 }),
    );
  });

  it("response shape is {items,hasMore,latestSeq?} — omits latestSeq when absent", async () => {
    const env = await runCli(["channel", "history", "--channel", "/s#0042/general"], {
      read: async () => ({ items: [makeMsg("#37", "/s#0042/general", "hi", { sender: "@a" })], hasMore: true }),
    }) as { success: { items: Array<Record<string, unknown>>; hasMore: boolean } };
    expect(env.success.hasMore).toBe(true);
    expect(env.success.items).toHaveLength(1);
    expect(env.success.items[0]).toMatchObject({ msg_ref: "/s#0042/general#37", sender: "@a", content: { text: "hi" } });
    expect("seq" in env.success.items[0]!).toBe(false);
    expect("channel" in env.success.items[0]!).toBe(false);
    expect("latestSeq" in env.success).toBe(false);
  });

  it("rejects a msg_ref passed as --channel with a hint pointing to the channel ref", async () => {
    const readSpy = vi.fn();
    const env = await runCli(["channel", "history", "--channel", "/s#0042/general#37"], { read: readSpy });
    expect(env.error).toContain("without trailing #37");
    expect(env.hint).toContain('--channel "/s#0042/general"');
    expect(env.hint).toContain("--around 37");
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("includes latestSeq when the API returns one", async () => {
    const env = await runCli(["channel", "history", "--channel", "/s#0042/general"], {
      read: async () => ({ items: [], hasMore: false, latestSeq: 41 }),
    }) as { success: { latestSeq: number } };
    expect(env.success.latestSeq).toBe(41);
  });

  it("works for a thread ref — passes it through to api.read() unmodified", async () => {
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false }));
    await runCli(["channel", "history", "--channel", "/demo-workspace#1234/general/#12"], { read: readSpy });
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/demo-workspace#1234/general/#12" }));
  });

  it("works for a DM ref — passes it through to api.read() unmodified", async () => {
    const readSpy = vi.fn(async () => ({ items: [], hasMore: false }));
    await runCli(["channel", "history", "--channel", "/.dm/gustavo#4821", "--limit", "20"], { read: readSpy });
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({ channel: "/.dm/gustavo#4821", limit: 20 }));
  });

  it("API error (e.g. channel not found) surfaces as {error, hint?}", async () => {
    expect(await runCli(["channel", "history", "--channel", "/studio#0042/nope"], {
      read: async () => { throw new Error("channel not found: /studio#0042/nope"); },
    })).toEqual({ error: "channel not found: /studio#0042/nope" });
  });
});

describe("message property", () => {
  it("preserves other bots' mark notes, blocked state, and blockedBy handles in set and property list", async () => {
    const otherBotMarks = [{ handle: "@Peer#0002", note: "QA", blocked: true, blockedBy: ["@gus#1813"], updatedAt: "2026-11-11T12:00:00.000Z" }];
    const setEnv = await runCli(
      ["message", "property", "set", "--target", "/demo#0042/general#42", "--json", '{"type":"mark","value":true,"blocked":true,"blockedBy":["@gus#1813"]}'],
      {
        messagePropertySet: async () => ({ type: "mark", value: true, blocked: true, blockedBy: ["@gus#1813"], changed: true, otherBotMarks }),
        messagePropertyList: async () => ({
          capabilities: ["mark" as const],
          properties: [{
            type: "mark" as const,
            value: true as const,
            following: false,
            blocked: true,
            blockedBy: ["@gus#1813"],
            note: null,
            updatedAt: null,
            otherBotMarks,
          }],
        }),
      },
    );
    expect(setEnv).toMatchObject({ success: { changed: true, blocked: true, blockedBy: ["@gus#1813"], otherBotMarks } });
    expect(await runCli(["message", "property", "list", "--target", "/demo#0042/general#42"]))
      .toMatchObject({ success: { properties: [{ type: "mark", value: true, blocked: true, blockedBy: ["@gus#1813"], otherBotMarks }] } });
  });

  it("set parses the full message ref and forwards parsed JSON without business filtering", async () => {
    const messagePropertySet = vi.fn(async () => ({ type: "emoji" as const, value: "👍", changed: true }));
    const env = await runCli(
      ["message", "property", "set", "--target", "/demo#0042/general/#5#42", "--json", '{"type":"emoji","value":"👍","future":true}'],
      { messagePropertySet },
    );
    expect(messagePropertySet).toHaveBeenCalledWith({
      channel: "/demo#0042/general/#5",
      seq: 42,
      property: { type: "emoji", value: "👍", future: true },
    });
    expect(env).toEqual({ success: { target: "/demo#0042/general/#5#42", type: "emoji", value: "👍", changed: true } });
  });

  it("list returns the server's capabilities and values with the original target", async () => {
    const messagePropertyList = vi.fn(async () => ({
      capabilities: ["tag" as const],
      properties: [{ type: "tag" as const, value: ["bug"] }],
    }));
    const env = await runCli(["message", "property", "list", "--target", "/demo#0042/ideas#7"], { messagePropertyList });
    expect(messagePropertyList).toHaveBeenCalledWith({ channel: "/demo#0042/ideas", seq: 7 });
    expect(env).toEqual({
      success: { target: "/demo#0042/ideas#7", capabilities: ["tag"], properties: [{ type: "tag", value: ["bug"] }] },
    });
  });

  it("remove supports DM refs and preserves changed:false", async () => {
    const messagePropertyRemove = vi.fn(async () => ({ type: "emoji" as const, value: "🙏", changed: false }));
    const env = await runCli(
      ["message", "property", "remove", "--target", "/.dm/peer#0001#7", "--json", '{"type":"emoji","value":"🙏"}'],
      { messagePropertyRemove },
    );
    expect(messagePropertyRemove).toHaveBeenCalledWith({
      channel: "/.dm/peer#0001",
      seq: 7,
      property: { type: "emoji", value: "🙏" },
    });
    expect(env).toEqual({ success: { target: "/.dm/peer#0001#7", type: "emoji", value: "🙏", changed: false } });
  });

  it.each([
    ["set", "messagePropertySet"],
    ["remove", "messagePropertyRemove"],
  ] as const)("uses message property %s for the universal mark", async (command, method) => {
    const messagePropertySet = vi.fn(async () => ({ type: "mark" as const, value: true as const, changed: true }));
    const messagePropertyRemove = vi.fn(async () => ({ type: "mark" as const, value: true as const, changed: true }));
    const target = "/demo#0042/general#42";
    const env = await runCli(["message", "property", command, "--target", target, "--json", '{"type":"mark","value":true}'], {
      messagePropertySet,
      messagePropertyRemove,
    });
    const mutation = method === "messagePropertySet" ? messagePropertySet : messagePropertyRemove;
    expect(mutation).toHaveBeenCalledWith({ channel: "/demo#0042/general", seq: 42, property: { type: "mark", value: true } });
    expect(env).toEqual({ success: { target, type: "mark", value: true, changed: true } });
  });

  it("rejects invalid JSON locally but leaves property shape validation to the server", async () => {
    const messagePropertySet = vi.fn();
    expect((await runCli(["message", "property", "set", "--target", "/demo#0042/general#42", "--json", "{bad"], { messagePropertySet })).error)
      .toMatch(/valid JSON/);
    expect(messagePropertySet).not.toHaveBeenCalled();
  });

  it("requires a message seq before calling the API", async () => {
    const messagePropertyList = vi.fn();
    expect((await runCli(["message", "property", "list", "--target", "/demo#0042/general"], { messagePropertyList })).error)
      .toMatch(/needs a ref with a seq/);
    expect(messagePropertyList).not.toHaveBeenCalled();
  });

  it("surfaces server error hints unchanged", async () => {
    const env = await runCli(
      ["message", "property", "set", "--target", "/demo#0042/general/#5#42", "--json", '{"type":"tag","value":["bug"]}'],
      {
        messagePropertySet: async () => {
          throw makeError("property type 'tag' is not supported for thread messages", { hint: "supported property types: emoji, mark" });
        },
      },
    );
    expect(env).toEqual({
      error: "property type 'tag' is not supported for thread messages",
      hint: "supported property types: emoji, mark",
    });
  });

  it("does not register the old message emoji command", async () => {
    expect((await runCli(["message", "emoji", "--target", "/demo#0042/general#42", "--emoji", "👍"])).error).toBeDefined();
  });
});

describe("mark note JSON", () => {
  it.each(["进度：等待 QA\n下一步：评审", "", null])("passes nullable note through property set: %j", async (note) => {
    const messagePropertySet = vi.fn(async () => ({ type: "mark" as const, value: true as const, changed: true }));
    await runCli(["message", "property", "set", "--target", "/demo#0042/general#42", "--json", JSON.stringify({ type: "mark", value: true, note })], {
      messagePropertySet,
    });
    expect(messagePropertySet).toHaveBeenCalledWith({ channel: "/demo#0042/general", seq: 42, property: { type: "mark", value: true, note } });
  });
});

describe("message mark", () => {
  it.each(["set", "remove"])("does not expose standalone message mark %s", async (command) => {
    expect((await runCli(["message", "mark", command, "--target", "/demo#0042/general#42"])).error).toBeDefined();
  });

  it.each(["已完成接口，等待验收", null])("list preserves note %j through the local-time projection", async (note) => {
    const env = await runCli(["message", "mark", "list"], {
      listMarks: async () => ({
        marked: [{
          seq: "#42",
          channel: "/demo#0042/general",
          sender: "@alice#0001",
          content: { text: "task" },
          following: false,
          note,
          blocked: false,
          blockedBy: [],
          updatedAt: "2026-11-11T13:00:00.000Z",
          otherBotMarks: [{ handle: "@Peer#0002", note: "QA", blocked: false, updatedAt: "2026-11-11T12:00:00.000Z" }],
          time: "2026-08-13T04:00:00.000Z",
        }],
      }),
    }) as { success: { marked: Array<{ msg_ref: string; time: string; note: string | null } & Record<string, unknown>> } };
    expect(env.success.marked).toHaveLength(1);
    expect(env.success.marked[0].msg_ref).toBe("/demo#0042/general#42");
    expect("seq" in env.success.marked[0]!).toBe(false);
    expect("channel" in env.success.marked[0]!).toBe(false);
    expect(env.success.marked[0].time).toMatch(/[+-]\d{2}:\d{2}$/);
    expect(env.success.marked[0].note).toBe(note);
    expect(env.success.marked[0]).toHaveProperty("updatedAt", "2026-11-11T13:00:00.000Z");
    expect(env.success.marked[0]).toHaveProperty(
      "otherBotMarks",
      [{ handle: "@Peer#0002", note: "QA", blocked: false, updatedAt: "2026-11-11T12:00:00.000Z" }],
    );
  });
});

describe("message attachment upload", () => {
  const makeEchoUploadSpy = (id = "att_image") => vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
    id,
    filename: req.file.filename,
    contentType: req.file.contentType ?? "application/octet-stream",
    size: req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size,
    hasThumbnail: req.thumbnail !== undefined,
  }));

  it.each([undefined, "/demo#0042/general"])("uploads with optional legacy target %s and no unnecessary thumbnail", async (target) => {
    const { encodeRasterPng } = await import("./raster-image.js");
    const uploadSpy = makeEchoUploadSpy();
    const env = await withTempDir("alook-thumbnail-upload-", async (dir) => {
      const file = join(dir, "source.png");
      fs.writeFileSync(file, await encodeRasterPng({ width: 640, height: 480, data: makeSolidPixels(640, 480, 0x33, 0x66, 0x99) }));
      return runCli(
        ["message", "attachment", "upload", ...(target !== undefined ? ["--target", target] : []), "--file", file],
        { attachmentUpload: uploadSpy },
      );
    });
    const request = uploadSpy.mock.calls[0]![0];
    expect(request).toMatchObject({ width: 640, height: 480 });
    expect(request.target).toBe(target);
    expect(request.thumbnail).toBeUndefined();
    expect(env).toMatchObject({ success: { hasThumbnail: false } });
  });

  it.each(["jpg", "webp", "gif"])("generates a thumbnail for dimension-oversized .%s raster input", async (extension) => {
    const { encodeRasterJpeg, encodeRasterWebp } = await import("./raster-image.js");
    const { GifWriter } = await import("omggif");
    const pixels = makeSolidPixels(721, 24, 0x12, 0x34, 0x56);
    let bytes: Uint8Array;
    if (extension === "jpg") {
      bytes = await encodeRasterJpeg({ width: 721, height: 24, data: pixels }, 80);
    } else if (extension === "webp") {
      bytes = await encodeRasterWebp({ width: 721, height: 24, data: pixels }, 80);
    } else {
      const buf = new Uint8Array(721 * 24 * 2 + 1024);
      const writer = new GifWriter(buf, 721, 24, { palette: [0x123456, 0xffffff] });
      writer.addFrame(0, 0, 721, 24, new Uint8Array(721 * 24));
      bytes = buf.subarray(0, writer.end());
    }
    const uploadSpy = vi.fn(async (_req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att",
      filename: `source.${extension}`,
      contentType: "image/test",
      size: 1,
      hasThumbnail: true,
    }));
    await withTempDir("alook-raster-matrix-", async (dir) => {
      const file = join(dir, `source.${extension}`);
      fs.writeFileSync(file, bytes);
      await runCli(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file], { attachmentUpload: uploadSpy });
    });
    const request = uploadSpy.mock.calls[0]![0];
    expect(request).toMatchObject({ width: 721, height: 24 });
    expect(request.thumbnail?.contentType).toBe("image/jpeg");
    expect((request.thumbnail?.data as Uint8Array).byteLength).toBeLessThanOrEqual(256 * 1024);
  });

  it("uploads a valid GIF/WebP sticker with --sticker and rejects non-image files locally", async () => {
    const vp8x = new Uint8Array(30);
    vp8x.set([0x52, 0x49, 0x46, 0x46], 0);
    vp8x[4] = 22;
    vp8x.set([0x57, 0x45, 0x42, 0x50], 8);
    vp8x.set([0x56, 0x50, 0x38, 0x58], 12);
    vp8x[16] = 10;
    vp8x[20] = 0x02;
    vp8x[24] = 159; // 160 - 1
    vp8x[27] = 119; // 120 - 1

    const uploadSpy = vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att_sticker_cli",
      filename: req.file.filename,
      contentType: req.file.contentType ?? "application/octet-stream",
      size: req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size,
      displayMode: req.displayMode,
    }));
    await withTempDir("alook-sticker-upload-", async (dir) => {
      const webpFile = join(dir, "wave.webp");
      const badFile = join(dir, "notes.txt");
      fs.writeFileSync(webpFile, vp8x);
      fs.writeFileSync(badFile, "not an image");

      const okEnv = await runCli(["message", "attachment", "upload", "--file", webpFile, "--sticker"], { attachmentUpload: uploadSpy });
      const req = uploadSpy.mock.calls[0]![0];
      expect(req.displayMode).toBe("sticker");
      expect(req.file.contentType).toBe("image/webp");
      expect(req.width).toBe(160);
      expect(req.height).toBe(120);
      expect(okEnv).toMatchObject({ success: { id: "att_sticker_cli", displayMode: "sticker" } });

      const errEnv = await runCli(["message", "attachment", "upload", "--file", badFile, "--sticker"]);
      expect(errEnv).toMatchObject({ error: expect.stringContaining("--sticker requires a valid webp, gif, png, or jpeg image") });
      expect(uploadSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("generates a bounded JPEG when only the original byte limit is exceeded", async () => {
    const { encodeRasterPng } = await import("./raster-image.js");
    const noise = randomBytes(640 * 480 * 4);
    const pixels = new Uint8ClampedArray(noise.buffer, noise.byteOffset, noise.byteLength);
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0xff;
    const source = await encodeRasterPng({ width: 640, height: 480, data: pixels });
    expect(source.byteLength).toBeGreaterThan(256 * 1024);

    const uploadSpy = makeEchoUploadSpy("att");
    await withTempDir("alook-byte-thumbnail-", async (dir) => {
      const file = join(dir, "source.png");
      fs.writeFileSync(file, source);
      await runCli(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file], { attachmentUpload: uploadSpy });
    });
    const request = uploadSpy.mock.calls[0]![0];
    expect(request).toMatchObject({ width: 640, height: 480 });
    expect((request.thumbnail?.data as Uint8Array).byteLength).toBeLessThanOrEqual(256 * 1024);
  });

  it("uploads corrupt declared raster input without thumbnail or dimensions", async () => {
    const uploadSpy = vi.fn(async (_req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att",
      filename: "corrupt.png",
      contentType: "image/png",
      size: 12,
      hasThumbnail: false,
    }));
    const env = await withTempDir("alook-corrupt-image-", async (dir) => {
      const file = join(dir, "corrupt.png");
      fs.writeFileSync(file, "not an image");
      return runCli(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file], { attachmentUpload: uploadSpy });
    });
    const request = uploadSpy.mock.calls[0]![0];
    expect(request.thumbnail).toBeUndefined();
    expect(request.width).toBeUndefined();
    expect(request.height).toBeUndefined();
    expect(env).toMatchObject({ success: { hasThumbnail: false } });
  });

  it("rejects corrupt declared raster input when its byte size requires a thumbnail", async () => {
    const uploadSpy = vi.fn();
    const env = await withTempDir("alook-corrupt-large-image-", async (dir) => {
      const file = join(dir, "corrupt.png");
      fs.writeFileSync(file, new Uint8Array(256 * 1024 + 1));
      return runCli(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file], { attachmentUpload: uploadSpy });
    });
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(env).toMatchObject({ error: expect.stringContaining("required image preview") });
  });

  it.each([
    { extension: "html", contentType: "text/html" },
    { extension: "htm", contentType: "text/html" },
    { extension: "blend", contentType: "application/octet-stream" },
  ])("uploads .$extension files as $contentType", async ({ extension, contentType }) => {
    const body = "<!doctype html><title>Motion prototype</title>";
    const uploadSpy = vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att_file",
      filename: req.file.filename,
      contentType: req.file.contentType ?? "application/octet-stream",
      size: req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size,
    }));
    const env = await withTempDir("alook-attachment-upload-", async (dir) => {
      const file = join(dir, `prototype.${extension}`);
      fs.writeFileSync(file, body);
      return runCli(["message", "attachment", "upload", "--target", "/demo#0042/general", "--file", file], { attachmentUpload: uploadSpy });
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith({
      agentId: "agent_test",
      target: "/demo#0042/general",
      file: { data: new Uint8Array(Buffer.from(body)), filename: `prototype.${extension}`, contentType },
    });
    expect(env).toEqual({
      success: { id: "att_file", filename: `prototype.${extension}`, contentType, size: Buffer.byteLength(body) },
    });
  });
});

describe("channel subscribe removed", () => {
  it("`channel subscribe ...` is no longer a recognized command", async () => {
    const env = await runCli(["channel", "subscribe", "mentions", "--channel", "/x/y"], {});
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
    const payload = { friendshipId: "fr_1", status: "pending" as const, hint: "Your owner Bob needs to approve this request in DM." };
    const friendRequestSpy = vi.fn(async () => payload);
    expect(await runCli(["friend", "request", "--username", "Alice#0042"], { friendRequest: friendRequestSpy }))
      .toEqual({ success: payload });
    expect(friendRequestSpy).toHaveBeenCalledWith(expect.objectContaining({ username: "Alice#0042" }));
  });

  it("passes the sibling-accept variant through untouched (hint: null not collapsed)", async () => {
    expect(await runCli(["friend", "request", "--username", "Yara#0042"], {
      friendRequest: async () => ({ friendshipId: "fr_2", status: "accepted" as const, hint: null }),
    })).toEqual({ success: { friendshipId: "fr_2", status: "accepted", hint: null } });
  });

  it("missing --username → error envelope, friendRequest never called", async () => {
    const friendRequestSpy = vi.fn(async () => ({ friendshipId: "x", status: "pending" as const, hint: "h" }));
    const env = await runCli(["friend", "request"], { friendRequest: friendRequestSpy });
    expect(typeof env.error).toBe("string");
    expect(env.error).toContain("--username");
    expect(friendRequestSpy).not.toHaveBeenCalled();
  });

  it("surfaces code on an already_friends rejection, still one JSON line", async () => {
    const env = await runCli(["friend", "request", "--username", "Bob#0042"], {
      friendRequest: async () => { throw makeError("already friends", { code: "already_friends" }); },
    });
    expect(env.error).toBeDefined();
    expect(env.code).toBe("already_friends");
    expect("success" in env).toBe(false);
  });

  it("surfaces code on a blocked rejection, still one JSON line", async () => {
    const env = await runCli(["friend", "request", "--username", "Yara#0042"], {
      friendRequest: async () => { throw makeError("blocked", { code: "blocked" }); },
    });
    expect(env.error).toBeDefined();
    expect(env.code).toBe("blocked");
  });
});

describe("friend remove", () => {
  it("delegates --username to api.friendRemove and prints the result envelope", async () => {
    const payload = { removed: true as const, friendshipId: "fr_ext_1", username: "Alice#0042", previousStatus: "accepted" as const };
    const friendRemoveSpy = vi.fn(async () => payload);
    const env = await runCli(["friend", "remove", "--username", "Alice#0042"], { friendRemove: friendRemoveSpy });
    expect(friendRemoveSpy).toHaveBeenCalledWith({ agentId: "agent_test", username: "Alice#0042" });
    expect(env).toEqual({ success: payload });
  });

  it("missing --username → error envelope, friendRemove never called", async () => {
    const friendRemoveSpy = vi.fn(async () => ({
      removed: true as const,
      friendshipId: "fr_1",
      username: "Alice#0042",
      previousStatus: "accepted" as const,
    }));
    const env = await runCli(["friend", "remove"], { friendRemove: friendRemoveSpy });
    expect(friendRemoveSpy).not.toHaveBeenCalled();
    expect(env.error).toMatch(/--username/);
  });
});

describe("daemon saved-machines", () => {
  it("returns the daemon-owned saved IDs in one envelope", async () => {
    expect(await runCli(["daemon", "saved-machines", "--base-dir", "/saved/base"]))
      .toEqual({ success: { machineIds: ["cm_saved_machine"] } });
    expect(mockSavedDaemonMachineIds).toHaveBeenCalledWith({ baseDir: "/saved/base" });
  });
});

describe("friend list", () => {
  it("prints the three buckets from a stubbed listFriends", async () => {
    const listFriendsSpy = vi.fn(async () => ({
      accepted: [{
        userId: "u_alice",
        handle: "Alice#0042",
        name: "Alice",
        bio: null,
        statusText: null,
        statusEmoji: null,
        presence: "online" as const,
      }],
      pendingOutgoing: [],
      pendingIncoming: [],
    }));
    const env = await runCli(["friend", "list"], { listFriends: listFriendsSpy });
    expect(env.success).toMatchObject({
      accepted: [expect.objectContaining({ handle: "Alice#0042", presence: "online" })],
      pendingOutgoing: [],
      pendingIncoming: [],
    });
  });

  it("prints empty buckets as [] (not null) so the parser sees a stable shape", async () => {
    expect(await runCli(["friend", "list"], {
      listFriends: async () => ({ accepted: [], pendingOutgoing: [], pendingIncoming: [] }),
    })).toEqual({ success: { accepted: [], pendingOutgoing: [], pendingIncoming: [] } });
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

    const getEnv = await runCli(["setting", "notification", "--target", "/Studio#0042"], { getNotificationSetting, setNotificationSetting });
    expect(getNotificationSetting).toHaveBeenCalledWith({ target: "/Studio#0042" });
    expect(getEnv).toEqual({
      success: { target: "/Studio#0042", scope: "server", override: null, effective: "mentions", serverDefault: "mentions" },
    });

    for (const [target, level] of [
      ["/Studio#0042/general", "all"],
      ["/Studio#0042/general/#12", "default"],
      ["/.dm/Alice#0001", "mentions"],
    ] as const) {
      await runCli(["setting", "notification", "--target", target, "--level", level]);
      expect(setNotificationSetting).toHaveBeenLastCalledWith({ target, level });
    }

    for (const [args, expectedError] of [
      [["setting", "notification"], "--target"],
      [["setting", "notification", "--target", "/Studio#0042", "--level", "bogus"], "--level"],
      [["setting", "notification", "--target", "/Studio#0042/general#5", "--level", "all"], "message ref"],
      [["setting", "notification", "--target", "/Studio"], "name#0042"],
      [["setting", "notification", "--target", "/Studio#0042/"], "non-empty channel name"],
    ] as const) {
      expect((await runCli([...args])).error).toContain(expectedError);
    }
  });
});

describe("setting profile", () => {
  it("rejects an empty command before calling ServerApi", async () => {
    const updateProfile = vi.fn();
    expect((await runCli(["setting", "profile"], { updateProfile })).error).toContain("--set-bio");
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("accepts an empty bio as an explicit clear", async () => {
    const updateProfile = vi.fn(async () => ({ updated: ["bio" as const], bio: "" }));
    expect(await runCli(["setting", "profile", "--set-bio", ""], { updateProfile })).toEqual({ success: { updated: ["bio"], bio: "" } });
    expect(updateProfile).toHaveBeenCalledWith({ bio: "" });
  });

  it("updates a non-empty bio without an avatar", async () => {
    const updateProfile = vi.fn(async () => ({ updated: ["bio" as const], bio: "Backend and infrastructure" }));
    expect(await runCli(["setting", "profile", "--set-bio", "Backend and infrastructure"], { updateProfile }))
      .toEqual({ success: { updated: ["bio"], bio: "Backend and infrastructure" } });
    expect(updateProfile).toHaveBeenCalledWith({ bio: "Backend and infrastructure" });
  });

  it("updates an avatar without a bio", async () => {
    const { encodeRasterWebp } = await import("./raster-image.js");
    const updateProfile = vi.fn(async () => ({ updated: ["avatar" as const], avatarUrl: "/api/community/bots/agent_test/avatar" }));
    const env = await withTempDir("profile-", async (dir) => {
      const file = join(dir, "avatar.webp");
      fs.writeFileSync(file, await encodeRasterWebp({ width: 64, height: 64, data: makeSolidPixels(64, 64, 0x12, 0x34, 0x56) }, 80));
      return runCli(["setting", "profile", "--set-avatar", file], { updateProfile });
    });
    expect(env).toEqual({ success: { updated: ["avatar"], avatarUrl: "/api/community/bots/agent_test/avatar" } });
    expect(updateProfile).toHaveBeenCalledWith({
      avatar: expect.objectContaining({ filename: "avatar.webp", contentType: "image/webp" }),
    });
  });

  it("preflights and sends bio plus avatar in one logical request", async () => {
    const { encodeRasterPng, readRasterMetadata } = await import("./raster-image.js");
    const updateProfile = vi.fn(async (_req: Parameters<NonNullable<ServerApi["updateProfile"]>>[0]) => ({
      updated: ["avatar" as const, "bio" as const],
      avatarUrl: "/api/community/bots/agent_test/avatar",
      bio: "infra",
    }));
    const env = await withTempDir("profile-", async (dir) => {
      const file = join(dir, "avatar.png");
      fs.writeFileSync(file, await encodeRasterPng({ width: 512, height: 512, data: makeSolidPixels(512, 512, 0x65, 0x43, 0x21) }));
      return runCli(["setting", "profile", "--set-bio", "infra", "--set-avatar", file], { updateProfile });
    });
    expect(env).toEqual({
      success: { updated: ["avatar", "bio"], avatarUrl: "/api/community/bots/agent_test/avatar", bio: "infra" },
    });
    expect(updateProfile).toHaveBeenCalledWith({
      bio: "infra",
      avatar: expect.objectContaining({ filename: "avatar.webp", contentType: "image/webp" }),
    });
    const uploaded = updateProfile.mock.calls[0]![0].avatar!.data as Uint8Array;
    const meta = await readRasterMetadata(uploaded);
    expect(meta.width).toBe(256);
    expect(meta.height).toBe(256);
  });

  it("rejects an unsupported avatar before calling ServerApi", async () => {
    const updateProfile = vi.fn();
    const env = await withTempDir("profile-", async (dir) => {
      const file = join(dir, "avatar.svg");
      fs.writeFileSync(file, "<svg/>");
      return runCli(["setting", "profile", "--set-avatar", file], { updateProfile });
    });
    expect(env.error).toContain("png / jpeg / webp / gif");
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("rejects a missing avatar before calling ServerApi", async () => {
    const updateProfile = vi.fn();
    const missing = join(tmpdir(), `missing-avatar-${Date.now()}.png`);
    expect((await runCli(["setting", "profile", "--set-avatar", missing], { updateProfile })).error).toContain("cannot read avatar");
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("rejects an oversize avatar before calling ServerApi", async () => {
    const updateProfile = vi.fn();
    const env = await withTempDir("profile-", async (dir) => {
      const file = join(dir, "avatar.png");
      fs.writeFileSync(file, new Uint8Array(MAX_ICON_SOURCE_FILE_SIZE_BYTES + 1));
      return runCli(["setting", "profile", "--set-avatar", file], { updateProfile });
    });
    expect(env.error).toContain("avatar too large");
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("rejects an empty avatar before calling ServerApi", async () => {
    const updateProfile = vi.fn();
    const env = await withTempDir("profile-", async (dir) => {
      const file = join(dir, "avatar.png");
      fs.writeFileSync(file, "");
      return runCli(["setting", "profile", "--set-avatar", file], { updateProfile });
    });
    expect(env.error).toContain("empty");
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
  const sendArgs = ["message", "send", "--target", "/s#0042/general", "--stdin"];
  const captureSentText = async (stdinText: string): Promise<string | undefined> => {
    let sentText: string | undefined;
    await runStdin(sendArgs, stdinText, {
      send: async (input: Parameters<ServerApi["send"]>[0]) => {
        sentText = input.content.text;
        return makeSent({ seq: "#1", channel: "/s/c", text: "" });
      },
    });
    return sentText;
  };

  it("forwards stdin byte-for-byte without shell expansion or escape decoding", async () => {
    const marker = join(tmpdir(), `alook-stdin-marker-${Date.now()}-${Math.random()}`);
    const literal = `  \`marker\` $(touch ${marker}) \${HOME} ' \\\" \\\\ a\\\\nb\n# markdown\n€€ 🎉  \n`;
    expect(await captureSentText(literal)).toBe(literal);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.each([
    ["body\nALOOK_MESSAGE_5211_MERGE_POLICY_2'\n", "body\n"],
    ['body\r\nALOOK_MESSAGE_7F3C"\r\n', "body\r\n"],
    ["body\n'ALOOK_MESSAGE_7F3C'\n", "body\n"],
  ])("removes a malformed final Alook heredoc marker from stdin", async (input, expected) => {
    expect(await captureSentText(input)).toBe(expected);
  });

  it("repairs the malformed heredoc tail before enforcing the 1 KiB boundary", async () => {
    const body = `${"a".repeat(1023)}\n`;
    expect(Buffer.byteLength(body, "utf8")).toBe(1024);
    expect(await captureSentText(`${body}ALOOK_MESSAGE_BOUNDARY'\n`)).toBe(body);
  });

  it.each([
    ["body\nALOOK_MESSAGE_7F3C\n"],
    ["body\nALOOK_MESSAGE_7F3C'\nmore\n"],
  ])("preserves marker-like stdin outside the malformed terminal boundary", async (input) => {
    expect(await captureSentText(input)).toBe(input);
  });

  it("decodes UTF-8 once after joining split stdin byte chunks", async () => {
    const literal = "€€ 🎉";
    const bytes = Buffer.from(literal, "utf8");
    const input = Readable.from([bytes.subarray(0, 1), bytes.subarray(1, 4), bytes.subarray(4)]) as CliInputStream;
    let sentText: string | undefined;
    setApiForTesting(stubApi({
      send: async (request: Parameters<ServerApi["send"]>[0]) => {
        sentText = request.content.text;
        return makeSent({ seq: "#1", channel: "/s/c", text: "" });
      },
    }));
    await main(sendArgs, { stdin: input });
    expect(sentText).toBe(literal);
  });

  it("accepts an exact 1024-byte stdin body with no warning hint", async () => {
    const body = "a".repeat(1024);
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/s/c", text: "" }));
    const env = await runStdin(sendArgs, body, { send: sendSpy });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: body } }));
    expect(env.error).toBeUndefined();
    expect(env.hint).toBeUndefined();
    expect(env.success).toEqual({ sent: "/s/c#1" });
  });

  it.each([
    ["ASCII 1025 B", "a".repeat(1025), 1025],
    ["ASCII 1536 B", "a".repeat(1536), 1536],
    ["Chinese UTF-8 1026 B", "汉".repeat(342), 1026], // cjk-fixture
    ["Chinese UTF-8 1536 B", "汉".repeat(512), 1536], // cjk-fixture
  ])("allows %s body in the 1 KiB–1.5 KiB grace zone with a warning success.hint", async (_label, body, expectedBytes) => {
    expect(Buffer.byteLength(body, "utf8")).toBe(expectedBytes);
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/s/c", text: "" }));
    const env = await runStdin(sendArgs, body, { send: sendSpy });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: body } }));
    expect(env.error).toBeUndefined();
    expect(env.hint).toBeUndefined();
    const success = env.success as { sent?: string; hint?: string } | undefined;
    expect(success?.sent).toBe("/s/c#1");
    expect(success?.hint).toContain(`${expectedBytes} bytes`);
    expect(success?.hint).toContain("1 KiB");
    expect(success?.hint).toContain(".md");
  });

  it("allows an exact 1024-byte Chinese UTF-8 body with no warning hint", async () => {
    const body = `${"汉".repeat(341)}a`; // cjk-fixture
    expect(Buffer.byteLength(body, "utf8")).toBe(1024);
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/s/c", text: "" }));
    const env = await runStdin(sendArgs, body, { send: sendSpy });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: body } }));
    expect(env.success).toEqual({ sent: "/s/c#1" });
  });

  it("preserves server res.hint alongside the grace-zone body-length warning hint", async () => {
    const body = "a".repeat(1200);
    const serverHint = "@Evan You#6524 is not in this channel and cannot see your message.";
    const sendSpy = vi.fn(async () => ({
      ...makeSent({ seq: "#1", channel: "/s/c", text: "" }),
      hint: serverHint,
    }));
    const env = await runStdin(sendArgs, body, { send: sendSpy });
    const success = env.success as { sent?: string; hint?: string } | undefined;
    expect(success?.sent).toBe("/s/c#1");
    expect(success?.hint).toContain(serverHint);
    expect(success?.hint).toContain("1200 bytes");
    expect(success?.hint).toContain("1 KiB");
  });

  it("repairs a malformed heredoc tail before enforcing the 1536-byte hard cap", async () => {
    const body = `${"a".repeat(1535)}\n`;
    expect(Buffer.byteLength(body, "utf8")).toBe(1536);
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/s/c", text: "" }));
    const env = await runStdin(sendArgs, `${body}ALOOK_MESSAGE_BOUNDARY'\n`, { send: sendSpy });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: body } }));
    expect(env.error).toBeUndefined();
    expect((env.success as { hint?: string } | undefined)?.hint).toContain("1536 bytes");
  });

  it.each([
    ["ASCII 1537 B", "a".repeat(1537), 1537],
    ["multibyte UTF-8 1539 B", "€".repeat(513), 1539],
    ["Chinese UTF-8 1539 B", "汉".repeat(513), 1539], // cjk-fixture
  ])("hard-blocks an oversized %s stdin body before sending", async (_label, body, expectedBytes) => {
    expect(Buffer.byteLength(body, "utf8")).toBe(expectedBytes);
    const sendSpy = vi.fn();
    const env = await runStdin(sendArgs, body, { send: sendSpy });
    expect(env.success).toBeUndefined();
    expect(env.error).toBe(
      `message send: --stdin body is ${expectedBytes} bytes; max 1536. Rewrite it before retrying.\n\n` +
      MESSAGE_SEND_STDIN_POLICY,
    );
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("applies the same 1 KiB warn / 1.5 KiB hard-block bar to --file bodies", async () => {
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/s/c", text: "" }));
    await withTempDir("alook-send-grace-file-", async (dir) => {
      const warnFile = join(dir, "warn.txt");
      fs.writeFileSync(warnFile, "a".repeat(1025), "utf8");
      const warnEnv = await runCli(["message", "send", "--target", "/s#0042/general", "--file", warnFile], {
        send: sendSpy,
      });
      expect(warnEnv.error).toBeUndefined();
      expect((warnEnv.success as { hint?: string } | undefined)?.hint).toContain("1025 bytes");
      expect(sendSpy).toHaveBeenCalledTimes(1);

      const overFile = join(dir, "over.txt");
      fs.writeFileSync(overFile, "a".repeat(1537), "utf8");
      const overEnv = await runCli(["message", "send", "--target", "/s#0042/general", "--file", overFile], {
        send: sendSpy,
      });
      expect(overEnv.success).toBeUndefined();
      expect(overEnv.error).toBe(
        `message send: --file body is 1537 bytes; max 1536. Rewrite it before retrying.\n\n` +
        MESSAGE_SEND_STDIN_POLICY,
      );
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps /.local/clones uncapped above 1536 bytes with no length warning hint", async () => {
    const body = "a".repeat(2048);
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/.local/clones", text: "" }));
    const env = await runStdin(["message", "send", "--target", "/.local/clones", "--stdin"], body, {
      send: sendSpy,
    });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: body } }));
    expect(env.error).toBeUndefined();
    expect(env.hint).toBeUndefined();
    expect(env.success).toEqual({ sent: "/.local/clones#1" });
  });

  it("caps plain message send --stdin reading at 64 KiB to prevent unbounded memory buffering", async () => {
    const sendSpy = vi.fn();
    const env = await runStdin(sendArgs, "x".repeat(64 * 1024 + 1), { send: sendSpy });
    expect(env.error).toBe(
      `message send: --stdin body exceeds 1536 bytes (read stopped at 65536 bytes). Rewrite it before retrying.\n\n` +
      MESSAGE_SEND_STDIN_POLICY,
    );
    expect(env.hint).toContain("65536-byte read cap");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  describe("message send --stdin error draft saving", () => {
    const extractDraftPath = (hint: string | undefined): string => {
      const m = hint?.match(/--file "([^"]+\.txt)"/);
      if (!m?.[1]) throw new Error(`Expected draft --file path in hint, got: ${String(hint)}`);
      return m[1];
    };

    const withWorkspace = <T>(fn: (wsDir: string) => Promise<T>): Promise<T> =>
      withTempDir("alook-cli-draft-ws-", async (wsDir) => {
        const prevWs = process.env.ALOOK_WORKSPACE_PATH;
        process.env.ALOOK_WORKSPACE_PATH = wsDir;
        try {
          return await fn(wsDir);
        } finally {
          if (prevWs === undefined) delete process.env.ALOOK_WORKSPACE_PATH;
          else process.env.ALOOK_WORKSPACE_PATH = prevWs;
        }
      });

    it("saves exact UTF-8/CJK --stdin draft (0600) and returns path in hint on blocked channel not aligned, then allows read-only --file resend", async () => {
      await withWorkspace(async (wsDir) => {
        const body = "@gus#1813 中文草稿测试 🎉\n第二行"; // cjk-fixture
        const blocked = await runStdin(
          ["message", "send", "--target", "/s#0042/general", "--ack", "a7f2", "--stdin"],
          body,
          { send: async () => makeBlocked(2, 11) },
        );
        expect(blocked.error).toContain("channel not aligned: 2 unread message(s) in /s#0042/general (latest /s#0042/general#11).");
        expect(blocked.hint).toContain("alook inbox pull --ack a7f2");
        const draftPath = extractDraftPath(blocked.hint);
        expect(path.dirname(draftPath)).toBe(join(wsDir, ".tmp", "send-drafts"));
        expect(path.basename(draftPath)).toMatch(/^draft-[0-9a-f]{8}\.txt$/);
        expect(fs.readFileSync(draftPath, "utf8")).toBe(body);
        if (process.platform !== "win32") {
          expect(fs.statSync(draftPath).mode & 0o777).toBe(0o600);
        }

        // Resending with --file succeeds and keeps the draft file untouched (pure read-only).
        const sendSpy = vi.fn(async () => makeSent({ seq: "#12" }));
        const resent = await runCli(
          ["message", "send", "--target", "/s#0042/general", "--file", draftPath],
          { send: sendSpy },
        );
        expect(resent.success).toEqual({ sent: "/s#0042/general#12" });
        expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: body } }));
        expect(fs.existsSync(draftPath)).toBe(true);
      });
    });

    it("saves --stdin draft and merges existing hint on thrown HTTP 409 channel_not_aligned errors", async () => {
      await withWorkspace(async (wsDir) => {
        const body = "draft for 409 guard";
        const err = Object.assign(new Error("channel not aligned: new messages in /s#0042/general were just pulled"), {
          status: 409,
          code: "channel_not_aligned",
          hint: "Read pulled messages first.",
        });
        const env = await runStdin(sendArgs, body, { send: async () => { throw err; } });
        expect(env.error).toBe(err.message);
        expect(env.code).toBe("channel_not_aligned");
        expect(env.hint).toContain("Read pulled messages first.");
        const draftPath = extractDraftPath(env.hint);
        expect(path.dirname(draftPath)).toBe(join(wsDir, ".tmp", "send-drafts"));
        expect(fs.readFileSync(draftPath, "utf8")).toBe(body);

        // Also handles raw 409 "channel not aligned" without a code property.
        const raw409 = Object.assign(new Error("channel not aligned: unread messages exist"), { status: 409 });
        const env2 = await runStdin(sendArgs, "raw 409 body", { send: async () => { throw raw409; } });
        expect(env2.error).toBe(raw409.message);
        const draftPath2 = extractDraftPath(env2.hint);
        expect(fs.readFileSync(draftPath2, "utf8")).toBe("raw 409 body");
      });
    });

    it("saves exact --stdin draft on > 1536 B community cap and valid UTF-8 prefix on > 64 KiB read cap", async () => {
      await withWorkspace(async (wsDir) => {
        const over1536 = `开头中文-${"a".repeat(1540)}`; // cjk-fixture
        const envOver = await runStdin(sendArgs, over1536, { send: vi.fn() });
        expect(envOver.error).toContain(`message send: --stdin body is ${Buffer.byteLength(over1536, "utf8")} bytes; max 1536.`);
        const overPath = extractDraftPath(envOver.hint);
        expect(path.dirname(overPath)).toBe(join(wsDir, ".tmp", "send-drafts"));
        expect(fs.readFileSync(overPath, "utf8")).toBe(over1536);

        // CJK char (3 bytes) straddling 65536-byte boundary must NOT produce replacement U+FFFD.
        const over64k = "中".repeat(21846); // cjk-fixture (65538 UTF-8 bytes)
        const envTrunc = await runStdin(sendArgs, over64k, { send: vi.fn() });
        expect(envTrunc.error).toContain("read stopped at 65536 bytes");
        expect(envTrunc.hint).toContain("65536-byte read cap");
        const truncPath = extractDraftPath(envTrunc.hint);
        const savedPrefix = fs.readFileSync(truncPath, "utf8");
        expect(savedPrefix).toBe("中".repeat(21845)); // cjk-fixture
        expect(savedPrefix).not.toContain("\uFFFD");
      });
    });

    it("saves --stdin captured prefix on /.local/clones > 256 KiB, --external-ref over-length, and --ask over-length/alignment", async () => {
      await withWorkspace(async (wsDir) => {
        const over256k = "z".repeat(256 * 1024 + 50);
        const envLocal = await runStdin(
          ["message", "send", "--target", "/.local/clones", "--stdin"],
          over256k,
          { send: vi.fn() },
        );
        expect(envLocal.error).toContain("exceeds 256 KiB (262144 UTF-8 bytes)");
        expect(envLocal.hint).toContain("262144-byte read cap");
        expect(fs.readFileSync(extractDraftPath(envLocal.hint), "utf8")).toBe("z".repeat(256 * 1024));

        const overIm = "m".repeat(4097);
        const envExt = await runStdin(
          ["message", "send", "--external-ref", "ext_tg_1", "--stdin"],
          overIm,
          { externalSend: vi.fn() },
        );
        expect(envExt.error).toContain("input exceeds 4096 UTF-8 bytes");
        expect(envExt.hint).toContain("4096-byte read cap");
        expect(fs.readFileSync(extractDraftPath(envExt.hint), "utf8")).toBe("m".repeat(4096));

        const overAsk = JSON.stringify({ summary: "x".repeat(9000), questions: [] });
        const envAskOver = await runStdin(
          ["message", "send", "--target", "/s#0042/general", "--ask", "--stdin"],
          overAsk,
          { send: vi.fn() },
        );
        expect(envAskOver.error).toContain("input exceeds 8192 UTF-8 bytes");
        expect(envAskOver.hint).toContain("8192-byte read cap");
        expect(fs.readFileSync(extractDraftPath(envAskOver.hint), "utf8")).toBe(overAsk.slice(0, 8192));

        const validAsk = JSON.stringify({
          summary: "Pick one",
          questions: [{ question: "Which?", options: [{ label: "A", recommended: true }, { label: "B" }] }],
        });
        const envAskBlocked = await runStdin(
          ["message", "send", "--target", "/s#0042/general", "--ask", "--stdin"],
          validAsk,
          { send: async () => makeBlocked(1, 5) },
        );
        expect(envAskBlocked.error).toContain("channel not aligned");
        const askDraft = extractDraftPath(envAskBlocked.hint);
        expect(path.dirname(askDraft)).toBe(join(wsDir, ".tmp", "send-drafts"));
        expect(fs.readFileSync(askDraft, "utf8")).toBe(validAsk);
      });
    });

    it("does NOT create a draft file when --file is used on channel not aligned or over-length errors", async () => {
      await withWorkspace(async (wsDir) => {
        const userFile = join(wsDir, "user-note.txt");
        fs.writeFileSync(userFile, "short user body", "utf8");
        const blocked = await runCli(
          ["message", "send", "--target", "/s#0042/general", "--file", userFile],
          { send: async () => makeBlocked(1, 3) },
        );
        expect(blocked.error).toContain("channel not aligned");
        expect(blocked.hint).toBeUndefined();

        const overFile = join(wsDir, "over-note.txt");
        fs.writeFileSync(overFile, "a".repeat(1600), "utf8");
        const over = await runCli(
          ["message", "send", "--target", "/s#0042/general", "--file", overFile],
          { send: vi.fn() },
        );
        expect(over.error).toContain("max 1536");
        expect(over.hint).toBeUndefined();
        expect(fs.existsSync(join(wsDir, ".tmp", "send-drafts"))).toBe(false);
      });
    });

    it("never swallows or alters the original CliError when draft-file writing fails", async () => {
      await withTempDir("alook-cli-draft-fail-", async (tmp) => {
        const blockingFile = join(tmp, "not-a-dir");
        fs.writeFileSync(blockingFile, "block", "utf8");
        const prevEnv = {
          ALOOK_WORKSPACE_PATH: process.env.ALOOK_WORKSPACE_PATH,
          TMPDIR: process.env.TMPDIR,
          TMP: process.env.TMP,
          TEMP: process.env.TEMP,
        };
        process.env.ALOOK_WORKSPACE_PATH = blockingFile;
        process.env.TMPDIR = blockingFile;
        process.env.TMP = blockingFile;
        process.env.TEMP = blockingFile;
        try {
          const blocked = await runStdin(sendArgs, "must keep original error", {
            send: async () => makeBlocked(3, 19),
          });
          expect(blocked.error).toBe(
            "channel not aligned: 3 unread message(s) in /s#0042/general (latest /s#0042/general#19). "
              + "Run `alook inbox pull` and READ the new messages before deciding whether to resend, adjust, or skip your message.",
          );
          expect(blocked.hint).toBeUndefined();

          const over = await runStdin(sendArgs, "b".repeat(1540), { send: vi.fn() });
          expect(over.error).toBe(
            `message send: --stdin body is 1540 bytes; max 1536. Rewrite it before retrying.\n\n${MESSAGE_SEND_STDIN_POLICY}`,
          );
          expect(over.hint).toBeUndefined();
        } finally {
          for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
        }
      });
    });
  });

  it("surfaces CliError cleanly without double-wrapping when --file exceeds maxBytes", async () => {
    const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
    const pageWriteSpy = vi.fn();
    const env = await withTempDir("alook-cli-file-limit-", async (tmp) => {
      const oversized = join(tmp, "huge.md");
      fs.writeFileSync(oversized, "b".repeat(ALOOK_DOC_MAX_BYTES + 1), "utf8");
      return runCli(["page", "write", "--id", "page_001", "--if-match", '"v1"', "--file", oversized], { pageDocWrite: pageWriteSpy });
    });
    const error = env.error ?? "";
    expect(error).toContain(`input exceeds ${ALOOK_DOC_MAX_BYTES} UTF-8 bytes`);
    expect(error).not.toContain("cannot read file:");
    expect(pageWriteSpy).not.toHaveBeenCalled();
  });

  it("fails fast when --stdin is attached to a TTY", async () => {
    const sendSpy = vi.fn();
    expect((await runStdin(sendArgs, "", { send: sendSpy }, true)).error).toContain("requires piped input");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("allows whitespace-only stdin only when an attachment is present", async () => {
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/s/c", text: "" }));
    expect((await runStdin(sendArgs, "   \n", { send: sendSpy })).error).toContain("--stdin");
    expect(sendSpy).not.toHaveBeenCalled();

    await runStdin([...sendArgs, "--attachment", "att_1"], "   \n");
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: "   \n" } }));
  });

  it("validates the repaired body before sending", async () => {
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/s/c", text: "" }));
    expect((await runStdin(sendArgs, "ALOOK_MESSAGE_ONLY'\n", { send: sendSpy })).error).toContain("--stdin");
    expect(sendSpy).not.toHaveBeenCalled();

    await runStdin([...sendArgs, "--attachment", "att_1"], "ALOOK_MESSAGE_ONLY'\n");
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ content: { text: "" } }));
  });

  it("requires --stdin or --file even when an attachment is present", async () => {
    const sendSpy = vi.fn();
    const env = await runCli(
      ["message", "send", "--target", "/s#0042/general", "--attachment", "att_1"],
      { send: sendSpy },
    );
    expect(env.error).toContain("--stdin");
    expect(env.error).toContain("--file");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("rejects empty EOF without an attachment", async () => {
    const sendSpy = vi.fn();
    expect((await runStdin(sendArgs, "", { send: sendSpy })).error).toContain("--stdin");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("reads UTF-8 --file bodies (stripping single BOM, preserving CRLF) and guards invalid sources", async () => {
    const cjkBody = "@alice#0001 中文测试 🎉\r\n第二行\r\n"; // cjk-fixture
    const sendSpy = vi.fn(async () => makeSent({ seq: "#1", channel: "/s/c", text: "" }));
    const externalSendSpy = vi.fn(async () => ({
      state: "sent" as const,
      externalRef: "ext_gm_1",
      platform: "gmail" as const,
      messageId: "msg_1",
      accountEmail: "a@example.com",
      triggerId: "trg_1",
    }));

    await withTempDir("alook-send-file-", async (dir) => {
      const bomFile = join(dir, "msg.txt");
      fs.writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(cjkBody, "utf8")]));
      await runCli(["message", "send", "--target", "/s#0042/general", "--file", bomFile], { send: sendSpy });
      expect(sendSpy).toHaveBeenLastCalledWith(expect.objectContaining({ content: { text: cjkBody } }));

      // Also strips single leading UTF-8 BOM from piped --stdin
      await runStdin(sendArgs, `\uFEFF${cjkBody}`, { send: sendSpy });
      expect(sendSpy).toHaveBeenLastCalledWith(expect.objectContaining({ content: { text: cjkBody } }));

      // --ask JSON with UTF-8 BOM via --file parses cleanly
      const askFile = join(dir, "ask.json");
      const cjkSummary = "选择方案"; // cjk-fixture
      const cjkQuestion = "下一步?"; // cjk-fixture
      const cjkOptA = "发布"; // cjk-fixture
      const cjkOptB = "稍后"; // cjk-fixture
      const askJson = JSON.stringify({
        summary: cjkSummary,
        questions: [{
          question: cjkQuestion,
          options: [{ label: cjkOptA, recommended: true }, { label: cjkOptB }],
        }],
      });
      fs.writeFileSync(askFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(askJson, "utf8")]));
      const askEnv = await runCli(
        ["message", "send", "--target", "/s#0042/general", "--ask", "--file", askFile],
        { send: sendSpy },
      );
      expect(askEnv.error).toBeUndefined();
      expect(sendSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        question: expect.objectContaining({ summary: cjkSummary }),
      }));

      // Invalid UTF-8 bytes in --ask --file fail closed
      const badUtf8File = join(dir, "bad.json");
      fs.writeFileSync(badUtf8File, Buffer.from([0xff, 0xfe, 0x7b, 0x7d]));
      const badUtf8Env = await runCli(
        ["message", "send", "--target", "/s#0042/general", "--ask", "--file", badUtf8File],
        { send: sendSpy },
      );
      expect(badUtf8Env.error).toContain("valid UTF-8");

      // --external-ref with --file
      await runCli(
        ["message", "send", "--external-ref", "ext_gm_1", "--file", bomFile],
        { externalSend: externalSendSpy },
      );
      expect(externalSendSpy).toHaveBeenCalledWith(expect.objectContaining({
        externalRef: "ext_gm_1",
        text: cjkBody.trim(),
      }));

      // Rejects --stdin + --file together
      const conflict = await runStdin(
        ["message", "send", "--target", "/s#0042/general", "--stdin", "--file", bomFile],
        "hi",
        { send: sendSpy },
      );
      expect(conflict.error).toContain("mutually exclusive");

      // Rejects non-regular file (directory) cleanly before reading
      const dirErr = await runCli(
        ["message", "send", "--target", "/s#0042/general", "--file", dir],
        { send: sendSpy },
      );
      expect(dirErr.error).toContain("regular file");

      // Rejects whitespace-only --file path and empty --file on --external-ref / --ask
      const blankFileErr = await runCli(
        ["message", "send", "--target", "/s#0042/general", "--file", "   "],
        { send: sendSpy },
      );
      expect(blankFileErr.error).toContain("must be a non-empty file path");

      const emptyFile = join(dir, "empty.txt");
      fs.writeFileSync(emptyFile, "   \r\n", "utf8");
      const emptyMailExt = await runCli(
        ["message", "send", "--external-ref", "ext_gm_1", "--file", emptyFile],
        { externalSend: externalSendSpy },
      );
      expect(emptyMailExt.error).toContain("--file must contain non-empty email reply text");
      const emptyImExt = await runCli(
        ["message", "send", "--external-ref", "ext_tg_1", "--file", emptyFile],
        { externalSend: externalSendSpy },
      );
      expect(emptyImExt.error).toContain("--file must contain text unless --attachment <id> is present");
      const emptyAsk = await runCli(
        ["message", "send", "--target", "/s#0042/general", "--ask", "--file", emptyFile],
        { send: sendSpy },
      );
      expect(emptyAsk.error).toContain("--file must contain a JSON decision card payload");
    });
  });

  it.each(["", "   "])("rejects empty or whitespace --attachment %j before calling send or externalSend", async (badId) => {
    const sendSpy = vi.fn();
    const externalSendSpy = vi.fn();
    const targetEnv = await runStdin([...sendArgs, "-a", badId], "hi", { send: sendSpy });
    expect(targetEnv.error).toContain("--attachment <id> must be a non-empty attachment id");
    expect(sendSpy).not.toHaveBeenCalled();

    const extEnv = await runStdin(
      ["message", "send", "--external-ref", "ext_tg_att", "-a", badId, "--stdin"],
      "hi",
      { externalSend: externalSendSpy },
    );
    expect(extEnv.error).toContain("--attachment <id> must be a non-empty attachment id");
    expect(externalSendSpy).not.toHaveBeenCalled();
  });

  it("documents bounded --stdin/--file and Windows PowerShell UTF-8 guidance while omitting --text", async () => {
    const { out: help } = await runHelp(["message", "send", "-h"]);
    expect(help).toContain("--stdin");
    expect(help).toContain("--file <path>");
    expect(help).toContain("$OutputEncoding = [System.Text.UTF8Encoding]::new($false)");
    expect(help).toContain("max 1 KiB");
    expect(help).not.toContain("--text");
  });

  it("keeps --text removed from the public parser", async () => {
    const sendSpy = vi.fn();
    expect((await runStdin([...sendArgs, "--text", "legacy"], "hi", { send: sendSpy })).error)
      .toContain("unknown option '--text'");
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe("commit", () => {
  it.each([false, true])("records the literal piped log with no-reset=%s", async (noReset) => {
    const commit = vi.fn(async (req: Parameters<ServerApi["commit"]>[0]) => ({ committed: true as const, no: 3, reset: req.reset }));
    const log = "  I reviewed corrections.\nNext: finish the remaining source. 🎉\n";
    const env = await runStdin(["commit", "--stdin", ...(noReset ? ["--no-reset"] : [])], log, { commit });
    expect(commit).toHaveBeenCalledWith({ log, reset: !noReset });
    expect(env).toEqual({ success: { committed: true, no: 3, reset: !noReset } });
  });

  it("reads a literal file and rejects conflicting sources", async () => {
    const log = "  I checked € and emoji 🎉.\n";
    const commit = vi.fn(async (req: Parameters<ServerApi["commit"]>[0]) => ({ committed: true as const, no: 0, reset: req.reset }));
    await withTempDir("commit-cli-", async (dir) => {
      const file = join(dir, "log.md");
      fs.writeFileSync(file, log);
      await runCli(["commit", "--file", file], { commit });
      expect(commit).toHaveBeenCalledWith({ log, reset: true });
      commit.mockClear();
      expect((await runStdin(["commit", "--file", file, "--stdin"], log)).error).toContain("mutually exclusive");
      expect(commit).not.toHaveBeenCalled();
    });
  });

  it.each(["", " \n", "x".repeat(10241), "🎉".repeat(2561)])("rejects an invalid log without invoking the daemon (%#)", async (log) => {
    const commit = vi.fn();
    expect((await runStdin(["commit", "--stdin"], log, { commit })).error).toBeTypeOf("string");
    expect(commit).not.toHaveBeenCalled();
  });

  it("accepts exactly 10240 UTF-8 bytes", async () => {
    const commit = vi.fn(async () => ({ committed: true as const, no: 0, reset: false }));
    await runStdin(["commit", "--stdin", "--no-reset"], "🎉".repeat(2560), { commit });
    expect(commit).toHaveBeenCalledOnce();
  });

  it.each([
    [["commit"]],
    [["commit", "--file", "/nonexistent/commit-log"]],
    [["commit", "--handoff", "legacy"]],
    [["nap"]],
  ])(
    "rejects missing input, unavailable files and removed commands: %j",
    async (args) => {
      const commit = vi.fn();
      expect((await runCli(args, { commit })).error).toBeTypeOf("string");
      expect(commit).not.toHaveBeenCalled();
    },
  );

  it("documents commit and its input limit without the old command", async () => {
    const { out: commitHelp } = await runHelp(["commit", "-h"]);
    expect(commitHelp).toContain("--no-reset");
    expect(commitHelp).toContain("10 KiB");
    expect(commitHelp).not.toContain("--handoff");
    expect((await runHelp(["-h"])).out).not.toMatch(/\bnap\b/);
  });
});

describe("platform main CLI envelopes", () => {
  it("prints batch field errors as one JSON line through main", async () => {
    const env = await runCli(
      ["platform", "bot", "--create", JSON.stringify({ name: "Reviewer", machineId: "machine", backendId: "codex", reason: "Independent check" })],
      {
        platformBot: async () => {
          throw makeError("Unsupported effort", {
            code: "INVALID_REASONING_EFFORT",
            platformDetails: { itemIndex: 2, field: "reasoningEffort", allowedValues: ["low"] },
          });
        },
      },
    );
    expect(env).toEqual({
      error: "Unsupported effort",
      code: "INVALID_REASONING_EFFORT",
      itemIndex: 2,
      field: "reasoningEffort",
      allowedValues: ["low"],
    });
  });

  it("prints refresh failures directly through the real main error path", async () => {
    const env = await runCli(
      ["platform", "machine", "--models", "--id", "machine", "--backend", "codex", "--refresh"],
      {
        platformMachine: async () => {
          throw makeError("Target machine is offline", { code: "MACHINE_OFFLINE", platformDetails: { machineId: "machine" } });
        },
      },
    );
    expect(env).toEqual({ error: "Target machine is offline", code: "MACHINE_OFFLINE", machineId: "machine" });
  });
});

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
    expect((await runStdin(["platform", "feedback", "--stdin"], text, { platformFeedback }, tty)).error).toBeTypeOf("string");
    expect(platformFeedback).not.toHaveBeenCalled();
  });
});

function makePageSpies(
  id: string,
  type: "page" | "game" | "docs" | "slides" | "dashboard" | "skill" = "page",
  title = "Test",
) {
  return {
    upload: vi.fn(async () => ({ id: "archive-id", filename: "page.zip", contentType: "application/zip", size: 17 })),
    pageCreate: vi.fn(async () => ({ kind: "alook_page" as const, id, type, title })),
    pageCover: vi.fn(async () => ({ id, etag: "revision" })),
    pageDelete: vi.fn(async () => ({ deleted: true as const })),
    send: vi.fn(stubApi().send),
  };
}

it("uploads a Page via page upload and attaches only its id on message send, retaining reminder behavior", async () => {
  const { upload, pageCreate, pageCover, send } = makePageSpies("page_existing");
  await withTempDir("page-cli-", async (folder) => {
    const coverPath = join(folder, "cover.png");
    await fsp.writeFile(join(folder, ".artifact.json"), JSON.stringify({ type: "page", title: "Test" }));
    await fsp.writeFile(join(folder, "index.html"), "<title>Test</title>");
    await fsp.writeFile(coverPath, TINY_PNG);

    expect(await runStdin(["message", "send", "--page", folder, "--target", "/s#0042/general", "--stdin"], "Review this Page", {
      attachmentUpload: upload,
      pageCreate,
      pageCover,
      send,
    })).toMatchObject({ error: expect.stringContaining("Page id") });
    expect(upload).not.toHaveBeenCalled();
    expect(pageCreate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    expect((await runCliWithCode(["page", "upload", "--dir", folder, "--title", "Custom Title", "--cover", coverPath])).code).toBe(0);
    expect(upload).toHaveBeenCalledOnce();
    expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "archive-id", title: "Custom Title" });
    expect(pageCover).toHaveBeenCalledWith({ id: "page_existing", data: new Uint8Array(TINY_PNG), contentType: "image/png" });
    expect((await runStdinWithCode(["message", "send", "--page", "page_existing", "--target", "/s#0042/general", "--stdin"], "Review this Page")).code).toBe(0);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      page: { id: "page_existing" },
      content: { text: "Review this Page" },
      nonce: expect.any(String),
    }));
  });
});

it("reuses a live Page id without a file upload or resource creation", async () => {
  const upload = vi.fn();
  const pageCreate = vi.fn();
  const send = vi.fn(stubApi().send);
  await runStdin(["message", "send", "--page", "page_shared", "--target", "/s#0042/general", "--stdin"], "Shared", {
    attachmentUpload: upload,
    pageCreate,
    send,
  });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ page: { id: "page_shared" } }));
  expect(upload).not.toHaveBeenCalled();
  expect(pageCreate).not.toHaveBeenCalled();
});

it("page upload auto-captures a local cover before any network call when --cover is omitted, fails pre-network on capture error, and supports --cover override", async () => {
  const { upload, pageCreate, pageCover } = makePageSpies("page_uploaded");
  const localCapture = vi.fn(async () => ({
    data: new Uint8Array(TINY_PNG),
    contentType: "image/png" as const,
    type: "page",
    width: 1280,
    height: 800,
  }));
  setLocalPageCoverCapturerForTesting(localCapture);
  try {
    await withTempDir("page-upload-cli-", async (folder) => {
      const coverPath = join(folder, "cover.png");
      await fsp.writeFile(coverPath, TINY_PNG);
      await runCli(["page", "upload", "--dir", folder], { attachmentUpload: upload, pageCreate, pageCover });
      expect(upload).not.toHaveBeenCalled();
      expect(pageCreate).not.toHaveBeenCalled();
      expect(localCapture).not.toHaveBeenCalled();

      await fsp.writeFile(join(folder, ".artifact.json"), JSON.stringify({ type: "page" }));
      await fsp.writeFile(join(folder, "index.html"), "<title>Test</title>");

      localCapture.mockRejectedValueOnce(new Error("no local browser found"));
      expect(await runCli(["page", "upload", "--dir", folder])).toMatchObject({ error: expect.stringContaining("no local browser") });
      expect(upload).not.toHaveBeenCalled();
      expect(pageCreate).not.toHaveBeenCalled();

      const res = await runCliWithCode(["page", "upload", "--dir", folder]);
      expect(res.code).toBe(0);
      expect(localCapture).toHaveBeenCalledTimes(2);
      expect(localCapture.mock.invocationCallOrder[1]).toBeLessThan(upload.mock.invocationCallOrder[0]!);
      expect(upload).toHaveBeenCalledOnce();
      expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "archive-id" });
      expect(pageCover).toHaveBeenCalledWith({ id: "page_uploaded", data: new Uint8Array(TINY_PNG), contentType: "image/png" });
      expect(res.env).toMatchObject({ success: { id: "page_uploaded" } });

      expect((await runCliWithCode(["page", "upload", "--dir", folder, "--cover", coverPath])).code).toBe(0);
      expect(localCapture).toHaveBeenCalledTimes(2);
      expect(pageCover).toHaveBeenCalledTimes(2);
    });
  } finally {
    setLocalPageCoverCapturerForTesting(null);
  }
});

it("lists the bot's own Page total and deletes by id through the canonical resource APIs", async () => {
  const pageList = vi.fn(async () => ({ total: 3, pages: [] }));
  const pageDelete = vi.fn(async () => ({ deleted: true as const }));
  expect(await runCli(["page", "list", "--limit", "100", "--cursor", "next-page"], { pageList, pageDelete }))
    .toMatchObject({ success: { total: 3 } });
  expect(pageList).toHaveBeenCalledWith({ limit: 100, cursor: "next-page" });
  await runCli(["page", "list", "--limit", "101"]);
  expect(pageList).toHaveBeenCalledTimes(1);
  expect(await runCli(["page", "delete", "--id", "page_owned"])).toEqual({ success: { deleted: true } });
  expect(pageDelete).toHaveBeenCalledWith({ id: "page_owned" });
});

it("uploads, reads, and writes Markdown Docs with ETag optimistic locking without local preview capture", async () => {
  const upload = vi.fn(async () => ({ id: "md-att-1", filename: "spec.md", contentType: "text/markdown", size: 36 }));
  const pageCreate = vi.fn(async () => ({
    kind: "alook_page" as const,
    id: "page_doc_1",
    type: "docs",
    title: "Launch Spec",
    excerpt: "Plain Markdown in R2.",
  }));
  const docBase = { id: "page_doc_1", type: "docs" as const, canEdit: true, canManageShare: false };
  const pageDocRead = vi.fn(async () => ({
    ...docBase,
    title: "Launch Spec",
    markdown: "# Launch Spec\n\nPlain Markdown in R2.\n",
    etag: "etag_v1",
    updatedAt: "2026-12-10T12:00:00.000Z",
  }));
  const pageDocWrite = vi.fn(async () => ({
    ...docBase,
    title: "Updated Spec",
    markdown: "# Updated Spec\n\nShipped.\n",
    etag: "etag_v2",
    updatedAt: "2026-12-10T12:05:00.000Z",
  }));
  const localCapture = vi.fn();
  setLocalPageCoverCapturerForTesting(localCapture);
  try {
    await withTempDir("doc-cli-", async (folder) => {
      const docPath = join(folder, "spec.md");
      await fsp.writeFile(docPath, "# Launch Spec\n\nPlain Markdown in R2.\n");

      const uploadRes = await runCliWithCode(["page", "upload", "--file", docPath, "--title", "Launch Spec"], {
        attachmentUpload: upload,
        pageCreate,
        pageDocRead,
        pageDocWrite,
      });
      expect(uploadRes.code).toBe(0);
      expect(localCapture).not.toHaveBeenCalled();
      expect(upload).toHaveBeenCalledWith(expect.objectContaining({
        file: expect.objectContaining({ filename: "spec.md", contentType: "text/markdown" }),
      }));
      expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "md-att-1", type: "docs", title: "Launch Spec" });

      const readRes = await runCliWithCode(["page", "read", "--id", "page_doc_1"]);
      expect(readRes.code).toBe(0);
      expect(pageDocRead).toHaveBeenCalledWith({ id: "page_doc_1" });
      expect(readRes.env).toMatchObject({ success: { id: "page_doc_1", content: "# Launch Spec\n\nPlain Markdown in R2.\n", etag: "etag_v1" } });

      const writeRes = await runStdinWithCode(
        ["page", "write", "--id", "page_doc_1", "--if-match", "etag_v1", "--title", "Updated Spec", "--stdin"],
        "# Updated Spec\n\nShipped.\n",
      );
      expect(writeRes.code).toBe(0);
      expect(pageDocWrite).toHaveBeenCalledWith({
        id: "page_doc_1",
        markdown: "# Updated Spec\n\nShipped.\n",
        ifMatch: "etag_v1",
        title: "Updated Spec",
      });
      expect(writeRes.env).toMatchObject({ success: { content: "# Updated Spec\n\nShipped.\n", etag: "etag_v2" } });
    });
  } finally {
    setLocalPageCoverCapturerForTesting(null);
  }
});

it("uploads Alook Slides via page upload --slides (auto-capturing Slide 1 cover, supporting --cover override & rollback) and uploads assets via page asset upload", async () => {
  const capturedPng = new Uint8Array(TINY_PNG);
  const upload = vi.fn(async () => ({
    id: "att_slides_1",
    filename: "slides.zip",
    contentType: "application/zip",
    size: 1,
  }));
  const { pageCreate, pageCover, pageDelete } = makePageSpies("page_slides_1", "slides", "Deck");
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
    size: TINY_PNG.byteLength,
    url: "/api/community/pages/page_slides_1/assets/abc123.png",
  }));
  setLocalSlidesCoverCapturerForTesting(slidesCapture);
  try {
    await withTempDir("alook-slides-cli-", async (folder) => {
      // 1. Single markdown file auto-captures Slide 1 cover and uploads via pageCover
      const mdFile = join(folder, "deck.md");
      await fsp.writeFile(mdFile, "# Deck\n\n---\n\n## Slide 2\n");
      expect((await runCliWithCode(["page", "upload", "--slides", mdFile], {
        attachmentUpload: upload,
        pageCreate,
        pageCover,
        pageDelete,
        pageAssetUpload,
      })).code).toBe(0);
      expect(slidesCapture).toHaveBeenCalledWith({ markdown: "# Deck\n\n---\n\n## Slide 2\n", title: undefined });
      expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "att_slides_1", type: "slides" });
      expect(pageCover).toHaveBeenCalledWith({ id: "page_slides_1", data: capturedPng, contentType: "image/png" });

      // 2. Directory deck with theme.css + assets passes both to slidesCapture and uploads zip + cover
      const deckDir = join(folder, "deck-dir");
      await fsp.mkdir(join(deckDir, "assets"), { recursive: true });
      await fsp.writeFile(join(deckDir, "slides.md"), "# Deck Dir\n\n![Hero](./assets/hero.png)\n");
      await fsp.writeFile(join(deckDir, "theme.css"), ":root { --slide-accent: #C84B31; }\n");
      await fsp.writeFile(join(deckDir, "assets", "hero.png"), TINY_PNG);
      expect((await runCliWithCode(["page", "upload", "--slides", deckDir, "--title", "Custom Deck"])).code).toBe(0);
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
      await fsp.writeFile(imgPath, TINY_PNG);
      slidesCapture.mockClear();
      expect((await runCliWithCode(["page", "upload", "--slides", mdFile, "--cover", imgPath])).code).toBe(0);
      expect(slidesCapture).not.toHaveBeenCalled();
      expect(pageCover).toHaveBeenCalledTimes(3);
      expect(pageCover).toHaveBeenLastCalledWith({ id: "page_slides_1", data: new Uint8Array(TINY_PNG), contentType: "image/png" });

      // 4. Cover upload failure rolls back newly created Slides page (and reports page delete cmd if rollback fails)
      pageCover.mockRejectedValueOnce(new Error("forbidden"));
      expect(await runCli(["page", "upload", "--slides", mdFile, "--cover", imgPath]))
        .toMatchObject({ error: expect.stringContaining("rolled back Slides creation") });
      expect(pageDelete).toHaveBeenCalledWith({ id: "page_slides_1" });

      pageCover.mockRejectedValueOnce(new Error("forbidden"));
      pageDelete.mockRejectedValueOnce(new Error("delete unavailable"));
      const rollbackFailEnv = await runCli(["page", "upload", "--slides", mdFile, "--cover", imgPath]);
      expect(JSON.stringify(rollbackFailEnv)).toContain("Slides page_slides_1 was created");
      expect(JSON.stringify(rollbackFailEnv)).toContain("page delete --id page_slides_1");

      // 5. page asset upload works cleanly
      const assetRes = await runCliWithCode(["page", "asset", "upload", "--id", "page_slides_1", "--file", imgPath]);
      expect(assetRes.code).toBe(0);
      expect(pageAssetUpload).toHaveBeenCalledWith({
        id: "page_slides_1",
        data: new Uint8Array(TINY_PNG),
        contentType: "image/png",
        filename: "extra.png",
      });
      expect(assetRes.env).toMatchObject({ success: { path: "./assets/abc123.png" } });

      // 6. Error paths: --cover with --file (Docs), missing slides.md in dir, non-image asset
      expect((await runCli(["page", "upload", "--file", mdFile, "--cover", imgPath])).error).toContain("--cover");

      const emptyDir = join(folder, "no-slides");
      await fsp.mkdir(emptyDir, { recursive: true });
      expect((await runCli(["page", "upload", "--slides", emptyDir])).error).toContain("slides.md");

      const badImg = join(folder, "bad.svg");
      await fsp.writeFile(badImg, "<svg/>");
      expect((await runCli(["page", "asset", "upload", "--id", "page_slides_1", "--file", badImg])).error)
        .toContain("PNG, JPEG, WebP, or GIF");
    });
  } finally {
    setLocalSlidesCoverCapturerForTesting(null);
  }
});

it("supports Alook Skill upload, list --type, read with assets, and page asset CRUD", async () => {
  const upload = vi.fn(async () => ({
    id: "att_skill_1",
    filename: "skill.zip",
    contentType: "application/zip",
    size: 128,
  }));
  const { pageCreate } = makePageSpies("page_skill_1", "skill", "Audit Skill");
  const pageList = vi.fn(async () => ({
    total: 1,
    pages: [{
      id: "page_skill_1",
      type: "skill",
      title: "Audit Skill",
      createdAt: "2027-01-01T00:00:00.000Z",
      messageCount: 0,
    }],
  }));
  const sampleAsset = {
    path: "scripts/run.py",
    size: 12,
    contentType: "text/x-python; charset=utf-8",
    updatedAt: "2027-01-01T00:00:00.000Z",
  };
  const pageDocRead = vi.fn(async () => ({
    id: "page_skill_1",
    type: "skill" as const,
    title: "Audit Skill",
    markdown: "---\nname: Audit Skill\n---\n# Body",
    skillMeta: { name: "Audit Skill" },
    assets: [sampleAsset],
    etag: "etag_skl_1",
    updatedAt: "2027-01-01T00:00:00.000Z",
    canEdit: true,
    canManageShare: false,
  }));
  const pageAssetList = vi.fn(async () => ({ assets: [sampleAsset] }));
  const pageAssetUpload = vi.fn(async () => ({
    path: "scripts/run.py",
    name: "run.py",
    contentType: "text/x-python; charset=utf-8",
    size: 12,
    url: "/api/community/pages/page_skill_1/assets/scripts/run.py",
  }));
  const pageAssetDownload = vi.fn(async (req: { path: string; destPath: string }) => ({
    path: req.path,
    destPath: req.destPath,
    size: 12,
    contentType: "text/x-python; charset=utf-8",
  }));
  const pageAssetDelete = vi.fn(async (req: { path: string }) => ({ deleted: true as const, path: req.path }));

  await withTempDir("alook-skill-cli-", async (folder) => {
    const skillMd = join(folder, "SKILL.md");
    await fsp.writeFile(skillMd, "---\nname: Audit Skill\ndescription: Checks diffs.\n---\n# Audit Skill\n");

    const apiOverrides = {
      attachmentUpload: upload,
      pageCreate,
      pageList,
      pageDocRead,
      pageAssetList,
      pageAssetUpload,
      pageAssetDownload,
      pageAssetDelete,
    };

    // 1. Single SKILL.md upload
    expect((await runCliWithCode(["page", "upload", "--skill", skillMd], apiOverrides)).code).toBe(0);
    expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "att_skill_1", type: "skill" });

    // 2. Directory upload with nested assets zips and uploads as application/zip
    const skillDir = join(folder, "my-skill");
    await fsp.mkdir(join(skillDir, "scripts"), { recursive: true });
    await fsp.writeFile(join(skillDir, "SKILL.md"), "---\nname: Audit Skill\n---\n# Dir Skill\n");
    await fsp.writeFile(join(skillDir, "scripts", "run.py"), "print('ok')\n");
    expect((await runCliWithCode(["page", "upload", "--skill", skillDir, "--title", "Custom Skill"])).code).toBe(0);
    expect(upload).toHaveBeenLastCalledWith(expect.objectContaining({
      file: expect.objectContaining({ filename: "skill.zip", contentType: "application/zip" }),
    }));
    expect(pageCreate).toHaveBeenLastCalledWith({
      archiveAttachmentId: "att_skill_1",
      type: "skill",
      title: "Custom Skill",
    });

    // 3. page list --type skill & invalid --type
    expect((await runCliWithCode(["page", "list", "--type", "skill", "--limit", "25"])).code).toBe(0);
    expect(pageList).toHaveBeenCalledWith({ type: "skill", limit: 25 });
    expect((await runCli(["page", "list", "--type", "bogus"])).error).toContain("--type must be one of");

    // 4. page read returns content + assets in 1 roundtrip
    const readRes = await runCliWithCode(["page", "read", "--id", "page_skill_1"]);
    expect(readRes.code).toBe(0);
    expect(readRes.env).toMatchObject({
      success: { id: "page_skill_1", type: "skill", assets: [{ path: "scripts/run.py" }] },
    });

    // 5. page asset list / upload (--path) / download (--out) / delete
    const listAssetsRes = await runCliWithCode(["page", "asset", "list", "--id", "page_skill_1"]);
    expect(listAssetsRes.code).toBe(0);
    expect(pageAssetList).toHaveBeenCalledWith({ id: "page_skill_1" });

    const pyFile = join(skillDir, "scripts", "run.py");
    const upAssetRes = await runCliWithCode([
      "page", "asset", "upload", "--id", "page_skill_1", "--file", pyFile, "--path", "scripts/run.py",
    ]);
    expect(upAssetRes.code).toBe(0);
    expect(pageAssetUpload).toHaveBeenCalledWith(expect.objectContaining({
      id: "page_skill_1",
      path: "scripts/run.py",
      contentType: "text/x-python; charset=utf-8",
    }));

    const outPath = join(folder, "downloaded.py");
    const dlRes = await runCliWithCode([
      "page", "asset", "download", "--id", "page_skill_1", "--path", "scripts/run.py", "--out", outPath,
    ]);
    expect(dlRes.code).toBe(0);
    expect(pageAssetDownload).toHaveBeenCalledWith({ id: "page_skill_1", path: "scripts/run.py", destPath: outPath });

    const delRes = await runCliWithCode([
      "page", "asset", "delete", "--id", "page_skill_1", "--path", "scripts/run.py",
    ]);
    expect(delRes.code).toBe(0);
    expect(pageAssetDelete).toHaveBeenCalledWith({ id: "page_skill_1", path: "scripts/run.py" });

    // Dot-segment traversal fails locally before any API call
    pageAssetDelete.mockClear();
    pageAssetDownload.mockClear();
    expect((await runCli([
      "page", "asset", "delete", "--id", "page_skill_1", "--path", "../../pg_other",
    ])).error).toContain("invalid asset path");
    expect((await runCli([
      "page", "asset", "download", "--id", "page_skill_1", "--path", "../../pg_other/doc", "--out", outPath,
    ])).error).toContain("invalid asset path");
    expect(pageAssetDelete).not.toHaveBeenCalled();
    expect(pageAssetDownload).not.toHaveBeenCalled();

    // 6. Error paths: missing SKILL.md, --cover with --skill, invalid asset path
    const emptyDir = join(folder, "empty-skill");
    await fsp.mkdir(emptyDir, { recursive: true });
    expect((await runCli(["page", "upload", "--skill", emptyDir])).error).toContain("SKILL.md");
    expect((await runCli(["page", "upload", "--skill", skillMd, "--cover", pyFile])).error).toContain("--cover");
    const badAsset = await runCli([
      "page", "asset", "upload", "--id", "page_skill_1", "--file", pyFile, "--path", "../bad.py",
    ]);
    expect(badAsset.error).toContain("invalid asset path");

    // 7. Hidden `page access list|grant|revoke` commands
    const pageWriterList = vi.fn().mockResolvedValue({
      writers: [{
        userId: "user_bob", handle: "bob#0042", displayName: "bob",
        avatarUrl: null, isBot: false, createdAt: "2027-01-01T00:00:00.000Z",
      }],
    });
    const pageWriterGrant = vi.fn().mockResolvedValue({
      writer: {
        userId: "user_bob", handle: "bob#0042", displayName: "bob",
        avatarUrl: null, isBot: false, createdAt: "2027-01-01T00:00:00.000Z",
      },
      writers: [],
    });
    const pageWriterRevoke = vi.fn().mockResolvedValue({ removed: true, writers: [] });
    const accessOverrides = { pageWriterList, pageWriterGrant, pageWriterRevoke };

    expect((await runCliWithCode(["page", "access", "list", "--id", "page_skill_1"], accessOverrides)).code).toBe(0);
    expect(pageWriterList).toHaveBeenCalledWith({ id: "page_skill_1" });

    expect((await runCliWithCode(
      ["page", "access", "grant", "--id", "page_skill_1", "--handle", "bob#0042"], accessOverrides,
    )).code).toBe(0);
    expect(pageWriterGrant).toHaveBeenCalledWith({ id: "page_skill_1", handle: "bob#0042" });

    expect((await runCliWithCode(
      ["page", "access", "revoke", "--id", "page_skill_1", "--handle", "@bob#0042"], accessOverrides,
    )).code).toBe(0);
    expect(pageWriterRevoke).toHaveBeenCalledWith({ id: "page_skill_1", userId: "user_bob" });

    expect((await runCliWithCode(
      ["page", "access", "revoke", "--id", "page_skill_1", "--user-id", "user_bob"], accessOverrides,
    )).code).toBe(0);
    expect((await runCli(
      ["page", "access", "revoke", "--id", "page_skill_1", "--handle", "ghost#9999"], accessOverrides,
    )).error).toContain("writer not found");

    // Live `page -h` exposes `asset`, `access`, and `page upload -h` exposes `--skill`
    const helpOut = (await runHelp(["page", "-h"])).out;
    expect(helpOut).toContain("access");
    expect(helpOut).toContain("asset");
    expect((await runHelp(["page", "upload", "-h"])).out).toContain("--skill");
  });
});

it("uploads required cover only during page upload and rejects removed cover commands/flags", async () => {
  const { upload, pageCreate, pageCover, send } = makePageSpies("page_created");
  await withTempDir("page-cli-cover-", async (dir) => {
    const coverPath = join(dir, "cover.png");
    await fsp.writeFile(join(dir, ".artifact.json"), JSON.stringify({ type: "page", title: "Test" }));
    await fsp.writeFile(join(dir, "index.html"), "<h1>Hello</h1>");
    await fsp.writeFile(coverPath, TINY_PNG);

    expect((await runCliWithCode(["page", "upload", "--dir", dir, "--cover", coverPath], {
      pageCreate,
      pageCover,
      attachmentUpload: upload,
      send,
    })).code).toBe(0);
    expect(pageCover).toHaveBeenCalledWith({ id: "page_created", data: new Uint8Array(TINY_PNG), contentType: "image/png" });
    expect(pageCreate.mock.invocationCallOrder[0]).toBeLessThan(pageCover.mock.invocationCallOrder[0]!);

    expect((await runStdinWithCode(["message", "send", "--target", "/demo#0042/general", "--page", "page_created", "--stdin"], "Look")).code).toBe(0);
    expect(send).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
    expect(pageCover).toHaveBeenCalledOnce();

    expect(await runStdin(["message", "send", "--target", "/demo#0042/general", "--page", "page_created", "--page-cover", coverPath, "--stdin"], "Look"))
      .toHaveProperty("error");
    expect(await runCli(["page", "cover", "--id", "page_created", "--file", coverPath])).toHaveProperty("error");
    expect(pageCover).toHaveBeenCalledOnce();
  });
});

it("rolls back a newly created Page when cover upload fails, and reports page_id if rollback also fails", async () => {
  const { upload, pageCreate, pageDelete } = makePageSpies("page_partial");
  const pageCover = vi.fn(async () => { throw new Error("forbidden"); });
  await withTempDir("page-cli-cover-", async (dir) => {
    const coverPath = join(dir, "cover.png");
    await fsp.writeFile(join(dir, ".artifact.json"), JSON.stringify({ type: "page" }));
    await fsp.writeFile(join(dir, "index.html"), "Hello");
    await fsp.writeFile(coverPath, "<svg/>");

    expect(await runCli(["page", "upload", "--dir", dir, "--cover", coverPath], {
      attachmentUpload: upload,
      pageCreate,
      pageCover,
      pageDelete,
    })).toMatchObject({ error: expect.stringContaining("PNG") });
    expect(upload).not.toHaveBeenCalled();

    await fsp.writeFile(coverPath, TINY_PNG);
    expect(await runCli(["page", "upload", "--dir", dir, "--cover", coverPath]))
      .toMatchObject({ error: expect.stringContaining("rolled back") });
    expect(pageDelete).toHaveBeenCalledWith({ id: "page_partial" });

    pageDelete.mockRejectedValueOnce(new Error("delete unavailable"));
    const rollbackEnv = await runCli(["page", "upload", "--dir", dir, "--cover", coverPath]);
    expect(JSON.stringify(rollbackEnv)).toContain("page_partial was created");
    expect(JSON.stringify(rollbackEnv)).toContain("page delete --id page_partial");
  });
});

it("updates an existing static HTML Page in place with page upload --id, preserving cover when omitted and never deleting on cover error", async () => {
  const localCapture = vi.fn(async () => ({
    data: new Uint8Array(TINY_PNG),
    contentType: "image/png" as const,
    type: "page",
    width: 1280,
    height: 800,
  }));
  const upload = vi.fn(async () => ({
    id: "att_v2",
    filename: "page.zip",
    contentType: "application/zip",
    size: 1,
  }));
  const pageUpdate = vi.fn(async () => ({ kind: "alook_page" as const, id: "page_existing", type: "page", title: "Updated Title" }));
  const pageCreate = vi.fn();
  const pageCover = vi.fn(async () => ({ id: "page_existing", etag: "rev2" }));
  const pageDelete = vi.fn();
  setLocalPageCoverCapturerForTesting(localCapture);
  try {
    await withTempDir("page-cli-update-", async (dir) => {
      await fsp.writeFile(join(dir, "index.html"), "<h1>v2</h1>");
      const mdPath = join(dir, "note.md");
      await fsp.writeFile(mdPath, "# Note");
      const coverPath = join(dir, "cover.png");
      await fsp.writeFile(coverPath, TINY_PNG);

      // 1. Update without --cover: preserves cover (does not run local preview capture or pageCover) and does not call pageCreate.
      const res1 = await runCliWithCode(["page", "upload", "--id", "page_existing", "--dir", dir], {
        attachmentUpload: upload,
        pageCreate,
        pageUpdate,
        pageCover,
        pageDelete,
      });
      expect(res1.code).toBe(0);
      expect(pageCreate).not.toHaveBeenCalled();
      expect(localCapture).not.toHaveBeenCalled();
      expect(pageCover).not.toHaveBeenCalled();
      expect(pageUpdate).toHaveBeenCalledWith({ id: "page_existing", archiveAttachmentId: "att_v2" });
      expect(res1.env).toEqual({ success: { kind: "alook_page", id: "page_existing", type: "page", title: "Updated Title" } });

      // 2. Update with --title and --cover: updates archive then replaces cover in place.
      expect((await runCliWithCode(["page", "upload", "--id", "page_existing", "--dir", dir, "--title", "Custom v2", "--cover", coverPath])).code).toBe(0);
      expect(pageUpdate).toHaveBeenLastCalledWith({ id: "page_existing", archiveAttachmentId: "att_v2", title: "Custom v2" });
      expect(pageCover).toHaveBeenCalledWith({ id: "page_existing", data: new Uint8Array(TINY_PNG), contentType: "image/png" });

      // 3. Cover failure on --id update must NEVER delete the live page.
      pageCover.mockRejectedValueOnce(new Error("r2 timeout"));
      expect((await runCli(["page", "upload", "--id", "page_existing", "--dir", dir, "--cover", coverPath])).error)
        .toContain("page_existing was updated");
      expect(pageDelete).not.toHaveBeenCalled();

      // 4. Rejects --id with --file, --slides, or empty --id.
      expect((await runCli(["page", "upload", "--id", "page_existing", "--file", mdPath])).error).toContain("--id is only supported for --dir");
      expect((await runCli(["page", "upload", "--id", "page_existing", "--slides", mdPath])).error).toContain("--id is only supported for --dir");
      expect((await runCli(["page", "upload", "--id", "   ", "--dir", dir])).error).toContain("--id cannot be empty");

      // 5. Missing pageUpdate method on stub client fails cleanly before upload.
      expect((await runCli(["page", "upload", "--id", "page_existing", "--dir", dir], {
        attachmentUpload: upload,
        pageCreate,
        pageCover,
        pageDelete,
      })).error).toContain("not supported by current API client");
    });
  } finally {
    setLocalPageCoverCapturerForTesting(null);
  }
});

it("page preview requires --out and rejects removed legacy page guide / page local subcommands", async () => {
  await withTempDir("page-static-cli-", async (tmp) => {
    await fsp.writeFile(join(tmp, "index.html"), "<h1>Static</h1>");
    expect((await runCli(["page", "preview", "--dir", tmp])).error).toContain("--out <path> is required");
    expect((await runCli(["page", "guide", "--type", "docs"])).error).toBeDefined();
    expect((await runCli(["page", "local", "check", tmp])).error).toBeDefined();
  });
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
    const { code, env } = await runStdinWithCode(["message", "send", "--external-ref", "ext_tg_abc123", "--stdin"], "Reply body", { externalSend });
    expect(code).toBe(0);
    expect(externalSend).toHaveBeenCalledWith({ externalRef: "ext_tg_abc123", text: "Reply body" });
    expect(env).toEqual({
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
    for (const [args, body, expected] of [
      [["message", "send", "--target", "/s#0042/general", "--external-ref", "ext_tg_1", "--stdin"], "hi", "mutually exclusive"],
      [["message", "send", "--external-ref", "ext_tg_1", "--reply", "#3", "--stdin"], "hi", "--external-ref"],
      [["message", "send", "--external-ref", "ext_tg_1", "--ask", "--stdin"], '{"summary":"x","questions":[]}', "--external-ref"],
      [["message", "send", "--external-ref", "ext_tg_1", "-a", "a1", "-a", "a2", "-a", "a3", "-a", "a4", "-a", "a5", "--stdin"], "too many", "at most 4"],
    ] as const) {
      expect((await runStdin([...args], body)).error).toContain(expected);
    }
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
    const res1 = await runStdinWithCode(
      ["message", "send", "--external-ref", "ext_tg_att", "--attachment", "att_1", "--stdin"],
      "See attached",
      { externalSend },
    );
    expect(res1.code).toBe(0);
    expect(externalSend).toHaveBeenCalledWith({ externalRef: "ext_tg_att", text: "See attached", attachments: ["att_1"] });
    expect(res1.env).toMatchObject({ success: { sent: "ext_tg_att", platform: "telegram", attachmentCount: 1 } });

    const res2 = await runStdinWithCode(
      ["message", "send", "--external-ref", "ext_wx_att", "-a", "att_1", "-a", "att_2", "--stdin"],
      "",
    );
    expect(res2.code).toBe(0);
    expect(externalSend).toHaveBeenLastCalledWith({ externalRef: "ext_wx_att", text: "", attachments: ["att_1", "att_2"] });

    // Partial attachment failure: cmdMessageSend forwards failedAttachments and actual delivered attachmentCount (including 0)
    const partialExternalSend = vi.fn(async () => ({
      state: "sent" as const,
      externalRef: "ext_tg_partial",
      platform: "telegram" as const,
      messageId: "102",
      attachmentCount: 0,
      failedAttachments: [
        { index: 0, filename: "huge.pdf", code: "file_too_large" as const, reason: "Request Entity Too Large" },
      ],
    }));
    const res3 = await runStdinWithCode(
      ["message", "send", "--external-ref", "ext_tg_partial", "-a", "att_huge", "--stdin"],
      "Body delivered via fallback",
      { externalSend: partialExternalSend },
    );
    expect(res3.code).toBe(0);
    expect(res3.env).toEqual({
      success: {
        sent: "ext_tg_partial",
        platform: "telegram",
        messageId: "102",
        attachmentCount: 0,
        failedAttachments: [
          { index: 0, filename: "huge.pdf", code: "file_too_large", reason: "Request Entity Too Large" },
        ],
      },
    });
  });

  it("handles email --external-ref (ext_gm_*) sent and approval_pending states without misreporting", async () => {
    const externalSend = vi.fn<NonNullable<ServerApi["externalSend"]>>()
      .mockResolvedValueOnce({
        state: "approval_pending",
        approvalId: "appr_1",
        approvalRef: "/.dm/gus#1813#55",
        expiresAt: "2026-12-22T02:00:00.000Z",
        digest: "b".repeat(64),
        summary: {
          to: ["alice@example.com"],
          cc: [],
          bcc: [],
          subject: "Re: Status",
          attachmentCount: 0,
          attachments: [],
          snippet: "Reply awaiting approval",
          bodyTruncated: false,
          bodyCharLength: 23,
        },
        triggerId: "trg_gm_1",
        pii: { triggeredFilters: [{ id: "f1", name: "ssn" }] },
      })
      .mockResolvedValueOnce({
        state: "sent",
        messageId: "<m_9@mail.gmail.com>",
        threadId: "thr_9",
        accountEmail: "gus@gmail.com",
        triggerId: "trg_gm_1",
      });

    const pending = await runStdinWithCode(
      ["message", "send", "--external-ref", "ext_gm_abc", "--stdin"],
      "Reply awaiting approval",
      { externalSend },
    );
    expect(pending.code).toBe(0);
    expect(pending.env.success).toEqual({
      state: "approval_pending",
      externalRef: "ext_gm_abc",
      platform: "gmail",
      approvalId: "appr_1",
      approvalRef: "/.dm/gus#1813#55",
      expiresAt: "2026-12-22T02:00:00.000Z",
      digest: "b".repeat(64),
      summary: {
        to: ["alice@example.com"],
        cc: [],
        bcc: [],
        subject: "Re: Status",
        attachmentCount: 0,
        attachments: [],
        snippet: "Reply awaiting approval",
        bodyTruncated: false,
        bodyCharLength: 23,
      },
      triggerId: "trg_gm_1",
      pii: { triggeredFilters: [{ id: "f1", name: "ssn" }] },
    });
    expect(pending.env.success?.sent).toBeUndefined();

    const sent = await runStdinWithCode(
      ["message", "send", "--external-ref", "ext_gm_abc", "--stdin"],
      "Auto-sent email reply",
      { externalSend },
    );
    expect(sent.code).toBe(0);
    expect(sent.env.success).toEqual({
      state: "sent",
      sent: "ext_gm_abc",
      platform: "gmail",
      messageId: "<m_9@mail.gmail.com>",
      threadId: "thr_9",
      accountEmail: "gus@gmail.com",
      triggerId: "trg_gm_1",
    });

    const { out: helpText } = await runHelp(["message", "send", "-h"]);
    const flatHelp = helpText.replace(/\s+/g, " ");
    expect(flatHelp).toContain("64 KiB");
    expect(flatHelp).toContain("approval_pending");
    expect(flatHelp).toContain("18 MiB");
    expect(flatHelp).toContain("replies to sender only");
    expect(flatHelp).toContain("no automatic wakeup/reply");
    expect(flatHelp).not.toContain("draft_created");
    expect(flatHelp).not.toContain("ext_ol_");

    const { out: dlHelp } = await runHelp(["message", "attachment", "download", "-h"]);
    expect(dlHelp.replace(/\s+/g, " ")).toContain("not inbound email attachments from `mail read`");

    // Email --external-ref allows up to 10 attachments, rejecting 11
    const elevenAtts = Array.from({ length: 11 }, (_, i) => ["-a", `att_${i}`]).flat();
    const attErr = await runStdin(
      ["message", "send", "--external-ref", "ext_gm_abc", ...elevenAtts, "--stdin"],
      "Too many files",
      { externalSend },
    );
    expect(attErr.error).toContain("at most 10");

    // message send -h documents email refs and mail draft/send distinction
    const { out } = await runHelp(["message", "send", "-h"]);
    expect(out).toContain("ext_gm_*");
    expect(out).toContain("approval_pending");
    expect(out).toContain("alook mail draft");

    // mail subcommand is registered on root main() with self-consistent help
    const mailHelp = await runHelp(["mail", "-h"]);
    expect(mailHelp.out).toContain("accounts");
    expect(mailHelp.out).toContain("list");
    expect(mailHelp.out).toContain("read");
    expect(mailHelp.out).toContain("draft");
    expect(mailHelp.out).toContain("send");
    expect(mailHelp.out).toContain("message send --external-ref");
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
    const send = vi.fn(async (req) => makeSent({
      seq: "#11",
      channel: req.channel,
      sender: "@bot#0001",
      text: req.content.text,
      time: "2026-12-10T00:00:00Z",
    }));

    const pullRes = await runCliWithCode(["inbox", "pull", "--ack", "A7F2"], { inboxPull, ack, send });
    expect(pullRes.code).toBe(0);
    expect(inboxPull).toHaveBeenCalledWith({ agentId: expect.any(String), max: undefined, ack: "a7f2", ackPulled: true });
    expect(ack).not.toHaveBeenCalled();
    expect(pullRes.env).toMatchObject({ success: { messages: [], hasMore: false, acked: 1, failed: [] } });

    const sendRes = await runStdinWithCode(["message", "send", "--target", "/s#0042/general", "--ack", "A7F2", "--stdin"], "reply with beacon");
    expect(sendRes.code).toBe(0);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ channel: "/s#0042/general", ack: "a7f2" }));
    expect(sendRes.env).toEqual({ success: { sent: "/s#0042/general#11" } });

    expect((await runStdin(["message", "send", "--external-ref", "ext_tg_1", "--ack", "a7f2", "--stdin"], "bad combo")).error)
      .toContain("--external-ref");

    expect((await runStdin(["message", "send", "--target", "/s#0042/general", "--ack", "a7f2", "--stdin"], "stale", {
      send: vi.fn(async () => makeBlocked(1, 12)),
    })).error).toContain("alook inbox pull --ack a7f2");

    // Invalid --ack values rejected cleanly.
    for (const badAck of ["../bad", "too-long-1234567890", "a7_2"]) {
      expect((await runStdin(["message", "send", "--target", "/s#0042/general", "--ack", badAck, "--stdin"], "bad ack")).error)
        .toContain("--ack <id>");
    }

    // --ack combined with --ask forwards normalized beacon alongside question card.
    const askSend = vi.fn(async (req) => makeSent({ seq: "#12", channel: req.channel, sender: "@bot#0001", text: "", time: "2026-12-10T00:00:00Z" }));
    const askRes = await runStdinWithCode(
      ["message", "send", "--target", "/s#0042/general", "--ask", "--ack", "B1C2", "--stdin"],
      JSON.stringify({ summary: "Ship decision", questions: [{ header: "Ship", question: "Ship it?", options: ["Yes", "No"] }] }),
      { send: askSend },
    );
    expect(askRes.code).toBe(0);
    expect(askSend).toHaveBeenCalledWith(expect.objectContaining({
      channel: "/s#0042/general",
      ack: "b1c2",
      question: expect.objectContaining({ questions: [expect.objectContaining({ header: "Ship", question: "Ship it?" })] }),
    }));

    // Older-server backward-compat fallback: inbox pull --ack with messages.length > 0 and ackApplied omitted
    // MUST still call inboxAck for the pulled messages!
    const compatInboxPull = vi.fn(async () => ({
      messages: [makeMsg("#7", "/s#0042/general", "older", { sender: "@u#0001", time: "2026-12-10T00:00:00Z" })],
      hasMore: false,
      markedCount: 0,
      ackCursors: [{ channel: "/s#0042/general", channelId: "ch_g", seq: 7 }],
    }));
    const compatAck = vi.fn(async () => ({ ok: true, applied: [{ channel: "/s#0042/general", seq: 7 }], failed: [] }));
    const compatRes = await runStdinWithCode(["inbox", "pull", "--ack", "A1B2"], "", { inboxPull: compatInboxPull, ack: compatAck });
    expect(compatRes.code).toBe(0);
    expect(compatInboxPull).toHaveBeenCalledWith(expect.objectContaining({ ack: "a1b2", ackPulled: true }));
    expect(compatAck).toHaveBeenCalledWith({ agentId: "agent_test", cursors: [{ channel: "/s#0042/general", channelId: "ch_g", seq: 7 }] });

    // Invalid --ack on inbox pull rejects cleanly before any API call.
    const badPullApi = vi.fn();
    const badPullRes = await runStdinWithCode(["inbox", "pull", "--ack", "not valid!"], "", { inboxPull: badPullApi });
    expect(badPullRes.code).toBe(0);
    expect(badPullApi).not.toHaveBeenCalled();
    expect(badPullRes.env).toMatchObject({ error: expect.stringContaining("--ack") });

    // Non-empty ackFailed from single-request inbox pull surfaces cleanly in success.failed!
    const failedPullRes = await runStdinWithCode(["inbox", "pull", "--ack", "a1b2"], "", {
      inboxPull: vi.fn(async () => ({
        messages: [],
        hasMore: false,
        markedCount: 0,
        ackApplied: [{ channel: "/s#0042/general", seq: 7 }],
        ackFailed: [{ channel: "/s#0042/denied", seq: 3, code: "forbidden" as const, error: "forbidden" }],
      })),
    });
    expect(failedPullRes.code).toBe(0);
    expect(failedPullRes.env).toMatchObject({
      success: { acked: 1, failed: [{ channel: "/s#0042/denied", seq: 3, code: "forbidden", error: "forbidden" }] },
    });
  });

  it("surfaces ackBeacon on read-only inbox pull and supports --ack <channel-or-msg-ref>", async () => {
    const inboxPull = vi.fn(async () => ({
      messages: [makeMsg("#12", "/Alook#5620/general", "ping", { sender: "@alice#0001", time: "2026-01-01T00:00:00Z" })],
      hasMore: false,
      markedCount: 0,
      ackBeacon: "b4d2",
      ackApplied: [],
      ackFailed: [],
    }));
    const read = vi.fn(async () => ({ items: [], hasMore: false, latestSeq: 12 }));
    const ack = makeAckSpy();

    // 1. Read-only pull returns ackBeacon and does NOT trigger fallback api.ack()
    const pullRes = await runCliWithCode(["inbox", "pull"], { inboxPull, read, ack });
    expect(pullRes.code).toBe(0);
    expect(ack).not.toHaveBeenCalled();
    expect(pullRes.env).toMatchObject({
      success: { acked: 0, ackBeacon: "b4d2", messages: [expect.objectContaining({ msg_ref: "/Alook#5620/general#12" })] },
    });

    // 2. --ack <channel-ref> resolves latestSeq via api.read and calls api.ack
    const chAckRes = await runCliWithCode(["inbox", "pull", "--ack", "/Alook#5620/general"]);
    expect(chAckRes.code).toBe(0);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ channel: "/Alook#5620/general", limit: 1 }));
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ cursors: [{ channel: "/Alook#5620/general", seq: 12 }] }));
    expect(chAckRes.env).toMatchObject({ success: { acked: 1, ackApplied: [{ channel: "/Alook#5620/general", seq: 12 }] } });

    // 3. --ack <msg-ref> calls api.ack directly without extra read
    read.mockClear();
    ack.mockClear();
    const msgAckRes = await runCliWithCode(["inbox", "pull", "--ack", "/.dm/alice#0001#9"]);
    expect(msgAckRes.code).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ cursors: [{ channel: "/.dm/alice#0001", seq: 9 }] }));
  });
});

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ForwardRequest } from "@alook/shared";
import type { ServerApi } from "../server/contract.js";
import { createProxyServerApi } from "./proxy-server-api.js";
import { main, setApiForTesting, type CliInputStream } from "./index.js";

type CliEnvelope = { success?: Record<string, unknown>; error?: string; hint?: string };

function makeStdin(text: string): CliInputStream {
  const input = Readable.from([Buffer.from(text, "utf8")]) as CliInputStream;
  Object.defineProperty(input, "isTTY", { value: false });
  return input;
}

function makeApi(overrides: Partial<ServerApi> = {}): ServerApi {
  return {
    forward: async () => ({
      state: "sent",
      message: {
        seq: "#15",
        channel: "/team#0001/digest",
        sender: "@bot#0001",
        content: { text: "" },
        time: "2026-12-28T10:00:00.000Z",
      },
    }),
    ...overrides,
  } as ServerApi;
}

let lines: string[] = [];
let stdoutSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  lines = [];
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  stdoutSpy.mockRestore();
  setApiForTesting(null);
});

async function runForward(
  argv: string[],
  options: { stdinText?: string; api?: Partial<ServerApi> } = {},
): Promise<{ code: number; env: CliEnvelope }> {
  lines = [];
  setApiForTesting(makeApi(options.api));
  const code = await main(
    ["--agent", "bot_1", "message", "forward", ...argv],
    options.stdinText !== undefined ? { stdin: makeStdin(options.stdinText) } : undefined,
  );
  return { code, env: JSON.parse(lines.join("")) as CliEnvelope };
}

describe("cli message forward", () => {
  it("forwards repeatable and comma-separated -m refs without requiring --stdin", async () => {
    const received: ForwardRequest[] = [];
    const { code, env } = await runForward(
      [
        "--target", "/team#0001/digest",
        "-m", "/team#0001/general#1,/team#0001/general#2",
        "-m", "/team#0001/general#3",
        "--ack", "a7f2",
      ],
      {
        api: {
          forward: async (req) => {
            received.push(req);
            return {
              state: "sent",
              message: {
                seq: "#15",
                channel: "/team#0001/digest",
                sender: "@bot#0001",
                content: { text: "" },
                time: "2026-12-28T10:00:00.000Z",
              },
            };
          },
        },
      },
    );

    expect(code).toBe(0);
    expect(env).toEqual({ success: { sent: "/team#0001/digest#15" } });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      agentId: "bot_1",
      target: "/team#0001/digest",
      messageRefs: ["/team#0001/general#1", "/team#0001/general#2", "/team#0001/general#3"],
      ack: "a7f2",
      nonce: expect.any(String),
    });
    expect(received[0]!.comment).toBeUndefined();
  });

  it("reads optional --stdin comment and enforces 1 KiB UTF-8 cap", async () => {
    const received: ForwardRequest[] = [];
    const ok = await runForward(
      ["--target", "/team#0001/digest", "-m", "/team#0001/general#1", "--stdin"],
      {
        stdinText: "Key release notes from #general.",
        api: {
          forward: async (req) => {
            received.push(req);
            return {
              state: "sent",
              message: {
                seq: "#16",
                channel: "/team#0001/digest",
                sender: "@bot#0001",
                content: { text: req.comment ?? "" },
                time: "2026-12-28T10:00:00.000Z",
              },
            };
          },
        },
      },
    );
    expect(ok.code).toBe(0);
    expect(received[0]?.comment).toBe("Key release notes from #general.");

    const tooBig = await runForward(
      ["--target", "/team#0001/digest", "-m", "/team#0001/general#1", "--stdin"],
      { stdinText: "x".repeat(1025) },
    );
    expect(tooBig.env.success).toBeUndefined();
    expect(tooBig.env.error).toContain("max 1024 UTF-8 bytes");
  });

  it("reads optional UTF-8 --file comment (stripping BOM) and rejects --stdin + --file conflict", async () => {
    const received: ForwardRequest[] = [];
    const dir = fs.mkdtempSync(path.join(tmpdir(), "alook-fwd-file-"));
    try {
      const commentFile = path.join(dir, "comment.txt");
      const comment = "中文转发说明 🚀"; // cjk-fixture
      fs.writeFileSync(
        commentFile,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(comment, "utf8")]),
      );
      const ok = await runForward(
        ["--target", "/team#0001/digest", "-m", "/team#0001/general#1", "--file", commentFile],
        {
          api: {
            forward: async (req) => {
              received.push(req);
              return {
                state: "sent",
                message: {
                  seq: "#17",
                  channel: "/team#0001/digest",
                  sender: "@bot#0001",
                  content: { text: req.comment ?? "" },
                  time: "2026-12-28T10:00:00.000Z",
                },
              };
            },
          },
        },
      );
      expect(ok.code).toBe(0);
      expect(received[0]?.comment).toBe(comment);

      const conflict = await runForward(
        ["--target", "/team#0001/digest", "-m", "/team#0001/general#1", "--stdin", "--file", commentFile],
        { stdinText: "inline" },
      );
      expect(conflict.env.error).toContain("mutually exclusive");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects empty refs, mixed channels, /.local/* refs, and target with #seq", async () => {
    const noRefs = await runForward(["--target", "/team#0001/digest"]);
    expect(noRefs.env.success).toBeUndefined();
    expect(noRefs.env.error).toContain("at least one -m");

    const emptyPart = await runForward(["--target", "/team#0001/digest", "-m", "/team#0001/general#1,"]);
    expect(emptyPart.env.success).toBeUndefined();
    expect(emptyPart.env.error).toContain("empty refs");

    const mixed = await runForward([
      "--target", "/team#0001/digest",
      "-m", "/team#0001/general#1",
      "-m", "/team#0001/other#2",
    ]);
    expect(mixed.env.success).toBeUndefined();
    expect(mixed.env.error).toContain("same source channel");

    const localTarget = await runForward([
      "--target", "/.local/clones",
      "-m", "/team#0001/general#1",
    ]);
    expect(localTarget.env.success).toBeUndefined();
    expect(localTarget.env.error).toContain("/.local/*");

    const seqTarget = await runForward([
      "--target", "/team#0001/digest#42",
      "-m", "/team#0001/general#1",
    ]);
    expect(seqTarget.env.success).toBeUndefined();
    expect(seqTarget.env.hint).toContain("/team#0001/digest");

    const unavailable = await runForward(
      ["--target", "/team#0001/digest", "-m", "/team#0001/general#1"],
      { api: { forward: undefined } },
    );
    expect(unavailable.env.success).toBeUndefined();
    expect(unavailable.env.error).toContain("unavailable");
  });

  it("surfaces blocked alignment error, duplicate hint, and retries transient errors with the same nonce", async () => {
    const blocked = await runForward(
      ["--target", "/team#0001/digest", "-m", "/team#0001/general#1", "--ack", "b1c2"],
      {
        api: {
          forward: async () => ({
            state: "blocked",
            reason: "unaligned",
            unreadCount: 2,
            latestSeq: 18,
          }),
        },
      },
    );
    expect(blocked.env.success).toBeUndefined();
    expect(blocked.env.error).toContain("channel not aligned");
    expect(blocked.env.error).toContain("alook inbox pull --ack b1c2");

    const dup = await runForward(
      ["--target", "/team#0001/digest", "-m", "/team#0001/general#1"],
      {
        api: {
          forward: async () => {
            throw Object.assign(new Error("duplicate"), { code: "duplicate_message" });
          },
        },
      },
    );
    expect(dup.env.success).toBeUndefined();
    expect(dup.env.hint).toContain("retry with --force");

    const nonces: string[] = [];
    const retried = await runForward(
      ["--target", "/team#0001/digest", "-m", "/team#0001/general#1"],
      {
        api: {
          forward: async (req) => {
            nonces.push(req.nonce ?? "");
            if (nonces.length === 1) {
              throw Object.assign(new Error("temporary 503"), { status: 503 });
            }
            return {
              state: "sent",
              message: {
                seq: "#20",
                channel: "/team#0001/digest",
                sender: "@bot#0001",
                content: { text: "" },
                time: "2026-12-28T10:00:00.000Z",
              },
            };
          },
        },
      },
    );
    expect(retried.code).toBe(0);
    expect(nonces).toHaveLength(2);
    expect(nonces[0]).toBe(nonces[1]);
  });

  it("posts wire payload without agentId through createProxyServerApi.forward", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const api = createProxyServerApi({
      proxyUrl: "http://127.0.0.1:9",
      voucher: "vch_fwd",
      fetchImpl: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(
          JSON.stringify({
            state: "sent",
            message: {
              seq: "#21",
              channel: "/team#0001/digest",
              sender: "@bot#0001",
              content: { text: "FYI" },
              time: "2026-12-28T10:00:00.000Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const res = await api.forward!({
      agentId: "bot_1",
      target: "/team#0001/digest",
      messageRefs: ["/team#0001/general#4"],
      comment: "FYI",
      nonce: "n_proxy_1",
    });
    expect(res.state).toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:9/api/community/messages/forward");
    expect(calls[0]!.method).toBe("POST");
    expect(JSON.parse(calls[0]!.body ?? "{}")).toEqual({
      target: "/team#0001/digest",
      messageRefs: ["/team#0001/general#4"],
      comment: "FYI",
      nonce: "n_proxy_1",
    });
  });

  it("preserves commas inside server names and still rejects empty/trailing-comma refs", async () => {
    const received: ForwardRequest[] = [];
    const okSingle = await runForward(
      ["--target", "/team#0001/digest", "-m", "/Acme, Inc#1234/general#42"],
      {
        api: {
          forward: async (req) => {
            received.push(req);
            return {
              state: "sent",
              message: {
                seq: "#22",
                channel: "/team#0001/digest",
                sender: "@bot#0001",
                content: { text: "" },
                time: "2026-12-28T10:00:00.000Z",
              },
            };
          },
        },
      },
    );
    expect(okSingle.code).toBe(0);
    expect(received[0]?.messageRefs).toEqual(["/Acme, Inc#1234/general#42"]);

    const okJoined = await runForward(
      [
        "--target", "/team#0001/digest",
        "-m", "/Acme, Inc#1234/general#42, /Acme, Inc#1234/general#43",
      ],
      {
        api: {
          forward: async (req) => {
            received.push(req);
            return {
              state: "sent",
              message: {
                seq: "#23",
                channel: "/team#0001/digest",
                sender: "@bot#0001",
                content: { text: "" },
                time: "2026-12-28T10:00:00.000Z",
              },
            };
          },
        },
      },
    );
    expect(okJoined.code).toBe(0);
    expect(received[1]?.messageRefs).toEqual([
      "/Acme, Inc#1234/general#42",
      "/Acme, Inc#1234/general#43",
    ]);

    for (const bad of [",", "/S#1/c#1,", ",/S#1/c#1", "/S#1/c#1,,/S#1/c#2"]) {
      const rejected = await runForward(["--target", "/team#0001/digest", "-m", bad]);
      expect(rejected.env.success, bad).toBeUndefined();
      expect(rejected.env.error, bad).toContain("must not contain empty refs");
    }

    const blankFile = await runForward([
      "--target", "/team#0001/digest",
      "-m", "/team#0001/general#1",
      "--file", "   ",
    ]);
    expect(blankFile.env.error).toContain("must be a non-empty file path");
  });
});

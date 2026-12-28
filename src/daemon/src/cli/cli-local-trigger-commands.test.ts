import * as http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { startCredentialProxy } from "../credentials/credential-proxy.js";
import { LocalTriggerManager } from "../triggers/manager.js";
import { main, setApiForTesting, type CliInputStream } from "./index.js";

const NOOP_SRC = "export default () => null;";
const cleanups: Array<() => Promise<void> | void> = [];

function makeStdin(text: string): CliInputStream {
  return {
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(text, "utf8");
    },
  };
}

async function runCliRaw(argv: string[], stdinText?: string): Promise<string> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return true;
  });
  try {
    await main(argv, stdinText !== undefined ? { stdin: makeStdin(stdinText) } : {});
  } finally {
    spy.mockRestore();
  }
  return chunks.join("");
}

const runCli = async (argv: string[], stdinText?: string): Promise<any> =>
  JSON.parse((await runCliRaw(argv, stdinText)).trim());

afterEach(async () => {
  setApiForTesting(null);
  delete process.env.ALOOK_PROXY_URL;
  delete process.env.ALOOK_PROXY_TOKEN_FILE;
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setupCliEnv() {
  const dir = mkdtempSync(join(tmpdir(), "alook-lt-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: join(dir, "vouchers") });
  const wakes: Array<{ agentId: string; id: string; text: string }> = [];
  const localTriggers = new LocalTriggerManager({
    stateRootDir: join(dir, "state"),
    workdirFor: (agentId) => join(dir, "work", agentId),
    deliverWake: (agentId, msg) => {
      wakes.push({ agentId, id: msg.id, text: msg.text });
      return true;
    },
  });
  cleanups.push(() => localTriggers.stopAll());
  const proxy = await startCredentialProxy(broker, { localServices: { localTriggers } });
  cleanups.push(() => proxy.close());
  const reg = broker.mint("bot_cli", "launch_cli", ["read", "send"], "rk_cli");
  process.env.ALOOK_PROXY_URL = proxy.url;
  process.env.ALOOK_PROXY_TOKEN_FILE = reg.voucherFile;
  return { dir, wakes };
}

describe("alook platform trigger local CLI commands", () => {
  it("dispatches cloud platform trigger flags and nested local subcommands cleanly without collision", async () => {
    // 1. Top-level help omits removed `local-trigger`; `platform trigger -h` shows BOTH cloud options & `local` cmd
    expect(await runCliRaw(["-h"])).not.toContain("local-trigger");
    const triggerHelp = await runCliRaw(["platform", "trigger", "-h"]);
    for (const tok of ["--providers", "--list", "local"]) expect(triggerHelp).toContain(tok);

    // 2. Cloud `platform trigger --providers` & `--list` + trailing `--agent` across CLI continue cleanly
    const providers = await runCli(["platform", "trigger", "--providers", "github"]);
    expect(providers.success.providers).toHaveLength(1);
    const listSpy = vi.fn(async () => ({ triggers: [] }));
    const inboxSpy = vi.fn(async () => ({ messages: [], hasMore: false }));
    setApiForTesting({
      platformTrigger: listSpy,
      inboxPull: inboxSpy,
    } as unknown as Parameters<typeof setApiForTesting>[0]);
    expect((await runCli(["platform", "trigger", "--list", "--agent", "bot_trailing"])).success)
      .toEqual({ triggers: [] });
    expect(listSpy).toHaveBeenCalledWith({ action: "list" });
    expect((await runCli(["inbox", "pull", "--agent", "bot_trailing"])).success)
      .toMatchObject({ messages: [], hasMore: false });
    expect(inboxSpy).toHaveBeenCalledTimes(1);
    expect((await runCli(["platform", "trigger", "--delete", "--id", "bwh_123", "--reason", "local"])).success)
      .toEqual({ triggers: [] });

    // 3. `platform trigger local -h`, `create -h`, and alias `list -h` expose docs cleanly
    const localHelp = await runCliRaw(["platform", "trigger", "local", "-h"]);
    for (const tok of [
      "Prefer built-in `platform trigger --providers` first",
      "Recommend read-only checks only",
      "create",
    ]) {
      expect(localHelp).toContain(tok);
    }
    const listHelp = await runCliRaw(["platform", "trigger", "local", "list", "-h"]);
    for (const tok of ["--source", "status"]) expect(listHelp).toContain(tok);
    const createHelp = await runCliRaw(["platform", "trigger", "local", "create", "-h"]);
    for (const tok of [
      "TypeScript Contract", "Recommend read-only checks only", "export default async function run",
      "60s..30d (units s/m/h/d)", "single-file self-contained ESM", "resume on schedule",
      "Dedupe:", "paused_failures", "credentials are not available", "create --start", "test --file",
    ]) {
      expect(createHelp).toContain(tok);
    }
  });

  it("supports all 7 subcommands end-to-end (create, status/list, test, update, start, stop, delete)", async () => {
    const { dir, wakes } = await setupCliEnv();
    const scriptFile = join(dir, "watch.ts");
    writeFileSync(
      scriptFile,
      [
        "export default async function run(ctx: { state: Record<string, unknown> }) {",
        "  const n = Number(ctx.state.n ?? 0) + 1;",
        '  return { fire: true, prompt: `tick ${n}`, state: { n }, summary: `s${n}` };',
        "}",
      ].join("\n"),
    );

    const draft = await runCli(["platform", "trigger", "local", "test", "--file", scriptFile, "--name", "draft"]);
    expect(draft.success).toMatchObject({ ok: true, fire: true, delivered: false });

    const created = await runCli([
      "platform", "trigger", "local", "create", "--name", "file-watcher", "--interval", "1m",
      "--timeout", "15s", "--description", "Watches file", "--file", scriptFile,
    ]);
    expect(created.success.trigger).toMatchObject({
      name: "file-watcher", intervalSec: 60, timeoutSec: 15, running: false,
    });
    const id = created.success.trigger.id as string;

    const createdStdin = await runCli(
      ["platform", "trigger", "local", "create", "--name", "stdin-watcher", "--interval", "7d", "--stdin", "--start"],
      NOOP_SRC,
    );
    expect(createdStdin.success.trigger).toMatchObject({ running: true, intervalSec: 7 * 86_400 });

    for (const argv of [
      ["platform", "trigger", "local", "status"],
      ["--agent", "bot_x", "platform", "trigger", "local", "list"],
      ["--agent=bot_x", "platform", "trigger", "local", "status"],
    ]) {
      expect((await runCli(argv)).success.triggers).toHaveLength(2);
    }

    const detail = await runCli(["platform", "trigger", "local", "status", "--id", id, "--source", "--agent", "bot_x"]);
    expect(detail.success.trigger.id).toBe(id);
    expect(detail.success.trigger.source).toContain("tick ${n}");

    const tested = await runCli(["platform", "trigger", "local", "test", id, "--commit-state", "--deliver"]);
    expect(tested.success).toMatchObject({ ok: true, stateCommitted: true, delivered: true });
    expect(wakes).toHaveLength(1);

    const updated = await runCli(
      [
        "platform", "trigger", "local", "update", id,
        "--name", "file-watcher-v2", "--interval", "2m", "--reset-state", "--stdin",
      ],
      'export default () => ({ fire: false, summary: "quiet-v2" });',
    );
    expect(updated.success.trigger).toMatchObject({ name: "file-watcher-v2", intervalSec: 120 });

    expect((await runCli(["platform", "trigger", "local", "start", "--id", id, "--immediate"])).success.trigger.running)
      .toBe(true);
    expect((await runCli(["platform", "trigger", "local", "stop", id])).success.trigger.running).toBe(false);
    expect((await runCli(["platform", "trigger", "local", "delete", id])).success).toEqual({ deleted: true, id });
    const del2 = await runCli(["platform", "trigger", "local", "delete", "--id", createdStdin.success.trigger.id]);
    expect(del2.success.deleted).toBe(true);
  });

  it("returns crisp JSON errors & hints for invalid flags, <60s interval, and missing proxy env", async () => {
    await setupCliEnv();
    const cases: Array<[string[], string | undefined, { err?: string; code?: string; hint?: string }]> = [
      [["create", "--name", "fast", "--interval", "30s", "--stdin"], NOOP_SRC, { err: "between 60", hint: "1m" }],
      [
        ["create", "--name", "t", "--interval", "1m", "--timeout", "2s", "--stdin"],
        NOOP_SRC, { err: "between 5 and 300" },
      ],
      [["create", "--name", "t", "--interval", "bogus", "--stdin"], NOOP_SRC, { err: "Invalid --interval" }],
      [
        ["create", "--name", "t", "--interval", "1m", "--timeout", "bogus", "--stdin"],
        NOOP_SRC, { err: "Invalid --timeout" },
      ],
      [
        ["status", "lt_missing123"],
        undefined, { err: "not found", code: "not_found", hint: "platform trigger local status" },
      ],
      [
        ["create", "--name", "broken", "--interval", "1m", "--stdin"],
        "export default ( {", { code: "invalid_source", hint: "export default" },
      ],
      [["create", "--name", "t", "--interval", "1m"], undefined, { err: "--file <path> or --stdin" }],
      [["update", "lt_abcdef"], undefined, { err: "at least one field" }],
      [["status", "--source"], undefined, { err: "--source requires a trigger id" }],
      [["test"], undefined, { err: "registered trigger id or a draft script" }],
      [["test", "lt_abcdef", "--stdin"], NOOP_SRC, { err: "not both" }],
      [["test", "--stdin", "--commit-state"], NOOP_SRC, { err: "--commit-state requires a registered trigger id" }],
    ];
    for (const [subArgv, stdinText, want] of cases) {
      const res = await runCli(["platform", "trigger", "local", ...subArgv], stdinText);
      if (want.err) expect(res.error).toContain(want.err);
      if (want.code) expect(res.code).toBe(want.code);
      if (want.hint) expect(res.hint).toContain(want.hint);
    }

    // Proxy returning non-JSON triggers clear error
    const badServer = http.createServer((_req, res) => {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("bad gateway");
    });
    await new Promise<void>((resolve) => badServer.listen(0, "127.0.0.1", resolve));
    const addr = badServer.address() as { port: number };
    const prevUrl = process.env.ALOOK_PROXY_URL;
    process.env.ALOOK_PROXY_URL = `http://127.0.0.1:${addr.port}`;
    try {
      expect((await runCli(["platform", "trigger", "local", "status"])).error).toContain("returned non-JSON");
    } finally {
      process.env.ALOOK_PROXY_URL = prevUrl;
      await new Promise<void>((resolve) => badServer.close(() => resolve()));
    }

    // Missing proxy env
    delete process.env.ALOOK_PROXY_URL;
    delete process.env.ALOOK_PROXY_TOKEN_FILE;
    expect((await runCli(["platform", "trigger", "local", "status"])).error).toContain("local daemon proxy");
  });
});

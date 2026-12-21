import * as http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerError, formatElementToken } from "@alook/computer-driver";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { CredentialBroker, startCredentialProxy } from "../credentials/credential-proxy.js";
import { main, setComputerRuntimeForTesting, type CliInputStream } from "./index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setComputerRuntimeForTesting(null);
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function fakeStdin(content: string, isTTY = false): CliInputStream {
  return {
    isTTY,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(content, "utf8");
    },
  };
}

async function runCli(argv: string[], stdin?: CliInputStream): Promise<{ stdout: string; json?: Record<string, unknown> }> {
  let stdout = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    return true;
  }) as typeof process.stdout.write);
  try {
    await main(argv, stdin ? { stdin } : {});
  } finally {
    spy.mockRestore();
  }
  const trimmed = stdout.trim();
  let json: Record<string, unknown> | undefined;
  if (trimmed.startsWith("{")) {
    json = JSON.parse(trimmed) as Record<string, unknown>;
  }
  return { stdout, json };
}

describe("alook computer CLI commands", () => {
  it("renders help for `alook computer -h` without invoking any driver", async () => {
    const createDriver = vi.fn();
    setComputerRuntimeForTesting({ env: {}, createDriver });
    const res = await runCli(["computer", "-h"]);
    expect(res.stdout).toContain("status");
    expect(res.stdout).toContain("set-value");
    expect(res.stdout).toContain("press-key");
    expect(createDriver).not.toHaveBeenCalled();
  });

  it("dispatches all subcommands and flags via standalone fallback and always disposes the driver", async () => {
    const recorded: Array<{ op: string; params?: unknown }> = [];
    const disposeSpy = vi.fn(async () => undefined);

    setComputerRuntimeForTesting({
      env: {},
      createDriver: async () => {
        const inner = createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" }));
        return {
          ...inner,
          execute: async (cmd: { op: string; params?: unknown }) => {
            recorded.push(cmd);
            return inner.execute(cmd);
          },
          dispose: async () => {
            await disposeSpy();
            await inner.dispose();
          },
        };
      },
    });

    const status = await runCli(["computer", "status"]);
    expect(status.json?.success).toMatchObject({ platform: "macos", available: true });

    const apps = await runCli(["computer", "apps"]);
    expect(Array.isArray(apps.json?.success)).toBe(true);

    const launch = await runCli(["computer", "launch", "--app", "Notes", "--no-activate"]);
    expect(launch.json?.success).toMatchObject({ name: "Notes" });
    expect(recorded.at(-1)).toEqual({ op: "launchApp", params: { app: "Notes", activate: false } });

    const windows = await runCli(["computer", "windows", "--app", "Notes"]);
    expect(Array.isArray(windows.json?.success)).toBe(true);

    const state = await runCli([
      "computer", "state", "--app", "Notes",
      "--query", "Save", "--max-elements", "50",
      "--text-only", "--display-only", "--full-tree", "--no-screenshot",
    ]);
    expect(state.json?.success).toMatchObject({ app: { name: "Notes" } });
    expect(recorded.at(-1)).toEqual({
      op: "observe",
      params: {
        app: "Notes",
        query: "Save",
        maxElements: 50,
        textOnly: true,
        displayOnly: true,
        fullTree: true,
        noScreenshot: true,
      },
    });

    const click = await runCli([
      "computer", "click", "--app", "Notes",
      "--element-index", "2", "--restore-window", "--no-screenshot",
    ]);
    expect(click.json?.success).toMatchObject({ action: "click", effect: "confirmed" });

    const setVal = await runCli(
      ["computer", "set-value", "--app", "Notes", "--element-index", "1", "--value-stdin"],
      fakeStdin("top-secret-value"),
    );
    expect(setVal.json?.success).toMatchObject({ action: "setValue", committed: "committed" });
    expect(recorded.at(-1)).toEqual({
      op: "setValue",
      params: { app: "Notes", elementIndex: 1, value: "top-secret-value" },
    });

    const typeText = await runCli(
      ["computer", "type", "--app", "Notes", "--element-index", "1", "--text-stdin"],
      fakeStdin("typed from stdin"),
    );
    expect(typeText.json?.success).toMatchObject({ action: "typeText" });
    expect(recorded.at(-1)).toEqual({
      op: "typeText",
      params: { app: "Notes", elementIndex: 1, text: "typed from stdin" },
    });

    const press = await runCli(["computer", "press-key", "--app", "Notes", "--key", "Enter"]);
    expect(press.json?.success).toMatchObject({ action: "pressKey" });

    const hotkey = await runCli([
      "computer", "hotkey", "--app", "Notes", "--key", "cmd+q", "--allow-system-shortcut",
    ]);
    expect(hotkey.json?.success).toMatchObject({ action: "hotkey" });
    expect(recorded.at(-1)).toEqual({
      op: "hotkey",
      params: { app: "Notes", key: "cmd+q", allowSystemShortcut: true },
    });

    const scroll = await runCli([
      "computer", "scroll", "--app", "Notes", "--direction", "down", "--amount", "3",
    ]);
    expect(scroll.json?.success).toMatchObject({ action: "scroll" });

    const wait = await runCli([
      "computer", "wait", "--app", "Notes",
      "--text", "New Note", "--timeout", "1000", "--poll-interval", "50", "--stable-samples", "2",
    ]);
    expect(wait.json?.success).toMatchObject({ matched: true });

    // Every standalone call disposes its driver cleanly.
    expect(disposeSpy).toHaveBeenCalledTimes(12);
  });

  it("disposes standalone driver even when command fails and formats ComputerError details", async () => {
    const disposeSpy = vi.fn(async () => undefined);
    setComputerRuntimeForTesting({
      env: {},
      createDriver: async () => ({
        platform: "macos",
        capabilities: () => { throw new Error("unused"); },
        permissions: async () => [],
        status: async () => { throw new Error("unused"); },
        listApps: async () => [],
        launchApp: async () => { throw new Error("unused"); },
        listWindows: async () => [],
        observe: async () => { throw new Error("unused"); },
        wait: async () => { throw new Error("unused"); },
        click: async () => { throw new Error("unused"); },
        setValue: async () => { throw new Error("unused"); },
        typeText: async () => { throw new Error("unused"); },
        pressKey: async () => { throw new Error("unused"); },
        hotkey: async () => { throw new Error("unused"); },
        scroll: async () => { throw new Error("unused"); },
        execute: async () => {
          throw new ComputerError("element_not_found", "Stale snapshot.", "Re-observe.", { latestSnapshotId: "snap-7" });
        },
        dispose: disposeSpy,
      }),
    });

    const res = await runCli(["computer", "click", "--app", "Notes", "--element-token", "s1:2"]);
    expect(res.json).toEqual({
      error: "Stale snapshot.",
      code: "element_not_found",
      hint: "Re-observe.",
      details: { latestSnapshotId: "snap-7" },
    });
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects conflicting stdin and inline value/text flags cleanly", async () => {
    setComputerRuntimeForTesting({ env: {} });
    const badVal = await runCli(
      ["computer", "set-value", "--app", "Notes", "--element-index", "1", "--value", "a", "--value-stdin"],
      fakeStdin("b"),
    );
    expect(badVal.json?.error).toContain("mutually exclusive");

    const badText = await runCli(
      ["computer", "type", "--app", "Notes", "--text", "a", "--text-stdin"],
      fakeStdin("b"),
    );
    expect(badText.json?.error).toContain("mutually exclusive");

    const emptyMax = await runCli(["computer", "state", "--app", "Notes", "--max-elements", ""]);
    expect(emptyMax.json?.error).toContain("--max-elements");

    const emptyX = await runCli(["computer", "click", "--app", "Notes", "--x", "", "--y", "10"]);
    expect(emptyX.json?.error).toContain("--x");
  });

  it("fails closed without standalone fallback when proxy env is configured but unreadable or empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-cli-computer-bad-proxy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const emptyToken = join(dir, "empty.token");
    writeFileSync(emptyToken, "", "utf8");
    const fallbackSpy = vi.fn();

    setComputerRuntimeForTesting({
      env: { ALOOK_PROXY_CONFIG: join(dir, "missing-config.json") },
      createDriver: fallbackSpy,
    });
    const badCfg = await runCli(["computer", "status"]);
    expect(badCfg.json?.error).toContain("refusing standalone fallback");
    expect(fallbackSpy).not.toHaveBeenCalled();

    setComputerRuntimeForTesting({
      env: { ALOOK_PROXY_URL: "http://127.0.0.1:1", ALOOK_PROXY_TOKEN_FILE: emptyToken },
      createDriver: fallbackSpy,
    });
    const emptyVoucher = await runCli(["computer", "status"]);
    expect(emptyVoucher.json?.error).toContain("empty_voucher");
    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it("routes commands through the running daemon proxy when proxy env is configured, preserving warm baselines", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const addr = upstream.address() as { port: number };

    const dir = mkdtempSync(join(tmpdir(), "alook-cli-computer-proxy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}`, voucherDir: join(dir, "vouchers") });
    const reg = broker.mint("bot-1", "launch-1", ["read", "send"], "crk_test");
    const proxy = await startCredentialProxy(broker, {
      computerDriverFactory: () => createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" })),
    });
    cleanups.push(() => proxy.close());

    const tokenFile = join(dir, "voucher.txt");
    const configFile = join(dir, "proxy-config.json");
    writeFileSync(tokenFile, reg.voucher, "utf8");
    writeFileSync(configFile, JSON.stringify({ proxyUrl: proxy.url, tokenFile }), "utf8");

    const fallbackSpy = vi.fn();
    setComputerRuntimeForTesting({
      env: { ALOOK_PROXY_CONFIG: configFile },
      createDriver: fallbackSpy,
    });

    const obs1 = await runCli(["computer", "state", "--app", "Notes"]);
    const snap1 = obs1.json?.success as { id: string };
    expect(snap1?.id).toBeTruthy();

    const click = await runCli([
      "computer", "click", "--app", "Notes",
      "--element-token", formatElementToken(snap1.id, 2),
      "--snapshot-id", snap1.id,
    ]);
    expect(click.json?.success).toMatchObject({ action: "click", effect: "confirmed" });

    // Stale token error propagates exact error message, code, hint, and details through proxy envelope!
    const stale = await runCli([
      "computer", "click", "--app", "Notes",
      "--element-token", "s999:2",
    ]);
    expect(stale.json).toMatchObject({
      error: expect.stringContaining('Snapshot "999" is stale'),
      code: "element_not_found",
      hint: expect.any(String),
      details: { latestSnapshotId: expect.any(String) },
    });

    expect(fallbackSpy).not.toHaveBeenCalled();
  });
});

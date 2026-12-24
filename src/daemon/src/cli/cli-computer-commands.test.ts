import { spawn } from "node:child_process";
import * as http from "node:http";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerError, formatElementToken } from "@alook/computer-driver";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { CredentialBroker, startCredentialProxy } from "../credentials/credential-proxy.js";
import {
  applyManagedComputerHelperEnv,
  createDaemonComputerDriver,
  resolveDaemonMacosHelperPath,
} from "./computer-driver-factory.js";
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

describe("alook computer CLI commands (GraphQL-style schema + exec)", () => {
  it("renders help for `alook computer -h` and serves static `schema` without invoking any driver", async () => {
    const createDriver = vi.fn();
    setComputerRuntimeForTesting({ env: {}, createDriver });

    const help = await runCli(["computer", "-h"]);
    expect(help.stdout).toContain("schema");
    expect(help.stdout).toContain("exec");
    expect(help.stdout).toContain("alook computer schema click");
    expect(help.stdout).toContain("Standalone CLI exits after each call");

    const fullSchema = await runCli(["computer", "schema"]);
    expect(fullSchema.json?.success).toMatchObject({
      version: 1,
      batch: { maxSteps: 10, stopOnError: true },
    });
    expect(Array.isArray((fullSchema.json?.success as { operations?: unknown[] })?.operations)).toBe(true);

    const singleSchema = await runCli(["computer", "schema", "click"]);
    expect(singleSchema.json?.success).toMatchObject({
      op: "click",
      kind: "mutation",
    });

    const observeSchema = await runCli(["computer", "schema", "observe"]);
    expect((observeSchema.json?.success as { params?: Record<string, unknown> })?.params?.restoreWindow).toBeUndefined();

    const badSchema = await runCli(["computer", "schema", "bogusOp"]);
    expect(badSchema.json).toMatchObject({
      error: expect.stringContaining("bogusOp"),
      code: "unsupported_operation",
      hint: expect.any(String),
    });

    expect(createDriver).not.toHaveBeenCalled();
  });

  it("supports exec Form A (zero-arg op), Form B (op + params via --json/--stdin), and Form C (full payload / batch array / steps wrapper) with guaranteed dispose", async () => {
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
          executeBatch: async (cmds, opts) => {
            recorded.push(...cmds);
            return inner.executeBatch(cmds, opts);
          },
          dispose: async () => {
            await disposeSpy();
            await inner.dispose();
          },
        };
      },
    });

    // Form A: zero-arg shortcut
    const status = await runCli(["computer", "exec", "status"]);
    expect(status.json?.success).toMatchObject({ platform: "macos", available: true });
    expect(recorded.at(-1)).toEqual({ op: "status" });

    // Form B: op + --json params
    const obs = await runCli([
      "computer", "exec", "observe",
      "--json", JSON.stringify({ app: "Notes", query: "Save", noScreenshot: true }),
    ]);
    expect(obs.json?.success).toMatchObject({ app: { name: "Notes" } });
    expect(recorded.at(-1)).toEqual({
      op: "observe",
      params: { app: "Notes", query: "Save", noScreenshot: true },
    });

    // Form B: op + --stdin params (keeps secrets out of argv)
    const setVal = await runCli(
      ["computer", "exec", "setValue", "--stdin"],
      fakeStdin(JSON.stringify({ app: "Notes", elementIndex: 1, value: "top-secret" })),
    );
    expect(setVal.json?.success).toMatchObject({ action: "setValue", committed: "committed" });
    expect(recorded.at(-1)).toEqual({
      op: "setValue",
      params: { app: "Notes", elementIndex: 1, value: "top-secret" },
    });

    // Form C: single command object without [op] (also verifies standalone trims whitespace around op)
    const singleObj = await runCli([
      "computer", "exec",
      "--json", JSON.stringify({ op: "  launchApp  ", params: { app: "Notes", activate: false } }),
    ]);
    expect(singleObj.json?.success).toMatchObject({ name: "Notes" });
    expect(recorded.at(-1)).toEqual({ op: "launchApp", params: { app: "Notes", activate: false } });

    // Form C: raw batch array via --stdin
    const batchOk = await runCli(
      ["computer", "exec", "--stdin"],
      fakeStdin(JSON.stringify([
        { op: "listApps" },
        { op: "observe", params: { app: "Notes", noScreenshot: true } },
      ])),
    );
    expect(batchOk.json?.success).toMatchObject({ ok: true, completed: 2, total: 2 });

    // Form C: `{ steps: [...] }` batch wrapper with partial failure surfacing details.steps
    const batchFail = await runCli([
      "computer", "exec",
      "--json", JSON.stringify({
        steps: [
          { op: "observe", params: { app: "Notes", noScreenshot: true } },
          { op: "hotkey", params: { app: "Notes", key: "Cmd+Q" } },
          { op: "click", params: { app: "Notes", elementIndex: 2 } },
        ],
      }),
    ]);
    expect(batchFail.json).toMatchObject({
      code: "system_shortcut_blocked",
      details: {
        stoppedAt: 1,
        completed: 1,
        total: 3,
        steps: [
          { index: 0, op: "observe", ok: true },
          { index: 1, op: "hotkey", ok: false, error: { code: "system_shortcut_blocked" } },
        ],
      },
    });

    expect(disposeSpy).toHaveBeenCalledTimes(6);
  });

  it("rejects mutually exclusive flags, invalid JSON, non-object op params, missing payload, and unknown ops cleanly", async () => {
    const createDriver = vi.fn();
    setComputerRuntimeForTesting({ env: {}, createDriver });

    const both = await runCli(
      ["computer", "exec", "observe", "--json", "{}", "--stdin"],
      fakeStdin("{}"),
    );
    expect(both.json?.error).toContain("mutually exclusive");

    const missing = await runCli(["computer", "exec"]);
    expect(missing.json?.error).toContain("provide <op>");

    const badJson = await runCli(["computer", "exec", "observe", "--json", "{not-json"]);
    expect(badJson.json?.error).toContain("valid JSON");

    const nonObjParams = await runCli(["computer", "exec", "observe", "--json", "[1,2]"]);
    expect(nonObjParams.json?.error).toContain("JSON object");

    const badRoot = await runCli(["computer", "exec", "--json", '{"foo":1}']);
    expect(badRoot.json?.error).toContain("command object");

    const unknownOp = await runCli(["computer", "exec", "notRealOp"]);
    expect(unknownOp.json).toMatchObject({ code: "unsupported_operation" });

    expect(createDriver).not.toHaveBeenCalled();
  });

  it("disposes standalone driver even on failure and formats ComputerError details", async () => {
    const disposeSpy = vi.fn(async () => undefined);
    setComputerRuntimeForTesting({
      env: {},
      createDriver: async () => {
        const inner = createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" }));
        return {
          ...inner,
          execute: async () => {
            throw new ComputerError("element_not_found", "Stale snapshot.", "Re-observe.", { latestSnapshotId: "snap-7" });
          },
          dispose: disposeSpy,
        };
      },
    });

    const res = await runCli(["computer", "exec", "click", "--json", '{"app":"Notes","elementToken":"s1:2"}']);
    expect(res.json).toEqual({
      error: "Stale snapshot.",
      code: "element_not_found",
      hint: "Re-observe.",
      details: { latestSnapshotId: "snap-7" },
    });
    expect(disposeSpy).toHaveBeenCalledTimes(1);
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
    const badCfg = await runCli(["computer", "exec", "status"]);
    expect(badCfg.json?.error).toContain("refusing standalone fallback");
    expect(fallbackSpy).not.toHaveBeenCalled();

    setComputerRuntimeForTesting({
      env: { ALOOK_PROXY_URL: "http://127.0.0.1:1", ALOOK_PROXY_TOKEN_FILE: emptyToken },
      createDriver: fallbackSpy,
    });
    const emptyVoucher = await runCli(["computer", "exec", "status"]);
    expect(emptyVoucher.json?.error).toContain("empty_voucher");
    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it("routes single and batch exec payloads through running daemon proxy, preserving warm baselines and error envelopes", async () => {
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
    const reg = broker.mint("bot-1", "launch-1", ["chat:read", "chat:write", "computer:exec"], "crk_test");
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

    const obs1 = await runCli(["computer", "exec", "observe", "--json", '{"app":"Notes"}']);
    const snap1 = obs1.json?.success as { id: string };
    expect(snap1?.id).toBeTruthy();

    const click = await runCli([
      "computer", "exec", "click", "--json",
      JSON.stringify({ app: "Notes", elementToken: formatElementToken(snap1.id, 2), snapshotId: snap1.id }),
    ]);
    expect(click.json?.success).toMatchObject({ action: "click", effect: "confirmed" });

    // Stale token error propagates exact error message, window_stale code, hint, and details through proxy envelope!
    const stale = await runCli([
      "computer", "exec", "click", "--json",
      JSON.stringify({ app: "Notes", elementToken: "999:2" }),
    ]);
    expect(stale.json).toMatchObject({
      error: expect.stringContaining('Snapshot "999" is stale'),
      code: "window_stale",
      hint: expect.any(String),
      details: { latestSnapshotId: expect.any(String) },
    });

    // Batch through proxy stops on first error and preserves details.steps
    const batchPartial = await runCli([
      "computer", "exec", "--json",
      JSON.stringify([
        { op: "listApps" },
        { op: "hotkey", params: { app: "Notes", key: "Cmd+Q" } },
      ]),
    ]);
    expect(batchPartial.json).toMatchObject({
      code: "system_shortcut_blocked",
      details: {
        stoppedAt: 1,
        completed: 1,
        total: 2,
        steps: [
          { index: 0, op: "listApps", ok: true },
          { index: 1, op: "hotkey", ok: false, error: { code: "system_shortcut_blocked" } },
        ],
      },
    });

    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it("auto-discovers Alook Computer Use.app helper on darwin while rejecting leaf/intermediate symlinks and honoring env override", () => {
    const root = mkdtempSync(join(tmpdir(), "alook-helper-factory-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const helperApp = join(root, "Alook.app", "Contents", "Helpers", "Alook Computer Use.app");
    const plist = join(helperApp, "Contents", "Info.plist");
    const helper = join(helperApp, "Contents", "MacOS", "Alook Computer Use");
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(plist, "<plist/>", "utf8");
    writeFileSync(helper, "#!/bin/sh\n", "utf8");
    chmodSync(helper, 0o755);

    expect(resolveDaemonMacosHelperPath({}, { platform: "darwin", searchRoots: [root] })).toBe(helper);
    expect(resolveDaemonMacosHelperPath({}, { platform: "linux", searchRoots: [root] })).toBeUndefined();
    expect(
      resolveDaemonMacosHelperPath({ ALOOK_COMPUTER_MACOS_HELPER: "/custom/helper" }, { platform: "darwin", searchRoots: [root] }),
    ).toBe("/custom/helper");
    expect(
      resolveDaemonMacosHelperPath(
        { ALOOK_COMPUTER_HELPER_DISABLED: "1", ALOOK_COMPUTER_MACOS_HELPER: "/custom/helper" },
        { platform: "darwin", searchRoots: [root] },
      ),
    ).toBeUndefined();
    expect(
      resolveDaemonMacosHelperPath(
        { alook_computer_helper_disabled: "true" },
        { platform: "darwin", searchRoots: [root] },
      ),
    ).toBeUndefined();

    // Leaf symlink rejected
    const outside = join(root, "outside");
    writeFileSync(outside, "#!/bin/sh\n", "utf8");
    chmodSync(outside, 0o755);
    rmSync(helper);
    symlinkSync(outside, helper);
    expect(resolveDaemonMacosHelperPath({}, { platform: "darwin", searchRoots: [root] })).toBeUndefined();

    // Restore valid leaf, replace intermediate Helpers dir with symlink -> must be rejected (P1-A1)
    rmSync(helper);
    writeFileSync(helper, "#!/bin/sh\n", "utf8");
    chmodSync(helper, 0o755);
    expect(resolveDaemonMacosHelperPath({}, { platform: "darwin", searchRoots: [root] })).toBe(helper);
    const helpersDir = join(root, "Alook.app", "Contents", "Helpers");
    const realHelpers = join(root, "RealHelpers");
    mkdirSync(join(realHelpers, "Alook Computer Use.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(realHelpers, "Alook Computer Use.app", "Contents", "Info.plist"), "<plist/>", "utf8");
    writeFileSync(join(realHelpers, "Alook Computer Use.app", "Contents", "MacOS", "Alook Computer Use"), "#!/bin/sh\n", "utf8");
    chmodSync(join(realHelpers, "Alook Computer Use.app", "Contents", "MacOS", "Alook Computer Use"), 0o755);
    rmSync(helpersDir, { recursive: true, force: true });
    symlinkSync(realHelpers, helpersDir, process.platform === "win32" ? "junction" : "dir");
    expect(resolveDaemonMacosHelperPath({}, { platform: "darwin", searchRoots: [root] })).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "stages bundled macOS helper externally with golden SHA-256 parity, lock safety, and fallback guards",
    () => {
      const GOLDEN_STAMP = "c9f0c87ed70e89dd8e4b2f5b203e8f9b78203dcfde70b6ba7702d9fd101fa2b7";
      const copyBundle = process.platform === "darwin"
        ? undefined
        : (src: string, dst: string) => cpSync(src, dst, { recursive: true });
      const root = mkdtempSync(join(tmpdir(), "alook-helper-stage-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const bundledApp = join(root, "Alook.app", "Contents", "Helpers", "Alook Computer Use.app");
      const bundledBin = join(bundledApp, "Contents", "MacOS", "Alook Computer Use");
      const bundledPlist = join(bundledApp, "Contents", "Info.plist");
      const bundledCodeRes = join(bundledApp, "Contents", "_CodeSignature", "CodeResources");
      const bundledIcon = join(bundledApp, "Contents", "Resources", "icon.icns");
      mkdirSync(dirname(bundledBin), { recursive: true });
      mkdirSync(dirname(bundledCodeRes), { recursive: true });
      mkdirSync(dirname(bundledIcon), { recursive: true });
      writeFileSync(bundledPlist, "<plist>golden-v1</plist>", "utf8");
      writeFileSync(bundledBin, "#!/bin/sh\necho golden-v1\n", "utf8");
      writeFileSync(bundledCodeRes, "<code-resources-v1/>", "utf8");
      writeFileSync(bundledIcon, "icns-golden-v1", "utf8");
      chmodSync(bundledBin, 0o755);

      const stageRoot = join(root, "Support", "Alook");
      const stagedApp = join(stageRoot, "Alook Computer Use.app");
      const stagedBin = join(stagedApp, "Contents", "MacOS", "Alook Computer Use");
      const stagedIcon = join(stagedApp, "Contents", "Resources", "icon.icns");
      const stampPath = join(stageRoot, "Alook Computer Use.app.stamp");
      const opts = { platform: "darwin" as const, searchRoots: [root], stageRoot, copyBundle };

      expect(resolveDaemonMacosHelperPath({}, opts)).toBe(stagedBin);
      expect(readFileSync(stagedIcon, "utf8")).toBe("icns-golden-v1");
      expect(readFileSync(stampPath, "utf8").trim()).toBe(GOLDEN_STAMP);

      // Fast-path cache hit skips copy and preserves staged binary inode.
      const inoBefore = statSync(stagedBin).ino;
      expect(resolveDaemonMacosHelperPath({}, opts)).toBe(stagedBin);
      expect(statSync(stagedBin).ino).toBe(inoBefore);

      // Tampering staged binary or stray dir at stampPath triggers clean re-sync.
      writeFileSync(stagedBin, "#!/bin/sh\necho tampered\n", "utf8");
      expect(resolveDaemonMacosHelperPath({}, opts)).toBe(stagedBin);
      expect(readFileSync(stagedBin, "utf8")).toBe("#!/bin/sh\necho golden-v1\n");

      rmSync(stampPath);
      mkdirSync(stampPath);
      expect(resolveDaemonMacosHelperPath({}, opts)).toBe(stagedBin);
      expect(readFileSync(stampPath, "utf8").trim()).toBe(GOLDEN_STAMP);

      // Updating bundled source refreshes staged copy and stamp.
      writeFileSync(bundledBin, "#!/bin/sh\necho v2\n", "utf8");
      expect(resolveDaemonMacosHelperPath({}, opts)).toBe(stagedBin);
      expect(readFileSync(stagedBin, "utf8")).toBe("#!/bin/sh\necho v2\n");
      expect(readFileSync(stampPath, "utf8").trim()).not.toBe(GOLDEN_STAMP);

      // Stray regular file and stray symlink at stagedApp are cleanly replaced.
      rmSync(stagedApp, { recursive: true, force: true });
      writeFileSync(stagedApp, "stray-file", "utf8");
      expect(resolveDaemonMacosHelperPath({}, opts)).toBe(stagedBin);

      const strayTarget = join(root, "stray-target");
      writeFileSync(strayTarget, "x", "utf8");
      rmSync(stagedApp, { recursive: true, force: true });
      symlinkSync(strayTarget, stagedApp);
      expect(resolveDaemonMacosHelperPath({}, opts)).toBe(stagedBin);

      // Non-empty stale .stage.lock (e.g. .DS_Store inside) is atomically renamed and removed.
      const staleStageRoot = join(root, "StaleLock", "Alook");
      const staleLockPath = join(staleStageRoot, ".stage.lock");
      mkdirSync(staleLockPath, { recursive: true, mode: 0o700 });
      chmodSync(staleStageRoot, 0o700);
      writeFileSync(join(staleLockPath, ".DS_Store"), "finder", "utf8");
      const oldDate = new Date(Date.now() - 60_000);
      utimesSync(staleLockPath, oldDate, oldDate);
      const staleStagedBin = join(staleStageRoot, "Alook Computer Use.app", "Contents", "MacOS", "Alook Computer Use");
      expect(
        resolveDaemonMacosHelperPath({}, { ...opts, stageRoot: staleStageRoot }),
      ).toBe(staleStagedBin);
      expect(existsSync(staleLockPath)).toBe(false);

      // Inode-verified unlock must NOT unlink a replacement .stage.lock created by another holder.
      const inoRoot = join(root, "InoStage", "Alook");
      const inoLockPath = join(inoRoot, ".stage.lock");
      let replacementIno = -1;
      expect(
        resolveDaemonMacosHelperPath(
          {},
          {
            ...opts,
            stageRoot: inoRoot,
            copyBundle: (src, dst) => {
              cpSync(src, dst, { recursive: true });
              // Keep the original inode allocated so ext4 does not recycle it on mkdirSync.
              renameSync(inoLockPath, join(inoRoot, ".kept-old-lock"));
              mkdirSync(inoLockPath, { mode: 0o700 });
              replacementIno = lstatSync(inoLockPath).ino;
            },
          },
        ),
      ).toBe(join(inoRoot, "Alook Computer Use.app", "Contents", "MacOS", "Alook Computer Use"));
      expect(existsSync(inoLockPath)).toBe(true);
      expect(lstatSync(inoLockPath).ino).toBe(replacementIno);

      // Fresh lock respects bounded stageLockWaitMs and falls back cleanly without spinning.
      rmSync(join(inoRoot, "Alook Computer Use.app.stamp"), { force: true });
      const started = Date.now();
      expect(
        resolveDaemonMacosHelperPath({}, { ...opts, stageRoot: inoRoot, stageLockWaitMs: 60 }),
      ).toBe(bundledBin);
      expect(Date.now() - started).toBeGreaterThanOrEqual(45);

      // Symlink stageRoot, group-writable stageRoot, and unwritable parent all fall back cleanly.
      const realStage = join(root, "RealStage");
      const symStage = join(root, "SymStage");
      mkdirSync(realStage, { recursive: true, mode: 0o700 });
      symlinkSync(realStage, symStage, "dir");
      expect(resolveDaemonMacosHelperPath({}, { ...opts, stageRoot: symStage })).toBe(bundledBin);

      const gwStage = join(root, "GwStage");
      mkdirSync(gwStage, { recursive: true });
      chmodSync(gwStage, 0o770);
      expect(resolveDaemonMacosHelperPath({}, { ...opts, stageRoot: gwStage })).toBe(bundledBin);

      const blockedParent = join(root, "blocked-parent");
      writeFileSync(blockedParent, "not-a-dir", "utf8");
      expect(
        resolveDaemonMacosHelperPath({}, { ...opts, stageRoot: join(blockedParent, "Alook") }),
      ).toBe(bundledBin);

      // Relative HOME is rejected for default stageRoot (falls back to bundled helper, never relative path).
      expect(
        resolveDaemonMacosHelperPath({ HOME: "relative/home" }, { platform: "darwin", searchRoots: [root], stageRoot: undefined }),
      ).toBe(bundledBin);
      // Unset HOME exercises os.homedir() fallback safely without touching real ~/Library when stageRoot is null.
      resolveDaemonMacosHelperPath({}, { platform: "darwin", stageRoot: null });

      // Default stageRoot derives ~/Library/Application Support/Alook from absolute env.HOME hermetically.
      const fakeHome = join(root, "FakeHome");
      const homeBundledBin = join(
        fakeHome, "Applications", "Alook.app", "Contents", "Helpers",
        "Alook Computer Use.app", "Contents", "MacOS", "Alook Computer Use",
      );
      mkdirSync(dirname(homeBundledBin), { recursive: true });
      writeFileSync(join(dirname(dirname(homeBundledBin)), "Info.plist"), "<plist>home</plist>", "utf8");
      writeFileSync(homeBundledBin, "#!/bin/sh\necho home\n", "utf8");
      chmodSync(homeBundledBin, 0o755);
      const expectedDefaultStaged = join(
        fakeHome, "Library", "Application Support", "Alook",
        "Alook Computer Use.app", "Contents", "MacOS", "Alook Computer Use",
      );
      expect(resolveDaemonMacosHelperPath({ HOME: fakeHome }, { platform: "darwin", copyBundle })).toBe(expectedDefaultStaged);
    },
  );

  it.skipIf(process.platform === "win32")(
    "waits on cross-process .stage.lock and reuses freshly staged bundle on post-lock re-check without re-copying",
    async () => {
      const copyBundle = process.platform === "darwin"
        ? undefined
        : (src: string, dst: string) => cpSync(src, dst, { recursive: true });
      const root = mkdtempSync(join(tmpdir(), "alook-helper-lock-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const bundledApp = join(root, "Alook.app", "Contents", "Helpers", "Alook Computer Use.app");
      const bundledBin = join(bundledApp, "Contents", "MacOS", "Alook Computer Use");
      mkdirSync(dirname(bundledBin), { recursive: true });
      writeFileSync(join(bundledApp, "Contents", "Info.plist"), "<plist>lock</plist>", "utf8");
      writeFileSync(bundledBin, "#!/bin/sh\necho lock\n", "utf8");
      chmodSync(bundledBin, 0o755);

      // First stage cleanly into a seed root to grab the exact expected bundle + stamp.
      const seedRoot = join(root, "Seed");
      const seedBin = resolveDaemonMacosHelperPath({}, { platform: "darwin", searchRoots: [root], stageRoot: seedRoot, copyBundle });
      expect(seedBin).toBeTruthy();

      const stageRoot = join(root, "SharedStage");
      const lockPath = join(stageRoot, ".stage.lock");
      mkdirSync(lockPath, { recursive: true, mode: 0o700 });
      chmodSync(stageRoot, 0o700);

      // Child holds .stage.lock for 120ms, populates the staged bundle + stamp, then releases lock.
      const stagedApp = join(stageRoot, "Alook Computer Use.app");
      const stampPath = join(stageRoot, "Alook Computer Use.app.stamp");
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const fs = require("node:fs");
setTimeout(() => {
  fs.cpSync(${JSON.stringify(join(seedRoot, "Alook Computer Use.app"))}, ${JSON.stringify(stagedApp)}, { recursive: true });
  fs.copyFileSync(${JSON.stringify(join(seedRoot, "Alook Computer Use.app.stamp"))}, ${JSON.stringify(stampPath)});
  fs.rmSync(${JSON.stringify(lockPath)}, { recursive: true, force: true });
}, 120);`,
        ],
        { stdio: "ignore" },
      );

      const stagedBin = join(stagedApp, "Contents", "MacOS", "Alook Computer Use");
      const resolved = resolveDaemonMacosHelperPath({}, { platform: "darwin", searchRoots: [root], stageRoot, copyBundle });
      await new Promise<void>((resolvePromise) => child.once("close", () => resolvePromise()));

      expect(resolved).toBe(stagedBin);
      expect(existsSync(lockPath)).toBe(false);
    },
  );

  it("fails closed in createDaemonComputerDriver on macOS when ALOOK_COMPUTER_HELPER_DISABLED=1 without falling back to prebuilt helper", async () => {
    await expect(
      createDaemonComputerDriver(
        { ALOOK_COMPUTER_HELPER_DISABLED: "1", ALOOK_COMPUTER_MACOS_HELPER: "/Applications/Alook.app/helper" },
        { platform: "macos" },
      ),
    ).rejects.toMatchObject({
      name: "ComputerError",
      code: "helper_unavailable",
      message: expect.stringContaining("disabled"),
    });

    await expect(
      createDaemonComputerDriver(
        { alook_computer_helper_disabled: "true" },
        { platform: "macos", helperPaths: { macos: "/tmp/should-never-run" } },
      ),
    ).rejects.toMatchObject({
      name: "ComputerError",
      code: "helper_unavailable",
    });

    const darwinEnv: NodeJS.ProcessEnv = {
      ALOOK_COMPUTER_MACOS_HELPER: "/tmp/shell-helper",
      alook_computer_helper_extra: "bad",
    };
    applyManagedComputerHelperEnv(darwinEnv, {}, { platform: "darwin" });
    expect(darwinEnv).toEqual({ ALOOK_COMPUTER_HELPER_DISABLED: "1" });
  });

  it("resolves relative local saveTo/fromPath against CLI cwd before forwarding to daemon proxy while leaving remote path and ~ untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-cli-computer-relpath-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = join(dir, "proxy.json");
    const tokPath = join(dir, "proxy.tok");
    writeFileSync(cfgPath, JSON.stringify({ proxyUrl: "http://127.0.0.1:19999", tokenFile: tokPath }), "utf8");
    writeFileSync(tokPath, "voucher-relpath", "utf8");

    const seenBodies: unknown[] = [];
    setComputerRuntimeForTesting({
      env: { ALOOK_PROXY_CONFIG: cfgPath },
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ success: { ok: true } }), { status: 200 });
      }) as typeof fetch,
    });

    await runCli(["computer", "exec", "readFile", "--machine", "cm_B", "--json", '{"path":"~/remote.png","saveTo":"./local.png"}']);
    await runCli(["computer", "exec", "writeFile", "--machine", "cm_B", "--json", '{"path":"~/dest.zip","fromPath":"sub/src.zip"}']);
    await runCli(["computer", "exec", "readFile", "--machine", "cm_B", "--json", '{"path":"~/remote.png","saveTo":"~/keep-tilde.png"}']);
    await runCli(["computer", "exec", "captureDisplay", "--machine", "cm_B", "--json", '{"format":"png","saveTo":"./screen.png"}']);

    expect(seenBodies[0]).toEqual({
      op: "readFile",
      params: { path: "~/remote.png", saveTo: join(process.cwd(), "local.png") },
    });
    expect(seenBodies[1]).toEqual({
      op: "writeFile",
      params: { path: "~/dest.zip", fromPath: join(process.cwd(), "sub/src.zip") },
    });
    expect(seenBodies[2]).toEqual({
      op: "readFile",
      params: { path: "~/remote.png", saveTo: "~/keep-tilde.png" },
    });
    expect(seenBodies[3]).toEqual({
      op: "captureDisplay",
      params: { format: "png", saveTo: join(process.cwd(), "screen.png") },
    });
  });
});

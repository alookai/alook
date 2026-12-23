import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { Command } from "commander";
import { loadOrCreateMachineE2eeKey } from "../clones/e2ee.js";
import { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import { dispatchComputerPayload, registerComputerCommands } from "../cli/cli-computer-commands.js";
import { LOCAL_CLONES_PATH, LOCAL_COMPUTER_PATH } from "./local-paths.js";
import {
  describeAllComputerSchemas,
  executeHostComputerOp,
  HOST_COMPUTER_OPS,
} from "./computer-host-ops.js";
import { CredentialBroker, startCredentialProxy } from "./credential-proxy.js";
import {
  createLazyComputerDriverController,
  handleRemoteComputerTunnelReq,
} from "./proxy-local-computer.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { E2eeEnvelope } from "@alook/shared";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function mkTmp(prefix = "alook-remote-comp-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBlockingPiiProxy(secret: string): PiiProxy {
  const hit = [{ id: "test.secret", name: "Test Secret" }];
  return {
    hasEnabledFilters: () => true,
    filterWithResult: async (_botId, text) => ({
      text,
      triggeredFilters: text.includes(secret) ? hit : [],
    }),
    filterBatchWithResult: async (_botId, texts) => ({
      texts: [...texts],
      triggeredFilters: texts.some((t) => t.includes(secret)) ? hit : [],
    }),
    local: async () => ({ revision: 1, plugins: [] }),
  };
}

describe("unified computer host ops + cross-machine E2EE tunnel", () => {
  it("merges host and GUI schemas and executes all 6 host ops with strict bounds and symlink refusal", async () => {
    const full = await describeAllComputerSchemas();
    expect("operations" in full && full.operations.map((o) => o.op)).toEqual(
      expect.arrayContaining([...HOST_COMPUTER_OPS, "observe", "captureDisplay"]),
    );
    expect(await describeAllComputerSchemas("shell")).toMatchObject({ op: "shell", kind: "mutation" });
    expect(await describeAllComputerSchemas("status")).toMatchObject({ op: "status", kind: "read" });

    const dir = mkTmp();
    const info = await executeHostComputerOp("hostInfo") as Record<string, unknown>;
    expect(info.platform).toBe(process.platform);
    expect(typeof info.homeDir).toBe("string");

    const filePath = path.join(dir, "sub", "hello.txt");
    expect(await executeHostComputerOp("writeFile", { path: filePath, content: "hello world!", mkdirp: true })).toEqual({
      path: filePath,
      bytesWritten: 12,
    });
    expect(await executeHostComputerOp("readFile", { path: filePath, offsetBytes: 6, maxBytes: 5 })).toEqual({
      path: filePath,
      content: "world",
      bytesRead: 5,
      offsetBytes: 6,
      totalBytes: 12,
      truncated: true,
    });
    expect(await executeHostComputerOp("stat", { path: filePath })).toMatchObject({
      path: filePath,
      exists: true,
      kind: "file",
      size: 12,
    });
    expect(await executeHostComputerOp("stat", { path: path.join(dir, "missing.txt") })).toEqual({
      path: path.join(dir, "missing.txt"),
      exists: false,
    });
    expect(await executeHostComputerOp("listDir", { path: path.join(dir, "sub") })).toEqual({
      path: path.join(dir, "sub"),
      entries: [{ name: "hello.txt", kind: "file" }],
      truncated: false,
    });

    if (process.platform !== "win32") {
      const sym = path.join(dir, "link.txt");
      fs.symlinkSync(filePath, sym);
      await expect(executeHostComputerOp("writeFile", { path: sym, content: "nope" })).rejects.toMatchObject({
        code: "permission_denied",
      });
    }

    const shellOk = await executeHostComputerOp("shell", {
      command: "node -e \"process.stdout.write('1234567890'); process.stderr.write('err');\"",
      cwd: dir,
      maxOutputBytes: 4,
    }) as Record<string, unknown>;
    expect(shellOk).toMatchObject({
      exitCode: 0,
      timedOut: false,
      stdout: "1234",
      stdoutTruncated: true,
      stderr: "err",
      stderrTruncated: false,
    });

    const shellTimeout = await executeHostComputerOp("shell", {
      command: "node -e \"setTimeout(() => {}, 10000)\"",
      cwd: dir,
      timeoutMs: 150,
    }) as Record<string, unknown>;
    expect(shellTimeout.timedOut).toBe(true);
  });

  it("executes host + GUI ops end-to-end across two machines over E2EE for main bot, local clone, and workbench with PII, screenshot transfer, and retired clone rejection", async () => {
    const dirA = mkTmp("alook-node-a-");
    const dirB = mkTmp("alook-node-b-");
    const keyA = loadOrCreateMachineE2eeKey(path.join(dirA, "e2ee.json"));
    const keyB = loadOrCreateMachineE2eeKey(path.join(dirB, "e2ee.json"));
    const pinStoreA = new PeerKeyPinStore(path.join(dirA, "pins.json"));
    const pinStoreB = new PeerKeyPinStore(path.join(dirB, "pins.json"));
    const replayGuardB = new TunnelReplayGuard();

    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const shotPathB = path.join(dirB, "screen.png");
    const bigShotPathB = path.join(dirB, "big.png");
    fs.writeFileSync(shotPathB, tinyPng);
    fs.writeFileSync(bigShotPathB, Buffer.alloc(400 * 1024, 1));

    let driverBFactoryCalls = 0;
    const controllerB = createLazyComputerDriverController(() => {
      driverBFactoryCalls += 1;
      const base = createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" }));
      return {
        ...base,
        execute: async (cmd) => {
          if (cmd.op === "captureDisplay") {
            const p = (cmd.params as { maxEdge?: number } | undefined)?.maxEdge === 9999 ? bigShotPathB : shotPathB;
            return {
              ok: true,
              displays: [{ index: 0, id: "d0", width: 1280, height: 800, scale: 1, isPrimary: true }],
              displayIndex: 0,
              screenshot: { path: p, format: "png", width: 1, height: 1 },
            };
          }
          return base.execute(cmd);
        },
      };
    });
    cleanups.push(() => controllerB.dispose());

    let piiB: PiiProxy | undefined;
    const observedRelayPayloads: string[] = [];
    const seenTunnelPaths: string[] = [];
    const relayServer = http.createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/api/community/machines/cm_B") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }));
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/community/machines/cm_SAME") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "a".repeat(64) }));
          return;
        }
        if (
          req.method === "POST"
          && (url.pathname === "/api/community/machines/cm_B/local-clones/tunnel"
            || url.pathname === "/api/community/machines/cm_B/work-tunnel")
        ) {
          seenTunnelPaths.push(url.pathname);
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const rawBody = Buffer.concat(chunks).toString("utf8");
          observedRelayPayloads.push(rawBody);
          const parsed = JSON.parse(rawBody) as { requestId: string; envelope: E2eeEnvelope };
          const isWork = url.pathname.endsWith("/work-tunnel");
          const wtId = String(req.headers["x-work-thread-id"] ?? "");
          const agentId = isWork ? `work:${wtId}` : String(req.headers["x-agent-id"] ?? "bot_1");
          const frameRes = await handleRemoteComputerTunnelReq(
            {
              type: "machine:tunnel_req",
              requestId: parsed.requestId,
              kind: "rpc",
              agentId,
              sourceMachineId: "cm_A",
              sourcePubKey: keyA.pubKeyB64Url,
              envelope: parsed.envelope,
            },
            {
              selfMachineId: "cm_B",
              e2eeKey: keyB,
              peerKeyPinStore: pinStoreB,
              replayGuard: replayGuardB,
              computerController: controllerB,
              piiProxy: piiB,
              hasLocalBot: (id) => id === "bot_hosted_on_B",
            },
          );
          res.writeHead(frameRes.status, { "content-type": "application/json" });
          res.end(JSON.stringify(frameRes));
          return;
        }
        res.writeHead(404);
        res.end("{}");
      })();
    });
    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", () => resolve()));
    const relayPort = (relayServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => relayServer.close(() => resolve())));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${relayPort}`, voucherDir: path.join(dirA, "vouchers") });
    const mainBot = broker.mint("bot_1", "l1", ["read", "send"], "crk_bot1");
    const roBot = broker.mint("bot_ro", "l2", ["read"], "crk_botro");
    const clone = broker.mintClone("bot_1", "Elwira#8700#1234", "crk_bot1");
    const work = broker.mintWorkThread("wt_42", "cmk_machine_a");

    let driverAFactoryCalls = 0;
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        machineId: "cm_A",
        hostFingerprint: "a".repeat(64),
        e2eeKey: keyA,
        peerKeyPinStore: pinStoreA,
        pii: makeBlockingPiiProxy("SUPER_SECRET_A"),
      },
      computerDriverFactory: () => {
        driverAFactoryCalls += 1;
        return createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" }));
      },
    });
    cleanups.push(() => proxy.close());

    const post = (voucher: string, body: unknown, machine?: string) =>
      fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}${machine ? `?machine=${encodeURIComponent(machine)}` : ""}`, {
        method: "POST",
        headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // 1. Main bot remote hostInfo + writeFile + readFile batch (GUI driver NEVER starts on A or B!)
    const remoteFile = path.join(dirB, "from-a.txt");
    const batchRes = await post(
      mainBot.voucher,
      [
        { op: "hostInfo" },
        { op: "writeFile", params: { path: remoteFile, content: "encrypted-over-e2ee" } },
        { op: "readFile", params: { path: remoteFile } },
      ],
      "cm_B",
    );
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as { success: { ok: boolean; steps: Array<{ result: Record<string, unknown> }> } };
    expect(batchJson.success.ok).toBe(true);
    expect(batchJson.success.steps[2]!.result.content).toBe("encrypted-over-e2ee");
    expect(driverAFactoryCalls).toBe(0);
    expect(driverBFactoryCalls).toBe(0);
    // Zero plaintext leaked to cloud relay!
    expect(observedRelayPayloads.join("\n")).not.toContain("encrypted-over-e2ee");

    // 2. Local clone can execute remote writeFile/shell on cm_B via parent bot's tunnel
    const cloneRes = await post(
      clone.voucher,
      { op: "shell", params: { command: "node -e \"console.log('clone-ok')\"", cwd: dirB } },
      "cm_B",
    );
    expect(cloneRes.status).toBe(200);
    expect(((await cloneRes.json()) as { success: { stdout: string } }).success.stdout.trim()).toBe("clone-ok");

    // 3. Workbench thread can execute remote ops via /work-tunnel
    const workRes = await post(work.voucher, { op: "hostInfo" }, "cm_B");
    expect(workRes.status).toBe(200);
    expect(seenTunnelPaths).toContain("/api/community/machines/cm_B/work-tunnel");

    // 4. Read-only main bot voucher blocked 403 on shell/writeFile locally and remotely
    expect((await post(roBot.voucher, { op: "shell", params: { command: "echo hi" } }, "cm_B")).status).toBe(403);
    expect((await post(roBot.voucher, { op: "writeFile", params: { path: remoteFile, content: "x" } })).status).toBe(403);

    // 5. Remote captureDisplay transfers screenshot over E2EE into local 0o600 temp file (zero cloud storage)
    const shotRes = await post(mainBot.voucher, { op: "captureDisplay" }, "cm_B");
    expect(shotRes.status).toBe(200);
    const shotJson = (await shotRes.json()) as { success: { screenshot: { path: string; dataBase64?: string } } };
    expect(shotJson.success.screenshot.dataBase64).toBeUndefined();
    expect(shotJson.success.screenshot.path).not.toBe(shotPathB);
    expect(fs.readFileSync(shotJson.success.screenshot.path)).toEqual(tinyPng);
    cleanups.push(() => fs.rmSync(shotJson.success.screenshot.path, { force: true }));
    expect(driverBFactoryCalls).toBe(1);

    // Oversized screenshot (>384 KiB) degrades cleanly with actionable hint
    const bigShotRes = await post(mainBot.voucher, { op: "captureDisplay", params: { maxEdge: 9999 } }, "cm_B");
    expect(bigShotRes.status).toBe(200);
    const bigJson = (await bigShotRes.json()) as { success: { screenshot: { path?: string; hint?: string } } };
    expect(bigJson.success.screenshot.path).toBeUndefined();
    expect(bigJson.success.screenshot.hint).toContain("384 KiB");

    // 6. Machine A outgoing PII filter blocks sensitive command before reaching relay
    const relayCountBeforePii = observedRelayPayloads.length;
    const piiARes = await post(mainBot.voucher, { op: "shell", params: { command: "echo SUPER_SECRET_A" } }, "cm_B");
    expect(piiARes.status).toBe(422);
    expect(await piiARes.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(observedRelayPayloads.length).toBe(relayCountBeforePii);

    // 7. Machine B target PII filter blocks sensitive file content before leaving Machine B
    piiB = makeBlockingPiiProxy("TARGET_SECRET_B");
    const secretFileB = path.join(dirB, "secret.txt");
    fs.writeFileSync(secretFileB, "token=TARGET_SECRET_B");
    const piiBRes = await post(mainBot.voucher, { op: "readFile", params: { path: secretFileB } }, "cm_B");
    expect(piiBRes.status).toBe(422);
    expect(await piiBRes.json()).toMatchObject({ code: "PII_BLOCKED" });
    piiB = undefined;

    // 8. Same physical host rejected 400 SAME_HOST_FORBIDDEN
    const sameHostRes = await post(mainBot.voucher, { op: "hostInfo" }, "cm_SAME");
    expect(sameHostRes.status).toBe(400);
    expect(await sameHostRes.json()).toMatchObject({ code: "SAME_HOST_FORBIDDEN" });

    // 9. Retired cross-machine clone endpoints return 400 unsupported_operation with computer exec hint
    const retiredClone = await fetch(`${proxy.url}${LOCAL_CLONES_PATH}?machine=cm_B`, {
      method: "GET",
      headers: { authorization: `Bearer ${mainBot.voucher}` },
    });
    expect(retiredClone.status).toBe(400);
    expect(await retiredClone.json()).toMatchObject({
      code: "unsupported_operation",
      hint: expect.stringContaining("computer exec --machine"),
    });

    const retiredChat = await fetch(`${proxy.url}${LOCAL_CLONES_PATH}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainBot.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.local/cm_B", content: { text: "hi" } }),
    });
    expect(retiredChat.status).toBe(400);
    expect(await retiredChat.json()).toMatchObject({ code: "unsupported_operation" });
  });

  it("supports CLI --machine validation, proxy dispatch, and standalone host ops", async () => {
    const seenUrls: string[] = [];
    const envWithProxy = {
      ALOOK_PROXY_URL: "http://127.0.0.1:9999",
      ALOOK_PROXY_TOKEN_FILE: (() => {
        const p = path.join(mkTmp(), "v.token");
        fs.writeFileSync(p, "vch_test");
        return p;
      })(),
    };
    const res = await dispatchComputerPayload(
      { op: "hostInfo" },
      {
        env: envWithProxy,
        fetchImpl: (async (url: string | URL) => {
          seenUrls.push(String(url));
          return new Response(JSON.stringify({ success: { platform: "linux" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
      },
      { machine: "cm_remote_9" },
    );
    expect(res).toEqual({ platform: "linux" });
    expect(seenUrls).toEqual(["http://127.0.0.1:9999/__alook/local/computer?machine=cm_remote_9"]);

    await expect(
      dispatchComputerPayload({ op: "hostInfo" }, { env: {} }, { machine: "bad_id" }),
    ).rejects.toMatchObject({ code: "invalid_machine" });

    await expect(
      dispatchComputerPayload({ op: "hostInfo" }, { env: {} }, { machine: "cm_remote_9" }),
    ).rejects.toThrow(/daemon proxy/);

    // Standalone hostInfo runs without touching GUI driver
    const standalone = await dispatchComputerPayload({ op: "hostInfo" }, { env: {} }) as Record<string, unknown>;
    expect(standalone.platform).toBe(process.platform);

    // Help text advertises --machine <cm_id> cleanly
    let help = "";
    const prog = new Command().exitOverride();
    registerComputerCommands(prog, process.stdin);
    prog.commands.find((c) => c.name() === "computer")?.configureOutput({ writeOut: (s) => { help += s; }, writeErr: (s) => { help += s; } });
    await expect(prog.parseAsync(["node", "alook", "computer", "-h"])).rejects.toThrow();
    expect(help).toContain("--machine cm_1234");
    expect(help).toContain("hostInfo");
  });

  it("covers host op validation errors, mixed host+GUI batches, standalone batches, and remote tunnel guardrails", async () => {
    const dir = mkTmp("alook-host-edges-");
    const filePath = path.join(dir, "a.txt");
    fs.writeFileSync(filePath, "abc");
    fs.writeFileSync(path.join(dir, "b.txt"), "def");

    // Validation and boundary cases across host ops
    await expect(executeHostComputerOp("hostInfo", "not-obj")).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("shell", { command: "" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("shell", { command: "x".repeat(70_000) })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("shell", { command: "echo hi", cwd: path.join(dir, "no-such-dir") })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("shell", { command: "echo hi", cwd: filePath })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("shell", { command: "echo hi", timeoutMs: 10 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("readFile", { path: path.join(dir, "missing") })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("readFile", { path: dir })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("readFile", { path: "" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("writeFile", { path: filePath, content: 123 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("writeFile", { path: filePath, content: "x".repeat(300_000) })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("writeFile", { path: filePath, content: "ok", mkdirp: "yes" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("writeFile", { path: dir, content: "ok" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("listDir", { path: path.join(dir, "missing") })).rejects.toMatchObject({ code: "invalid_argument" });
    expect(await executeHostComputerOp("listDir", { path: dir, maxEntries: 1 })).toMatchObject({ truncated: true });
    expect(await executeHostComputerOp("stat", { path: "~" })).toMatchObject({ exists: true, kind: "dir" });
    expect(await executeHostComputerOp("readFile", { path: filePath, offsetBytes: 99 })).toMatchObject({ bytesRead: 0, truncated: false });

    // Standalone mixed host + GUI batch (success + stop-on-error)
    const fakeDriver = () => Promise.resolve(createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" })));
    const okMixed = await dispatchComputerPayload(
      [{ op: "hostInfo" }, { op: "status" }],
      { env: {}, createDriver: fakeDriver },
    ) as { ok: boolean; completed: number; total: number };
    expect(okMixed).toMatchObject({ ok: true, completed: 2, total: 2 });

    await expect(
      dispatchComputerPayload([{ op: "hostInfo" }, { op: "unknownOp" }], { env: {}, createDriver: fakeDriver }),
    ).rejects.toMatchObject({ code: "unsupported_operation" });
    await expect(dispatchComputerPayload([], { env: {}, createDriver: fakeDriver })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      dispatchComputerPayload({ op: "readFile", params: { path: path.join(dir, "missing") } }, { env: {} }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Proxy mixed batch stop-on-error + invalid --machine + remote self-bot & unsupported payload guards
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: path.join(dir, "v") });
    const bot = broker.mint("bot_1", "l1", ["read", "send"], "crk_1");
    const proxy = await startCredentialProxy(broker, {
      computerDriverFactory: () => createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" })),
    });
    cleanups.push(() => proxy.close());

    const mixedFail = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bot.voucher}`, "content-type": "application/json" },
      body: JSON.stringify([{ op: "hostInfo" }, { op: "readFile", params: { path: path.join(dir, "nope") } }, { op: "status" }]),
    });
    expect(mixedFail.status).toBe(400);
    expect(await mixedFail.json()).toMatchObject({ details: { stoppedAt: 1, completed: 1, total: 3 } });

    const badMachine = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}?machine=bad_id`, {
      method: "POST",
      headers: { authorization: `Bearer ${bot.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "hostInfo" }),
    });
    expect(badMachine.status).toBe(400);
    expect(await badMachine.json()).toMatchObject({ code: "invalid_machine" });

    // Target daemon rejects self-hosted bot (400 SELF_MACHINE_FORBIDDEN) and legacy non-computer payloads (400 unsupported_operation)
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const pinStoreB = new PeerKeyPinStore();
    const replayGuardB = new TunnelReplayGuard();
    const ctrl = createLazyComputerDriverController();
    const { sealTunnelReq, openTunnelRes } = await import("../clones/e2ee.js");

    const selfAad = { src: "cm_A", dst: "cm_B", agentId: "bot_self", requestId: "req_self", kind: "rpc" as const };
    const { envelope: selfEnv } = sealTunnelReq(kA, kB.pubKeyB64Url, selfAad, { kind: "computer", payload: { op: "hostInfo" } });
    expect(
      await handleRemoteComputerTunnelReq(
        { type: "machine:tunnel_req", requestId: "req_self", kind: "rpc", agentId: "bot_self", sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: selfEnv },
        { selfMachineId: "cm_B", e2eeKey: kB, peerKeyPinStore: pinStoreB, replayGuard: replayGuardB, computerController: ctrl, hasLocalBot: (id) => id === "bot_self" },
      ),
    ).toMatchObject({ status: 400, code: "SELF_MACHINE_FORBIDDEN" });

    const legacyAad = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_legacy", kind: "rpc" as const };
    const { envelope: legacyEnv, resKey: legacyResKey } = sealTunnelReq(kA, kB.pubKeyB64Url, legacyAad, { method: "GET", pathname: "/__alook/local/clones" });
    const legacyRes = await handleRemoteComputerTunnelReq(
      { type: "machine:tunnel_req", requestId: "req_legacy", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: legacyEnv },
      { selfMachineId: "cm_B", e2eeKey: kB, peerKeyPinStore: pinStoreB, replayGuard: replayGuardB, computerController: ctrl, hasLocalBot: () => false },
    );
    expect(legacyRes.status).toBe(200);
    expect(openTunnelRes(legacyResKey, legacyAad, legacyRes.envelope!)).toMatchObject({
      status: 400,
      body: { code: "unsupported_operation" },
    });
  });
});

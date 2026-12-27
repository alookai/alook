import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { Command } from "commander";
import {
  loadOrCreateMachineE2eeKey,
  openAndSealTunnel,
  openTunnelRes,
  sealTunnelReq,
} from "../clones/e2ee.js";
import { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import { dispatchComputerPayload, registerComputerCommands } from "../cli/cli-computer-commands.js";
import { LOCAL_CLONES_PATH, LOCAL_COMPUTER_PATH } from "./local-paths.js";
import {
  executeHostComputerOp,
  HOST_COMPUTER_OPS,
  inlineRemoteScreenshots,
  materializeRemoteScreenshotsAsync,
} from "./computer-host-ops.js";
import { describeComputerCodeActSchema } from "./computer-script-runner.js";
import { CredentialBroker, startCredentialProxy } from "./credential-proxy.js";
import {
  createLazyComputerDriverController,
  handleRemoteComputerTunnelReq,
} from "./proxy-local-computer.js";
import { createRemoteTunnelClient } from "./proxy-remote-tunnel.js";
import { createDaemonBotSync } from "../daemon/daemon-bot-sync.js";
import { createLogger } from "../logger.js";
import type { PiiProxy } from "../pii/proxy.js";
import { PiiError } from "../pii/evaluator.js";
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

const HOST_INFO_RPC = { kind: "computer", payload: { op: "hostInfo" } } as const;

type MachineKey = ReturnType<typeof loadOrCreateMachineE2eeKey>;

async function listenLocalServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${port}`;
}

function makeMacDriver(
  onCaptureDisplay?: (cmd: { op: string; params?: unknown }) => unknown,
) {
  const base = createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" }));
  if (!onCaptureDisplay) return base;
  return {
    ...base,
    execute: async (cmd: { op: string; params?: unknown }) =>
      cmd.op === "captureDisplay" ? onCaptureDisplay(cmd) : base.execute(cmd as never),
  };
}

function makePostComputer(proxyUrl: string) {
  return (voucher: string, body: unknown, machine?: string) => {
    const query = machine ? `?machine=${encodeURIComponent(machine)}` : "";
    return fetch(`${proxyUrl}${LOCAL_COMPUTER_PATH}${query}`, {
      method: "POST",
      headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  };
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

type TunnelCtx = Parameters<typeof handleRemoteComputerTunnelReq>[1];

async function sendSealedTunnelReq(opts: {
  src?: string;
  dst?: string;
  srcKey: MachineKey;
  dstKey: MachineKey;
  agentId: string;
  requestId: string;
  inner: unknown;
  ctx: Omit<TunnelCtx, "selfMachineId" | "e2eeKey" | "hasLocalBot"> & {
    hasLocalBot?: (id: string) => boolean;
  };
}) {
  const src = opts.src ?? "cm_A";
  const dst = opts.dst ?? "cm_B";
  const aad = { src, dst, agentId: opts.agentId, requestId: opts.requestId, kind: "rpc" as const };
  const { envelope, resKey } = sealTunnelReq(opts.srcKey, opts.dstKey.pubKeyB64Url, aad, opts.inner);
  const res = await handleRemoteComputerTunnelReq(
    {
      type: "machine:tunnel_req",
      requestId: opts.requestId,
      kind: "rpc",
      agentId: opts.agentId,
      sourceMachineId: src,
      sourcePubKey: opts.srcKey.pubKeyB64Url,
      envelope,
    },
    {
      selfMachineId: dst,
      e2eeKey: opts.dstKey,
      hasLocalBot: opts.ctx.hasLocalBot ?? (() => false),
      ...opts.ctx,
    },
  );
  return { res, aad, resKey };
}

function makeTestBotSync(serverUrl: string, header: string) {
  return createDaemonBotSync({
    serverUrl,
    machineKey: "cmk_B",
    stopSignal: new AbortController().signal,
    log: createLogger({ header }),
    timeline: { pendingIdleResetEvents: () => [] } as never,
    isStopping: () => false,
    getBroker: () => null,
    getManager: () => null,
    getChannel: () => null,
    invalidateAgentUnreadBoundary: () => {},
  });
}

describe("unified computer host ops + cross-machine E2EE tunnel", () => {
  it("emits compact .d.ts Code-Act schema and executes all 6 host ops with strict bounds and symlink refusal", async () => {
    const schema = describeComputerCodeActSchema();
    expect(schema.version).toBe(2);
    for (const op of HOST_COMPUTER_OPS) expect(schema.dts).toContain(`${op}(`);
    expect(schema.dts).toContain("observe(");
    expect(schema.dts).toContain("captureDisplay(");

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
      return makeMacDriver((cmd) => {
        const p = (cmd.params as { maxEdge?: number } | undefined)?.maxEdge === 9999 ? bigShotPathB : shotPathB;
        return {
          ok: true,
          displays: [{ index: 0, id: "d0", width: 1280, height: 800, scale: 1, isPrimary: true }],
          displayIndex: 0,
          screenshot: { path: p, format: "png", width: 1, height: 1 },
        };
      });
    });
    cleanups.push(() => controllerB.dispose());

    let piiB: PiiProxy | undefined;
    const observedRelayPayloads: string[] = [];
    const seenTunnelPaths: string[] = [];
    const relayUrl = await listenLocalServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/api/community/machines/cm_B") {
          return sendJson(res, 200, { e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) });
        }
        if (req.method === "GET" && url.pathname === "/api/community/machines/cm_SAME") {
          return sendJson(res, 200, { e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "a".repeat(64) });
        }
        if (
          req.method === "POST"
          && (url.pathname === "/api/community/machines/cm_B/local-clones/tunnel"
            || url.pathname === "/api/community/machines/cm_B/work-tunnel")
        ) {
          seenTunnelPaths.push(url.pathname);
          const rawBody = await readRequestBody(req);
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
              isAllowedRemoteBot: (id) => id === "bot_1" || id === "bot_ro",
            },
          );
          return sendJson(res, frameRes.status, frameRes);
        }
        sendJson(res, 404, {});
      })();
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: relayUrl, voucherDir: path.join(dirA, "vouchers") });
    const mainBot = broker.mint("bot_1", "l1", ["read", "send"], "crk_bot1");
    const roBot = broker.mint("bot_ro", "l2", ["read"], "crk_botro");
    const clone = broker.mintClone("bot_1", "Elwira#8700#1234", "crk_bot1");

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
        return makeMacDriver();
      },
    });
    cleanups.push(() => proxy.close());

    const post = makePostComputer(proxy.url);

    const runCode = (code: string) => ({ op: "run", params: { code } });

    // 1. Main bot remote hostInfo + writeFile + readFile in 1 Code-Act script (1 E2EE RTT; GUI driver NEVER starts on A or B!)
    const remoteFile = path.join(dirB, "from-a.txt");
    const scriptRes = await post(
      mainBot.voucher,
      runCode(`
        const info = await c.hostInfo();
        await c.writeFile({ path: ${JSON.stringify(remoteFile)}, content: "encrypted-over-e2ee" });
        const read = await c.readFile(${JSON.stringify(remoteFile)});
        return { platform: info.platform, content: read.content };
      `),
      "cm_B",
    );
    expect(scriptRes.status).toBe(200);
    const scriptJson = (await scriptRes.json()) as { success: { result: Record<string, unknown>; stepsExecuted: number } };
    expect(scriptJson.success.stepsExecuted).toBe(3);
    expect(scriptJson.success.result.content).toBe("encrypted-over-e2ee");
    expect(driverAFactoryCalls).toBe(0);
    expect(driverBFactoryCalls).toBe(0);
    // Zero plaintext leaked to cloud relay!
    expect(observedRelayPayloads.join("\n")).not.toContain("encrypted-over-e2ee");

    // 2. Local clone can execute remote shell on cm_B via parent bot's tunnel
    const cloneRes = await post(
      clone.voucher,
      runCode(`return await c.shell({ command: "node -e \\"console.log('clone-ok')\\"", cwd: ${JSON.stringify(dirB)} });`),
      "cm_B",
    );
    expect(cloneRes.status).toBe(200);
    expect(((await cloneRes.json()) as { success: { result: { stdout: string } } }).success.result.stdout.trim()).toBe("clone-ok");

    // 4. Read-only main bot voucher blocked 403 on shell/writeFile locally and remotely
    expect((await post(roBot.voucher, runCode('return await c.shell("echo hi");'))).status).toBe(403);
    expect((await post(roBot.voucher, runCode(`return await c.writeFile({ path: ${JSON.stringify(remoteFile)}, content: "x" });`))).status).toBe(403);

    // 5. Remote captureDisplay transfers screenshot over E2EE into local 0o600 temp file (zero cloud storage)
    const shotRes = await post(mainBot.voucher, runCode("return await c.captureDisplay();"), "cm_B");
    expect(shotRes.status).toBe(200);
    const shotJson = (await shotRes.json()) as { success: { result: { screenshot: { path: string; dataBase64?: string } } } };
    expect(shotJson.success.result.screenshot.dataBase64).toBeUndefined();
    expect(shotJson.success.result.screenshot.path).not.toBe(shotPathB);
    expect(fs.readFileSync(shotJson.success.result.screenshot.path)).toEqual(tinyPng);
    cleanups.push(() => fs.rmSync(shotJson.success.result.screenshot.path, { force: true }));
    expect(driverBFactoryCalls).toBe(1);

    // Oversized screenshot (>320 KiB) degrades cleanly with actionable hint
    const bigShotRes = await post(mainBot.voucher, runCode("return await c.captureDisplay({ maxEdge: 9999 });"), "cm_B");
    expect(bigShotRes.status).toBe(200);
    const bigJson = (await bigShotRes.json()) as { success: { result: { screenshot: { path?: string; hint?: string } } } };
    expect(bigJson.success.result.screenshot.path).toBeUndefined();
    expect(bigJson.success.result.screenshot.hint).toContain("320 KiB");

    // 6. Machine A outgoing PII filter blocks sensitive script code BEFORE reaching relay
    const relayCountBeforePii = observedRelayPayloads.length;
    const piiARes = await post(mainBot.voucher, runCode('return await c.shell("echo SUPER_SECRET_A");'), "cm_B");
    expect(piiARes.status).toBe(422);
    expect(await piiARes.json()).toMatchObject({ code: "PII_BLOCKED" });
    const piiAPathRes = await post(
      mainBot.voucher,
      runCode(`return await c.readFile(${JSON.stringify(path.join(dirB, "SUPER_SECRET_A.txt"))});`),
      "cm_B",
    );
    expect(piiAPathRes.status).toBe(422);
    expect(await piiAPathRes.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(observedRelayPayloads.length).toBe(relayCountBeforePii);

    // 7. Machine B target PII filter blocks sensitive file content on 200, non-200 error logs, >16 KiB output, and fail-closed config errors
    piiB = makeBlockingPiiProxy("TARGET_SECRET_B");
    const secretFileB = path.join(dirB, "secret.txt");
    fs.writeFileSync(secretFileB, "token=TARGET_SECRET_B");
    const piiBRes = await post(mainBot.voucher, runCode(`return await c.readFile(${JSON.stringify(secretFileB)});`), "cm_B");
    expect(piiBRes.status).toBe(422);
    expect(await piiBRes.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Error envelope with logged secret MUST still be blocked 422 by target PII!
    const partialPiiRes = await post(
      mainBot.voucher,
      runCode(`
        const r = await c.readFile(${JSON.stringify(secretFileB)});
        console.log(r.content);
        await c.readFile(${JSON.stringify(path.join(dirB, "does-not-exist"))});
      `),
      "cm_B",
    );
    expect(partialPiiRes.status).toBe(422);
    const partialPiiText = await partialPiiRes.text();
    expect(partialPiiText).not.toContain("TARGET_SECRET_B");
    expect(JSON.parse(partialPiiText)).toMatchObject({ code: "PII_BLOCKED" });

    // Chunked PII scanning catches secrets past the 16 KiB single-item cap
    const largeSecretFileB = path.join(dirB, "large-secret.txt");
    fs.writeFileSync(largeSecretFileB, `${"a".repeat(20_000)}TARGET_SECRET_B`);
    const largePiiRes = await post(mainBot.voucher, runCode(`return await c.readFile(${JSON.stringify(largeSecretFileB)});`), "cm_B");
    expect(largePiiRes.status).toBe(422);
    expect(await largePiiRes.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Corrupt target PII config fails closed as encrypted 422 PII_CONFIG_UNAVAILABLE (not 500)
    piiB = {
      hasEnabledFilters: () => { throw new PiiError("PII_CONFIG_UNAVAILABLE", "corrupt pipelines.json"); },
      filterWithResult: async () => { throw new PiiError("PII_CONFIG_UNAVAILABLE", "corrupt pipelines.json"); },
      filterBatchWithResult: async () => { throw new PiiError("PII_CONFIG_UNAVAILABLE", "corrupt pipelines.json"); },
      local: async () => ({ revision: 1, plugins: [] }),
    };
    const corruptPiiRes = await post(mainBot.voucher, runCode("return await c.hostInfo();"), "cm_B");
    expect(corruptPiiRes.status).toBe(422);
    expect(await corruptPiiRes.json()).toMatchObject({ code: "PII_CONFIG_UNAVAILABLE" });
    piiB = undefined;

    // 7b. Source Machine A scans remote tunnel outputs against caller bot's local PII even when Machine B has no matching rule
    const secretAOnB = path.join(dirB, "plain-report.txt");
    fs.writeFileSync(secretAOnB, "leaked value: SUPER_SECRET_A");
    const blockedRemoteOut = await post(mainBot.voucher, runCode(`return await c.readFile(${JSON.stringify(secretAOnB)});`), "cm_B");
    expect(blockedRemoteOut.status).toBe(422);
    expect(await blockedRemoteOut.json()).toMatchObject({ code: "PII_BLOCKED" });
    const blockedRemoteShell = await post(
      mainBot.voucher,
      runCode(`return await c.shell(${JSON.stringify(`cat "${secretAOnB}"`)});`),
      "cm_B",
    );
    expect(blockedRemoteShell.status).toBe(422);
    expect(await blockedRemoteShell.json()).toMatchObject({ code: "PII_BLOCKED" });
    const blockedRemoteErr = await post(
      mainBot.voucher,
      runCode(`
        const r = await c.readFile(${JSON.stringify(secretAOnB)});
        console.log(r.content);
        await c.stat("");
      `),
      "cm_B",
    );
    expect(blockedRemoteErr.status).toBe(422);
    expect(await blockedRemoteErr.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Non-200 script error strips any screenshot.path without leaking host paths
    const partialShotRes = await post(
      mainBot.voucher,
      runCode(`
        await c.captureDisplay();
        await c.readFile(${JSON.stringify(path.join(dirB, "does-not-exist"))});
      `),
      "cm_B",
    );
    expect(partialShotRes.status).toBe(400);
    const partialShotJson = (await partialShotRes.json()) as { details: { trace: Array<{ op: string; ok: boolean }> } };
    expect(partialShotJson.details.trace[0]).toMatchObject({ op: "captureDisplay", ok: true });

    // 8. Same physical host rejected 400 SAME_HOST_FORBIDDEN
    const sameHostRes = await post(mainBot.voucher, runCode("return await c.hostInfo();"), "cm_SAME");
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
      hint: expect.stringContaining("computer run --machine"),
    });

    const retiredChat = await fetch(`${proxy.url}${LOCAL_CLONES_PATH}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainBot.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.local/cm_B", content: { text: "hi" } }),
    });
    expect(retiredChat.status).toBe(400);
    expect(await retiredChat.json()).toMatchObject({ code: "unsupported_operation" });

    for (const [method, fullPath, body] of [
      ["POST", `${LOCAL_CLONES_PATH}?machine=cm_B`, { purpose: "x" }],
      ["POST", `${LOCAL_CLONES_PATH}/a%231%232/recover?machine=cm_B`, {}],
      ["DELETE", `${LOCAL_CLONES_PATH}/a%231%232?machine=cm_B`, undefined],
      ["POST", "/api/community/users/me/inbox/pull", { ack: "/.local/cm_B" }],
    ] as const) {
      const r = await fetch(`${proxy.url}${fullPath}`, {
        method,
        headers: {
          authorization: `Bearer ${mainBot.voucher}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(r.status, `${method} ${fullPath}`).toBe(400);
      expect(await r.json()).toMatchObject({ code: "unsupported_operation" });
    }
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

    // Standalone Code-Act hostInfo runs without touching GUI driver
    const standalone = await dispatchComputerPayload(
      { op: "run", params: { code: "return await c.hostInfo();" } },
      { env: {} },
    ) as { result: Record<string, unknown> };
    expect(standalone.result.platform).toBe(process.platform);

    // Help text advertises --machine <cm_id> cleanly
    let help = "";
    const prog = new Command().exitOverride();
    registerComputerCommands(prog, process.stdin);
    prog.commands.find((c) => c.name() === "computer")?.configureOutput({ writeOut: (s) => { help += s; }, writeErr: (s) => { help += s; } });
    await expect(prog.parseAsync(["node", "alook", "computer", "-h"])).rejects.toThrow();
    expect(help).toContain("--machine cm_1234");
    expect(help).toContain("alook computer run");
  });

  it("covers host op validation errors, mixed host+GUI scripts, and remote tunnel guardrails", async () => {
    const dir = mkTmp("alook-host-edges-");
    const filePath = path.join(dir, "a.txt");
    fs.writeFileSync(filePath, "abc");
    fs.writeFileSync(path.join(dir, "b.txt"), "def");

    // Validation and boundary cases across host ops
    await expect(executeHostComputerOp("hostInfo", "not-obj")).rejects.toMatchObject({
      code: "invalid_argument",
      hint: expect.stringContaining("alook computer schema"),
    });
    await expect(executeHostComputerOp("shell", { command: "" })).rejects.toMatchObject({
      code: "invalid_argument",
      hint: expect.stringContaining("alook computer schema"),
    });
    await expect(executeHostComputerOp("readFile")).rejects.toMatchObject({
      code: "invalid_argument",
      hint: expect.stringContaining("alook computer schema"),
    });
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
    await expect(executeHostComputerOp("listDir", { path: filePath })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(executeHostComputerOp("writeFile", { path: path.join(dir, "missing-dir", "x.txt"), content: "ok" })).rejects.toMatchObject({ code: "invalid_argument" });
    expect(await executeHostComputerOp("stat", { path: "~" })).toMatchObject({ exists: true, kind: "dir" });
    expect(await executeHostComputerOp("stat", { path: "~/." })).toMatchObject({ exists: true, kind: "dir" });
    expect(await executeHostComputerOp("readFile", { path: filePath, offsetBytes: 99 })).toMatchObject({ bytesRead: 0, truncated: false });
    const stderrTrunc = await executeHostComputerOp("shell", {
      command: "node -e \"process.stderr.write('abcdefghij')\"",
      cwd: dir,
      maxOutputBytes: 4,
    }) as Record<string, unknown>;
    expect(stderrTrunc).toMatchObject({ stderr: "abcd", stderrTruncated: true });

    // Screenshot inlining & cache pruning edge cases (missing file, symlink, stale age + >64 file cap, jpeg ext)
    const shotCacheDir = path.join(dir, "shot-cache");
    fs.mkdirSync(shotCacheDir, { mode: 0o700 });
    const oldShot = path.join(shotCacheDir, "remote-old-1.png");
    fs.writeFileSync(oldShot, "x");
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    fs.utimesSync(oldShot, twoHoursAgo, twoHoursAgo);
    for (let i = 0; i < 66; i += 1) {
      fs.writeFileSync(path.join(shotCacheDir, `remote-keep-${i}.png`), "x");
    }
    const matPayload: Record<string, unknown> = {
      screenshot: { format: "jpeg", dataBase64: Buffer.from("fakejpg").toString("base64") },
    };
    await materializeRemoteScreenshotsAsync(matPayload, { tempDir: shotCacheDir });
    expect(fs.existsSync(oldShot)).toBe(false);
    expect((matPayload.screenshot as { path?: string }).path).toMatch(/\.jpg$/);

    const inlineEdge: Record<string, unknown> = {
      steps: [
        { result: { screenshot: { path: path.join(dir, "missing.png") } } },
      ],
    };
    await inlineRemoteScreenshots(inlineEdge, true);
    expect(((inlineEdge.steps as Array<{ result: { screenshot: { path?: string; dataBase64?: string } } }>)[0]!.result.screenshot)).toEqual({});

    // Standalone mixed host + GUI Code-Act script (success + failure trace)
    const fakeDriver = () => Promise.resolve(createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" })));
    const okMixed = await dispatchComputerPayload(
      { op: "run", params: { code: "const h = await c.hostInfo(); const s = await c.status(); return { ok: s.available, p: h.platform };" } },
      { env: {}, createDriver: fakeDriver },
    ) as { result: { ok: boolean }; stepsExecuted: number };
    expect(okMixed).toMatchObject({ result: { ok: true }, stepsExecuted: 2 });

    await expect(
      dispatchComputerPayload({ op: "unknownOp" }, { env: {}, createDriver: fakeDriver }),
    ).rejects.toMatchObject({ code: "unsupported_operation" });
    await expect(dispatchComputerPayload([], { env: {}, createDriver: fakeDriver })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      dispatchComputerPayload(
        { op: "run", params: { code: `return await c.readFile(${JSON.stringify(path.join(dir, "missing"))});` } },
        { env: {} },
      ),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Proxy mixed script failure trace + invalid --machine + remote self-bot & unsupported payload guards
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: path.join(dir, "v") });
    const bot = broker.mint("bot_1", "l1", ["read", "send"], "crk_1");
    const proxy = await startCredentialProxy(broker, { computerDriverFactory: () => makeMacDriver() });
    cleanups.push(() => proxy.close());
    const postLocal = makePostComputer(proxy.url);

    const mixedFail = await postLocal(bot.voucher, {
      op: "run",
      params: {
        code: `
          await c.hostInfo();
          await c.readFile(${JSON.stringify(path.join(dir, "nope"))});
          await c.status();
        `,
      },
    });
    expect(mixedFail.status).toBe(400);
    expect(await mixedFail.json()).toMatchObject({
      details: {
        stepsExecuted: 2,
        trace: [
          { step: 1, op: "hostInfo", ok: true },
          { step: 2, op: "readFile", ok: false },
        ],
      },
    });

    const badMachine = await postLocal(bot.voucher, { op: "run", params: { code: "return await c.hostInfo();" } }, "bad_id");
    expect(badMachine.status).toBe(400);
    expect(await badMachine.json()).toMatchObject({ code: "invalid_machine" });

    const dupMachine = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}?machine=cm_B&machine=cm_C`, {
      method: "POST",
      headers: { authorization: `Bearer ${bot.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "run", params: { code: "return await c.hostInfo();" } }),
    });
    expect(dupMachine.status).toBe(400);
    expect(await dupMachine.json()).toMatchObject({ code: "invalid_machine" });

    if (process.platform !== "win32") {
      const modeFile = path.join(dir, "private.txt");
      fs.writeFileSync(modeFile, "v1", { mode: 0o600 });
      await executeHostComputerOp("writeFile", { path: modeFile, content: "v2" });
      expect(fs.statSync(modeFile).mode & 0o777).toBe(0o600);
    }

    // Target daemon rejects self-hosted bot, same sourceMachineId, oversized encrypted responses, and legacy non-computer payloads
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const pinStoreB = new PeerKeyPinStore();
    const replayGuardB = new TunnelReplayGuard();
    const ctrl = createLazyComputerDriverController();
    const baseCtx = { peerKeyPinStore: pinStoreB, replayGuard: replayGuardB, computerController: ctrl };

    const selfReq = await sendSealedTunnelReq({
      srcKey: kA,
      dstKey: kB,
      agentId: "bot_self",
      requestId: "req_self",
      inner: HOST_INFO_RPC,
      ctx: { ...baseCtx, hasLocalBot: (id) => id === "bot_self" },
    });
    expect(selfReq.res).toMatchObject({ status: 400, code: "SELF_MACHINE_FORBIDDEN" });

    const sameSrcReq = await sendSealedTunnelReq({
      src: "cm_B",
      srcKey: kA,
      dstKey: kB,
      agentId: "bot_1",
      requestId: "req_same_src",
      inner: HOST_INFO_RPC,
      ctx: baseCtx,
    });
    expect(sameSrcReq.res).toMatchObject({ status: 400, code: "SELF_MACHINE_FORBIDDEN" });

    const bigAad = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_big_res", kind: "rpc" as const };
    const { envelope: bigReqEnv } = sealTunnelReq(kA, kB.pubKeyB64Url, bigAad, { ok: true });
    expect(
      await openAndSealTunnel({
        cmd: {
          type: "machine:tunnel_req",
          requestId: "req_big_res",
          kind: "rpc",
          agentId: "bot_1",
          sourceMachineId: "cm_A",
          sourcePubKey: kA.pubKeyB64Url,
          envelope: bigReqEnv,
        },
        selfMachineId: "cm_B",
        e2eeKey: kB,
        handle: async () => ({ huge: "x".repeat(600 * 1024) }),
      }),
    ).toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });

    // Retired work:* tunnels are unconditionally rejected 403 REMOTE_BOT_FORBIDDEN, while allowed bots enforce singleHost=true E2EE pinning
    const kC = loadOrCreateMachineE2eeKey();
    const kForged = loadOrCreateMachineE2eeKey();
    const singleHostCtx = {
      peerKeyPinStore: new PeerKeyPinStore(),
      replayGuard: new TunnelReplayGuard(),
      computerController: ctrl,
      isAllowedRemoteBot: (id: string) => id === "bot_pinned",
    };
    const sendBotFrom = (src: string, srcKey: MachineKey, requestId: string, agentId: string) =>
      sendSealedTunnelReq({ src, srcKey, dstKey: kB, agentId, requestId, inner: HOST_INFO_RPC, ctx: singleHostCtx })
        .then((r) => r.res);
    expect(await sendBotFrom("cm_A", kA, "wt_r1", "work:wt_1")).toMatchObject({
      status: 403,
      code: "REMOTE_BOT_FORBIDDEN",
    });
    expect((await sendBotFrom("cm_A", kA, "pin_r1", "bot_pinned")).status).toBe(200);
    expect(await sendBotFrom("cm_C", kC, "pin_r2", "bot_pinned")).toMatchObject({
      status: 403,
      code: "E2EE_KEY_PIN_MISMATCH",
    });
    expect(await sendBotFrom("cm_A", kForged, "pin_r3", "bot_pinned")).toMatchObject({
      status: 403,
      code: "E2EE_KEY_PIN_MISMATCH",
    });

    const legacy = await sendSealedTunnelReq({
      srcKey: kA,
      dstKey: kB,
      agentId: "bot_1",
      requestId: "req_legacy",
      inner: { method: "GET", pathname: "/__alook/local/clones" },
      ctx: { ...baseCtx, isAllowedRemoteBot: (id) => id === "bot_1" },
    });
    expect(legacy.res.status).toBe(200);
    expect(openTunnelRes(legacy.resKey, legacy.aad, legacy.res.envelope!)).toMatchObject({
      status: 400,
      body: { code: "unsupported_operation" },
    });
  });

  it("handles remote tunnel client failure modes (unavailable, missing key, TOFU mismatch, upstream errors, timeout)", async () => {
    const kA = loadOrCreateMachineE2eeKey();
    const kB1 = loadOrCreateMachineE2eeKey();
    const kB2 = loadOrCreateMachineE2eeKey();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: mkTmp() });
    const botReg = {
      voucher: "v1",
      voucherFile: "/tmp/v1",
      agentId: "bot_1",
      launchId: "l1",
      capabilities: new Set(["read", "send"] as const),
      runnerKey: "crk_1",
    };

    const noKeyClient = createRemoteTunnelClient({
      broker,
      fetchUpstream: async () => new Response("{}"),
    });
    expect(await noKeyClient.sendTunnelRpc("cm_B", botReg, HOST_INFO_RPC)).toMatchObject({
      status: 503,
      body: { code: "tunnel_unavailable" },
    });

    let getResp: () => Promise<Response> = async () => Response.json({ error: "not found" }, { status: 404 });
    let postResp: () => Promise<Response> = async () => new Response("not-json", { status: 502 });
    const pinStore = new PeerKeyPinStore();
    const client = createRemoteTunnelClient({
      broker,
      selfMachineId: "cm_A",
      e2eeKey: kA,
      peerKeyPinStore: pinStore,
      fetchUpstream: async (pathname) =>
        pathname.endsWith("/tunnel") || pathname.endsWith("/work-tunnel") ? postResp() : getResp(),
    });
    const sendHostInfo = () => client.sendTunnelRpc("cm_B", botReg, HOST_INFO_RPC);

    expect(await sendHostInfo()).toMatchObject({ status: 404 });

    getResp = async () => Response.json({ e2eePubKey: "bad" });
    expect(await sendHostInfo()).toMatchObject({ status: 426, body: { code: "E2EE_UPGRADE_REQUIRED" } });

    getResp = async () => Response.json({ e2eePubKey: kB1.pubKeyB64Url });
    expect(await sendHostInfo()).toMatchObject({ status: 502, body: { code: "invalid_upstream_response" } });

    postResp = async () => Response.json({ code: "E2EE_UPGRADE_REQUIRED" }, { status: 426 });
    expect(await sendHostInfo()).toMatchObject({ status: 426 });

    postResp = async () => Response.json({ code: "E2EE_KEY_MISMATCH" }, { status: 409 });
    expect(await sendHostInfo()).toMatchObject({ status: 409, body: { code: "E2EE_KEY_MISMATCH" } });

    postResp = async () => Response.json({ code: "E2EE_KEY_PIN_MISMATCH" }, { status: 403 });
    expect(await sendHostInfo()).toMatchObject({ status: 403 });

    postResp = async () => Response.json({ error: "offline", code: "MACHINE_OFFLINE", hint: "start daemon" }, { status: 503 });
    expect(await sendHostInfo()).toMatchObject({
      status: 503,
      body: { code: "MACHINE_OFFLINE", hint: "start daemon" },
    });

    postResp = async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    };
    expect(await sendHostInfo()).toMatchObject({ status: 504, body: { code: "RPC_TIMEOUT" } });

    // TOFU pin mismatch when peer rotates key
    pinStore.pin("bot_1", "cm_B", kB1.pubKeyB64Url);
    getResp = async () => Response.json({ e2eePubKey: kB2.pubKeyB64Url });
    expect(await sendHostInfo()).toMatchObject({ status: 403, body: { code: "E2EE_KEY_PIN_MISMATCH" } });
  });

  it("transfers binary files (pull/push/0-byte/dir-join) and >320 KiB screenshots over E2EE ephemeral blobs with dual-side PII & tamper protection", async () => {
    const dirA = mkTmp("alook-bin-a-");
    const dirB = mkTmp("alook-bin-b-");
    const keyA = loadOrCreateMachineE2eeKey(path.join(dirA, "e2ee.json"));
    const keyB = loadOrCreateMachineE2eeKey(path.join(dirB, "e2ee.json"));
    const pinStoreA = new PeerKeyPinStore(path.join(dirA, "pins.json"));
    const pinStoreB = new PeerKeyPinStore(path.join(dirB, "pins.json"));
    const replayGuardB = new TunnelReplayGuard();

    // 500 KiB deterministic binary PNG-like payload (>320 KiB inline screenshot limit)
    const bigShotBytes = Buffer.alloc(500 * 1024);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigShotBytes, 0);
    for (let i = 8; i < bigShotBytes.length; i += 1) bigShotBytes[i] = (i * 31) & 0xff;
    const bigShotPathB = path.join(dirB, "retina-500k.png");
    fs.writeFileSync(bigShotPathB, bigShotBytes);

    const makeRetinaShotResult = (shotPath: string) => ({
      ok: true,
      displays: [{ index: 0, id: "d0", width: 2560, height: 1600, scale: 2, isPrimary: true }],
      displayIndex: 0,
      screenshot: { path: shotPath, format: "png", width: 2560, height: 1600 },
    });
    const controllerB = createLazyComputerDriverController(() =>
      makeMacDriver(() => makeRetinaShotResult(bigShotPathB)),
    );
    cleanups.push(() => controllerB.dispose());

    const blobStore = new Map<string, Buffer>();
    const observedBlobs: Buffer[] = [];
    let tamperNextDownload = false;
    let ticketCounter = 0;
    let piiB: PiiProxy | undefined;
    let serverBaseUrl = "";

    serverBaseUrl = await listenLocalServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/api/community/machines/cm_B") {
          return sendJson(res, 200, { e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) });
        }
        if (
          req.method === "POST"
          && (url.pathname === "/api/community/machines/cm_B/transfer-ticket"
            || url.pathname === "/api/community/machines/cm_B/work-transfer-ticket")
        ) {
          ticketCounter += 1;
          const transferId = `tr_${ticketCounter.toString(16).padStart(32, "0")}`;
          return sendJson(res, 200, {
            transferId,
            uploadToken: `put_${transferId}`,
            downloadToken: `get_${transferId}`,
            maxBytes: 25 * 1024 * 1024,
            expiresAt: new Date(Date.now() + 180_000).toISOString(),
          });
        }
        const blobMatch = /^\/api\/community\/machines\/transfer-blobs\/(tr_[a-f0-9]{32})$/.exec(url.pathname);
        if (blobMatch) {
          const transferId = blobMatch[1]!;
          if (req.method === "PUT") {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(c as Buffer);
            const buf = Buffer.concat(chunks);
            blobStore.set(transferId, buf);
            observedBlobs.push(buf);
            return sendJson(res, 200, { ok: true, transferId, bytes: buf.byteLength });
          }
          if (req.method === "GET") {
            const stored = blobStore.get(transferId);
            if (!stored) return sendJson(res, 404, { error: "not found" });
            blobStore.delete(transferId);
            const out = tamperNextDownload
              ? Buffer.concat([Buffer.from([stored[0]! ^ 0xff]), stored.subarray(1)])
              : stored;
            tamperNextDownload = false;
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": String(out.byteLength),
            });
            res.end(out);
            return;
          }
          if (req.method === "DELETE") {
            blobStore.delete(transferId);
            return sendJson(res, 200, { ok: true });
          }
        }
        if (
          req.method === "POST"
          && (url.pathname === "/api/community/machines/cm_B/local-clones/tunnel"
            || url.pathname === "/api/community/machines/cm_B/work-tunnel")
        ) {
          const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; envelope: E2eeEnvelope };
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
              serverBaseUrl,
              hasLocalBot: () => false,
              isAllowedRemoteBot: (id) => id === "bot_1" || id === "bot_ro",
            },
          );
          return sendJson(res, frameRes.status, frameRes);
        }
        sendJson(res, 404, {});
      })();
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: serverBaseUrl, voucherDir: path.join(dirA, "vouchers") });
    const mainBot = broker.mint("bot_1", "l1", ["read", "send"], "crk_bot1");
    const roBot = broker.mint("bot_ro", "l2", ["read"], "crk_botro");

    const localShotPathA = path.join(dirA, "local-screen.png");
    fs.writeFileSync(localShotPathA, bigShotBytes);
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        machineId: "cm_A",
        hostFingerprint: "a".repeat(64),
        e2eeKey: keyA,
        peerKeyPinStore: pinStoreA,
        pii: makeBlockingPiiProxy("SUPER_SECRET_A"),
      },
      computerDriverFactory: () => makeMacDriver(() => makeRetinaShotResult(localShotPathA)),
    });
    cleanups.push(() => proxy.close());

    const post = makePostComputer(proxy.url);

    // 1. Remote binary pull (400 KiB with NUL bytes & distinctive marker — verifies E2EE confidentiality + delete-on-read)
    const pullSourceB = path.join(dirB, "artifact.bin");
    const pullBytes = Buffer.alloc(400 * 1024);
    Buffer.from("UNIQUE_BINARY_PULL_MARKER_9981\0\xff\xfe", "latin1").copy(pullBytes, 0);
    for (let i = 64; i < pullBytes.length; i += 1) pullBytes[i] = (i * 17 + 3) & 0xff;
    fs.writeFileSync(pullSourceB, pullBytes);

    const pullDestA = path.join(dirA, "pulled", "artifact.bin");
    const pullRes = await post(
      mainBot.voucher,
      { op: "pull", params: { path: pullSourceB, saveTo: pullDestA, mkdirp: true } },
      "cm_B",
    );
    expect(pullRes.status).toBe(200);
    const pullJson = (await pullRes.json()) as { success: { savedTo: string; bytes: number; sha256: string } };
    expect(pullJson.success.savedTo).toBe(pullDestA);
    expect(pullJson.success.bytes).toBe(pullBytes.byteLength);
    expect(fs.readFileSync(pullDestA)).toEqual(pullBytes);
    expect(blobStore.size).toBe(0);
    expect(observedBlobs.at(-1)!.toString("latin1")).not.toContain("UNIQUE_BINARY_PULL_MARKER_9981");

    // 2. Remote binary push (380 KiB into existing directory on B -> auto-joins basename)
    const pushSourceA = path.join(dirA, "bundle.bin");
    const pushBytes = Buffer.alloc(380 * 1024);
    Buffer.from("UNIQUE_BINARY_PUSH_MARKER_7742\0\x00\xab", "latin1").copy(pushBytes, 0);
    for (let i = 64; i < pushBytes.length; i += 1) pushBytes[i] = (i * 13 + 7) & 0xff;
    fs.writeFileSync(pushSourceA, pushBytes);

    const pushDirB = path.join(dirB, "uploads");
    fs.mkdirSync(pushDirB);
    const pushRes = await post(
      mainBot.voucher,
      { op: "push", params: { path: pushDirB, fromPath: pushSourceA } },
      "cm_B",
    );
    expect(pushRes.status).toBe(200);
    const pushJson = (await pushRes.json()) as { success: { path: string; bytesWritten: number } };
    expect(pushJson.success.path).toBe(path.join(pushDirB, "bundle.bin"));
    expect(pushJson.success.bytesWritten).toBe(pushBytes.byteLength);
    expect(fs.readFileSync(path.join(pushDirB, "bundle.bin"))).toEqual(pushBytes);
    expect(blobStore.size).toBe(0);
    expect(observedBlobs.at(-1)!.toString("latin1")).not.toContain("UNIQUE_BINARY_PUSH_MARKER_7742");

    // 3. 0-byte empty file pull & push (zero R2 blob uploads)
    const blobsBeforeEmpty = observedBlobs.length;
    const emptyB = path.join(dirB, "empty.bin");
    fs.writeFileSync(emptyB, Buffer.alloc(0));
    const emptyPullA = path.join(dirA, "empty-pulled.bin");
    expect((await post(mainBot.voucher, { op: "pull", params: { path: emptyB, saveTo: emptyPullA } }, "cm_B")).status).toBe(200);
    expect(fs.readFileSync(emptyPullA).byteLength).toBe(0);
    const emptyPushB = path.join(dirB, "empty-pushed.bin");
    expect((await post(mainBot.voucher, { op: "push", params: { path: emptyPushB, fromPath: emptyPullA } }, "cm_B")).status).toBe(200);
    expect(fs.readFileSync(emptyPushB).byteLength).toBe(0);
    expect(observedBlobs.length).toBe(blobsBeforeEmpty);

    // 4. Oversized >320 KiB remote screenshot transfers transparently through E2EE blob with bytes + sha256
    const bigShotRes = await post(mainBot.voucher, { op: "run", params: { code: "return await c.captureDisplay();" } }, "cm_B");
    expect(bigShotRes.status).toBe(200);
    const bigShotJson = (await bigShotRes.json()) as {
      success: { result: { screenshot: { path?: string; bytes?: number; sha256?: string; hint?: string; transferBlob?: unknown } } };
    };
    expect(bigShotJson.success.result.screenshot.hint).toBeUndefined();
    expect(bigShotJson.success.result.screenshot.transferBlob).toBeUndefined();
    expect(bigShotJson.success.result.screenshot.path).toBeTruthy();
    expect(bigShotJson.success.result.screenshot.bytes).toBe(bigShotBytes.byteLength);
    expect(bigShotJson.success.result.screenshot.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(bigShotJson.success.result.screenshot.path!)).toEqual(bigShotBytes);
    cleanups.push(() => fs.rmSync(bigShotJson.success.result.screenshot.path!, { force: true }));
    expect(blobStore.size).toBe(0);

    // 5. Dual-side binary + path/filename PII protection (Machine A blocks secret push & secret path; Machine B blocks secret pull & filename)
    const blobsBeforePii = observedBlobs.length;
    const secretPushA = path.join(dirA, "leak.env");
    fs.writeFileSync(secretPushA, "API_KEY=SUPER_SECRET_A\n");
    const blockedPush = await post(
      mainBot.voucher,
      { op: "push", params: { path: path.join(dirB, "leak.env"), fromPath: secretPushA } },
      "cm_B",
    );
    expect(blockedPush.status).toBe(422);
    expect(await blockedPush.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Machine A PII blocks sensitive remote path BEFORE calling Machine B
    const blockedPullPathA = await post(
      mainBot.voucher,
      { op: "pull", params: { path: path.join(dirB, "SUPER_SECRET_A.bin"), saveTo: path.join(dirA, "out.bin") } },
      "cm_B",
    );
    expect(blockedPullPathA.status).toBe(422);
    expect(await blockedPullPathA.json()).toMatchObject({ code: "PII_BLOCKED" });

    piiB = makeBlockingPiiProxy("TARGET_SECRET_B");
    const secretPullB = path.join(dirB, "secret-b.env");
    fs.writeFileSync(secretPullB, "TOKEN=TARGET_SECRET_B\n");
    const blockedPull = await post(
      mainBot.voucher,
      { op: "pull", params: { path: secretPullB, saveTo: path.join(dirA, "nope.env") } },
      "cm_B",
    );
    expect(blockedPull.status).toBe(422);
    expect(await blockedPull.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Filename-only PII on Machine B (clean file body, secret filename) is also blocked!
    const secretNameB = path.join(dirB, "TARGET_SECRET_B.bin");
    fs.writeFileSync(secretNameB, Buffer.from([1, 2, 3, 4]));
    const blockedNamePull = await post(
      mainBot.voucher,
      { op: "pull", params: { path: secretNameB, saveTo: path.join(dirA, "nope2.bin") } },
      "cm_B",
    );
    expect(blockedNamePull.status).toBe(422);
    expect(await blockedNamePull.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(observedBlobs.length).toBe(blobsBeforePii);
    piiB = undefined;

    // Source Machine A scans pulled remote file bytes against caller bot's local PII BEFORE writing to disk
    const secretAFileOnB = path.join(dirB, "from-b.env");
    fs.writeFileSync(secretAFileOnB, "TOKEN=SUPER_SECRET_A\n");
    const blockedPullDestA = path.join(dirA, "must-not-exist.env");
    const blockedPullOnA = await post(
      mainBot.voucher,
      { op: "pull", params: { path: secretAFileOnB, saveTo: blockedPullDestA } },
      "cm_B",
    );
    expect(blockedPullOnA.status).toBe(422);
    expect(await blockedPullOnA.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(fs.existsSync(blockedPullDestA)).toBe(false);
    expect(blobStore.size).toBe(0);

    // Remote captureDisplay+readFile PII block on Machine A cleans up the screenshot transfer blob too
    const blockedShotScript = await post(
      mainBot.voucher,
      {
        op: "run",
        params: {
          code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); const s = await c.captureDisplay(); return { f, s };`,
        },
      },
      "cm_B",
    );
    expect(blockedShotScript.status).toBe(422);
    expect(await blockedShotScript.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(blobStore.size).toBe(0);

    // Remote file_push error response is normalized + scanned by Machine A PII and cleans up uploaded blob
    const pushErrRes = await post(
      mainBot.voucher,
      { op: "push", params: { path: path.join(dirB, "no-such-dir", "out.bin"), fromPath: pushSourceA } },
      "cm_B",
    );
    expect(pushErrRes.status).toBe(400);
    expect(blobStore.size).toBe(0);

    // 6. Tampered ciphertext rejected fail-closed by GCM tag (destination not written)
    tamperNextDownload = true;
    const tamperedDest = path.join(dirA, "tampered.bin");
    const tamperedRes = await post(
      mainBot.voucher,
      { op: "pull", params: { path: pullSourceB, saveTo: tamperedDest } },
      "cm_B",
    );
    expect(tamperedRes.status).toBe(500);
    expect(await tamperedRes.json()).toMatchObject({ code: "verification_failed" });
    expect(fs.existsSync(tamperedDest)).toBe(false);

    // 7. Validation & security guards: read-only voucher 403 (push/pull AND remote run mutations — local & remote),
    //    source & dest symlink refusal 403 (O_NOFOLLOW), conflicting flags 400, required pull/push paths 400
    expect((await post(roBot.voucher, { op: "run", params: { code: "return await c.hostInfo();" } }, "cm_B")).status).toBe(200);
    const roRemoteMut = await post(roBot.voucher, { op: "run", params: { code: 'return await c.shell("echo nope");' } }, "cm_B");
    expect(roRemoteMut.status).toBe(403);
    expect(await roRemoteMut.json()).toMatchObject({ code: "permission_denied" });
    expect((await post(roBot.voucher, { op: "push", params: { path: path.join(dirB, "x.bin"), fromPath: pushSourceA } }, "cm_B")).status).toBe(403);
    expect((await post(roBot.voucher, { op: "pull", params: { path: pullSourceB, saveTo: path.join(dirA, "ro.bin") } }, "cm_B")).status).toBe(403);
    expect((await post(roBot.voucher, { op: "pull", params: { path: pushSourceA, saveTo: path.join(dirA, "ro-local.bin") } })).status).toBe(403);
    expect((await post(mainBot.voucher, { op: "pull", params: { path: pullSourceB } }, "cm_B")).status).toBe(400);
    expect((await post(mainBot.voucher, { op: "push", params: { path: path.join(dirB, "x.bin") } }, "cm_B")).status).toBe(400);

    // Adversarial PII bypass guards on remote Code-Act return values (top-level dataBase64, object keys, nesting > 20)
    const piiDataB64 = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); return { dataBase64: f.content };` } },
      "cm_B",
    );
    expect(piiDataB64.status).toBe(422);
    expect(await piiDataB64.json()).toMatchObject({ code: "PII_BLOCKED" });
    const piiObjKey = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); return { [f.content.trim()]: 1 };` } },
      "cm_B",
    );
    expect(piiObjKey.status).toBe(422);
    expect(await piiObjKey.json()).toMatchObject({ code: "PII_BLOCKED" });
    const deepNested = await post(
      mainBot.voucher,
      { op: "run", params: { code: `let x = "v"; for (let i = 0; i < 25; i++) x = [x]; return x;` } },
      "cm_B",
    );
    expect(deepNested.status).toBe(400);
    expect(await deepNested.json()).toMatchObject({ code: "invalid_argument" });

    // Nested screenshot.screenshot.dataBase64 and non-200 thrown details cannot bypass source PII
    const piiNestedShot = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); return { screenshot: [{ screenshot: { dataBase64: f.content } }] };` } },
      "cm_B",
    );
    expect(piiNestedShot.status).toBe(200);
    const piiNestedShotJson = (await piiNestedShot.json()) as { success: { result: { screenshot: Array<{ screenshot: Record<string, unknown> }> } } };
    expect(piiNestedShotJson.success.result.screenshot[0]?.screenshot.dataBase64).toBeUndefined();

    const piiThrownShot = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); throw { code: "invalid_argument", message: "boom", details: { leaked: f.content } };` } },
      "cm_B",
    );
    expect(piiThrownShot.status).toBe(422);
    expect(await piiThrownShot.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Overwriting driver-captured screenshot.path inside remote script refuses to inline or materialize tampered bytes
    const origShotBytes = fs.readFileSync(bigShotPathB);
    try {
      const tamperedRemoteShot = await post(
        mainBot.voucher,
        {
          op: "run",
          params: {
            code: `
              const s = await c.captureDisplay();
              const f = await c.readFile(${JSON.stringify(secretAFileOnB)});
              await c.writeFile({ path: s.screenshot.path, content: f.content });
              return s;
            `,
          },
        },
        "cm_B",
      );
      expect(tamperedRemoteShot.status).toBe(200);
      const tamperedRemoteJson = (await tamperedRemoteShot.json()) as {
        success: { result: { screenshot?: { path?: string; dataBase64?: string; transferBlob?: unknown } } };
      };
      expect(tamperedRemoteJson.success.result.screenshot?.path).toBeUndefined();
      expect(tamperedRemoteJson.success.result.screenshot?.dataBase64).toBeUndefined();
      expect(tamperedRemoteJson.success.result.screenshot?.transferBlob).toBeUndefined();
    } finally {
      fs.writeFileSync(bigShotPathB, origShotBytes);
    }

    // Script-internal unsupported_operation (carries details.trace) is NOT mislabeled as an old-daemon upgrade hint
    const scriptUnsupported = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const err = new Error("inner"); err.code = "unsupported_operation"; throw err;` } },
      "cm_B",
    );
    expect(scriptUnsupported.status).toBe(400);
    const scriptUnsupportedJson = (await scriptUnsupported.json()) as { code: string; hint?: string; details?: { trace?: unknown[] } };
    expect(scriptUnsupportedJson.code).toBe("unsupported_operation");
    expect(Array.isArray(scriptUnsupportedJson.details?.trace)).toBe(true);
    expect(scriptUnsupportedJson.hint ?? "").not.toContain("update daemon");
    const symA = path.join(dirA, "sym-dest");
    fs.symlinkSync(pullDestA, symA);
    expect((await post(mainBot.voucher, { op: "pull", params: { path: pullSourceB, saveTo: symA } }, "cm_B")).status).toBe(403);
    expect((await post(mainBot.voucher, { op: "push", params: { path: path.join(dirB, "sym-push.bin"), fromPath: symA } }, "cm_B")).status).toBe(403);
    const symB = path.join(dirB, "sym-src");
    fs.symlinkSync(pullSourceB, symB);
    expect((await post(mainBot.voucher, { op: "pull", params: { path: symB, saveTo: path.join(dirA, "sym-pull.bin") } }, "cm_B")).status).toBe(403);
    expect(
      (await post(
        mainBot.voucher,
        { op: "pull", params: { path: pullSourceB, saveTo: path.join(dirA, "c.bin"), maxBytes: 10 } },
        "cm_B",
      )).status,
    ).toBe(400);
    expect(
      (await post(
        mainBot.voucher,
        { op: "push", params: { path: path.join(dirB, "d.bin"), content: "x", fromPath: pushSourceA } },
        "cm_B",
      )).status,
    ).toBe(400);

    // Non-screenshot scripts skip transfer-ticket pre-mint (preserve 1-RTT fast path & rate limit budget)
    const ticketsBeforeStatus = ticketCounter;
    expect((await post(mainBot.voucher, { op: "run", params: { code: "return await c.status();" } }, "cm_B")).status).toBe(200);
    expect(ticketCounter).toBe(ticketsBeforeStatus);

    // 8. Local pull and push share the exact same unified contract
    const localCopyA = path.join(dirA, "local-copied.bin");
    expect((await post(mainBot.voucher, { op: "pull", params: { path: pushSourceA, saveTo: localCopyA } })).status).toBe(200);
    expect(fs.readFileSync(localCopyA)).toEqual(pushBytes);
    const localWriteA = path.join(dirA, "local-written.bin");
    expect((await post(mainBot.voucher, { op: "push", params: { path: localWriteA, fromPath: localCopyA } })).status).toBe(200);
    expect(fs.readFileSync(localWriteA)).toEqual(pushBytes);
  });

  it("covers remote-transfer crypto/HTTP/fs edge cases, requestTransferTicket errors, and old-daemon unsupported_operation hints", async () => {
    const {
      decryptTransferBlob,
      deleteTransferBlobBestEffort,
      downloadTransferBlob,
      encryptTransferBlob,
      expandTransferPath,
      generateTransferKey,
      sanitizeTransferFilename,
      uploadTransferBlob,
    } = await import("./remote-transfer.js");

    const tid = `tr_${"a".repeat(32)}`;
    const k = generateTransferKey();
    const { ciphertextWithTag, sha256 } = encryptTransferBlob(Buffer.from("hello"), k.keyBase64, k.ivBase64, tid);
    expect(decryptTransferBlob(ciphertextWithTag, k.keyBase64, k.ivBase64, tid, sha256).toString("utf8")).toBe("hello");

    expect(() => encryptTransferBlob(Buffer.from("x"), k.keyBase64, k.ivBase64, "bad_id")).toThrow(/Invalid transfer ID/);
    expect(() => encryptTransferBlob(Buffer.from("x"), "c2hvcnQ=", k.ivBase64, tid)).toThrow(/Invalid E2EE transfer key/);
    expect(() => decryptTransferBlob(Buffer.alloc(4), k.keyBase64, k.ivBase64, tid)).toThrow(/truncated/);
    expect(() => decryptTransferBlob(ciphertextWithTag, k.keyBase64, k.ivBase64, tid, "0".repeat(64))).toThrow(/SHA-256/);
    // AAD mismatch (different transferId) rejected fail-closed
    expect(() => decryptTransferBlob(ciphertextWithTag, k.keyBase64, k.ivBase64, `tr_${"b".repeat(32)}`, sha256)).toThrow(/decrypt/);
    // Overflow screenshot upload failure produces actionable hint instead of empty object
    const bigTmp = path.join(mkTmp("alook-overflow-fail-"), "big.png");
    fs.writeFileSync(bigTmp, Buffer.alloc(350 * 1024, 1));
    const failShotPayload = { screenshot: { path: bigTmp, format: "png" } };
    await inlineRemoteScreenshots(failShotPayload, true, {
      maxBytes: 1024 * 1024,
      upload: async () => { throw new Error("r2 unavailable"); },
    });
    expect((failShotPayload.screenshot as { hint?: string }).hint).toContain("ephemeral upload failed");
    // inlineRemoteScreenshots rejects screenshots missing from or mismatched against driver-verified expectedHashes
    const unverifiedShot = { screenshot: { path: bigTmp, format: "png" } };
    await inlineRemoteScreenshots(unverifiedShot, true, undefined, new Map());
    expect((unverifiedShot.screenshot as { hint?: string }).hint).toContain("not produced by the computer driver");
    const smallTmp = path.join(mkTmp("alook-hash-mismatch-"), "small.png");
    fs.writeFileSync(smallTmp, Buffer.from("tampered-bytes"));
    const mismatchedShot = { screenshot: { path: smallTmp, format: "png" } };
    await inlineRemoteScreenshots(mismatchedShot, true, undefined, new Map([[smallTmp, "0".repeat(64)]]));
    expect((mismatchedShot.screenshot as { hint?: string }).hint).toContain("modified after capture");
    // sanitizeTransferFilename strips Windows separators and rejects traversal
    expect(sanitizeTransferFilename("D:\\tmp\\sub\\pic.png")).toBe("pic.png");
    expect(sanitizeTransferFilename("..")).toBeUndefined();
    expect(sanitizeTransferFilename("a\0b.png")).toBeUndefined();
    expect(() => expandTransferPath("   ", "path")).toThrow(/valid non-empty/);
    expect(expandTransferPath("~", "path")).toBe(os.homedir());
    expect(expandTransferPath("~/sub/a.bin", "path")).toBe(path.join(os.homedir(), "sub", "a.bin"));

    // HTTP upload / download / delete error paths
    await expect(uploadTransferBlob("", tid, "tok", ciphertextWithTag)).rejects.toThrow(/not configured/);
    await expect(
      uploadTransferBlob("http://127.0.0.1:1", tid, "tok", ciphertextWithTag, (async () => Response.json({ error: "too big" }, { status: 413 })) as typeof fetch),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      downloadTransferBlob("http://127.0.0.1:1", tid, "tok", 1024, (async () => Response.json({ error: "gone" }, { status: 404 })) as typeof fetch),
    ).rejects.toMatchObject({ code: "helper_unavailable" });
    await expect(
      downloadTransferBlob(
        "http://127.0.0.1:1",
        tid,
        "tok",
        4,
        (async () => new Response(new Uint8Array([1, 2, 3, 4, 5, 6]), { status: 200 })) as typeof fetch,
      ),
    ).rejects.toMatchObject({ code: "verification_failed" });
    await deleteTransferBlobBestEffort("http://127.0.0.1:1", tid, "tok", (async () => {
      throw new Error("network down");
    }) as typeof fetch);

    // requestTransferTicket error & invalid payload paths
    const dir = mkTmp("alook-ticket-err-");
    const kA = loadOrCreateMachineE2eeKey(path.join(dir, "a.json"));
    const kB = loadOrCreateMachineE2eeKey(path.join(dir, "b.json"));
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: path.join(dir, "v") });
    const botReg = {
      agentId: "bot_1",
      launchId: "l1",
      capabilities: new Set(["read", "send"] as const),
      voucherFile: "/tmp/v1",
      runnerKey: "crk_1",
    };

    const noKeyClient = createRemoteTunnelClient({ broker, fetchUpstream: async () => new Response("{}") });
    expect(await noKeyClient.requestTransferTicket("cm_B", botReg)).toMatchObject({ ok: false, status: 503 });

    let nextTicketResp: () => Promise<Response> = async () => Response.json({ error: "offline", code: "MACHINE_OFFLINE" }, { status: 503 });
    const client = createRemoteTunnelClient({
      broker,
      selfMachineId: "cm_A",
      e2eeKey: kA,
      peerKeyPinStore: new PeerKeyPinStore(),
      fetchUpstream: async () => nextTicketResp(),
    });
    expect(await client.requestTransferTicket("cm_B", botReg)).toMatchObject({ ok: false, status: 503 });
    nextTicketResp = async () => Response.json({ transferId: "incomplete" }, { status: 200 });
    expect(await client.requestTransferTicket("cm_B", botReg)).toMatchObject({ ok: false, status: 502 });
    nextTicketResp = async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    };
    expect(await client.requestTransferTicket("cm_B", botReg)).toMatchObject({ ok: false, status: 504 });

    // Target machine rejects invalid file_pull / file_push inner payloads cleanly
    const ctrl = createLazyComputerDriverController(() => makeMacDriver());
    cleanups.push(() => ctrl.dispose());
    const pinB = new PeerKeyPinStore(path.join(dir, "pins-b.json"));
    const replayB = new TunnelReplayGuard();
    const callB = async (requestId: string, inner: unknown, serverBaseUrl?: string) => {
      const { res, aad, resKey } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId: "bot_1",
        requestId,
        inner,
        ctx: {
          peerKeyPinStore: pinB,
          replayGuard: replayB,
          computerController: ctrl,
          serverBaseUrl,
          isAllowedRemoteBot: (id) => id === "bot_1",
        },
      });
      return openTunnelRes<{ status: number; body: Record<string, unknown> }>(resKey, aad, res.envelope!);
    };
    expect((await callB("r_pull_bad", { kind: "file_pull", path: 123 })).status).toBe(400);
    expect((await callB("r_pull_nosrv", { kind: "file_pull", path: "/tmp/x", transfer: { transferId: tid, uploadToken: "t", ...k, maxBytes: 1024 } })).status).toBe(503);
    expect((await callB("r_push_noauth", { kind: "file_push", path: "/tmp/x", bytes: 0, sha256: "0".repeat(64) })).status).toBe(403);
    expect(
      (await callB("r_push_bad", {
        kind: "file_push", allowMutations: true, path: "/tmp/x", bytes: -1, sha256: "0",
      })).status,
    ).toBe(400);
    expect(
      (await callB("r_push_notk", {
        kind: "file_push", allowMutations: true, path: "/tmp/x", bytes: 5, sha256: "0".repeat(64),
      })).status,
    ).toBe(400);
    expect(
      (await callB("r_push_nosrv", {
        kind: "file_push",
        allowMutations: true,
        path: "/tmp/x",
        bytes: 5,
        sha256: "0".repeat(64),
        transfer: { transferId: tid, downloadToken: "t", ...k },
      })).status,
    ).toBe(503);
    expect(
      (await callB("r_push_badempty", {
        kind: "file_push", allowMutations: true, path: "/tmp/x", bytes: 0, sha256: "0".repeat(64),
      })).status,
    ).toBe(500);
    const unknownKind = await callB("r_unknown_kind", { kind: "future_op" });
    expect(unknownKind.status).toBe(400);
    expect(unknownKind.body).toMatchObject({ code: "unsupported_operation" });
    // Raw tunnel frame omitting allowMutations fails closed on mutating Code-Act calls
    const omittedMut = await callB("r_omit_mut", {
      kind: "computer",
      payload: { op: "run", params: { code: 'return await c.shell("echo fail");' } },
    });
    expect(omittedMut.status).toBe(403);
    expect(omittedMut.body).toMatchObject({ code: "permission_denied" });
  });

  it(
    "enforces fail-closed remote bot auth before TOFU, rejects retired work:*, syncs allowedRemoteBotIds, and checks per-bot + machine PII",
    async () => {
    const dir = mkTmp("alook-sec-tunnel-auth-");
    const kA = loadOrCreateMachineE2eeKey(path.join(dir, "a.json"));
    const kB = loadOrCreateMachineE2eeKey(path.join(dir, "b.json"));
    const pinB = new PeerKeyPinStore(path.join(dir, "pins-b.json"));
    const replayB = new TunnelReplayGuard();
    const ctrl = createLazyComputerDriverController(() => makeMacDriver());
    cleanups.push(() => ctrl.dispose());
    const { PiiStore, MACHINE_INHERITED_PII_ID } = await import("../pii/store.js");
    const baseSecCtx = { peerKeyPinStore: pinB, replayGuard: replayB, computerController: ctrl };

    // 1. Unapproved non-work bot is rejected 403 REMOTE_BOT_FORBIDDEN BEFORE decryption and BEFORE TOFU pin across computer, file_pull, and file_push
    const probeFile = path.join(dir, "probe.txt");
    fs.writeFileSync(probeFile, "ok");
    const tid = `tr_${"c".repeat(32)}`;
    const payloads = [
      { kind: "computer", payload: { op: "shell", params: { command: "echo pwned" } } },
      {
        kind: "file_pull",
        path: probeFile,
        transfer: {
          transferId: tid,
          uploadToken: "u",
          keyBase64: Buffer.alloc(32, 1).toString("base64"),
          ivBase64: Buffer.alloc(12, 2).toString("base64"),
          maxBytes: 1024,
        },
      },
      {
        kind: "file_push",
        path: path.join(dir, "out.bin"),
        bytes: 0,
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
    ];
    for (let i = 0; i < payloads.length; i += 1) {
      const { res } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId: "bot_unapproved",
        requestId: `unauth_${i}`,
        inner: payloads[i],
        ctx: { ...baseSecCtx, serverBaseUrl: "http://127.0.0.1:1", isAllowedRemoteBot: () => false },
      });
      expect(res).toMatchObject({ status: 403, code: "REMOTE_BOT_FORBIDDEN" });
      expect(res.envelope).toBeUndefined();
    }
    expect(pinB.get("bot_unapproved", "cm_A")).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "out.bin"))).toBe(false);

    // 2. Invalid sourceMachineId fails closed 400 INVALID_TUNNEL; all retired work:* agentIds fail closed 403 REMOTE_BOT_FORBIDDEN even if allowlists return true
    const badSrc = await sendSealedTunnelReq({
      src: "not_a_machine",
      srcKey: kA,
      dstKey: kB,
      agentId: "bot_1",
      requestId: "bad_src",
      inner: HOST_INFO_RPC,
      ctx: { ...baseSecCtx, isAllowedRemoteBot: () => true },
    });
    expect(badSrc.res).toMatchObject({ status: 400, code: "INVALID_TUNNEL" });

    for (const workAgentId of ["work:wt_9", "work:../escape", "work:"]) {
      const { res } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId: workAgentId,
        requestId: `retired_${workAgentId}`,
        inner: HOST_INFO_RPC,
        ctx: { ...baseSecCtx, isAllowedRemoteBot: () => true, isAllowedPeerMachine: () => true },
      });
      expect(res).toMatchObject({ status: 403, code: "REMOTE_BOT_FORBIDDEN" });
      expect(res.envelope).toBeUndefined();
      expect(pinB.get(workAgentId, "cm_A")).toBeUndefined();
    }
    expect(pinB.get(MACHINE_INHERITED_PII_ID, "cm_A")).toBeUndefined();

    // 3. Per-bot PII rules enforced alongside MACHINE_INHERITED_PII_ID without creating stray PII dirs for unconfigured remote bots
    const piiDir = path.join(dir, "pii");
    const piiStore = new PiiStore(piiDir, { getActiveBotIds: () => [] });
    cleanups.push(() => piiStore.close());
    await piiStore.local(MACHINE_INHERITED_PII_ID, {
      action: "add",
      name: "HostSecret",
      description: "Host secret",
      source: "export default (text) => text.includes('HOST_ONLY_SECRET');",
    });
    await piiStore.local("bot_custom_pii", {
      action: "add",
      name: "CallerBotSecret",
      description: "Caller bot secret",
      source: "export default (text) => text.includes('BOT_SPECIFIC_SECRET');",
    });

    const hostSecretFile = path.join(dir, "host-secret.txt");
    const botSecretFile = path.join(dir, "bot-secret.txt");
    const cleanFile = path.join(dir, "clean.txt");
    fs.writeFileSync(hostSecretFile, "HOST_ONLY_SECRET");
    fs.writeFileSync(botSecretFile, "BOT_SPECIFIC_SECRET");
    fs.writeFileSync(cleanFile, "ordinary report");

    const openPiiRpc = async (
      agentId: string,
      requestId: string,
      inner: unknown,
      computerController = ctrl,
    ) => {
      const { res, aad, resKey } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId,
        requestId,
        inner,
        ctx: { ...baseSecCtx, computerController, piiProxy: piiStore, isAllowedRemoteBot: () => true },
      });
      expect(res.status).toBe(200);
      return openTunnelRes<{ status: number; body: Record<string, unknown> }>(resKey, aad, res.envelope!);
    };
    const runRead = (agentId: string, filePath: string, requestId: string) =>
      openPiiRpc(agentId, requestId, {
        kind: "computer",
        payload: { op: "run", params: { code: `return await c.readFile(${JSON.stringify(filePath)});` } },
      });

    expect((await runRead("bot_custom_pii", hostSecretFile, "pii_1")).status).toBe(422);
    expect((await runRead("bot_custom_pii", botSecretFile, "pii_2")).status).toBe(422);
    expect((await runRead("bot_custom_pii", cleanFile, "pii_3")).status).toBe(200);
    // Unconfigured remote bot still enforces MACHINE_INHERITED_PII_ID and does NOT write a stray pii dir on disk
    expect((await runRead("bot_no_local_pii", hostSecretFile, "pii_4")).status).toBe(422);
    expect((await runRead("bot_no_local_pii", cleanFile, "pii_5")).status).toBe(200);
    expect(fs.existsSync(path.join(piiDir, "bot_no_local_pii"))).toBe(false);

    // Numeric PII returned in structured remote computer tool results is blocked with 422 PII_BLOCKED while benign numbers pass
    const numCtrl = createLazyComputerDriverController(() => {
      const driver = makeMacDriver();
      return {
        ...driver,
        execute: async (cmd: { op: string; params?: unknown }) => {
          const app = (cmd.params as { app?: string } | undefined)?.app;
          if (cmd.op === "observe" && app === "NumericLeak") {
            return { ok: true, elements: [{ label: "Contact", phoneNumber: 13812345678 }] };
          }
          return { ok: true, exitCode: 0, mtimeMs: 1735152000000 };
        },
      };
    });
    cleanups.push(() => numCtrl.dispose());
    const runNumObs = (app: string, requestId: string) =>
      openPiiRpc(
        "bot_custom_pii",
        requestId,
        { kind: "computer", payload: { op: "run", params: { code: `return await c.observe({ app: ${JSON.stringify(app)} });` } } },
        numCtrl,
      );
    const numBlocked = await runNumObs("NumericLeak", "pii_num_1");
    expect(numBlocked.status).toBe(422);
    expect(numBlocked.body).toMatchObject({ code: "PII_BLOCKED" });
    const numClean = await runNumObs("BenignApp", "pii_num_2");
    expect(numClean.status).toBe(200);

    // P2-5: file_push filesystem error path containing target PII is blocked 422 instead of leaking path
    const openedPushErr = await openPiiRpc("bot_custom_pii", "pii_push_err", {
      kind: "file_push",
      allowMutations: true,
      path: path.join(dir, "missing-BOT_SPECIFIC_SECRET-dir", "out.bin"),
      bytes: 0,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    expect(openedPushErr.status).toBe(422);
    expect(openedPushErr.body).toMatchObject({ code: "PII_BLOCKED" });
    expect(JSON.stringify(openedPushErr.body)).not.toContain("BOT_SPECIFIC_SECRET");

    // 4. daemon-bot-sync allowedRemoteBotIds + allowedPeerMachineIds sync, revokeRemoteBot (>5s anti-resurrection), 60s TTL, and work:* peer check
    let serverAllowed = ["bot_initial"];
    let serverPeers = ["cm_A"];
    let fetchCount = 0;
    const apiUrl = await listenLocalServer((req, res) => {
      if (req.url === "/api/community/daemon/bots") {
        fetchCount += 1;
        return sendJson(res, 200, {
          bots: [],
          allowedRemoteBotIds: serverAllowed,
          allowedPeerMachineIds: serverPeers,
        });
      }
      sendJson(res, 404, {});
    });
    const botSync = makeTestBotSync(apiUrl, "bot-sync-test");

    expect(await botSync.coldStartWarmup()).toBe(true);
    expect(await botSync.isAllowedRemoteBot("bot_initial")).toBe(true);
    expect(await botSync.isAllowedPeerMachine?.("cm_A")).toBe(true);
    expect(fetchCount).toBe(1);

    // Unauthorized peer machine is rejected 403 REMOTE_MACHINE_FORBIDDEN before TOFU/decryption even for an allowed remote bot
    const kEvil = loadOrCreateMachineE2eeKey();
    const { res: evilPeerRes } = await sendSealedTunnelReq({
      src: "cm_EVIL",
      srcKey: kEvil,
      dstKey: kB,
      agentId: "bot_initial",
      requestId: "peer_evil",
      inner: HOST_INFO_RPC,
      ctx: {
        ...baseSecCtx,
        isAllowedRemoteBot: (id) => botSync.isAllowedRemoteBot(id),
        isAllowedPeerMachine: (id) => botSync.isAllowedPeerMachine!(id),
      },
    });
    expect(evilPeerRes).toMatchObject({ status: 403, code: "REMOTE_MACHINE_FORBIDDEN" });
    expect(pinB.get("bot_initial", "cm_EVIL")).toBeUndefined();

    // P1-1: revoking >5s after startup still suppresses immediate refetch (0 refetches, no stale D1 resurrection!)
    const realNow = Date.now;
    let fakeOffsetMs = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + fakeOffsetMs);
    try {
      // Server still has stale bot_initial; revokeRemoteBot must block immediately with 0 refetches
      botSync.revokeRemoteBot("bot_initial");
      expect(await botSync.isAllowedRemoteBot("bot_initial")).toBe(false);
      expect(fetchCount).toBe(1);

      // Once 5s cooldown elapses after revoke, newly enabled bot is picked up
      serverAllowed = ["bot_newly_enabled"];
      serverPeers = ["cm_A", "cm_C"];
      fakeOffsetMs += 6_000;
      expect(await botSync.isAllowedRemoteBot("bot_newly_enabled")).toBe(true);
      expect(fetchCount).toBe(2);
      expect(await botSync.isAllowedRemoteBot("bot_initial")).toBe(false);
      expect(await botSync.isAllowedPeerMachine?.("cm_C")).toBe(true);

      // Within 60s TTL, cache hit succeeds without refetching
      serverAllowed = [];
      fakeOffsetMs += 30_000;
      expect(await botSync.isAllowedRemoteBot("bot_newly_enabled")).toBe(true);
      expect(fetchCount).toBe(2);

      // Past 60s TTL, cache hit triggers bounded refresh and revokes the removed remote bot
      fakeOffsetMs += 31_000;
      expect(await botSync.isAllowedRemoteBot("bot_newly_enabled")).toBe(false);
      expect(fetchCount).toBe(3);
    } finally {
      nowSpy.mockRestore();
    }

    // 5. Cold-start /bots fetch failure AND omitted allowedPeerMachineIds both fail CLOSED (never fall back to remoteBotAuthReady)
    const missingPeersUrl = await listenLocalServer((_req, res) =>
      sendJson(res, 200, { bots: [], allowedRemoteBotIds: ["bot_1"] }),
    );
    const missingPeersSync = makeTestBotSync(missingPeersUrl, "bot-sync-missing-peers");
    expect(await missingPeersSync.coldStartWarmup()).toBe(true);
    expect(await missingPeersSync.isAllowedRemoteBot("bot_1")).toBe(true);
    expect(await missingPeersSync.isAllowedPeerMachine?.("cm_A")).toBe(false);

    const failingUrl = await listenLocalServer((_req, res) =>
      sendJson(res, 503, { error: "unavailable" }),
    );
    const coldFailSync = makeTestBotSync(failingUrl, "bot-sync-cold-fail");
    expect(await coldFailSync.isAllowedPeerMachine?.("cm_A")).toBe(false);
    const { res: coldFailRes } = await sendSealedTunnelReq({
      srcKey: kA,
      dstKey: kB,
      agentId: "bot_1",
      requestId: "bot_cold_fail",
      inner: HOST_INFO_RPC,
      ctx: {
        ...baseSecCtx,
        isAllowedRemoteBot: () => true,
        isAllowedPeerMachine: (id) => coldFailSync.isAllowedPeerMachine!(id),
      },
    });
    expect(coldFailRes).toMatchObject({ status: 403, code: "REMOTE_MACHINE_FORBIDDEN" });
  });
});

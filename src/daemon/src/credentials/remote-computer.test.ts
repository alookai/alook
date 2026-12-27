import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { Command } from "commander";
import { loadOrCreateMachineE2eeKey, openAndSealTunnel, openTunnelRes, sealTunnelReq } from "../clones/e2ee.js";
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
import { createLazyComputerDriverController, handleRemoteComputerTunnelReq } from "./proxy-local-computer.js";
import { createRemoteTunnelClient } from "./proxy-remote-tunnel.js";
import type { PiiProxy } from "../pii/proxy.js";
import { PiiError } from "../pii/evaluator.js";
import type { E2eeEnvelope } from "@alook/shared";
import {
  createTestHelpers,
  HOST_INFO_RPC,
  makeBlockingPiiProxy,
  makeMacDriver,
  makePostComputer,
  readRequestBody,
  sendJson,
  sendSealedTunnelReq,
  type MachineKey,
} from "../test-utils/remote-computer-helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];
const { mkTmp, listenLocalServer } = createTestHelpers(cleanups);

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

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

    // 9. Retired cross-machine clone endpoints return 400 unsupported_operation with computer run hint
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

});

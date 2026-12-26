import * as http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { COMPUTER_BATCH_MAX_STEPS, ComputerError } from "@alook/computer-driver";
import { collectComputerPiiTexts } from "./computer-host-ops.js";
import { CredentialBroker, startCredentialProxy, type RunningProxy } from "./credential-proxy.js";
import { LOCAL_COMPUTER_PATH } from "./local-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startDummyUpstream(): Promise<{ url: string; hits: number }> {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    url: `http://127.0.0.1:${addr.port}`,
    get hits() {
      return hits;
    },
  };
}

function postComputer(proxyUrl: string, voucher: string, body: unknown) {
  return fetch(`${proxyUrl}${LOCAL_COMPUTER_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("daemon local computer proxy route (/__alook/local/computer)", () => {
  it("keeps ComputerDriver lazy until first request, isolates per actor, and disposes all actors on close", async () => {
    const upstream = await startDummyUpstream();
    const voucherDir = mkdtempSync(join(tmpdir(), "alook-comp-proxy-vouchers-"));
    cleanups.push(() => rmSync(voucherDir, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url, voucherDir });
    const botA = broker.mint("bot-a", "launch-1", ["read", "send"], "crk_test_key");
    const botB = broker.mint("bot-b", "launch-1", ["read", "send"], "crk_test_key");

    const disposeSpy = vi.fn();
    let factoryCalls = 0;
    const proxy: RunningProxy = await startCredentialProxy(broker, {
      computerDriverFactory: () => {
        factoryCalls += 1;
        const driver = createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" }));
        const origDispose = driver.dispose.bind(driver);
        return {
          ...driver,
          dispose: async () => {
            disposeSpy();
            await origDispose();
          },
        };
      },
    });
    cleanups.push(() => proxy.close());

    expect(factoryCalls).toBe(0);

    const unauth = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "status" }),
    });
    expect(unauth.status).toBe(401);
    expect(factoryCalls).toBe(0);

    expect((await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, { method: "GET", headers: { authorization: `Bearer ${botA.voucher}` } })).status).toBe(405);
    expect((await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}?foo=1`, { method: "POST", headers: { authorization: `Bearer ${botA.voucher}` } })).status).toBe(405);

    const obsA1 = await postComputer(proxy.url, botA.voucher, { op: "observe", params: { app: "Notes" } });
    expect(obsA1.status).toBe(200);
    expect(factoryCalls).toBe(1);

    const obsA2 = await postComputer(proxy.url, botA.voucher, { op: "observe", params: { app: "Notes" } });
    expect(((await obsA2.json()) as { success: { treeDiff?: string } }).success.treeDiff).toContain("No change");
    expect(factoryCalls).toBe(1);

    const obsB1 = await postComputer(proxy.url, botB.voucher, { op: "observe", params: { app: "Notes" } });
    expect(obsB1.status).toBe(200);
    expect(((await obsB1.json()) as { success: { treeDiff?: string } }).success.treeDiff).toBeUndefined();
    expect(factoryCalls).toBe(2);
    expect(upstream.hits).toBe(0);

    await proxy.close();
    expect(disposeSpy).toHaveBeenCalledTimes(2);
  });

  it("enforces read-vs-write capabilities on single and batch payloads, allows local clones, and sanitizes internal error codes", async () => {
    const upstream = await startDummyUpstream();
    const voucherRoot = mkdtempSync(join(tmpdir(), "alook-comp-proxy-vouchers-"));
    cleanups.push(() => rmSync(voucherRoot, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url, voucherDir: join(voucherRoot, "vouchers") });
    const readOnlyReg = broker.mint("bot-ro", "launch-ro", ["read"], "crk_test_key");
    const rwReg = broker.mint("bot-rw", "launch-rw", ["read", "send"], "crk_test_key");
    const cloneReg = broker.mintClone("bot-1", "Bot#0001#1111", "crk_test_key");
    const readOnlyCloneReg = broker.mintClone("bot-1", "Bot#0001#2222", "crk_test_key", ["read"]);

    const providerCalls: string[] = [];
    const proxy: RunningProxy = await startCredentialProxy(broker, {
      computerDriverFactory: () => {
        const provider = createFakeComputerProvider({ platform: "macos" });
        const driver = createComputerDriverWithProvider(provider);
        return {
          ...driver,
          execute: async (cmd: { op: string; params?: unknown }) => {
            providerCalls.push(cmd.op);
            const app = (cmd.params as { app?: string } | undefined)?.app;
            if (cmd.op === "observe" && app === "StaleTest") {
              throw new ComputerError("window_stale", "Capture stale.", "Re-observe.", { latestCaptureId: "snap-9" });
            }
            if (cmd.op === "observe" && app === "FsBoom") {
              throw Object.assign(new Error("no such file"), { code: "ENOENT" });
            }
            return driver.execute(cmd);
          },
          executeBatch: async (commands, opts) => {
            providerCalls.push(`batch:${commands.map((c) => c.op).join(",")}`);
            return driver.executeBatch(commands, opts);
          },
        };
      },
    });
    cleanups.push(() => proxy.close());

    // Read-only voucher allowed on single and batch read ops (including readClipboard & captureDisplay).
    expect((await postComputer(proxy.url, readOnlyReg.voucher, { op: "status" })).status).toBe(200);
    expect((await postComputer(proxy.url, readOnlyReg.voucher, { op: "readClipboard" })).status).toBe(200);
    expect((await postComputer(proxy.url, readOnlyReg.voucher, { op: "captureDisplay" })).status).toBe(200);
    const batchRead = await postComputer(proxy.url, readOnlyReg.voucher, [
      { op: "status" },
      { op: "readClipboard" },
      { op: "captureDisplay" },
      { op: "observe", params: { app: "Notes", noScreenshot: true } },
    ]);
    expect(batchRead.status).toBe(200);
    expect(await batchRead.json()).toMatchObject({
      success: { ok: true, completed: 4, total: 4 },
    });

    // Wrapper `{ steps: [...] }` also works.
    const batchWrapped = await postComputer(proxy.url, readOnlyReg.voucher, {
      steps: [{ op: "listApps" }],
    });
    expect(batchWrapped.status).toBe(200);
    expect(await batchWrapped.json()).toMatchObject({
      success: { ok: true, completed: 1, total: 1 },
    });

    // Read-only voucher DENIED (403) on single mutations AND read+mutation batch (step 0 NEVER runs!).
    const callsBeforeDenied = providerCalls.length;
    for (const mut of [
      { op: "click", params: { app: "Notes", elementIndex: 2 } },
      { op: "launchApp", params: { app: "Notes" } },
      { op: "hotkey", params: { app: "Notes", key: "cmd+s" } },
      { op: "writeClipboard", params: { text: "secret" } },
      { op: "hover", params: { app: "Notes", elementIndex: 2 } },
      { op: "drag", params: { app: "Notes", fromElementIndex: 1, toElementIndex: 2 } },
      { op: "windowAction", params: { app: "Notes", action: "minimize" } },
    ]) {
      const res = await postComputer(proxy.url, readOnlyReg.voucher, mut);
      expect(res.status, mut.op).toBe(403);
      expect(await res.json()).toMatchObject({ code: "permission_denied" });
    }
    for (const smuggled of [
      [{ op: "observe", params: { app: "Notes" } }, { op: "click", params: { app: "Notes", elementIndex: 2 } }],
      [{ op: "readClipboard" }, { op: "writeClipboard", params: { text: "x" } }],
      [{ op: "captureDisplay" }, { op: "windowAction", params: { app: "Notes", action: "minimize" } }],
    ]) {
      const smuggledBatch = await postComputer(proxy.url, readOnlyReg.voucher, smuggled);
      expect(smuggledBatch.status).toBe(403);
      expect(await smuggledBatch.json()).toMatchObject({ code: "permission_denied" });
    }
    expect(providerCalls).toHaveLength(callsBeforeDenied);

    // Unknown op in single or batch rejected UP FRONT (400 unsupported_operation) before running step 0.
    const badSingle = await postComputer(proxy.url, rwReg.voucher, { op: "unknownOp" });
    expect(badSingle.status).toBe(400);
    expect(await badSingle.json()).toMatchObject({ code: "unsupported_operation" });
    const badBatch = await postComputer(proxy.url, rwReg.voucher, [
      { op: "status" },
      { op: "unknownOp" },
    ]);
    expect(badBatch.status).toBe(400);
    expect(await badBatch.json()).toMatchObject({ code: "unsupported_operation" });
    expect(providerCalls).toHaveLength(callsBeforeDenied);

    // Empty and > maxSteps batches rejected with 400 invalid_argument.
    expect((await postComputer(proxy.url, rwReg.voucher, [])).status).toBe(400);
    expect(
      (await postComputer(proxy.url, rwReg.voucher, Array.from({ length: COMPUTER_BATCH_MAX_STEPS + 1 }, () => ({ op: "status" })))).status,
    ).toBe(400);

    // Batch stop-on-first-error returns structured non-2xx error with details.steps.
    const partialRes = await postComputer(proxy.url, rwReg.voucher, [
      { op: "observe", params: { app: "Notes", noScreenshot: true } },
      { op: "hotkey", params: { app: "Notes", key: "Cmd+Q" } },
      { op: "click", params: { app: "Notes", elementIndex: 2 } },
    ]);
    expect(partialRes.status).toBe(403);
    expect(await partialRes.json()).toMatchObject({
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

    // Read-only local clone is allowed on reads, denied 403 on mutations (single and batch)
    expect((await postComputer(proxy.url, readOnlyCloneReg.voucher, { op: "status" })).status).toBe(200);
    const roCloneBefore = providerCalls.length;
    const roCloneMut = await postComputer(proxy.url, readOnlyCloneReg.voucher, {
      op: "writeClipboard",
      params: { text: "secret" },
    });
    expect(roCloneMut.status).toBe(403);
    expect(await roCloneMut.json()).toMatchObject({ code: "permission_denied" });
    const roCloneBatch = await postComputer(proxy.url, readOnlyCloneReg.voucher, [
      { op: "observe", params: { app: "Notes" } },
      { op: "click", params: { app: "Notes", elementIndex: 2 } },
    ]);
    expect(roCloneBatch.status).toBe(403);
    expect(await roCloneBatch.json()).toMatchObject({ code: "permission_denied" });
    expect(providerCalls).toHaveLength(roCloneBefore);

    // Local clone with "send" cap is allowed on read & mutation ops, and maps unknown ENOENT -> accessibility_error.
    const cloneMut = await postComputer(proxy.url, cloneReg.voucher, {
      op: "writeClipboard",
      params: { text: "ok" },
    });
    expect(cloneMut.status).toBe(200);
    const staleRes = await postComputer(proxy.url, cloneReg.voucher, { op: "observe", params: { app: "StaleTest" } });
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toEqual({
      error: "Capture stale.",
      code: "window_stale",
      hint: "Re-observe.",
      details: { latestCaptureId: "snap-9" },
    });

    const enoentRes = await postComputer(proxy.url, cloneReg.voucher, { op: "observe", params: { app: "FsBoom" } });
    expect(enoentRes.status).toBe(500);
    expect(await enoentRes.json()).toEqual({ error: "no such file", code: "accessibility_error" });
  });

  it("disposes cleanly when proxy closes without ever initializing ComputerDriver", async () => {
    const upstream = await startDummyUpstream();
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const factory = vi.fn();
    const proxy = await startCredentialProxy(broker, { computerDriverFactory: factory });
    await proxy.close();
    expect(factory).not.toHaveBeenCalled();
  });

  it("collects finite numeric values in collectComputerPiiTexts while excluding non-finite numbers and dataBase64", () => {
    expect(collectComputerPiiTexts({
      phone: 13812345678,
      nested: [42, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "ok", ""],
      dataBase64: "ignored",
    })).toEqual(["13812345678", "42", "ok"]);
  });
});

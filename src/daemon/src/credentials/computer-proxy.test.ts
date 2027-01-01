import * as http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { ComputerError } from "@alook/computer-driver";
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

    const runCode = (code: string) => ({ op: "run", params: { code } });

    const obsA1 = await postComputer(proxy.url, botA.voucher, runCode('return await c.observe({ app: "Notes" });'));
    expect(obsA1.status).toBe(200);
    expect(factoryCalls).toBe(1);

    const obsA2 = await postComputer(proxy.url, botA.voucher, runCode('return await c.observe({ app: "Notes" });'));
    expect(((await obsA2.json()) as { success: { result: { treeDiff?: string } } }).success.result.treeDiff).toContain("No change");
    expect(factoryCalls).toBe(1);

    const obsB1 = await postComputer(proxy.url, botB.voucher, runCode('return await c.observe({ app: "Notes" });'));
    expect(obsB1.status).toBe(200);
    expect(((await obsB1.json()) as { success: { result: { treeDiff?: string } } }).success.result.treeDiff).toBeUndefined();
    expect(factoryCalls).toBe(2);
    expect(upstream.hits).toBe(0);

    await proxy.close();
    expect(disposeSpy).toHaveBeenCalledTimes(2);
  });

  it("enforces read-vs-write capabilities inside QuickJS Code-Act scripts, allows local clones, and sanitizes internal error codes", async () => {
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
            if (cmd.op === "observe" && app === "LockedScreen") {
              throw new ComputerError("screen_locked", "macOS screen is currently locked.", "Unlock and retry.");
            }
            return driver.execute(cmd);
          },
        };
      },
    });
    cleanups.push(() => proxy.close());

    const runCode = (code: string) => ({ op: "run", params: { code } });

    // Read-only voucher allowed on multi-step read script (including readClipboard & captureDisplay).
    const roMulti = await postComputer(
      proxy.url,
      readOnlyReg.voucher,
      runCode(`
        const s = await c.status();
        const cb = await c.readClipboard();
        const disp = await c.captureDisplay();
        const obs = await c.observe({ app: "Notes", noScreenshot: true });
        return { avail: s.available, cbOk: cb.ok, dispOk: disp.ok, count: obs.elementCount };
      `),
    );
    expect(roMulti.status).toBe(200);
    expect(await roMulti.json()).toMatchObject({
      success: { result: { avail: true, cbOk: true, dispOk: true }, stepsExecuted: 4 },
    });

    // Read-only voucher DENIED (403) on every mutation op inside Code-Act scripts.
    const callsBeforeDenied = providerCalls.length;
    for (const [label, code] of [
      ["click", 'return await c.click({ app: "Notes", elementIndex: 2 });'],
      ["launchApp", 'return await c.launchApp("Notes");'],
      ["key", 'return await c.key({ app: "Notes", key: "cmd+s" });'],
      ["writeClipboard", 'return await c.writeClipboard("secret");'],
      ["hover", 'return await c.hover({ app: "Notes", elementIndex: 2 });'],
      ["drag", 'return await c.drag({ app: "Notes", fromElementIndex: 1, toElementIndex: 2 });'],
      ["windowAction", 'return await c.windowAction({ app: "Notes", action: "minimize" });'],
    ] as const) {
      const res = await postComputer(proxy.url, readOnlyReg.voucher, runCode(code));
      expect(res.status, label).toBe(403);
      expect(await res.json()).toMatchObject({ code: "permission_denied" });
    }
    expect(providerCalls).toHaveLength(callsBeforeDenied);

    // Unsupported root op & legacy array payload rejected UP FRONT (400).
    const badSingle = await postComputer(proxy.url, rwReg.voucher, { op: "unknownOp" });
    expect(badSingle.status).toBe(400);
    expect(await badSingle.json()).toMatchObject({ code: "unsupported_operation" });
    expect((await postComputer(proxy.url, rwReg.voucher, [])).status).toBe(400);

    // Script stop-on-first-error returns structured non-2xx error with details.trace.
    const partialRes = await postComputer(
      proxy.url,
      rwReg.voucher,
      runCode(`
        await c.observe({ app: "Notes", noScreenshot: true });
        await c.key({ app: "Notes", key: "Cmd+Q" });
        await c.click({ app: "Notes", elementIndex: 2 });
      `),
    );
    expect(partialRes.status).toBe(403);
    expect(await partialRes.json()).toMatchObject({
      code: "system_shortcut_blocked",
      details: {
        stepsExecuted: 2,
        trace: [
          { step: 1, op: "observe", ok: true },
          { step: 2, op: "hotkey", ok: false, errorCode: "system_shortcut_blocked" },
        ],
      },
    });

    // Read-only local clone is allowed on reads, denied 403 on mutations
    expect((await postComputer(proxy.url, readOnlyCloneReg.voucher, runCode("return await c.status();"))).status).toBe(200);
    const roCloneBefore = providerCalls.length;
    const roCloneMut = await postComputer(proxy.url, readOnlyCloneReg.voucher, runCode('return await c.writeClipboard("secret");'));
    expect(roCloneMut.status).toBe(403);
    expect(await roCloneMut.json()).toMatchObject({ code: "permission_denied" });
    expect(providerCalls).toHaveLength(roCloneBefore);

    // Local clone with "send" cap is allowed on read & mutation ops, and maps unknown ENOENT -> accessibility_error.
    const cloneMut = await postComputer(proxy.url, cloneReg.voucher, runCode('return await c.writeClipboard("ok");'));
    expect(cloneMut.status).toBe(200);
    const staleRes = await postComputer(proxy.url, cloneReg.voucher, runCode('return await c.observe({ app: "StaleTest" });'));
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toMatchObject({
      error: "Capture stale.",
      code: "window_stale",
      hint: "Re-observe.",
      details: { latestCaptureId: "snap-9" },
    });

    const enoentRes = await postComputer(proxy.url, cloneReg.voucher, runCode('return await c.observe({ app: "FsBoom" });'));
    expect(enoentRes.status).toBe(500);
    expect(await enoentRes.json()).toMatchObject({ error: "no such file", code: "accessibility_error" });

    // Uncaught guest JS errors map to HTTP 400 invalid_argument, and screen_locked maps to HTTP 409.
    const guestErrRes = await postComputer(proxy.url, rwReg.voucher, runCode('throw new Error("guest bug");'));
    expect(guestErrRes.status).toBe(400);
    expect(await guestErrRes.json()).toMatchObject({ error: "guest bug", code: "invalid_argument" });

    const lockedRes = await postComputer(
      proxy.url,
      rwReg.voucher,
      runCode('return await c.observe({ app: "LockedScreen" });'),
    );
    expect(lockedRes.status).toBe(409);
    expect(await lockedRes.json()).toMatchObject({
      error: "macOS screen is currently locked.",
      code: "screen_locked",
      hint: "Unlock and retry.",
    });

    // Validation edges on run payload (empty code, oversize code, invalid timeout)
    expect((await postComputer(proxy.url, rwReg.voucher, { op: "run", params: { code: "" } })).status).toBe(400);
    expect((await postComputer(proxy.url, rwReg.voucher, { op: "run", params: { code: "a".repeat(130 * 1024) } })).status).toBe(400);
    expect((await postComputer(proxy.url, rwReg.voucher, { op: "run", params: { code: "return 1;", timeoutMs: 999_999 } })).status).toBe(400);
    expect((await postComputer(proxy.url, rwReg.voucher, "not-obj")).status).toBe(400);
  });

  it("disposes cleanly when proxy closes without ever initializing ComputerDriver", async () => {
    const upstream = await startDummyUpstream();
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const factory = vi.fn();
    const proxy = await startCredentialProxy(broker, { computerDriverFactory: factory });
    await proxy.close();
    expect(factory).not.toHaveBeenCalled();
  });

  it("collects object keys, finite numbers, top-level dataBase64, and deep nesting while skipping only inlined screenshot dataBase64 when opted in", () => {
    const deep: unknown = Array.from({ length: 30 }).reduce<unknown>((acc) => [acc], "DEEP_SECRET");
    const payload = {
      SECRET_KEY_NAME: 13812345678,
      nested: [42, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "ok", ""],
      dataBase64: "TOP_LEVEL_SECRET",
      screenshot: { format: "png", dataBase64: "iVBORw0KGgo=" },
      deep,
    };
    const fullScan = collectComputerPiiTexts(payload);
    expect(fullScan).toEqual(
      expect.arrayContaining(["SECRET_KEY_NAME", "13812345678", "42", "ok", "TOP_LEVEL_SECRET", "iVBORw0KGgo=", "DEEP_SECRET"]),
    );
    const sourceScan = collectComputerPiiTexts(payload, { skipInlinedScreenshotData: true });
    expect(sourceScan).toEqual(
      expect.arrayContaining(["SECRET_KEY_NAME", "13812345678", "42", "ok", "TOP_LEVEL_SECRET", "DEEP_SECRET"]),
    );
    expect(sourceScan).not.toContain("iVBORw0KGgo=");
    // Non-string screenshot.dataBase64 is NEVER skipped even when skipInlinedScreenshotData is true
    const nonStrScan = collectComputerPiiTexts(
      { screenshot: { dataBase64: { smuggled: "NON_STRING_SECRET" } } },
      { skipInlinedScreenshotData: true },
    );
    expect(nonStrScan).toContain("NON_STRING_SECRET");
  });
});

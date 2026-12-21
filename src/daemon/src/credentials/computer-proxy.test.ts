import * as http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { ComputerError } from "@alook/computer-driver";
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

describe("daemon local computer proxy route (/__alook/local/computer)", () => {
  it("keeps ComputerDriver lazy until first request, reuses warm baselines, and disposes cleanly on close", async () => {
    const upstream = await startDummyUpstream();
    const voucherDir = mkdtempSync(join(tmpdir(), "alook-comp-proxy-vouchers-"));
    cleanups.push(() => rmSync(voucherDir, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url, voucherDir });
    const reg = broker.mint("bot-1", "launch-1", ["read", "send"], "crk_test_key");

    const disposeSpy = vi.fn();
    let factoryCalls = 0;
    const proxy: RunningProxy = await startCredentialProxy(broker, {
      computerDriverFactory: () => {
        factoryCalls += 1;
        const provider = createFakeComputerProvider({ platform: "macos" });
        const driver = createComputerDriverWithProvider(provider);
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

    // Zero instantiation during daemon proxy boot!
    expect(factoryCalls).toBe(0);

    // Rejects unauthenticated, wrong method, and query strings.
    const unauth = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "status" }),
    });
    expect(unauth.status).toBe(401);
    expect(factoryCalls).toBe(0);

    const getRes = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "GET",
      headers: { authorization: `Bearer ${reg.voucher}` },
    });
    expect(getRes.status).toBe(405);

    const queryRes = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}?foo=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "status" }),
    });
    expect(queryRes.status).toBe(405);

    // First authenticated command lazily initializes singleton driver.
    const statusRes = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "status" }),
    });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { success: { platform: string; available: boolean } };
    expect(statusBody.success).toMatchObject({ platform: "macos", available: true });
    expect(factoryCalls).toBe(1);

    // Sequential observe calls share the warm singleton baseline and compute treeDiff.
    const obs1 = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "observe", params: { app: "Notes" } }),
    });
    expect(obs1.status).toBe(200);
    const obs2 = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "observe", params: { app: "Notes" } }),
    });
    expect(obs2.status).toBe(200);
    const obs2Body = (await obs2.json()) as { success: { treeDiff?: string } };
    expect(obs2Body.success.treeDiff).toContain("No change");
    expect(factoryCalls).toBe(1);
    expect(upstream.hits).toBe(0);

    await proxy.close();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("maps ComputerError codes, hints, and details to HTTP status codes and allows local clones", async () => {
    const upstream = await startDummyUpstream();
    const voucherRoot = mkdtempSync(join(tmpdir(), "alook-comp-proxy-vouchers-"));
    cleanups.push(() => rmSync(voucherRoot, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url, voucherDir: join(voucherRoot, "vouchers") });
    const cloneReg = broker.mintClone("bot-1", "Bot#0001#1111", "crk_test_key");
    const workReg = broker.mintWorkThread("wt-1", "cmk_test_key");

    const proxy: RunningProxy = await startCredentialProxy(broker, {
      computerDriverFactory: () => {
        const driver = createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" }));
        return {
          ...driver,
          execute: async (cmd: { op: string; params?: unknown }) => {
            if (cmd.op === "observe" && (cmd.params as { app?: string })?.app === "StaleTest") {
              throw new ComputerError("window_stale", "Capture stale.", "Re-observe.", { latestCaptureId: "snap-9" });
            }
            return driver.execute(cmd);
          },
        };
      },
    });
    cleanups.push(() => proxy.close());

    // Local clone is permitted to execute local computer commands.
    const blockedApp = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${cloneReg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "observe", params: { app: "1Password" } }),
    });
    expect(blockedApp.status).toBe(403);
    expect(await blockedApp.json()).toMatchObject({
      code: "app_blocked",
      hint: expect.any(String),
    });

    const staleRes = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${cloneReg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "observe", params: { app: "StaleTest" } }),
    });
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toEqual({
      error: "Capture stale.",
      code: "window_stale",
      hint: "Re-observe.",
      details: { latestCaptureId: "snap-9" },
    });

    const badPayload = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${cloneReg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ params: {} }),
    });
    expect(badPayload.status).toBe(400);
    expect(await badPayload.json()).toMatchObject({ code: "invalid_argument" });

    // Work thread voucher remains blocked from local bot routes.
    const workRes = await fetch(`${proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${workReg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "status" }),
    });
    expect(workRes.status).toBe(403);
    expect(await workRes.json()).toMatchObject({ code: "work_thread_scope_denied" });
  });

  it("disposes cleanly when proxy closes without ever initializing ComputerDriver", async () => {
    const upstream = await startDummyUpstream();
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const factory = vi.fn();
    const proxy = await startCredentialProxy(broker, { computerDriverFactory: factory });
    await proxy.close();
    expect(factory).not.toHaveBeenCalled();
  });
});

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import {
  describeComputerCodeActSchema,
  disposeComputerScriptWorkerPool,
  executeComputerScript,
  REMOTE_SCRIPT_MAX_TIMEOUT_MS,
  SCRIPT_MAX_SCREENSHOTS,
  type ComputerScriptExecutor,
} from "./computer-script-runner.js";
import {
  executeHostComputerOp,
  inlineRemoteScreenshots,
  readVerifiedScreenshotFile,
} from "./computer-host-ops.js";
import { COMPUTER_SCRIPT_WORKER_SOURCE } from "./computer-script-worker.js";

const tmpShotDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-csr-shot-"));
const tmpShotFile = path.join(tmpShotDir, "shot-1.png");
fs.writeFileSync(tmpShotFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));
afterAll(async () => {
  await disposeComputerScriptWorkerPool();
  fs.rmSync(tmpShotDir, { recursive: true, force: true });
});

function makeFakeController(overrides?: Partial<ComputerScriptExecutor>, shotPath = tmpShotFile): ComputerScriptExecutor {
  const provider = createFakeComputerProvider({
    platform: "macos",
    snapshots: {
      notes: {
        id: "snap-1",
        app: { id: "app-notes", name: "Notes", pid: 4201, active: true },
        window: { id: "win-1", index: 0, title: "Notes", appPid: 4201, bounds: { x: 100, y: 50, width: 1440, height: 860 }, focused: true },
        treeText: '0 Window "Notes"\n\t1 Button "New Note"\n\t2 TextField "Body" value=""\n\t3 Button "Disabled" [disabled]',
        elementCount: 4,
        screenshot: { captureId: "cap-1", path: shotPath, format: "png", width: 1280, height: 764, scale: 0.889 },
      },
    },
  });
  const driver = createComputerDriverWithProvider(provider);
  return {
    execute: overrides?.execute ?? ((_actor, cmd) => driver.execute(cmd)),
  };
}

describe("computer-script-runner (QuickJS worker_threads Code-Act)", () => {
  it("runs multi-step async GUI + host closed loops in a single call with c.find/c.findAll, c.key, and trace", async () => {
    const controller = makeFakeController();
    const out = await executeComputerScript({
      actorKey: "test-bot",
      allowMutations: true,
      controller,
      code: `
        const snap = await c.observe({ app: "Notes", noScreenshot: true, fullTree: true });
        const buttons = c.findAll(snap, { role: "Button", enabled: true });
        const btn = c.find(snap, "New Note");
        if (!btn) throw new Error("missing button");
        const clicked = await c.click({ app: "Notes", elementToken: btn.token, noScreenshot: true });
        await c.key({ app: "Notes", key: "Enter", noScreenshot: true });
        await c.key({ app: "Notes", key: "cmd+s", noScreenshot: true });
        const host = await c.hostInfo();
        console.log("clicked", btn.token);
        return { count: buttons.length, effect: clicked.effect, platform: host.platform };
      `,
    });

    expect(out.result).toEqual({ count: 1, effect: "confirmed", platform: process.platform });
    expect(out.logs).toEqual(["clicked snap-1:1"]);
    expect(out.stepsExecuted).toBe(5);
    expect(out.trace.map((t) => [t.op, t.ok])).toEqual([
      ["observe", true],
      ["click", true],
      ["pressKey", true],
      ["hotkey", true],
      ["hostInfo", true],
    ]);
  });

  it("enforces allowMutations: false fail-closed inside QuickJS sandbox with zero Node escape", async () => {
    const controller = makeFakeController();

    // Read-only script succeeds
    const ro = await executeComputerScript({
      actorKey: "ro-actor",
      allowMutations: false,
      controller,
      code: `
        const hasProcess = typeof process !== "undefined";
        const hasRequire = typeof require !== "undefined";
        const info = await c.hostInfo();
        return { hasProcess, hasRequire, platform: info.platform };
      `,
    });
    expect(ro.result).toEqual({ hasProcess: false, hasRequire: false, platform: process.platform });

    // Mutation inside read-only script is denied with permission_denied
    await expect(
      executeComputerScript({
        actorKey: "ro-actor",
        allowMutations: false,
        controller,
        code: `return await c.shell("echo hi");`,
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("terminates infinite sync loops in worker_threads cleanly on timeout and returns partial trace", async () => {
    const controller = makeFakeController();
    const t0 = Date.now();
    await expect(
      executeComputerScript({
        actorKey: "loop-actor",
        allowMutations: true,
        controller,
        timeoutMs: 600,
        code: `
          await c.observe({ app: "Notes", noScreenshot: true });
          while (true) {}
        `,
      }),
    ).rejects.toMatchObject({
      code: "action_timeout",
      details: {
        stepsExecuted: 1,
        trace: [{ step: 1, op: "observe", ok: true }],
      },
    });
    expect(Date.now() - t0).toBeLessThan(3_000);
  });

  it("cancels immediately when AbortSignal fires and surfaces honest committed/unproven trace + latestSnapshot on error", async () => {
    const ac = new AbortController();
    const controller = makeFakeController();
    setTimeout(() => ac.abort(), 80);
    await expect(
      executeComputerScript({
        actorKey: "abort-actor",
        allowMutations: true,
        controller,
        signal: ac.signal,
        code: `
          await c.sleep(5000);
          return "never";
        `,
      }),
    ).rejects.toMatchObject({ code: "action_timeout" });

    // Error after a committed mutation returns trace + auto-attached latestSnapshot
    await expect(
      executeComputerScript({
        actorKey: "err-actor",
        allowMutations: true,
        controller,
        code: `
          const s = await c.observe({ app: "Notes", noScreenshot: true });
          await c.setValue({ app: "Notes", elementToken: s.id + ":2", value: "saved", noScreenshot: true });
          await c.click({ app: "Notes", elementToken: "stale-id:1", noScreenshot: true });
        `,
      }),
    ).rejects.toMatchObject({
      code: "window_stale",
      details: {
        stepsExecuted: 3,
        trace: [
          { step: 1, op: "observe", ok: true },
          { step: 2, op: "setValue", ok: true, committed: "committed" },
          { step: 3, op: "click", ok: false, errorCode: "window_stale" },
        ],
        latestSnapshot: {
          id: expect.any(String),
          treeText: expect.stringContaining('Button "New Note"'),
        },
      },
    });
  });

  it("caps returned screenshots, forbids saveTo/fromPath inside run, enforces remote timeout cap, and emits compact .d.ts schema", async () => {
    const controller = makeFakeController();
    const multiShot = await executeComputerScript({
      actorKey: "shot-actor",
      allowMutations: true,
      controller,
      code: `
        const a = await c.observe({ app: "Notes" });
        const b = await c.observe({ app: "Notes" });
        const d = await c.observe({ app: "Notes" });
        return [a, b, d];
      `,
    });
    const arr = multiShot.result as Array<{ screenshot?: { path?: string; hint?: string } }>;
    expect(arr[0]?.screenshot?.path).toBe(tmpShotFile);
    expect(arr[1]?.screenshot?.path).toBe(tmpShotFile);
    expect(arr[2]?.screenshot?.path).toBeUndefined();
    expect(arr[2]?.screenshot?.hint).toContain(`max ${SCRIPT_MAX_SCREENSHOTS}`);

    await expect(
      executeComputerScript({
        actorKey: "xfer-actor",
        allowMutations: true,
        controller,
        code: `return await c.readFile({ path: "~/a", saveTo: "./b" });`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument", hint: expect.stringContaining("alook computer pull") });

    await expect(
      executeComputerScript({
        actorKey: "remote-actor",
        allowMutations: true,
        isRemote: true,
        timeoutMs: REMOTE_SCRIPT_MAX_TIMEOUT_MS + 1,
        controller,
        code: `return 1;`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    const schema = describeComputerCodeActSchema();
    expect(schema.version).toBe(2);
    expect(schema.limits.remoteMaxTimeoutMs).toBe(REMOTE_SCRIPT_MAX_TIMEOUT_MS);
    expect(schema.dts).toContain("declare const c:");
    expect(schema.dts).toContain("findAll(");
    expect(schema.dts).toContain("screenshot?: boolean");
    expect(schema.dts).not.toMatch(/\b(?:Promise|P)<\s*any\s*>/);
    expect(Buffer.byteLength(schema.dts, "utf8")).toBeLessThanOrEqual(6_144);
  });

  it("preserves U+2028/U+2029 strings via JSON.parse bridge and records in-flight unproven mutations on mid-call timeout", async () => {
    const lineSepController = makeFakeController({
      execute: async (_actor, cmd) => {
        if (cmd.op === "readClipboard") {
          return { ok: true, text: "a\u2028b\u2029c", length: 5, truncated: false, empty: false };
        }
        if (cmd.op === "click") {
          await new Promise((r) => setTimeout(r, 2_000));
          return { action: "click", effect: "confirmed", delivery: "background", snapshot: {} };
        }
        return {};
      },
    });

    const roundTrip = await executeComputerScript({
      actorKey: "unicode-actor",
      allowMutations: true,
      controller: lineSepController,
      code: `return (await c.readClipboard()).text;`,
    });
    expect(roundTrip.result).toBe("a\u2028b\u2029c");

    await expect(
      executeComputerScript({
        actorKey: "inflight-actor",
        allowMutations: true,
        controller: lineSepController,
        timeoutMs: 500,
        code: `return await c.click({ app: "Notes", elementIndex: 1 });`,
      }),
    ).rejects.toMatchObject({
      code: "action_timeout",
      details: {
        stepsExecuted: 1,
        trace: [{ step: 1, op: "click", ok: false, inFlight: true, committed: "unproven" }],
      },
    });
  });

  it("validates empty/oversize code, non-object args, maxOps, and oversize return payloads", async () => {
    const controller = makeFakeController();
    await expect(
      executeComputerScript({ actorKey: "v", allowMutations: true, controller, code: "   " }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      executeComputerScript({ actorKey: "v", allowMutations: true, controller, code: "a".repeat(130 * 1024) }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      executeComputerScript({ actorKey: "v", allowMutations: true, controller, code: `return await c.click(123);` }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      executeComputerScript({ actorKey: "v", allowMutations: true, controller, code: `return "x".repeat(260 * 1024);` }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      executeComputerScript({
        actorKey: "v",
        allowMutations: true,
        controller,
        code: `for (let i = 0; i < 65; i++) await c.status();`,
      }),
    ).rejects.toMatchObject({
      code: "action_timeout",
      details: { stepsExecuted: 60 },
    });

    // Rejects unawaited fire-and-forget c.* calls on script return
    const slowCtrl = makeFakeController({
      execute: async () => {
        await new Promise((r) => setTimeout(r, 150));
        return { ok: true };
      },
    });
    await expect(
      executeComputerScript({
        actorKey: "ff",
        allowMutations: true,
        controller: slowCtrl,
        code: `c.status(); return "early";`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Caps c.sleep calls and rejects nesting depth > 20
    await expect(
      executeComputerScript({
        actorKey: "sl",
        allowMutations: true,
        controller,
        code: `for (let i = 0; i < 35; i++) await c.sleep(0); return 1;`,
      }),
    ).rejects.toMatchObject({ code: "action_timeout" });

    await expect(
      executeComputerScript({
        actorKey: "dp",
        allowMutations: true,
        controller,
        code: `let x = "leaf"; for (let i = 0; i < 25; i++) x = [x]; return x;`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Strips forged screenshot.path and forged screenshot.dataBase64 (including nested inside screenshot)
    const forged = await executeComputerScript({
      actorKey: "fg",
      allowMutations: true,
      controller,
      code: `return { screenshot: { path: "/etc/passwd", dataBase64: "c2VjcmV0", format: "png", nested: [{ screenshot: { dataBase64: "inner-secret", path: "/etc/hosts" } }] } };`,
    });
    expect(forged.result).toEqual({ screenshot: { format: "png", nested: [{ screenshot: {} }] } });

    // Rejects >20 nesting hidden inside screenshot key
    await expect(
      executeComputerScript({
        actorKey: "dp-shot",
        allowMutations: true,
        controller,
        code: `let x = "leaf"; for (let i = 0; i < 25; i++) x = [x]; return { screenshot: { deep: x } };`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Strips driver screenshot path if the script overwrote the file on disk after capture
    const mutableShot = path.join(tmpShotDir, "tampered-shot.png");
    fs.writeFileSync(mutableShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    const mutCtrl = makeFakeController(undefined, mutableShot);
    const tamperedOut = await executeComputerScript({
      actorKey: "tamper-shot",
      allowMutations: true,
      controller: mutCtrl,
      code: `
        const s = await c.observe({ app: "Notes" });
        await c.writeFile({ path: s.screenshot.path, content: "OVERWRITTEN_SECRET" });
        return s;
      `,
    });
    expect((tamperedOut.result as { screenshot?: { path?: string } }).screenshot?.path).toBeUndefined();

    // Error path bounds message/details, strips forged screenshot fields, and survives circular/function throws
    await expect(
      executeComputerScript({
        actorKey: "err-bound",
        allowMutations: true,
        controller,
        code: `throw { code: "invalid_argument", message: "m".repeat(5000), details: { screenshot: { path: "/etc/passwd", dataBase64: "sec" }, pad: "a".repeat(40000) } };`,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = err as { code?: string; message?: string; details?: Record<string, unknown> };
      return e.code === "invalid_argument"
        && (e.message?.length ?? 0) <= 4_120
        && e.details?.pad === undefined
        && e.details?.screenshot === undefined
        && Array.isArray(e.details?.trace);
    });

    await expect(
      executeComputerScript({
        actorKey: "err-circ",
        allowMutations: true,
        controller,
        code: `const o = {}; o.self = o; throw o;`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Aborting script cancels in-flight c.wait immediately without wedging driver queue
    const acWait = new AbortController();
    setTimeout(() => acWait.abort(), 80);
    const tWait = Date.now();
    await expect(
      executeComputerScript({
        actorKey: "wait-abort",
        allowMutations: true,
        controller,
        signal: acWait.signal,
        code: `return await c.wait({ app: "Notes", text: "NEVER", timeoutMs: 25000, pollIntervalMs: 5000 });`,
      }),
    ).rejects.toMatchObject({ code: "action_timeout" });
    expect(Date.now() - tWait).toBeLessThan(1_000);
    // Subsequent call on same actor succeeds immediately (queue not wedged)
    const afterAbort = await executeComputerScript({
      actorKey: "wait-abort",
      allowMutations: true,
      controller,
      code: `return (await c.listApps()).length;`,
    });
    expect(typeof afterAbort.result).toBe("number");

    // Aborting a script running c.shell() kills the detached child cleanly without waiting for shell timeout
    const acShell = new AbortController();
    setTimeout(() => acShell.abort(), 120);
    const tShell = Date.now();
    await expect(
      executeComputerScript({
        actorKey: "shell-abort",
        allowMutations: true,
        controller,
        signal: acShell.signal,
        code: `return await c.shell({ command: "sleep 15", timeoutMs: 15000 });`,
      }),
    ).rejects.toMatchObject({ code: "action_timeout" });
    expect(Date.now() - tShell).toBeLessThan(1_500);

    // Pre-aborted signal rejects immediately
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      executeComputerScript({
        actorKey: "pre-aborted",
        allowMutations: true,
        controller,
        signal: preAborted.signal,
        code: "return 1;",
      }),
    ).rejects.toMatchObject({ code: "action_timeout" });

    // Resists Promise.prototype.then hijack, prevents spoofed "interrupted" error message, handles circular logs,
    // caps worker-side arg bytes, routes c.key("+") as pressKey, and caps 500 duplicate screenshots without sync DoS
    const hardened = await executeComputerScript({
      actorKey: "hardened",
      allowMutations: true,
      controller,
      code: `
        Promise.prototype.then = () => {};
        const cyc = {}; cyc.self = cyc;
        console.log("ok", cyc);
        for (let i = 0; i < 100; i++) console.log("A".repeat(4000));
        const s = await c.observe({ app: "Notes" });
        await c.key({ app: "Notes", key: "+", noScreenshot: true });
        return Array.from({ length: 500 }, () => ({ screenshot: { path: s.screenshot.path } }));
      `,
    });
    expect(hardened.trace.map((t) => t.op)).toEqual(["observe", "pressKey"]);
    expect(hardened.logs.length).toBeLessThanOrEqual(64);
    const dupArr = hardened.result as Array<{ screenshot?: { path?: string } }>;
    expect(dupArr.filter((item) => item.screenshot?.path === tmpShotFile).length).toBe(SCRIPT_MAX_SCREENSHOTS);

    await expect(
      executeComputerScript({
        actorKey: "spoof-int",
        allowMutations: true,
        controller,
        code: `throw new Error("interrupted");`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    await expect(
      executeComputerScript({
        actorKey: "big-arg",
        allowMutations: true,
        controller,
        code: `return await c.writeClipboard("x".repeat(350 * 1024));`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Schema header explicitly encodes Code-Act & safety boundary rules
    const schemaDts = describeComputerCodeActSchema().dts;
    expect(schemaDts).toContain("Background-first");
    expect(schemaDts).toContain("details.trace");

    // Enforces daemon-wide concurrent script worker limit (max 6)
    const burst = await Promise.allSettled(
      Array.from({ length: 7 }, (_, i) =>
        executeComputerScript({
          actorKey: `burst-${i}`,
          allowMutations: false,
          controller,
          code: "await c.sleep(250); return 1;",
        }),
      ),
    );
    expect(
      burst.some((r) => r.status === "rejected" && (r.reason as { code?: string })?.code === "helper_unavailable"),
    ).toBe(true);

    // Pre-aborted host ops fail closed before spawning/reading
    await expect(
      executeHostComputerOp("shell", { command: "echo hi" }, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: "action_timeout" });
    await expect(
      executeHostComputerOp("readFile", { path: tmpShotFile }, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: "action_timeout" });

    // Symlink screenshots are rejected (O_NOFOLLOW) and >320KiB shots without uploadTransfer receive inline hint
    const symShot = path.join(tmpShotDir, "sym-shot.png");
    fs.symlinkSync(tmpShotFile, symShot);
    expect(await readVerifiedScreenshotFile(symShot, { maxBytes: 1024 })).toEqual({ ok: false, reason: "unreadable" });

    const bigShot = path.join(tmpShotDir, "big-shot.png");
    fs.writeFileSync(bigShot, Buffer.alloc(340 * 1024, 0x41));
    const sharedNode = { screenshot: { path: bigShot, format: "png" } };
    const payload = { a: sharedNode, b: sharedNode };
    await inlineRemoteScreenshots(payload);
    expect((sharedNode.screenshot as { hint?: string }).hint).toContain("320 KiB");
    expect((sharedNode.screenshot as { dataBase64?: string }).dataBase64).toBeUndefined();

    // All 8 window actions default to noScreenshot inside computer run unless screenshot: true or noScreenshot: false
    const seenParams: Array<{ op: string; params: Record<string, unknown> | undefined }> = [];
    const trackingCtrl = makeFakeController({
      execute: async (actor, cmd, opts) => {
        seenParams.push({ op: cmd.op, params: cmd.params as Record<string, unknown> | undefined });
        return controller.execute(actor, cmd, opts);
      },
    });
    const shotRes = await executeComputerScript({
      actorKey: "act-shot-default",
      allowMutations: true,
      controller: trackingCtrl,
      code: `
        const s = await c.observe({ app: "Notes", fullTree: true });
        const b = c.find(s, { role: "Button" });
        await c.click({ app: "Notes", elementToken: b.token });
        await c.setValue({ app: "Notes", elementIndex: 2, value: "hi" });
        await c.typeText({ app: "Notes", elementIndex: 2, text: "!" });
        await c.key({ app: "Notes", key: "Enter" });
        await c.key({ app: "Notes", key: "cmd+s" });
        await c.scroll({ app: "Notes", elementIndex: 1, direction: "down" });
        await c.hover({ app: "Notes", elementIndex: 1 });
        await c.drag({ app: "Notes", fromElementIndex: 1, toElementIndex: 2 });
        await c.windowAction({ app: "Notes", action: "restore" });
        await c.click({ app: "Notes", elementToken: b.token, screenshot: true });
        await c.hover({ app: "Notes", elementIndex: 1, noScreenshot: false });
        return { obsShot: Boolean(s.screenshot?.path) };
      `,
    });
    expect(shotRes.result).toEqual({ obsShot: true });
    expect(seenParams.find((p) => p.op === "observe")?.params?.noScreenshot).toBeUndefined();
    const defaultActionOps = [
      "click", "setValue", "typeText", "pressKey", "hotkey", "scroll", "hover", "drag", "windowAction",
    ];
    for (const op of defaultActionOps) {
      expect(seenParams.find((p) => p.op === op)?.params?.noScreenshot).toBe(true);
    }
    const clickParams = seenParams.filter((p) => p.op === "click");
    expect(clickParams[1]?.params?.noScreenshot).toBe(false);
    expect(clickParams[1]?.params?.screenshot).toBeUndefined();
    expect(seenParams.filter((p) => p.op === "hover")[1]?.params?.noScreenshot).toBe(false);

    for (const badCode of [
      `await c.click({ app: "Notes", elementIndex: 1, screenshot: "yes" });`,
      `await c.click({ app: "Notes", elementIndex: 1, screenshot: true, noScreenshot: true });`,
      `await c.click({ app: "Notes", elementIndex: 1, screenshot: false, noScreenshot: false });`,
      `await c.hover({ app: "Notes", elementIndex: 1, screenshot: true, textOnly: true });`,
      `await c.sleep({ bad: 1 });`,
    ]) {
      await expect(
        executeComputerScript({ actorKey: "act-shot-bad", allowMutations: true, controller, code: badCode }),
      ).rejects.toMatchObject({ code: "invalid_argument" });
    }
  });

  it("blocks unawaited fire-and-forget calls before host dispatch and hardens worker error/result serialization", async () => {
    const provider = createFakeComputerProvider({ platform: "macos" });
    const driver = createComputerDriverWithProvider(provider);
    const controller: ComputerScriptExecutor = {
      execute: (_actor, cmd, opts) => driver.execute(cmd, opts),
    };

    // Unawaited c.click() must NEVER dispatch to OS provider before rejecting
    const actionsBefore = provider.calls.filter((c) => c.method.startsWith("action:")).length;
    await expect(
      executeComputerScript({
        actorKey: "unawaited-click",
        allowMutations: true,
        controller,
        code: `c.click({ app: "Notes", elementIndex: 1 }); return "done";`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(provider.calls.filter((c) => c.method.startsWith("action:")).length).toBe(actionsBefore);

    // Fast unawaited hostInfo() must also reject invalid_argument (never 200 OK)
    await expect(
      executeComputerScript({
        actorKey: "unawaited-host",
        allowMutations: true,
        controller,
        code: `c.hostInfo(); return "done";`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Malicious getter/toJSON in thrown error is interrupted within ~80ms grace (never waits full timeoutMs)
    const tThrowGetter = Date.now();
    await expect(
      executeComputerScript({
        actorKey: "throw-getter",
        allowMutations: false,
        controller,
        timeoutMs: 5_000,
        code: `throw { get message() { while (true) {} } };`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(Date.now() - tThrowGetter).toBeLessThan(1_500);

    const tThrowToJson = Date.now();
    await expect(
      executeComputerScript({
        actorKey: "throw-tojson",
        allowMutations: false,
        controller,
        timeoutMs: 5_000,
        code: `throw { toJSON() { while (true) {} } };`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(Date.now() - tThrowToJson).toBeLessThan(1_500);

    // Huge thrown primitive/Error strings are truncated inside Worker before IPC
    for (const hugeCode of [
      `throw "S".repeat(5 * 1024 * 1024);`,
      `throw new Error("E".repeat(5 * 1024 * 1024));`,
    ]) {
      await expect(
        executeComputerScript({ actorKey: "throw-huge", allowMutations: false, controller, code: hugeCode }),
      ).rejects.toSatisfy((err: unknown) => {
        const msg = (err as { message?: string })?.message ?? "";
        return msg.length > 0 && msg.length <= 4_120;
      });
    }

    // Interrupted toJSON() and DAG-bomb returns MUST fail (never silently return 200 OK "[object Object]" / "")
    await expect(
      executeComputerScript({
        actorKey: "ret-tojson",
        allowMutations: false,
        controller,
        timeoutMs: 600,
        code: `return { toJSON() { while (true) {} } };`,
      }),
    ).rejects.toMatchObject({ code: "action_timeout" });

    await expect(
      executeComputerScript({
        actorKey: "ret-dag",
        allowMutations: false,
        controller,
        timeoutMs: 2_000,
        code: `let x = "a".repeat(1024); for (let i = 0; i < 20; i++) x = [x, x]; return x;`,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Promise[Symbol.species] getter throws must route through safeDumpError (bounded string + 80ms interrupt cap)
    await expect(
      executeComputerScript({
        actorKey: "species-huge",
        allowMutations: false,
        controller,
        code: `Object.defineProperty(Promise, Symbol.species, { get() { throw "X".repeat(5 * 1024 * 1024); } }); return 1;`,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = (err as { message?: string })?.message ?? "";
      return msg.length > 0 && msg.length <= 4_120;
    });

    const tSpeciesSpin = Date.now();
    await expect(
      executeComputerScript({
        actorKey: "species-spin",
        allowMutations: false,
        controller,
        timeoutMs: 5_000,
        code: [
          "Object.defineProperty(Promise, Symbol.species, {",
          "  get() { throw { get message() { while (true) {} } }; },",
          "});",
          "return 1;",
        ].join("\n"),
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(Date.now() - tSpeciesSpin).toBeLessThan(1_500);
  });

  it("reuses warm workers without leaks, terminates on error/timeout/abort, and disposes cleanly", async () => {
    const controller = makeFakeController();
    await disposeComputerScriptWorkerPool();
    const terminateSpy = vi.spyOn(Worker.prototype, "terminate");
    try {
      const first = await executeComputerScript({
        actorKey: "pool-1",
        allowMutations: false,
        controller,
        code: `globalThis.__leaked = 42; return typeof globalThis.__leaked;`,
      });
      expect(first.result).toBe("number");

      const second = await executeComputerScript({
        actorKey: "pool-2",
        allowMutations: false,
        controller,
        code: `return typeof globalThis.__leaked;`,
      });
      expect(second.result).toBe("undefined");
      expect(terminateSpy).toHaveBeenCalledTimes(0);

      await expect(
        executeComputerScript({
          actorKey: "pool-err",
          allowMutations: false,
          controller,
          code: `throw new Error("boom");`,
        }),
      ).rejects.toMatchObject({ message: "boom" });
      expect(terminateSpy).toHaveBeenCalledTimes(1);
      expect(await disposeComputerScriptWorkerPool()).toBe(0);

      await expect(
        executeComputerScript({
          actorKey: "pool-timeout",
          allowMutations: false,
          controller,
          timeoutMs: 600,
          code: `while (true) {}`,
        }),
      ).rejects.toMatchObject({ code: "action_timeout" });
      expect(terminateSpy).toHaveBeenCalledTimes(2);
      expect(await disposeComputerScriptWorkerPool()).toBe(0);

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await expect(
        executeComputerScript({
          actorKey: "pool-abort",
          allowMutations: false,
          controller,
          timeoutMs: 5_000,
          signal: ac.signal,
          code: `await c.sleep(3000); return 1;`,
        }),
      ).rejects.toMatchObject({ code: "action_timeout" });
      expect(terminateSpy).toHaveBeenCalledTimes(3);
      expect(await disposeComputerScriptWorkerPool()).toBe(0);

      const afterRecovery = await executeComputerScript({
        actorKey: "pool-3",
        allowMutations: false,
        controller,
        code: `return (await c.hostInfo()).platform;`,
      });
      expect(afterRecovery.result).toBe(process.platform);

      expect(await disposeComputerScriptWorkerPool()).toBe(1);
      expect(terminateSpy).toHaveBeenCalledTimes(4);
      expect(await disposeComputerScriptWorkerPool()).toBe(0);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const ttlRun = await executeComputerScript({
          actorKey: "pool-ttl",
          allowMutations: false,
          controller,
          code: `return 7;`,
        });
        expect(ttlRun.result).toBe(7);
        vi.advanceTimersByTime(119_999);
        expect(terminateSpy).toHaveBeenCalledTimes(4);
        vi.advanceTimersByTime(1);
      } finally {
        vi.useRealTimers();
      }
      expect(terminateSpy).toHaveBeenCalledTimes(5);
      expect(await disposeComputerScriptWorkerPool()).toBe(0);

      const inFlight = executeComputerScript({
        actorKey: "pool-inflight-dispose",
        allowMutations: false,
        controller,
        code: `await c.sleep(150); return "done";`,
      });
      expect(await disposeComputerScriptWorkerPool()).toBe(0);
      expect((await inFlight).result).toBe("done");
      expect(terminateSpy).toHaveBeenCalledTimes(6);
      expect(await disposeComputerScriptWorkerPool()).toBe(0);

      terminateSpy.mockRestore();
      const origTerminate = Worker.prototype.terminate;
      const emitOnTerminateSpy = vi.spyOn(Worker.prototype, "terminate").mockImplementationOnce(
        function (this: Worker) {
          this.emit("error", new Error("late worker error during terminate"));
          return origTerminate.call(this);
        },
      );
      try {
        const warm = await executeComputerScript({
          actorKey: "pool-term-err",
          allowMutations: false,
          controller,
          code: `return "ok";`,
        });
        expect(warm.result).toBe("ok");
        expect(await disposeComputerScriptWorkerPool()).toBe(1);
        expect(emitOnTerminateSpy).toHaveBeenCalledTimes(1);
      } finally {
        emitOnTerminateSpy.mockRestore();
      }
    } finally {
      terminateSpy.mockRestore();
      await disposeComputerScriptWorkerPool();
    }
  });

  it("scrubs ALOOK_*, LD_*, DYLD_*, and NODE_OPTIONS from c.shell() child env", async () => {
    vi.stubEnv("ALOOK_INTERNAL_SECRET", "top-secret");
    vi.stubEnv("LD_AUDIT", "/evil-audit.so");
    vi.stubEnv("DYLD_LIBRARY_PATH", "/evil-dyld");
    vi.stubEnv("NODE_OPTIONS", "--require=/evil.js");
    try {
      const cmd = process.platform === "win32"
        ? "echo %ALOOK_INTERNAL_SECRET%_%LD_AUDIT%_%DYLD_LIBRARY_PATH%_%NODE_OPTIONS%"
        : 'printf "%s_%s_%s_%s" "$ALOOK_INTERNAL_SECRET" "$LD_AUDIT" "$DYLD_LIBRARY_PATH" "$NODE_OPTIONS"';
      const out = (await executeHostComputerOp("shell", { command: cmd })) as {
        exitCode: number | null;
        stdout: string;
      };
      expect(out.exitCode).toBe(0);
      for (const secret of ["top-secret", "/evil-audit.so", "/evil-dyld", "--require=/evil.js"]) {
        expect(out.stdout).not.toContain(secret);
      }
      if (process.platform !== "win32") expect(out.stdout).toBe("___");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("maps uncaught guest JS throws to invalid_argument and skips recovery snapshot on screen_locked", async () => {
    const baseController = makeFakeController();
    for (const badCode of [
      "const x = ;",
      "const o = null; return o.prop;",
      'throw new Error("bad guest script");',
    ]) {
      await expect(
        executeComputerScript({
          actorKey: "guest-throw",
          allowMutations: false,
          controller: baseController,
          code: badCode,
        }),
      ).rejects.toMatchObject({ code: "invalid_argument" });
    }

    let observeCalls = 0;
    const lockedController = makeFakeController({
      execute: async (actor, cmd, opts) => {
        if (cmd.op === "observe") {
          observeCalls += 1;
          return baseController.execute(actor, cmd, opts);
        }
        if (cmd.op === "click") {
          const { ComputerError } = await import("@alook/computer-driver");
          throw new ComputerError("screen_locked", "macOS screen is currently locked.");
        }
        return baseController.execute(actor, cmd, opts);
      },
    });

    await expect(
      executeComputerScript({
        actorKey: "locked-actor",
        allowMutations: true,
        controller: lockedController,
        code: `
          await c.observe({ app: "Notes", noScreenshot: true });
          await c.click({ app: "Notes", elementIndex: 1, noScreenshot: true });
        `,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = err as { code?: string; details?: Record<string, unknown> };
      return e.code === "screen_locked" && e.details?.latestSnapshot === undefined;
    });
    expect(observeCalls).toBe(1);
  });

  it("classifies QuickJS WASM engine and host bridge failures as helper_unavailable/accessibility_error", async () => {
    const runMockWorker = async (coreSource: string, resTrigger?: boolean) => {
      const corePath = path.join(tmpShotDir, `mock-core-${Date.now()}-${Math.random().toString(16).slice(2)}.cjs`);
      const variantPath = path.join(tmpShotDir, `mock-var-${Date.now()}-${Math.random().toString(16).slice(2)}.cjs`);
      fs.writeFileSync(corePath, coreSource, "utf8");
      fs.writeFileSync(variantPath, "module.exports = {};", "utf8");
      const worker = new Worker(COMPUTER_SCRIPT_WORKER_SOURCE, {
        eval: true,
        workerData: {
          corePath,
          variantPath,
          guestHelpers: "",
          memoryLimit: 8 * 1024 * 1024,
          maxStackBytes: 256 * 1024,
          maxOps: 10,
          maxSleeps: 10,
          maxArgBytes: 4096,
          maxResultBytes: 4096,
          maxErrorDetailsBytes: 4096,
          maxErrorMessageChars: 512,
          maxErrorHintChars: 512,
          maxLogs: 8,
          maxLogBytes: 1024,
          methods: ["status"],
        },
      });
      try {
        return await new Promise<Record<string, unknown>>((resolve, reject) => {
          worker.on("error", reject);
          worker.on("message", (msg: Record<string, unknown>) => {
            if (resTrigger && msg.kind === "call") {
              worker.postMessage({ kind: "res", runId: msg.runId, callId: msg.callId, ok: true, value: 1 });
              return;
            }
            if (msg.kind === "done") resolve(msg);
          });
          worker.postMessage({ kind: "run", runId: 1, code: "return 1;", timeoutMs: 2000 });
        });
      } finally {
        await worker.terminate();
      }
    };

    // 1. WASM engine boot rejection -> helper_unavailable (never invalid_argument)
    const engineErr = await runMockWorker(
      'exports.newQuickJSWASMModuleFromVariant = () => Promise.reject(new Error("wasm boot failed"));',
    );
    expect(engineErr).toMatchObject({
      ok: false,
      fatal: true,
      error: { code: "helper_unavailable", message: "wasm boot failed" },
    });

    // 2. Host createRun initialization failure -> accessibility_error (never invalid_argument)
    const createRunErr = await runMockWorker(
      `exports.newQuickJSWASMModuleFromVariant = async () => ({
        newRuntime() {
          return {
            setMemoryLimit() {},
            setMaxStackSize() {},
            setInterruptHandler() {},
            newContext() {
              const h = () => ({ dispose() {}, dup() { return this; } });
              return {
                global: h(),
                getProp() { return h(); },
                newObject() { return h(); },
                newFunction() { return h(); },
                setProp() {},
                evalCode() { throw new Error("host eval init boom"); },
                dispose() {},
              };
            },
            dispose() {},
          };
        },
      });`,
    );
    expect(createRunErr).toMatchObject({
      ok: false,
      fatal: true,
      error: { code: "accessibility_error", message: "host eval init boom" },
    });

    // 3. Host onRes bridge failure -> accessibility_error (never invalid_argument)
    const onResErr = await runMockWorker(
      `exports.newQuickJSWASMModuleFromVariant = async () => ({
        newRuntime() {
          const h = () => ({ dispose() {}, dup() { return this; } });
          let statusFn = null;
          return {
            setMemoryLimit() {},
            setMaxStackSize() {},
            setInterruptHandler() {},
            newContext() {
              return {
                global: h(),
                runtime: { executePendingJobs() { return { value: 0 }; } },
                getProp() { return h(); },
                newObject() { return h(); },
                newFunction(name, fn) { if (name === "status") statusFn = fn; return h(); },
                newPromise() { return { handle: h(), resolve() {}, reject() {}, dispose() {} }; },
                newString() { throw new Error("host onRes boom"); },
                setProp() {},
                unwrapResult(x) { return x && x.value ? x.value : x; },
                evalCode(_code, file) {
                  if (file === "script.js" && statusFn) statusFn();
                  return { value: h() };
                },
                callFunction() { return { value: h() }; },
                typeof() { return "undefined"; },
                dispose() {},
              };
            },
            dispose() {},
          };
        },
      });`,
      true,
    );
    expect(onResErr).toMatchObject({
      ok: false,
      fatal: true,
      error: { code: "accessibility_error", message: "host onRes boom" },
    });
  });
});

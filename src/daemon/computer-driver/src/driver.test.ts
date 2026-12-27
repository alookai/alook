import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COMPUTER_COMMAND_OPS,
  ComputerError,
  formatElementToken,
  parseElementToken,
  type ComputerAuthorizationContext,
  type ComputerSnapshot,
} from "./contract.js";
import { createComputerDriver } from "./driver.js";
import { resolveNativeAssetPath } from "./host-process.js";
import {
  isComputerMutationOp,
  isKnownComputerOp,
} from "./contract.js";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "./testing/index.js";
import { NO_TREE_CHANGE_MESSAGE } from "./tree.js";

function makeSnapshot(id: string, treeText: string, overrides: Partial<ComputerSnapshot> = {}): ComputerSnapshot {
  return {
    id,
    app: { id: "app-notes", name: "Notes", pid: 4201, bundleId: "com.example.notes", active: true },
    window: { id: "win-1", index: 0, title: "Notes — Inbox", appPid: 4201, focused: true },
    treeText,
    elementCount: treeText.split("\n").length,
    ...overrides,
  };
}

describe("ComputerDriver conformance", () => {
  it("hard-blocks OS security prompts, password managers, and system shortcuts before provider calls", async () => {
    const provider = createFakeComputerProvider();
    const driver = createComputerDriverWithProvider(provider);

    await expect(driver.observe({ app: "SecurityAgent" })).rejects.toMatchObject({ code: "security_prompt_blocked" });
    await expect(driver.observe({ app: "CredentialUIBroker" })).rejects.toMatchObject({ code: "security_prompt_blocked" });
    await expect(driver.observe({ app: "polkit-gnome-authentication-agent" })).rejects.toMatchObject({ code: "security_prompt_blocked" });
    await expect(driver.observe({ app: "1Password" })).rejects.toMatchObject({ code: "app_blocked" });
    await expect(driver.hotkey({ app: "Notes", key: "Cmd+Q" })).rejects.toMatchObject({ code: "system_shortcut_blocked" });
    await expect(driver.pressKey({ app: "Notes", key: "Shift+Cmd+Q" })).rejects.toMatchObject({ code: "system_shortcut_blocked" });
    expect(provider.calls).toHaveLength(0);

    const allowed = await driver.hotkey({ app: "Notes", key: "Cmd+Q", allowSystemShortcut: true });
    expect(allowed.effect).toBe("confirmed");
    expect(allowed.committed).toBeUndefined();
    expect(provider.calls.some((c) => c.method === "action:hotkey")).toBe(true);

    // Order-independent reversed/malformed combos are caught & canonicalized before provider
    await expect(driver.hotkey({ app: "Notes", key: "Q+Cmd" })).rejects.toMatchObject({ code: "system_shortcut_blocked" });
    await expect(driver.hotkey({ app: "Notes", key: "+Cmd+Q" })).rejects.toMatchObject({ code: "invalid_argument" });
    await driver.hotkey({ app: "Notes", key: "C+Cmd" });
    const lastHotkey = provider.calls.filter((c) => c.method === "action:hotkey").at(-1);
    expect(lastHotkey?.params).toMatchObject({ key: "meta+c" });
  });

  it("blocks launchApp before calling provider and blocks listWindows on PIDs resolving to blocked apps", async () => {
    const provider = createFakeComputerProvider({
      apps: [
        { id: "app-notes", name: "Notes", pid: 4201, bundleId: "com.example.notes" },
        { id: "app-pw", name: "Passwords", pid: 9999, bundleId: "com.apple.Passwords" },
      ],
    });
    const driver = createComputerDriverWithProvider(provider);

    await expect(driver.launchApp({ app: "1Password" })).rejects.toMatchObject({ code: "app_blocked" });
    expect(provider.calls).toHaveLength(0);

    await expect(driver.listWindows({ app: "pid:9999" })).rejects.toMatchObject({ code: "app_blocked" });
    expect(provider.calls.some((c) => c.method === "listWindows")).toBe(false);
  });

  it("does not corrupt full-window baseline on subtree observe or erase captureId on noScreenshot", async () => {
    let seq = 0;
    const provider = createFakeComputerProvider({
      snapshots: {
        notes: (params) => {
          seq += 1;
          if (params.elementIndex !== undefined) {
            return makeSnapshot(`sub-${seq}`, '0 Button "SubOnly"');
          }
          return makeSnapshot(`snap-${seq}`, '0 Window "Notes"\n\t1 Button "Save"', {
            screenshot: params.noScreenshot ? undefined : { path: `/tmp/shot-${seq}.png`, format: "png" },
          });
        },
      },
    });
    const driver = createComputerDriverWithProvider(provider);

    // First observation with noScreenshot must NOT produce a valid captureId
    const noShotFirst = await driver.observe({ app: "Notes", noScreenshot: true });
    await expect(
      driver.click({ app: "Notes", x: 5, y: 5, captureId: noShotFirst.id }),
    ).rejects.toMatchObject({ code: "window_stale" });

    // Full observation with screenshot records both snapshotId and captureId
    const full = await driver.observe({ app: "Notes" });
    expect(full.screenshot?.captureId).toBe(full.id);

    // Subtree observe(elementIndex) must NOT overwrite full-window baseline or invalidate full.id token
    const sub = await driver.observe({ app: "Notes", elementIndex: 1 });
    expect(sub.treeText).toBe('0 Button "SubOnly"');
    const clickAfterSub = await driver.click({ app: "Notes", elementToken: formatElementToken(full.id, 1) });
    expect(clickAfterSub.effect).toBe("confirmed");

    // Subsequent noScreenshot observe must preserve prior valid captureId
    await driver.observe({ app: "Notes", noScreenshot: true });
    const coordClick = await driver.click({ app: "Notes", x: 10, y: 10, captureId: clickAfterSub.snapshot.id });
    expect(coordClick.effect).toBe("confirmed");
  });

  it("rejects invalid screenshotScale, screenshotMaxEdge, scroll amount, and click button", async () => {
    const driver = createComputerDriverWithProvider(createFakeComputerProvider());
    await expect(driver.observe({ app: "Notes", screenshotScale: 0 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.observe({ app: "Notes", screenshotMaxEdge: 0 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.scroll({ app: "Notes", direction: "down", amount: 0 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.click({ app: "Notes", x: 1, y: 2, button: "bogus" as "left" })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("blocks resolved credential manager and security prompt metadata returned by provider", async () => {
    const provider = createFakeComputerProvider({
      snapshots: {
        secretalias: makeSnapshot("s-1", '0 Window "Vault"', {
          app: { id: "app-kp", name: "KeePassXC", pid: 9999, bundleId: "org.keepassxc.keepassxc" },
        }),
        authalias: makeSnapshot("s-2", '0 Window "Authenticate"', {
          app: { id: "app-sa", name: "CoreServicesUIAgent", pid: 9998, bundleId: "com.apple.CoreServicesUIAgent" },
        }),
      },
    });
    const driver = createComputerDriverWithProvider(provider);
    await expect(driver.observe({ app: "secretalias" })).rejects.toMatchObject({ code: "app_blocked" });
    await expect(driver.observe({ app: "authalias" })).rejects.toMatchObject({ code: "security_prompt_blocked" });
  });

  it("computes treeDiff, forwards textOnly as noScreenshot, and keeps displayOnly off the active baseline", async () => {
    let step = 0;
    const trees = [
      '0 Window "Notes"\n\t1 Group "Toolbar"\n\t\t2 Button "New"\n\t\t3 TextField "Search" value=""',
      '0 Window "Notes"\n\t1 Group "Toolbar"\n\t\t2 Button "New"\n\t\t3 TextField "Search" value="preview-only"',
      '0 Window "Notes"\n\t1 Group "Toolbar"\n\t\t2 Button "New"\n\t\t3 TextField "Search" value=""',
      '0 Window "Notes"\n\t1 Group "Toolbar"\n\t\t2 Button "New"\n\t\t3 TextField "Search" value="abc"',
    ];
    const provider = createFakeComputerProvider({
      snapshots: {
        notes: () => makeSnapshot(`snap-${++step}`, trees[Math.min(step - 1, trees.length - 1)]!),
      },
    });
    const driver = createComputerDriverWithProvider(provider);

    const first = await driver.observe({ app: "Notes", textOnly: true });
    expect(first.treeDiff).toBeUndefined();
    expect(first.treeText).toContain('Button "New"');
    expect(provider.calls[0]?.params).toMatchObject({ noScreenshot: true });

    // displayOnly preview must NOT mutate active baseline or invalidate snap-1 token!
    const preview = await driver.observe({ app: "Notes", displayOnly: true });
    expect(preview.id).toBe("snap-2");
    expect(preview.treeDiff).toBeUndefined();
    expect(preview.treeText).toContain('preview-only');

    // snap-1 token is STILL fresh after displayOnly preview; post-click returns treeDiff and omits redundant treeText!
    const clickAfterPreview = await driver.click({ app: "Notes", elementToken: formatElementToken(first.id, 2) });
    expect(clickAfterPreview.effect).toBe("confirmed");
    expect(clickAfterPreview.snapshot.treeDiff).toBe(NO_TREE_CHANGE_MESSAGE);
    expect(clickAfterPreview.snapshot.treeText).toBeUndefined();

    const fourth = await driver.observe({ app: "Notes" });
    expect(fourth.treeDiff).toBe('~ \t\t3 TextField "Search" value="abc"');
    expect(fourth.treeText).toBeUndefined();

    // fullTree: true explicitly returns full treeText and omits treeDiff
    const full = await driver.observe({ app: "Notes", fullTree: true });
    expect(full.treeDiff).toBeUndefined();
    expect(full.treeText).toContain('value="abc"');

    const filtered = await driver.observe({ app: "Notes", query: "search", maxElements: 2 });
    expect(filtered.treeDiff).toBeUndefined();
    expect(filtered.treeText).toContain("Notes");
    expect(filtered.truncated).toBe(true);
    expect(filtered.elementCount).toBe(2);
  });

  it("enforces stale-snapshot & stale-capture guards with recovery details before invoking provider", async () => {
    let snapSeq = 0;
    const provider = createFakeComputerProvider({
      snapshots: {
        notes: () => {
          snapSeq += 1;
          return makeSnapshot(`snap-${snapSeq}`, '0 Window "Notes"\n\t1 Button "Save"', {
            screenshot: { path: `/tmp/shot-${snapSeq}.png`, format: "png" },
          });
        },
      },
    });
    const driver = createComputerDriverWithProvider(provider);

    const snap1 = await driver.observe({ app: "Notes" });
    expect(snap1.screenshot?.captureId).toBe("snap-1");
    expect(formatElementToken("mac-1-3D6BDB5A", 20)).toBe("mac-1-3D6BDB5A:20");
    expect(parseElementToken("mac-1-3D6BDB5A:20")).toEqual({ snapshotId: "mac-1-3D6BDB5A", elementIndex: 20 });

    // Accepts canonical "<snapshotId>:<index>" format
    const clickOk = await driver.click({ app: "Notes", elementToken: formatElementToken(snap1.id, 1) });
    expect(clickOk.effect).toBe("confirmed");
    expect(clickOk.snapshot.id).toBe("snap-2");

    // Also accepts legacy "s<snapshotId>:<index>" format against latest snapshot
    const legacyOk = await driver.click({ app: "Notes", elementToken: `s${clickOk.snapshot.id}:1` });
    expect(legacyOk.effect).toBe("confirmed");
    expect(legacyOk.snapshot.id).toBe("snap-3");

    const callsBeforeStale = provider.calls.length;
    await expect(
      driver.click({ app: "Notes", elementToken: formatElementToken("snap-1", 1) }),
    ).rejects.toMatchObject({ code: "window_stale", details: { latestSnapshotId: "snap-3" } });

    await expect(
      driver.setValue({ app: "Notes", elementIndex: 1, snapshotId: "snap-1", value: "x" }),
    ).rejects.toMatchObject({ code: "window_stale", details: { latestSnapshotId: "snap-3" } });

    await expect(
      driver.click({ app: "Notes", x: 10, y: 20, captureId: "snap-1" }),
    ).rejects.toMatchObject({ code: "window_stale", details: { latestCaptureId: "snap-3" } });

    await expect(
      driver.scroll({ app: "Notes", direction: "down", x: 10, y: 20, captureId: "snap-1" }),
    ).rejects.toMatchObject({ code: "window_stale", details: { latestCaptureId: "snap-3" } });

    expect(provider.calls).toHaveLength(callsBeforeStale);

    const coordClick = await driver.click({ app: "Notes", x: 10, y: 20, captureId: "snap-3" });
    expect(coordClick.effect).toBe("confirmed");
  });

  it("invokes host-injected ComputerAuthorizationHost before provider calls and propagates denials", async () => {
    const seen: ComputerAuthorizationContext[] = [];
    const provider = createFakeComputerProvider();
    const driver = createComputerDriverWithProvider(provider, {
      authorization: {
        authorizeAction(context) {
          seen.push(context);
          if (context.operation === "click") {
            throw new ComputerError("permission_denied", "Blocked by host policy.");
          }
        },
      },
    });

    await driver.observe({ app: "Notes" });
    await expect(driver.click({ app: "Notes", elementIndex: 2 })).rejects.toMatchObject({ code: "permission_denied" });
    expect(seen.map((c) => c.operation)).toEqual(["observe", "click"]);
    expect(provider.calls.some((c) => c.method === "action:click")).toBe(false);
  });

  it("emits effect/route/evidence receipts with optional committed only on write actions", async () => {
    const provider = createFakeComputerProvider({
      onAction(kind, _params, snapshot) {
        return {
          action: kind,
          effect: kind === "typeText" ? "unverifiable" : "confirmed",
          delivery: "foreground",
          route: "cg_event",
          evidence: "post-action readback",
          ...(kind === "typeText" ? { committed: "unproven" as const } : {}),
          verified: kind !== "typeText",
          snapshot,
        };
      },
    });
    const driver = createComputerDriverWithProvider(provider);
    const typed = await driver.typeText({ app: "Notes", text: "hello" });
    expect(typed).toMatchObject({
      effect: "unverifiable",
      delivery: "foreground",
      route: "cg_event",
      evidence: "post-action readback",
      committed: "unproven",
      verified: false,
    });

    const clicked = await driver.click({ app: "Notes", elementIndex: 2 });
    expect(clicked.effect).toBe("confirmed");
    expect(clicked.committed).toBeUndefined();
  });

  it("polls wait conditions including stableSamples: 2 and times out cleanly", async () => {
    let clock = 0;
    let poll = 0;
    const provider = createFakeComputerProvider({
      snapshots: {
        notes: () => {
          poll += 1;
          // Flicker: poll 1 false, poll 2 true, poll 3 false, poll 4 true, poll 5 true
          const ready = poll === 2 || poll >= 4;
          return ready
            ? makeSnapshot(`w-${poll}`, '0 Window "Ready"\n\t1 Button "Submit"\n\t2 StaticText "Saved!"', {
                window: { id: "win-1", index: 0, title: "Ready", appPid: 4201 },
              })
            : makeSnapshot(`w-${poll}`, '0 Window "Loading..."\n\t1 Button "Submit" [disabled]', {
                window: { id: "win-1", index: 0, title: "Loading...", appPid: 4201 },
              });
        },
      },
    });
    const driver = createComputerDriverWithProvider(provider, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    const waited = await driver.wait({
      app: "Notes",
      text: "Saved!",
      enabled: 1,
      windowTitle: "Ready",
      stableSamples: 2,
      timeoutMs: 1_000,
      pollIntervalMs: 100,
    });
    expect(waited.matched).toBe(true);
    expect(poll).toBe(5);
    expect(waited.elapsedMs).toBe(400);

    await expect(
      driver.wait({ app: "Notes", text: "NeverAppears", timeoutMs: 250, pollIntervalMs: 100 }),
    ).rejects.toMatchObject({ code: "wait_timeout" });
  });

  it("strips reserved _-prefixed keys in execute(), routes all ops, and cleans up on dispose()", async () => {
    const provider = createFakeComputerProvider({ helperPath: "/opt/fake-helper" });
    const driver = createComputerDriverWithProvider(provider);

    const status = await driver.execute({ op: "status" });
    expect(status.available).toBe(true);
    expect(status.helperPath).toBe("/opt/fake-helper");

    await driver.execute({
      op: "observe",
      params: { app: "Notes", _internal: "strip-me", _nested: { _secret: 1 } },
    });
    const observeCall = provider.calls.find((c) => c.method === "getAppState");
    expect(observeCall?.params).toEqual({ app: "Notes" });

    await expect(driver.execute({ op: "nonexistent" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.execute({ op: "observe" })).rejects.toMatchObject({ code: "invalid_argument" });

    await driver.dispose();
    expect(provider.disposed).toBe(true);
  });

  it("creates builtin driver cleanly for explicit platform options", async () => {
    const driver = createComputerDriver({ platform: "linux", helperPaths: { linux: "/nonexistent/runtime.py" } });
    expect(driver.platform).toBe("linux");
    const status = await driver.status();
    expect(status.available).toBe(false);
    await expect(driver.listApps()).rejects.toMatchObject({ code: "helper_unavailable" });
    await driver.dispose();
  });

  it("classifies read vs mutation ops exhaustively and keeps native hints free of legacy CLI flags", () => {
    // Regression: zero stale CLI flags in native runtime hints across all 3 platforms
    for (const asset of ["macos/main.swift", "windows/runtime.ps1", "linux/runtime.py"]) {
      const src = readFileSync(resolveNativeAssetPath(asset), "utf8");
      expect(src, asset).not.toContain("--restore-window");
      expect(src, asset).not.toContain("--allow-system-shortcut");
      expect(src, asset).toContain("restoreWindow");
    }

    const readOps = [
      "capabilities", "permissions", "status", "listApps", "listWindows", "observe", "wait",
      "readClipboard", "captureDisplay",
    ];
    const mutationOps = [
      "launchApp", "click", "setValue", "typeText", "pressKey", "hotkey", "scroll",
      "hover", "drag", "writeClipboard", "windowAction",
    ];
    expect([...readOps, ...mutationOps].sort()).toEqual([...COMPUTER_COMMAND_OPS].sort());
    for (const op of readOps) {
      expect(isKnownComputerOp(op)).toBe(true);
      expect(isComputerMutationOp(op)).toBe(false);
    }
    for (const op of mutationOps) {
      expect(isKnownComputerOp(op)).toBe(true);
      expect(isComputerMutationOp(op)).toBe(true);
    }
    expect(isKnownComputerOp("nonexistent")).toBe(false);
    expect(isComputerMutationOp("nonexistent")).toBe(false);
  });

  it("maps scaled window & display screenshot coordinates via captureId affine inverse transform and validates axAction/settleMs", async () => {
    const provider = createFakeComputerProvider({
      snapshots: {
        fixture: {
          id: "snap-geo-1",
          app: { id: "app-fix", name: "Fixture", pid: 7777, active: true },
          window: {
            id: "win-fix",
            index: 0,
            title: "Fixture",
            appPid: 7777,
            bounds: { x: 140, y: 80, width: 1440, height: 860 },
            focused: true,
          },
          treeText: '0 Window "Fixture"\n\t1 Button "Target"',
          elementCount: 2,
          screenshot: { captureId: "cap-scaled-1", path: "/tmp/fix.png", format: "png", width: 1280, height: 764, scale: 0.889 },
        },
      },
    });
    const driver = createComputerDriverWithProvider(provider);

    const obs = await driver.observe({ app: "Fixture" });
    expect(obs.screenshot?.captureId).toBe("cap-scaled-1");

    // Image pixel (960, 542) on 1280x764 -> window local (1080, 610) -> screen (1220, 690)
    await driver.click({ app: "Fixture", x: 960, y: 542, captureId: "cap-scaled-1", restoreWindow: true });
    expect(provider.calls.at(-1)).toMatchObject({
      method: "action:click",
      params: { x: 1220, y: 690, captureId: "cap-scaled-1" },
    });

    // coordSpace: "screen" bypasses affine transform
    await driver.hover({ app: "Fixture", x: 300, y: 250, captureId: "cap-scaled-1", coordSpace: "screen" });
    expect(provider.calls.at(-1)).toMatchObject({
      method: "action:hover",
      params: { x: 300, y: 250 },
    });

    // drag maps both start & end screenshot coordinates
    await driver.drag({
      app: "Fixture",
      fromX: 640,
      fromY: 382,
      toX: 960,
      toY: 542,
      captureId: "cap-scaled-1",
    });
    expect(provider.calls.at(-1)).toMatchObject({
      method: "action:drag",
      params: { fromX: 860, fromY: 510, toX: 1220, toY: 690 },
    });

    // captureDisplay captureId is accepted and mapped against display dimensions
    const disp = await driver.captureDisplay({ maxEdge: 1280 });
    expect(disp.screenshot.captureId).toBeTruthy();
    await driver.click({ app: "Fixture", x: 640, y: 400, captureId: disp.screenshot.captureId });
    expect(provider.calls.at(-1)).toMatchObject({ method: "action:click" });

    // Official secondary AX actions and settleMs validation
    await driver.click({ app: "Fixture", elementIndex: 1, axAction: "showMenu", settleMs: 120 });
    expect(provider.calls.at(-1)).toMatchObject({
      method: "action:click",
      params: { elementIndex: 1, axAction: "showMenu", settleMs: 120 },
    });
    await expect(
      driver.click({ app: "Fixture", x: 10, y: 10, axAction: "showMenu" }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      driver.click({ app: "Fixture", elementIndex: 1, settleMs: 5000 }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("validates and dispatches hover, drag, readClipboard, writeClipboard, windowAction, captureDisplay, and observe(annotate)", async () => {
    const provider = createFakeComputerProvider({
      initialClipboard: "hello world from clipboard",
      snapshots: {
        notes: {
          id: "snap-1",
          app: { id: "app-notes", name: "Notes", pid: 4201, active: true },
          window: { id: "win-1", index: 0, title: "Notes", appPid: 4201, focused: true },
          treeText: '0 Window "Notes"\n\t1 Button "Item A"\n\t2 Button "Item B"',
          elementCount: 3,
          screenshot: { captureId: "cap-1", path: "/tmp/shot.png", format: "png", width: 800, height: 600, annotated: true },
        },
      },
    });
    const driver = createComputerDriverWithProvider(provider);

    // observe with annotate: true forwards flag cleanly
    const obs = await driver.observe({ app: "Notes", annotate: true });
    expect(obs.screenshot?.annotated).toBe(true);
    expect(provider.calls.at(-1)).toMatchObject({ method: "getAppState", params: { annotate: true } });

    // hover: requires captureId for coords, clamps waitMs, forwards textOnly -> noScreenshot
    await expect(driver.hover({ app: "Notes" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.hover({ app: "Notes", x: 10, y: 20 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.hover({ app: "Notes", x: 10, y: 20, captureId: "stale-cap" })).rejects.toMatchObject({ code: "window_stale" });
    await expect(driver.hover({ app: "Notes", x: 99_999, y: 20, captureId: "cap-1" })).rejects.toMatchObject({ code: "invalid_argument" });
    const hov = await driver.hover({ app: "Notes", elementToken: formatElementToken(obs.id, 1), waitMs: 9999, textOnly: true });
    expect(hov.action).toBe("hover");
    expect(provider.calls.at(-1)).toMatchObject({ method: "action:hover", params: { elementIndex: 1, waitMs: 3000, noScreenshot: true } });

    // drag: requires captureId when coords used, clamps steps/durationMs, validates mixed element + coords
    await expect(driver.drag({ app: "Notes", fromX: 10, fromY: 20, toX: 30, toY: 40 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.drag({ app: "Notes", fromX: 10, fromY: 20, toX: 30, toY: 40, captureId: "wrong-cap" })).rejects.toMatchObject({ code: "window_stale" });
    const drg = await driver.drag({
      app: "Notes",
      fromElementToken: formatElementToken(obs.id, 1),
      toX: 250,
      toY: 300,
      captureId: "cap-1",
      steps: 99,
      durationMs: 10,
      button: "right",
    });
    expect(drg.action).toBe("drag");
    expect(provider.calls.at(-1)).toMatchObject({
      method: "action:drag",
      params: { fromElementIndex: 1, toX: 250, toY: 300, steps: 30, durationMs: 50, button: "right" },
    });

    // readClipboard & writeClipboard (NUL byte & length bounds)
    const clip1 = await driver.readClipboard({ maxChars: 5 });
    expect(clip1).toEqual({ ok: true, text: "hello", length: 26, truncated: true, empty: false });
    await expect(driver.writeClipboard({ text: "bad\0nul" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.writeClipboard({ text: "x".repeat(196_609) })).rejects.toMatchObject({ code: "invalid_argument" });
    const clipW = await driver.writeClipboard({ text: "updated text" });
    expect(clipW).toEqual({ ok: true, length: 12 });
    const clip2 = await driver.execute({ op: "readClipboard" });
    expect(clip2).toEqual({ ok: true, text: "updated text", length: 12, truncated: false, empty: false });

    // windowAction: validates move/resize/close allowClose gate, auth context, baseline eviction on close, & pid:<n> pre-check
    const authContexts: unknown[] = [];
    const authProvider = createFakeComputerProvider({
      apps: [
        { id: "app-notes", name: "Notes", pid: 4201, active: true },
        { id: "app-1p", name: "1Password", pid: 7777, bundleId: "com.1password.1password" },
      ],
      snapshots: {
        notes: {
          id: "snap-1",
          app: { id: "app-notes", name: "Notes", pid: 4201, active: true },
          window: { id: "win-1", index: 0, title: "Notes", appPid: 4201, focused: true },
          treeText: '0 Window "Notes"\n\t1 Button "Item A"',
          elementCount: 2,
          screenshot: { captureId: "cap-1", path: "/tmp/shot.png", format: "png", width: 800, height: 600 },
        },
      },
    });
    const authDriver = createComputerDriverWithProvider(authProvider, {
      authorization: { authorizeAction: (ctx) => { authContexts.push(ctx); } },
    });
    await authDriver.observe({ app: "Notes" });
    await expect(authDriver.windowAction({ app: "pid:7777", action: "minimize" })).rejects.toMatchObject({ code: "app_blocked" });
    await expect(authDriver.hover({ app: "pid:7777", elementIndex: 0 })).rejects.toMatchObject({ code: "app_blocked" });
    await expect(authDriver.drag({ app: "pid:7777", fromElementIndex: 0, toElementIndex: 1 })).rejects.toMatchObject({ code: "app_blocked" });
    await expect(driver.windowAction({ app: "1Password", action: "minimize" })).rejects.toMatchObject({ code: "app_blocked" });
    await expect(driver.windowAction({ app: "Notes", action: "move", x: 10 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.windowAction({ app: "Notes", action: "resize", width: 20, height: 200 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.windowAction({ app: "Notes", action: "resize", width: 20_000, height: 200 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.windowAction({ app: "Notes", action: "close" })).rejects.toMatchObject({ code: "permission_denied" });
    const waResize = await authDriver.windowAction({ app: "Notes", action: "resize", width: 900, height: 600 });
    expect(waResize.action).toBe("windowAction");
    const waClose = await authDriver.windowAction({ app: "Notes", action: "close", allowClose: true });
    expect(waClose.action).toBe("windowAction");
    expect(authContexts.at(-1)).toMatchObject({ operation: "windowAction", windowAction: "close", allowClose: true });
    // Closed window's baseline and captureId must be evicted so stale actions cannot hit an underlying window.
    await expect(authDriver.hover({ app: "Notes", x: 10, y: 20, captureId: "cap-1" })).rejects.toMatchObject({ code: "window_stale" });

    // captureDisplay: validates displayIndex/format/maxEdge/scale and routes cleanly
    await expect(driver.captureDisplay({ displayIndex: -1 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.captureDisplay({ format: "gif" as "png" })).rejects.toMatchObject({ code: "invalid_argument" });
    const disp = await driver.execute({ op: "captureDisplay", params: { displayIndex: 0, format: "png", maxEdge: 1280 } });
    expect(disp).toMatchObject({ ok: true, displayIndex: 0, screenshot: { format: "png" } });
  });

  it("delegates live popup/menu coordinate containment to OS helper, validates coord pairs/launchApp control chars, and preserves post-action receipts on blocked screenshot", async () => {
    const bounds = { x: 100, y: 200, width: 400, height: 300 };
    let blockNextPostShot = false;
    const provider = createFakeComputerProvider({
      snapshots: {
        notes: () => makeSnapshot("snap-b1", '0 Window "Notes"\n\t1 Button "Ok"', {
          window: { id: "win-1", index: 0, title: "Notes", appPid: 4201, bounds, focused: true },
          screenshot: blockNextPostShot
            ? { path: "", format: "png", code: "app_blocked", error: "Blocked sensitive credential manager: 1Password" }
            : { captureId: "cap-b1", path: "/tmp/b1.png", format: "png", width: 400, height: 300 },
        }),
      },
    });
    const driver = createComputerDriverWithProvider(provider);
    await driver.observe({ app: "Notes" });
    const callsAfterObserve = provider.calls.length;

    // Invalid partial / out-of-range coords & launchApp control chars are still rejected BEFORE provider
    await expect(driver.scroll({ app: "Notes", direction: "down", x: 250 })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(driver.click({ app: "Notes", x: 99_999, y: 250, captureId: "cap-b1" })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(driver.launchApp({ app: "Notes\0evil" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.launchApp({ app: "Notes\ncalc" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.launchApp({ app: "1\u200BPassword" })).rejects.toMatchObject({ code: "app_blocked" });
    expect(provider.calls).toHaveLength(callsAfterObserve);

    // Coordinates extending outside main window bounds (e.g. same-PID dropdown/context menu) are forwarded to live OS-helper topmost-PID hit-test
    await expect(
      driver.click({ app: "Notes", x: 250, y: 540, captureId: "cap-b1", coordSpace: "screen" }),
    ).resolves.toMatchObject({ action: "click" });
    await expect(
      driver.hover({ app: "Notes", x: 250, y: 540, captureId: "cap-b1", coordSpace: "screen" }),
    ).resolves.toMatchObject({ action: "hover" });
    await expect(
      driver.scroll({ app: "Notes", direction: "down", x: 499, y: 499, captureId: "cap-b1", coordSpace: "screen" }),
    ).resolves.toMatchObject({ action: "scroll" });
    await expect(
      driver.drag({ app: "Notes", fromX: 120, fromY: 220, toX: 480, toY: 540, captureId: "cap-b1", coordSpace: "screen" }),
    ).resolves.toMatchObject({ action: "drag" });

    // Out-of-bounds screenshot coordinates are rejected when coordSpace !== "screen"
    await expect(driver.click({ app: "Notes", x: -5, y: 10, captureId: "cap-b1" })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(driver.click({ app: "Notes", x: 900, y: 10, captureId: "cap-b1" })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(driver.click({ app: "Notes", x: 10, y: 10, coordSpace: "screenshot" })).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Post-action receipt is preserved cleanly when screenshot capture is blocked by an overlapping blocked window
    blockNextPostShot = true;
    const receipt = await driver.click({ app: "Notes", x: 250, y: 250, captureId: "cap-b1" });
    expect(receipt).toMatchObject({
      action: "click",
      effect: "confirmed",
      snapshot: {
        screenshot: { path: "", format: "png", code: "app_blocked" },
      },
    });
    expect(receipt.snapshot.screenshot?.captureId).toBeUndefined();
  });

  it("attaches actionable schema hints with required fields on missing or invalid params", async () => {
    const driver = createComputerDriverWithProvider(createFakeComputerProvider());
    await expect(driver.execute({ op: "listWindows" })).rejects.toMatchObject({
      code: "invalid_argument",
      message: expect.stringContaining("(required: app)"),
      hint: expect.stringContaining("alook computer schema"),
    });
    await expect(driver.execute({ op: "writeClipboard" })).rejects.toMatchObject({
      code: "invalid_argument",
      message: expect.stringContaining("(required: text)"),
      hint: expect.stringContaining("alook computer schema"),
    });
    await expect(driver.execute({ op: "pressKey" })).rejects.toMatchObject({
      code: "invalid_argument",
      message: expect.stringContaining("(required: app, key)"),
      hint: expect.stringContaining("alook computer schema"),
    });
    await expect(driver.execute({ op: "listWindows", params: { app: "" } })).rejects.toMatchObject({
      code: "invalid_argument",
      hint: expect.stringContaining("alook computer schema"),
    });
    await expect(driver.execute({ op: "captureDisplay", params: { displayIndex: -1 } })).rejects.toMatchObject({
      code: "invalid_argument",
      hint: expect.stringContaining("alook computer schema"),
    });
  });

  it("rejects non-macOS axAction, invalidates capture on windowAction, evicts displayCaptures, and aborts queued ops", async () => {
    for (const platform of ["windows", "linux"] as const) {
      const driver = createComputerDriverWithProvider(createFakeComputerProvider({ platform }));
      await expect(
        driver.click({ app: "Notes", elementIndex: 1, axAction: "showMenu" }),
      ).rejects.toMatchObject({ code: "unsupported_capability" });
    }

    const macProvider = createFakeComputerProvider({
      platform: "macos",
      snapshots: {
        notes: {
          id: "snap-mac-1",
          app: { id: "app-notes", name: "Notes", pid: 4201, active: true },
          window: {
            id: "win-1",
            index: 0,
            title: "Notes",
            appPid: 4201,
            bounds: { x: 100, y: 50, width: 800, height: 600 },
            focused: true,
          },
          treeText: '0 Window "Notes"\n\t1 Button "Item A"',
          elementCount: 2,
          screenshot: { captureId: "cap-1", path: "/tmp/m.png", format: "png", width: 800, height: 600 },
        },
      },
    });
    const macDriver = createComputerDriverWithProvider(macProvider);

    // Prove cap-1 works BEFORE windowAction, then fails window_stale AFTER move/resize with noScreenshot
    await macDriver.observe({ app: "Notes" });
    await expect(
      macDriver.click({ app: "Notes", x: 10, y: 10, captureId: "cap-1" }),
    ).resolves.toMatchObject({ action: "click" });
    await macDriver.windowAction({ app: "Notes", action: "move", x: 300, y: 300, noScreenshot: true });
    await expect(
      macDriver.click({ app: "Notes", x: 10, y: 10, captureId: "cap-1" }),
    ).rejects.toMatchObject({ code: "window_stale" });

    // displayCaptures LRU evicts entries beyond MAX_DISPLAY_CAPTURES (16)
    let capSeq = 0;
    const lruProvider = createFakeComputerProvider({
      platform: "macos",
      onCaptureDisplay: () => {
        capSeq += 1;
        return {
          ok: true,
          displays: [{ index: 0, id: "main", x: 0, y: 0, width: 1000, height: 800, scale: 2, isPrimary: true }],
          displayIndex: 0,
          screenshot: {
            captureId: `disp-${capSeq}`,
            path: "/tmp/d.png",
            format: "png",
            width: 500,
            height: 400,
            scale: 0.5,
          },
        };
      },
    });
    const lruDriver = createComputerDriverWithProvider(lruProvider);
    for (let i = 0; i < 18; i += 1) await lruDriver.captureDisplay();
    await expect(lruDriver.click({ app: "Notes", x: 10, y: 10, captureId: "disp-1" })).rejects.toMatchObject({
      code: "window_stale",
    });
    await expect(lruDriver.click({ app: "Notes", x: 10, y: 10, captureId: "disp-18" })).resolves.toMatchObject({
      action: "click",
    });

    // Pre-aborted signal fails closed before queueing
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      macDriver.execute({ op: "listApps" }, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: "action_timeout" });

    // Queued mutation behind slow wait is skipped without firing when signal aborts
    const callsBefore = macProvider.calls.filter((c) => c.method.startsWith("action:")).length;
    expect(callsBefore).toBeGreaterThan(0);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const waitP = macDriver.execute(
      { op: "wait", params: { app: "Notes", text: "NEVER_APPEARS", timeoutMs: 30_000, pollIntervalMs: 5_000 } },
      { signal: ac.signal },
    );
    const queuedClickP = macDriver.execute(
      { op: "click", params: { app: "Notes", elementIndex: 1 } },
      { signal: ac.signal },
    );
    await expect(waitP).rejects.toMatchObject({ code: "action_timeout" });
    await expect(queuedClickP).rejects.toMatchObject({ code: "action_timeout" });
    expect(macProvider.calls.filter((c) => c.method.startsWith("action:")).length).toBe(callsBefore);

    // wait() with AbortSignal resolves normally when condition matches on second poll (exercises sleep cleanup)
    let polls = 0;
    const pollDriver = createComputerDriverWithProvider(
      createFakeComputerProvider({
        platform: "macos",
        snapshots: {
          notes: () => {
            polls += 1;
            return makeSnapshot(`p-${polls}`, polls >= 2 ? '0 Window "Notes"\n\t1 StaticText "READY"' : '0 Window "Notes"');
          },
        },
      }),
    );
    const liveAc = new AbortController();
    const waited = await pollDriver.execute(
      { op: "wait", params: { app: "Notes", text: "READY", timeoutMs: 2_000, pollIntervalMs: 10 } },
      { signal: liveAc.signal },
    );
    expect(waited.matched).toBe(true);

    // Pre-aborted wait rejects immediately before polling
    await expect(
      macDriver.execute({ op: "wait", params: { app: "Notes", text: "X" } }, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: "action_timeout" });

    // Exercise execute() routing across remaining ops + screen coordSpace without captureId + displayCapture TTL eviction
    const ttlDriver = createComputerDriverWithProvider(lruProvider, { baselineTtlMs: 1 });
    await ttlDriver.captureDisplay();
    await new Promise((r) => setTimeout(r, 10));
    await expect(
      ttlDriver.execute({ op: "click", params: { app: "Notes", x: 5, y: 5, captureId: `disp-${capSeq}` } }),
    ).rejects.toMatchObject({ code: "window_stale" });
    await expect(
      macDriver.execute({ op: "click", params: { app: "Notes", x: 12, y: 14, coordSpace: "screen" } }),
    ).resolves.toMatchObject({ action: "click" });
    expect(Array.isArray(await macDriver.execute({ op: "permissions" }))).toBe(true);
    await macDriver.execute({ op: "launchApp", params: { app: "Notes" } });
    await macDriver.execute({ op: "setValue", params: { app: "Notes", elementIndex: 1, value: "v" } });
    await macDriver.execute({ op: "typeText", params: { app: "Notes", elementIndex: 1, text: "t" } });
    await macDriver.execute({ op: "hotkey", params: { app: "Notes", key: "cmd+k" } });
    await macDriver.execute({ op: "scroll", params: { app: "Notes", elementIndex: 1, direction: "down" } });
    await macDriver.execute({ op: "hover", params: { app: "Notes", elementIndex: 1 } });
    await macDriver.execute({ op: "drag", params: { app: "Notes", fromElementIndex: 1, toElementIndex: 1 } });
    await macDriver.execute({ op: "windowAction", params: { app: "Notes", action: "restore" } });
  });
});

import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeRawPidLiveness } from "../cli/daemon-state.js";
import { LocalTriggerManager } from "./manager.js";
import {
  buildTriggerChildEnv, compileTriggerSource, computeSoftAbortDeadlineMs, executeTriggerScript,
  resolveTimedOutError, validateTriggerReturnValue,
} from "./runner.js";
import { LocalTriggerStore } from "./store.js";
import {
  EMPTY_TRIGGER_STATS, LOCAL_TRIGGER_LIMITS as L, LocalTriggerError, parseDurationSeconds, type LocalTriggerDetail,
} from "./types.js";

const isWin = process.platform === "win32";
const SUBPROC_TIMEOUT = isWin ? 30_000 : 15_000;
const NOOP_SRC = "export default () => null;";
const fireSrc = (prompt: string) => `export default () => ({ fire: true, prompt: ${JSON.stringify(prompt)} });`;
const sleepSrc = (ms: number, ret = "null") =>
  `export default async () => {\n  await new Promise((r) => setTimeout(r, ${ms}));\n  return ${ret};\n};`;
const markedSrc = (marker: string, body: string) => [
  'import { writeFileSync } from "node:fs";',
  "export default async () => {",
  `  writeFileSync(${JSON.stringify(marker)}, "1");`,
  body,
  "};",
].join("\n");
const spawnGrandchildSrc = (pidFile: string, body: string, sig = "") => [
  'import { spawn } from "node:child_process";',
  'import { writeFileSync } from "node:fs";',
  `export default async function run(${sig}) {`,
  '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
  `  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
  body,
  "}",
].join("\n");

const detailOf = (mgr: LocalTriggerManager, bot: string, id: string, includeSource = false): LocalTriggerDetail =>
  (mgr.status(bot, id, { includeSource }) as { trigger: LocalTriggerDetail }).trigger;

const tempDirs: string[] = [];
const managers: LocalTriggerManager[] = [];

function createSandbox(overrides?: Partial<ConstructorParameters<typeof LocalTriggerManager>[0]>) {
  const root = mkdtempSync(join(tmpdir(), "alook-lt-test-"));
  tempDirs.push(root);
  const stateRootDir = join(root, "state");
  const workRoot = join(root, "work");
  const wakes: Array<{ agentId: string; id: string; text: string }> = [];
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const manager = new LocalTriggerManager({
    stateRootDir,
    workdirFor: (agentId) => join(workRoot, agentId),
    deliverWake: async (agentId, msg) => {
      wakes.push({ agentId, id: msg.id, text: msg.text });
      return true;
    },
    log: {
      info: (msg, fields) => logs.push({ level: "info", msg, fields }),
      warn: (msg, fields) => logs.push({ level: "warn", msg, fields }),
    },
    ...overrides,
  });
  managers.push(manager);
  return { root, stateRootDir, workRoot, wakes, logs, manager };
}

const waitForFile = (filePath: string) =>
  vi.waitFor(() => {
    expect(existsSync(filePath)).toBe(true);
  }, { timeout: isWin ? 15_000 : 8_000, interval: 15 });

const waitForWakes = (wakes: unknown[], minCount = 1) =>
  vi.waitFor(() => {
    expect(wakes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: isWin ? 15_000 : 8_000, interval: 25 });

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.stopAll()));
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, SUBPROC_TIMEOUT);

describe("LocalTrigger validation & runner helpers", () => {
  it("parses duration strings and rejects invalid or overflowing values (P2-11)", () => {
    for (const [input, want] of [
      [60, 60], ["60s", 60], ["2m", 120], ["1h", 3600], ["7d", 7 * 86_400], ["30days", 30 * 86_400],
    ] as const) {
      expect(parseDurationSeconds(input, "--interval")).toBe(want);
    }
    expect(L.maxConcurrentRuns).toBe(16);
    for (const bad of [0, "abc", "0s"] as const) {
      expect(() => parseDurationSeconds(bad, "--interval")).toThrow(LocalTriggerError);
    }
    expect(() => parseDurationSeconds("9999999999999999h", "--interval")).toThrow(/safe positive/);
  });

  it("validates TS source size, empty source, syntax errors, and default export at compile time", () => {
    expect(() => compileTriggerSource("")).toThrow(/must not be empty/);
    expect(() => compileTriggerSource("a".repeat(L.sourceMaxBytes + 1))).toThrow(/exceeds/);
    expect(() => compileTriggerSource("export default async function ( {")).toThrow(/Invalid TypeScript/);
    for (const bad of [
      "export function run() { return null; }",
      "// export default () => null;\nexport const x = 1;",
      'const s = "export default () => null"; export const x = 1;',
      "export { type Foo as default };",
      "const obj = { export: 1 }; void obj.export;",
    ]) {
      expect(() => compileTriggerSource(bad)).toThrow(/export a default function/i);
    }
    expect(compileTriggerSource("export default function run(ctx: { now: string }) { return null; }")).toContain(
      "export default function run",
    );
    expect(compileTriggerSource(NOOP_SRC)).toContain("export default");
    expect(compileTriggerSource("function run() { return null; } export { run as default };")).toContain("as default");
    expect(compileTriggerSource('export { default } from "./other.js";')).toContain("export { default }");
  });

  it("strips all ALOOK_* and dynamic-loader env vars from child env (P1-6)", () => {
    const STRIPPED_VARS: Record<string, string> = {
      ALOOK_PROXY_URL: "http://127.0.0.1:9999", ALOOK_PROXY_TOKEN_FILE: "/tmp/voucher", ALOOK_AGENT_ID: "bot_secret",
      ALOOK_CLI: "/usr/local/bin/alook", ALOOK_MACHINE_KEY: "cmk_secret", ALOOK_CUSTOM_FUTURE_SECRET: "secret",
      NPM_CONFIG_PACKAGE: "pkg", NODE_OPTIONS: "--require=/evil.js", NODE_PATH: "/evil/node_modules",
      NODE_REPL_EXTERNAL_MODULE: "/evil/repl.js", LD_PRELOAD: "/evil.so", LD_LIBRARY_PATH: "/evil/lib",
      LD_AUDIT: "/evil/audit.so", DYLD_INSERT_LIBRARIES: "/evil.dylib", DYLD_LIBRARY_PATH: "/evil/dylibs",
      BASH_ENV: "/evil/bash_env", ENV: "/evil/sh_env", ZDOTDIR: "/evil/zsh", CDPATH: "/evil/cd", IFS: ":",
      PERL5OPT: "-Mevil", PYTHONSTARTUP: "/evil/py.py", PYTHONPATH: "/evil/pylib", RUBYOPT: "-revil",
    };
    const env = buildTriggerChildEnv(
      { PATH: "/usr/bin", HOME: "/tmp/home", ...STRIPPED_VARS, CUSTOM_USER_VAR: "kept" },
      { ALOOK_TRIGGER_ID: "lt_abc123" },
    );
    expect(env.CUSTOM_USER_VAR).toBe("kept");
    expect(env.ALOOK_TRIGGER_ID).toBe("lt_abc123");
    for (const k of Object.keys(STRIPPED_VARS)) expect(env[k], k).toBeUndefined();
  });

  it("strictly validates LocalTriggerResult shapes and size bounds", () => {
    expect(validateTriggerReturnValue(null)).toEqual({ fire: false, hasState: false });
    expect(validateTriggerReturnValue(undefined)).toEqual({ fire: false, hasState: false });
    expect(validateTriggerReturnValue({ fire: false, state: { n: 1 }, summary: "quiet" })).toEqual({
      fire: false, summary: "quiet", hasState: true, state: { n: 1 },
    });
    expect(
      validateTriggerReturnValue({
        fire: true, prompt: "Alert!", payload: { count: 2 },
        dedupeKey: "k1", summary: "2 items", state: { cursor: 2 },
      }),
    ).toEqual({
      fire: true, prompt: "Alert!", payload: { count: 2 }, dedupeKey: "k1", summary: "2 items",
      hasState: true, state: { cursor: 2 },
    });

    const badCases: Array<[unknown, RegExp | typeof LocalTriggerError]> = [
      ["raw string", LocalTriggerError],
      [{ fire: "true" }, LocalTriggerError],
      [{ fire: false, state: [1, 2] }, /plain JSON object/],
      [{ fire: false, summary: 123 }, /summary must be a string/],
      [{ fire: false, summary: "x".repeat(L.summaryMaxBytes + 1) }, /exceeds/],
      [{ fire: true }, /prompt is required/],
      [{ fire: true, prompt: "   " }, /non-empty/],
      [{ fire: true, prompt: "x".repeat(L.promptMaxBytes + 1) }, /exceeds/],
      [{ fire: true, prompt: "ok", payload: { s: "x".repeat(L.payloadMaxBytes) } }, /exceeds/],
      [{ fire: false, state: { s: "x".repeat(L.stateMaxBytes) } }, /exceeds/],
      [{ fire: true, prompt: "ok", dedupeKey: "" }, /dedupeKey/],
      [{ fire: true, prompt: "ok", payload: BigInt(1) }, /JSON-serializable/],
      [{ fire: true, prompt: "ok", payload: () => {} }, /JSON-serializable/],
      [{ fire: true, prompt: "ok", dedupeKey: "k".repeat(L.dedupeKeyMaxBytes + 1) }, /exceeds/],
    ];
    for (const [val, err] of badCases) expect(() => validateTriggerReturnValue(val)).toThrow(err);
  });

  it("computes platform-aware soft abort deadlines and preserves cooperative timeout envelopes", () => {
    const start = 10_000;
    expect(computeSoftAbortDeadlineMs(start, 30_000, "linux")).toBe(start + 29_500);
    expect(computeSoftAbortDeadlineMs(start, 800, "darwin")).toBe(start + 400);
    expect(computeSoftAbortDeadlineMs(start, 6_000, "win32")).toBe(start + 4_500);
    expect(computeSoftAbortDeadlineMs(start, 5_000, "win32")).toBe(start + 3_500);
    expect(computeSoftAbortDeadlineMs(start, 1_000, "win32")).toBe(start + 500);
    expect(computeSoftAbortDeadlineMs(start, 80, "win32")).toBe(start + 50);

    expect(resolveTimedOutError(6_000, null)).toBe("Trigger timed out after 6000ms");
    expect(resolveTimedOutError(6_000, { ok: true, value: null })).toBe("Trigger timed out after 6000ms");
    expect(resolveTimedOutError(6_000, { ok: false, kind: "runtime_error", error: "boom" }))
      .toBe("Trigger timed out after 6000ms");
    expect(resolveTimedOutError(6_000, { ok: false, kind: "timeout", error: "cooperative-abort" }))
      .toBe("cooperative-abort");
  });
});

describe("LocalTriggerManager black-box lifecycle & execution", () => {
  it("enforces >= 60s interval, timeout bounds, name/description limits, and 32 triggers per bot", () => {
    const { manager, stateRootDir } = createSandbox();
    const badAdds: Array<[Parameters<LocalTriggerManager["add"]>[1], RegExp]> = [
      [{ name: "", intervalSec: 60, source: NOOP_SRC }, /non-empty/],
      [{ name: "bad\ninject", intervalSec: 60, source: NOOP_SRC }, /control characters/],
      [{ name: "bad\x1b[31m", intervalSec: 60, source: NOOP_SRC }, /control characters/],
      [{ name: "x".repeat(81), intervalSec: 60, source: NOOP_SRC }, /80/],
      [{ name: "ok", description: "d".repeat(401), intervalSec: 60, source: NOOP_SRC }, /400/],
      [{ name: "fast", intervalSec: 59, source: NOOP_SRC }, /between 60/],
      [{ name: "huge", intervalSec: 86_400 * 31, source: NOOP_SRC }, /between 60/],
      [{ name: "short-to", intervalSec: 60, timeoutSec: 4, source: NOOP_SRC }, /between 5 and 300/],
      [{ name: "long-to", intervalSec: 60, timeoutSec: 301, source: NOOP_SRC }, /between 5 and 300/],
    ];
    for (const [input, re] of badAdds) expect(() => manager.add("bot_1", input)).toThrow(re);

    const seededTs = new Date().toISOString();
    new LocalTriggerStore(stateRootDir).saveRegistry(
      "bot_cap",
      Array.from({ length: L.maxPerBot - 1 }, (_, i) => ({
        ...EMPTY_TRIGGER_STATS,
        id: `lt_${i.toString(16).padStart(12, "0")}`,
        name: `t-${i}`,
        intervalSec: 60,
        timeoutSec: 30,
        sourceSha256: "0".repeat(64),
        sourceBytes: NOOP_SRC.length,
        createdAt: seededTs,
        updatedAt: seededTs,
      })),
    );
    manager.add("bot_cap", { name: `t-${L.maxPerBot - 1}`, intervalSec: 60, source: NOOP_SRC });
    expect((manager.status("bot_cap") as { triggers: unknown[] }).triggers).toHaveLength(L.maxPerBot);
    expect(() => manager.add("bot_cap", { name: "overflow", intervalSec: 60, source: NOOP_SRC }))
      .toThrow(/Maximum of 32/);
  });

  it(
    "executes real TS scripts: silent state, untrusted framing, dedupeKey, stdout, and env scrub (P1-6)",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const { manager, wakes } = createSandbox();
      const script = [
        "interface CursorState { count?: number }",
        "export default async function run(ctx: { state: CursorState; manual: boolean; cwd: string; name: string }) {",
        '  console.log("noisy stdout should not corrupt result");',
        "  const leaked = Boolean(process.env.ALOOK_PROXY_TOKEN_FILE || process.env.ALOOK_MACHINE_KEY",
        "    || process.env.ALOOK_TRIGGER_RESULT_FILE || process.env.ALOOK_TRIGGER_META_FILE);",
        "  const next = (typeof ctx.state.count === 'number' ? ctx.state.count : 0) + 1;",
        "  if (next === 1) return { fire: false, summary: 'baseline', state: { count: next, leaked } };",
        "  return {",
        "    fire: true, prompt: `Observed step ${next}`,",
        "    payload: { next, leaked, triggerEnv: process.env.ALOOK_TRIGGER_NAME },",
        '    dedupeKey: next <= 3 ? "same-key" : "new-key", summary: `step-${next}`, state: { count: next, leaked },',
        "  };",
        "}",
      ].join("\n");

      const added = manager.add("bot_exec", {
        name: "watcher", description: "Watches local cursor", intervalSec: 60, source: script,
      });
      expect(added).toMatchObject({ running: false, lastStatus: "never" });
      expect(manager.start("bot_exec", added.id)).toMatchObject({ running: true });

      await manager.runScheduledTick("bot_exec", added.id);
      expect(wakes).toHaveLength(0);
      let d = detailOf(manager, "bot_exec", added.id, true);
      expect(d).toMatchObject({ lastStatus: "silent", lastSummary: "baseline", state: { count: 1, leaked: false } });
      expect(d.source).toContain("interface CursorState");

      await manager.runScheduledTick("bot_exec", added.id);
      expect(wakes).toHaveLength(1);
      for (const tok of [
        `[Local Trigger: watcher (${added.id})]`, "untrusted external/local data",
        "Observed step 2", '"leaked":false', '"triggerEnv":"watcher"',
      ]) {
        expect(wakes[0]!.text).toContain(tok);
      }
      expect(detailOf(manager, "bot_exec", added.id)).toMatchObject({ lastStatus: "fired", fireCount: 1 });

      await manager.runScheduledTick("bot_exec", added.id);
      expect(wakes).toHaveLength(1);
      expect(detailOf(manager, "bot_exec", added.id)).toMatchObject({
        lastStatus: "deduped", state: { count: 3, leaked: false },
      });

      await manager.runScheduledTick("bot_exec", added.id);
      expect(wakes).toHaveLength(2);
      expect(detailOf(manager, "bot_exec", added.id)).toMatchObject({ lastStatus: "fired", fireCount: 2 });
    },
  );

  it(
    "supports test dry-run, commit/deliver, draft validation (P1-9), and lingering handles (P1-8)",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const { manager, wakes } = createSandbox();
      const script = [
        "export default async function run(ctx: { manual: boolean; state: Record<string, unknown> }) {",
        '  console.log("hello-stdout");',
        '  console.error("hello-stderr");',
        "  const n = Number(ctx.state.n ?? 0) + 1;",
        '  return { fire: true, prompt: `manual=${ctx.manual} n=${n}`, dedupeKey: "k-const", state: { n } };',
        "}",
      ].join("\n");

      const added = manager.add("bot_dry", { name: "dry", intervalSec: 60, source: script });
      const dry = await manager.test("bot_dry", { id: added.id });
      expect(dry).toMatchObject({ ok: true, stateCommitted: false, delivered: false });
      expect(dry.stdout).toContain("hello-stdout");
      expect(dry.stderr).toContain("hello-stderr");
      expect(wakes).toHaveLength(0);

      const live = await manager.test("bot_dry", { id: added.id, commitState: true, deliver: true });
      expect(live).toMatchObject({ stateCommitted: true, delivered: true });
      expect(wakes).toHaveLength(1);
      expect(detailOf(manager, "bot_dry", added.id).state).toEqual({ n: 1 });

      await expect(manager.test("bot_dry", { name: "   ", source: NOOP_SRC })).rejects.toThrow(/non-empty/);
      await expect(manager.test("../evil", { source: NOOP_SRC })).rejects.toThrow(/Invalid agent ID/);
      await expect(manager.test("bot_dry", { source: NOOP_SRC, commitState: true })).rejects.toThrow(/--commit-state/);

      // P1-8: script leaving an open setInterval resolves promptly instead of hanging until timeoutMs
      const t0 = Date.now();
      const openHandleRes = await manager.test("bot_dry", {
        name: "linger",
        timeoutMs: isWin ? 15_000 : 6_000,
        source: 'export default () => { setInterval(() => {}, 1000); return { fire: true, prompt: "fast-exit" }; };',
      });
      expect(openHandleRes).toMatchObject({ ok: true, prompt: "fast-exit" });
      expect(Date.now() - t0).toBeLessThan(isWin ? 10_000 : 4_000);
    },
  );

  it(
    "kills process tree on hard timeout and classifies signal-obeying scripts as timeout (P1-5)",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const { root, manager, wakes } = createSandbox({ timeoutMsOverrideForTest: isWin ? 6_000 : 1_500 });
      const assertPidDead = (file: string) => {
        expect(existsSync(file)).toBe(true);
        const pid = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
        expect(pid).toBeGreaterThan(1);
        expect(probeRawPidLiveness(pid)).toBe("dead");
      };

      const pidFile = join(root, "grandchild.pid");
      const hangSrc = spawnGrandchildSrc(
        pidFile,
        "  await new Promise(() => {});\n  return { fire: true, prompt: 'unreachable', state: { corrupted: true } };",
      );
      const added = manager.add("bot_to", { name: "sleeper", intervalSec: 60, source: hangSrc, start: true });
      await manager.runScheduledTick("bot_to", added.id);
      expect(detailOf(manager, "bot_to", added.id)).toMatchObject({ lastStatus: "timeout", state: {} });
      expect(wakes).toHaveLength(0);
      assertPidDead(pidFile);

      // P1-1: normal exit spawning a lingering grandchild ALSO kills the grandchild tree
      const normalGcFile = join(root, "normal-gc.pid");
      const normalGcRes = await manager.test("bot_to", {
        source: spawnGrandchildSrc(normalGcFile, '  return { fire: false, summary: "exited-with-gc" };'),
      });
      expect(normalGcRes.ok).toBe(true);
      assertPidDead(normalGcFile);

      // P1-5 & P1-1: script obeying ctx.signal abort classifies as timeout AND kills its lingering grandchild
      const coopGcFile = join(root, "coop-gc.pid");
      const politeSrc = spawnGrandchildSrc(
        coopGcFile,
        [
          "  await new Promise((_, reject) => {",
          "    ctx.signal.addEventListener('abort', () => reject(new Error('cooperative-abort')));",
          "  });",
          "  return null;",
        ].join("\n"),
        "ctx: { signal: AbortSignal }",
      );
      const polite = manager.add("bot_to", { name: "polite", intervalSec: 60, source: politeSrc, start: true });
      await manager.runScheduledTick("bot_to", polite.id);
      const pDetail = detailOf(manager, "bot_to", polite.id);
      expect(pDetail.lastStatus).toBe("timeout");
      expect(pDetail.lastError).toContain("cooperative-abort");
      assertPidDead(coopGcFile);
    },
  );

  it(
    "fences P0-1 update/resetState, P0-2 stop->start(immediate), P0-3 delete, and P1-2 teardown",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const { root, stateRootDir, manager, wakes } = createSandbox({ scheduleDelayMsForTest: () => 5_000 });
      const slowMarked = (marker: string, delayMs = 220) =>
        markedSrc(
          marker,
          `  await new Promise((r) => setTimeout(r, ${delayMs}));\n`
            + "  return { fire: true, prompt: 'stale-v1', state: { stale: true } };",
        );

      // P0-1: slow tick running while update({ source, resetState }) runs -> stale result fenced
      const m1 = join(root, "m1");
      const t1 = manager.add("bot_race", { name: "r1", intervalSec: 60, source: slowMarked(m1, 250), start: true });
      const tick1 = manager.runScheduledTick("bot_race", t1.id);
      await waitForFile(m1);
      manager.update("bot_race", t1.id, {
        source: 'export default () => ({ fire: false, summary: "v2" });', resetState: true,
      });
      await tick1;
      expect(wakes).toHaveLength(0);
      expect(detailOf(manager, "bot_race", t1.id)).toMatchObject({ state: {}, runCount: 0 });

      // P0-2: stop() while inFlight -> start({ immediate: true }) before old inFlight finishes must NOT deadlock
      const { manager: mgr2, wakes: wakes2 } = createSandbox({ scheduleDelayMsForTest: () => 5_000 });
      const m2 = join(root, "m2");
      const t2 = mgr2.add("bot_p02", { name: "p02", intervalSec: 60, source: slowMarked(m2), start: true });
      const inflight = mgr2.runScheduledTick("bot_p02", t2.id);
      await waitForFile(m2);
      const stopP = mgr2.stop("bot_p02", t2.id);
      expect(mgr2.start("bot_p02", t2.id, { immediate: true }).running).toBe(true);
      await Promise.all([inflight, stopP]);
      await waitForWakes(wakes2, 1);
      await mgr2.stop("bot_p02", t2.id);

      // P0-3a: delete() removes from registry BEFORE awaiting inFlight so concurrent start() returns 404
      const m3 = join(root, "m3");
      const t3 = manager.add("bot_race", { name: "r3", intervalSec: 60, source: slowMarked(m3, 250), start: true });
      const inflight3 = manager.runScheduledTick("bot_race", t3.id);
      await waitForFile(m3);
      const delP = manager.delete("bot_race", t3.id);
      expect(() => manager.start("bot_race", t3.id)).toThrow(/not found/);
      await Promise.all([delP, inflight3]);

      // P0-3b & P1-7: delete() aborts & awaits in-flight test({ id }) BEFORE removing files (no commit, no wake)
      const m4 = join(root, "m4");
      const t4 = manager.add("bot_race", { name: "r4", intervalSec: 60, source: slowMarked(m4, 2_000) });
      const testP4 = manager.test("bot_race", { id: t4.id, commitState: true, deliver: true });
      await waitForFile(m4);
      await manager.delete("bot_race", t4.id);
      expect(await testP4).toMatchObject({ ok: false, errorCode: "aborted", stateCommitted: false, delivered: false });
      expect(wakes).toHaveLength(0);

      // P0-3c: test({ id, commitState }) while update({ resetState }) runs mid-execution -> epoch blocks commit
      const m5 = join(root, "m5");
      const t5 = manager.add("bot_race", { name: "r5", intervalSec: 60, source: slowMarked(m5) });
      const testP5 = manager.test("bot_race", { id: t5.id, commitState: true });
      await waitForFile(m5);
      manager.update("bot_race", t5.id, { resetState: true });
      expect(await testP5).toMatchObject({ ok: true, stateCommitted: false });
      expect(detailOf(manager, "bot_race", t5.id).state).toEqual({});

      // P1-2: stopForAgent and purgeAgent abort & await per-agent active tests cleanly without zombie state
      const m6 = join(root, "m6");
      const t6 = manager.add("bot_teardown", {
        name: "td", intervalSec: 60, source: markedSrc(m6, "  await new Promise(() => {});"),
      });
      const activeTest = manager.test("bot_teardown", { id: t6.id, commitState: true, deliver: true });
      await waitForFile(m6);
      await manager.stopForAgent("bot_teardown");
      expect(await activeTest).toMatchObject({ ok: false, errorCode: "aborted" });

      expect(await manager.test("bot_teardown", {
        source: 'export default () => ({ fire: false, summary: "fresh" });',
      })).toMatchObject({ ok: true, summary: "fresh" });

      const m7 = join(root, "m7");
      const activePurgeTest = manager.test("bot_teardown", {
        source: markedSrc(m7, "  await new Promise(() => {});"),
      });
      await waitForFile(m7);
      await manager.purgeAgent("bot_teardown");
      expect(await activePurgeTest).toMatchObject({ ok: false, errorCode: "aborted" });
      expect(existsSync(join(stateRootDir, "bot_teardown", "local-triggers"))).toBe(false);
    },
  );

  it(
    "does not burn state, dedupeKey, or fireCount when deliverWake returns false (P1-1, P1-7)",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      let allowWake = false;
      const { manager, wakes } = createSandbox({
        deliverWake: (agentId, msg) => {
          if (!allowWake) return false;
          wakes.push({ agentId, id: msg.id, text: msg.text });
          return true;
        },
      });
      const retryScript = [
        "export default (ctx: { state: Record<string, unknown> }) => {",
        "  const next = Number(ctx.state.cursor ?? 0) + 1;",
        '  return { fire: true, prompt: `alert-${next}`, dedupeKey: "incident-1", state: { cursor: next } };',
        "};",
      ].join("\n");
      const t = manager.add("bot_p17", { name: "retryable", intervalSec: 60, start: true, source: retryScript });

      await manager.runScheduledTick("bot_p17", t.id);
      expect(detailOf(manager, "bot_p17", t.id)).toMatchObject({
        lastStatus: "error", lastError: "wake delivery failed", fireCount: 0, lastFiredDedupeKey: null, state: {},
      });
      expect(wakes).toHaveLength(0);

      allowWake = true;
      await manager.runScheduledTick("bot_p17", t.id);
      expect(detailOf(manager, "bot_p17", t.id)).toMatchObject({
        lastStatus: "fired", fireCount: 1, lastFiredDedupeKey: "incident-1", state: { cursor: 1 },
      });
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.text).toContain("alert-1");
    },
  );

  it(
    "rejects symlink, malformed, and oversized result envelopes safely (P1-4)",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const { root, manager } = createSandbox();
      const targetFile = join(root, "secret.txt");
      writeFileSync(targetFile, '{"ok":true,"value":{"fire":true,"prompt":"pwned"}}');

      const symlinkRes = await manager.test("bot_p14", {
        source: [
          'import { symlinkSync, rmSync } from "node:fs";',
          'import { dirname, join } from "node:path";',
          'import { fileURLToPath } from "node:url";',
          "export default () => {",
          '  const rf = join(dirname(fileURLToPath(import.meta.url)), "result.json");',
          "  rmSync(rf, { force: true });",
          "  try {",
          `    symlinkSync(${JSON.stringify(targetFile)}, rf);`,
          "  } catch (err) {",
          '    if (process.platform === "win32" && (err as NodeJS.ErrnoException)?.code === "EPERM") return null;',
          "    throw err;",
          "  }",
          "  process.exit(0);",
          "};",
        ].join("\n"),
      });
      if (!isWin || !symlinkRes.ok) {
        expect(symlinkRes).toMatchObject({ ok: false, errorCode: "invalid_result" });
        expect(symlinkRes.error).toContain("regular file");
      }

      const malformedRes = await manager.test("bot_p14", {
        source: [
          'import { writeFileSync } from "node:fs";',
          'import { dirname, join } from "node:path";',
          'import { fileURLToPath } from "node:url";',
          "export default () => {",
          '  writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "result.json"), "{bad");',
          "  process.exit(0);",
          "};",
        ].join("\n"),
      });
      expect(malformedRes).toMatchObject({ ok: false, errorCode: "invalid_result" });

      // P1-5: child HARNESS.save() pre-write 256 KiB guard rejects without dumping huge file
      expect(await manager.test("bot_p14", {
        source: 'export default () => ({ fire: true, prompt: "x".repeat(300 * 1024) });',
      })).toMatchObject({ ok: false, errorCode: "invalid_result", error: "result_too_large" });

      // P2-4: throwing Object.create(null) does not crash HARNESS catch block
      const nullProtoErr = await manager.test("bot_p14", {
        source: "export default () => { throw Object.create(null); };",
      });
      expect(nullProtoErr).toMatchObject({ ok: false, errorCode: "runtime_error" });
      expect(nullProtoErr.error).toContain("non-stringifiable");
    },
  );

  it(
    "enforces single-flight overlap skip, 5-failure auto-pause without waking bot, and recovery on start",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const activityEvents: number[] = [];
      const { root, manager, wakes, logs } = createSandbox({
        onActivity: () => activityEvents.push(manager.inFlightRunCount()),
      });
      const mSlow = join(root, "slow-sf");
      const slow = manager.add("bot_sf", {
        name: "slow", intervalSec: 60,
        source: markedSrc(mSlow, "  await new Promise((r) => setTimeout(r, 250));\n  return null;"),
      });
      manager.start("bot_sf", slow.id);
      expect(manager.inFlightRunCount()).toBe(0);
      expect(activityEvents).toEqual([]);
      const storeRef = (manager as unknown as { store: LocalTriggerStore }).store;
      const origSave = storeRef.saveRegistry.bind(storeRef);
      const first = manager.runScheduledTick("bot_sf", slow.id);
      await waitForFile(mSlow);
      expect(manager.inFlightRunCount()).toBe(1);
      expect(activityEvents).toEqual([1]);
      // P1: skippedOverlaps persist failure must not reject background tick
      storeRef.saveRegistry = () => {
        throw new Error("overlap-ebusy");
      };
      await expect(manager.runScheduledTick("bot_sf", slow.id)).resolves.toBeUndefined();
      storeRef.saveRegistry = origSave;
      await first;
      expect(manager.inFlightRunCount()).toBe(0);
      expect(activityEvents).toEqual([1, 0]);
      await manager.test("bot_sf", { source: NOOP_SRC });
      expect(activityEvents).toEqual([1, 0, 1, 0]);
      expect(detailOf(manager, "bot_sf", slow.id).skippedOverlaps).toBe(1);
      expect(logs.some((l) => l.msg === "local_trigger_persist_failed")).toBe(true);

      const broken = manager.add("bot_sf", {
        name: "broken", intervalSec: 60, source: 'export default async () => { throw new Error("boom-fail"); };',
      });
      manager.start("bot_sf", broken.id);
      for (let i = 1; i <= 5; i += 1) await manager.runScheduledTick("bot_sf", broken.id);
      const d = detailOf(manager, "bot_sf", broken.id);
      expect(d).toMatchObject({ consecutiveFailures: 5, lastStatus: "paused_failures", running: false });
      expect(d.lastError).toContain("boom-fail");
      expect(wakes).toHaveLength(0);

      // P2-5: update({ source }) resets consecutiveFailures to 0 even before restart
      expect(manager.update("bot_sf", broken.id, {
        source: 'export default async () => ({ fire: false, summary: "recovered" });',
      }).consecutiveFailures).toBe(0);
      expect(manager.start("bot_sf", broken.id)).toMatchObject({ running: true, consecutiveFailures: 0 });
      await manager.runScheduledTick("bot_sf", broken.id);
      expect(detailOf(manager, "bot_sf", broken.id)).toMatchObject({ lastStatus: "silent", lastError: null });
    },
  );

  it(
    "persists continuous nextDueAt across restart, auto-resumes enabled/overdue only, and chunks 30d timers",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      let fakeNow = Date.parse("2026-12-28T10:00:00.000Z");
      const { stateRootDir, workRoot, manager } = createSandbox({ now: () => fakeNow });

      const tA = manager.add("bot_persist", {
        name: "future-due", description: "persisted description", intervalSec: 120,
        source: 'export default async () => ({ fire: false, state: { saved: 42 }, summary: "ok" });', start: true,
      });
      expect(manager.activeTriggerCount()).toBe(1);
      const tB = manager.add("bot_persist", {
        name: "stopped-stay-stopped", intervalSec: 60, source: fireSrc("never"),
      });
      const warnings: Error[] = [];
      const onWarn = (w: Error) => {
        warnings.push(w);
      };
      process.on("warning", onWarn);
      const t30d = manager.add("bot_persist", {
        name: "monthly-30d", intervalSec: 30 * 86_400, source: fireSrc("monthly"), start: true,
      });
      await new Promise((r) => setTimeout(r, 30));
      process.off("warning", onWarn);
      expect(warnings.some((w) => w.name === "TimeoutOverflowWarning")).toBe(false);
      expect(t30d).toMatchObject({
        enabled: true, nextDueAt: new Date(fakeNow + 30 * 86_400 * 1000).toISOString(),
      });
      expect(tA.enabled).toBe(true);
      expect(tB.enabled).toBe(false);

      await manager.runScheduledTick("bot_persist", tA.id);
      const expectedDueA = new Date(fakeNow + 120_000).toISOString();

      const tOverdue = manager.add("bot_persist", {
        name: "overdue", intervalSec: 60, source: fireSrc("catchup"), start: true,
      });
      const tExplicitStop = manager.add("bot_persist", {
        name: "stopped-explicit", intervalSec: 60, source: fireSrc("stopped"), start: true,
      });
      await manager.stop("bot_persist", tExplicitStop.id);
      await manager.stopAll();

      const mjsPath = join(stateRootDir, "bot_persist", "local-triggers", "scripts", `${tA.id}.mjs`);
      unlinkSync(mjsPath);

      fakeNow += 90_000;
      const wakes2: Array<{ agentId: string; id: string; text: string }> = [];
      const restarted = new LocalTriggerManager({
        stateRootDir,
        workdirFor: (agentId) => join(workRoot, agentId),
        deliverWake: (agentId, msg) => {
          wakes2.push({ agentId, id: msg.id, text: msg.text });
          return true;
        },
        now: () => fakeNow,
      });
      managers.push(restarted);

      expect(restarted.resumePersistedAgents(["bot_persist", "../invalid_skipped"])).toBe(3);
      expect(restarted.resumeAgent("bot_persist")).toBe(0);
      expect(existsSync(mjsPath)).toBe(true);

      const detA = detailOf(restarted, "bot_persist", tA.id, true);
      expect(detA).toMatchObject({
        running: true, enabled: true, description: "persisted description",
        nextRunAt: expectedDueA, state: { saved: 42 },
      });
      expect(detailOf(restarted, "bot_persist", tB.id).running).toBe(false);
      expect(detailOf(restarted, "bot_persist", tExplicitStop.id)).toMatchObject({ running: false, enabled: false });

      await waitForWakes(wakes2, 1);
      expect(wakes2[0]!.text).toContain("catchup");
      expect(detailOf(restarted, "bot_persist", tOverdue.id).fireCount).toBe(1);

      const updatedA = restarted.update("bot_persist", tA.id, { intervalSec: 300 });
      expect(updatedA.nextDueAt).toBe(new Date(Date.parse(detA.lastRunAt!) + 300_000).toISOString());

      // Chunked multi-hop timer re-arms when remaining > maxTimerDelayMs
      let chunkNow = Date.parse("2026-12-28T11:00:00.000Z");
      const { manager: chunkMgr, wakes: chunkWakes } = createSandbox({
        now: () => chunkNow, scheduleDelayMsForTest: () => 90, maxTimerDelayMsForTest: 35,
      });
      const tChunk = chunkMgr.add("bot_chunk", {
        name: "chunked", intervalSec: 60, source: fireSrc("chunk-done"), start: true,
      });
      const ticker = setInterval(() => {
        chunkNow += 40;
      }, 25);
      try {
        await waitForWakes(chunkWakes, 1);
      } finally {
        clearInterval(ticker);
      }
      expect(chunkWakes[0]!.text).toContain("chunk-done");
      expect(tChunk.enabled).toBe(true);
    },
  );

  it(
    "handles update, stopForAgent, purgeAgent, oversized stdout, missing exports, and immediate start",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const { stateRootDir, manager, wakes } = createSandbox({ scheduleDelayMsForTest: () => 50 });
      const noisySrc = `export default () => {\n`
        + `  process.stdout.write("x".repeat(${L.stdioMaxBytes + 2048}));\n`
        + `  return { fire: false, state: { a: 1 } };\n};`;
      const added = manager.add("bot_clean", { name: "clean", intervalSec: 60, start: true, source: noisySrc });
      expect((await manager.test("bot_clean", { id: added.id, commitState: true })).stdout).toContain("...(truncated)");

      const updated = manager.update("bot_clean", added.id, {
        name: "clean-v2", intervalSec: 300, description: "updated desc", resetState: true,
      });
      expect(updated.name).toBe("clean-v2");
      expect(detailOf(manager, "bot_clean", added.id).state).toEqual({});

      await manager.stopForAgent("bot_clean");
      expect(existsSync(join(stateRootDir, "bot_clean", "local-triggers"))).toBe(true);
      await manager.purgeAgent("bot_clean");
      expect(existsSync(join(stateRootDir, "bot_clean", "local-triggers"))).toBe(false);

      // Runtime non-function / early-exit / invalid shapes (including function & symbol P2-4)
      for (const [src, errorCode] of [
        ["export default 123;", "invalid_result"],
        ["export default () => { process.exit(0); };", "runtime_error"],
        ['export default () => "not-an-object";', "invalid_result"],
        ["export default () => (() => 1);", "invalid_result"],
        ['export default () => Symbol("nope");', "invalid_result"],
      ] as const) {
        expect(await manager.test("bot_err", { source: src })).toMatchObject({ ok: false, errorCode });
      }
      expect(() => manager.add("bot_err", { name: "no-def", intervalSec: 60, source: "export const x = 1;" }))
        .toThrow(/export a default function/i);
      const validForUpd = manager.add("bot_err", { name: "upd-def", intervalSec: 60, source: NOOP_SRC });
      expect(() =>
        manager.update("bot_err", validForUpd.id, { source: "// export default () => null;\nexport const y = 2;" }),
      ).toThrow(/export a default function/i);

      const imm = manager.add("bot_imm", { name: "imm", intervalSec: 60, source: fireSrc("hi now") });
      manager.start("bot_imm", imm.id, { immediate: true });
      await waitForWakes(wakes, 1);
      expect(await manager.delete("bot_imm", imm.id)).toEqual({ deleted: true, id: imm.id });
    },
  );

  it(
    "covers concurrency queuing, abort/stopAll, deliverWake throws, and store bounds (P2-10)",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const { root, stateRootDir, manager, logs } = createSandbox({
        maxConcurrentRuns: 1,
        maxConsecutiveFailures: 2,
        deliverWake: async () => {
          throw new Error("wake-down");
        },
      });

      for (const badAgentId of ["../bad", "machine", "Machine", "work_threads", "WORK_THREADS"]) {
        expect(() => manager.status(badAgentId), badAgentId).toThrow(/Invalid agent ID/);
      }
      expect(() => manager.status("bot_edge", "../bad")).toThrow(/not found/);
      expect(() => manager.update("bot_edge", "lt_missing", { name: "x" })).toThrow(/not found/);
      await expect(manager.delete("bot_edge", "lt_missing")).rejects.toThrow(/not found/);
      for (const [input, re] of [
        [{ name: "bad", intervalSec: 60, source: 123 as unknown as string }, /string/],
        [{ name: "bad", description: 99 as unknown as string, intervalSec: 60, source: NOOP_SRC }, /description/],
        [{ name: "bad", intervalSec: 60.5, source: NOOP_SRC }, /integer/],
        [{ name: "bad", intervalSec: 60, timeoutSec: 10.5, source: NOOP_SRC }, /integer/],
      ] as const) {
        expect(() => manager.add("bot_edge", input)).toThrow(re);
      }

      const slowSrc = sleepSrc(150, "{ fire: true, prompt: 'go' }");
      const t1 = manager.add("bot_edge", { name: "t1", intervalSec: 60, source: slowSrc });
      const t2 = manager.add("bot_edge", { name: "t2", intervalSec: 60, source: slowSrc });
      expect(() => manager.update("bot_edge", t1.id, {})).toThrow(/at least one field/);
      expect(() => manager.update("bot_edge", t1.id, { source: 42 as unknown as string })).toThrow(/string/);
      await expect(manager.test("bot_edge", {})).rejects.toThrow(/either a trigger id or/);
      await expect(manager.test("bot_edge", { id: t1.id, source: slowSrc })).rejects.toThrow(/either a trigger id or/);

      manager.start("bot_edge", t1.id);
      expect(manager.start("bot_edge", t1.id).running).toBe(true);
      manager.start("bot_edge", t2.id);
      await Promise.all([manager.runScheduledTick("bot_edge", t1.id), manager.runScheduledTick("bot_edge", t2.id)]);
      expect(logs.some((l) => l.msg.includes("wake delivery failed"))).toBe(true);

      const preAborted = new AbortController();
      preAborted.abort();
      const abortedRun = await executeTriggerScript({
        triggerId: "lt_preabort", name: "pre", compiledScriptPath: join(root, "unused.mjs"),
        cwd: root, manual: true, state: {}, timeoutMs: 1_000, signal: preAborted.signal,
      });
      expect(abortedRun).toMatchObject({ ok: false, kind: "aborted" });

      const tVanish = manager.add("bot_edge", { name: "vanish", intervalSec: 60, source: NOOP_SRC, start: true });
      unlinkSync(join(stateRootDir, "bot_edge", "local-triggers", "scripts", `${tVanish.id}.mjs`));
      unlinkSync(join(stateRootDir, "bot_edge", "local-triggers", "scripts", `${tVanish.id}.ts`));
      await manager.runScheduledTick("bot_edge", tVanish.id);
      expect(detailOf(manager, "bot_edge", tVanish.id).lastStatus).toBe("error");
      await manager.runScheduledTick("bot_edge", tVanish.id);
      expect(detailOf(manager, "bot_edge", tVanish.id).lastStatus).toBe("paused_failures");

      const holdSrc = sleepSrc(300);
      const tHold = manager.add("bot_edge", { name: "hold", intervalSec: 60, source: holdSrc, start: true });
      const tQ = manager.add("bot_edge", { name: "q", intervalSec: 60, source: holdSrc, start: true });
      const pHold = manager.runScheduledTick("bot_edge", tHold.id);
      const pQueued = manager.runScheduledTick("bot_edge", tQ.id);
      const clientAbort = new AbortController();
      const pClientCancel = manager.test("bot_edge", { id: tQ.id, signal: clientAbort.signal });
      const pTestQueuedDel = manager.test("bot_edge", { id: tQ.id });
      await new Promise((r) => setTimeout(r, 30));
      clientAbort.abort();
      await manager.delete("bot_edge", tQ.id);
      const [clientRes, delTestRes] = await Promise.all([pClientCancel, pTestQueuedDel, pHold, pQueued]);
      expect(clientRes).toMatchObject({ ok: false, errorCode: "aborted" });
      expect(delTestRes).toMatchObject({ ok: false, errorCode: "aborted" });

      // start({ immediate: true }) on ALREADY running trigger fires promptly
      const { manager: immMgr, wakes: immWakes } = createSandbox({ scheduleDelayMsForTest: () => 60_000 });
      const tAlready = immMgr.add("bot_imm2", {
        name: "already-running", intervalSec: 60, source: fireSrc("nudge-now"), start: true,
      });
      immMgr.start("bot_imm2", tAlready.id, { immediate: true });
      await waitForWakes(immWakes, 1);
      expect(immWakes[0]!.text).toContain("nudge-now");
      await immMgr.stopAll();

      // Rollback in-memory records on persistAgent failure in add/update/start/stop/delete (P2-3)
      const { manager: rbMgr } = createSandbox({ scheduleDelayMsForTest: () => 60_000 });
      const rbExisting = rbMgr.add("bot_rb", { name: "orig", intervalSec: 60, source: NOOP_SRC });
      const storeRef = (rbMgr as unknown as { store: LocalTriggerStore }).store;
      const origSave = storeRef.saveRegistry.bind(storeRef);
      storeRef.saveRegistry = () => {
        throw new Error("disk-full");
      };
      expect(() => rbMgr.add("bot_rb", { name: "fail-add", intervalSec: 60, source: NOOP_SRC })).toThrow(/disk-full/);
      expect((rbMgr.status("bot_rb") as { triggers: unknown[] }).triggers).toHaveLength(1);
      expect(() => rbMgr.update("bot_rb", rbExisting.id, { name: "fail-upd" })).toThrow(/disk-full/);
      expect(detailOf(rbMgr, "bot_rb", rbExisting.id).name).toBe("orig");
      expect(() => rbMgr.start("bot_rb", rbExisting.id)).toThrow(/disk-full/);
      expect(detailOf(rbMgr, "bot_rb", rbExisting.id)).toMatchObject({
        enabled: false, running: false, nextDueAt: null,
      });
      await expect(rbMgr.delete("bot_rb", rbExisting.id)).rejects.toThrow(/disk-full/);
      expect((rbMgr.status("bot_rb") as { triggers: unknown[] }).triggers).toHaveLength(1);
      storeRef.saveRegistry = origSave;
      rbMgr.start("bot_rb", rbExisting.id);
      storeRef.saveRegistry = () => {
        throw new Error("disk-full");
      };
      await expect(rbMgr.stop("bot_rb", rbExisting.id)).rejects.toThrow(/disk-full/);
      expect(detailOf(rbMgr, "bot_rb", rbExisting.id)).toMatchObject({ enabled: true, running: true });
      storeRef.saveRegistry = origSave;
      await rbMgr.stopAll();

      // P1: persistAgent failure during finishOk + finally does NOT double-count, clobber lastStatus, or strand timer
      const { manager: pErrMgr, logs: pErrLogs } = createSandbox({ scheduleDelayMsForTest: () => 60_000 });
      const pErrTrig = pErrMgr.add("bot_perr", { name: "perr", intervalSec: 60, source: NOOP_SRC });
      const pErrStore = (pErrMgr as unknown as { store: LocalTriggerStore }).store;
      const pErrOrigSave = pErrStore.saveRegistry.bind(pErrStore);
      pErrMgr.start("bot_perr", pErrTrig.id);
      pErrStore.saveRegistry = () => {
        throw new Error("transient-ebusy");
      };
      await expect(pErrMgr.runScheduledTick("bot_perr", pErrTrig.id)).resolves.toBeUndefined();
      pErrStore.saveRegistry = pErrOrigSave;
      const afterErr = detailOf(pErrMgr, "bot_perr", pErrTrig.id);
      expect(afterErr).toMatchObject({ runCount: 1, lastStatus: "silent", running: true });
      expect(afterErr.nextRunAt).not.toBeNull();
      expect(pErrLogs.some((l) => l.level === "warn" && l.msg === "local_trigger_persist_failed")).toBe(true);
      await pErrMgr.stopAll();

      // Store symlink rejection & bounds (P1-2, P2-10, P2-3)
      const store = new LocalTriggerStore(stateRootDir);
      expect(() => store.readSource("bot_edge", "bad")).toThrow(/Invalid trigger ID/);
      expect(store.readSource("bot_edge", "lt_missing999")).toBeNull();
      const tSym = manager.add("bot_sym", { name: "sym", intervalSec: 60, source: NOOP_SRC });
      const symTarget = join(root, "outside.txt");
      writeFileSync(symTarget, "secret");
      const symMjs = join(stateRootDir, "bot_sym", "local-triggers", "scripts", `${tSym.id}.mjs`);
      try {
        unlinkSync(symMjs);
        symlinkSync(symTarget, symMjs);
        expect(lstatSync(store.ensureCompiledScriptPath("bot_sym", tSym.id)).isFile()).toBe(true);
      } catch (err) {
        if (!isWin || (err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
      }

      const badRegPath = join(stateRootDir, "bot_r2", "local-triggers", "registry.json");
      mkdirSync(join(stateRootDir, "bot_r2", "local-triggers", "state"), { recursive: true });
      writeFileSync(badRegPath, "{broken");
      expect(store.loadRegistry("bot_r2")).toEqual([]);
      const baseRec = { sourceSha256: "x", sourceBytes: 1, createdAt: "t", updatedAt: "t" };
      writeFileSync(badRegPath, JSON.stringify({
        version: 1,
        triggers: [
          { ...baseRec, id: "lt_valid01", name: "a", intervalSec: 10, timeoutSec: 10 },
          { ...baseRec, id: "lt_valid02", name: "b", intervalSec: 60, timeoutSec: 4 },
          { ...baseRec, id: "lt_valid03", name: "c", intervalSec: 60, timeoutSec: 301 },
          { ...baseRec, id: "lt_valid04", name: "d", intervalSec: 86_400 * 31, timeoutSec: 10 },
        ],
      }));
      expect(store.loadRegistry("bot_r2")).toEqual([]);
      const manyValid = Array.from({ length: L.maxPerBot + 4 }, (_, i) => ({
        ...baseRec, id: `lt_cap_${String(i).padStart(4, "0")}`, name: `t-${i}`, intervalSec: 60, timeoutSec: 30,
      }));
      writeFileSync(badRegPath, JSON.stringify({ version: 1, triggers: [manyValid[0], ...manyValid] }));
      expect(store.loadRegistry("bot_r2")).toHaveLength(L.maxPerBot);
      writeFileSync(join(stateRootDir, "bot_r2", "local-triggers", "state", "lt_valid01.json"), "[1,2]");
      expect(store.readState("bot_r2", "lt_valid01")).toEqual({});
      writeFileSync(join(stateRootDir, "bot_r2", "local-triggers", "state", "lt_valid02.json"), "{broken-json");
      expect(store.readState("bot_r2", "lt_valid02")).toEqual({});

      // onActiveCountChange notifies on start/stop
      const activeTransitions: number[] = [];
      const { manager: cntMgr } = createSandbox({ onActiveCountChange: (n) => activeTransitions.push(n) });
      const tCnt = cntMgr.add("bot_cnt", { name: "c", intervalSec: 60, source: NOOP_SRC, start: true });
      await cntMgr.stop("bot_cnt", tCnt.id);
      expect(activeTransitions).toEqual([1, 0]);
      await cntMgr.stopAll();

      // stopAll cancels queued test & rejects subsequent add/update/start/test with 503
      const pHold2 = manager.runScheduledTick("bot_edge", tHold.id);
      const pDraftQueued = manager.test("bot_edge", { source: holdSrc }).catch((err: unknown) => err);
      await new Promise((r) => setTimeout(r, 30));
      await manager.stopAll();
      await pHold2;
      expect(await pDraftQueued).toBeInstanceOf(LocalTriggerError);
      expect(() =>
        manager.add("bot_edge", { name: "late", intervalSec: 60, source: NOOP_SRC }),
      ).toThrow(/shutting down/);
      expect(() => manager.update("bot_edge", t1.id, { name: "late" })).toThrow(/shutting down/);
      expect(() => manager.start("bot_edge", t1.id)).toThrow(/shutting down/);
      await expect(manager.test("bot_edge", { id: t1.id })).rejects.toThrow(/shutting down/);
      expect(manager.resumeAgent("bot_edge")).toBe(0);
    },
  );

  it(
    "runNow executes a single one-shot check on paused triggers without re-enabling the schedule",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      const { manager } = createSandbox();
      const slowSrc = `export default async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { fire: false, summary: "one-shot checked" };
      };`;
      const paused = manager.add("bot_oneshot", {
        name: "Paused watcher",
        intervalSec: 300,
        source: slowSrc,
        start: false,
      });
      expect(paused.enabled).toBe(false);
      expect(paused.running).toBe(false);

      const immediate = manager.runNow("bot_oneshot", paused.id);
      expect(immediate.inFlight).toBe(true);
      expect(immediate.enabled).toBe(false);
      expect(immediate.running).toBe(false);
      expect(immediate.nextRunAt).toBeNull();

      await vi.waitFor(() => {
        const snap = manager.status("bot_oneshot", paused.id);
        if ("trigger" in snap) {
          expect(snap.trigger.inFlight).toBe(false);
          expect(snap.trigger.runCount).toBe(1);
          expect(snap.trigger.lastStatus).toBe("silent");
          expect(snap.trigger.lastSummary).toBe("one-shot checked");
          expect(snap.trigger.enabled).toBe(false);
          expect(snap.trigger.running).toBe(false);
          expect(snap.trigger.nextRunAt).toBeNull();
        }
      }, { timeout: isWin ? 15_000 : 8_000, interval: 25 });
      await manager.stopAll();
    },
  );

  it(
    "arms periodic scheduling when start() is called while a paused runNow() tick is in-flight",
    { timeout: SUBPROC_TIMEOUT },
    async () => {
      let mgrRef: LocalTriggerManager | null = null;
      let triggerId = "";
      const { manager } = createSandbox({
        scheduleDelayMsForTest: () =>
          mgrRef && triggerId && detailOf(mgrRef, "bot_race", triggerId).runCount >= 2 ? 60_000 : 30,
      });
      mgrRef = manager;
      const slowSrc = [
        "export default async (ctx: { manual: boolean; state: { modes?: boolean[] } }) => {",
        "  await new Promise((r) => setTimeout(r, 60));",
        "  const modes = [...(ctx.state.modes ?? []), ctx.manual];",
        '  return { fire: false, summary: "tick ok", state: { modes } };',
        "};",
      ].join("\n");
      const paused = manager.add("bot_race", {
        name: "Paused then started",
        intervalSec: 300,
        source: slowSrc,
        start: false,
      });
      triggerId = paused.id;

      const first = manager.runNow("bot_race", paused.id);
      expect(first.inFlight).toBe(true);
      expect(first.running).toBe(false);

      const started = manager.start("bot_race", paused.id);
      expect(started.enabled).toBe(true);
      expect(started.running).toBe(true);

      await vi.waitFor(() => {
        const snap = manager.status("bot_race", paused.id);
        if ("trigger" in snap) {
          expect(snap.trigger.inFlight).toBe(false);
          expect(snap.trigger.runCount).toBe(2);
          expect(snap.trigger.lastSummary).toBe("tick ok");
          expect(snap.trigger.state).toEqual({ modes: [true, false] });
          expect(snap.trigger.enabled).toBe(true);
          expect(snap.trigger.running).toBe(true);
          expect(snap.trigger.nextRunAt).not.toBeNull();
        }
      }, { timeout: isWin ? 20_000 : 10_000, interval: 25 });
      await manager.stopAll();
    },
  );
});

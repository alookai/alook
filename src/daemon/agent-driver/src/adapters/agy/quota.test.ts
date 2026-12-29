import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAgyQuota, readAgyQuota } from "./quota.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const liveShapeUsage = {
  conversation_id: "",
  status: "SUCCESS",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.75,
              reset_time: "2026-12-06T04:14:05Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.95,
              reset_time: "2026-12-01T07:30:14Z",
            },
            {
              id: "gemini-argon-wtu-weekly",
              window: "weekly",
              remaining_fraction: 0.8,
              reset_time: "2026-12-06T18:00:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-01T08:00:00Z",
            },
            {
              id: "future-bucket",
              name: "Future Model Quota",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-07T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

describe("AGY native /usage quota", () => {
  it("maps known multi-group /usage buckets without requiring bucket.name, omits epoch-zero resets, ignores unknown future buckets, and rejects model turns", () => {
    const parsed = parseAgyQuota(liveShapeUsage, "A".repeat(22));
    expect(parsed).toEqual({
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [
        {
          bucket: {
            limitId: "gemini-5h",
            product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
            model: { kind: "reported", id: "Gemini Models" },
            window: { kind: "provider_defined", id: "5h", displayName: "Five Hour Limit Remaining" },
          },
          usedPercent: expect.closeTo(5, 6),
          resetsAt: "2026-12-01T07:30:14.000Z",
        },
        {
          bucket: {
            limitId: "gemini-weekly",
            product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
            model: { kind: "reported", id: "Gemini Models" },
            window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" },
          },
          usedPercent: 25,
          resetsAt: "2026-12-06T04:14:05.000Z",
        },
        {
          bucket: {
            limitId: "gemini-argon-wtu-weekly",
            product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
            model: { kind: "reported", id: "Gemini Models" },
            window: { kind: "provider_defined", id: "weekly", displayName: "Argon Weekly Limit Remaining" },
          },
          usedPercent: expect.closeTo(20, 6),
          resetsAt: "2026-12-06T18:00:00.000Z",
        },
        {
          bucket: {
            limitId: "3p-5h",
            product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
            model: { kind: "reported", id: "Claude and GPT models" },
            window: { kind: "provider_defined", id: "5h", displayName: "Five Hour Limit Remaining" },
          },
          usedPercent: 100,
          resetsAt: "2026-12-01T08:00:00.000Z",
        },
        {
          bucket: {
            limitId: "3p-weekly",
            product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
            model: { kind: "reported", id: "Claude and GPT models" },
            window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" },
          },
          usedPercent: 0,
        },
      ],
    });

    for (const invalidPayload of [
      { ...liveShapeUsage, num_turns: 1 },
      { ...liveShapeUsage, conversation_id: "unexpected" },
      { ...liveShapeUsage, usage: { input_tokens: 10 } },
      { ...liveShapeUsage, command: { name: "usage", data: { groups: [] } } },
      { ...liveShapeUsage, command: { name: "usage", data: { groups: [{ buckets: [{ id: "gemini-5h" }] }] } } },
      { ...liveShapeUsage, command: { name: "usage", data: { groups: [{ buckets: [{ id: "unknown-only", remaining_fraction: 0.5 }] }] } } },
    ]) {
      expect(parseAgyQuota(invalidPayload, "A".repeat(22))).toMatchObject({
        status: "error",
        code: "invalid_response",
      });
    }
  });

  it("skips spawning agy and returns non-retryable unavailable with a distinct epoch when Enterprise Gateway is enabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-agy-quota-gw-"));
    roots.push(root);
    mkdirSync(join(root, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(root, ".gemini", "config", "config.json"),
      JSON.stringify({ gateway: { enabled: true, url: "https://relay.example", apiKey: "k" } }),
    );
    const spawn = vi.fn();
    const observed = await readAgyQuota({ home: root, env: {}, spawn: spawn as never });
    expect(observed).toMatchObject({
      status: "error",
      code: "unavailable",
      retryable: false,
    });
    expect(observed?.sourceEpoch).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("drops a stale concurrent read instead of overwriting a newer sourceEpoch", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-agy-quota-race-"));
    roots.push(root);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstPromise = readAgyQuota({
      home: root,
      env: {},
      readCredentialsFile: async () => {
        await firstGate;
        return JSON.stringify({ gateway: { enabled: true } });
      },
      spawn: vi.fn() as never,
    });
    const second = await readAgyQuota({
      home: root,
      env: {},
      readCredentialsFile: async () => JSON.stringify({ gateway: { enabled: true } }),
      spawn: vi.fn() as never,
    });
    releaseFirst();
    const first = await firstPromise;
    expect(second).toMatchObject({ status: "error", code: "unavailable", retryable: false });
    expect(first).toBeNull();
  });

  it.skipIf(process.platform === "win32")("invokes usage --json (never --print) once, strips API-key env vars, preserves proxy, keeps stable epoch across steady/transient reads, and rotates epoch on unauthorized or gateway transitions", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-agy-quota-"));
    roots.push(root);
    const command = join(root, "agy");
    const calls = join(root, "calls.jsonl");
    const modeFile = join(root, "mode");
    writeFileSync(modeFile, "ok");
    writeFileSync(
      command,
      `#!${process.execPath}
const fs = require('node:fs');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({
  argv: process.argv.slice(2),
  ci: process.env.CI,
  noAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  hasApiKey: Object.keys(process.env).some((k) => /^(?:GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL)$/i.test(k)),
  httpsProxy: process.env.HTTPS_PROXY,
}) + '\\n');
if (mode === 'network') {
  process.stderr.write('error: fetch failed: ECONNREFUSED 127.0.0.1:7897\\n');
  process.exit(1);
}
if (mode === 'unauth') {
  console.log(JSON.stringify({ status: 'ERROR', error: 'Not authenticated. Sign in required.' }));
  process.exit(1);
}
console.log(${JSON.stringify(JSON.stringify(liveShapeUsage))});
`,
      { mode: 0o755 },
    );

    const env = {
      PATH: process.env.PATH,
      GEMINI_API_KEY: "should-strip",
      google_gemini_base_url: "https://strip.invalid",
      HTTPS_PROXY: "http://127.0.0.1:7897",
    };

    const first = await readAgyQuota({ command, home: root, env });
    const second = await readAgyQuota({ command, home: root, env });
    expect(first).toMatchObject({ status: "available" });
    expect(second).toMatchObject({ status: "available" });
    expect(second?.sourceEpoch).toBe(first?.sourceEpoch);

    writeFileSync(modeFile, "network");
    const transient = await readAgyQuota({ command, home: root, env });
    expect(transient).toEqual({
      status: "error",
      sourceEpoch: first?.sourceEpoch,
      code: "network",
      retryable: true,
    });

    writeFileSync(modeFile, "unauth");
    const unauth = await readAgyQuota({ command, home: root, env });
    expect(unauth).toMatchObject({ status: "error", code: "unauthorized", retryable: false });
    expect(unauth?.sourceEpoch).not.toBe(first?.sourceEpoch);

    const unauthAgain = await readAgyQuota({ command, home: root, env });
    expect(unauthAgain).toEqual(unauth);

    writeFileSync(modeFile, "ok");
    const relogged = await readAgyQuota({ command, home: root, env });
    expect(relogged).toMatchObject({ status: "available" });
    expect(relogged?.sourceEpoch).not.toBe(unauth?.sourceEpoch);
    expect(relogged?.sourceEpoch).not.toBe(first?.sourceEpoch);

    mkdirSync(join(root, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(root, ".gemini", "config", "config.json"),
      JSON.stringify({ gateway: { enabled: true } }),
    );
    const gateway = await readAgyQuota({ command, home: root, env });
    expect(gateway).toMatchObject({ status: "error", code: "unavailable", retryable: false });
    expect(gateway?.sourceEpoch).not.toBe(relogged?.sourceEpoch);

    const gatewayAgain = await readAgyQuota({ command, home: root, env });
    expect(gatewayAgain).toEqual(gateway);

    const recorded = readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(recorded).toHaveLength(6);
    for (const call of recorded) {
      expect(call).toEqual({
        argv: ["usage", "--json"],
        ci: "1",
        noAutoUpdate: "true",
        hasApiKey: false,
        httpsProxy: "http://127.0.0.1:7897",
      });
      expect(call.argv).not.toContain("--print");
    }
  });

  it.skipIf(process.platform === "win32")("bounds a hanging command and cleans up the child process tree", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-agy-quota-timeout-"));
    roots.push(root);
    const command = join(root, "agy");
    const pidFile = join(root, "pid");
    writeFileSync(
      command,
      `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setInterval(()=>{},1000);`,
      { mode: 0o755 },
    );
    expect(await readAgyQuota({ command, home: root, env: { PATH: process.env.PATH }, timeoutMs: 500 })).toMatchObject({
      status: "error",
      code: "unavailable",
    });
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
  });

  it("classifies structured ERROR payloads without collapsing them into invalid_response", () => {
    const epoch = "A".repeat(22);
    expect(parseAgyQuota({
      status: "ERROR",
      error: "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.",
    }, epoch)).toEqual({ status: "error", sourceEpoch: epoch, code: "provider_error", retryable: false });
    expect(parseAgyQuota({
      status: "ERROR",
      error: "Authentication required: please sign in again",
    }, epoch)).toEqual({ status: "error", sourceEpoch: epoch, code: "unauthorized", retryable: false });
    expect(parseAgyQuota({
      status: "ERROR",
      error: "dial tcp: lookup cloudcode-pa.googleapis.com: ECONNREFUSED",
    }, epoch)).toEqual({ status: "error", sourceEpoch: epoch, code: "network", retryable: true });
    expect(parseAgyQuota({
      status: "ERROR",
      error: "HTTP 429 Too Many Requests: rate limit exceeded",
    }, epoch)).toEqual({ status: "error", sourceEpoch: epoch, code: "provider_error", retryable: true });
  });

  it.skipIf(process.platform === "win32").each([
    {
      name: "region eligibility rejection on exit 1",
      exitCode: 1,
      stdout: JSON.stringify({
        conversation_id: "",
        status: "ERROR",
        response: "",
        error: "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.",
        num_turns: 0,
      }),
      stderr: "",
      expected: { status: "error", code: "provider_error", retryable: false },
    },
    {
      name: "auth failure on exit 1",
      exitCode: 1,
      stdout: JSON.stringify({ status: "ERROR", error: "Not authenticated. Sign in required." }),
      stderr: "",
      expected: { status: "error", code: "unauthorized", retryable: false },
    },
    {
      name: "agy usage subcommand unauthenticated stderr on exit 1",
      exitCode: 1,
      stdout: "",
      stderr: "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.",
      expected: { status: "error", code: "unauthorized", retryable: false },
    },
    {
      name: "agy not signed in stderr on exit 1",
      exitCode: 1,
      stdout: "",
      stderr: "Error: not signed in; run 'agy login' to sign in",
      expected: { status: "error", code: "unauthorized", retryable: false },
    },
    {
      name: "unsupported older agy CLI missing usage subcommand on exit 1",
      exitCode: 1,
      stdout: "",
      stderr: "Error: unknown command \"usage\" for \"agy\"",
      expected: { status: "error", code: "unavailable", retryable: false },
    },
    {
      name: "auth failure in stdout alongside harmless stderr warning on exit 1",
      exitCode: 1,
      stdout: "Sign in required before running /usage.",
      stderr: "warning: deprecated config key ignored",
      expected: { status: "error", code: "unauthorized", retryable: false },
    },
    {
      name: "network failure on exit 1",
      exitCode: 1,
      stdout: "",
      stderr: "error: fetch failed: ECONNREFUSED 127.0.0.1:7897",
      expected: { status: "error", code: "network", retryable: true },
    },
    {
      name: "rate limit on exit 1",
      exitCode: 1,
      stdout: JSON.stringify({ status: "ERROR", error: "Upstream service unavailable (503)" }),
      stderr: "",
      expected: { status: "error", code: "provider_error", retryable: true },
    },
    {
      name: "malformed JSON on exit 0",
      exitCode: 0,
      stdout: "not-valid-json",
      stderr: "",
      expected: { status: "error", code: "invalid_response", retryable: true },
    },
    {
      name: "opaque CLI crash on exit 1",
      exitCode: 1,
      stdout: "",
      stderr: "fatal: segmentation fault",
      expected: { status: "error", code: "unavailable", retryable: true },
    },
  ])("surfaces structured quota error for $name", async ({ exitCode, stdout, stderr, expected }) => {
    const root = mkdtempSync(join(tmpdir(), "alook-agy-quota-err-"));
    roots.push(root);
    const command = join(root, "agy");
    writeFileSync(
      command,
      `#!${process.execPath}
if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)} + '\\n');
if (${JSON.stringify(stdout)}) process.stdout.write(${JSON.stringify(stdout)} + '\\n');
process.exit(${exitCode});
`,
      { mode: 0o755 },
    );
    expect(await readAgyQuota({ command, home: root, env: { PATH: process.env.PATH } })).toMatchObject(expected);
  });

  it("preserves unwrapped Windows .cmd shim script args before usage --json (RedTeam P1-1)", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-agy-quota-shim-"));
    roots.push(root);
    const shimPath = "C:\\Users\\Alook\\AppData\\Roaming\\npm\\agy.cmd";
    const nodeExe = "C:\\Users\\Alook\\AppData\\Roaming\\npm\\node.exe";
    const agyJs = "C:\\Users\\Alook\\AppData\\Roaming\\npm\\node_modules\\@alook\\agy\\bin\\agy.js";
    const shimBody = '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@alook\\agy\\bin\\agy.js" %*\r\n';
    const spawnSpy = vi.fn(() => {
      throw new Error("spawn_captured");
    });
    const res = await readAgyQuota({
      command: shimPath,
      home: root,
      platform: "win32",
      env: {},
      probeDeps: {
        readFileSync: () => shimBody,
        existsSync: (p) => p === nodeExe || p === agyJs,
      },
      spawn: spawnSpy as never,
    });
    expect(res).toMatchObject({ status: "error" });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [spawnedCmd, spawnedArgs, spawnOpts] = spawnSpy.mock.calls[0] as unknown as [string, string[], { shell?: boolean }];
    expect(spawnedCmd).toBe(nodeExe);
    expect(spawnedArgs).toEqual([agyJs, "usage", "--json"]);
    expect(spawnOpts.shell).toBe(false);
  });

  it("isolates per-accountKey scopes and classifies output_limit errors as invalid_response", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-agy-quota-multi-"));
    roots.push(root);
    const scriptBody = `process.stdout.write(${JSON.stringify(JSON.stringify(liveShapeUsage))} + '\\n');\nprocess.exit(0);\n`;
    const command = process.platform === "win32" ? join(root, "agy.cmd") : join(root, "agy");
    if (process.platform === "win32") {
      const jsPath = join(root, "agy.js");
      writeFileSync(jsPath, scriptBody);
      writeFileSync(command, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
    } else {
      writeFileSync(command, `#!${process.execPath}\n${scriptBody}`, { mode: 0o755 });
    }

    const acc1 = await readAgyQuota({
      command,
      home: root,
      accountKey: "agy:acc_1",
      env: { PATH: process.env.PATH, GEMINI_HOME: join(root, "a1"), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    });
    const acc2 = await readAgyQuota({
      command,
      home: root,
      accountKey: "agy:acc_2",
      env: { PATH: process.env.PATH, GEMINI_HOME: join(root, "a2"), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    });
    expect(acc1).toMatchObject({ status: "available" });
    expect(acc2).toMatchObject({ status: "available" });
    expect(acc1?.sourceEpoch).not.toBe(acc2?.sourceEpoch);

    const overflow = await readAgyQuota({
      command,
      home: root,
      accountKey: "agy:overflow",
      outputMaxBytes: 16,
      env: { PATH: process.env.PATH, GEMINI_HOME: join(root, "a3"), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    });
    expect(overflow).toMatchObject({ status: "error", code: "invalid_response", retryable: true });

    // Managed GEMINI_HOME passes --gemini_dir and --app_data_dir before usage --json
    const capturedCalls: string[][] = [];
    const spawnSpy = vi.fn((_cmd: string, args: string[]) => {
      capturedCalls.push(args);
      throw new Error("stop-after-capture");
    });
    await readAgyQuota({
      command: "/usr/local/bin/agy",
      home: root,
      accountKey: "agy:acc_flags",
      env: { GEMINI_HOME: join(root, "a4"), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
      spawn: spawnSpy as never,
    });
    expect(capturedCalls[0]).toEqual(["--gemini_dir", join(root, "a4"), "--app_data_dir", "antigravity-cli", "usage", "--json"]);

    // Default AGY isolated slot (AGY_APP_DATA_DIR without GEMINI_HOME) passes underscore flags
    const slotRel = "../.alook/runtime-homes/agy/default";
    await readAgyQuota({
      command: "/usr/local/bin/agy",
      home: root,
      env: { AGY_APP_DATA_DIR: slotRel },
      spawn: spawnSpy as never,
    });
    expect(capturedCalls[1]).toEqual([
      "--gemini_dir",
      join(root, ".gemini"),
      "--app_data_dir",
      slotRel,
      "usage",
      "--json",
    ]);

    // Case-insensitive agy_app_data_dir also maps cleanly, while un-isolated default omits flags
    await readAgyQuota({
      command: "/usr/local/bin/agy",
      home: root,
      env: { agy_app_data_dir: "sessions/alook-default" },
      spawn: spawnSpy as never,
    });
    expect(capturedCalls[2]).toEqual([
      "--gemini_dir",
      join(root, ".gemini"),
      "--app_data_dir",
      "sessions/alook-default",
      "usage",
      "--json",
    ]);

    await readAgyQuota({
      command: "/usr/local/bin/agy",
      home: root,
      env: {},
      spawn: spawnSpy as never,
    });
    expect(capturedCalls[3]).toEqual(["usage", "--json"]);
  });
});

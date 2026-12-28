import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { scrubbedProbeEnv } from "../../../src/daemon/agent-driver/src/internal/probe"
import { sanitizeChildEnv as sanitizeComputerDriverEnv } from "../../../src/daemon/computer-driver/src/host-process"
import { scrubStrictChildEnv } from "../../../src/daemon/src/util/security"
import { TEST_FILE_RE, walkRepoFiles } from "./ast-scan-helpers"
import {
  inspectComputerDriverFactoryRedaction,
  inspectDaemonBotSyncFailClosed,
  inspectEmailHeaderSemicolonSplit,
  inspectPrivateFileHelpers,
  inspectRemoteTransferFileRead,
  inspectSetTimeoutOverflowGuard,
  inspectTriggersRegularFileIo,
  inspectTunnelReqAuth,
  inspectUserRunnerEnvScrub,
} from "./daemon-security-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const PROXY_LOCAL_COMPUTER_PATH = "src/daemon/src/credentials/proxy-local-computer.ts"
const DAEMON_WS_HANDLERS_PATH = "src/daemon/src/daemon/daemon-ws-handlers.ts"
const DAEMON_BOT_SYNC_PATH = "src/daemon/src/daemon/daemon-bot-sync.ts"
const REMOTE_TRANSFER_PATH = "src/daemon/src/credentials/remote-transfer.ts"
const PRIVATE_JSON_FILE_PATH = "src/daemon/src/cli/private-json-file.ts"
const UTIL_SECURITY_PATH = "src/daemon/src/util/security.ts"
const COMPUTER_DRIVER_FACTORY_PATH = "src/daemon/src/cli/computer-driver-factory.ts"
const EMAIL_ROOT = "src/daemon/src/im/email"
const TRIGGERS_ROOT = "src/daemon/src/triggers"

const DAEMON_STRICT_ENV_FILES = [
  "src/daemon/src/triggers/runner.ts",
  "src/daemon/src/pii/evaluator.ts",
  "src/daemon/src/credentials/computer-host-ops.ts",
  "src/daemon/src/credentials/computer-script-runner.ts",
  "src/daemon/src/cli/computer-driver-factory.ts",
  "src/daemon/src/accounts/account-login.ts",
  "src/daemon/src/accounts/account-store.ts",
  "src/daemon/agent-driver/src/internal/probe.ts",
  "src/daemon/agent-driver/src/internal/discovery-process.ts",
  "src/daemon/agent-driver/src/internal/local-data.ts",
  "src/daemon/agent-driver/src/provider-quota.ts",
] as const

const COMPUTER_DRIVER_ENV_FILES = [
  "src/daemon/computer-driver/src/host-process.ts",
  "src/daemon/computer-driver/src/providers/macos.ts",
  "src/daemon/computer-driver/src/providers/macos-uds-host.ts",
] as const

const DAEMON_STRICT_SCRUBBERS = new Set(["scrubbedProbeEnv", "buildTriggerChildEnv", "scrubStrictChildEnv"])
const COMPUTER_DRIVER_SCRUBBERS = new Set(["sanitizeChildEnv"])

const STRICT_CLAMPED_TIMER_FILES = new Set([
  "src/daemon/src/triggers/manager.ts",
  "src/daemon/src/triggers/runner.ts",
  "src/daemon/src/clones/runtime-lifecycle.ts",
  "src/daemon/src/clones/runtime-events.ts",
  "src/daemon/src/daemon/daemon-self-sleep.ts",
  "src/daemon/src/daemon/running-liveness-reminder.ts",
  "src/daemon/src/daemon/channel-follow-watchdog.ts",
  "src/daemon/src/im/email/gmail-connector.ts",
  "src/daemon/src/server/ws-control-channel.ts",
])

const isProdTs = (rel: string, name: string) =>
  name.endsWith(".ts") && !TEST_FILE_RE.test(rel) && !name.endsWith(".d.ts")

describe("daemon security contract (tunnel, bot sync, email, transfer, triggers file I/O, runner env, timers)", () => {
  it("enforces fail-closed isAllowedRemoteBot + isAllowedPeerMachine before tunnel decryption", () => {
    const proxySource = readFileSync(resolve(REPO_ROOT, PROXY_LOCAL_COMPUTER_PATH), "utf8")
    const wsSource = readFileSync(resolve(REPO_ROOT, DAEMON_WS_HANDLERS_PATH), "utf8")
    expect(inspectTunnelReqAuth(PROXY_LOCAL_COMPUTER_PATH, proxySource)).toEqual([])
    expect(inspectTunnelReqAuth(DAEMON_WS_HANDLERS_PATH, wsSource)).toEqual([])

    const allDaemonFiles = walkRepoFiles(REPO_ROOT, ["src/daemon/src"], isProdTs)
    const tunnelReqFiles = allDaemonFiles.filter((f) => f.source.includes("machine:tunnel_req"))
    expect(tunnelReqFiles.length).toBeGreaterThanOrEqual(1)
    expect(tunnelReqFiles.flatMap((f) => inspectTunnelReqAuth(f.file, f.source))).toEqual([])
  })

  it("verifies daemon-bot-sync never returns literal true on unready/cold-start fallback", () => {
    const source = readFileSync(resolve(REPO_ROOT, DAEMON_BOT_SYNC_PATH), "utf8")
    expect(inspectDaemonBotSyncFailClosed(DAEMON_BOT_SYNC_PATH, source)).toEqual([])
  })

  it("bans naive .split(';') on raw RFC 5322 email header values under src/daemon/src/im/email/**", () => {
    const emailFiles = walkRepoFiles(REPO_ROOT, [EMAIL_ROOT], isProdTs)
    expect(emailFiles.length).toBeGreaterThanOrEqual(4)
    expect(emailFiles.flatMap((f) => inspectEmailHeaderSemicolonSplit(f.file, f.source))).toEqual([])
    const mimeParser = emailFiles.find((f) => f.file.endsWith("/mime-parser.ts"))
    expect(mimeParser?.source).toContain("splitOutsideQuotes")
  })

  it("verifies remote-transfer.ts uses O_NOFOLLOW + bounded chunk reads instead of readFile", () => {
    const source = readFileSync(resolve(REPO_ROOT, REMOTE_TRANSFER_PATH), "utf8")
    expect(inspectRemoteTransferFileRead(REMOTE_TRANSFER_PATH, source)).toEqual([])
  })

  it("Rule A: enforces O_NOFOLLOW + fstat.isFile() across src/daemon/src/triggers/** and shared file helpers", () => {
    const triggerFiles = walkRepoFiles(REPO_ROOT, [TRIGGERS_ROOT], isProdTs)
    expect(triggerFiles.length).toBeGreaterThanOrEqual(4)
    expect(triggerFiles.flatMap((f) => inspectTriggersRegularFileIo(f.file, f.source))).toEqual([])

    const privSrc = readFileSync(resolve(REPO_ROOT, PRIVATE_JSON_FILE_PATH), "utf8")
    expect(
      inspectPrivateFileHelpers(PRIVATE_JSON_FILE_PATH, privSrc, [
        "readPrivateRegularFile",
        "writePrivateTextExclusive",
        "writePrivateContentViaTemp",
      ]),
    ).toEqual([])

    const secSrc = readFileSync(resolve(REPO_ROOT, UTIL_SECURITY_PATH), "utf8")
    expect(inspectPrivateFileHelpers(UTIL_SECURITY_PATH, secSrc, ["readBoundedRegularFileUtf8"])).toEqual([])
  })

  it("Rule B: enforces strict env scrubbing (ALOOK_*, LD_*, DYLD_*, NODE_OPTIONS) for user runners", () => {
    const daemonViolations = DAEMON_STRICT_ENV_FILES.flatMap((rel) =>
      inspectUserRunnerEnvScrub(rel, readFileSync(resolve(REPO_ROOT, rel), "utf8"), DAEMON_STRICT_SCRUBBERS),
    )
    expect(daemonViolations).toEqual([])

    const cdViolations = COMPUTER_DRIVER_ENV_FILES.flatMap((rel) =>
      inspectUserRunnerEnvScrub(rel, readFileSync(resolve(REPO_ROOT, rel), "utf8"), COMPUTER_DRIVER_SCRUBBERS),
    )
    expect(cdViolations).toEqual([])

    const factorySrc = readFileSync(resolve(REPO_ROOT, COMPUTER_DRIVER_FACTORY_PATH), "utf8")
    expect(inspectComputerDriverFactoryRedaction(COMPUTER_DRIVER_FACTORY_PATH, factorySrc)).toEqual([])

    const hostileEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      ALOOK_MACHINE_KEY: "cmk_secret",
      ALOOK_PROXY_TOKEN: "vch_secret",
      ALOOK_PROXY_TOKEN_FILE: "/tmp/voucher",
      ALOOK_DATA_DIR: "/home/.alook",
      ALOOK_CUSTOM_SECRET: "secret",
      LD_PRELOAD: "/evil.so",
      LD_LIBRARY_PATH: "/evil/lib",
      LD_AUDIT: "/evil/audit.so",
      DYLD_INSERT_LIBRARIES: "/evil.dylib",
      DYLD_LIBRARY_PATH: "/evil/dyld",
      DYLD_FRAMEWORK_PATH: "/evil/fw",
      DYLD_FORCE_FLAT_NAMESPACE: "1",
      NODE_OPTIONS: "--require=/evil.js",
    }
    const strippedKeys = Object.keys(hostileEnv).filter((k) => k !== "PATH")
    const scrubbedOutputs = [
      scrubbedProbeEnv(undefined, hostileEnv),
      scrubStrictChildEnv(hostileEnv),
      sanitizeComputerDriverEnv(hostileEnv, { redactPatterns: [/^ALOOK_/i] }),
    ]
    for (const out of scrubbedOutputs) {
      expect(out.PATH).toBe("/usr/bin")
      for (const key of strippedKeys) {
        expect(out, `scrubber leaked ${key}`).not.toHaveProperty(key)
      }
    }
  })

  it("Rule C: enforces setTimeout 32-bit overflow guard (MAX_TIMEOUT_MS = 2_147_483_647) in daemon", () => {
    const allDaemonFiles = walkRepoFiles(REPO_ROOT, ["src/daemon/src"], isProdTs)
    expect(allDaemonFiles.length).toBeGreaterThan(50)
    const violations = allDaemonFiles.flatMap((f) =>
      inspectSetTimeoutOverflowGuard(f.file, f.source, {
        requireClampOnNonLiteral: STRICT_CLAMPED_TIMER_FILES.has(f.file),
      }),
    )
    expect(violations).toEqual([])
  })

  it("catches synthetic violations for tunnel, bot-sync, email, and remote-transfer rules", () => {
    const badTunnelAfterDecrypt = `
      export async function handleRemoteComputerTunnelReq(cmd: unknown, deps: any) {
        const res = await openAndSealTunnel({ cmd })
        await deps.isAllowedRemoteBot(cmd)
        await deps.isAllowedPeerMachine(cmd)
        return res
      }
    `
    expect(
      inspectTunnelReqAuth("src/daemon/src/credentials/bad-tunnel.ts", badTunnelAfterDecrypt).map((v) => v.rule),
    ).toEqual(["tunnel-req-fail-closed-auth", "tunnel-req-fail-closed-auth"])

    const badTunnelFailOpen = `
      export async function handleRemoteComputerTunnelReq(cmd: unknown, deps: any) {
        const okBot = deps.isAllowedRemoteBot ? await deps.isAllowedRemoteBot(cmd) : true
        const okPeer = (await deps.isAllowedPeerMachine?.(cmd)) ?? true
        if (!okBot || !okPeer) return null
        return openAndSealTunnel({ cmd })
      }
    `
    expect(
      inspectTunnelReqAuth("src/daemon/src/credentials/bad-fail-open.ts", badTunnelFailOpen).map((v) => v.rule),
    ).toEqual(["tunnel-req-fail-closed-auth", "tunnel-req-fail-closed-auth"])

    const badTunnelCommentBypass = `
      channel.onCommand((command) => {
        if (command.type !== "machine:tunnel_req") return
        // isAllowedRemoteBot isAllowedPeerMachine
        void handleRemoteComputerTunnelReq(command, { hasLocalBot: botSync.hasBot })
      })
    `
    expect(
      inspectTunnelReqAuth("src/daemon/src/daemon/bad-comment-bypass.ts", badTunnelCommentBypass).map((v) => v.rule),
    ).toEqual(["tunnel-req-fail-closed-auth"])

    const badBotSync = `
      async function isAllowedRemoteBot(agentId: string): Promise<boolean> {
        if (!remoteBotAuthReady) return true
        return allowedRemoteBotIds.has(agentId)
      }
      async function isAllowedPeerMachine(machineId: string): Promise<boolean> {
        return peerMachineAuthReady ? allowedPeerMachineIds.has(machineId) : true
      }
    `
    expect(
      inspectDaemonBotSyncFailClosed("src/daemon/src/daemon/bad-sync.ts", badBotSync)
        .map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 3, rule: "daemon-bot-sync-no-literal-true-fallback" },
      { line: 7, rule: "daemon-bot-sync-no-literal-true-fallback" },
    ])

    const badArrowBotSync = `
      const isAllowedRemoteBot = (agentId: string) => allowedRemoteBotIds.has(agentId) || true
      const isAllowedPeerMachine = (machineId: string) => peerMap.get(machineId) ?? true
    `
    expect(
      inspectDaemonBotSyncFailClosed("src/daemon/src/daemon/bad-arrow-sync.ts", badArrowBotSync)
        .map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 2, rule: "daemon-bot-sync-no-literal-true-fallback" },
      { line: 3, rule: "daemon-bot-sync-no-literal-true-fallback" },
    ])

    const okBotSync = `
      async function isAllowedRemoteBot(agentId: string): Promise<boolean> {
        if (!agentId) return false
        if (remoteBotAuthReady && allowedRemoteBotIds.has(agentId)) return true
        return remoteBotAuthReady && allowedRemoteBotIds.has(agentId)
      }
      async function isAllowedPeerMachine(machineId: string): Promise<boolean> {
        if (!machineId) return false
        if (peerMachineAuthReady && allowedPeerMachineIds.has(machineId)) return true
        return peerMachineAuthReady && allowedPeerMachineIds.has(machineId)
      }
    `
    expect(inspectDaemonBotSyncFailClosed("src/daemon/src/daemon/ok-sync.ts", okBotSync)).toEqual([])

    const badEmail = `
      function parseAuth(raw: string) {
        const a = raw.split(";")
        const b = raw.split(/;\\s*/)
        return [a, b]
      }
    `
    expect(
      inspectEmailHeaderSemicolonSplit("src/daemon/src/im/email/bad.ts", badEmail)
        .map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 3, rule: "email-header-no-naive-semicolon-split" },
      { line: 4, rule: "email-header-no-naive-semicolon-split" },
    ])

    const okEmail = `
      function parseAuth(ct: string, raw: string) {
        const mimeType = ct.split(";", 1)[0]
        const parts = splitOutsideQuotes(raw, ";")
        return [mimeType, parts]
      }
    `
    expect(inspectEmailHeaderSemicolonSplit("src/daemon/src/im/email/ok.ts", okEmail)).toEqual([])

    const badTransfer = `
      import * as fs from "node:fs"
      export async function readBinaryFileForTransfer(p: string, maxBytes: number) {
        const bytes = await fs.promises.readFile(p)
        if (bytes.byteLength > maxBytes) throw new Error("too big")
        return bytes
      }
    `
    expect(
      inspectRemoteTransferFileRead("src/daemon/src/credentials/bad-transfer.ts", badTransfer).map((v) => v.rule),
    ).toEqual([
      "remote-transfer-bounded-nofollow-read",
      "remote-transfer-bounded-nofollow-read",
      "remote-transfer-bounded-nofollow-read",
    ])
  })

  it("catches synthetic fail-red violations for Rules A (triggers), B (runner env), and C (setTimeout)", () => {
    // Rule A negative: raw fs ops, openSync without O_NOFOLLOW, stat() instead of fstatSync(),
    // second unsafe openSync hiding behind a safe one, and renamed/missing private helper
    const badTriggerIo = `
      import * as fs from "node:fs"
      import { readFileSync, writeFileSync, openSync, fstatSync } from "node:fs"
      export function loadUnsafe(p: string, p2: string) {
        const a = readFileSync(p, "utf8")
        writeFileSync(p, "x", { mode: 0o600 })
        const fd1 = openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!fstatSync(fd1).isFile()) return null
        const fd2 = openSync(p2, fs.constants.O_RDONLY)
        const fd3 = openSync(p2, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!fs.stat(p2).isFile()) return null
        const fd4 = openSync(p2, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!fstatSync(fd4).isFile) return null
        fd1 = openSync(p2, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        let fd5 = openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        fd5 = openSync(p2, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!fstatSync(fd5).isFile()) return null
        return [a, fd1, fd2, fd3, fd4, fd5]
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-io.ts", badTriggerIo)
        .map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 5, rule: "triggers-nofollow-regular-file-io" },
      { line: 6, rule: "triggers-nofollow-regular-file-io" },
      { line: 9, rule: "triggers-nofollow-regular-file-io" },
      { line: 10, rule: "triggers-nofollow-regular-file-io" },
      { line: 12, rule: "triggers-nofollow-regular-file-io" },
      { line: 14, rule: "triggers-nofollow-regular-file-io" },
      { line: 15, rule: "triggers-nofollow-regular-file-io" },
    ])

    const badHelper = `
      import * as fs from "node:fs"
      export function readPrivateRegularFile(p: string, maxBytes: number) {
        const fd = fs.openSync(p, fs.constants.O_RDONLY)
        return { ok: true, text: fs.readFileSync(fd, "utf8") }
      }
    `
    expect(
      inspectPrivateFileHelpers("src/daemon/src/cli/bad-helper.ts", badHelper, [
        "readPrivateRegularFile",
        "writePrivateTextExclusive",
      ]).map((v) => v.rule),
    ).toEqual(["triggers-nofollow-regular-file-io", "triggers-nofollow-regular-file-io"])

    const okTriggerIo = `
      import { constants, fstatSync, openSync, closeSync } from "node:fs"
      import { readPrivateRegularFile } from "../cli/private-json-file.js"
      export function loadSafe(p: string) {
        const fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          if (!fstatSync(fd).isFile()) return null
        } finally {
          closeSync(fd)
        }
        return readPrivateRegularFile(p, 1024)
      }
    `
    expect(inspectTriggersRegularFileIo("src/daemon/src/triggers/ok-io.ts", okTriggerIo)).toEqual([])

    // Rule B negative: raw process.env, weak sanitizeChildEnv, spread overwrite,
    // namespace wt.Worker, and dynamic require/import of child_process & worker_threads
    const badRunnerEnv = `
      import { spawn, execFile } from "node:child_process"
      import * as wt from "node:worker_threads"
      import { spawnAgentProcess } from "@alook/agent-driver/host"
      import { sanitizeChildEnv } from "@alook/shared/child-env"
      export async function runUnsafe(
        cmd: string,
        extra: Record<string, unknown>,
        deps: { spawn?: typeof spawnAgentProcess },
      ) {
        spawn(cmd, [], { env: process.env })
        execFile(cmd, [], { env: sanitizeChildEnv(process.env) })
        spawnAgentProcess(cmd, [], { env: { ...process.env } })
        ;(deps.spawn ?? spawnAgentProcess)(cmd, [], { env: process.env })
        spawn(cmd, [], { env: scrubbedProbeEnv(), ...extra })
        new wt.Worker("1+1", { eval: true })
        require("node:child_process").spawn(cmd, [], { env: process.env })
        const dynWt = await import("node:worker_threads")
        return new dynWt.Worker("1+1", { eval: true })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-env.ts", badRunnerEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 11, rule: "user-runner-strict-env-scrub" },
      { line: 12, rule: "user-runner-strict-env-scrub" },
      { line: 13, rule: "user-runner-strict-env-scrub" },
      { line: 14, rule: "user-runner-strict-env-scrub" },
      { line: 15, rule: "user-runner-strict-env-scrub" },
      { line: 16, rule: "user-runner-strict-env-scrub" },
      { line: 17, rule: "user-runner-strict-env-scrub" },
      { line: 19, rule: "user-runner-strict-env-scrub" },
    ])

    const okRunnerEnv = `
      import { spawn } from "node:child_process"
      import * as wt from "node:worker_threads"
      import { scrubbedProbeEnv, spawnAgentProcess } from "@alook/agent-driver/host"
      export function runSafe(cmd: string) {
        const env = buildTriggerChildEnv(process.env)
        spawnAgentProcess(cmd, [], { env })
        spawn(cmd, [], { env: scrubStrictChildEnv() })
        return new wt.Worker("1+1", { eval: true, env: scrubbedProbeEnv() })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/ok-env.ts", okRunnerEnv, DAEMON_STRICT_SCRUBBERS),
    ).toEqual([])

    const badFactoryTrailingSpread = `
      export async function createDaemonComputerDriver(overrides: Record<string, unknown>) {
        return createComputerDriver({ redactEnvPatterns: [/^ALOOK_/i], ...overrides })
      }
    `
    expect(
      inspectComputerDriverFactoryRedaction("src/daemon/src/cli/bad-factory.ts", badFactoryTrailingSpread)
        .map((v) => v.rule),
    ).toEqual(["user-runner-strict-env-scrub"])

    // Rule C negative: > 2^31-1 overflow, unclamped arithmetic/config delay, globalThis/global.setTimeout
    const badTimers = `
      const MAX_TIMEOUT_MS = 3_000_000_000
      const THIRTY_DAYS_MS = 30 * 86_400_000
      export function armUnsafe(
        config: { retentionMs: number; intervalSec: number },
        attempt: number,
        targetAt: number,
      ) {
        setTimeout(() => {}, 30 * 86_400_000)
        setTimeout(() => {}, THIRTY_DAYS_MS)
        setTimeout(() => {}, config.intervalSec * 1000)
        setTimeout(() => {}, 1000 * 2 ** attempt)
        setTimeout(() => {}, targetAt - Date.now())
        setTimeout(() => {}, config.retentionMs)
        globalThis.setTimeout(() => {}, 30 * 86_400_000)
        global.setTimeout(() => {}, config.retentionMs)
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-timer.ts", badTimers)
        .map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 2, rule: "settimeout-32bit-overflow-guard" },
      { line: 9, rule: "settimeout-32bit-overflow-guard" },
      { line: 10, rule: "settimeout-32bit-overflow-guard" },
      { line: 11, rule: "settimeout-32bit-overflow-guard" },
      { line: 12, rule: "settimeout-32bit-overflow-guard" },
      { line: 13, rule: "settimeout-32bit-overflow-guard" },
      { line: 14, rule: "settimeout-32bit-overflow-guard" },
      { line: 15, rule: "settimeout-32bit-overflow-guard" },
      { line: 16, rule: "settimeout-32bit-overflow-guard" },
    ])

    const badSchedulerUnclamped = `
      export function arm(delayMs: number) {
        return globalThis.setTimeout(() => {}, delayMs)
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard(
        "src/daemon/src/triggers/bad-sched.ts",
        badSchedulerUnclamped,
        { requireClampOnNonLiteral: true },
      ).map((v) => v.rule),
    ).toEqual(["settimeout-32bit-overflow-guard"])

    const okTimers = `
      const MAX_TIMEOUT_MS = 2_147_483_647
      export function armSafe(config: { retentionMs: number; intervalSec: number }, attempt: number, targetAt: number) {
        setTimeout(() => {}, clampTimeoutMs(config.retentionMs))
        setTimeout(() => {}, Math.min(config.intervalSec * 1000, MAX_TIMEOUT_MS))
        const backoff = clampTimeoutMs(1000 * 2 ** attempt)
        globalThis.setTimeout(() => {}, backoff)
        const remaining = Math.min(Math.max(0, targetAt - Date.now()), MAX_TIMEOUT_MS)
        setTimeout(() => {}, remaining)
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/ok-timer.ts", okTimers, {
        requireClampOnNonLiteral: true,
      }),
    ).toEqual([])
  })
})

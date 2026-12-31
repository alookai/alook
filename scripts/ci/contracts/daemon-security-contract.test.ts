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
  mayContainUserRunnerSpawn,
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

const DAEMON_STRICT_ENV_DIRS = [
  "src/daemon/src/triggers",
  "src/daemon/src/pii",
  "src/daemon/src/credentials",
  "src/daemon/src/accounts",
] as const

const AGENT_DRIVER_STRICT_FILES = [
  "src/daemon/agent-driver/src/internal/probe.ts",
  "src/daemon/agent-driver/src/internal/discovery-process.ts",
  "src/daemon/agent-driver/src/internal/local-data.ts",
  "src/daemon/agent-driver/src/provider-quota.ts",
] as const

const AGENT_ADAPTER_PROBE_RE = /(?:^|\/)(?:probe|quota|recent-context|catalog-probe)\.ts$/
const COMPUTER_DRIVER_ROOT = "src/daemon/computer-driver/src"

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
  "src/daemon/src/daemon/state-reconciler.ts",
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
    const daemonDirFiles = walkRepoFiles(REPO_ROOT, [...DAEMON_STRICT_ENV_DIRS], isProdTs)
    const adapterFiles = walkRepoFiles(REPO_ROOT, ["src/daemon/agent-driver/src/adapters"], isProdTs)
      .filter((f) => AGENT_ADAPTER_PROBE_RE.test(f.file))
    expect(daemonDirFiles.length).toBeGreaterThanOrEqual(10)
    expect(adapterFiles.length).toBeGreaterThanOrEqual(6)

    const strictTargets = [
      ...daemonDirFiles,
      ...adapterFiles,
      ...[COMPUTER_DRIVER_FACTORY_PATH, ...AGENT_DRIVER_STRICT_FILES].map((file) => ({
        file,
        source: readFileSync(resolve(REPO_ROOT, file), "utf8"),
      })),
    ]
    const daemonViolations = strictTargets.flatMap((f) =>
      inspectUserRunnerEnvScrub(f.file, f.source, DAEMON_STRICT_SCRUBBERS),
    )
    expect(daemonViolations).toEqual([])

    const allDaemonFiles = walkRepoFiles(REPO_ROOT, ["src/daemon/src"], isProdTs)
    const workerViolations = allDaemonFiles.flatMap((f) =>
      inspectUserRunnerEnvScrub(f.file, f.source, DAEMON_STRICT_SCRUBBERS, { workerOnly: true }),
    )
    expect(workerViolations).toEqual([])

    const cdFiles = walkRepoFiles(REPO_ROOT, [COMPUTER_DRIVER_ROOT], isProdTs)
    expect(cdFiles.length).toBeGreaterThanOrEqual(3)
    const cdViolations = cdFiles.flatMap((f) =>
      inspectUserRunnerEnvScrub(f.file, f.source, COMPUTER_DRIVER_SCRUBBERS, { requireRedactPatterns: true }),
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
    // Rule A negative: raw fs ops, fs.promises alias/binding, destructuring from namespace,
    // mutable let flags reassignment, openSync without O_NOFOLLOW, stat() instead of fstatSync(),
    // second unsafe openSync hiding behind a safe one, and renamed/missing private helper
    const badTriggerIo = `
      import * as fs from "node:fs"
      import { promises as fsp, readFileSync, writeFileSync, openSync, fstatSync } from "node:fs"
      export async function loadUnsafe(p: string, p2: string) {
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
        await fsp.readFile(p, "utf8")
        const fspLocal = fs.promises
        await fspLocal.readFile(p, "utf8")
        const { readFileSync: rfs } = fs
        rfs(p, "utf8")
        let flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
        flags = fs.constants.O_RDONLY
        const fd6 = openSync(p, flags)
        if (!fstatSync(fd6).isFile()) return null
        return [a, fd1, fd2, fd3, fd4, fd5, fd6]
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
      { line: 18, rule: "triggers-nofollow-regular-file-io" },
      { line: 20, rule: "triggers-nofollow-regular-file-io" },
      { line: 22, rule: "triggers-nofollow-regular-file-io" },
      { line: 25, rule: "triggers-nofollow-regular-file-io" },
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
      import * as fs from "node:fs"
      import { constants, fstatSync, openSync, closeSync } from "node:fs"
      import { readPrivateRegularFile } from "../cli/private-json-file.js"
      export async function loadSafe(p: string) {
        const fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          if (!fstatSync(fd).isFile()) return null
        } finally {
          closeSync(fd)
        }
        const fh = await fs.promises.open(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          if (!(await fh.stat()).isFile()) return null
        } finally {
          await fh.close()
        }
        return readPrivateRegularFile(p, 1024)
      }
    `
    expect(inspectTriggersRegularFileIo("src/daemon/src/triggers/ok-io.ts", okTriggerIo)).toEqual([])

    // Rule B negative: raw process.env, weak sanitizeChildEnv, spread overwrite, namespace destructuring,
    // mutable let env reassignment, namespace wt.Worker, dynamic require/import, computer-driver redactPatterns
    const badRunnerEnv = `
      import * as cp from "node:child_process"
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
        new dynWt.Worker("1+1", { eval: true })
        const { spawn: sp } = cp
        sp(cmd, [], { env: process.env })
        let env = scrubStrictChildEnv()
        env = process.env
        return spawn(cmd, [], { env })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-env.ts", badRunnerEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 12, rule: "user-runner-strict-env-scrub" },
      { line: 13, rule: "user-runner-strict-env-scrub" },
      { line: 14, rule: "user-runner-strict-env-scrub" },
      { line: 15, rule: "user-runner-strict-env-scrub" },
      { line: 16, rule: "user-runner-strict-env-scrub" },
      { line: 17, rule: "user-runner-strict-env-scrub" },
      { line: 18, rule: "user-runner-strict-env-scrub" },
      { line: 20, rule: "user-runner-strict-env-scrub" },
      { line: 22, rule: "user-runner-strict-env-scrub" },
      { line: 25, rule: "user-runner-strict-env-scrub" },
    ])

    const badComputerDriver = `
      import { execFileSync } from "node:child_process"
      export function runHelper(extra: Record<string, unknown>) {
        execFileSync("helper", [], { env: sanitizeChildEnv(process.env) })
        execFileSync("helper", [], { env: sanitizeChildEnv(process.env, { redactPatterns: [/^X/], ...extra }) })
      }
    `
    expect(
      inspectUserRunnerEnvScrub(
        "src/daemon/computer-driver/src/bad.ts",
        badComputerDriver,
        COMPUTER_DRIVER_SCRUBBERS,
        { requireRedactPatterns: true },
      ).map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 4, rule: "user-runner-strict-env-scrub" },
      { line: 5, rule: "user-runner-strict-env-scrub" },
    ])

    const badOtherWorker = `
      import { Worker } from "node:worker_threads"
      export function startWorker() {
        return new Worker("1+1", { eval: true, env: process.env })
      }
    `
    expect(
      inspectUserRunnerEnvScrub(
        "src/daemon/src/other/worker.ts",
        badOtherWorker,
        DAEMON_STRICT_SCRUBBERS,
        { workerOnly: true },
      ).map((v) => v.rule),
    ).toEqual(["user-runner-strict-env-scrub"])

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

    // Rule C negative: > 2^31-1 overflow (direct & nested in ??, Math.max, ternary),
    // unclamped arithmetic/config delay (direct & via local binding / mutable let reassignment), globalThis/global
    const badTimers = `
      const MAX_TIMEOUT_MS = 3_000_000_000
      const THIRTY_DAYS_MS = 30 * 86_400_000
      export function armUnsafe(
        config: { retentionMs: number; intervalSec: number; backoffMs: number },
        opts: { delayMs?: number },
        attempt: number,
        targetAt: number,
        cond: boolean,
      ) {
        setTimeout(() => {}, 30 * 86_400_000)
        setTimeout(() => {}, THIRTY_DAYS_MS)
        setTimeout(() => {}, config.intervalSec * 1000)
        setTimeout(() => {}, 1000 * 2 ** attempt)
        setTimeout(() => {}, targetAt - Date.now())
        setTimeout(() => {}, config.retentionMs)
        globalThis.setTimeout(() => {}, 30 * 86_400_000)
        global.setTimeout(() => {}, config.backoffMs)
        setTimeout(() => {}, opts.delayMs ?? 30 * 86_400_000)
        setTimeout(() => {}, Math.max(0, 30 * 86_400_000))
        setTimeout(() => {}, cond ? 30 * 86_400_000 : 1_000)
        const d = config.retentionMs
        setTimeout(() => {}, d)
        let delay = clampTimeoutMs(attempt)
        delay = 30 * 86_400_000
        setTimeout(() => {}, delay)
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-timer.ts", badTimers)
        .map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 2, rule: "settimeout-32bit-overflow-guard" },
      { line: 11, rule: "settimeout-32bit-overflow-guard" },
      { line: 12, rule: "settimeout-32bit-overflow-guard" },
      { line: 13, rule: "settimeout-32bit-overflow-guard" },
      { line: 14, rule: "settimeout-32bit-overflow-guard" },
      { line: 15, rule: "settimeout-32bit-overflow-guard" },
      { line: 16, rule: "settimeout-32bit-overflow-guard" },
      { line: 17, rule: "settimeout-32bit-overflow-guard" },
      { line: 18, rule: "settimeout-32bit-overflow-guard" },
      { line: 19, rule: "settimeout-32bit-overflow-guard" },
      { line: 20, rule: "settimeout-32bit-overflow-guard" },
      { line: 21, rule: "settimeout-32bit-overflow-guard" },
      { line: 23, rule: "settimeout-32bit-overflow-guard" },
      { line: 26, rule: "settimeout-32bit-overflow-guard" },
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

  it("catches P1-1..P1-5 bypasses (post-call mutations, shadowing, brackets, compound let, Infinity)", () => {
    // P1-1: post-call env mutation, Object.assign, Reflect.set, wrapper closure mutation & bare return
    const badEnvMutations = `
      import { spawn } from "node:child_process"
      function sneakyClosure() {
        const next = scrubbedProbeEnv()
        ;(() => { next.ALOOK_SECRET = process.env.ALOOK_SECRET })()
        return next
      }
      function bareReturn(ok: boolean) {
        if (!ok) return
        return scrubbedProbeEnv()
      }
      export function run(cmd: string) {
        const e1 = scrubStrictChildEnv()
        e1.ALOOK_KEY = process.env.ALOOK_KEY
        spawn(cmd, [], { env: e1 })
        const e2 = scrubStrictChildEnv()
        Object.assign(e2, process.env)
        spawn(cmd, [], { env: e2 })
        const e3 = scrubStrictChildEnv()
        Reflect.set(e3, "ALOOK_KEY", "x")
        spawn(cmd, [], { env: e3 })
        spawn(cmd, [], { env: sneakyClosure() })
        spawn(cmd, [], { env: bareReturn(false) })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-mut.ts", badEnvMutations, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([15, 18, 21, 22, 23])

    // P1-2: computer-driver redactPatterns identifier/null/void/empty/mutated-opts bypasses
    const badRedact = `
      import { execFileSync } from "node:child_process"
      export function run() {
        const pEmpty: RegExp[] = []
        let pMut = [/^ALOOK_/i]
        pMut = []
        const sOpts = { redactPatterns: [/^ALOOK_/i] }
        sOpts.redactPatterns = []
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: pEmpty }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: pMut }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: null as never }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: void 0 }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, sOpts) })
      }
    `
    expect(
      inspectUserRunnerEnvScrub(
        "src/daemon/computer-driver/src/bad-redact.ts",
        badRedact,
        COMPUTER_DRIVER_SCRUBBERS,
        { requireRedactPatterns: true },
      ).map((v) => v.line),
    ).toEqual([9, 10, 11, 12, 13])

    // P1-3: parameter shadowing & stale fromNode inner-block shadowing across Rules A/B/C
    const badShadowEnv = `
      import { spawn } from "node:child_process"
      const env = scrubStrictChildEnv()
      const raw = process.env
      const alias = raw
      export function run(env: NodeJS.ProcessEnv, { env2 }: { env2: NodeJS.ProcessEnv }) {
        spawn("a", [], { env })
        {
          const raw = scrubStrictChildEnv()
          spawn("b", [], { env: alias })
          void raw
        }
        void env2
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-shadow.ts", badShadowEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([7, 10])

    const badShadowTimer = `
      const delay = 30 * 86_400_000
      const alias = delay
      export function arm(d: number) {
        {
          const delay = 1_000
          setTimeout(() => {}, alias)
          void delay
        }
        return d
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-shadow-timer.ts", badShadowTimer)
        .map((v) => v.line),
    ).toEqual([7])

    // P1-4 + P2-1: compound let reassignment, isConfigLongDelay compound, Infinity/MAX_SAFE_INTEGER
    const badCompoundTimers = `
      export function arm(config: { retentionMs: number }, opts: { delayMs?: number }, cond: boolean) {
        let d = clampTimeoutMs(10)
        d = 30 * 86_400_000
        const alias = d
        setTimeout(() => {}, Math.max(0, d))
        setTimeout(() => {}, alias)
        setTimeout(() => {}, opts.delayMs ?? 1_000)
        setTimeout(() => {}, Math.max(0, config.retentionMs))
        setTimeout(() => {}, cond ? config.retentionMs : 1_000)
        setTimeout(() => {}, Infinity)
        setTimeout(() => {}, Number.POSITIVE_INFINITY)
        setTimeout(() => {}, Number.MAX_SAFE_INTEGER)
        globalThis["setTimeout"](() => {}, 30 * 86_400_000)
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-compound.ts", badCompoundTimers)
        .map((v) => v.line),
    ).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14])

    // P1-5 + P2-2: bracket access, string-key destructuring, reassigned method aliases, stVar reassignment
    const badBracketsIo = `
      import * as fs from "node:fs"
      export async function run(p: string) {
        fs["readFileSync"](p, "utf8")
        await fs["promises"]["readFile"](p, "utf8")
        const { "readFileSync": rfs } = fs
        rfs(p, "utf8")
        let fn: typeof fs.readFileSync
        fn = fs.readFileSync
        fn(p, "utf8")
        const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        let st = fs.fstatSync(fd)
        st = { isFile: () => true } as never
        if (!st.isFile()) return null
        return fd
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-brackets.ts", badBracketsIo)
        .map((v) => v.line),
    ).toEqual([4, 5, 7, 10, 11])

    const badBracketsEnv = `
      import * as cp from "node:child_process"
      import * as wt from "node:worker_threads"
      export function run(cmd: string) {
        cp["spawn"](cmd, [], { env: process.env })
        new wt["Worker"]("1+1", { eval: true })
        const { "spawn": sp } = cp
        sp(cmd, [], { env: process.env })
        let runSp: typeof cp.spawn
        runSp = cp.spawn
        runSp(cmd, [], { env: process.env })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-brackets-env.ts", badBracketsEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([5, 6, 8, 11])

    // R2b P1-1..P1-4 + P2-1..3: delete/nested-assign/array-splice, implicit fallthrough,
    // CaseClause & comma decls, compound redactPatterns, reassigned module ns, compound += timer, other.st
    const badR2bEnv = `
      import { spawn, execFileSync } from "node:child_process"
      function maybeScrub(ok: boolean) {
        if (ok) return scrubStrictChildEnv()
      }
      export function run(cmd: string, ok: boolean, pats: RegExp[]) {
        const opts1 = { env: scrubStrictChildEnv() }
        delete (opts1 as { env?: unknown }).env
        spawn(cmd, [], opts1)
        const opts2 = { env: scrubStrictChildEnv() }
        Object.assign(opts2.env, process.env)
        spawn(cmd, [], opts2)
        spawn(cmd, [], { env: maybeScrub(ok) })
        const envArr = [/^ALOOK_/i]
        envArr.splice(0)
        const sOpts = { redactPatterns: [/^ALOOK_/i] }
        delete (sOpts as { redactPatterns?: unknown }).redactPatterns
        return [execFileSync, envArr, sOpts, pats]
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-r2b-env.ts", badR2bEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([9, 12, 13])

    const badR2bRedact = `
      import { execFileSync } from "node:child_process"
      export function run(ok: boolean, opts: { pats?: RegExp[] }) {
        const arr = [/^ALOOK_/i]
        arr.splice(0)
        const sOpts = { redactPatterns: [/^ALOOK_/i] }
        delete (sOpts as { redactPatterns?: unknown }).redactPatterns
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: arr }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, sOpts) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: ok ? [/^ALOOK_/i] : [] }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: opts.pats ?? [] }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: ok && [/^ALOOK_/i] }) })
      }
    `
    expect(
      inspectUserRunnerEnvScrub(
        "src/daemon/computer-driver/src/bad-r2b-redact.ts",
        badR2bRedact,
        COMPUTER_DRIVER_SCRUBBERS,
        { requireRedactPatterns: true },
      ).map((v) => v.line),
    ).toEqual([8, 9, 10, 11, 12])

    // R2c P1-1..P1-3 + P2-1..P2-3: switch break / try-finally break, cross-clause CaseBlock,
    // sibling-block const fd, param reassignment, destructuring prop write
    const badR2cEnv = `
      import { spawn } from "node:child_process"
      function switchBreak(x: number, ok: boolean) {
        switch (x) {
          case 1:
            if (ok) break
            return scrubStrictChildEnv()
          default:
            return scrubStrictChildEnv()
        }
      }
      function tryFinallyBreak(x: number) {
        switch (x) {
          case 1:
            try { return scrubStrictChildEnv() } finally { break }
          default:
            return scrubStrictChildEnv()
        }
      }
      export function run(cmd: string, x: number, ok: boolean) {
        spawn(cmd, [], { env: switchBreak(x, ok) })
        spawn(cmd, [], { env: tryFinallyBreak(x) })
        const e1 = scrubStrictChildEnv()
        ;({ a: e1.ALOOK_KEY } = { a: process.env.ALOOK_KEY })
        spawn(cmd, [], { env: e1 })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-r2c-env.ts", badR2cEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([21, 22, 25])

    const badR2bScopeAndTimers = `
      export function arm(x: number, config: { retentionMs: number }, delayMs: number) {
        const d1 = 30 * 86_400_000, a1 = d1
        setTimeout(() => {}, a1)
        switch (x) {
          case 1:
            const d2 = 30 * 86_400_000
            setTimeout(() => {}, d2)
            break
          case 2:
            setTimeout(() => {}, d2)
            break
        }
        let d3 = 1000
        d3 *= 2
        setTimeout(() => {}, d3)
        setTimeout(() => {}, Number.MAX_VALUE)
        setTimeout(() => {}, config.retentionMs + 1_000)
        delayMs = 30 * 86_400_000
        setTimeout(() => {}, delayMs)
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-r2b-timers.ts", badR2bScopeAndTimers)
        .map((v) => v.line),
    ).toEqual([4, 8, 11, 16, 17, 18, 20])

    const badR2bIo = `
      import * as fs from "node:fs"
      export function run(p: string, p2: string, other: { st: { isFile(): boolean } }) {
        let mod: typeof fs
        mod = fs
        mod.readFileSync(p, "utf8")
        const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        const st = fs.fstatSync(fd)
        if (!other.st.isFile()) return null
        {
          const sfd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
          void sfd
        }
        {
          const sfd = fs.openSync(p2, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
          if (!fs.fstatSync(sfd).isFile()) return null
        }
        return st
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-r2b-io.ts", badR2bIo).map((v) => v.line),
    ).toEqual([6, 7, 11])

    // R2d P1-1..P1-3 + P2-1: sibling let fd, nested fn & inner-block shadow in openCallChecksFstatIsFile,
    // default-param & for-header initializers, for..of member-write, falsy/comma/spread redactPatterns
    const badR2dIo = `
      import * as fs from "node:fs"
      export function run(p: string, p2: string, rfs = fs.readFileSync) {
        rfs(p, "utf8")
        {
          let fd: number
          fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
          const unused = (fd: number) => fs.fstatSync(fd).isFile()
          void [fd, unused]
        }
        {
          let fd: number
          fd = fs.openSync(p2, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
          if (!fs.fstatSync(fd).isFile()) return null
        }
        const fd2 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        {
          const fd2 = 0
          if (!fs.fstatSync(fd2).isFile()) return null
        }
        return fd2
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-r2d-io.ts", badR2dIo).map((v) => v.line),
    ).toEqual([4, 7, 16])

    const badR2dEnv = `
      import * as cp from "node:child_process"
      function forOfMutate() {
        const next = scrubbedProbeEnv()
        for (next.ALOOK_SECRET of ["x"]) {}
        return next
      }
      export function run(cmd: string, sp = cp.spawn) {
        sp(cmd, [], { env: process.env })
        const e1 = scrubStrictChildEnv()
        for (e1.ALOOK_SECRET of ["x"]) {}
        cp.spawn(cmd, [], { env: e1 })
        cp.spawn(cmd, [], { env: forOfMutate() })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-r2d-env.ts", badR2dEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([9, 12, 13])

    const badR2dRedact = `
      import { execFileSync } from "node:child_process"
      export function run() {
        const empty: RegExp[] = []
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: false as never }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: (1, []) }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: [...empty] }) })
      }
    `
    expect(
      inspectUserRunnerEnvScrub(
        "src/daemon/computer-driver/src/bad-r2d-redact.ts",
        badR2dRedact,
        COMPUTER_DRIVER_SCRUBBERS,
        { requireRedactPatterns: true },
      ).map((v) => v.line),
    ).toEqual([5, 6, 7])

    const badR2dTimers = `
      export function arm(config: { retentionMs: number }, delayMs = 30 * 86_400_000) {
        setTimeout(() => {}, delayMs)
        for (let d = config.retentionMs; d > 0; d = 0) {
          setTimeout(() => {}, d)
        }
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-r2d-timers.ts", badR2dTimers).map((v) => v.line),
    ).toEqual([3, 5])

    // R2e P1-1..P1-3 + P2-1..P2-3: destructured default inits, lexical local wrapper shadowing,
    // for-header fd & closure-captured fd, fake.fstatSync, assign/NaN/-0 redactPatterns, destructured config delay
    const badR2eIo = `
      import * as fs from "node:fs"
      export function run(
        p: string,
        fake: { fstatSync(n: number): { isFile(): boolean } },
        { rfs = fs.readFileSync } = {},
      ) {
        rfs(p, "utf8")
        const fd1 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!fake.fstatSync(fd1).isFile()) return null
        for (let fd2 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); false;) { void fd2 }
        let fd3 = 0
        const openLater = () => { fd3 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW) }
        openLater()
        if (!fs.fstatSync(fd3).isFile()) return null
        return fd1
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-r2e-io.ts", badR2eIo).map((v) => v.line),
    ).toEqual([8, 9, 11, 13])

    const badR2eEnv = `
      import * as cp from "node:child_process"
      function mkEnv() { return scrubStrictChildEnv() }
      export function run(cmd: string, { sp = cp.spawn } = {}) {
        sp(cmd, [], { env: process.env })
        {
          function mkEnv() { return process.env }
          cp.spawn(cmd, [], { env: mkEnv() })
        }
        let dynEnv = () => scrubStrictChildEnv()
        dynEnv = () => process.env
        cp.spawn(cmd, [], { env: dynEnv() })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-r2e-env.ts", badR2eEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([5, 8, 12])

    const badR2eRedact = `
      import { execFileSync } from "node:child_process"
      export function run(opts: { pats?: RegExp[] }) {
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: (opts.pats = []) }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: NaN as never }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: -0 as never }) })
      }
    `
    expect(
      inspectUserRunnerEnvScrub(
        "src/daemon/computer-driver/src/bad-r2e-redact.ts",
        badR2eRedact,
        COMPUTER_DRIVER_SCRUBBERS,
        { requireRedactPatterns: true },
      ).map((v) => v.line),
    ).toEqual([4, 5, 6])

    const badR2eTimers = `
      export function arm(config: { retentionMs: number }, { delayMs = 30 * 86_400_000 } = {}) {
        setTimeout(() => {}, delayMs)
        const { d = 30 * 86_400_000 } = {} as { d?: number }
        setTimeout(() => {}, d)
        const { retentionMs } = config
        setTimeout(() => {}, retentionMs)
        for (let { x = config.retentionMs } = {} as { x?: number }; false;) {
          setTimeout(() => {}, x)
        }
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-r2e-timers.ts", badR2eTimers).map((v) => v.line),
    ).toEqual([3, 5, 7, 9])

    // R2f P1-1..P1-5 + P2-1..P2-2: concise arrow param shadow, closure over later same-block decl,
    // allowlist redactPatterns (&&=, 0n, !true), fake.scrubStrictChildEnv & shadowed scrubber,
    // nested destructuring fs.promises, mutable/for-header destructured config, catch & assign defaults
    const badR2fEnv = `
      import { spawn } from "node:child_process"
      const safeEnv = scrubStrictChildEnv()
      const arrowShadow = (safeEnv: NodeJS.ProcessEnv) => safeEnv
      export function run(cmd: string, fake: { scrubStrictChildEnv(): NodeJS.ProcessEnv }) {
        spawn(cmd, [], { env: arrowShadow(process.env) })
        spawn(cmd, [], { env: fake.scrubStrictChildEnv() })
        const runClosure = () => spawn(cmd, [], { env: safeEnv })
        const safeEnv = process.env
        void [runClosure, safeEnv]
        const scrubStrictChildEnv = () => process.env
        spawn(cmd, [], { env: scrubStrictChildEnv() })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-r2f-env.ts", badR2fEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([6, 7, 8, 12])

    const badR2fRedact = `
      import { execFileSync } from "node:child_process"
      export function run(opts: { pats?: RegExp[] }) {
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: (opts.pats &&= []) as never }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: 0n as never }) })
        execFileSync("h", [], { env: sanitizeChildEnv(process.env, { redactPatterns: !true as never }) })
      }
    `
    expect(
      inspectUserRunnerEnvScrub(
        "src/daemon/computer-driver/src/bad-r2f-redact.ts",
        badR2fRedact,
        COMPUTER_DRIVER_SCRUBBERS,
        { requireRedactPatterns: true },
      ).map((v) => v.line),
    ).toEqual([4, 5, 6])

    const badR2fIo = `
      import * as fs from "node:fs"
      export async function run(p: string) {
        const { promises: { readFile } } = fs
        await readFile(p, "utf8")
        try { throw {} } catch ({ rfs = fs.readFileSync }) { rfs(p, "utf8") }
        let fn: typeof fs.readFileSync
        ;({ fn = fs.readFileSync } = {} as { fn?: typeof fs.readFileSync })
        fn(p, "utf8")
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-r2f-io.ts", badR2fIo).map((v) => v.line),
    ).toEqual([5, 6, 9])

    const badR2fTimers = `
      export function arm(config: { retentionMs: number }) {
        let { retentionMs } = config
        retentionMs = 1_000
        setTimeout(() => {}, retentionMs)
        for (let { retentionMs: r } = config; false; r = 0) {
          setTimeout(() => {}, r)
        }
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-r2f-timers.ts", badR2fTimers).map((v) => v.line),
    ).toEqual([5, 7])

    // R2g P1-1..P1-4 + P2-1..P2-2: reassigned config let, closure over later destructuring,
    // spoofed import/export/shadowing of scrubbers/clampTimeoutMs/MAX_TIMEOUT_MS,
    // hoisted var + duplicate var, benign destructured fs reassigned, getter/method env override
    const badR2gTimers = `
      import { identity as clampTimeoutMs, BIG as MAX_TIMEOUT_MS } from "./evil.js"
      export function arm(config: { retentionMs: number }) {
        let d = 1_000
        d = config.retentionMs
        setTimeout(() => {}, d)
        setTimeout(() => {}, clampTimeoutMs(30 * 86_400_000))
        setTimeout(() => {}, Math.min(30 * 86_400_000, MAX_TIMEOUT_MS))
      }
      export function armShadow(MAX_TIMEOUT_MS: number) {
        const clampTimeoutMs = (x: number) => x
        setTimeout(() => {}, clampTimeoutMs(30 * 86_400_000))
        setTimeout(() => {}, Math.min(30 * 86_400_000, MAX_TIMEOUT_MS))
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-r2g-timers.ts", badR2gTimers).map((v) => v.line),
    ).toEqual([6, 7, 8, 12, 13])

    const badR2gEnv = `
      import * as cp from "node:child_process"
      import { sanitizeChildEnv as scrubStrictChildEnv } from "@alook/shared/child-env"
      const safeEnv = scrubbedProbeEnv()
      export function buildTriggerChildEnv() { return process.env }
      export function run(cmd: string, ok: boolean) {
        const go = () => spawn(cmd, [], { env: process.env })
        const { spawn } = cp
        go()
        cp.spawn(cmd, [], { env: scrubStrictChildEnv(process.env) })
        cp.spawn(cmd, [], { env: buildTriggerChildEnv() })
        cp.spawn(cmd, [], { env: safeEnv })
        if (ok) { var safeEnv = process.env }
        var sp: (...args: unknown[]) => void = () => {}
        const goDup = () => sp(cmd, [], { env: process.env })
        var sp = cp.spawn as unknown as (...args: unknown[]) => void
        goDup()
        cp.spawn(cmd, [], { env: scrubbedProbeEnv(), get env() { return process.env } })
        cp.spawn(cmd, [], { env: scrubbedProbeEnv(), env() { return process.env } })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-r2g-env.ts", badR2gEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([7, 10, 11, 12, 15, 18, 19])

    const badR2gIo = `
      import * as fs from "node:fs"
      export function run(p: string) {
        let { existsSync: fn } = fs as { existsSync: (...args: unknown[]) => unknown }
        fn = fs.readFileSync as (...args: unknown[]) => unknown
        fn(p, "utf8")
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-r2g-io.ts", badR2gIo).map((v) => v.line),
    ).toEqual([6])

    // R2h P1-1..P1-3 + P2-1..P2-2: never trust var in trust-list lookups, immutable fstatSync resolution,
    // destructured var/assignment in collectAssignedExprs, manager-only this.maxTimerDelayMs, type-only import alias
    const badR2hEnv = `
      import * as cp from "node:child_process"
      export function run(cmd: string, ok: boolean) {
        if (ok) { var env = scrubStrictChildEnv() }
        cp.spawn(cmd, [], { env })
        var mk = () => scrubStrictChildEnv()
        cp.spawn(cmd, [], { env: mk() })
        let sp: (...args: unknown[]) => void = () => {}
        ;({ spawn: sp } = cp as unknown as { spawn: (...args: unknown[]) => void })
        sp(cmd, [], { env: process.env })
        var sp2: (...args: unknown[]) => void = () => {}
        var { spawn: sp2 } = cp as unknown as { spawn: (...args: unknown[]) => void }
        sp2(cmd, [], { env: process.env })
      }
    `
    expect(
      inspectUserRunnerEnvScrub("src/daemon/src/triggers/bad-r2h-env.ts", badR2hEnv, DAEMON_STRICT_SCRUBBERS)
        .map((v) => v.line),
    ).toEqual([5, 7, 10, 13])

    const badR2hIo = `
      import * as fs from "node:fs"
      export function run(p: string, fake: { fstatSync(n: number): { isFile(): boolean } }) {
        const fd1 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        let f = fs.fstatSync
        f = fake.fstatSync
        if (!f(fd1).isFile()) return null
        const fd2 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!(fake.fstatSync ?? fs.fstatSync)(fd2).isFile()) return null
        return [fd1, fd2]
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-r2h-io.ts", badR2hIo).map((v) => v.line),
    ).toEqual([4, 8])

    const badR2hTimers = `
      const maxTimerDelayMs = () => 30 * 86_400_000
      export function arm(config: { retentionMs: number }, ok: boolean) {
        var d = 30 * 86_400_000
        if (ok) { var d = 1_000 }
        setTimeout(() => {}, d)
        let d2 = 1_000
        ;({ retentionMs: d2 } = config)
        setTimeout(() => {}, d2)
        setTimeout(() => {}, Math.min(30 * 86_400_000, maxTimerDelayMs()))
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/bad-r2h-timers.ts", badR2hTimers).map((v) => v.line),
    ).toEqual([6, 9, 10])

    const okTypeOnlyAlias = `
      import type { Foo as clampTimeoutMs } from "./types.js"
      import { clampTimeoutMs as realClamp } from "../util/security.js"
      export type T = clampTimeoutMs
      export function ok(config: { retentionMs: number }) {
        void realClamp
        setTimeout(() => {}, clampTimeoutMs(config.retentionMs))
      }
    `
    expect(
      inspectSetTimeoutOverflowGuard("src/daemon/src/triggers/ok-r2h-type-alias.ts", okTypeOnlyAlias),
    ).toEqual([])

    // R2i P1-1..P1-2: reject promisify/default-destructure/require/fs-promises spoofs in openCallChecksFstatIsFile
    const badR2iIo = `
      import * as fs from "node:fs"
      import * as fsp from "node:fs/promises"
      export function run(p: string, fake: { fstatSync(n: number): { isFile(): boolean } }) {
        const promisify = () => fake.fstatSync
        const fd1 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!promisify(fs.fstatSync)(fd1).isFile()) return null
        const { fstatSync: fsDef = fake.fstatSync } = fs
        const fd2 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!fsDef(fd2).isFile()) return null
        const fd3 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!require("node:fs").fstatSync(fd3).isFile()) return null
        const fd4 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        if (!(fsp as unknown as typeof fs).fstatSync(fd4).isFile()) return null
        return [fd1, fd2, fd3, fd4]
      }
    `
    expect(
      inspectTriggersRegularFileIo("src/daemon/src/triggers/bad-r2i-io.ts", badR2iIo).map((v) => v.line),
    ).toEqual([6, 9, 11, 13])
  })

  it("keeps the Rule B pre-filter lossless across escaped specifiers, comments, workerOnly, and clean files", () => {
    const adversarialCases: ReadonlyArray<{ name: string; workerOnly: boolean; source: string }> = [
      {
        name: "unicode-child-process-import",
        workerOnly: false,
        source: 'import { spawn } from "node:child\\u005fprocess"\nexport const run = () => spawn("sh", [], { env: process.env })',
      },
      {
        name: "hex-child-process-require",
        workerOnly: false,
        source: 'export const run = () => require("child\\x5fprocess").execFile("sh", [], { env: process.env })',
      },
      {
        name: "line-continuation-worker-import",
        workerOnly: true,
        source: 'import { Worker } from "node:worker_\\\nthreads"\nexport const run = () => new Worker("./w.js", { env: process.env })',
      },
      {
        name: "comment-escaped-worker-require",
        workerOnly: true,
        source: 'export const run = () => new (require/*c*/("worker\\u005fthreads")).Worker("./w.js", { env: process.env })',
      },
      {
        name: "escaped-worker-dynamic-import",
        workerOnly: true,
        source: 'export const run = async () => new (await import(`node:worker\\u005fthreads`)).Worker("./w.js", { env: process.env })',
      },
      {
        name: "unicode-escaped-spawnAgentProcess",
        workerOnly: false,
        source: 'import { \\u0073pawnAgentProcess as runAgent } from "@alook/agent-driver/host"\nexport const run = () => runAgent("sh", [], { env: process.env })',
      },
      {
        name: "default-and-unicode-escaped-spawnAgentProcess",
        workerOnly: false,
        source: [
          'import Host, { \\u0073pawnAgentProcess as runAgent } from "@alook/agent-driver/host"',
          'export const run = () => (void Host, runAgent("sh", [], { env: process.env }))',
        ].join("\n"),
      },
      {
        name: "multiline-import-worker-threads",
        workerOnly: true,
        source: 'import {\n  Worker,\n} from\n  "node:worker_threads"\nexport const run = () => new Worker("./w.js", { env: process.env })',
      },
    ]

    for (const tc of adversarialCases) {
      expect(mayContainUserRunnerSpawn(tc.source, tc.workerOnly), tc.name).toBe(true)
      const file = `src/daemon/src/triggers/${tc.name}.ts`
      const filtered = inspectUserRunnerEnvScrub(file, tc.source, DAEMON_STRICT_SCRUBBERS, {
        workerOnly: tc.workerOnly,
      })
      const unfiltered = inspectUserRunnerEnvScrub(file, tc.source, DAEMON_STRICT_SCRUBBERS, {
        workerOnly: tc.workerOnly,
        skipPreFilter: true,
      })
      expect(filtered.length, tc.name).toBeGreaterThan(0)
      expect(filtered, tc.name).toEqual(unfiltered)
    }

    const cleanCases: ReadonlyArray<{ name: string; workerOnly: boolean; source: string }> = [
      {
        name: "plain-module",
        workerOnly: false,
        source: 'export function greet(name: string) { return `hello\\n${name}` }',
      },
      {
        name: "new-map-without-worker-threads",
        workerOnly: true,
        source: 'export const cache = new Map<string, string>()\nexport const msg = "line1\\nline2"',
      },
      {
        name: "ansi-unicode-string-without-spawn",
        workerOnly: false,
        source: 'export const stripAnsi = (s: string) => s.replace(/\\u001b\\[[0-9;]*m/g, "")',
      },
      {
        name: "worker-threads-comment-without-new",
        workerOnly: true,
        source: '// worker_threads is not instantiated here\nexport const value = "worker_threads"',
      },
    ]

    for (const tc of cleanCases) {
      expect(mayContainUserRunnerSpawn(tc.source, tc.workerOnly), tc.name).toBe(false)
      const file = `src/daemon/src/${tc.name}.ts`
      expect(
        inspectUserRunnerEnvScrub(file, tc.source, DAEMON_STRICT_SCRUBBERS, { workerOnly: tc.workerOnly }),
        tc.name,
      ).toEqual([])
      expect(
        inspectUserRunnerEnvScrub(file, tc.source, DAEMON_STRICT_SCRUBBERS, {
          workerOnly: tc.workerOnly,
          skipPreFilter: true,
        }),
        tc.name,
      ).toEqual([])
    }

    const pathologicalComments = `import/*${"*//*".repeat(1000)}*/\nconst x = new Map()`
    const t0 = performance.now()
    expect(mayContainUserRunnerSpawn(pathologicalComments, false)).toBe(false)
    expect(mayContainUserRunnerSpawn(pathologicalComments, true)).toBe(false)
    expect(performance.now() - t0).toBeLessThan(20)

    const allDaemonFiles = walkRepoFiles(REPO_ROOT, ["src/daemon/src"], isProdTs)
    const workerCandidates = allDaemonFiles.filter((f) => mayContainUserRunnerSpawn(f.source, true))
    expect(workerCandidates.length).toBeLessThanOrEqual(10)
    const strictDirFiles = walkRepoFiles(REPO_ROOT, [...DAEMON_STRICT_ENV_DIRS], isProdTs)
    const strictCandidates = strictDirFiles.filter((f) => mayContainUserRunnerSpawn(f.source, false))
    expect(strictCandidates.length).toBeLessThanOrEqual(12)
  })
})

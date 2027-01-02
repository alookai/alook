import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNER_REVOCATION_MAX_TTL_MS } from "@alook/shared/owner-auth";
import { computeOwnerKeyIdSync, OwnerTrustStore } from "../auth/owner-trust-store.js";
import {
  generateEd25519KeyPair,
  makeDeviceCert,
  makeRevocationList,
  makeTempDirFactory,
  seedMachineCredentialFile,
} from "../auth/owner-auth.test-helpers.js";
import { registerDaemonCommands } from "./cli-daemon-commands.js";
import { daemonRunFromIpc } from "./daemon-ipc-run.js";
import { daemonDirById, pidfilePathById } from "./daemon-state.js";
import { main as runCliMain } from "./index.js";
import { readDaemonVersion } from "../version.js";

const tmp = makeTempDirFactory("alook-cli-owner-cov-");
const OWNER_ID = "owner_cli_1";
const MACHINE_ID = "cm_cli_1234567890";

afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

describe("cli-daemon-commands owner security subcommands coverage", () => {
  function runCli(argv: string[]): Promise<{ stdout: string; error?: unknown }> {
    const chunks: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as never);
    const program = new Command();
    program.exitOverride();
    registerDaemonCommands(program);
    return program.parseAsync(["node", "alook", ...argv])
      .then(() => ({ stdout: chunks.join("") }))
      .catch((error: unknown) => ({ stdout: chunks.join(""), error }))
      .finally(() => { writeSpy.mockRestore(); });
  }

  it("executes daemon trust-owner, status, revoke-owner-device, and pair-bots error paths cleanly", async () => {
    const baseDir = tmp.mkDir();
    const root = generateEd25519KeyPair();
    seedMachineCredentialFile(baseDir, MACHINE_ID, { ownerUserId: OWNER_ID });

    // 1. daemon trust-owner (initial pin with --seed-bot-id)
    const trustOk = await runCli([
      "daemon", "trust-owner", root.pubKey, "--id", MACHINE_ID, "--seed-bot-id", "bot_1", "--base-dir", baseDir,
    ]);
    expect(trustOk.error).toBeUndefined();
    expect(JSON.parse(trustOk.stdout)).toMatchObject({
      success: { machineId: MACHINE_ID, ownerUserId: OWNER_ID, rootKeyId: root.keyId, seededBotIds: ["bot_1"] },
    });

    // 1b. Install --bot-cert via trust-owner re-run
    const daemonDir = daemonDirById(baseDir, MACHINE_ID);
    const ma = new OwnerTrustStore({ daemonDir, machineId: MACHINE_ID }).ensureMachineAuthKey()!;
    const certNow = Date.now();
    const botCert = makeDeviceCert({
      root, device: ma, ownerUserId: OWNER_ID, allowedScopes: ["bot:message"],
      issuedAt: certNow, expiresAt: certNow + 86_400_000,
    });
    const trustCertOk = await runCli([
      "daemon", "trust-owner", root.pubKey, "--id", MACHINE_ID,
      "--bot-cert", JSON.stringify(botCert), "--base-dir", baseDir,
    ]);
    expect(trustCertOk.error).toBeUndefined();
    expect(JSON.parse(trustCertOk.stdout)).toMatchObject({
      success: { machineBotCertExpiresAt: botCert.expiresAt },
    });

    // 2. daemon trust-owner invalid pubKey -> throws CliError
    expect((await runCli(["daemon", "trust-owner", "bad-key", "--base-dir", baseDir])).error).toBeDefined();

    // 3. daemon status includes ownerSecurity summary when pinned
    const statusOk = await runCli(["daemon", "status", "--base-dir", baseDir]);
    expect(statusOk.error).toBeUndefined();
    expect(JSON.parse(statusOk.stdout)).toMatchObject({
      success: { ownerSecurity: { machineId: MACHINE_ID, pinned: true, rootKeyId: root.keyId } },
    });

    // 4. daemon revoke-owner-device success & invalid JSON error
    const crlNow = Date.now();
    const crl = makeRevocationList({
      root, ownerUserId: OWNER_ID, rev: 2, revokedKeyIds: [],
      issuedAt: crlNow, expiresAt: crlNow + OWNER_REVOCATION_MAX_TTL_MS,
    });
    const revOk = await runCli([
      "daemon", "revoke-owner-device", "--json", JSON.stringify(crl), "--base-dir", baseDir,
    ]);
    expect(revOk.error).toBeUndefined();
    expect(JSON.parse(revOk.stdout)).toMatchObject({ success: { machineId: MACHINE_ID, revocationRev: 2 } });
    expect((await runCli(["daemon", "revoke-owner-device", "--json", "{bad", "--base-dir", baseDir])).error)
      .toBeDefined();

    // 5. daemon pair-bots error paths: neither --code nor --ws-url, --code without running bridge, and --ws-url empty dir
    const missingOpts = await runCli(["daemon", "pair-bots", "--base-dir", baseDir]);
    expect(missingOpts.error).toBeDefined();
    expect(String(missingOpts.error)).toMatch(/either --code <6-digit> or --ws-url <url>/);

    const codeNoBridge = await runCli([
      "daemon", "pair-bots", "--code", "123456", "--id", MACHINE_ID, "--base-dir", baseDir,
    ]);
    expect(codeNoBridge.error).toBeDefined();
    expect(String(codeNoBridge.error)).toMatch(/running daemon bridge not found|failed connecting/i);

    const emptyDir = tmp.mkDir();
    expect((await runCli([
      "daemon", "pair-bots", "--ws-url", "ws://127.0.0.1:0", "--token", "tok_1", "--base-dir", emptyDir,
    ])).error).toBeDefined();
  });

  it("accepts leading-hyphen 43-char base64url Ed25519 pubKeys in trust-owner while rejecting unknown flags strictly", async () => {
    let hyphenRoot = generateEd25519KeyPair();
    while (!hyphenRoot.pubKey.startsWith("-")) hyphenRoot = generateEd25519KeyPair();

    const baseDir1 = tmp.mkDir();
    seedMachineCredentialFile(baseDir1, MACHINE_ID, { ownerUserId: OWNER_ID });
    const beforeFlags = await runCli([
      "daemon", "trust-owner", hyphenRoot.pubKey, "--id", MACHINE_ID, "--base-dir", baseDir1,
    ]);
    expect(beforeFlags.error).toBeUndefined();
    expect(JSON.parse(beforeFlags.stdout)).toMatchObject({
      success: { machineId: MACHINE_ID, ownerUserId: OWNER_ID, rootKeyId: hyphenRoot.keyId },
    });

    const baseDir2 = tmp.mkDir();
    seedMachineCredentialFile(baseDir2, MACHINE_ID, { ownerUserId: OWNER_ID });
    const afterFlags = await runCli([
      "daemon", "trust-owner", "--id", MACHINE_ID, "--base-dir", baseDir2, hyphenRoot.pubKey,
    ]);
    expect(afterFlags.error).toBeUndefined();
    expect(JSON.parse(afterFlags.stdout)).toMatchObject({
      success: { machineId: MACHINE_ID, ownerUserId: OWNER_ID, rootKeyId: hyphenRoot.keyId },
    });

    const baseDir3 = tmp.mkDir();
    seedMachineCredentialFile(baseDir3, MACHINE_ID, { ownerUserId: OWNER_ID });
    const withDoubleDash = await runCli([
      "daemon", "trust-owner", "--id", MACHINE_ID, "--base-dir", baseDir3, "--", hyphenRoot.pubKey,
    ]);
    expect(withDoubleDash.error).toBeUndefined();
    expect(JSON.parse(withDoubleDash.stdout)).toMatchObject({
      success: { machineId: MACHINE_ID, ownerUserId: OWNER_ID, rootKeyId: hyphenRoot.keyId },
    });

    const unknownLong = await runCli([
      "daemon", "trust-owner", hyphenRoot.pubKey, "--bogus", "--base-dir", baseDir1,
    ]);
    expect(unknownLong.error).toMatchObject({ code: "commander.unknownOption" });

    const unknownShort = await runCli([
      "daemon", "trust-owner", "-z", "--base-dir", baseDir1,
    ]);
    expect(unknownShort.error).toMatchObject({ code: "commander.unknownOption" });
  });

  it("parses -V-prefixed Ed25519 pubkeys through root main() without breaking -V or unknown flags", async () => {
    const vPrefixedPubKey = "-VqJT2uZZnetaXhZoJkQdG-vL5GBOWOPnI31QxvR8Zo";
    const vPrefixedKeyId = computeOwnerKeyIdSync(Buffer.from(vPrefixedPubKey, "base64url"));
    const runMain = async (argv: string[]): Promise<string> => {
      const chunks: string[] = [];
      const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
        chunks.push(String(chunk));
        return true;
      }) as never);
      try {
        await runCliMain(argv);
        return chunks.join("");
      } finally {
        writeSpy.mockRestore();
      }
    };

    expect((await runMain(["-V"])).trim()).toBe(readDaemonVersion());
    expect(JSON.parse(await runMain(["-Vx"]))).toMatchObject({ error: expect.stringContaining("unknown option") });

    const baseDir1 = tmp.mkDir();
    seedMachineCredentialFile(baseDir1, MACHINE_ID, { ownerUserId: OWNER_ID });
    expect(JSON.parse(await runMain([
      "daemon", "trust-owner", vPrefixedPubKey, `--id=${MACHINE_ID}`, "--base-dir", baseDir1,
    ]))).toMatchObject({ success: { machineId: MACHINE_ID, rootKeyId: vPrefixedKeyId } });
    expect(JSON.parse(await runMain([
      "--agent", "-Vfoo", "daemon", "trust-owner", vPrefixedPubKey, "--id", MACHINE_ID, "--base-dir", baseDir1,
    ]))).toMatchObject({ success: { machineId: MACHINE_ID, rootKeyId: vPrefixedKeyId } });

    const baseDir2 = tmp.mkDir();
    seedMachineCredentialFile(baseDir2, MACHINE_ID, { ownerUserId: OWNER_ID });
    expect(JSON.parse(await runMain([
      "daemon", "trust-owner", "--id", MACHINE_ID, "--base-dir", baseDir2, vPrefixedPubKey,
    ]))).toMatchObject({ success: { machineId: MACHINE_ID, rootKeyId: vPrefixedKeyId } });
    expect(JSON.parse(await runMain([
      "daemon", "trust-owner", "--id", MACHINE_ID, "--base-dir", baseDir2, "--", vPrefixedPubKey,
    ]))).toMatchObject({ success: { machineId: MACHINE_ID, rootKeyId: vPrefixedKeyId } });
  });
});

describe("daemon-ipc-run coverage", () => {
  it("rejects on premature disconnect, invalid prepared payload, and pidfile ownership mismatch", async () => {
    const makeFakeIpc = () => {
      const ee = new EventEmitter();
      return Object.assign(ee, {
        connected: true,
        pid: process.pid,
        send: vi.fn(),
        disconnect: vi.fn(),
      });
    };

    // 1. Disconnect before prepared payload
    const ipc1 = makeFakeIpc();
    const p1 = daemonRunFromIpc(ipc1 as unknown as typeof process);
    ipc1.emit("disconnect");
    await expect(p1).rejects.toThrow(/disconnected before prepared payload/);

    // 2. Invalid prepared payload
    const ipc2 = makeFakeIpc();
    const p2 = daemonRunFromIpc(ipc2 as unknown as typeof process);
    ipc2.emit("message", { type: "wrong" });
    await expect(p2).rejects.toThrow(/invalid daemon prepared payload/);

    // 3. Ownership validation mismatch
    const baseDir = tmp.mkDir();
    const pidPath = pidfilePathById(baseDir, MACHINE_ID);
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, JSON.stringify({
      pid: process.pid,
      machineId: MACHINE_ID,
      ownerToken: "different_token",
    }));
    const ipc3 = makeFakeIpc();
    const p3 = daemonRunFromIpc(ipc3 as unknown as typeof process);
    ipc3.emit("message", {
      type: "daemon:prepared",
      prepared: { baseDir, machineId: MACHINE_ID, ownerToken: "expected_token" },
    });
    await expect(p3).rejects.toThrow(/ownership validation failed/);
  });
});

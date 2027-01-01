import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as http from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadOrCreateMachineE2eeKey, openAndSealTunnel, openTunnelRes } from "../clones/e2ee.js";
import { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import { inlineRemoteScreenshots } from "./computer-host-ops.js";
import { CredentialBroker, startCredentialProxy } from "./credential-proxy.js";
import {
  createLazyComputerDriverController,
  handleLocalComputerRoute,
  handleRemoteComputerTunnelReq,
} from "./proxy-local-computer.js";
import { createRemoteTunnelClient, type RemoteTunnelClient } from "./proxy-remote-tunnel.js";
import { sealAndUploadBlob, sha256Hex } from "./remote-transfer.js";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { E2eeEnvelope } from "@alook/shared";
import {
  createTestHelpers,
  makeBlockingPiiProxy,
  makeMacDriver,
  makePostComputer,
  readRequestBody,
  sendJson,
  sendSealedTunnelReq,
} from "../test-utils/remote-computer-helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];
const { mkTmp, listenLocalServer } = createTestHelpers(cleanups);

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function createRemoteTransferFixture() {
  const dirA = mkTmp("alook-bin-a-");
  const dirB = mkTmp("alook-bin-b-");
  const keyA = loadOrCreateMachineE2eeKey(path.join(dirA, "e2ee.json"));
  const keyB = loadOrCreateMachineE2eeKey(path.join(dirB, "e2ee.json"));
  const pinStoreA = new PeerKeyPinStore(path.join(dirA, "pins.json"));
  const pinStoreB = new PeerKeyPinStore(path.join(dirB, "pins.json"));
  const replayGuardB = new TunnelReplayGuard();

  const bigShotBytes = Buffer.alloc(500 * 1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigShotBytes, 0);
  for (let i = 8; i < bigShotBytes.length; i += 1) bigShotBytes[i] = (i * 31) & 0xff;
  const bigShotPathB = path.join(dirB, "retina-500k.png");
  fs.writeFileSync(bigShotPathB, bigShotBytes);

  const makeRetinaShotResult = (shotPath: string) => ({
    ok: true,
    displays: [{ index: 0, id: "d0", width: 2560, height: 1600, scale: 2, isPrimary: true }],
    displayIndex: 0,
    screenshot: { path: shotPath, format: "png", width: 2560, height: 1600 },
  });
  const controllerB = createLazyComputerDriverController(() =>
    makeMacDriver(() => makeRetinaShotResult(bigShotPathB)),
  );
  cleanups.push(() => controllerB.dispose());

  const blobStore = new Map<string, Buffer>();
  const observedBlobs: Buffer[] = [];
  const state = { tamperNextDownload: false, ticketCounter: 0, piiB: undefined as PiiProxy | undefined };
  let serverBaseUrl = "";

  serverBaseUrl = await listenLocalServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/community/machines/cm_B") {
        return sendJson(res, 200, { e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) });
      }
      if (
        req.method === "POST"
        && (url.pathname === "/api/community/machines/cm_B/transfer-ticket"
          || url.pathname === "/api/community/machines/cm_B/work-transfer-ticket")
      ) {
        state.ticketCounter += 1;
        const transferId = `tr_${state.ticketCounter.toString(16).padStart(32, "0")}`;
        return sendJson(res, 200, {
          transferId,
          uploadToken: `put_${transferId}`,
          downloadToken: `get_${transferId}`,
          maxBytes: 25 * 1024 * 1024,
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
        });
      }
      const blobMatch = /^\/api\/community\/machines\/transfer-blobs\/(tr_[a-f0-9]{32})$/.exec(url.pathname);
      if (blobMatch) {
        const transferId = blobMatch[1]!;
        if (req.method === "PUT") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const buf = Buffer.concat(chunks);
          blobStore.set(transferId, buf);
          observedBlobs.push(buf);
          return sendJson(res, 200, { ok: true, transferId, bytes: buf.byteLength });
        }
        if (req.method === "GET") {
          const stored = blobStore.get(transferId);
          if (!stored) return sendJson(res, 404, { error: "not found" });
          blobStore.delete(transferId);
          const out = state.tamperNextDownload
            ? Buffer.concat([Buffer.from([stored[0]! ^ 0xff]), stored.subarray(1)])
            : stored;
          state.tamperNextDownload = false;
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(out.byteLength),
          });
          res.end(out);
          return;
        }
        if (req.method === "DELETE") {
          blobStore.delete(transferId);
          return sendJson(res, 200, { ok: true });
        }
      }
      if (
        req.method === "POST"
        && (url.pathname === "/api/community/machines/cm_B/local-clones/tunnel"
          || url.pathname === "/api/community/machines/cm_B/work-tunnel")
      ) {
        const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; envelope: E2eeEnvelope };
        const isWork = url.pathname.endsWith("/work-tunnel");
        const wtId = String(req.headers["x-work-thread-id"] ?? "");
        const agentId = isWork ? `work:${wtId}` : String(req.headers["x-agent-id"] ?? "bot_1");
        const frameRes = await handleRemoteComputerTunnelReq(
          {
            type: "machine:tunnel_req",
            requestId: parsed.requestId,
            kind: "rpc",
            agentId,
            sourceMachineId: "cm_A",
            sourcePubKey: keyA.pubKeyB64Url,
            envelope: parsed.envelope,
          },
          {
            selfMachineId: "cm_B",
            e2eeKey: keyB,
            peerKeyPinStore: pinStoreB,
            replayGuard: replayGuardB,
            computerController: controllerB,
            piiProxy: state.piiB,
            serverBaseUrl,
            hasLocalBot: () => false,
            isAllowedRemoteBot: (id) => id === "bot_1" || id === "bot_ro",
          },
        );
        return sendJson(res, frameRes.status, frameRes);
      }
      sendJson(res, 404, {});
    })();
  });

  const broker = new CredentialBroker({ upstreamBaseUrl: serverBaseUrl, voucherDir: path.join(dirA, "vouchers") });
  const mainBot = broker.mint("bot_1", "l1", ["read", "send"], "crk_bot1");
  const roBot = broker.mint("bot_ro", "l2", ["read"], "crk_botro");

  const localShotPathA = path.join(dirA, "local-screen.png");
  fs.writeFileSync(localShotPathA, bigShotBytes);
  const proxy = await startCredentialProxy(broker, {
    localServices: {
      machineId: "cm_A",
      hostFingerprint: "a".repeat(64),
      e2eeKey: keyA,
      peerKeyPinStore: pinStoreA,
      pii: makeBlockingPiiProxy("SUPER_SECRET_A"),
    },
    computerDriverFactory: () => makeMacDriver(() => makeRetinaShotResult(localShotPathA)),
  });
  cleanups.push(() => proxy.close());

  return {
    dirA,
    dirB,
    bigShotBytes,
    bigShotPathB,
    blobStore,
    observedBlobs,
    state,
    mainBot,
    roBot,
    post: makePostComputer(proxy.url),
  };
}

describe("remote computer E2EE binary transfer, overflow screenshots & PII hardening", () => {
  it("transfers binary files (pull/push/0-byte/dir-join/local) and >320 KiB screenshots over E2EE blobs", async () => {
    const f = await createRemoteTransferFixture();

    // 1. Remote binary pull (400 KiB with NUL bytes & distinctive marker — verifies E2EE + delete-on-read)
    const pullSourceB = path.join(f.dirB, "artifact.bin");
    const pullBytes = Buffer.alloc(400 * 1024);
    Buffer.from("UNIQUE_BINARY_PULL_MARKER_9981\0\xff\xfe", "latin1").copy(pullBytes, 0);
    for (let i = 64; i < pullBytes.length; i += 1) pullBytes[i] = (i * 17 + 3) & 0xff;
    fs.writeFileSync(pullSourceB, pullBytes);

    const pullDestA = path.join(f.dirA, "pulled", "artifact.bin");
    const pullRes = await f.post(
      f.mainBot.voucher,
      { op: "pull", params: { path: pullSourceB, saveTo: pullDestA, mkdirp: true } },
      "cm_B",
    );
    expect(pullRes.status).toBe(200);
    const pullJson = (await pullRes.json()) as { success: { savedTo: string; bytes: number; sha256: string } };
    expect(pullJson.success.savedTo).toBe(pullDestA);
    expect(pullJson.success.bytes).toBe(pullBytes.byteLength);
    expect(fs.readFileSync(pullDestA)).toEqual(pullBytes);
    expect(f.blobStore.size).toBe(0);
    expect(f.observedBlobs.at(-1)!.toString("latin1")).not.toContain("UNIQUE_BINARY_PULL_MARKER_9981");

    // 2. Remote binary push (380 KiB into existing directory on B -> auto-joins basename)
    const pushSourceA = path.join(f.dirA, "bundle.bin");
    const pushBytes = Buffer.alloc(380 * 1024);
    Buffer.from("UNIQUE_BINARY_PUSH_MARKER_7742\0\x00\xab", "latin1").copy(pushBytes, 0);
    for (let i = 64; i < pushBytes.length; i += 1) pushBytes[i] = (i * 13 + 7) & 0xff;
    fs.writeFileSync(pushSourceA, pushBytes);

    const pushDirB = path.join(f.dirB, "uploads");
    fs.mkdirSync(pushDirB);
    const pushRes = await f.post(
      f.mainBot.voucher,
      { op: "push", params: { path: pushDirB, fromPath: pushSourceA } },
      "cm_B",
    );
    expect(pushRes.status).toBe(200);
    const pushJson = (await pushRes.json()) as { success: { path: string; bytesWritten: number } };
    expect(pushJson.success.path).toBe(path.join(pushDirB, "bundle.bin"));
    expect(pushJson.success.bytesWritten).toBe(pushBytes.byteLength);
    expect(fs.readFileSync(path.join(pushDirB, "bundle.bin"))).toEqual(pushBytes);
    expect(f.blobStore.size).toBe(0);
    expect(f.observedBlobs.at(-1)!.toString("latin1")).not.toContain("UNIQUE_BINARY_PUSH_MARKER_7742");

    // 3. 0-byte empty file pull & push (zero R2 blob uploads)
    const blobsBeforeEmpty = f.observedBlobs.length;
    const emptyB = path.join(f.dirB, "empty.bin");
    fs.writeFileSync(emptyB, Buffer.alloc(0));
    const emptyPullA = path.join(f.dirA, "empty-pulled.bin");
    expect(
      (await f.post(f.mainBot.voucher, { op: "pull", params: { path: emptyB, saveTo: emptyPullA } }, "cm_B")).status,
    ).toBe(200);
    expect(fs.readFileSync(emptyPullA).byteLength).toBe(0);
    const emptyPushB = path.join(f.dirB, "empty-pushed.bin");
    expect(
      (await f.post(f.mainBot.voucher, { op: "push", params: { path: emptyPushB, fromPath: emptyPullA } }, "cm_B")).status,
    ).toBe(200);
    expect(fs.readFileSync(emptyPushB).byteLength).toBe(0);
    expect(f.observedBlobs.length).toBe(blobsBeforeEmpty);

    // 4. Oversized >320 KiB remote screenshot transfers transparently through E2EE blob with bytes + sha256
    const bigShotRes = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: "return await c.captureDisplay();" } },
      "cm_B",
    );
    expect(bigShotRes.status).toBe(200);
    const bigShotJson = (await bigShotRes.json()) as {
      success: {
        result: {
          screenshot: { path?: string; bytes?: number; sha256?: string; hint?: string; transferBlob?: unknown };
        };
      };
    };
    const shot = bigShotJson.success.result.screenshot;
    expect(shot.hint).toBeUndefined();
    expect(shot.transferBlob).toBeUndefined();
    expect(shot.path).toBeTruthy();
    expect(shot.bytes).toBe(f.bigShotBytes.byteLength);
    expect(shot.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(shot.path!)).toEqual(f.bigShotBytes);
    cleanups.push(() => fs.rmSync(shot.path!, { force: true }));
    expect(f.blobStore.size).toBe(0);

    // 5. Local pull and push share the exact same unified contract
    const localCopyA = path.join(f.dirA, "local-copied.bin");
    expect(
      (await f.post(f.mainBot.voucher, { op: "pull", params: { path: pushSourceA, saveTo: localCopyA } })).status,
    ).toBe(200);
    expect(fs.readFileSync(localCopyA)).toEqual(pushBytes);
    const localWriteA = path.join(f.dirA, "local-written.bin");
    expect(
      (await f.post(f.mainBot.voucher, { op: "push", params: { path: localWriteA, fromPath: localCopyA } })).status,
    ).toBe(200);
    expect(fs.readFileSync(localWriteA)).toEqual(pushBytes);
  });

  it("enforces dual-side PII on binary transfers, PNG screenshot bytes, and adversarial return shapes", async () => {
    const f = await createRemoteTransferFixture();
    const blobsBeforePii = f.observedBlobs.length;
    const secretPushA = path.join(f.dirA, "leak.env");
    fs.writeFileSync(secretPushA, "API_KEY=SUPER_SECRET_A\n");
    const blockedPush = await f.post(
      f.mainBot.voucher,
      { op: "push", params: { path: path.join(f.dirB, "leak.env"), fromPath: secretPushA } },
      "cm_B",
    );
    expect(blockedPush.status).toBe(422);
    expect(await blockedPush.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Machine A PII blocks sensitive remote path BEFORE calling Machine B
    const blockedPullPathA = await f.post(
      f.mainBot.voucher,
      { op: "pull", params: { path: path.join(f.dirB, "SUPER_SECRET_A.bin"), saveTo: path.join(f.dirA, "out.bin") } },
      "cm_B",
    );
    expect(blockedPullPathA.status).toBe(422);
    expect(await blockedPullPathA.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Target Machine B blocks secret body and secret filename before upload
    f.state.piiB = makeBlockingPiiProxy("TARGET_SECRET_B");
    const secretPullB = path.join(f.dirB, "secret-b.env");
    fs.writeFileSync(secretPullB, "TOKEN=TARGET_SECRET_B\n");
    const blockedPull = await f.post(
      f.mainBot.voucher,
      { op: "pull", params: { path: secretPullB, saveTo: path.join(f.dirA, "nope.env") } },
      "cm_B",
    );
    expect(blockedPull.status).toBe(422);
    expect(await blockedPull.json()).toMatchObject({ code: "PII_BLOCKED" });

    const secretNameB = path.join(f.dirB, "TARGET_SECRET_B.bin");
    fs.writeFileSync(secretNameB, Buffer.from([1, 2, 3, 4]));
    const blockedNamePull = await f.post(
      f.mainBot.voucher,
      { op: "pull", params: { path: secretNameB, saveTo: path.join(f.dirA, "nope2.bin") } },
      "cm_B",
    );
    expect(blockedNamePull.status).toBe(422);
    expect(await blockedNamePull.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(f.observedBlobs.length).toBe(blobsBeforePii);
    f.state.piiB = undefined;

    // Source Machine A scans pulled remote bytes and cleans up blob on block
    const secretAFileOnB = path.join(f.dirB, "from-b.env");
    fs.writeFileSync(secretAFileOnB, "TOKEN=SUPER_SECRET_A\n");
    const blockedPullDestA = path.join(f.dirA, "must-not-exist.env");
    const blockedPullOnA = await f.post(
      f.mainBot.voucher,
      { op: "pull", params: { path: secretAFileOnB, saveTo: blockedPullDestA } },
      "cm_B",
    );
    expect(blockedPullOnA.status).toBe(422);
    expect(await blockedPullOnA.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(fs.existsSync(blockedPullDestA)).toBe(false);
    expect(f.blobStore.size).toBe(0);

    // Remote captureDisplay+readFile PII block cleans up screenshot blob too
    const blockedShotScript = await f.post(
      f.mainBot.voucher,
      {
        op: "run",
        params: {
          code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); const s = await c.captureDisplay(); return { f, s };`,
        },
      },
      "cm_B",
    );
    expect(blockedShotScript.status).toBe(422);
    expect(await blockedShotScript.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(f.blobStore.size).toBe(0);

    // Adversarial return shapes (top-level dataBase64, object keys, nesting > 20, nested screenshot, thrown details)
    const readCode = `const f = await c.readFile(${JSON.stringify(secretAFileOnB)});`;
    const piiDataB64 = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: `${readCode} return { dataBase64: f.content };` } },
      "cm_B",
    );
    expect(piiDataB64.status).toBe(422);
    expect(await piiDataB64.json()).toMatchObject({ code: "PII_BLOCKED" });

    const piiObjKey = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: `${readCode} return { [f.content.trim()]: 1 };` } },
      "cm_B",
    );
    expect(piiObjKey.status).toBe(422);
    expect(await piiObjKey.json()).toMatchObject({ code: "PII_BLOCKED" });

    const deepNested = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: `let x = "v"; for (let i = 0; i < 25; i++) x = [x]; return x;` } },
      "cm_B",
    );
    expect(deepNested.status).toBe(400);
    expect(await deepNested.json()).toMatchObject({ code: "invalid_argument" });

    const piiNestedShot = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: `${readCode} return { screenshot: [{ screenshot: { dataBase64: f.content } }] };` } },
      "cm_B",
    );
    expect(piiNestedShot.status).toBe(200);
    const nestedJson = (await piiNestedShot.json()) as {
      success: { result: { screenshot: Array<{ screenshot: Record<string, unknown> }> } };
    };
    expect(nestedJson.success.result.screenshot[0]?.screenshot.dataBase64).toBeUndefined();

    const piiThrownShot = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: `${readCode} throw { code: "invalid_argument", message: "boom", details: { leaked: f.content } };` } },
      "cm_B",
    );
    expect(piiThrownShot.status).toBe(422);
    expect(await piiThrownShot.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Tampered driver screenshot path is stripped; dual-side PNG byte PII blocks 422 on target AND source
    const tamperedRemoteShot = await f.post(
      f.mainBot.voucher,
      {
        op: "run",
        params: {
          code: [
            "const s = await c.captureDisplay();",
            readCode,
            "await c.writeFile({ path: s.screenshot.path, content: f.content });",
            "return s;",
          ].join(" "),
        },
      },
      "cm_B",
    );
    expect(tamperedRemoteShot.status).toBe(200);
    const tamperedJson = (await tamperedRemoteShot.json()) as {
      success: { result: { screenshot?: { path?: string; dataBase64?: string; transferBlob?: unknown } } };
    };
    expect(tamperedJson.success.result.screenshot?.path).toBeUndefined();
    expect(tamperedJson.success.result.screenshot?.dataBase64).toBeUndefined();
    expect(tamperedJson.success.result.screenshot?.transferBlob).toBeUndefined();

    f.state.piiB = makeBlockingPiiProxy("SECRET_B_ONLY");
    const piiPngB = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("tEXtComment\0SECRET_B_ONLY_METADATA", "utf8"),
    ]);
    fs.writeFileSync(f.bigShotPathB, piiPngB);
    const targetBlockedShot = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: "return await c.captureDisplay();" } },
      "cm_B",
    );
    expect(targetBlockedShot.status).toBe(422);
    expect(await targetBlockedShot.json()).toMatchObject({ code: "PII_BLOCKED" });
    f.state.piiB = undefined;

    const piiPngA = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("tEXtComment\0SUPER_SECRET_A_METADATA", "utf8"),
    ]);
    fs.writeFileSync(f.bigShotPathB, piiPngA);
    const sourceBlockedShot = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: "return await c.captureDisplay();" } },
      "cm_B",
    );
    expect(sourceBlockedShot.status).toBe(422);
    expect(await sourceBlockedShot.json()).toMatchObject({ code: "PII_BLOCKED" });
  });

  it("enforces GCM tamper rejection, read-only 403, symlink O_NOFOLLOW, and skips tickets for no-screenshot scripts", async () => {
    const f = await createRemoteTransferFixture();
    const pullSourceB = path.join(f.dirB, "artifact.bin");
    fs.writeFileSync(pullSourceB, Buffer.alloc(128, 0x5a));
    const pushSourceA = path.join(f.dirA, "bundle.bin");
    fs.writeFileSync(pushSourceA, Buffer.alloc(128, 0x3c));
    const pullDestA = path.join(f.dirA, "pulled.bin");
    fs.writeFileSync(pullDestA, Buffer.alloc(4, 1));

    // Remote file_push error response cleans up uploaded blob
    const pushErrRes = await f.post(
      f.mainBot.voucher,
      { op: "push", params: { path: path.join(f.dirB, "no-such-dir", "out.bin"), fromPath: pushSourceA } },
      "cm_B",
    );
    expect(pushErrRes.status).toBe(400);
    expect(f.blobStore.size).toBe(0);

    // Tampered ciphertext rejected fail-closed by GCM tag (destination not written)
    f.state.tamperNextDownload = true;
    const tamperedDest = path.join(f.dirA, "tampered.bin");
    const tamperedRes = await f.post(
      f.mainBot.voucher,
      { op: "pull", params: { path: pullSourceB, saveTo: tamperedDest } },
      "cm_B",
    );
    expect(tamperedRes.status).toBe(500);
    expect(await tamperedRes.json()).toMatchObject({ code: "verification_failed" });
    expect(fs.existsSync(tamperedDest)).toBe(false);

    // Read-only voucher 403 across run mutations, pull, and push (local & remote)
    expect(
      (await f.post(f.roBot.voucher, { op: "run", params: { code: "return await c.hostInfo();" } }, "cm_B")).status,
    ).toBe(200);
    const roRemoteMut = await f.post(
      f.roBot.voucher,
      { op: "run", params: { code: 'return await c.shell("echo nope");' } },
      "cm_B",
    );
    expect(roRemoteMut.status).toBe(403);
    expect(await roRemoteMut.json()).toMatchObject({ code: "permission_denied" });
    expect(
      (await f.post(f.roBot.voucher, { op: "push", params: { path: path.join(f.dirB, "x.bin"), fromPath: pushSourceA } }, "cm_B")).status,
    ).toBe(403);
    expect(
      (await f.post(f.roBot.voucher, { op: "pull", params: { path: pullSourceB, saveTo: path.join(f.dirA, "ro.bin") } }, "cm_B")).status,
    ).toBe(403);
    expect(
      (await f.post(f.roBot.voucher, { op: "pull", params: { path: pushSourceA, saveTo: path.join(f.dirA, "ro-l.bin") } })).status,
    ).toBe(403);
    expect((await f.post(f.mainBot.voucher, { op: "pull", params: { path: pullSourceB } }, "cm_B")).status).toBe(400);
    expect(
      (await f.post(f.mainBot.voucher, { op: "push", params: { path: path.join(f.dirB, "x.bin") } }, "cm_B")).status,
    ).toBe(400);

    // Symlink refusal 403 (O_NOFOLLOW) and conflicting flags 400
    const symA = path.join(f.dirA, "sym-dest");
    fs.symlinkSync(pullDestA, symA);
    expect(
      (await f.post(f.mainBot.voucher, { op: "pull", params: { path: pullSourceB, saveTo: symA } }, "cm_B")).status,
    ).toBe(403);
    expect(
      (await f.post(f.mainBot.voucher, { op: "push", params: { path: path.join(f.dirB, "sym.bin"), fromPath: symA } }, "cm_B")).status,
    ).toBe(403);
    const symB = path.join(f.dirB, "sym-src");
    fs.symlinkSync(pullSourceB, symB);
    expect(
      (await f.post(f.mainBot.voucher, { op: "pull", params: { path: symB, saveTo: path.join(f.dirA, "sym.bin") } }, "cm_B")).status,
    ).toBe(403);
    expect(
      (await f.post(
        f.mainBot.voucher,
        { op: "pull", params: { path: pullSourceB, saveTo: path.join(f.dirA, "c.bin"), maxBytes: 10 } },
        "cm_B",
      )).status,
    ).toBe(400);
    expect(
      (await f.post(
        f.mainBot.voucher,
        { op: "push", params: { path: path.join(f.dirB, "d.bin"), content: "x", fromPath: pushSourceA } },
        "cm_B",
      )).status,
    ).toBe(400);

    // Script-internal unsupported_operation (carries details.trace) is NOT mislabeled as an old-daemon upgrade hint
    const scriptUnsupported = await f.post(
      f.mainBot.voucher,
      { op: "run", params: { code: `const err = new Error("inner"); err.code = "unsupported_operation"; throw err;` } },
      "cm_B",
    );
    expect(scriptUnsupported.status).toBe(400);
    const unsupportedJson = (await scriptUnsupported.json()) as {
      code: string;
      hint?: string;
      details?: { trace?: unknown[] };
    };
    expect(unsupportedJson.code).toBe("unsupported_operation");
    expect(Array.isArray(unsupportedJson.details?.trace)).toBe(true);
    expect(unsupportedJson.hint ?? "").not.toContain("update daemon");

    // Non-screenshot scripts AND default no-screenshot action scripts skip transfer-ticket pre-mint (0 wasted RTTs)
    const ticketsBefore = f.state.ticketCounter;
    expect(
      (await f.post(f.mainBot.voucher, { op: "run", params: { code: "return await c.status();" } }, "cm_B")).status,
    ).toBe(200);
    expect(
      (await f.post(
        f.mainBot.voucher,
        { op: "run", params: { code: 'return await c.click({ app: "Notes", elementIndex: 1 });' } },
        "cm_B",
      )).status,
    ).toBe(200);
    expect(f.state.ticketCounter).toBe(ticketsBefore);
  });

  it("covers remote-transfer crypto/HTTP/fs edge cases, ticket errors, and N-1 daemon hints", async () => {
    const {
      decryptTransferBlob,
      deleteTransferBlobBestEffort,
      downloadTransferBlob,
      encryptTransferBlob,
      expandTransferPath,
      generateTransferKey,
      sanitizeTransferFilename,
      uploadTransferBlob,
    } = await import("./remote-transfer.js");

    const tid = `tr_${"a".repeat(32)}`;
    const k = generateTransferKey();
    const { ciphertextWithTag, sha256 } = encryptTransferBlob(Buffer.from("hello"), k.keyBase64, k.ivBase64, tid);
    expect(decryptTransferBlob(ciphertextWithTag, k.keyBase64, k.ivBase64, tid, sha256).toString("utf8")).toBe("hello");

    expect(() => encryptTransferBlob(Buffer.from("x"), k.keyBase64, k.ivBase64, "bad_id")).toThrow(/Invalid transfer ID/);
    expect(() => encryptTransferBlob(Buffer.from("x"), "c2hvcnQ=", k.ivBase64, tid)).toThrow(/Invalid E2EE transfer key/);
    expect(() => decryptTransferBlob(Buffer.alloc(4), k.keyBase64, k.ivBase64, tid)).toThrow(/truncated/);
    expect(() => decryptTransferBlob(ciphertextWithTag, k.keyBase64, k.ivBase64, tid, "0".repeat(64))).toThrow(/SHA-256/);
    expect(() =>
      decryptTransferBlob(ciphertextWithTag, k.keyBase64, k.ivBase64, `tr_${"b".repeat(32)}`, sha256),
    ).toThrow(/decrypt/);

    // Overflow screenshot upload failure and driver-hash verification guards
    const bigTmp = path.join(mkTmp("alook-overflow-fail-"), "big.png");
    fs.writeFileSync(bigTmp, Buffer.alloc(350 * 1024, 1));
    const failShotPayload = { screenshot: { path: bigTmp, format: "png" } };
    await inlineRemoteScreenshots(failShotPayload, true, {
      maxBytes: 1024 * 1024,
      upload: async () => { throw new Error("r2 unavailable"); },
    });
    expect((failShotPayload.screenshot as { hint?: string }).hint).toContain("ephemeral upload failed");

    const unverifiedShot = { screenshot: { path: bigTmp, format: "png" } };
    await inlineRemoteScreenshots(unverifiedShot, true, undefined, new Map());
    expect((unverifiedShot.screenshot as { hint?: string }).hint).toContain("not produced by the computer driver");

    const smallTmp = path.join(mkTmp("alook-hash-mismatch-"), "small.png");
    fs.writeFileSync(smallTmp, Buffer.from("tampered-bytes"));
    for (const expectedSize of [14, 999]) {
      const mismatchedShot = { screenshot: { path: smallTmp, format: "png" } };
      await inlineRemoteScreenshots(
        mismatchedShot,
        true,
        undefined,
        new Map([[smallTmp, { sha256: "0".repeat(64), size: expectedSize }]]),
      );
      expect((mismatchedShot.screenshot as { hint?: string }).hint).toContain("modified after capture");
    }

    // N-1 remote daemon without Code-Act `run` returns 400 unsupported_operation without details.trace -> upgrade hint
    const oldDir = mkTmp("alook-n1-");
    const oldKeyA = loadOrCreateMachineE2eeKey(path.join(oldDir, "a.json"));
    const oldKeyB = loadOrCreateMachineE2eeKey(path.join(oldDir, "b.json"));
    const oldServerUrl = await listenLocalServer((req, res) => {
      if (req.url === "/api/community/machines/cm_OLD") {
        return sendJson(res, 200, { e2eePubKey: oldKeyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) });
      }
      if (req.url === "/api/community/machines/cm_OLD/local-clones/tunnel") {
        void (async () => {
          const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; envelope: E2eeEnvelope };
          const sealed = await openAndSealTunnel({
            cmd: {
              type: "machine:tunnel_req",
              requestId: parsed.requestId,
              kind: "rpc",
              agentId: "bot_old",
              sourceMachineId: "cm_A",
              sourcePubKey: oldKeyA.pubKeyB64Url,
              envelope: parsed.envelope,
            },
            selfMachineId: "cm_OLD",
            e2eeKey: oldKeyB,
            replayGuard: new TunnelReplayGuard(),
            handle: async () => ({
              status: 400,
              body: { error: "Unsupported op run", code: "unsupported_operation" },
            }),
          });
          sendJson(res, sealed.status, sealed);
        })();
        return;
      }
      sendJson(res, 404, {});
    });
    const oldBroker = new CredentialBroker({ upstreamBaseUrl: oldServerUrl, voucherDir: path.join(oldDir, "v") });
    const oldBot = oldBroker.mint("bot_old", "l1", ["read", "send"], "crk_old");
    const oldProxy = await startCredentialProxy(oldBroker, {
      localServices: {
        machineId: "cm_A",
        hostFingerprint: "a".repeat(64),
        e2eeKey: oldKeyA,
        peerKeyPinStore: new PeerKeyPinStore(path.join(oldDir, "pins.json")),
      },
    });
    cleanups.push(() => oldProxy.close());
    const n1Res = await makePostComputer(oldProxy.url)(
      oldBot.voucher,
      { op: "run", params: { code: "return 1;" } },
      "cm_OLD",
    );
    expect(n1Res.status).toBe(400);
    expect(await n1Res.json()).toMatchObject({
      code: "unsupported_operation",
      hint: expect.stringContaining("update daemon on cm_OLD"),
    });

    // Filename sanitization and path expansion
    expect(sanitizeTransferFilename("D:\\tmp\\sub\\pic.png")).toBe("pic.png");
    expect(sanitizeTransferFilename("..")).toBeUndefined();
    expect(sanitizeTransferFilename("a\0b.png")).toBeUndefined();
    expect(() => expandTransferPath("   ", "path")).toThrow(/valid non-empty/);
    expect(expandTransferPath("~", "path")).toBe(os.homedir());
    expect(expandTransferPath("~/sub/a.bin", "path")).toBe(path.join(os.homedir(), "sub", "a.bin"));

    // HTTP upload / download / delete error paths
    await expect(uploadTransferBlob("", tid, "tok", ciphertextWithTag)).rejects.toThrow(/not configured/);
    await expect(
      uploadTransferBlob(
        "http://127.0.0.1:1",
        tid,
        "tok",
        ciphertextWithTag,
        (async () => Response.json({ error: "too big" }, { status: 413 })) as typeof fetch,
      ),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      downloadTransferBlob(
        "http://127.0.0.1:1",
        tid,
        "tok",
        1024,
        (async () => Response.json({ error: "gone" }, { status: 404 })) as typeof fetch,
      ),
    ).rejects.toMatchObject({ code: "helper_unavailable" });
    await expect(
      downloadTransferBlob(
        "http://127.0.0.1:1",
        tid,
        "tok",
        4,
        (async () => new Response(new Uint8Array([1, 2, 3, 4, 5, 6]), { status: 200 })) as typeof fetch,
      ),
    ).rejects.toMatchObject({ code: "verification_failed" });
    await deleteTransferBlobBestEffort("http://127.0.0.1:1", tid, "tok", (async () => {
      throw new Error("network down");
    }) as typeof fetch);

    // requestTransferTicket error & invalid payload paths
    const dir = mkTmp("alook-ticket-err-");
    const kA = loadOrCreateMachineE2eeKey(path.join(dir, "a.json"));
    const kB = loadOrCreateMachineE2eeKey(path.join(dir, "b.json"));
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: path.join(dir, "v") });
    const botReg = {
      agentId: "bot_1",
      launchId: "l1",
      capabilities: new Set(["read", "send"] as const),
      voucherFile: "/tmp/v1",
      runnerKey: "crk_1",
    };

    const noKeyClient = createRemoteTunnelClient({ broker, fetchUpstream: async () => new Response("{}") });
    expect(await noKeyClient.requestTransferTicket("cm_B", botReg)).toMatchObject({ ok: false, status: 503 });

    let nextTicketResp: () => Promise<Response> = async () =>
      Response.json({ error: "offline", code: "MACHINE_OFFLINE" }, { status: 503 });
    const client = createRemoteTunnelClient({
      broker,
      selfMachineId: "cm_A",
      e2eeKey: kA,
      peerKeyPinStore: new PeerKeyPinStore(),
      fetchUpstream: async () => nextTicketResp(),
    });
    expect(await client.requestTransferTicket("cm_B", botReg)).toMatchObject({ ok: false, status: 503 });
    nextTicketResp = async () => Response.json({ transferId: "incomplete" }, { status: 200 });
    expect(await client.requestTransferTicket("cm_B", botReg)).toMatchObject({ ok: false, status: 502 });
    nextTicketResp = async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    };
    expect(await client.requestTransferTicket("cm_B", botReg)).toMatchObject({ ok: false, status: 504 });

    // Target machine rejects invalid file_pull / file_push inner payloads & honors AbortSignal
    const ctrl = createLazyComputerDriverController(() => makeMacDriver());
    cleanups.push(() => ctrl.dispose());
    const pinB = new PeerKeyPinStore(path.join(dir, "pins-b.json"));
    const replayB = new TunnelReplayGuard();
    const callB = async (requestId: string, inner: unknown, serverBaseUrl?: string) => {
      const { res, aad, resKey } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId: "bot_1",
        requestId,
        inner,
        ctx: {
          peerKeyPinStore: pinB,
          replayGuard: replayB,
          computerController: ctrl,
          serverBaseUrl,
          isAllowedRemoteBot: (id) => id === "bot_1",
        },
      });
      return openTunnelRes<{ status: number; body: Record<string, unknown> }>(resKey, aad, res.envelope!);
    };
    expect((await callB("r_pull_bad", { kind: "file_pull", path: 123 })).status).toBe(400);
    expect(
      (await callB("r_pull_nosrv", {
        kind: "file_pull",
        path: "/tmp/x",
        transfer: { transferId: tid, uploadToken: "t", ...k, maxBytes: 1024 },
      })).status,
    ).toBe(503);
    expect(
      (await callB("r_push_noauth", { kind: "file_push", path: "/tmp/x", bytes: 0, sha256: "0".repeat(64) })).status,
    ).toBe(403);
    expect(
      (await callB("r_push_bad", {
        kind: "file_push", allowMutations: true, path: "/tmp/x", bytes: -1, sha256: "0",
      })).status,
    ).toBe(400);
    expect(
      (await callB("r_push_notk", {
        kind: "file_push", allowMutations: true, path: "/tmp/x", bytes: 5, sha256: "0".repeat(64),
      })).status,
    ).toBe(400);
    expect(
      (await callB("r_push_nosrv", {
        kind: "file_push",
        allowMutations: true,
        path: "/tmp/x",
        bytes: 5,
        sha256: "0".repeat(64),
        transfer: { transferId: tid, downloadToken: "t", ...k },
      })).status,
    ).toBe(503);
    expect(
      (await callB("r_push_badempty", {
        kind: "file_push", allowMutations: true, path: "/tmp/x", bytes: 0, sha256: "0".repeat(64),
      })).status,
    ).toBe(500);
    const unknownKind = await callB("r_unknown_kind", { kind: "future_op" });
    expect(unknownKind.status).toBe(400);
    expect(unknownKind.body).toMatchObject({ code: "unsupported_operation" });
    const omittedMut = await callB("r_omit_mut", {
      kind: "computer",
      payload: { op: "run", params: { code: 'return await c.shell("echo fail");' } },
    });
    expect(omittedMut.status).toBe(403);
    expect(omittedMut.body).toMatchObject({ code: "permission_denied" });

    const tunnelAc = new AbortController();
    tunnelAc.abort();
    const { res: abortedRes, aad: abortedAad, resKey: abortedKey } = await sendSealedTunnelReq({
      srcKey: kA,
      dstKey: kB,
      agentId: "bot_1",
      requestId: "r_aborted_sig",
      inner: { kind: "computer", allowMutations: true, payload: { op: "run", params: { code: "return 1;" } } },
      ctx: {
        peerKeyPinStore: pinB,
        replayGuard: replayB,
        computerController: ctrl,
        isAllowedRemoteBot: (id) => id === "bot_1",
        signal: tunnelAc.signal,
      },
    });
    const abortedOpened = openTunnelRes<{ status: number; body: Record<string, unknown> }>(
      abortedKey,
      abortedAad,
      abortedRes.envelope!,
    );
    expect(abortedOpened.status).toBe(408);
    expect(abortedOpened.body).toMatchObject({ code: "action_timeout" });
  });

  it(
    "Round 14 P1-2: fences remote push, pull, and screenshot-ticket run across async boundaries with blob cleanup",
    async () => {
      const workDir = mkTmp("alook-r14-comp-");
      const srcFile = path.join(workDir, "src.bin");
      fs.writeFileSync(srcFile, Buffer.from("push-payload-bytes", "utf8"));

      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(workDir, "vouchers"),
      });
      const minted = broker.mint("bot_r14", "l_r14", ["read", "send"], "rk_r14");
      const checked = broker.check(`Bearer ${minted.voucher}`);
      if (!checked.ok) throw new Error("expected valid voucher");
      const reg = checked.reg;
      const controller = createLazyComputerDriverController(() => makeMacDriver(() => ({ ok: true })));
      cleanups.push(() => controller.dispose());

      const runRoute = async (opts: {
        body: unknown;
        remoteTunnel: RemoteTunnelClient;
        fetchBlob: typeof fetch;
        piiProxy?: PiiProxy;
        onPiiError?: (error: unknown) => void;
        isAlive: () => boolean;
      }) => {
        const req = Object.assign(
          Readable.from([Buffer.from(JSON.stringify(opts.body), "utf8")]),
          { headers: {} },
        ) as unknown as http.IncomingMessage;
        let status = 0;
        let rawBody = "";
        let ended = false;
        const res = {
          destroyed: false,
          get writableEnded() { return ended; },
          setHeader() {},
          once() { return res; },
          off() { return res; },
          writeHead(code: number) {
            status = code;
            return res;
          },
          end(chunk?: string | Buffer) {
            if (chunk) rawBody += String(chunk);
            ended = true;
          },
        } as unknown as http.ServerResponse;
        await handleLocalComputerRoute(req, res, reg, controller, {
          requestUrl: new URL("http://127.0.0.1/__alook/local/computer?machine=cm_B"),
          selfMachineId: "cm_A",
          remoteTunnel: opts.remoteTunnel,
          serverBaseUrl: "http://blob.local",
          fetchBlob: opts.fetchBlob,
          piiProxy: opts.piiProxy,
          onPiiError: opts.onPiiError,
          assertWriteAlive: () => {
            if (opts.isAlive()) return true;
            if (!ended) {
              status = 403;
              rawBody = JSON.stringify({ code: "bot_inactive", error: "Bot is no longer active" });
              ended = true;
            }
            return false;
          },
        });
        return { status, body: rawBody ? JSON.parse(rawBody) : null };
      };

      const makeBlobEnv = () => {
        const blobs = new Map<string, Buffer>();
        const deletes: string[] = [];
        const fetchBlob: typeof fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const id = url.pathname.split("/").pop() ?? "";
          if (init?.method === "PUT") {
            const buf = Buffer.from(init.body as Uint8Array);
            blobs.set(id, buf);
            return new Response(null, { status: 204 });
          }
          if (init?.method === "DELETE") {
            deletes.push(id);
            blobs.delete(id);
            return new Response(null, { status: 204 });
          }
          const found = blobs.get(id);
          return found ? new Response(new Uint8Array(found), { status: 200 }) : new Response("gone", { status: 404 });
        }) as typeof fetch;
        return { blobs, deletes, fetchBlob };
      };

      const tidOf = (n: number) => `tr_${n.toString(16).padStart(32, "0")}`;
      const ticket = (n: number) => {
        const id = tidOf(n);
        return {
          ok: true as const,
          ticket: {
            transferId: id,
            uploadToken: `up_${id}`,
            downloadToken: `dl_${id}`,
            maxBytes: 1024 * 1024,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        };
      };
      const makeFilterPii = (
        onFilter: (text: string) => void | Promise<void>,
      ): PiiProxy => ({
        filterWithResult: async (_s: string, text: string) => {
          await onFilter(text);
          return { text, blocked: false, triggeredFilters: [] };
        },
        local: () => [],
      }) as unknown as PiiProxy;
      const makePullUploadRpc = (
        env: ReturnType<typeof makeBlobEnv>,
        pullBytes: Buffer,
        onUploaded?: () => void,
      ): RemoteTunnelClient["sendTunnelRpc"] => async (_m, _r, inner) => {
        const t = (inner as { transfer: Parameters<typeof sealAndUploadBlob>[1] }).transfer;
        await sealAndUploadBlob("http://blob.local", t, pullBytes, env.fetchBlob);
        onUploaded?.();
        return {
          status: 200,
          body: { success: { path: "/remote/in.bin", bytes: pullBytes.byteLength, sha256: sha256Hex(pullBytes) } },
        };
      };
      const makeShotUploadRpc = (
        env: ReturnType<typeof makeBlobEnv>,
        pngBytes: Buffer,
      ): RemoteTunnelClient["sendTunnelRpc"] => async (_m, _r, inner) => {
        const st = (inner as { screenshotTransfer: Parameters<typeof sealAndUploadBlob>[1] }).screenshotTransfer;
        await sealAndUploadBlob("http://blob.local", st, pngBytes, env.fetchBlob);
        return {
          status: 200,
          body: {
            success: {
              result: {
                screenshot: {
                  format: "png",
                  transferBlob: { transferId: st.transferId, bytes: pngBytes.byteLength, sha256: sha256Hex(pngBytes) },
                },
              },
            },
          },
        };
      };
      const PUSH_BODY = { op: "push", params: { path: "/remote/out.bin", fromPath: srcFile } };
      const CAPTURE_BODY = { op: "run", params: { code: "return await c.captureDisplay();" } };
      const pullBody = (name: string) => ({
        op: "pull",
        params: { path: "/remote/in.bin", saveTo: path.join(workDir, name) },
      });

      // 1, 3, 5: push/pull/screenshot-ticket run fenced during requestTransferTicket -> 403, 0 RPCs.
      for (const [n, body, checkBlobs] of [
        [1, PUSH_BODY, true],
        [3, pullBody("never1.bin"), false],
        [5, CAPTURE_BODY, false],
      ] as const) {
        const env = makeBlobEnv();
        let alive = true;
        const rpcSpy = vi.fn();
        const res = await runRoute({
          body,
          remoteTunnel: {
            requestTransferTicket: async () => {
              alive = false;
              return ticket(n);
            },
            sendTunnelRpc: rpcSpy,
          },
          fetchBlob: env.fetchBlob,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        if (checkBlobs) {
          expect(res.body).toMatchObject({ code: "bot_inactive" });
          expect(env.blobs.size).toBe(0);
        }
        expect(rpcSpy).not.toHaveBeenCalled();
      }

      // 2. push fenced during sealAndUploadBlob -> 403, uploaded R2 blob deleted, 0 file_push RPCs.
      {
        const env = makeBlobEnv();
        let alive = true;
        const rpcSpy = vi.fn();
        const gatedFetch: typeof fetch = vi.fn(async (input, init) => {
          const r = await env.fetchBlob(input, init);
          if (init?.method === "PUT") alive = false;
          return r;
        }) as typeof fetch;
        const res = await runRoute({
          body: PUSH_BODY,
          remoteTunnel: { requestTransferTicket: async () => ticket(2), sendTunnelRpc: rpcSpy },
          fetchBlob: gatedFetch,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(2));
        expect(env.blobs.size).toBe(0);
        expect(rpcSpy).not.toHaveBeenCalled();
      }

      // 4. pull fenced during downloadAndOpenBlob -> 403, R2 blob deleted, 0 PII scans/errors, 0 disk write!
      {
        const env = makeBlobEnv();
        let alive = true;
        const pullDest = path.join(workDir, "never-written.bin");
        const pullBytes = Buffer.from("pulled-secret", "utf8");
        const filterSpy = vi.fn(async (_s: string, text: string) => ({
          text,
          blocked: false,
          triggeredFilters: [],
        }));
        const onPiiError = vi.fn();
        let callsAtDownload = -1;
        const gatedFetch: typeof fetch = vi.fn(async (input, init) => {
          const r = await env.fetchBlob(input, init);
          if (!init?.method || init.method === "GET") {
            alive = false;
            callsAtDownload = filterSpy.mock.calls.length;
          }
          return r;
        }) as typeof fetch;
        const res = await runRoute({
          body: pullBody("never-written.bin"),
          remoteTunnel: {
            requestTransferTicket: async () => ticket(4),
            sendTunnelRpc: makePullUploadRpc(env, pullBytes),
          },
          fetchBlob: gatedFetch,
          piiProxy: { filterWithResult: filterSpy, local: () => [] } as unknown as PiiProxy,
          onPiiError,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(4));
        expect(fs.existsSync(pullDest)).toBe(false);
        expect(callsAtDownload).toBeGreaterThan(0);
        expect(filterSpy.mock.calls.length).toBe(callsAtDownload);
        expect(onPiiError).not.toHaveBeenCalled();
      }

      // 6. Screenshot-ticket run fenced during downloadOverflow -> 403, R2 blob deleted, 0 PNG written.
      {
        const env = makeBlobEnv();
        let alive = true;
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
        const gatedFetch: typeof fetch = vi.fn(async (input, init) => {
          const r = await env.fetchBlob(input, init);
          if (!init?.method || init.method === "GET") alive = false;
          return r;
        }) as typeof fetch;
        const res = await runRoute({
          body: CAPTURE_BODY,
          remoteTunnel: {
            requestTransferTicket: async () => ticket(6),
            sendTunnelRpc: makeShotUploadRpc(env, pngBytes),
          },
          fetchBlob: gatedFetch,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(6));
      }

      // 7. pull fenced during sendTunnelRpc -> 403, R2 blob deleted, 0 download/disk write.
      {
        const env = makeBlobEnv();
        let alive = true;
        const pullDest = path.join(workDir, "never-rpc.bin");
        const res = await runRoute({
          body: pullBody("never-rpc.bin"),
          remoteTunnel: {
            requestTransferTicket: async () => ticket(7),
            sendTunnelRpc: async () => {
              alive = false;
              return { status: 200, body: { success: { path: "/remote/in.bin", bytes: 4, sha256: "0".repeat(64) } } };
            },
          },
          fetchBlob: env.fetchBlob,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(7));
        expect(fs.existsSync(pullDest)).toBe(false);
      }

      // 8. Screenshot-ticket run fenced during sendTunnelRpc -> 403, R2 blob deleted.
      {
        const env = makeBlobEnv();
        let alive = true;
        const res = await runRoute({
          body: CAPTURE_BODY,
          remoteTunnel: {
            requestTransferTicket: async () => ticket(8),
            sendTunnelRpc: async () => {
              alive = false;
              return { status: 200, body: { success: { result: { ok: true } } } };
            },
          },
          fetchBlob: env.fetchBlob,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(8));
      }

      // 9. Screenshot-ticket run fenced during scanLocalPiiResponse -> 403, R2 blob deleted.
      {
        const env = makeBlobEnv();
        let alive = true;
        let scanCount = 0;
        const res = await runRoute({
          body: CAPTURE_BODY,
          remoteTunnel: {
            requestTransferTicket: async () => ticket(9),
            sendTunnelRpc: async () => ({
              status: 200,
              body: { success: { result: { text: "response-text-to-scan" } } },
            }),
          },
          fetchBlob: env.fetchBlob,
          piiProxy: makeFilterPii(() => {
            scanCount += 1;
            if (scanCount >= 2) alive = false;
          }),
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(9));
      }

      // 10. Round 14 R2 P1-3: pull catch when fenced during post-download PII scan suppresses onPiiError -> 403.
      {
        const env = makeBlobEnv();
        let alive = true;
        let rpcDone = false;
        const pullDest = path.join(workDir, "never-catch.bin");
        const onPiiError = vi.fn();
        const res = await runRoute({
          body: pullBody("never-catch.bin"),
          remoteTunnel: {
            requestTransferTicket: async () => ticket(10),
            sendTunnelRpc: makePullUploadRpc(env, Buffer.from("pulled-body", "utf8"), () => { rpcDone = true; }),
          },
          fetchBlob: env.fetchBlob,
          piiProxy: makeFilterPii(() => {
            if (rpcDone) {
              alive = false;
              throw new PiiError("PII_BLOCKED");
            }
          }),
          onPiiError,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(10));
        expect(fs.existsSync(pullDest)).toBe(false);
        expect(onPiiError).not.toHaveBeenCalled();
      }

      // 11. Round 14 R2 P1-3: push read catch when fenced suppresses onPiiError and returns 403.
      {
        const env = makeBlobEnv();
        let alive = true;
        const onPiiError = vi.fn();
        const res = await runRoute({
          body: PUSH_BODY,
          remoteTunnel: { requestTransferTicket: vi.fn(), sendTunnelRpc: vi.fn() },
          fetchBlob: env.fetchBlob,
          piiProxy: makeFilterPii((text) => {
            if (text.includes("push-payload-bytes")) {
              alive = false;
              throw new PiiError("PII_BLOCKED");
            }
          }),
          onPiiError,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(onPiiError).not.toHaveBeenCalled();
      }

      // 12. Round 14 R2 P1-3: screenshot materialize catch when fenced deletes blob, 0 onPiiError, returns 403.
      {
        const env = makeBlobEnv();
        let alive = true;
        let downloaded = false;
        const onPiiError = vi.fn();
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
        const trackFetch: typeof fetch = vi.fn(async (input, init) => {
          const r = await env.fetchBlob(input, init);
          if (!init?.method || init.method === "GET") downloaded = true;
          return r;
        }) as typeof fetch;
        const res = await runRoute({
          body: CAPTURE_BODY,
          remoteTunnel: {
            requestTransferTicket: async () => ticket(12),
            sendTunnelRpc: makeShotUploadRpc(env, pngBytes),
          },
          fetchBlob: trackFetch,
          piiProxy: makeFilterPii(() => {
            if (downloaded) {
              alive = false;
              throw new PiiError("PII_BLOCKED");
            }
          }),
          onPiiError,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(12));
        expect(onPiiError).not.toHaveBeenCalled();
      }

      // 13. Round 14 R3 P1: pull non-200 RPC error fenced during checkResp PII scan returns 403 bot_inactive.
      {
        const env = makeBlobEnv();
        let alive = true;
        let rpcReturned = false;
        const res = await runRoute({
          body: pullBody("err-pull.bin"),
          remoteTunnel: {
            requestTransferTicket: async () => ticket(13),
            sendTunnelRpc: async () => {
              rpcReturned = true;
              return { status: 500, body: { error: "remote read failed", code: "helper_unavailable" } };
            },
          },
          fetchBlob: env.fetchBlob,
          piiProxy: makeFilterPii(() => {
            if (rpcReturned) alive = false;
          }),
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ code: "bot_inactive" });
        expect(env.deletes).toContain(tidOf(13));
      }

      // 14. Round 14 R3: pull fenced during checkTextsForPii (before scanAttachmentForPii) and during
      //     scanAttachmentForPii both delete R2 blob, skip disk write, and return 403.
      for (const [idx, tripOnPostCall] of [[14, 1], [15, 2]] as const) {
        const env = makeBlobEnv();
        let alive = true;
        let rpcDone = false;
        let postCalls = 0;
        const pullDest = path.join(workDir, `never-pii-${idx}.bin`);
        const res = await runRoute({
          body: pullBody(`never-pii-${idx}.bin`),
          remoteTunnel: {
            requestTransferTicket: async () => ticket(idx),
            sendTunnelRpc: makePullUploadRpc(env, Buffer.from("pulled-pii-body", "utf8"), () => { rpcDone = true; }),
          },
          fetchBlob: env.fetchBlob,
          piiProxy: makeFilterPii(() => {
            if (rpcDone) {
              postCalls += 1;
              if (postCalls === tripOnPostCall) alive = false;
            }
          }),
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(idx));
        expect(fs.existsSync(pullDest)).toBe(false);
      }

      // 15. Round 14 R3: push upload/RPC catch when fenced deletes uploaded R2 blob and returns 403.
      {
        const env = makeBlobEnv();
        let alive = true;
        const res = await runRoute({
          body: PUSH_BODY,
          remoteTunnel: {
            requestTransferTicket: async () => ticket(16),
            sendTunnelRpc: async () => {
              alive = false;
              throw new Error("tunnel disconnected mid-push");
            },
          },
          fetchBlob: env.fetchBlob,
          isAlive: () => alive,
        });
        expect(res.status).toBe(403);
        expect(env.deletes).toContain(tidOf(16));
        expect(env.blobs.size).toBe(0);
      }
    },
  );

  it(
    "TM2 F1: blocks file_pull/file_push targeting Alook trust/credential/key/runtime paths including symlinks",
    async () => {
      const {
        atomicWriteBinaryFile,
        readBinaryFileForTransfer,
        resolveTransferDestination,
      } = await import("./remote-transfer.js");
      const { executeHostComputerOp } = await import("./computer-host-ops.js");

      const fakeAlook = mkTmp("alook-home-");
      const fakeDataDir = mkTmp("alook-data-");
      const customBridgeDir = mkTmp("alook-bridge-");
      const customBridgeTok = path.join(customBridgeDir, "custom.tok");
      const customBridgeSock = path.join(customBridgeDir, "bridge.sock");
      fs.writeFileSync(customBridgeTok, "bridge-secret");
      fs.writeFileSync(customBridgeSock, "sock");
      const envBackup = {
        ALOOK_HOME: process.env.ALOOK_HOME,
        ALOOK_DATA_DIR: process.env.ALOOK_DATA_DIR,
        ALOOK_LOCAL_BRIDGE_TOKEN_PATH: process.env.ALOOK_LOCAL_BRIDGE_TOKEN_PATH,
        ALOOK_LOCAL_BRIDGE_PATH: process.env.ALOOK_LOCAL_BRIDGE_PATH,
      };
      process.env.ALOOK_HOME = fakeAlook;
      process.env.ALOOK_DATA_DIR = fakeDataDir;
      process.env.ALOOK_LOCAL_BRIDGE_TOKEN_PATH = customBridgeTok;
      process.env.ALOOK_LOCAL_BRIDGE_PATH = customBridgeSock;
      cleanups.push(() => {
        for (const [k, v] of Object.entries(envBackup)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      });

      const daemonCmDir = path.join(fakeAlook, "daemon", "daemons", "cm_1");
      const runtimeBinDir = path.join(fakeAlook, "runtime", "bin");
      const runtimeHomeDir = path.join(fakeAlook, "runtime-homes", "agy", "default");
      const accountsDir = path.join(fakeAlook, "accounts");
      const vouchersDir = path.join(fakeAlook, "vouchers");
      const cloneVouchersDir = path.join(fakeAlook, "vouchers-clones");
      const customCmDir = path.join(fakeDataDir, "daemons", "cm_3");
      const cloneWorkDir = path.join(daemonCmDir, "local-clones", "workspaces", "clone_a");
      const subDirs = [
        daemonCmDir, runtimeBinDir, runtimeHomeDir, accountsDir, vouchersDir, cloneVouchersDir,
        customCmDir, cloneWorkDir,
        path.join(daemonCmDir, "local-clones"),
        path.join(daemonCmDir, "vouchers"),
        path.join(daemonCmDir, "email"),
        path.join(daemonCmDir, "im"),
        path.join(daemonCmDir, "pii"),
        path.join(daemonCmDir, "local-triggers"),
      ];
      for (const d of subDirs) fs.mkdirSync(d, { recursive: true });

      const protectedFiles = [
        path.join(daemonCmDir, "cm_1.owner-trust.json"),
        path.join(fakeAlook, "test.owner-trust.json"),
        path.join(daemonCmDir, "cm_1.credential.json"),
        path.join(daemonCmDir, "e2ee-key-cm_1.json"),
        path.join(daemonCmDir, "local-clones", "peer-key-pins.json"),
        path.join(daemonCmDir, "vouchers", "v1.token"),
        path.join(daemonCmDir, "email", "oauth.json"),
        path.join(daemonCmDir, "im", "wechat.json"),
        path.join(daemonCmDir, "pii", "pipelines.json"),
        path.join(daemonCmDir, "local-triggers", "lt_1.json"),
        path.join(daemonCmDir, "daemon.pid"),
        path.join(daemonCmDir, "status.json"),
        path.join(daemonCmDir, "interrupted-turns.json"),
        path.join(fakeAlook, "daemon", "daemon-state.json"),
        path.join(fakeAlook, "daemon", "machines.json"),
        path.join(fakeAlook, "daemon", "top-level.txt"),
        path.join(fakeDataDir, "local-bridge.token"),
        path.join(accountsDir, "oauth-creds.json"),
        path.join(vouchersDir, "standalone.token"),
        path.join(cloneVouchersDir, "clone.token"),
        path.join(runtimeBinDir, "agent"),
        path.join(runtimeHomeDir, "state.json"),
        path.join(customCmDir, "cm_3.credential.json"),
        customBridgeTok,
        customBridgeSock,
      ];
      for (const file of protectedFiles) fs.writeFileSync(file, '{"secret":true}\n');

      const symParent = mkTmp("alook-sym-");
      const symToCm = path.join(symParent, "link-cm");
      const symToRuntime = path.join(symParent, "link-rt");
      fs.symlinkSync(daemonCmDir, symToCm);
      fs.symlinkSync(path.join(fakeAlook, "runtime"), symToRuntime);

      const blockedReads = [
        ...protectedFiles,
        path.join(symToCm, "cm_1.owner-trust.json"),
        path.join(symToCm, "local-clones", "peer-key-pins.json"),
        path.join(symToCm, "e2ee-key-cm_1.json"),
        path.join(symToRuntime, "bin", "agent"),
      ];
      if (process.platform === "darwin" || process.platform === "win32") {
        blockedReads.push(path.join(daemonCmDir, "CM_1.OWNER-TRUST.JSON"));
      }
      for (const target of blockedReads) {
        await expect(readBinaryFileForTransfer(target, "path", "readFile")).rejects.toMatchObject({
          code: "permission_denied",
        });
      }

      // P2-1: read-only c.readFile (execReadFile) ALSO blocks protected Alook paths
      await expect(
        executeHostComputerOp("readFile", { path: path.join(daemonCmDir, "cm_1.owner-trust.json") }),
      ).rejects.toMatchObject({ code: "permission_denied" });
      await expect(
        executeHostComputerOp("readFile", { path: path.join(accountsDir, "oauth-creds.json") }),
      ).rejects.toMatchObject({ code: "permission_denied" });

      const blockedWrites: Array<[string, { sourceFilename?: string; mkdirp?: boolean }?]> = [
        [path.join(daemonCmDir, "cm_1.owner-trust.json")],
        [path.join(symToCm, "cm_9.owner-trust.json")],
        [path.join(fakeAlook, "runtime", "new-sub", "evil.sh"), { mkdirp: true }],
        [path.join(symToRuntime, "new-dir", "pwn.sh"), { mkdirp: true }],
        [daemonCmDir, { sourceFilename: "cm_1.owner-trust.json" }],
        [path.join(fakeAlook, "daemon", "top-new.json")],
        [path.join(fakeDataDir, "local-bridge.token")],
        [path.join(accountsDir, "new-oauth.json")],
      ];
      for (const [target, opts] of blockedWrites) {
        await expect(resolveTransferDestination(target, "path", "writeFile", opts)).rejects.toMatchObject({
          code: "permission_denied",
        });
        await expect(
          atomicWriteBinaryFile(target, Buffer.from("pwn"), "path", "writeFile", opts),
        ).rejects.toMatchObject({ code: "permission_denied" });
      }
      expect(fs.existsSync(path.join(fakeAlook, "runtime", "new-sub"))).toBe(false);

      // Normal clone workspace files remain allowed for both binary transfer and execReadFile
      const allowedWorkspaceFile = path.join(cloneWorkDir, "foo.txt");
      const written = await atomicWriteBinaryFile(allowedWorkspaceFile, Buffer.from("ok"), "path", "writeFile");
      expect(written.bytesWritten).toBe(2);
      expect((await readBinaryFileForTransfer(allowedWorkspaceFile, "path", "readFile")).bytes.toString()).toBe("ok");
      expect(await executeHostComputerOp("readFile", { path: allowedWorkspaceFile })).toMatchObject({ content: "ok" });

      // R2 P1-1: derived <dirname(ALOOK_LOCAL_BRIDGE_PATH)>/local-bridge.token blocked when token env unset,
      // and Windows named-pipe ALOOK_LOCAL_BRIDGE_PATH does NOT break legitimate transfers
      const derivedBridgeTok = path.join(customBridgeDir, "local-bridge.token");
      fs.writeFileSync(derivedBridgeTok, "derived-bridge-secret");
      delete process.env.ALOOK_LOCAL_BRIDGE_TOKEN_PATH;
      process.env.ALOOK_LOCAL_BRIDGE_PATH = customBridgeSock;
      await expect(readBinaryFileForTransfer(derivedBridgeTok, "path", "readFile")).rejects.toMatchObject({
        code: "permission_denied",
      });
      process.env.ALOOK_LOCAL_BRIDGE_PATH = "\\\\.\\pipe\\alook-daemon-bridge-test";
      expect((await readBinaryFileForTransfer(allowedWorkspaceFile, "path", "readFile")).bytes.toString()).toBe("ok");
      process.env.ALOOK_LOCAL_BRIDGE_TOKEN_PATH = customBridgeTok;
      process.env.ALOOK_LOCAL_BRIDGE_PATH = customBridgeSock;

      // End-to-end remote tunnel file_pull and file_push reject with HTTP 403 permission_denied
      const f = await createRemoteTransferFixture();
      const pullTrustRes = await f.post(
        f.mainBot.voucher,
        {
          op: "pull",
          params: { path: path.join(symToCm, "cm_1.owner-trust.json"), saveTo: path.join(f.dirA, "x.json") },
        },
        "cm_B",
      );
      expect(pullTrustRes.status).toBe(403);
      expect(await pullTrustRes.json()).toMatchObject({ code: "permission_denied" });

      const pushSrc = path.join(f.dirA, "payload.bin");
      fs.writeFileSync(pushSrc, Buffer.from("payload"));
      const pushRuntimeRes = await f.post(
        f.mainBot.voucher,
        { op: "push", params: { path: path.join(symToRuntime, "nested", "pwn.sh"), fromPath: pushSrc, mkdirp: true } },
        "cm_B",
      );
      expect(pushRuntimeRes.status).toBe(403);
      expect(await pushRuntimeRes.json()).toMatchObject({ code: "permission_denied" });

      // Claudette R1 P1-3: cyclic symlink (ELOOP) in env deny-list candidate does NOT brick unrelated transfers,
      // while lexical/target access to the cyclic path still fails closed with permission_denied
      const cycDir = mkTmp("alook-cyc-");
      const cycA = path.join(cycDir, "cyc-a");
      const cycB = path.join(cycDir, "cyc-b");
      fs.symlinkSync(cycB, cycA);
      fs.symlinkSync(cycA, cycB);
      process.env.ALOOK_DATA_DIR = cycA;
      process.env.ALOOK_LOCAL_BRIDGE_PATH = cycB;
      delete process.env.ALOOK_LOCAL_BRIDGE_TOKEN_PATH;
      const unrelatedOk = path.join(mkTmp("alook-unrelated-"), "ok.txt");
      fs.writeFileSync(unrelatedOk, "still-ok");
      expect((await readBinaryFileForTransfer(unrelatedOk, "path", "readFile")).bytes.toString()).toBe("still-ok");
      await expect(readBinaryFileForTransfer(cycA, "path", "readFile")).rejects.toMatchObject({
        code: "permission_denied",
      });

      // Pre-rename TOCTOU guard inside atomicWriteBinaryFile rejects with permission_denied and cleans tmp file
      const toctouDir = mkTmp("alook-toctou-");
      const toctouTarget = path.join(toctouDir, "swap.txt");
      const realWriteFile = fs.promises.writeFile.bind(fs.promises);
      const writeSpy = vi.spyOn(fs.promises, "writeFile").mockImplementationOnce(async (p, data, opts) => {
        const res = await realWriteFile(p, data, opts as never);
        process.env.ALOOK_LOCAL_BRIDGE_TOKEN_PATH = toctouTarget;
        return res;
      });
      try {
        await expect(
          atomicWriteBinaryFile(toctouTarget, Buffer.from("race"), "path", "writeFile"),
        ).rejects.toMatchObject({ code: "permission_denied" });
      } finally {
        writeSpy.mockRestore();
      }
      expect(fs.readdirSync(toctouDir)).toEqual([]);

      // Claudette R1 P1-1: custom --base-dir / daemonDir protected even when ALOOK_DATA_DIR env is unset
      delete process.env.ALOOK_DATA_DIR;
      delete process.env.ALOOK_LOCAL_BRIDGE_PATH;
      delete process.env.ALOOK_LOCAL_BRIDGE_TOKEN_PATH;
      const customBase = mkTmp("alook-custom-base-");
      const customMachineDir = path.join(customBase, "daemons", "cm_custom");
      const customTriggersDir = path.join(customMachineDir, "local-triggers");
      const customPiiDir = path.join(customMachineDir, "pii");
      const customCloneWs = path.join(customMachineDir, "local-clones", "workspaces", "clone_1");
      const directDaemonDir = mkTmp("alook-direct-daemon-");
      const directPiiDir = path.join(directDaemonDir, "pii");
      const directCloneWs = path.join(directDaemonDir, "local-clones", "workspaces", "clone_2");
      for (const d of [customTriggersDir, customPiiDir, customCloneWs, directPiiDir, directCloneWs]) {
        fs.mkdirSync(d, { recursive: true });
      }
      const customFiles = [
        path.join(customMachineDir, "cm_custom.owner-trust.json"),
        path.join(customBase, "local-bridge.token"),
        path.join(customTriggersDir, "lt_1.json"),
        path.join(customPiiDir, "pipelines.json"),
        path.join(directDaemonDir, "cm_direct.owner-trust.json"),
        path.join(directPiiDir, "pipelines.json"),
      ];
      for (const file of customFiles) fs.writeFileSync(file, '{"secret":true}\n');
      const customNote = path.join(customCloneWs, "note.txt");
      const directNote = path.join(directCloneWs, "note.txt");
      fs.writeFileSync(customNote, "clone-ok");
      fs.writeFileSync(directNote, "direct-ok");

      const protectedDirs = { baseDirs: [customBase], daemonDirs: [directDaemonDir] };
      const customBroker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(mkTmp("alook-cb-v-"), "v"),
      });
      const customBot = customBroker.mint("bot_c", "l_c", ["read", "send"], "crk_c");
      const customProxy = await startCredentialProxy(customBroker, {
        localServices: { protectedTransferDirs: protectedDirs },
        computerDriverFactory: () => makeMacDriver(),
      });
      cleanups.push(() => customProxy.close());
      const postCustom = makePostComputer(customProxy.url);

      for (const secretPath of customFiles) {
        const readRes = await postCustom(customBot.voucher, {
          op: "run",
          params: { code: `return await c.readFile(${JSON.stringify(secretPath)});` },
        });
        expect(readRes.status, secretPath).toBe(403);
        expect(await readRes.json()).toMatchObject({ code: "permission_denied" });
        const pullRes = await postCustom(customBot.voucher, {
          op: "pull",
          params: { path: secretPath, saveTo: path.join(toctouDir, "out.bin") },
        });
        expect(pullRes.status, secretPath).toBe(403);
        expect(await pullRes.json()).toMatchObject({ code: "permission_denied" });
      }
      const okCustomNote = await postCustom(customBot.voucher, {
        op: "run",
        params: { code: `return await c.readFile(${JSON.stringify(customNote)});` },
      });
      expect(okCustomNote.status).toBe(200);
      expect(await okCustomNote.json()).toMatchObject({ success: { result: { content: "clone-ok" } } });
      const okDirectNote = await postCustom(customBot.voucher, {
        op: "run",
        params: { code: `return await c.readFile(${JSON.stringify(directNote)});` },
      });
      expect(okDirectNote.status).toBe(200);
      expect(await okDirectNote.json()).toMatchObject({ success: { result: { content: "direct-ok" } } });
      const okUnrelated = await postCustom(customBot.voucher, {
        op: "run",
        params: { code: `return await c.readFile(${JSON.stringify(unrelatedOk)});` },
      });
      expect(okUnrelated.status).toBe(200);

      // Redteam Fix 4: listDir/stat blocked on protected dirs AND .alook control subdirs under workspaces
      const botWorkDir = path.join(customBase, "bot_ws_1");
      const botAlookDir = path.join(botWorkDir, ".alook");
      const botAlookBin = path.join(botAlookDir, "bin");
      const botProxyCfg = path.join(botAlookDir, "proxy-config.json");
      const botBinFile = path.join(botAlookBin, "alook");
      const botLegitFile = path.join(botWorkDir, "notes.txt");
      const cloneAlookDir = path.join(customCloneWs, ".alook");
      const cloneProxyCfg = path.join(cloneAlookDir, "proxy-config.json");
      for (const d of [botAlookBin, cloneAlookDir]) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(botProxyCfg, '{"voucher":"live-secret"}\n');
      fs.writeFileSync(botBinFile, "#!/bin/sh\n");
      fs.writeFileSync(botLegitFile, "workspace-ok");
      fs.writeFileSync(cloneProxyCfg, '{"voucher":"clone-secret"}\n');

      for (const target of [
        accountsDir,
        customMachineDir,
        path.join(customBase, "local-bridge.token"),
        botAlookDir,
        botProxyCfg,
        botBinFile,
        cloneProxyCfg,
      ]) {
        await expect(
          executeHostComputerOp("listDir", { path: target }, { protectedDirs }),
        ).rejects.toMatchObject({ code: "permission_denied" });
        await expect(
          executeHostComputerOp("stat", { path: target }, { protectedDirs }),
        ).rejects.toMatchObject({ code: "permission_denied" });
      }
      for (const target of [botProxyCfg, botBinFile, cloneProxyCfg]) {
        await expect(
          executeHostComputerOp("readFile", { path: target }, { protectedDirs }),
        ).rejects.toMatchObject({ code: "permission_denied" });
        await expect(
          executeHostComputerOp("writeFile", { path: target, content: "pwn" }, { protectedDirs }),
        ).rejects.toMatchObject({ code: "permission_denied" });
      }
      // Case-insensitive .ALOOK segment check
      await expect(
        executeHostComputerOp(
          "readFile",
          { path: path.join(botWorkDir, ".ALOOK", "proxy-config.json") },
          { protectedDirs },
        ),
      ).rejects.toMatchObject({ code: "permission_denied" });

      // Legitimate bot/clone workspace files AND main bot workspace root remain accessible
      expect(await executeHostComputerOp("listDir", { path: botWorkDir }, { protectedDirs }))
        .toMatchObject({ entries: expect.arrayContaining([{ name: "notes.txt", kind: "file" }]) });
      expect(await executeHostComputerOp("stat", { path: botWorkDir }, { protectedDirs }))
        .toMatchObject({ exists: true, kind: "dir" });
      expect(await executeHostComputerOp("readFile", { path: botLegitFile }, { protectedDirs }))
        .toMatchObject({ content: "workspace-ok" });
      expect(await executeHostComputerOp("stat", { path: botLegitFile }, { protectedDirs }))
        .toMatchObject({ exists: true, kind: "file" });
      expect(await executeHostComputerOp("listDir", { path: customCloneWs }, { protectedDirs }))
        .toMatchObject({ entries: expect.arrayContaining([{ name: "note.txt", kind: "file" }]) });
      expect(await executeHostComputerOp("stat", { path: customNote }, { protectedDirs }))
        .toMatchObject({ exists: true, kind: "file" });

      // P1-1 negative cases: daemon root, legacy control subdirs, direct files, symlinks, and missing children
      const legacyBasePii = path.join(customBase, "pii");
      const legacyBaseTriggers = path.join(customBase, "local-triggers");
      fs.mkdirSync(legacyBasePii, { recursive: true });
      fs.mkdirSync(legacyBaseTriggers, { recursive: true });
      const symUnderBase = path.join(customBase, "sym-to-ws");
      fs.symlinkSync(botWorkDir, symUnderBase);
      for (const blockedTarget of [
        customBase,
        path.join(customBase, "daemons"),
        legacyBasePii,
        legacyBaseTriggers,
        symUnderBase,
        path.join(customBase, "nonexistent.token"),
      ]) {
        await expect(
          executeHostComputerOp("listDir", { path: blockedTarget }, { protectedDirs }),
        ).rejects.toMatchObject({ code: "permission_denied" });
        await expect(
          executeHostComputerOp("stat", { path: blockedTarget }, { protectedDirs }),
        ).rejects.toMatchObject({ code: "permission_denied" });
      }
    },
  );
});

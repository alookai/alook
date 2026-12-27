import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateMachineE2eeKey, openAndSealTunnel, openTunnelRes } from "../clones/e2ee.js";
import { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import { inlineRemoteScreenshots } from "./computer-host-ops.js";
import { CredentialBroker, startCredentialProxy } from "./credential-proxy.js";
import { createLazyComputerDriverController, handleRemoteComputerTunnelReq } from "./proxy-local-computer.js";
import { createRemoteTunnelClient } from "./proxy-remote-tunnel.js";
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

describe("remote computer E2EE binary transfer, overflow screenshots & PII hardening", () => {
  it("transfers binary files (pull/push/0-byte/dir-join) and >320 KiB screenshots over E2EE ephemeral blobs with dual-side PII & tamper protection", async () => {
    const dirA = mkTmp("alook-bin-a-");
    const dirB = mkTmp("alook-bin-b-");
    const keyA = loadOrCreateMachineE2eeKey(path.join(dirA, "e2ee.json"));
    const keyB = loadOrCreateMachineE2eeKey(path.join(dirB, "e2ee.json"));
    const pinStoreA = new PeerKeyPinStore(path.join(dirA, "pins.json"));
    const pinStoreB = new PeerKeyPinStore(path.join(dirB, "pins.json"));
    const replayGuardB = new TunnelReplayGuard();

    // 500 KiB deterministic binary PNG-like payload (>320 KiB inline screenshot limit)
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
    let tamperNextDownload = false;
    let ticketCounter = 0;
    let piiB: PiiProxy | undefined;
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
          ticketCounter += 1;
          const transferId = `tr_${ticketCounter.toString(16).padStart(32, "0")}`;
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
            const out = tamperNextDownload
              ? Buffer.concat([Buffer.from([stored[0]! ^ 0xff]), stored.subarray(1)])
              : stored;
            tamperNextDownload = false;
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
              piiProxy: piiB,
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

    const post = makePostComputer(proxy.url);

    // 1. Remote binary pull (400 KiB with NUL bytes & distinctive marker — verifies E2EE confidentiality + delete-on-read)
    const pullSourceB = path.join(dirB, "artifact.bin");
    const pullBytes = Buffer.alloc(400 * 1024);
    Buffer.from("UNIQUE_BINARY_PULL_MARKER_9981\0\xff\xfe", "latin1").copy(pullBytes, 0);
    for (let i = 64; i < pullBytes.length; i += 1) pullBytes[i] = (i * 17 + 3) & 0xff;
    fs.writeFileSync(pullSourceB, pullBytes);

    const pullDestA = path.join(dirA, "pulled", "artifact.bin");
    const pullRes = await post(
      mainBot.voucher,
      { op: "pull", params: { path: pullSourceB, saveTo: pullDestA, mkdirp: true } },
      "cm_B",
    );
    expect(pullRes.status).toBe(200);
    const pullJson = (await pullRes.json()) as { success: { savedTo: string; bytes: number; sha256: string } };
    expect(pullJson.success.savedTo).toBe(pullDestA);
    expect(pullJson.success.bytes).toBe(pullBytes.byteLength);
    expect(fs.readFileSync(pullDestA)).toEqual(pullBytes);
    expect(blobStore.size).toBe(0);
    expect(observedBlobs.at(-1)!.toString("latin1")).not.toContain("UNIQUE_BINARY_PULL_MARKER_9981");

    // 2. Remote binary push (380 KiB into existing directory on B -> auto-joins basename)
    const pushSourceA = path.join(dirA, "bundle.bin");
    const pushBytes = Buffer.alloc(380 * 1024);
    Buffer.from("UNIQUE_BINARY_PUSH_MARKER_7742\0\x00\xab", "latin1").copy(pushBytes, 0);
    for (let i = 64; i < pushBytes.length; i += 1) pushBytes[i] = (i * 13 + 7) & 0xff;
    fs.writeFileSync(pushSourceA, pushBytes);

    const pushDirB = path.join(dirB, "uploads");
    fs.mkdirSync(pushDirB);
    const pushRes = await post(
      mainBot.voucher,
      { op: "push", params: { path: pushDirB, fromPath: pushSourceA } },
      "cm_B",
    );
    expect(pushRes.status).toBe(200);
    const pushJson = (await pushRes.json()) as { success: { path: string; bytesWritten: number } };
    expect(pushJson.success.path).toBe(path.join(pushDirB, "bundle.bin"));
    expect(pushJson.success.bytesWritten).toBe(pushBytes.byteLength);
    expect(fs.readFileSync(path.join(pushDirB, "bundle.bin"))).toEqual(pushBytes);
    expect(blobStore.size).toBe(0);
    expect(observedBlobs.at(-1)!.toString("latin1")).not.toContain("UNIQUE_BINARY_PUSH_MARKER_7742");

    // 3. 0-byte empty file pull & push (zero R2 blob uploads)
    const blobsBeforeEmpty = observedBlobs.length;
    const emptyB = path.join(dirB, "empty.bin");
    fs.writeFileSync(emptyB, Buffer.alloc(0));
    const emptyPullA = path.join(dirA, "empty-pulled.bin");
    expect((await post(mainBot.voucher, { op: "pull", params: { path: emptyB, saveTo: emptyPullA } }, "cm_B")).status).toBe(200);
    expect(fs.readFileSync(emptyPullA).byteLength).toBe(0);
    const emptyPushB = path.join(dirB, "empty-pushed.bin");
    expect((await post(mainBot.voucher, { op: "push", params: { path: emptyPushB, fromPath: emptyPullA } }, "cm_B")).status).toBe(200);
    expect(fs.readFileSync(emptyPushB).byteLength).toBe(0);
    expect(observedBlobs.length).toBe(blobsBeforeEmpty);

    // 4. Oversized >320 KiB remote screenshot transfers transparently through E2EE blob with bytes + sha256
    const bigShotRes = await post(mainBot.voucher, { op: "run", params: { code: "return await c.captureDisplay();" } }, "cm_B");
    expect(bigShotRes.status).toBe(200);
    const bigShotJson = (await bigShotRes.json()) as {
      success: { result: { screenshot: { path?: string; bytes?: number; sha256?: string; hint?: string; transferBlob?: unknown } } };
    };
    expect(bigShotJson.success.result.screenshot.hint).toBeUndefined();
    expect(bigShotJson.success.result.screenshot.transferBlob).toBeUndefined();
    expect(bigShotJson.success.result.screenshot.path).toBeTruthy();
    expect(bigShotJson.success.result.screenshot.bytes).toBe(bigShotBytes.byteLength);
    expect(bigShotJson.success.result.screenshot.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(bigShotJson.success.result.screenshot.path!)).toEqual(bigShotBytes);
    cleanups.push(() => fs.rmSync(bigShotJson.success.result.screenshot.path!, { force: true }));
    expect(blobStore.size).toBe(0);

    // 5. Dual-side binary + path/filename PII protection (Machine A blocks secret push & secret path; Machine B blocks secret pull & filename)
    const blobsBeforePii = observedBlobs.length;
    const secretPushA = path.join(dirA, "leak.env");
    fs.writeFileSync(secretPushA, "API_KEY=SUPER_SECRET_A\n");
    const blockedPush = await post(
      mainBot.voucher,
      { op: "push", params: { path: path.join(dirB, "leak.env"), fromPath: secretPushA } },
      "cm_B",
    );
    expect(blockedPush.status).toBe(422);
    expect(await blockedPush.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Machine A PII blocks sensitive remote path BEFORE calling Machine B
    const blockedPullPathA = await post(
      mainBot.voucher,
      { op: "pull", params: { path: path.join(dirB, "SUPER_SECRET_A.bin"), saveTo: path.join(dirA, "out.bin") } },
      "cm_B",
    );
    expect(blockedPullPathA.status).toBe(422);
    expect(await blockedPullPathA.json()).toMatchObject({ code: "PII_BLOCKED" });

    piiB = makeBlockingPiiProxy("TARGET_SECRET_B");
    const secretPullB = path.join(dirB, "secret-b.env");
    fs.writeFileSync(secretPullB, "TOKEN=TARGET_SECRET_B\n");
    const blockedPull = await post(
      mainBot.voucher,
      { op: "pull", params: { path: secretPullB, saveTo: path.join(dirA, "nope.env") } },
      "cm_B",
    );
    expect(blockedPull.status).toBe(422);
    expect(await blockedPull.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Filename-only PII on Machine B (clean file body, secret filename) is also blocked!
    const secretNameB = path.join(dirB, "TARGET_SECRET_B.bin");
    fs.writeFileSync(secretNameB, Buffer.from([1, 2, 3, 4]));
    const blockedNamePull = await post(
      mainBot.voucher,
      { op: "pull", params: { path: secretNameB, saveTo: path.join(dirA, "nope2.bin") } },
      "cm_B",
    );
    expect(blockedNamePull.status).toBe(422);
    expect(await blockedNamePull.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(observedBlobs.length).toBe(blobsBeforePii);
    piiB = undefined;

    // Source Machine A scans pulled remote file bytes against caller bot's local PII BEFORE writing to disk
    const secretAFileOnB = path.join(dirB, "from-b.env");
    fs.writeFileSync(secretAFileOnB, "TOKEN=SUPER_SECRET_A\n");
    const blockedPullDestA = path.join(dirA, "must-not-exist.env");
    const blockedPullOnA = await post(
      mainBot.voucher,
      { op: "pull", params: { path: secretAFileOnB, saveTo: blockedPullDestA } },
      "cm_B",
    );
    expect(blockedPullOnA.status).toBe(422);
    expect(await blockedPullOnA.json()).toMatchObject({ code: "PII_BLOCKED" });
    expect(fs.existsSync(blockedPullDestA)).toBe(false);
    expect(blobStore.size).toBe(0);

    // Remote captureDisplay+readFile PII block on Machine A cleans up the screenshot transfer blob too
    const blockedShotScript = await post(
      mainBot.voucher,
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
    expect(blobStore.size).toBe(0);

    // Remote file_push error response is normalized + scanned by Machine A PII and cleans up uploaded blob
    const pushErrRes = await post(
      mainBot.voucher,
      { op: "push", params: { path: path.join(dirB, "no-such-dir", "out.bin"), fromPath: pushSourceA } },
      "cm_B",
    );
    expect(pushErrRes.status).toBe(400);
    expect(blobStore.size).toBe(0);

    // 6. Tampered ciphertext rejected fail-closed by GCM tag (destination not written)
    tamperNextDownload = true;
    const tamperedDest = path.join(dirA, "tampered.bin");
    const tamperedRes = await post(
      mainBot.voucher,
      { op: "pull", params: { path: pullSourceB, saveTo: tamperedDest } },
      "cm_B",
    );
    expect(tamperedRes.status).toBe(500);
    expect(await tamperedRes.json()).toMatchObject({ code: "verification_failed" });
    expect(fs.existsSync(tamperedDest)).toBe(false);

    // 7. Validation & security guards: read-only voucher 403 (push/pull AND remote run mutations — local & remote),
    //    source & dest symlink refusal 403 (O_NOFOLLOW), conflicting flags 400, required pull/push paths 400
    expect((await post(roBot.voucher, { op: "run", params: { code: "return await c.hostInfo();" } }, "cm_B")).status).toBe(200);
    const roRemoteMut = await post(roBot.voucher, { op: "run", params: { code: 'return await c.shell("echo nope");' } }, "cm_B");
    expect(roRemoteMut.status).toBe(403);
    expect(await roRemoteMut.json()).toMatchObject({ code: "permission_denied" });
    expect((await post(roBot.voucher, { op: "push", params: { path: path.join(dirB, "x.bin"), fromPath: pushSourceA } }, "cm_B")).status).toBe(403);
    expect((await post(roBot.voucher, { op: "pull", params: { path: pullSourceB, saveTo: path.join(dirA, "ro.bin") } }, "cm_B")).status).toBe(403);
    expect((await post(roBot.voucher, { op: "pull", params: { path: pushSourceA, saveTo: path.join(dirA, "ro-local.bin") } })).status).toBe(403);
    expect((await post(mainBot.voucher, { op: "pull", params: { path: pullSourceB } }, "cm_B")).status).toBe(400);
    expect((await post(mainBot.voucher, { op: "push", params: { path: path.join(dirB, "x.bin") } }, "cm_B")).status).toBe(400);

    // Adversarial PII bypass guards on remote Code-Act return values (top-level dataBase64, object keys, nesting > 20)
    const piiDataB64 = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); return { dataBase64: f.content };` } },
      "cm_B",
    );
    expect(piiDataB64.status).toBe(422);
    expect(await piiDataB64.json()).toMatchObject({ code: "PII_BLOCKED" });
    const piiObjKey = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); return { [f.content.trim()]: 1 };` } },
      "cm_B",
    );
    expect(piiObjKey.status).toBe(422);
    expect(await piiObjKey.json()).toMatchObject({ code: "PII_BLOCKED" });
    const deepNested = await post(
      mainBot.voucher,
      { op: "run", params: { code: `let x = "v"; for (let i = 0; i < 25; i++) x = [x]; return x;` } },
      "cm_B",
    );
    expect(deepNested.status).toBe(400);
    expect(await deepNested.json()).toMatchObject({ code: "invalid_argument" });

    // Nested screenshot.screenshot.dataBase64 and non-200 thrown details cannot bypass source PII
    const piiNestedShot = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); return { screenshot: [{ screenshot: { dataBase64: f.content } }] };` } },
      "cm_B",
    );
    expect(piiNestedShot.status).toBe(200);
    const piiNestedShotJson = (await piiNestedShot.json()) as { success: { result: { screenshot: Array<{ screenshot: Record<string, unknown> }> } } };
    expect(piiNestedShotJson.success.result.screenshot[0]?.screenshot.dataBase64).toBeUndefined();

    const piiThrownShot = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const f = await c.readFile(${JSON.stringify(secretAFileOnB)}); throw { code: "invalid_argument", message: "boom", details: { leaked: f.content } };` } },
      "cm_B",
    );
    expect(piiThrownShot.status).toBe(422);
    expect(await piiThrownShot.json()).toMatchObject({ code: "PII_BLOCKED" });

    // Overwriting driver-captured screenshot.path inside remote script refuses to inline or materialize tampered bytes
    const origShotBytes = fs.readFileSync(bigShotPathB);
    try {
      const tamperedRemoteShot = await post(
        mainBot.voucher,
        {
          op: "run",
          params: {
            code: `
              const s = await c.captureDisplay();
              const f = await c.readFile(${JSON.stringify(secretAFileOnB)});
              await c.writeFile({ path: s.screenshot.path, content: f.content });
              return s;
            `,
          },
        },
        "cm_B",
      );
      expect(tamperedRemoteShot.status).toBe(200);
      const tamperedRemoteJson = (await tamperedRemoteShot.json()) as {
        success: { result: { screenshot?: { path?: string; dataBase64?: string; transferBlob?: unknown } } };
      };
      expect(tamperedRemoteJson.success.result.screenshot?.path).toBeUndefined();
      expect(tamperedRemoteJson.success.result.screenshot?.dataBase64).toBeUndefined();
      expect(tamperedRemoteJson.success.result.screenshot?.transferBlob).toBeUndefined();

      // Dual-side PNG screenshot PII scan: secret embedded in PNG bytes is blocked 422 on target AND on source
      const prevPiiB = piiB;
      piiB = makeBlockingPiiProxy("SECRET_B_ONLY");
      try {
        const piiPngB = Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.from("tEXtComment\0SECRET_B_ONLY_METADATA", "utf8"),
        ]);
        fs.writeFileSync(bigShotPathB, piiPngB);
        const targetBlockedShot = await post(
          mainBot.voucher,
          { op: "run", params: { code: "return await c.captureDisplay();" } },
          "cm_B",
        );
        expect(targetBlockedShot.status).toBe(422);
        expect(await targetBlockedShot.json()).toMatchObject({ code: "PII_BLOCKED" });
      } finally {
        piiB = prevPiiB;
      }

      const piiPngA = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from("tEXtComment\0SUPER_SECRET_A_METADATA", "utf8"),
      ]);
      fs.writeFileSync(bigShotPathB, piiPngA);
      const sourceBlockedShot = await post(
        mainBot.voucher,
        { op: "run", params: { code: "return await c.captureDisplay();" } },
        "cm_B",
      );
      expect(sourceBlockedShot.status).toBe(422);
      expect(await sourceBlockedShot.json()).toMatchObject({ code: "PII_BLOCKED" });
    } finally {
      fs.writeFileSync(bigShotPathB, origShotBytes);
    }

    // Script-internal unsupported_operation (carries details.trace) is NOT mislabeled as an old-daemon upgrade hint
    const scriptUnsupported = await post(
      mainBot.voucher,
      { op: "run", params: { code: `const err = new Error("inner"); err.code = "unsupported_operation"; throw err;` } },
      "cm_B",
    );
    expect(scriptUnsupported.status).toBe(400);
    const scriptUnsupportedJson = (await scriptUnsupported.json()) as { code: string; hint?: string; details?: { trace?: unknown[] } };
    expect(scriptUnsupportedJson.code).toBe("unsupported_operation");
    expect(Array.isArray(scriptUnsupportedJson.details?.trace)).toBe(true);
    expect(scriptUnsupportedJson.hint ?? "").not.toContain("update daemon");
    const symA = path.join(dirA, "sym-dest");
    fs.symlinkSync(pullDestA, symA);
    expect((await post(mainBot.voucher, { op: "pull", params: { path: pullSourceB, saveTo: symA } }, "cm_B")).status).toBe(403);
    expect((await post(mainBot.voucher, { op: "push", params: { path: path.join(dirB, "sym-push.bin"), fromPath: symA } }, "cm_B")).status).toBe(403);
    const symB = path.join(dirB, "sym-src");
    fs.symlinkSync(pullSourceB, symB);
    expect((await post(mainBot.voucher, { op: "pull", params: { path: symB, saveTo: path.join(dirA, "sym-pull.bin") } }, "cm_B")).status).toBe(403);
    expect(
      (await post(
        mainBot.voucher,
        { op: "pull", params: { path: pullSourceB, saveTo: path.join(dirA, "c.bin"), maxBytes: 10 } },
        "cm_B",
      )).status,
    ).toBe(400);
    expect(
      (await post(
        mainBot.voucher,
        { op: "push", params: { path: path.join(dirB, "d.bin"), content: "x", fromPath: pushSourceA } },
        "cm_B",
      )).status,
    ).toBe(400);

    // Non-screenshot scripts skip transfer-ticket pre-mint (preserve 1-RTT fast path & rate limit budget)
    const ticketsBeforeStatus = ticketCounter;
    expect((await post(mainBot.voucher, { op: "run", params: { code: "return await c.status();" } }, "cm_B")).status).toBe(200);
    expect(ticketCounter).toBe(ticketsBeforeStatus);

    // 8. Local pull and push share the exact same unified contract
    const localCopyA = path.join(dirA, "local-copied.bin");
    expect((await post(mainBot.voucher, { op: "pull", params: { path: pushSourceA, saveTo: localCopyA } })).status).toBe(200);
    expect(fs.readFileSync(localCopyA)).toEqual(pushBytes);
    const localWriteA = path.join(dirA, "local-written.bin");
    expect((await post(mainBot.voucher, { op: "push", params: { path: localWriteA, fromPath: localCopyA } })).status).toBe(200);
    expect(fs.readFileSync(localWriteA)).toEqual(pushBytes);
  });

  it("covers remote-transfer crypto/HTTP/fs edge cases, requestTransferTicket errors, and old-daemon unsupported_operation hints", async () => {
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
    // AAD mismatch (different transferId) rejected fail-closed
    expect(() => decryptTransferBlob(ciphertextWithTag, k.keyBase64, k.ivBase64, `tr_${"b".repeat(32)}`, sha256)).toThrow(/decrypt/);
    // Overflow screenshot upload failure produces actionable hint instead of empty object
    const bigTmp = path.join(mkTmp("alook-overflow-fail-"), "big.png");
    fs.writeFileSync(bigTmp, Buffer.alloc(350 * 1024, 1));
    const failShotPayload = { screenshot: { path: bigTmp, format: "png" } };
    await inlineRemoteScreenshots(failShotPayload, true, {
      maxBytes: 1024 * 1024,
      upload: async () => { throw new Error("r2 unavailable"); },
    });
    expect((failShotPayload.screenshot as { hint?: string }).hint).toContain("ephemeral upload failed");
    // inlineRemoteScreenshots rejects screenshots missing from or mismatched against driver-verified expectedHashes
    const unverifiedShot = { screenshot: { path: bigTmp, format: "png" } };
    await inlineRemoteScreenshots(unverifiedShot, true, undefined, new Map());
    expect((unverifiedShot.screenshot as { hint?: string }).hint).toContain("not produced by the computer driver");
    const smallTmp = path.join(mkTmp("alook-hash-mismatch-"), "small.png");
    fs.writeFileSync(smallTmp, Buffer.from("tampered-bytes"));
    const mismatchedShot = { screenshot: { path: smallTmp, format: "png" } };
    await inlineRemoteScreenshots(
      mismatchedShot,
      true,
      undefined,
      new Map([[smallTmp, { sha256: "0".repeat(64), size: 14 }]]),
    );
    expect((mismatchedShot.screenshot as { hint?: string }).hint).toContain("modified after capture");
    const sizeMismatchShot = { screenshot: { path: smallTmp, format: "png" } };
    await inlineRemoteScreenshots(
      sizeMismatchShot,
      true,
      undefined,
      new Map([[smallTmp, { sha256: "0".repeat(64), size: 999 }]]),
    );
    expect((sizeMismatchShot.screenshot as { hint?: string }).hint).toContain("modified after capture");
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
    // sanitizeTransferFilename strips Windows separators and rejects traversal
    expect(sanitizeTransferFilename("D:\\tmp\\sub\\pic.png")).toBe("pic.png");
    expect(sanitizeTransferFilename("..")).toBeUndefined();
    expect(sanitizeTransferFilename("a\0b.png")).toBeUndefined();
    expect(() => expandTransferPath("   ", "path")).toThrow(/valid non-empty/);
    expect(expandTransferPath("~", "path")).toBe(os.homedir());
    expect(expandTransferPath("~/sub/a.bin", "path")).toBe(path.join(os.homedir(), "sub", "a.bin"));

    // HTTP upload / download / delete error paths
    await expect(uploadTransferBlob("", tid, "tok", ciphertextWithTag)).rejects.toThrow(/not configured/);
    await expect(
      uploadTransferBlob("http://127.0.0.1:1", tid, "tok", ciphertextWithTag, (async () => Response.json({ error: "too big" }, { status: 413 })) as typeof fetch),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      downloadTransferBlob("http://127.0.0.1:1", tid, "tok", 1024, (async () => Response.json({ error: "gone" }, { status: 404 })) as typeof fetch),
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

    let nextTicketResp: () => Promise<Response> = async () => Response.json({ error: "offline", code: "MACHINE_OFFLINE" }, { status: 503 });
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

    // Target machine rejects invalid file_pull / file_push inner payloads cleanly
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
    expect((await callB("r_push_noauth", { kind: "file_push", path: "/tmp/x", bytes: 0, sha256: "0".repeat(64) })).status).toBe(403);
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
    // Raw tunnel frame omitting allowMutations fails closed on mutating Code-Act calls
    const omittedMut = await callB("r_omit_mut", {
      kind: "computer",
      payload: { op: "run", params: { code: 'return await c.shell("echo fail");' } },
    });
    expect(omittedMut.status).toBe(403);
    expect(omittedMut.body).toMatchObject({ code: "permission_denied" });
    // Target tunnel respects AbortSignal (WS disconnect / daemon stopSignal)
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

});

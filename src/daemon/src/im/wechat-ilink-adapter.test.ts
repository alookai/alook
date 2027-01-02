import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonImTriggerConfig, ImStatusFrame } from "../server/contract.js";
import { WeChatIlinkAdapter } from "./wechat-ilink-adapter.js";
import { runWeChatQrLogin } from "./wechat-ilink-auth.js";
import { downloadInboundMediaItems, uploadOutboundMediaToCdn } from "./wechat-ilink-media.js";
import {
  isAllowedInboundMediaUrl,
  isAllowedUploadUrl,
  sanitizeRedirectBaseUrl,
  sanitizeWeChatBaseUrl,
} from "./wechat-ilink-protocol.js";
import {
  loadWeChatState,
  saveWeChatState,
  wechatMediaDirPath,
  wechatStateDirPath,
  wechatStateFilePath,
} from "./wechat-ilink-state.js";
import { DEFAULT_ILINK_BASE_URL, DEFAULT_ILINK_CDN_BASE_URL } from "./wechat-ilink-types.js";

function makeTrigger(overrides: Partial<DaemonImTriggerConfig> = {}): DaemonImTriggerConfig {
  return {
    triggerId: "trig_wx_1",
    botId: "bot_1",
    provider: "wechat",
    enabled: true,
    accessPolicy: "allowlist",
    allowedSenders: ["owner_1"],
    ...overrides,
  } as DaemonImTriggerConfig;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "alook-wechat-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WeChatIlinkAdapter abort & expiration guards", () => {
  it("ignores stale getupdates -14 and cursor writes when stop(true) aborts during res.json()", async () => {
    const stateRootDir = makeTempDir();
    const trigger = makeTrigger();
    const jsonGate = deferred<unknown>();
    const statuses: ImStatusFrame[] = [];
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: () => jsonGate.promise,
    })) as unknown as typeof fetch;

    const adapter = new WeChatIlinkAdapter(stateRootDir, trigger, {
      fetchImpl,
      onInboundMessage: vi.fn(async () => {}),
      onBlockedMessage: vi.fn(async () => {}),
      onStatus: (frame) => statuses.push(frame),
    });

    // Seed an active token so start() launches the poll loop.
    (adapter as unknown as { state: { token: string; cursor: string }; saveState: () => void }).state.token = "tok_old";
    (adapter as unknown as { saveState: () => void }).saveState();
    const statePath = wechatStateFilePath(stateRootDir, trigger.botId, trigger.triggerId);
    expect(existsSync(statePath)).toBe(true);

    adapter.start();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    // Stop and delete local state while res.json() is still pending.
    adapter.stop(true);
    expect(existsSync(statePath)).toBe(false);

    // Resolve stale response with session-expired -14; must NOT emit session_expired or recreate state.
    jsonGate.resolve({ errcode: -14, errmsg: "expired", get_updates_buf: "stale_cursor" });
    await new Promise((r) => setTimeout(r, 20));

    expect(statuses.map((s) => s.status)).toEqual(["connected"]);
    expect(existsSync(statePath)).toBe(false);
  });

  it("ignores stale getupdates cursor persistence and media writes when stop(true) aborts during media download", async () => {
    const stateRootDir = makeTempDir();
    const trigger = makeTrigger();
    const mediaGate = deferred<Response>();
    let observedSignal: AbortSignal | undefined;
    const onInbound = vi.fn(async () => {});
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("/getupdates")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ret: 0,
            get_updates_buf: "cursor_after_download",
            msgs: [
              {
                message_id: 42,
                message_type: 1,
                from_user_id: "owner_1",
                context_token: "ctx_1",
                item_list: [
                  {
                    type: 2,
                    image_item: {
                      media: { encrypt_query_param: "enc_1" },
                    },
                  },
                ],
              },
            ],
          }),
        } as Response;
      }
      observedSignal = init?.signal ?? undefined;
      return mediaGate.promise;
    }) as unknown as typeof fetch;

    const adapter = new WeChatIlinkAdapter(stateRootDir, trigger, {
      fetchImpl,
      onInboundMessage: onInbound,
      onBlockedMessage: vi.fn(async () => {}),
      onStatus: vi.fn(),
    });
    (adapter as unknown as { state: { token: string }; saveState: () => void }).state.token = "tok_1";
    (adapter as unknown as { saveState: () => void }).saveState();
    const statePath = wechatStateFilePath(stateRootDir, trigger.botId, trigger.triggerId);
    const mediaDir = wechatMediaDirPath(stateRootDir, trigger.botId, trigger.triggerId);

    adapter.start();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    adapter.stop(true);
    expect(observedSignal?.aborted).toBe(true);
    expect(existsSync(statePath)).toBe(false);
    expect(existsSync(mediaDir)).toBe(false);

    // Even if a custom fetch ignores signal and resolves with bytes, aborted loop must not write disk or deliver.
    mediaGate.resolve(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));
    await new Promise((r) => setTimeout(r, 20));

    expect(onInbound).not.toHaveBeenCalled();
    expect(existsSync(mediaDir)).toBe(false);
    expect(existsSync(statePath)).toBe(false);
  });

  it("ignores stale QR confirmed response when aborted during res.json()", async () => {
    const statusJsonGate = deferred<unknown>();
    const onStatus = vi.fn();
    const saveState = vi.fn();
    const onConfirmed = vi.fn();
    const onFinished = vi.fn();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ qrcode: "qr_1", qrcode_img_content: "https://wx.test/qr" }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: () => statusJsonGate.promise,
      };
    }) as unknown as typeof fetch;

    const abort = new AbortController();
    const state = {
      version: 1 as const,
      baseUrl: "https://ilinkai.weixin.qq.com",
      token: null,
      accountId: null,
      ownerUserId: null,
      cursor: "old",
      replyRefs: {},
    };
    await runWeChatQrLogin(
      {
        getConfig: () => makeTrigger(),
        state,
        isStopped: () => false,
        fetchImpl,
        qrPollIntervalMs: 10,
        logger: null,
        onStatus,
        saveState,
        onConfirmed,
        onFinished,
      },
      "req_1",
      abort.signal,
    );
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    abort.abort();
    statusJsonGate.resolve({ status: "confirmed", bot_token: "stale_tok" });
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));

    expect(state.token).toBeNull();
    expect(saveState).not.toHaveBeenCalled();
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenCalledTimes(1); // only the initial "pending"
  });

  it("clears pollAbort in finally if poll loop throws synchronously so ensurePollLoop is not wedged", async () => {
    const stateRootDir = makeTempDir();
    let throwFirst = true;
    const logger = {
      debug: vi.fn(),
      info: vi.fn(() => {
        if (throwFirst) {
          throwFirst = false;
          throw new Error("boom before try");
        }
      }),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const fetchImpl = vi.fn(
      () => new Promise<Response>(() => {}),
    ) as unknown as typeof fetch;

    const adapter = new WeChatIlinkAdapter(stateRootDir, makeTrigger(), {
      fetchImpl,
      logger,
      onInboundMessage: vi.fn(async () => {}),
      onBlockedMessage: vi.fn(async () => {}),
      onStatus: vi.fn(),
    });
    (adapter as unknown as { state: { token: string } }).state.token = "tok_1";

    adapter.start();
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(1));

    // Updating config calls ensurePollLoop() — must recover and invoke fetchImpl.
    adapter.updateConfig(makeTrigger());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    adapter.stop();
  });

  it("handles ret -14 as bot session expired and stale-session -2 as per-peer 409 in uploadOutboundMediaToCdn", async () => {
    const expiredSpy = vi.fn();
    const expiredResult = await uploadOutboundMediaToCdn(
      {
        state: {
          version: 1,
          baseUrl: "https://ilinkai.weixin.qq.com",
          token: "tok_1",
          accountId: "acc_1",
          ownerUserId: "owner_1",
          cursor: "",
          replyRefs: {},
        },
        cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
        fetchImpl: vi.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => ({ ret: -14, errmsg: "session expired" }),
        })) as unknown as typeof fetch,
        onSessionExpired: expiredSpy,
      },
      { peerUserId: "owner_1", contextToken: "ctx_1", updatedAtMs: Date.now() },
      {
        filename: "pic.png",
        contentType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
        size: 3,
      },
    );
    expect(expiredResult).toEqual({ ok: false, status: 409, error: "WeChat session expired" });
    expect(expiredSpy).toHaveBeenCalledTimes(1);

    const staleSpy = vi.fn();
    const staleResult = await uploadOutboundMediaToCdn(
      {
        state: {
          version: 1,
          baseUrl: "https://ilinkai.weixin.qq.com",
          token: "tok_1",
          accountId: "acc_1",
          ownerUserId: "owner_1",
          cursor: "",
          replyRefs: {},
        },
        cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
        fetchImpl: vi.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => ({ errcode: -2, errmsg: "prepare failed" }),
        })) as unknown as typeof fetch,
        onSessionExpired: staleSpy,
      },
      { peerUserId: "owner_1", contextToken: "ctx_1", updatedAtMs: Date.now() },
      {
        filename: "pic.png",
        contentType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
        size: 3,
      },
    );
    expect(staleResult).toEqual({ ok: false, status: 409, error: "prepare failed" });
    expect(staleSpy).not.toHaveBeenCalled();
  });

  it("does not emit getupdates started log when stop() runs immediately after start()", async () => {
    const stateRootDir = makeTempDir();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const adapter = new WeChatIlinkAdapter(stateRootDir, makeTrigger(), {
      fetchImpl,
      logger,
      onInboundMessage: vi.fn(async () => {}),
      onBlockedMessage: vi.fn(async () => {}),
      onStatus: vi.fn(),
    });
    (adapter as unknown as { state: { token: string } }).state.token = "tok_1";

    adapter.start();
    adapter.stop();
    await new Promise((r) => setTimeout(r, 15));

    expect(logger.info).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("catches unexpected errors thrown inside detached pollWeChatQrStatus without unhandled rejection", async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ qrcode: "qr_1", qrcode_img_content: "https://wx.test/qr" }),
    })) as unknown as typeof fetch;
    const abort = new AbortController();
    let getConfigCalls = 0;

    await runWeChatQrLogin(
      {
        getConfig: () => {
          getConfigCalls += 1;
          if (getConfigCalls >= 2) {
            throw new Error("config getter boom");
          }
          return makeTrigger();
        },
        state: {
          version: 1,
          baseUrl: "https://ilinkai.weixin.qq.com",
          token: null,
          accountId: null,
          ownerUserId: null,
          cursor: "",
          replyRefs: {},
        },
        isStopped: () => false,
        fetchImpl,
        qrPollIntervalMs: 10,
        logger,
        onStatus: vi.fn(),
        saveState: vi.fn(),
        onConfirmed: vi.fn(),
      },
      "req_boom",
      abort.signal,
    );

    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith(
        "wechat qr status poll exited with error",
        expect.objectContaining({ err: "config getter boom" }),
      ),
    );
  });

  it("enforces https-only WeChat host allowlists and redirect:manual across auth, state, and media (RedTeam #13)", async () => {
    expect(sanitizeRedirectBaseUrl("ilinkai.weixin.qq.com")).toBe("https://ilinkai.weixin.qq.com");
    expect(sanitizeRedirectBaseUrl("https://sh.ilinkai.weixin.qq.com/")).toBe("https://sh.ilinkai.weixin.qq.com");
    expect(sanitizeRedirectBaseUrl("http://ilinkai.weixin.qq.com")).toBeNull();
    expect(sanitizeRedirectBaseUrl("evil.example")).toBeNull();
    expect(sanitizeRedirectBaseUrl("weixin.qq.com.evil.example")).toBeNull();
    expect(sanitizeRedirectBaseUrl("169.254.169.254")).toBeNull();

    expect(sanitizeWeChatBaseUrl("https://ilinkai.weixin.qq.com")).toBe("https://ilinkai.weixin.qq.com");
    expect(sanitizeWeChatBaseUrl("http://ilinkai.weixin.qq.com")).toBeNull();
    expect(sanitizeWeChatBaseUrl("https://user:pass@ilinkai.weixin.qq.com")).toBeNull();
    expect(sanitizeWeChatBaseUrl("https://ilinkai.weixin.qq.com:8443")).toBeNull();
    expect(sanitizeWeChatBaseUrl("https://evil.example")).toBeNull();

    expect(isAllowedUploadUrl("https://novac2c.cdn.weixin.qq.com/upload?x=1", DEFAULT_ILINK_CDN_BASE_URL)).toBe(true);
    expect(isAllowedUploadUrl("https://evil.example/upload", DEFAULT_ILINK_CDN_BASE_URL)).toBe(false);
    expect(isAllowedUploadUrl("http://novac2c.cdn.weixin.qq.com/upload", DEFAULT_ILINK_CDN_BASE_URL)).toBe(false);

    expect(isAllowedInboundMediaUrl("https://mmbiz.qpic.cn/img.jpg", DEFAULT_ILINK_CDN_BASE_URL)).toBe(true);
    expect(isAllowedInboundMediaUrl("http://mmbiz.qpic.cn/img.jpg", DEFAULT_ILINK_CDN_BASE_URL)).toBe(false);
    expect(isAllowedInboundMediaUrl("https://169.254.169.254/latest", DEFAULT_ILINK_CDN_BASE_URL)).toBe(false);

    const dir = makeTempDir();
    const stateFile = join(dir, "wechat.json");
    writeFileSync(stateFile, JSON.stringify({ version: 1, baseUrl: "http://169.254.169.254" }));
    expect(loadWeChatState(stateFile).baseUrl).toBe(DEFAULT_ILINK_BASE_URL);

    const observedInits: Array<RequestInit | undefined> = [];
    let callIdx = 0;
    const authFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      observedInits.push(init);
      callIdx += 1;
      if (callIdx === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ qrcode: "qr_sec", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr" }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "confirmed", bot_token: "tok_sec", baseurl: "http://evil.example" }),
      };
    }) as unknown as typeof fetch;

    const state = {
      version: 1 as const,
      baseUrl: DEFAULT_ILINK_BASE_URL,
      token: null as string | null,
      accountId: null as string | null,
      ownerUserId: null as string | null,
      cursor: "",
      replyRefs: {},
    };
    const confirmed = deferred<void>();
    await runWeChatQrLogin(
      {
        getConfig: () => makeTrigger(),
        state,
        isStopped: () => false,
        fetchImpl: authFetch,
        qrPollIntervalMs: 5,
        logger: null,
        onStatus: vi.fn(),
        saveState: vi.fn(),
        onConfirmed: () => confirmed.resolve(),
      },
      "req_sec",
      new AbortController().signal,
    );
    await confirmed.promise;
    expect(state.baseUrl).toBe(DEFAULT_ILINK_BASE_URL);
    expect(observedInits.length).toBeGreaterThanOrEqual(2);
    for (const init of observedInits) {
      expect(init?.redirect).toBe("manual");
    }

    const mediaInits: Array<RequestInit | undefined> = [];
    const mediaFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      mediaInits.push(init);
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as unknown as typeof fetch;
    await downloadInboundMediaItems(
      {
        triggerId: "trig_1",
        cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
        mediaDir: join(dir, "media"),
        fetchImpl: mediaFetch,
        logger: null,
      },
      [{ type: 2, image_item: { media: { full_url: "https://mmbiz.qpic.cn/a.jpg" } } }],
    );
    expect(mediaInits[0]?.redirect).toBe("manual");
  });

  it("handles QR start errors, redirected scan hosts, and expired status cleanly", async () => {
    const statuses: string[] = [];
    const errFinished = vi.fn();
    await runWeChatQrLogin(
      {
        getConfig: () => makeTrigger(),
        state: { version: 1, baseUrl: DEFAULT_ILINK_BASE_URL, token: null, accountId: null, ownerUserId: null, cursor: "", replyRefs: {} },
        isStopped: () => false,
        fetchImpl: vi.fn(async () => ({ ok: false, status: 502, json: async () => ({ errmsg: "gateway err" }) })) as unknown as typeof fetch,
        qrPollIntervalMs: 5,
        logger: null,
        onStatus: (frame) => statuses.push(frame.status),
        saveState: vi.fn(),
        onConfirmed: vi.fn(),
        onFinished: errFinished,
      },
      "req_err",
      new AbortController().signal,
    );
    expect(statuses).toEqual(["error"]);
    expect(errFinished).toHaveBeenCalledTimes(1);

    statuses.length = 0;
    const done = deferred<void>();
    const requestedUrls: string[] = [];
    let pollStep = 0;
    await runWeChatQrLogin(
      {
        getConfig: () => makeTrigger(),
        state: { version: 1, baseUrl: DEFAULT_ILINK_BASE_URL, token: null, accountId: null, ownerUserId: null, cursor: "", replyRefs: {} },
        isStopped: () => false,
        fetchImpl: vi.fn(async (url: string | URL | Request) => {
          const s = String(url);
          requestedUrls.push(s);
          if (s.includes("get_bot_qrcode")) {
            return { ok: true, status: 200, json: async () => ({ qrcode: "qr_2", qrcode_img_content: "https://wx.test/qr2" }) };
          }
          pollStep += 1;
          if (pollStep === 1) return { ok: true, status: 200, json: async () => ({ status: "scaned_but_redirect", redirect_host: "sh.ilinkai.weixin.qq.com" }) };
          return { ok: true, status: 200, json: async () => ({ status: "expired" }) };
        }) as unknown as typeof fetch,
        qrPollIntervalMs: 5,
        logger: null,
        onStatus: (frame) => statuses.push(frame.status),
        saveState: vi.fn(),
        onConfirmed: vi.fn(),
        onFinished: () => done.resolve(),
      },
      "req_redir",
      new AbortController().signal,
    );
    await done.promise;
    expect(statuses).toEqual(["pending", "scanned", "expired"]);
    expect(requestedUrls.some((u) => u.startsWith("https://sh.ilinkai.weixin.qq.com/"))).toBe(true);
  });

  it("bound-parallelizes WeChat inbound downloads with 1 prune per batch, and pipelines outbound CDN uploads preserving exact send order & single session-expired callback", async () => {
    const { sendWeChatMessage } = await import("./wechat-ilink-outbound.js");
    const { readdirSync, writeFileSync } = await import("node:fs");
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const makeOutboundCtx = (fetchImpl: typeof fetch, onSessionExpired = vi.fn()) => ({
      getConfig: () => makeTrigger({ allowedSenders: ["owner_1", "peer_1"] }),
      state: {
        version: 1 as const,
        baseUrl: DEFAULT_ILINK_BASE_URL,
        token: "tok_1",
        accountId: null,
        ownerUserId: null,
        cursor: "",
        replyRefs: { wx_1: { peerUserId: "peer_1", contextToken: "ctx_1", updatedAtMs: Date.now() } },
      },
      fetchImpl,
      cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
      logger: null,
      onSessionExpired,
    });

    // 1. Inbound media: parallel download + streaming ordered write + 1 prune per batch + abort guard
    const mediaDir = join(makeTempDir(), "wx-media");
    let dlActive = 0;
    let dlPeak = 0;
    const downloaded = await downloadInboundMediaItems(
      {
        triggerId: "tr_1",
        cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
        mediaDir,
        logger: null,
        fetchImpl: vi.fn(async (url: string | URL | Request) => {
          const s = String(url);
          dlActive += 1;
          dlPeak = Math.max(dlPeak, dlActive);
          await delay(s.includes("p0") ? 30 : s.includes("p1") ? 5 : 10);
          dlActive -= 1;
          if (s.includes("p1")) return new Response("err", { status: 500 });
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }) as unknown as typeof fetch,
      },
      [
        { type: 4, file_item: { file_name: "first.txt", media: { encrypt_query_param: "p0" } } },
        { type: 4, file_item: { file_name: "fail.txt", media: { encrypt_query_param: "p1" } } },
        { type: 4, file_item: { file_name: "third.txt", media: { encrypt_query_param: "p2" } } },
      ],
    );
    expect(dlPeak).toBeGreaterThan(1);
    expect(downloaded.map((d) => d.filename)).toEqual(["first.txt", "third.txt"]);
    expect(readdirSync(mediaDir)).toHaveLength(2);
    const abortedAc = new AbortController();
    abortedAc.abort();
    expect(await downloadInboundMediaItems({
      triggerId: "tr_ab", cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL, mediaDir, logger: null,
      signal: abortedAc.signal, fetchImpl: vi.fn() as unknown as typeof fetch,
    }, [{ type: 4, file_item: { file_name: "a.txt", media: { encrypt_query_param: "p0" } } }])).toEqual([]);

    // 2. Outbound media: parallel uploads overlap while sendmessage posts in exact [text, a, b, c] order
    const sentOrder: string[] = [];
    let upActive = 0;
    let upPeak = 0;
    const outFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/getuploadurl")) {
        upActive += 1;
        upPeak = Math.max(upPeak, upActive);
        const rawSize = JSON.parse(String(init?.body ?? "{}")).rawsize as number;
        await delay(rawSize === 1 ? 30 : rawSize === 2 ? 15 : 5);
        upActive -= 1;
        return Response.json({ ret: 0, upload_param: `up_${rawSize}` });
      }
      if (s.includes("/upload?")) {
        const param = new URL(s).searchParams.get("encrypted_query_param") ?? "";
        return new Response("ok", { status: 200, headers: { "x-encrypted-param": `enc_${param}` } });
      }
      const item = (JSON.parse(String(init?.body ?? "{}")).msg as { item_list: Array<Record<string, any>> }).item_list[0]!;
      sentOrder.push(item.text_item?.text ?? item.file_item?.file_name ?? "unknown");
      return Response.json({ ret: 0 });
    }) as unknown as typeof fetch;

    const sendRes = await sendWeChatMessage(makeOutboundCtx(outFetch), "wx_1", "hello", [
      { bytes: new Uint8Array(1), filename: "a.txt", contentType: "text/plain", size: 1 },
      { bytes: new Uint8Array(2), filename: "b.txt", contentType: "text/plain", size: 2 },
      { bytes: new Uint8Array(3), filename: "c.txt", contentType: "text/plain", size: 3 },
    ]);
    expect(sendRes.ok).toBe(true);
    expect(upPeak).toBeGreaterThan(1);
    expect(sentOrder).toEqual(["hello", "a.txt", "b.txt", "c.txt"]);

    // 3. Session expired (-14) across parallel uploads OR across upload #2 + send #1 fires onSessionExpired ONCE
    const onExpired = vi.fn();
    const expiredRes = await sendWeChatMessage(
      makeOutboundCtx(vi.fn(async () => Response.json({ errcode: -14, errmsg: "expired" })) as unknown as typeof fetch, onExpired),
      "wx_1",
      "",
      [
        { bytes: new Uint8Array(1), filename: "a.txt", contentType: "text/plain", size: 1 },
        { bytes: new Uint8Array(2), filename: "b.txt", contentType: "text/plain", size: 2 },
      ],
    );
    expect(expiredRes).toEqual({ ok: false, status: 409, error: "WeChat session expired" });
    expect(onExpired).toHaveBeenCalledTimes(1);

    const onExpiredCross = vi.fn();
    let releaseUpload2!: () => void;
    const upload2Gate = new Promise<void>((r) => { releaseUpload2 = r; });
    const crossFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/getuploadurl")) {
        const rawSize = JSON.parse(String(init?.body ?? "{}")).rawsize as number;
        if (rawSize === 1) return Response.json({ ret: 0, upload_param: "up_1" });
        await upload2Gate;
        return Response.json({ errcode: -14, errmsg: "upload-2-expired" });
      }
      if (s.includes("/upload?")) return new Response("ok", { status: 200, headers: { "x-encrypted-param": "enc_1" } });
      releaseUpload2();
      await delay(10);
      return Response.json({ errcode: -14, errmsg: "send-1-expired" });
    }) as unknown as typeof fetch;
    const crossRes = await sendWeChatMessage(makeOutboundCtx(crossFetch, onExpiredCross), "wx_1", "", [
      { bytes: new Uint8Array(1), filename: "a.txt", contentType: "text/plain", size: 1 },
      { bytes: new Uint8Array(2), filename: "b.txt", contentType: "text/plain", size: 2 },
    ]);
    expect(crossRes).toEqual({ ok: false, status: 409, error: "WeChat session expired" });
    expect(onExpiredCross).toHaveBeenCalledTimes(1);

    // 4. Inbound FS write failure is caught per-item (logs warn and returns [] instead of throwing out of delivery)
    const blockedMediaDir = join(makeTempDir(), "not-a-dir");
    writeFileSync(blockedMediaDir, "occupied");
    const warnLogs: string[] = [];
    const fsFailDownloaded = await downloadInboundMediaItems(
      {
        triggerId: "tr_fs",
        cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
        mediaDir: blockedMediaDir,
        logger: { debug: () => {}, info: () => {}, warn: (msg) => { warnLogs.push(msg); }, error: () => {} },
        fetchImpl: vi.fn(async () => new Response(new Uint8Array([9, 8, 7]), { status: 200 })) as unknown as typeof fetch,
      },
      [{ type: 4, file_item: { file_name: "a.txt", media: { encrypt_query_param: "p0" } } }],
    );
    expect(fsFailDownloaded).toEqual([]);
    expect(warnLogs).toContain("wechat inbound media download threw");
  });

  it("prunes revoked replyRefs on updateConfig, blocks outbound send, and closes media-download race", async () => {
    const { sendWeChatMessage } = await import("./wechat-ilink-outbound.js");
    const stateRootDir = makeTempDir();
    const anyoneCfg = makeTrigger({ accessPolicy: "anyone", allowedSenders: [] });
    const stateFile = wechatStateFilePath(stateRootDir, anyoneCfg.botId, anyoneCfg.triggerId);
    saveWeChatState(stateFile, wechatStateDirPath(stateRootDir, anyoneCfg.botId), {
      version: 1,
      baseUrl: DEFAULT_ILINK_BASE_URL,
      token: null,
      accountId: null,
      ownerUserId: "owner_1",
      cursor: "",
      replyRefs: {
        ext_wx_owner: { peerUserId: "owner_1", contextToken: "ctx_o", updatedAtMs: Date.now() },
        ext_wx_stranger: { peerUserId: "stranger_1", contextToken: "ctx_s", updatedAtMs: Date.now() },
      },
    });
    const mediaGate = deferred<Response>();
    const onInbound = vi.fn(async () => {});
    let getUpdatesCount = 0;
    const pollFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/getupdates")) {
        getUpdatesCount += 1;
        if (getUpdatesCount > 1) return new Promise<Response>(() => {});
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ret: 0,
            get_updates_buf: "c_race",
            msgs: [
              {
                message_id: 99,
                message_type: 1,
                from_user_id: "stranger_1",
                context_token: "ctx_race",
                item_list: [{ type: 2, image_item: { media: { encrypt_query_param: "enc_race" } } }],
              },
            ],
          }),
        } as Response;
      }
      return mediaGate.promise;
    }) as unknown as typeof fetch;

    const adapter = new WeChatIlinkAdapter(stateRootDir, anyoneCfg, {
      fetchImpl: pollFetch,
      onInboundMessage: onInbound,
      onBlockedMessage: vi.fn(async () => {}),
      onStatus: vi.fn(),
    });

    // Tightening policy prunes disallowed peer from memory and persisted state
    adapter.updateConfig(makeTrigger({ accessPolicy: "allowlist", allowedSenders: ["owner_1"] }));
    const loaded = loadWeChatState(stateFile);
    expect(Object.keys(loaded.replyRefs)).toEqual(["ext_wx_owner"]);

    // In-flight media download race: stranger accepted while anyone, policy tightened before download resolves
    saveWeChatState(stateFile, wechatStateDirPath(stateRootDir, anyoneCfg.botId), {
      version: 1,
      baseUrl: DEFAULT_ILINK_BASE_URL,
      token: "tok_race",
      accountId: null,
      ownerUserId: "owner_1",
      cursor: "",
      replyRefs: {},
    });
    const raceAdapter = new WeChatIlinkAdapter(stateRootDir, anyoneCfg, {
      fetchImpl: pollFetch,
      onInboundMessage: onInbound,
      onBlockedMessage: vi.fn(async () => {}),
      onStatus: vi.fn(),
    });
    raceAdapter.start();
    await vi.waitFor(() => expect(pollFetch).toHaveBeenCalledTimes(2));
    raceAdapter.updateConfig(makeTrigger({ accessPolicy: "allowlist", allowedSenders: ["owner_1"] }));
    mediaGate.resolve(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));
    await new Promise((r) => setTimeout(r, 25));
    raceAdapter.stop();
    expect(onInbound).not.toHaveBeenCalled();
    expect(Object.keys(loadWeChatState(stateFile).replyRefs)).toEqual([]);

    // Defense-in-depth: sendWeChatMessage re-checks policy and returns 403 without calling fetch
    const fetchSpy = vi.fn() as unknown as typeof fetch;
    const blocked = await sendWeChatMessage(
      {
        getConfig: () => makeTrigger({ accessPolicy: "allowlist", allowedSenders: ["owner_1"] }),
        state: {
          version: 1,
          baseUrl: DEFAULT_ILINK_BASE_URL,
          token: "tok_1",
          accountId: "acc_1",
          ownerUserId: "owner_1",
          cursor: "",
          replyRefs: {
            ext_wx_stale: { peerUserId: "stranger_1", contextToken: "ctx_s", updatedAtMs: Date.now() },
          },
        },
        cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
        fetchImpl: fetchSpy,
        onSessionExpired: vi.fn(),
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      },
      "ext_wx_stale",
      "secret",
    );
    expect(blocked).toEqual({
      ok: false,
      status: 403,
      error: "WeChat recipient is no longer allowed by access policy",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("continues remaining WeChat attachments on non-fatal upload/size/send errors, emits daemon.im send_attachment telemetry, aborts on fatal 401/403, and fails when 0 text + all attachments fail", async () => {
    const { sendWeChatMessage } = await import("./wechat-ilink-outbound.js");
    const makeCtx = (fetchImpl: typeof fetch, telemetry: unknown[] = [], onSessionExpired = vi.fn()) => ({
      getConfig: () => makeTrigger({ allowedSenders: ["owner_1", "peer_1"] }),
      state: {
        version: 1 as const,
        baseUrl: DEFAULT_ILINK_BASE_URL,
        token: "tok_1",
        accountId: "acc_1",
        ownerUserId: "owner_1",
        cursor: "",
        replyRefs: { wx_1: { peerUserId: "peer_1", contextToken: "ctx_1", updatedAtMs: Date.now() } },
      },
      fetchImpl,
      cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
      logger: null,
      onSessionExpired,
      onOpTelemetry: (ev: unknown) => {
        telemetry.push(ev);
      },
    });

    // 1. Partial success: att0 empty (413), att1 ok, att2 CDN timeout throw, att3 sendmessage 502
    const telemetry1: Array<Record<string, unknown>> = [];
    const sentItems1: string[] = [];
    const partialFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/getuploadurl")) {
        const rawSize = JSON.parse(String(init?.body ?? "{}")).rawsize as number;
        return Response.json({ ret: 0, upload_param: `up_${rawSize}` });
      }
      if (s.includes("/upload?")) {
        if (s.includes("up_2")) {
          throw new Error("request timed out at https://cdn.example/upload?encrypted_query_param=secret");
        }
        const encTag = s.includes("up_1") ? "1" : "3";
        return new Response("ok", {
          status: 200,
          headers: { "x-encrypted-param": `enc_${encTag}` },
        });
      }
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
        msg: { item_list: Array<Record<string, any>> };
      };
      const item = parsedBody.msg.item_list[0]!;
      if (item.file_item?.file_name === "sendfail.txt") {
        return new Response("upstream down", { status: 502 });
      }
      sentItems1.push(item.text_item?.text ?? item.file_item?.file_name ?? "other");
      return Response.json({ ret: 0 });
    }) as unknown as typeof fetch;

    const partialRes = await sendWeChatMessage(makeCtx(partialFetch, telemetry1), "wx_1", "Body text", [
      { bytes: new Uint8Array(0), filename: "empty.txt", contentType: "text/plain", size: 0 },
      { bytes: new Uint8Array(1), filename: "good.txt", contentType: "text/plain", size: 1 },
      { bytes: new Uint8Array(2), filename: "timeout.txt", contentType: "text/plain", size: 2 },
      { bytes: new Uint8Array(3), filename: "sendfail.txt", contentType: "text/plain", size: 3 },
    ]);
    expect(sentItems1).toEqual(["Body text", "good.txt"]);
    expect(partialRes).toMatchObject({
      ok: true,
      attachmentCount: 1,
      failedAttachments: [
        { index: 0, filename: "empty.txt", code: "file_too_large" },
        { index: 2, filename: "timeout.txt", code: "timeout", reason: "request timed out at [redacted-url]" },
        { index: 3, filename: "sendfail.txt", code: "send_failed", reason: "WeChat sendmessage failed (502)" },
      ],
    });
    // Telemetry emitted once per failed attachment on daemon.im / wechat / send_attachment with 0 PII
    expect(telemetry1).toEqual([
      {
        kind: "operation",
        name: "daemon.im",
        surface: "wechat",
        target: "send_attachment",
        outcome: "error",
        errorCode: "file_too_large",
      },
      {
        kind: "operation",
        name: "daemon.im",
        surface: "wechat",
        target: "send_attachment",
        outcome: "timeout",
        errorCode: "timeout",
      },
      {
        kind: "operation",
        name: "daemon.im",
        surface: "wechat",
        target: "send_attachment",
        outcome: "error",
        errorCode: "http_5xx",
      },
    ]);

    // 1b. Network throw during media sendmessage -> recorded as network_error without aborting text
    const telNet: Array<Record<string, unknown>> = [];
    const netSendFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/getuploadurl")) return Response.json({ ret: 0, upload_param: "up_net" });
      if (s.includes("/upload?")) {
        return new Response("ok", {
          status: 200,
          headers: { "x-encrypted-param": "enc_net" },
        });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        msg: { item_list: Array<{ type?: number }> };
      };
      if (parsed.msg.item_list[0]?.type === 1) return Response.json({ ret: 0 });
      throw new Error("socket network reset");
    }) as unknown as typeof fetch;
    const netRes = await sendWeChatMessage(makeCtx(netSendFetch, telNet), "wx_1", "Text ok", [
      { bytes: new Uint8Array([1]), filename: "net.txt", contentType: "text/plain", size: 1 },
    ]);
    expect(netRes).toMatchObject({
      ok: true,
      attachmentCount: 0,
      failedAttachments: [{ index: 0, filename: "net.txt", code: "network_error", reason: "socket network reset" }],
    });
    expect(telNet).toContainEqual({
      kind: "operation",
      name: "daemon.im",
      surface: "wechat",
      target: "send_attachment",
      outcome: "error",
      errorCode: "network_error",
    });

    // 2. 0-text + all attachments fail non-fatally -> returns ok: false (never ok: true)
    const allFailRes = await sendWeChatMessage(
      makeCtx(vi.fn(async () => new Response("err", { status: 502 })) as unknown as typeof fetch),
      "wx_1",
      "",
      [{ bytes: new Uint8Array([1, 2]), filename: "a.txt", contentType: "text/plain", size: 2 }],
    );
    expect(allFailRes).toEqual({
      ok: false,
      status: 502,
      error: "WeChat getuploadurl failed (502)",
    });

    // 3. Fatal 401 on getuploadurl, 403 on CDN, and 401 on media sendmessage abort immediately
    const telFatal: Array<Record<string, unknown>> = [];
    const fatal401 = await sendWeChatMessage(
      makeCtx(vi.fn(async () => new Response("unauth", { status: 401 })) as unknown as typeof fetch, telFatal),
      "wx_1",
      "",
      [
        { bytes: new Uint8Array([1]), filename: "a.txt", contentType: "text/plain", size: 1 },
        { bytes: new Uint8Array([2]), filename: "b.txt", contentType: "text/plain", size: 1 },
      ],
    );
    expect(fatal401).toEqual({ ok: false, status: 401, error: "WeChat getuploadurl failed (401)" });
    expect(telFatal).toContainEqual({
      kind: "operation",
      name: "daemon.im",
      surface: "wechat",
      target: "send_attachment",
      outcome: "error",
      errorCode: "auth_failed",
    });

    const fatalCdn403 = await sendWeChatMessage(
      makeCtx(
        vi.fn(async (url: string | URL | Request) =>
          String(url).includes("/getuploadurl")
            ? Response.json({ ret: 0, upload_param: "up_1" })
            : new Response("forbidden", { status: 403 }),
        ) as unknown as typeof fetch,
      ),
      "wx_1",
      "",
      [{ bytes: new Uint8Array([1]), filename: "a.txt", contentType: "text/plain", size: 1 }],
    );
    expect(fatalCdn403).toEqual({ ok: false, status: 403, error: "WeChat CDN upload failed (403)" });

    const fatalSend401 = await sendWeChatMessage(
      makeCtx(
        vi.fn(async (url: string | URL | Request) => {
          const s = String(url);
          if (s.includes("/getuploadurl")) return Response.json({ ret: 0, upload_param: "up_1" });
          if (s.includes("/upload?")) {
            return new Response("ok", {
              status: 200,
              headers: { "x-encrypted-param": "enc_1" },
            });
          }
          return new Response("unauth", { status: 401 });
        }) as unknown as typeof fetch,
      ),
      "wx_1",
      "",
      [{ bytes: new Uint8Array([1]), filename: "a.txt", contentType: "text/plain", size: 1 }],
    );
    expect(fatalSend401).toEqual({ ok: false, status: 401, error: "WeChat sendmessage failed (401)" });
  });

  it("prevents sessionExpired syncTriggers resurrection and trips breaker on 401/403/N-errors", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dir = makeTempDir();
    try {
      const cfg = makeTrigger({ enabled: true });
      saveWeChatState(
        wechatStateFilePath(dir, cfg.botId, cfg.triggerId),
        wechatStateDirPath(dir, cfg.botId),
        {
          version: 1,
          accountId: "wx_bot@im.bot",
          ownerUserId: "wx_owner",
          token: "tok_existing",
          baseUrl: DEFAULT_ILINK_BASE_URL,
          cursor: "",
          replyRefs: {},
        },
      );

      let pollCalls = 0;
      let mode: "503" | "ok_then_401" | "http403" = "503";
      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        const u = String(url);
        if (u.includes("/get_bot_qrcode")) {
          return Response.json({
            qrcode: "qr_reauth",
            qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/reauth",
          });
        }
        if (u.includes("/get_qrcode_status")) {
          return Response.json({
            status: "confirmed",
            bot_token: "tok_fresh",
            ilink_bot_id: "wx_bot@im.bot",
            ilink_user_id: "wx_owner",
            baseurl: DEFAULT_ILINK_BASE_URL,
          });
        }
        pollCalls += 1;
        if (mode === "503") return new Response("unavailable", { status: 503 });
        if (mode === "ok_then_401") {
          mode = "http403";
          if (pollCalls === 4) return Response.json({ ret: 0, msgs: [] });
        }
        if (pollCalls === 5) return new Response("unauthorized", { status: 401 });
        return new Response("forbidden", { status: 403 });
      }) as unknown as typeof fetch;

      const statuses: ImStatusFrame[] = [];
      const adapter = new WeChatIlinkAdapter(dir, cfg, {
        fetchImpl,
        pollIntervalMs: 10,
        backoffBaseMs: 2_000,
        maxPollBackoffMs: 15 * 60_000,
        pollCircuitBreakerThreshold: 3,
        random: () => 0.5,
        onStatus: (frame) => statuses.push(frame),
        onInboundMessage: async () => undefined,
        onBlockedMessage: async () => undefined,
      });

      adapter.start();
      // Fail #1 (0ms -> 2s), Fail #2 (2s -> 4s), Fail #3 (6s -> trips circuit with im_status error)
      await vi.advanceTimersByTimeAsync(0);
      expect(pollCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(pollCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(pollCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(pollCalls).toBe(3);
      expect(statuses.at(-1)).toMatchObject({ provider: "wechat", status: "error" });

      // Unchanged syncTriggers (updateConfig) MUST NOT restart tripped circuit!
      adapter.updateConfig(makeTrigger({ enabled: true }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pollCalls).toBe(3);

      // Pause -> Resume resets non-auth circuit; poll #4 succeeds -> connected ONCE; poll #5 hits 401.
      mode = "ok_then_401";
      adapter.updateConfig(makeTrigger({ enabled: false }));
      adapter.updateConfig(makeTrigger({ enabled: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(pollCalls).toBe(5);
      expect(statuses.map((s) => s.status)).toEqual([
        "connected",
        "error",
        "connected",
        "session_expired",
      ]);

      // Unchanged syncTriggers AND pause->resume MUST NOT resurrect sessionExpired!
      adapter.updateConfig(makeTrigger({ enabled: true }));
      adapter.updateConfig(makeTrigger({ enabled: false }));
      adapter.updateConfig(makeTrigger({ enabled: true }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pollCalls).toBe(5);

      // QR re-scan confirmation clears sessionExpired; poll #6 hits HTTP 403 -> auth-scoped circuit.
      await adapter.startQrLogin("req_reauth");
      await vi.advanceTimersByTimeAsync(20);
      expect(pollCalls).toBe(6);
      expect(statuses.at(-1)).toMatchObject({ provider: "wechat", status: "error" });

      // Auth-scoped 403 circuit survives pause->resume.
      adapter.updateConfig(makeTrigger({ enabled: false }));
      adapter.updateConfig(makeTrigger({ enabled: true }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pollCalls).toBe(6);

      adapter.stop();

      // Normal idle long-poll timeouts must NOT increment failure count or trip circuit breaker.
      let timeoutPolls = 0;
      const timeoutStatuses: ImStatusFrame[] = [];
      const timeoutFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
        timeoutPolls += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }) as unknown as typeof fetch;
      const idleAdapter = new WeChatIlinkAdapter(dir, makeTrigger({ enabled: true }), {
        fetchImpl: timeoutFetch,
        pollTimeoutMs: 5_000,
        pollCircuitBreakerThreshold: 2,
        onStatus: (frame) => timeoutStatuses.push(frame),
        onInboundMessage: async () => undefined,
        onBlockedMessage: async () => undefined,
      });
      idleAdapter.start();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(timeoutPolls).toBeGreaterThanOrEqual(4);
      expect(timeoutStatuses.filter((s) => s.status === "error")).toEqual([]);
      idleAdapter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("escalates backoff and trips circuit breaker on repeated onInboundMessage failures", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dir = makeTempDir();
    try {
      const cfg = makeTrigger({ enabled: true });
      saveWeChatState(
        wechatStateFilePath(dir, cfg.botId, cfg.triggerId),
        wechatStateDirPath(dir, cfg.botId),
        {
          version: 1,
          accountId: "wx_bot@im.bot",
          ownerUserId: "owner_1",
          token: "tok_delivery_fail",
          baseUrl: DEFAULT_ILINK_BASE_URL,
          cursor: "",
          replyRefs: {},
        },
      );

      let pollCalls = 0;
      const fetchImpl = vi.fn(async () => {
        pollCalls += 1;
        return Response.json({
          ret: 0,
          get_updates_buf: `cursor_${pollCalls}`,
          msgs: [
            {
              message_id: 941,
              from_user_id: "owner_1",
              message_type: 1,
              item_list: [{ type: 1, text_item: { text: "hello" } }],
            },
          ],
        });
      }) as unknown as typeof fetch;

      const statuses: ImStatusFrame[] = [];
      const adapter = new WeChatIlinkAdapter(dir, cfg, {
        fetchImpl,
        inboundRetryDelayMs: 10,
        backoffBaseMs: 2_000,
        maxPollBackoffMs: 15 * 60_000,
        pollCircuitBreakerThreshold: 3,
        random: () => 0.5,
        onStatus: (frame) => statuses.push(frame),
        onInboundMessage: async () => {
          throw new Error("session unavailable");
        },
        onBlockedMessage: async () => undefined,
      });

      adapter.start();
      // Batch #1: delivery fails after 10ms+20ms retries -> enters 2_000ms backoff.
      await vi.advanceTimersByTimeAsync(50);
      expect(pollCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(pollCalls).toBe(1);

      // Batch #2 fires at 2_000ms, fails delivery -> escalates backoff to 4_000ms (must NOT reset to 2s!).
      await vi.advanceTimersByTimeAsync(550);
      expect(pollCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(pollCalls).toBe(2);

      // Batch #3 fires at 4_000ms, fails delivery -> trips circuit breaker at threshold=3.
      await vi.advanceTimersByTimeAsync(550);
      expect(pollCalls).toBe(3);
      expect(statuses.map((s) => s.status)).toEqual(["connected", "error"]);

      // Circuit stays open: no further polls.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pollCalls).toBe(3);
      adapter.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

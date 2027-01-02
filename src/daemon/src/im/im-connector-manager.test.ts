import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonImDeliveryReport, ImStatusFrame } from "../server/contract.js";
import { ImConnectorManager } from "./im-connector-manager.js";
import { EmailStore } from "./email/email-store.js";
import { WakeCooldownController } from "../daemon/wake-cooldown.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import {
  WeChatIlinkAdapter,
  decryptIlinkMedia,
  encryptIlinkMedia,
  parseIlinkAesKey,
} from "./wechat-ilink-adapter.js";

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const makeTextMsg = (id: string, from: string, ctx: string, text: string, ts = 1764330000000) => ({
  message_id: id,
  from_user_id: from,
  message_type: 1,
  context_token: ctx,
  create_time_ms: ts,
  item_list: [{ type: 1, text_item: { text } }],
});

const makeTrigger = (overrides: {
  triggerId: string;
  botId?: string;
  provider?: "wechat" | "gmail";
  name?: string;
  accessPolicy?: "allowlist" | "anyone";
  allowedSenders?: string[];
  instruction?: string;
}) => ({
  botId: "bot_1",
  provider: "wechat" as const,
  name: "My WeChat",
  enabled: true,
  accessPolicy: "allowlist" as const,
  allowedSenders: [] as string[],
  instruction: "",
  ...overrides,
});

function createIlinkFetch(opts: {
  qrCode: string;
  qrImg?: string;
  onQrStatus?: (call: number) => Response | Promise<Response>;
  confirmed?: Record<string, unknown>;
  onGetUpdates: (call: number, init?: RequestInit) => Response | Promise<Response>;
  onSendMessage?: (call: number, body: any) => Response | Promise<Response>;
  onOther?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;
  onRequest?: (url: string, init?: RequestInit) => void;
}) {
  let qrCalls = 0;
  let pollCalls = 0;
  let sendCalls = 0;
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    opts.onRequest?.(url, init);
    if (url.includes("/ilink/bot/get_bot_qrcode")) {
      return jsonRes({
        qrcode: opts.qrCode,
        qrcode_img_content: opts.qrImg ?? `https://ilinkai.weixin.qq.com/qr/${opts.qrCode}`,
      });
    }
    if (url.includes("/ilink/bot/get_qrcode_status")) {
      qrCalls += 1;
      if (opts.onQrStatus) return opts.onQrStatus(qrCalls);
      return jsonRes({
        status: "confirmed",
        baseurl: "https://ilinkai.weixin.qq.com",
        ...opts.confirmed,
      });
    }
    if (url.includes("/ilink/bot/getupdates")) {
      pollCalls += 1;
      return opts.onGetUpdates(pollCalls, init);
    }
    if (url.includes("/ilink/bot/sendmessage") && opts.onSendMessage) {
      sendCalls += 1;
      return opts.onSendMessage(sendCalls, JSON.parse(String(init?.body)));
    }
    const extra = await opts.onOther?.(url, init);
    return extra ?? new Response(`not found ${url}`, { status: 404 });
  }) as typeof fetch;
}

describe("ImConnectorManager + WeChatIlinkAdapter", () => {
  let rootDir: string;
  let activeManagers: ImConnectorManager[];

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "alook-im-test-"));
    activeManagers = [];
  });

  afterEach(() => {
    for (const m of activeManagers) m.stopAll();
    rmSync(rootDir, { recursive: true, force: true });
  });

  function createTestManager(opts: {
    fetchImpl?: typeof fetch;
    onDeliverImEvent?: (botId: string, line: string) => Promise<void>;
    pollTimeoutMs?: number;
    inboundRetryDelayMs?: number;
    disableEmailBackgroundLoop?: boolean;
  } = {}) {
    const statuses: ImStatusFrame[] = [];
    const delivered: Array<{ botId: string; line: string }> = [];
    const reports: DaemonImDeliveryReport[] = [];
    const manager = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: (frame) => statuses.push(frame),
      onDeliverImEvent: opts.onDeliverImEvent ?? (async (botId, line) => {
        delivered.push({ botId, line });
      }),
      onReportDelivery: async (report) => {
        reports.push(report);
      },
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      qrPollIntervalMs: 5,
      ...(opts.pollTimeoutMs !== undefined ? { pollTimeoutMs: opts.pollTimeoutMs } : {}),
      ...(opts.inboundRetryDelayMs !== undefined ? { inboundRetryDelayMs: opts.inboundRetryDelayMs } : {}),
      ...(opts.disableEmailBackgroundLoop ? { disableEmailBackgroundLoop: true } : {}),
    });
    activeManagers.push(manager);
    return { manager, statuses, delivered, reports };
  }

  async function startWechatTrigger(opts: {
    triggerId: string;
    requestId: string;
    name?: string;
    accessPolicy?: "allowlist" | "anyone";
    allowedSenders?: string[];
    instruction?: string;
    fetchImpl: typeof fetch;
    onDeliverImEvent?: (botId: string, line: string) => Promise<void>;
    pollTimeoutMs?: number;
    inboundRetryDelayMs?: number;
  }) {
    const ctx = createTestManager(opts);
    ctx.manager.syncTriggers([
      makeTrigger({
        triggerId: opts.triggerId,
        name: opts.name ?? "My WeChat",
        accessPolicy: opts.accessPolicy ?? "anyone",
        allowedSenders: opts.allowedSenders ?? [],
        instruction: opts.instruction ?? "",
      }),
    ]);
    await ctx.manager.handleCommand({
      type: "im:qr_start",
      requestId: opts.requestId,
      botId: "bot_1",
      triggerId: opts.triggerId,
      provider: "wechat",
    });
    return ctx;
  }

  it("runs QR login -> 0600 credential save -> getupdates inbound allow/block -> local ext_wx reply -> -14 session_expired", async () => {
    const sentMessages: unknown[] = [];
    const fetchImpl = createIlinkFetch({
      qrCode: "qr_sess_1",
      onQrStatus: (call) =>
        call === 1
          ? jsonRes({ status: "scaned" })
          : jsonRes({
            status: "confirmed",
            bot_token: "wx_secret_token_999",
            ilink_bot_id: "mybot@im.bot",
            baseurl: "https://ilinkai.weixin.qq.com",
          }),
      onGetUpdates: async (call) => {
        if (call === 1) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cursor_1",
            msgs: [
              makeTextMsg("m_blocked", "stranger_wx", "ctx_stranger", "who is this", 1764330000000),
              makeTextMsg("m_allowed", "gus_wx", "ctx_secret_gus_1", "deploy status?", 1764330005000),
            ],
          });
        }
        if (call === 2) {
          // Wait briefly before returning session expired so sendExternalReply can run first.
          await new Promise((r) => setTimeout(r, 80));
          return jsonRes({ errcode: -14, errmsg: "session expired" });
        }
        return jsonRes({ ret: 0, get_updates_buf: "cursor_1", msgs: [] });
      },
      onSendMessage: (_call, body) => {
        sentMessages.push(body);
        return jsonRes({ ret: 0 });
      },
    });

    const { manager, statuses, delivered, reports } = await startWechatTrigger({
      triggerId: "bwh_wx_1",
      requestId: "req_qr_1",
      accessPolicy: "allowlist",
      allowedSenders: ["gus_wx"],
      instruction: "Keep replies short",
      fetchImpl,
    });

    await vi.waitFor(() => {
      expect(delivered).toHaveLength(1);
    }, { timeout: 2000 });

    // Verify 0600 file permissions (POSIX only) and local persistence.
    const stateFile = join(rootDir, "bot_1", "im", "wechat-bwh_wx_1.json");
    if (process.platform !== "win32") {
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(stateFile, "utf8")).toContain("wx_secret_token_999");

    // Verify inbound NDJSON never leaks context_token or bot_token.
    const inboundLine = delivered[0]!.line;
    expect(inboundLine).not.toContain("\n");
    expect(inboundLine).not.toContain("ctx_secret_gus_1");
    expect(inboundLine).not.toContain("wx_secret_token_999");
    const parsedInbound = JSON.parse(inboundLine);
    expect(parsedInbound).toMatchObject({
      kind: "im",
      platform: "wechat",
      sender: { id: "gus_wx", name: "gus_wx" },
      text: "deploy status?",
    });
    expect(parsedInbound.ref).toMatch(/^ext_wx_/);

    // Verify stranger was blocked and reported to History.
    expect(reports.some((r) => r.status === "blocked" && r.senderId === "stranger_wx")).toBe(true);
    expect(reports.some((r) => r.status === "dispatched" && r.recordAuditWake === true)).toBe(true);

    // Reply via local sendExternalReply using opaque ext_wx_* ref.
    const reply = await manager.sendExternalReply("bot_1", parsedInbound.ref, "All green!");
    expect(reply.ok).toBe(true);
    expect(sentMessages).toHaveLength(1);
    expect((sentMessages[0] as any).msg).toMatchObject({
      to_user_id: "gus_wx",
      context_token: "ctx_secret_gus_1",
    });
    expect((sentMessages[0] as any).msg.item_list[0].text_item.text).toBe("All green!");

    // Wait for -14 session_expired status emission.
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.status === "session_expired")).toBe(true);
    }, { timeout: 2000 });

    expect(statuses.map((s) => s.status)).toEqual(
      expect.arrayContaining(["pending", "scanned", "confirmed", "session_expired"]),
    );
  });

  it("persists ilink_user_id from QR confirm and auto-allows the scanner even in allowlist mode", async () => {
    const fetchImpl = createIlinkFetch({
      qrCode: "qr_owner_1",
      confirmed: { bot_token: "wx_owner_token_1", ilink_bot_id: "ownerbot@im.bot", ilink_user_id: "scanner_gus_wx" },
      onGetUpdates: async (call) => {
        if (call === 1) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cursor_owner_1",
            msgs: [
              makeTextMsg("m_scanner", "scanner_gus_wx", "ctx_scanner_1", "hello from scanner", 1764330010000),
              makeTextMsg("m_other", "other_stranger_wx", "ctx_other_1", "hello from stranger", 1764330011000),
            ],
          });
        }
        await new Promise((r) => setTimeout(r, 120));
        return jsonRes({ ret: 0, get_updates_buf: "cursor_owner_1", msgs: [] });
      },
    });

    const { delivered, reports } = await startWechatTrigger({
      triggerId: "bwh_wx_owner",
      requestId: "req_qr_owner",
      accessPolicy: "allowlist",
      fetchImpl,
    });

    await vi.waitFor(() => {
      expect(delivered).toHaveLength(1);
      expect(reports.some((r) => r.status === "blocked" && r.senderId === "other_stranger_wx")).toBe(true);
    }, { timeout: 2000 });

    const stateFile = join(rootDir, "bot_1", "im", "wechat-bwh_wx_owner.json");
    expect(JSON.parse(readFileSync(stateFile, "utf8")).ownerUserId).toBe("scanner_gus_wx");
    expect(JSON.parse(delivered[0]!.line).sender).toEqual({ id: "scanner_gus_wx", name: "scanner_gus_wx" });
  });

  it("handles WeChat iLink CDN AES-128-ECB inbound media download and outbound media upload", async () => {
    const inboundKey = randomBytes(16);
    const inboundPhotoPlain = Buffer.from("fake-jpeg-inbound-bytes-123456");
    const inboundPhotoCipher = encryptIlinkMedia(inboundPhotoPlain, inboundKey);
    const inboundPdfPlain = Buffer.from("%PDF-1.7 wechat doc");
    const inboundPdfCipher = encryptIlinkMedia(inboundPdfPlain, inboundKey);

    // Verify parseIlinkAesKey supports raw 16-byte base64, base64-hex, and raw hex.
    expect(parseIlinkAesKey(inboundKey.toString("base64"))).toEqual(inboundKey);
    expect(parseIlinkAesKey(Buffer.from(inboundKey.toString("hex"), "utf8").toString("base64"))).toEqual(inboundKey);
    expect(parseIlinkAesKey(inboundKey.toString("hex"))).toEqual(inboundKey);

    const uploadedCiphertexts: Array<{ url: string; bytes: Buffer; aeskeyHex: string; mediaType: number }> = [];
    const uploadMetaByFileKey = new Map<string, { aeskeyHex: string; mediaType: number }>();
    const sentPayloads: any[] = [];

    const fetchImpl = createIlinkFetch({
      qrCode: "qr_media",
      confirmed: { bot_token: "wx_media_tok", ilink_bot_id: "media@im.bot", ilink_user_id: "gus_wx" },
      onGetUpdates: async (call) => {
        if (call === 1) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cur_media_1",
            msgs: [
              {
                message_id: "m_media_1",
                from_user_id: "gus_wx",
                message_type: 1,
                context_token: "ctx_media_1",
                create_time_ms: 1764332000000,
                item_list: [
                  {
                    type: 2,
                    image_item: { media: { encrypt_query_param: "enc_img_1", aes_key: inboundKey.toString("base64") } },
                  },
                  {
                    type: 4,
                    file_item: {
                      file_name: "notes.pdf",
                      media: {
                        encrypt_query_param: "enc_pdf_1",
                        aes_key: Buffer.from(inboundKey.toString("hex"), "utf8").toString("base64"),
                      },
                    },
                  },
                ],
              },
            ],
          });
        }
        await new Promise((r) => setTimeout(r, 120));
        return jsonRes({ ret: 0, get_updates_buf: "cur_media_1", msgs: [] });
      },
      onSendMessage: (_call, body) => {
        sentPayloads.push(body);
        return jsonRes({ ret: 0 });
      },
      onOther: (url, init) => {
        if (url.includes("/c2c/download?encrypted_query_param=enc_img_1")) {
          return new Response(new Uint8Array(inboundPhotoCipher), { status: 200 });
        }
        if (url.includes("/c2c/download?encrypted_query_param=enc_pdf_1")) {
          return new Response(new Uint8Array(inboundPdfCipher), { status: 200 });
        }
        if (url.includes("/ilink/bot/getuploadurl")) {
          const body = JSON.parse(String(init?.body)) as { aeskey: string; media_type: number; filekey: string };
          uploadMetaByFileKey.set(body.filekey, { aeskeyHex: body.aeskey, mediaType: body.media_type });
          return jsonRes({ ret: 0, upload_param: `up_param_${body.media_type}` });
        }
        if (url.includes("/c2c/upload?")) {
          const bytes = Buffer.from(init?.body as Uint8Array);
          const filekey = new URL(url).searchParams.get("filekey") ?? "";
          const meta = uploadMetaByFileKey.get(filekey)!;
          uploadedCiphertexts.push({ url, bytes, aeskeyHex: meta.aeskeyHex, mediaType: meta.mediaType });
          return new Response("ok", {
            status: 200,
            headers: { "x-encrypted-param": meta.mediaType === 1 ? "dl_param_1" : "dl_param_2" },
          });
        }
        return undefined;
      },
    });

    const { manager, delivered } = await startWechatTrigger({
      triggerId: "bwh_wx_media",
      requestId: "req_qr_media",
      name: "WeChat Media",
      fetchImpl,
    });

    await vi.waitFor(() => {
      expect(delivered).toHaveLength(1);
    }, { timeout: 2000 });

    const inbound = JSON.parse(delivered[0]!.line);
    expect(inbound.attachments).toHaveLength(2);
    expect(inbound.attachments[0]).toMatchObject({
      filename: "image.jpg",
      contentType: "image/jpeg",
      size: inboundPhotoPlain.byteLength,
    });
    expect(inbound.attachments[1]).toMatchObject({
      filename: "notes.pdf",
      contentType: "application/pdf",
      size: inboundPdfPlain.byteLength,
    });
    expect(readFileSync(inbound.attachments[0].path)).toEqual(inboundPhotoPlain);
    expect(readFileSync(inbound.attachments[1].path)).toEqual(inboundPdfPlain);
    if (process.platform !== "win32") {
      expect(statSync(inbound.attachments[0].path).mode & 0o777).toBe(0o600);
    }

    // Send outbound text + PNG + PDF back via WeChat iLink CDN.
    const outPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const outPdf = new TextEncoder().encode("%PDF-1.7 outbound");
    const sendRes = await manager.sendExternalReply("bot_1", inbound.ref, "Attached files", [
      { bytes: outPng, filename: "chart.png", contentType: "image/png", size: outPng.byteLength },
      { bytes: outPdf, filename: "summary.pdf", contentType: "application/pdf", size: outPdf.byteLength },
    ]);
    expect(sendRes).toMatchObject({ ok: true, response: { state: "sent", attachmentCount: 2 } });
    expect(uploadedCiphertexts).toHaveLength(2);
    const pngUpload = uploadedCiphertexts.find((u) => u.mediaType === 1)!;
    const pdfUpload = uploadedCiphertexts.find((u) => u.mediaType === 3)!;
    expect(decryptIlinkMedia(pngUpload.bytes, Buffer.from(pngUpload.aeskeyHex, "hex"))).toEqual(Buffer.from(outPng));
    expect(decryptIlinkMedia(pdfUpload.bytes, Buffer.from(pdfUpload.aeskeyHex, "hex"))).toEqual(Buffer.from(outPdf));

    // Verify 3 sendmessage calls: text item (type 1), image_item (type 2), file_item (type 4).
    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[0].msg.item_list[0]).toEqual({ type: 1, text_item: { text: "Attached files" } });
    expect(sentPayloads[1].msg.item_list[0].type).toBe(2);
    expect(sentPayloads[1].msg.item_list[0].image_item.media.encrypt_query_param).toBe("dl_param_1");
    expect(sentPayloads[2].msg.item_list[0].type).toBe(4);
    expect(sentPayloads[2].msg.item_list[0].file_item.file_name).toBe("summary.pdf");
    expect(sentPayloads[2].msg.item_list[0].file_item.media.encrypt_query_param).toBe("dl_param_2");
  });

  it("sends Hermes-aligned iLink headers, follows scaned_but_redirect, defers cursor on delivery failure, deduplicates, and chunks/retries outbound sends", async () => {
    const delivered: Array<{ botId: string; line: string }> = [];
    const seenHeaders: Array<{ url: string; headers: Record<string, string>; body?: any }> = [];
    let deliveryAttempts = 0;
    const sentPayloads: any[] = [];

    const quotedMsg = {
      message_id: "m_quoted_1",
      from_user_id: "owner_wx",
      context_token: "ctx_stale_1",
      item_list: [
        {
          type: 1,
          text_item: { text: "fix this" },
          ref_msg: { title: "Alert", message_item: { type: 1, text_item: { text: "CI red" } } },
        },
      ],
    };

    const fetchImpl = createIlinkFetch({
      qrCode: "qr_redir_1",
      qrImg: "https://liteapp.weixin.qq.com/q/test",
      onRequest: (url, init) => {
        seenHeaders.push({
          url,
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        });
      },
      onQrStatus: (call) =>
        call === 1
          ? jsonRes({ status: "scaned_but_redirect", redirect_host: "sz-ilink.weixin.qq.com" })
          : jsonRes({
            status: "confirmed",
            bot_token: "wx_redir_tok",
            ilink_bot_id: "bot_redir@im.bot",
            ilink_user_id: "owner_wx",
          }),
      onGetUpdates: async (call, init) => {
        if (call === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          });
        }
        if (call === 2) {
          return jsonRes({
            ret: 0,
            longpolling_timeout_ms: 5000,
            get_updates_buf: "cursor_after_retry",
            msgs: [
              quotedMsg,
              {
                message_id: "m_quoted_1",
                from_user_id: "owner_wx",
                context_token: "ctx_stale_1",
                item_list: [{ type: 1, text_item: { text: "fix this" } }],
              },
            ],
          });
        }
        if (call === 3) {
          return jsonRes({ ret: 0, get_updates_buf: "cursor_after_retry", msgs: [quotedMsg] });
        }
        await new Promise((r) => setTimeout(r, 80));
        return jsonRes({ ret: 0, get_updates_buf: "cursor_after_retry", msgs: [] });
      },
      onSendMessage: (call, body) => {
        sentPayloads.push(body);
        return call === 1 ? jsonRes({ ret: -2, errmsg: "prepare failed" }) : jsonRes({ ret: 0 });
      },
    });

    const { manager } = await startWechatTrigger({
      triggerId: "bwh_wx_hermes",
      requestId: "req_redir",
      name: "WeChat",
      fetchImpl,
      onDeliverImEvent: async (botId, line) => {
        deliveryAttempts += 1;
        if (deliveryAttempts <= 4) {
          throw new Error("transient enrollAgent fetch failed");
        }
        delivered.push({ botId, line });
      },
      pollTimeoutMs: 25,
      inboundRetryDelayMs: 5,
    });

    await vi.waitFor(() => {
      expect(delivered).toHaveLength(1);
    }, { timeout: 4000 });

    // 1) Redirect host was followed for QR status + subsequent getupdates.
    expect(seenHeaders.some((r) => r.url.startsWith("https://sz-ilink.weixin.qq.com/ilink/bot/get_qrcode_status"))).toBe(true);
    const getUpdatesReqs = seenHeaders.filter((r) => r.url.includes("/ilink/bot/getupdates"));
    expect(getUpdatesReqs[0]!.url).toBe("https://sz-ilink.weixin.qq.com/ilink/bot/getupdates");
    expect(getUpdatesReqs[0]!.headers["iLink-App-Id"]).toBe("bot");
    expect(getUpdatesReqs[0]!.headers["iLink-App-ClientVersion"]).toBe("131584");
    expect(getUpdatesReqs[0]!.body.base_info.channel_version).toBe("2.2.0");

    // 2) Cursor was NOT advanced on pollCalls===2 failure (pollCalls===3 still sent empty cursor).
    expect(getUpdatesReqs[2]!.body.get_updates_buf).toBe("");

    // 3) Quoted ref_msg text was extracted even when message_type was omitted.
    const inbound = JSON.parse(delivered[0]!.line);
    expect(inbound.text).toBe("[Quoted: Alert | CI red]\nfix this");

    // 4) Outbound reply > 2000 chars chunks cleanly and falls back to tokenless send on -2 prepare failed.
    const longReply = `${"a".repeat(1500)}\n\n${"b".repeat(1500)}`;
    const sendRes = await manager.sendExternalReply("bot_1", inbound.ref, longReply);
    expect(sendRes.ok).toBe(true);
    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[0].msg.context_token).toBe("ctx_stale_1");
    expect(sentPayloads[1].msg.context_token).toBeUndefined();
    expect(sentPayloads[2].msg.item_list[0].text_item.text).toBe("b".repeat(1500));
  });

  it("fails closed on unsynced im:qr_start fallback connector until authoritative syncTriggers delivers policy", async () => {
    let pollCalls = 0;
    const fetchImpl = createIlinkFetch({
      qrCode: "qr_fc_1",
      confirmed: { bot_token: "wx_fc_tok", ilink_bot_id: "fc@im.bot" },
      onGetUpdates: async (call) => {
        pollCalls = call;
        if (call === 1) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cur_fc_1",
            msgs: [
              makeTextMsg("m_stranger", "stranger_wx", "ctx_s", "pwn attempt", 1764333000000),
              makeTextMsg("m_allowed", "gus_wx", "ctx_g", "legit msg", 1764333001000),
            ],
          });
        }
        await new Promise((r) => setTimeout(r, 80));
        return jsonRes({ ret: 0, get_updates_buf: "cur_fc_1", msgs: [] });
      },
    });

    const { manager, statuses, delivered, reports } = createTestManager({ fetchImpl });

    // im:qr_start arrives BEFORE syncTriggers / im:config_sync.
    await manager.handleCommand({
      type: "im:qr_start",
      requestId: "req_fc_1",
      botId: "bot_1",
      triggerId: "bwh_wx_fc",
      provider: "wechat",
    });

    await vi.waitFor(() => {
      expect(statuses.some((s) => s.status === "confirmed")).toBe(true);
    }, { timeout: 2000 });

    // Wait briefly: unsynced fallback connector must remain fail-closed (no getupdates polling, no stranger delivery).
    await new Promise((r) => setTimeout(r, 60));
    expect(pollCalls).toBe(0);
    expect(delivered).toHaveLength(0);

    // Authoritative syncTriggers delivers enabled=true with allowlist=["gus_wx"].
    manager.syncTriggers([makeTrigger({ triggerId: "bwh_wx_fc", allowedSenders: ["gus_wx"] })]);

    await vi.waitFor(() => {
      expect(delivered).toHaveLength(1);
      expect(reports.some((r) => r.status === "blocked" && r.senderId === "stranger_wx")).toBe(true);
    }, { timeout: 2000 });
    expect(JSON.parse(delivered[0]!.line).sender.id).toBe("gus_wx");
  });

  it("stops connectors and purges plaintext email/im credential dirs safely on stopAndPurgeBot", async () => {
    const { manager } = createTestManager({ disableEmailBackgroundLoop: true });

    manager.syncTriggers([
      makeTrigger({ triggerId: "bwh_wx_a", botId: "bot_del", provider: "wechat", name: "WeChat A" }),
      makeTrigger({ triggerId: "bwh_gm_a", botId: "bot_del", provider: "gmail", name: "Gmail A" }),
      makeTrigger({ triggerId: "bwh_gm_keep", botId: "bot_keep", provider: "gmail", name: "Gmail Keep" }),
    ]);

    // Seed plaintext credentials for bot_del and bot_keep on disk.
    const wxDir = join(rootDir, "bot_del", "im");
    const gmDir = join(rootDir, "email", "bot_del", "bwh_gm_a");
    const keepGmDir = join(rootDir, "email", "bot_keep", "bwh_gm_keep");
    for (const dir of [wxDir, gmDir, keepGmDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(wxDir, "wechat-bwh_wx_a.json"), JSON.stringify({ token: "wx_secret" }));
    writeFileSync(join(gmDir, "credentials.json"), JSON.stringify({ appPassword: "abcd efgh ijkl mnop" }));
    writeFileSync(join(keepGmDir, "credentials.json"), JSON.stringify({ appPassword: "keep pass" }));

    // deleteState=false stops connectors for bot_del but keeps disk state intact.
    manager.stopAndPurgeBot("bot_del", false);
    expect(manager.listEmailAccounts("bot_del")).toEqual([]);
    expect(manager.listEmailAccounts("bot_keep")).toHaveLength(1);
    expect(existsSync(join(wxDir, "wechat-bwh_wx_a.json"))).toBe(true);
    expect(existsSync(join(gmDir, "credentials.json"))).toBe(true);

    // deleteState=true purges <root>/email/<botId> and <root>/<botId>/im even with no active in-memory connectors.
    manager.stopAndPurgeBot("bot_del", true);
    expect(existsSync(join(rootDir, "email", "bot_del"))).toBe(false);
    expect(existsSync(join(rootDir, "bot_del", "im"))).toBe(false);
    expect(existsSync(join(keepGmDir, "credentials.json"))).toBe(true);

    // Path traversal & symlink escapes must be refused.
    const outsideDir = mkdtempSync(join(tmpdir(), "alook-im-outside-"));
    try {
      const outsideMarker = join(outsideDir, "keep.txt");
      writeFileSync(outsideMarker, "do-not-delete");
      const symBotEmail = join(rootDir, "email", "bot_sym");
      symlinkSync(outsideDir, symBotEmail);
      manager.stopAndPurgeBot("bot_sym", true);
      manager.stopAndPurgeBot("../outside", true);
      expect(existsSync(outsideMarker)).toBe(true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it(
    "Round 13 P1-2: fences WeChat multi-chunk send, context_token retry, CDN upload, and onReportDelivery",
    async () => {
    // Helper that creates a linked WeChat manager with one inbound reply ref.
    const setupLinked = async (opts: {
      onSendMessage?: (call: number, body: any) => Response | Promise<Response>;
      onOther?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;
    }) => {
      const fetchImpl = createIlinkFetch({
        qrCode: "qr_r13",
        confirmed: { bot_token: "wx_r13_tok", ilink_bot_id: "r13@im.bot" },
        onGetUpdates: async (call) => {
          if (call === 1) {
            return jsonRes({
              ret: 0,
              get_updates_buf: "cur_r13_1",
              msgs: [makeTextMsg("m_r13", "gus_wx", "ctx_r13", "hi")],
            });
          }
          await new Promise((r) => setTimeout(r, 80));
          return jsonRes({ ret: 0, get_updates_buf: "cur_r13_1", msgs: [] });
        },
        onSendMessage: opts.onSendMessage,
        onOther: opts.onOther,
      });
      const env = createTestManager({ fetchImpl });
      env.manager.syncTriggers([makeTrigger({ triggerId: "bwh_wx_r13", allowedSenders: ["gus_wx"] })]);
      await env.manager.handleCommand({
        type: "im:qr_start",
        requestId: "req_r13",
        botId: "bot_1",
        triggerId: "bwh_wx_r13",
        provider: "wechat",
      });
      await vi.waitFor(() => expect(env.delivered).toHaveLength(1), { timeout: 2000 });
      const ref = JSON.parse(env.delivered[0]!.line).ref as string;
      return { ...env, ref };
    };

    const twoChunks = `${"a".repeat(1500)}\n\n${"b".repeat(1500)}`;

    // 1. agent:stop (isWriteAlive -> false) during stale context_token -2 response aborts tokenless retry,
    //    skips chunk 2, and never emits outbound onReportDelivery.
    let alive = true;
    let sendCount1 = 0;
    const env1 = await setupLinked({
      onSendMessage: async () => {
        sendCount1 += 1;
        alive = false;
        return jsonRes({ errcode: -2, errmsg: "prepare failed" });
      },
    });
    const res1 = await env1.manager.sendExternalReply("bot_1", env1.ref, twoChunks, [], {
      isWriteAlive: () => alive,
    });
    expect(res1).toMatchObject({ ok: false, status: 403 });
    expect(sendCount1).toBe(1);
    expect(env1.reports.filter((r) => r.direction === "outbound")).toHaveLength(0);

    // 2. im:config_sync(delete) during chunk 1 aborts chunk 2 and suppresses outbound onReportDelivery.
    let sendCount2 = 0;
    let triggerDelete!: () => void;
    const env2 = await setupLinked({
      onSendMessage: async () => {
        sendCount2 += 1;
        triggerDelete();
        return jsonRes({ ret: 0 });
      },
    });
    triggerDelete = () => {
      void env2.manager.handleCommand({
        type: "im:config_sync",
        action: "delete",
        botId: "bot_1",
        triggerId: "bwh_wx_r13",
        provider: "wechat",
      });
    };
    const res2 = await env2.manager.sendExternalReply("bot_1", env2.ref, twoChunks);
    expect(res2).toMatchObject({ ok: false, status: 409 });
    expect(sendCount2).toBe(1);
    expect(env2.reports.filter((r) => r.direction === "outbound")).toHaveLength(0);

    // 3. stopAndPurgeBot(bot, true) during getuploadurl halts CDN upload & media sendmessage + 0 outbound reports.
    let sendCount3 = 0;
    let cdnUploads3 = 0;
    let triggerPurge!: () => void;
    const env3 = await setupLinked({
      onSendMessage: async () => {
        sendCount3 += 1;
        return jsonRes({ ret: 0 });
      },
      onOther: (url) => {
        if (url.includes("/ilink/bot/getuploadurl")) {
          triggerPurge();
          return jsonRes({ ret: 0, upload_param: "up_p1" });
        }
        if (url.includes("/upload?")) {
          cdnUploads3 += 1;
          return new Response("ok", { status: 200, headers: { "x-encrypted-param": "enc_1" } });
        }
        return undefined;
      },
    });
    triggerPurge = () => env3.manager.stopAndPurgeBot("bot_1", true);
    const res3 = await env3.manager.sendExternalReply("bot_1", env3.ref, "caption", [
      { bytes: new Uint8Array([1, 2, 3]), filename: "a.png", contentType: "image/png", size: 3 },
      { bytes: new Uint8Array([4, 5, 6]), filename: "b.png", contentType: "image/png", size: 3 },
    ]);
    expect(res3).toMatchObject({ ok: false, status: 409 });
    expect(sendCount3).toBe(1); // Only initial text chunk before getuploadurl; 0 media sends
    expect(cdnUploads3).toBe(0);
    expect(env3.reports.filter((r) => r.direction === "outbound")).toHaveLength(0);

    // 4. im:config_sync(enabled: false) mid-chunk stops remaining chunks cleanly.
    let sendCount4 = 0;
    let triggerPause!: () => void;
    const env4 = await setupLinked({
      onSendMessage: async () => {
        sendCount4 += 1;
        triggerPause();
        return jsonRes({ ret: 0 });
      },
    });
    triggerPause = () => {
      void env4.manager.handleCommand({
        type: "im:config_sync",
        action: "upsert",
        botId: "bot_1",
        triggerId: "bwh_wx_r13",
        provider: "wechat",
        enabled: false,
      });
    };
    const res4 = await env4.manager.sendExternalReply("bot_1", env4.ref, twoChunks);
    expect(res4).toMatchObject({ ok: false, status: 409 });
    expect(sendCount4).toBe(1);

    // 5. Pre-send isWriteAlive=false rejects immediately without calling fetchImpl or onReportDelivery.
    const res5 = await env4.manager.sendExternalReply("bot_1", env4.ref, "short", [], {
      isWriteAlive: () => false,
    });
    expect(res5).toMatchObject({ ok: false, status: 403 });
    expect(sendCount4).toBe(1);

    // 6. In-flight sendmessage & getuploadurl aborted by stopAndPurgeBot return 409 stopped (not 502).
    let abortOnSend!: () => void;
    const env6 = await setupLinked({
      onSendMessage: () => {
        abortOnSend();
        throw new Error("aborted");
      },
    });
    abortOnSend = () => env6.manager.stopAndPurgeBot("bot_1", false);
    const res6 = await env6.manager.sendExternalReply("bot_1", env6.ref, "abort text");
    expect(res6).toMatchObject({ ok: false, status: 409 });

    let abortOnCdn!: () => void;
    const env7 = await setupLinked({
      onSendMessage: () => jsonRes({ ret: 0 }),
      onOther: (url) => {
        if (url.includes("/ilink/bot/getuploadurl")) {
          abortOnCdn();
          throw new Error("aborted");
        }
        return undefined;
      },
    });
    abortOnCdn = () => env7.manager.stopAndPurgeBot("bot_1", false);
    const res7 = await env7.manager.sendExternalReply("bot_1", env7.ref, "ok", [
      { bytes: new Uint8Array([1, 2]), filename: "x.png", contentType: "image/png", size: 2 },
    ]);
    expect(res7).toMatchObject({ ok: false, status: 409 });

    // 7. Adapter stop() followed by start() resets stopAbort cleanly.
    const restartAdapter = new WeChatIlinkAdapter(rootDir, makeTrigger({ triggerId: "bwh_wx_restart" }), {
      onStatus: () => {},
      onInboundMessage: async () => {},
      onBlockedMessage: async () => {},
    });
    restartAdapter.stop(false);
    expect(restartAdapter.isStopped).toBe(true);
    restartAdapter.start();
    expect(restartAdapter.isStopped).toBe(false);
    restartAdapter.stop(false);

    // 8. Post-send isWriteAlive flip right after adapter.sendMessage returns ok=true returns 403
    //    and suppresses outbound onReportDelivery.
    const env8 = await setupLinked({
      onSendMessage: () => jsonRes({ ret: 0 }),
    });
    let aliveChecks8 = 0;
    const res8 = await env8.manager.sendExternalReply("bot_1", env8.ref, "done", [], {
      isWriteAlive: () => {
        aliveChecks8 += 1;
        return aliveChecks8 <= 5;
      },
    });
    expect(aliveChecks8).toBe(6);
    expect(res8).toMatchObject({ ok: false, status: 403 });
    expect(env8.reports.filter((r) => r.direction === "outbound")).toHaveLength(0);
  });

  it("propagates actual delivered attachmentCount, redacted failedAttachments, and partial lastError summary on WeChat sendExternalReply", async () => {
    let cdnAttempt = 0;
    const sentPayloads: any[] = [];
    const fetchImpl = createIlinkFetch({
      qrCode: "qr_partial_1",
      confirmed: { bot_token: "wx_partial_tok", ilink_bot_id: "bot@im.bot", ilink_user_id: "owner_wx" },
      onGetUpdates: (call) =>
        call === 1
          ? jsonRes({ ret: 0, get_updates_buf: "c1", msgs: [makeTextMsg("m_p1", "owner_wx", "ctx_p1", "send docs")] })
          : new Promise<Response>(() => {}),
      onSendMessage: (_call, body) => {
        sentPayloads.push(body);
        return jsonRes({ ret: 0 });
      },
      onOther: (url) => {
        if (url.includes("/ilink/bot/getuploadurl")) {
          cdnAttempt += 1;
          if (cdnAttempt === 1) {
            return jsonRes({ ret: 0, upload_param: "up_fail_1" });
          }
          return jsonRes({ ret: 0, upload_param: "up_ok_2" });
        }
        if (url.includes("up_fail_1")) {
          return new Response("cdn down", { status: 503 });
        }
        if (url.includes("up_ok_2")) {
          return new Response("ok", { status: 200, headers: { "x-encrypted-param": "enc_ok_2" } });
        }
        return undefined;
      },
    });

    const { manager, delivered, reports } = await startWechatTrigger({
      triggerId: "bwh_wx_partial",
      requestId: "req_partial",
      fetchImpl,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 2000 });
    const ref = JSON.parse(delivered[0]!.line).ref as string;

    const reply = await manager.sendExternalReply("bot_1", ref, "Here are your files", [
      { bytes: new Uint8Array([1, 2]), filename: "broken.pdf", contentType: "application/pdf", size: 2 },
      { bytes: new Uint8Array([3, 4]), filename: "good.txt", contentType: "text/plain", size: 2 },
    ]);
    expect(reply).toMatchObject({
      ok: true,
      response: {
        state: "sent",
        externalRef: ref,
        platform: "wechat",
        attachmentCount: 1,
        failedAttachments: [
          {
            index: 0,
            filename: "broken.pdf",
            code: "upload_failed",
            reason: "WeChat CDN upload failed (503)",
          },
        ],
      },
    });
    expect(sentPayloads).toHaveLength(2); // text + good.txt only
    const outboundReport = reports.find((r) => r.direction === "outbound");
    expect(outboundReport).toMatchObject({
      status: "dispatched",
      lastError: "partial_attachments_failed: 1/2",
    });
  });

  it("gates Gmail pollOnce before polling during cooldown with zero cursor loss and drains after clear", async () => {
    const ops: DaemonOpEvent[] = [];
    const delivered: Array<{ botId: string; line: string }> = [];
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "claude", accountId: "acc_1", hasCustomEndpoint: false }),
      onOpTelemetry: (ev) => ops.push(ev),
    });

    const server = await import("node:http").then(async ({ createServer }) => {
      let restCalls = 0;
      const rawEmail = [
        "From: Boss <boss@example.com>",
        "To: owner@gmail.com",
        "Subject: Cooldown Drain Test",
        "Message-ID: <msg-cd-1@example.com>",
        "Authentication-Results: mx.google.com; dkim=pass header.d=example.com; spf=pass",
        "Date: Thu, 02 Jan 2027 02:00:00 +0000",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Hello after cooldown!",
      ].join("\r\n");
      const rawB64 = Buffer.from(rawEmail, "utf8").toString("base64url");
      const srv = createServer((req, res) => {
        restCalls += 1;
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        res.setHeader("content-type", "application/json");
        if (url.pathname.endsWith("/labels")) {
          res.end(JSON.stringify({ labels: [{ id: "INBOX", name: "INBOX" }] }));
          return;
        }
        if (url.pathname.endsWith("/history")) {
          res.end(JSON.stringify({
            historyId: "200",
            history: [{ messagesAdded: [{ message: { id: "m_cd_1", labelIds: ["INBOX"] } }] }],
          }));
          return;
        }
        if (url.pathname.endsWith("/messages/m_cd_1")) {
          if (url.searchParams.get("format") === "metadata") {
            res.end(JSON.stringify({
              id: "m_cd_1",
              threadId: "th_cd_1",
              sizeEstimate: rawEmail.length,
              payload: {
                headers: [
                  { name: "From", value: "Boss <boss@example.com>" },
                  { name: "To", value: "owner@gmail.com" },
                  { name: "Subject", value: "Cooldown Drain Test" },
                  {
                    name: "Authentication-Results",
                    value: "mx.google.com; dkim=pass header.d=example.com; spf=pass",
                  },
                ],
              },
            }));
            return;
          }
          res.end(JSON.stringify({ id: "m_cd_1", threadId: "th_cd_1", raw: rawB64 }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      return {
        url: `http://127.0.0.1:${port}`,
        getRestCalls: () => restCalls,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      };
    });

    try {
      const store = new EmailStore(rootDir, "bot_1", "tr_gm_cd");
      store.saveOAuthCredentials("owner@gmail.com", "rt_cd_1", [
        "https://www.googleapis.com/auth/gmail.readonly",
      ]);
      store.saveHistoryCursor("100");

      const manager = new ImConnectorManager({
        stateRootDir: rootDir,
        onStatus: () => {},
        onDeliverImEvent: async (botId, line) => {
          delivered.push({ botId, line });
        },
        onReportDelivery: async () => {},
        canDeliverEmailInbound: (botId) => cooldown.canRunBackgroundWake(botId, "gmail_inbound"),
        refreshGmailOAuth: async () => ({
          ok: true,
          accessToken: "at_cd_1",
          expiresAtMs: Date.now() + 3600_000,
        }),
        gmailApiBaseUrl: server.url,
        disableEmailBackgroundLoop: true,
        onOpTelemetry: (ev) => ops.push(ev),
      });
      manager.syncTriggers([
        makeTrigger({
          triggerId: "tr_gm_cd",
          botId: "bot_1",
          provider: "gmail",
          name: "Gmail Cooldown",
          allowedSenders: ["boss@example.com"],
        }),
      ]);
      const connector = manager.resolveGmailConnector("bot_1", { account: "owner@gmail.com" })!;

      // Arm cooldown -> pollOnce must skip before any REST call, cursor advance, or error telemetry.
      cooldown.observeRuntimeError({
        agentId: "bot_1",
        backendId: "claude",
        code: "claude.usage_limit_exceeded",
        message: "Usage limit exceeded",
      });
      expect(await connector.pollOnce()).toEqual({ reanchored: false, delivered: 0, blocked: 0 });
      expect(server.getRestCalls()).toBe(0);
      expect(store.loadHistoryCursor()?.historyId).toBe("100");
      expect(connector.getAccountSummary().status).toBe("connected");
      expect(delivered).toHaveLength(0);
      expect(ops.filter((e) => e.name === "daemon.im" && e.outcome === "error")).toHaveLength(0);
      expect(ops).toContainEqual(expect.objectContaining({
        name: "daemon.wake_cooldown",
        surface: "gmail_inbound",
        target: "usage_limit",
        outcome: "cancelled",
        errorCode: "usage_limit",
      }));

      // Clear cooldown -> next pollOnce drains the unread email cleanly and advances cursor.
      cooldown.observeTurnSuccess("bot_1");
      expect(await connector.pollOnce()).toEqual({ reanchored: false, delivered: 1, blocked: 0 });
      expect(server.getRestCalls()).toBeGreaterThan(0);
      expect(store.loadHistoryCursor()?.historyId).toBe("200");
      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.botId).toBe("bot_1");
      expect(delivered[0]!.line).toContain("Cooldown Drain Test");
      manager.stopAll();
    } finally {
      await server.close();
    }
  });
});

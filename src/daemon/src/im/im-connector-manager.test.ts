import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonImDeliveryReport, ImStatusFrame } from "../server/contract.js";
import { ImConnectorManager } from "./im-connector-manager.js";
import { decryptIlinkMedia, encryptIlinkMedia, parseIlinkAesKey } from "./wechat-ilink-adapter.js";

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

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
      fetchImpl: opts.fetchImpl,
      qrPollIntervalMs: 5,
      ...(opts.pollTimeoutMs !== undefined ? { pollTimeoutMs: opts.pollTimeoutMs } : {}),
      ...(opts.inboundRetryDelayMs !== undefined ? { inboundRetryDelayMs: opts.inboundRetryDelayMs } : {}),
    });
    activeManagers.push(manager);
    manager.syncTriggers([
      {
        triggerId: opts.triggerId,
        botId: "bot_1",
        provider: "wechat",
        name: opts.name ?? "My WeChat",
        enabled: true,
        accessPolicy: opts.accessPolicy ?? "anyone",
        allowedSenders: opts.allowedSenders ?? [],
        instruction: opts.instruction ?? "",
      },
    ]);
    await manager.handleCommand({
      type: "im:qr_start",
      requestId: opts.requestId,
      botId: "bot_1",
      triggerId: opts.triggerId,
      provider: "wechat",
    });
    return { manager, statuses, delivered, reports };
  }

  it("runs QR login -> 0600 credential save -> getupdates inbound allow/block -> local ext_wx reply -> -14 session_expired", async () => {
    let qrStatusCalls = 0;
    let pollCalls = 0;
    const sentMessages: unknown[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return jsonRes({ qrcode: "qr_sess_1", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/abc" });
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        qrStatusCalls += 1;
        if (qrStatusCalls === 1) return jsonRes({ status: "scaned" });
        return jsonRes({
          status: "confirmed",
          bot_token: "wx_secret_token_999",
          ilink_bot_id: "mybot@im.bot",
          baseurl: "https://ilinkai.weixin.qq.com",
        });
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cursor_1",
            msgs: [
              {
                message_id: "m_blocked",
                from_user_id: "stranger_wx",
                message_type: 1,
                context_token: "ctx_stranger",
                create_time_ms: 1764330000000,
                item_list: [{ type: 1, text_item: { text: "who is this" } }],
              },
              {
                message_id: "m_allowed",
                from_user_id: "gus_wx",
                message_type: 1,
                context_token: "ctx_secret_gus_1",
                create_time_ms: 1764330005000,
                item_list: [{ type: 1, text_item: { text: "deploy status?" } }],
              },
            ],
          });
        }
        if (pollCalls === 2) {
          // Wait briefly before returning session expired so sendExternalReply can run first.
          await new Promise((r) => setTimeout(r, 80));
          return jsonRes({ errcode: -14, errmsg: "session expired" });
        }
        return jsonRes({ ret: 0, get_updates_buf: "cursor_1", msgs: [] });
      }
      if (url.includes("/ilink/bot/sendmessage")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return jsonRes({ ret: 0 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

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
    expect(parsedInbound.kind).toBe("im");
    expect(parsedInbound.platform).toBe("wechat");
    expect(parsedInbound.ref).toMatch(/^ext_wx_/);
    expect(parsedInbound.sender).toEqual({ id: "gus_wx", name: "gus_wx" });
    expect(parsedInbound.text).toBe("deploy status?");

    // Verify stranger was blocked and reported to History.
    expect(reports.some((r) => r.status === "blocked" && r.senderId === "stranger_wx")).toBe(true);
    expect(reports.some((r) => r.status === "dispatched" && r.recordAuditWake === true)).toBe(true);

    // Reply via local sendExternalReply using opaque ext_wx_* ref.
    const reply = await manager.sendExternalReply("bot_1", parsedInbound.ref, "All green!");
    expect(reply.ok).toBe(true);
    expect(sentMessages).toHaveLength(1);
    expect((sentMessages[0] as any).msg.to_user_id).toBe("gus_wx");
    expect((sentMessages[0] as any).msg.context_token).toBe("ctx_secret_gus_1");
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
    let pollCalls = 0;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return jsonRes({ qrcode: "qr_owner_1", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/owner" });
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        return jsonRes({
          status: "confirmed",
          bot_token: "wx_owner_token_1",
          ilink_bot_id: "ownerbot@im.bot",
          ilink_user_id: "scanner_gus_wx",
          baseurl: "https://ilinkai.weixin.qq.com",
        });
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cursor_owner_1",
            msgs: [
              {
                message_id: "m_scanner",
                from_user_id: "scanner_gus_wx",
                message_type: 1,
                context_token: "ctx_scanner_1",
                create_time_ms: 1764330010000,
                item_list: [{ type: 1, text_item: { text: "hello from scanner" } }],
              },
              {
                message_id: "m_other",
                from_user_id: "other_stranger_wx",
                message_type: 1,
                context_token: "ctx_other_1",
                create_time_ms: 1764330011000,
                item_list: [{ type: 1, text_item: { text: "hello from stranger" } }],
              },
            ],
          });
        }
        await new Promise((r) => setTimeout(r, 120));
        return jsonRes({ ret: 0, get_updates_buf: "cursor_owner_1", msgs: [] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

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

    let pollCalls = 0;
    const uploadedCiphertexts: Array<{ url: string; bytes: Buffer; aeskeyHex: string; mediaType: number }> = [];
    const uploadMetaByFileKey = new Map<string, { aeskeyHex: string; mediaType: number }>();
    const sentPayloads: any[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return jsonRes({ qrcode: "qr_media", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/m" });
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        return jsonRes({
          status: "confirmed",
          bot_token: "wx_media_tok",
          ilink_bot_id: "media@im.bot",
          ilink_user_id: "gus_wx",
          baseurl: "https://ilinkai.weixin.qq.com",
        });
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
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
                    image_item: {
                      media: { encrypt_query_param: "enc_img_1", aes_key: inboundKey.toString("base64") },
                    },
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
      }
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
      if (url.includes("/ilink/bot/sendmessage")) {
        sentPayloads.push(JSON.parse(String(init?.body)));
        return jsonRes({ ret: 0 });
      }
      return new Response(`unexpected ${url}`, { status: 404 });
    }) as typeof fetch;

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
    expect(sendRes.ok).toBe(true);
    if (sendRes.ok) {
      expect(sendRes.response.attachmentCount).toBe(2);
    }
    expect(uploadedCiphertexts).toHaveLength(2);
    const pngUpload = uploadedCiphertexts.find((u) => u.mediaType === 1)!;
    const pdfUpload = uploadedCiphertexts.find((u) => u.mediaType === 3)!;
    expect(
      decryptIlinkMedia(pngUpload.bytes, Buffer.from(pngUpload.aeskeyHex, "hex")),
    ).toEqual(Buffer.from(outPng));
    expect(
      decryptIlinkMedia(pdfUpload.bytes, Buffer.from(pdfUpload.aeskeyHex, "hex")),
    ).toEqual(Buffer.from(outPdf));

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
    let qrCalls = 0;
    let pollCalls = 0;
    let deliveryAttempts = 0;
    let sendCalls = 0;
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

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenHeaders.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return jsonRes({ qrcode: "qr_redir_1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/test" });
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        qrCalls += 1;
        if (qrCalls === 1) {
          return jsonRes({ status: "scaned_but_redirect", redirect_host: "sz-ilink.weixin.qq.com" });
        }
        return jsonRes({
          status: "confirmed",
          bot_token: "wx_redir_tok",
          ilink_bot_id: "bot_redir@im.bot",
          ilink_user_id: "owner_wx",
        });
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          });
        }
        if (pollCalls === 2) {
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
        if (pollCalls === 3) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cursor_after_retry",
            msgs: [quotedMsg],
          });
        }
        await new Promise((r) => setTimeout(r, 80));
        return jsonRes({ ret: 0, get_updates_buf: "cursor_after_retry", msgs: [] });
      }
      if (url.includes("/ilink/bot/sendmessage")) {
        sendCalls += 1;
        sentPayloads.push(JSON.parse(String(init?.body)));
        if (sendCalls === 1) {
          return jsonRes({ ret: -2, errmsg: "prepare failed" });
        }
        return jsonRes({ ret: 0 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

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
    const delivered: Array<{ botId: string; line: string }> = [];
    const reports: DaemonImDeliveryReport[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return jsonRes({ qrcode: "qr_fc_1", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/fc" });
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        return jsonRes({
          status: "confirmed",
          bot_token: "wx_fc_tok",
          ilink_bot_id: "fc@im.bot",
          baseurl: "https://ilinkai.weixin.qq.com",
        });
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cur_fc_1",
            msgs: [
              {
                message_id: "m_stranger",
                from_user_id: "stranger_wx",
                message_type: 1,
                context_token: "ctx_s",
                create_time_ms: 1764333000000,
                item_list: [{ type: 1, text_item: { text: "pwn attempt" } }],
              },
              {
                message_id: "m_allowed",
                from_user_id: "gus_wx",
                message_type: 1,
                context_token: "ctx_g",
                create_time_ms: 1764333001000,
                item_list: [{ type: 1, text_item: { text: "legit msg" } }],
              },
            ],
          });
        }
        await new Promise((r) => setTimeout(r, 80));
        return jsonRes({ ret: 0, get_updates_buf: "cur_fc_1", msgs: [] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const statuses: ImStatusFrame[] = [];
    const manager = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: (f) => statuses.push(f),
      onDeliverImEvent: async (botId, line) => { delivered.push({ botId, line }); },
      onReportDelivery: async (report) => { reports.push(report); },
      fetchImpl,
      qrPollIntervalMs: 5,
    });
    activeManagers.push(manager);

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
    manager.syncTriggers([
      {
        triggerId: "bwh_wx_fc",
        botId: "bot_1",
        provider: "wechat",
        name: "My WeChat",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: ["gus_wx"],
        instruction: "",
      },
    ]);

    await vi.waitFor(() => {
      expect(delivered).toHaveLength(1);
      expect(reports.some((r) => r.status === "blocked" && r.senderId === "stranger_wx")).toBe(true);
    }, { timeout: 2000 });
    expect(JSON.parse(delivered[0]!.line).sender.id).toBe("gus_wx");
  });

  it("stops connectors and purges plaintext email/im credential dirs safely on stopAndPurgeBot", async () => {
    const manager = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: () => {},
      onDeliverImEvent: async () => {},
      onReportDelivery: async () => {},
      disableEmailBackgroundLoop: true,
    });
    activeManagers.push(manager);

    manager.syncTriggers([
      {
        triggerId: "bwh_wx_a",
        botId: "bot_del",
        provider: "wechat",
        name: "WeChat A",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: [],
        instruction: "",
      },
      {
        triggerId: "bwh_gm_a",
        botId: "bot_del",
        provider: "gmail",
        name: "Gmail A",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: [],
        instruction: "",
      },
      {
        triggerId: "bwh_gm_keep",
        botId: "bot_keep",
        provider: "gmail",
        name: "Gmail Keep",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: [],
        instruction: "",
      },
    ]);

    // Seed plaintext credentials for bot_del and bot_keep on disk.
    const wxDir = join(rootDir, "bot_del", "im");
    const gmDir = join(rootDir, "email", "bot_del", "bwh_gm_a");
    const keepGmDir = join(rootDir, "email", "bot_keep", "bwh_gm_keep");
    mkdirSync(wxDir, { recursive: true });
    mkdirSync(gmDir, { recursive: true });
    mkdirSync(keepGmDir, { recursive: true });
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
});

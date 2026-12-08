import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonImDeliveryReport, ImStatusFrame } from "../server/contract.js";
import { ImConnectorManager } from "./im-connector-manager.js";
import { decryptIlinkMedia, encryptIlinkMedia, parseIlinkAesKey } from "./wechat-ilink-adapter.js";

describe("ImConnectorManager + WeChatIlinkAdapter", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "alook-im-test-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("runs QR login -> 0600 credential save -> getupdates inbound allow/block -> local ext_wx reply -> -14 session_expired", async () => {
    const statuses: ImStatusFrame[] = [];
    const delivered: Array<{ botId: string; line: string }> = [];
    const reports: DaemonImDeliveryReport[] = [];

    let qrStatusCalls = 0;
    let pollCalls = 0;
    const sentMessages: unknown[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return new Response(
          JSON.stringify({
            qrcode: "qr_sess_1",
            qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/abc",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        qrStatusCalls += 1;
        if (qrStatusCalls === 1) {
          return new Response(JSON.stringify({ status: "scaned" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            status: "confirmed",
            bot_token: "wx_secret_token_999",
            ilink_bot_id: "mybot@im.bot",
            baseurl: "https://ilinkai.weixin.qq.com",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(
            JSON.stringify({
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
            }),
            { status: 200 },
          );
        }
        if (pollCalls === 2) {
          // Wait briefly before returning session expired so sendExternalReply can run first.
          await new Promise((r) => setTimeout(r, 80));
          return new Response(JSON.stringify({ errcode: -14, errmsg: "session expired" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ret: 0, get_updates_buf: "cursor_1", msgs: [] }), {
          status: 200,
        });
      }
      if (url.includes("/ilink/bot/sendmessage")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const manager = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: (frame) => statuses.push(frame),
      onDeliverImEvent: async (botId, line) => {
        delivered.push({ botId, line });
      },
      onReportDelivery: async (report) => {
        reports.push(report);
      },
      fetchImpl,
      qrPollIntervalMs: 5,
    });

    manager.syncTriggers([
      {
        triggerId: "bwh_wx_1",
        botId: "bot_1",
        provider: "wechat",
        name: "My WeChat",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: ["gus_wx"],
        instruction: "Keep replies short",
      },
    ]);

    await manager.handleCommand({
      type: "im:qr_start",
      requestId: "req_qr_1",
      botId: "bot_1",
      triggerId: "bwh_wx_1",
      provider: "wechat",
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

    manager.stopAll();
  });

  it("persists ilink_user_id from QR confirm and auto-allows the scanner even in allowlist mode", async () => {
    const delivered: Array<{ botId: string; line: string }> = [];
    const reports: DaemonImDeliveryReport[] = [];
    let pollCalls = 0;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return new Response(
          JSON.stringify({
            qrcode: "qr_owner_1",
            qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/owner",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        return new Response(
          JSON.stringify({
            status: "confirmed",
            bot_token: "wx_owner_token_1",
            ilink_bot_id: "ownerbot@im.bot",
            ilink_user_id: "scanner_gus_wx",
            baseurl: "https://ilinkai.weixin.qq.com",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(
            JSON.stringify({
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
            }),
            { status: 200 },
          );
        }
        await new Promise((r) => setTimeout(r, 120));
        return new Response(JSON.stringify({ ret: 0, get_updates_buf: "cursor_owner_1", msgs: [] }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const manager = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: () => undefined,
      onDeliverImEvent: async (botId, line) => {
        delivered.push({ botId, line });
      },
      onReportDelivery: async (report) => {
        reports.push(report);
      },
      fetchImpl,
      qrPollIntervalMs: 5,
    });

    manager.syncTriggers([
      {
        triggerId: "bwh_wx_owner",
        botId: "bot_1",
        provider: "wechat",
        name: "My WeChat",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: [],
        instruction: "",
      },
    ]);

    await manager.handleCommand({
      type: "im:qr_start",
      requestId: "req_qr_owner",
      botId: "bot_1",
      triggerId: "bwh_wx_owner",
      provider: "wechat",
    });

    await vi.waitFor(() => {
      expect(delivered).toHaveLength(1);
      expect(reports.some((r) => r.status === "blocked" && r.senderId === "other_stranger_wx")).toBe(true);
    }, { timeout: 2000 });

    const stateFile = join(rootDir, "bot_1", "im", "wechat-bwh_wx_owner.json");
    expect(JSON.parse(readFileSync(stateFile, "utf8")).ownerUserId).toBe("scanner_gus_wx");
    expect(JSON.parse(delivered[0]!.line).sender).toEqual({ id: "scanner_gus_wx", name: "scanner_gus_wx" });

    manager.stopAll();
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

    const delivered: Array<{ botId: string; line: string }> = [];
    let pollCalls = 0;
    const uploadedCiphertexts: Array<{ url: string; bytes: Buffer; aeskeyHex: string }> = [];
    let lastUploadAesKeyHex = "";
    const sentPayloads: any[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return new Response(JSON.stringify({ qrcode: "qr_media", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/m" }), { status: 200 });
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        return new Response(
          JSON.stringify({
            status: "confirmed",
            bot_token: "wx_media_tok",
            ilink_bot_id: "media@im.bot",
            ilink_user_id: "gus_wx",
            baseurl: "https://ilinkai.weixin.qq.com",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(
            JSON.stringify({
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
            }),
            { status: 200 },
          );
        }
        await new Promise((r) => setTimeout(r, 120));
        return new Response(JSON.stringify({ ret: 0, get_updates_buf: "cur_media_1", msgs: [] }), { status: 200 });
      }
      if (url.includes("/c2c/download?encrypted_query_param=enc_img_1")) {
        return new Response(new Uint8Array(inboundPhotoCipher), { status: 200 });
      }
      if (url.includes("/c2c/download?encrypted_query_param=enc_pdf_1")) {
        return new Response(new Uint8Array(inboundPdfCipher), { status: 200 });
      }
      if (url.includes("/ilink/bot/getuploadurl")) {
        const body = JSON.parse(String(init?.body)) as { aeskey: string; media_type: number; filekey: string };
        lastUploadAesKeyHex = body.aeskey;
        return new Response(
          JSON.stringify({
            ret: 0,
            upload_param: `up_param_${body.media_type}`,
          }),
          { status: 200 },
        );
      }
      if (url.includes("/c2c/upload?")) {
        const bytes = Buffer.from(init?.body as Uint8Array);
        uploadedCiphertexts.push({ url, bytes, aeskeyHex: lastUploadAesKeyHex });
        return new Response("ok", {
          status: 200,
          headers: { "x-encrypted-param": `dl_param_${uploadedCiphertexts.length}` },
        });
      }
      if (url.includes("/ilink/bot/sendmessage")) {
        sentPayloads.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      return new Response(`unexpected ${url}`, { status: 404 });
    }) as typeof fetch;

    const manager = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: () => undefined,
      onDeliverImEvent: async (botId, line) => {
        delivered.push({ botId, line });
      },
      onReportDelivery: async () => undefined,
      fetchImpl,
      qrPollIntervalMs: 5,
    });

    manager.syncTriggers([
      {
        triggerId: "bwh_wx_media",
        botId: "bot_1",
        provider: "wechat",
        name: "WeChat Media",
        enabled: true,
        accessPolicy: "anyone",
        allowedSenders: [],
        instruction: "",
      },
    ]);

    await manager.handleCommand({
      type: "im:qr_start",
      requestId: "req_qr_media",
      botId: "bot_1",
      triggerId: "bwh_wx_media",
      provider: "wechat",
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
    // Decrypt uploaded CDN bytes with the AES key sent to getuploadurl to verify round-trip.
    expect(
      decryptIlinkMedia(uploadedCiphertexts[0]!.bytes, Buffer.from(uploadedCiphertexts[0]!.aeskeyHex, "hex")),
    ).toEqual(Buffer.from(outPng));
    expect(
      decryptIlinkMedia(uploadedCiphertexts[1]!.bytes, Buffer.from(uploadedCiphertexts[1]!.aeskeyHex, "hex")),
    ).toEqual(Buffer.from(outPdf));

    // Verify 3 sendmessage calls: text item (type 1), image_item (type 2), file_item (type 4).
    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[0].msg.item_list[0]).toEqual({ type: 1, text_item: { text: "Attached files" } });
    expect(sentPayloads[1].msg.item_list[0].type).toBe(2);
    expect(sentPayloads[1].msg.item_list[0].image_item.media.encrypt_query_param).toBe("dl_param_1");
    expect(sentPayloads[2].msg.item_list[0].type).toBe(4);
    expect(sentPayloads[2].msg.item_list[0].file_item.file_name).toBe("summary.pdf");
    expect(sentPayloads[2].msg.item_list[0].file_item.media.encrypt_query_param).toBe("dl_param_2");

    manager.stopAll();
  });

  it("sends Hermes-aligned iLink headers, follows scaned_but_redirect, defers cursor on delivery failure, deduplicates, and chunks/retries outbound sends", async () => {
    const statuses: ImStatusFrame[] = [];
    const delivered: Array<{ botId: string; line: string }> = [];
    const seenHeaders: Array<{ url: string; headers: Record<string, string>; body?: any }> = [];
    let qrCalls = 0;
    let pollCalls = 0;
    let deliveryAttempts = 0;
    let sendCalls = 0;
    const sentPayloads: any[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push({
        url,
        headers: rawHeaders,
        body: init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return new Response(
          JSON.stringify({
            qrcode: "qr_redir_1",
            qrcode_img_content: "https://liteapp.weixin.qq.com/q/test",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        qrCalls += 1;
        if (qrCalls === 1) {
          return new Response(
            JSON.stringify({ status: "scaned_but_redirect", redirect_host: "sz-ilink.weixin.qq.com" }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            status: "confirmed",
            bot_token: "wx_redir_tok",
            ilink_bot_id: "bot_redir@im.bot",
            ilink_user_id: "owner_wx",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          // Simulate a client long-poll timeout: must immediately resume without backoff.
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          });
        }
        if (pollCalls === 2) {
          // First delivery attempt throws -> cursor must NOT advance so pollCalls === 3 retries it.
          return new Response(
            JSON.stringify({
              ret: 0,
              longpolling_timeout_ms: 5000,
              get_updates_buf: "cursor_after_retry",
              msgs: [
                {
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
                },
                // Duplicate message_id in same batch must be deduplicated once first succeeds.
                {
                  message_id: "m_quoted_1",
                  from_user_id: "owner_wx",
                  context_token: "ctx_stale_1",
                  item_list: [{ type: 1, text_item: { text: "fix this" } }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (pollCalls === 3) {
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: "cursor_after_retry",
              msgs: [
                {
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
                },
              ],
            }),
            { status: 200 },
          );
        }
        await new Promise((r) => setTimeout(r, 80));
        return new Response(JSON.stringify({ ret: 0, get_updates_buf: "cursor_after_retry", msgs: [] }), {
          status: 200,
        });
      }
      if (url.includes("/ilink/bot/sendmessage")) {
        sendCalls += 1;
        const parsed = JSON.parse(String(init?.body));
        sentPayloads.push(parsed);
        if (sendCalls === 1) {
          // Simulate stale context_token -2 prepare failed -> adapter retries once tokenless.
          return new Response(JSON.stringify({ ret: -2, errmsg: "prepare failed" }), { status: 200 });
        }
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const manager = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: (frame) => statuses.push(frame),
      onDeliverImEvent: async (botId, line) => {
        deliveryAttempts += 1;
        // Fail all 3 in-memory attempts on pollCalls === 2 to verify cursor deferral,
        // then fail once and recover in-memory on pollCalls === 3 (attempt 5 succeeds).
        if (deliveryAttempts <= 4) {
          throw new Error("transient enrollAgent fetch failed");
        }
        delivered.push({ botId, line });
      },
      onReportDelivery: async () => undefined,
      fetchImpl,
      qrPollIntervalMs: 5,
      pollTimeoutMs: 25,
      inboundRetryDelayMs: 5,
    });

    manager.syncTriggers([
      {
        triggerId: "bwh_wx_hermes",
        botId: "bot_1",
        provider: "wechat",
        name: "WeChat",
        enabled: true,
        accessPolicy: "anyone",
        allowedSenders: [],
        instruction: "",
      },
    ]);

    await manager.handleCommand({
      type: "im:qr_start",
      requestId: "req_redir",
      botId: "bot_1",
      triggerId: "bwh_wx_hermes",
      provider: "wechat",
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
    // 1 failed attempt with context_token + 1 tokenless retry for chunk 1 + 1 send for chunk 2 = 3 calls.
    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[0].msg.context_token).toBe("ctx_stale_1");
    expect(sentPayloads[1].msg.context_token).toBeUndefined();
    expect(sentPayloads[2].msg.item_list[0].text_item.text).toBe("b".repeat(1500));

    manager.stopAll();
  });
});

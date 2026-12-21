import * as http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker, startCredentialProxy, type LocalExternalSendAttachment } from "./credential-proxy.js";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startAttachmentUpstream(
  files: Record<string, { body: Buffer; filename: string; contentType: string }>,
): Promise<{ url: string }> {
  const server = http.createServer((req, res) => {
    const match = /^\/api\/community\/channels\/resolve\/attachments\/([^/?]+)$/.exec(req.url ?? "");
    const entry = match ? files[decodeURIComponent(match[1]!)] : undefined;
    if (!entry) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(200, {
      "content-type": entry.contentType,
      "x-alook-filename": encodeURIComponent(entry.filename),
      "content-length": String(entry.body.byteLength),
    });
    res.end(entry.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}` };
}

function makePiiProxy(secret: string, throwRuntimeError?: boolean): PiiProxy {
  const check = (value: string) => {
    if (throwRuntimeError) {
      throw new PiiError("PII_PLUGIN_FAILED", "p_broken", { message: "broken filter" });
    }
    return value.includes(secret) ? [{ id: "f_secret", name: "OwnerSecret" }] : [];
  };
  return {
    filterWithResult: async (_botId, text) => ({ text, triggeredFilters: check(text) }),
    filterBatchWithResult: async (_botId, texts) => {
      for (const text of texts) {
        const hit = check(text);
        if (hit.length > 0) return { texts: [...texts], triggeredFilters: hit };
      }
      return { texts: [...texts], triggeredFilters: [] };
    },
    local: async () => ({ revision: 0, plugins: [] }),
  };
}

describe("localExternalSend upstream-fetch PII attachment scanning", () => {
  it("scans fetched attachment bytes and filename on selfUploads miss and blocks PII_BLOCKED before localExternalSend", async () => {
    const upstream = await startAttachmentUpstream({
      att_secret_body: {
        body: Buffer.from("Owner private key: SECRET_TOKEN_42"),
        filename: "notes.txt",
        contentType: "text/plain",
      },
      att_secret_name: {
        body: Buffer.from("harmless body"),
        filename: "SECRET_TOKEN_42-report.txt",
        contentType: "text/plain",
      },
      att_clean: {
        body: Buffer.from("public summary"),
        filename: "summary.txt",
        contentType: "text/plain",
      },
    });

    const delivered: Array<{ externalRef: string; text: string; attachments?: LocalExternalSendAttachment[] }> = [];
    const localExternalSend = vi.fn(async (input: {
      agentId: string;
      externalRef: string;
      text: string;
      attachments?: LocalExternalSendAttachment[];
    }) => {
      delivered.push({ externalRef: input.externalRef, text: input.text, attachments: input.attachments });
      return {
        ok: true as const,
        response: { state: "sent" as const, externalRef: input.externalRef, platform: "wechat", messageId: "wx_1" },
      };
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, {
      pii: makePiiProxy("SECRET_TOKEN_42"),
      localServices: {
        selfUploads: new LocalSelfUploadCache(),
        im: { sendExternalReply: localExternalSend },
      } as never,
    });
    cleanups.push(() => proxy.close());

    const postExternal = (attachments: string[]) =>
      fetch(`${proxy.url}/api/community/messages/external-send`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${reg.voucher}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ externalRef: "ext_wx_123", text: "forwarding file", attachments }),
      });

    // 1. Upstream attachment body contains PII -> 422 PII_BLOCKED, localExternalSend never invoked
    const bodyBlocked = await postExternal(["att_secret_body"]);
    expect(bodyBlocked.status).toBe(422);
    await expect(bodyBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(localExternalSend).not.toHaveBeenCalled();

    // 2. Upstream attachment filename contains PII -> 422 PII_BLOCKED, localExternalSend never invoked
    const nameBlocked = await postExternal(["att_secret_name"]);
    expect(nameBlocked.status).toBe(422);
    await expect(nameBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(localExternalSend).not.toHaveBeenCalled();

    // 3. Clean upstream attachment passes PII scan and reaches localExternalSend
    const cleanRes = await postExternal(["att_clean"]);
    expect(cleanRes.status).toBe(200);
    expect(localExternalSend).toHaveBeenCalledTimes(1);
    expect(delivered[0]?.attachments).toHaveLength(1);
    expect(delivered[0]?.attachments?.[0]?.filename).toBe("summary.txt");
    expect(Buffer.from(delivered[0]!.attachments![0]!.bytes).toString("utf8")).toBe("public summary");
  });

  it("fails closed with 422 when the PII scanner throws a runtime error on an upstream-fetched attachment", async () => {
    const upstream = await startAttachmentUpstream({
      att_any: {
        body: Buffer.from("normal content"),
        filename: "doc.txt",
        contentType: "text/plain",
      },
    });
    const localExternalSend = vi.fn();
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, {
      pii: makePiiProxy("UNUSED", true),
      localServices: {
        selfUploads: new LocalSelfUploadCache(),
        im: { sendExternalReply: localExternalSend },
      } as never,
    });
    cleanups.push(() => proxy.close());

    const res = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ externalRef: "ext_wx_999", text: "", attachments: ["att_any"] }),
    });
    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toMatchObject({ code: "PII_PLUGIN_FAILED" });
    expect(localExternalSend).not.toHaveBeenCalled();
  });
});

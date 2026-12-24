import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { MAIN_BOT_CAPABILITIES } from "../credentials/bot-policy.js";
import { CredentialBroker, startCredentialProxy, type RunningProxy } from "../credentials/credential-proxy.js";
import { LocalMachineService } from "../daemon/local-machine-service.js";
import { LocalCloneRuntime, type CloneManagedSession } from "./runtime.js";
import { cleanupCloneWorkspace } from "./workspace.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startHarness(options?: { cloudInboxStatus?: number }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-clone-proxy-"));
  const voucherDir = path.join(tmpDir, "vouchers");
  const mainWorkdir = path.join(tmpDir, "main-wd");
  fs.mkdirSync(mainWorkdir, { recursive: true });

  const upstreamRequests: Array<{ method: string; url: string; body: string }> = [];
  let cloudInboxStatus = options?.cloudInboxStatus ?? 200;

  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      upstreamRequests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
      if (req.url === "/api/community/users/me/inbox/pull") {
        if (cloudInboxStatus === 599) {
          res.writeHead(500, { "content-type": "application/json", "content-length": "999" });
          res.write('{"error":"partial');
          setTimeout(() => req.socket.destroy(), 15);
          return;
        }
        if (cloudInboxStatus !== 200) {
          res.writeHead(cloudInboxStatus, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "cloud down" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          messages: [{ seq: "#9", channel: "/demo#1234/general", sender: "@gus#1813", content: { text: "cloud hi" }, time: "2026-01-01T00:00:00Z" }],
          hasMore: false,
          acked: 0,
          pulledAt: "2026-01-01T00:00:00Z",
          failed: [],
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
    });
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const broker = new CredentialBroker({
    upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
    voucherDir,
  });

  const mainVch = broker.mint("bot-1", "main-launch", MAIN_BOT_CAPABILITIES, "rk_main");
  const mainWakes: string[] = [];
  let capturedCloneVoucherFile = "";
  let capturedCloneVoucher = "";

  const clones = new LocalCloneRuntime({
    stateDir: path.join(tmpDir, "clones-state"),
    broker,
    idleTimeoutMs: 0,
    stuckTurnTimeoutMs: 0,
    resolveMainAgent: () => ({
      handle: "Elwira#8700",
      name: "Elwira",
      runnerKey: "rk_main",
      capabilities: [...MAIN_BOT_CAPABILITIES],
      online: true,
      workingDirectory: mainWorkdir,
    }),
    openSession: async ({ voucher }) => {
      capturedCloneVoucherFile = voucher.voucherFile;
      capturedCloneVoucher = voucher.voucher;
      const session: CloneManagedSession = {
        onEvent: () => () => {},
        send: async () => {},
        close: async () => {},
      };
      return session;
    },
    deliverToMain: (_agentId, msg) => mainWakes.push(msg.text),
  });

  const settledEvents: Array<{ hasMore: boolean; emptyPull: boolean; drained: boolean }> = [];
  const proxy: RunningProxy = await startCredentialProxy(broker, {
    localServices: {
      machine: {} as never,
      pii: {
        filterWithResult: (_b, t) => ({ text: t, triggeredFilters: [] }),
        filterBatchWithResult: (_b, ts) => ({ texts: [...ts], triggeredFilters: [] }),
        local: () => ({ status: 200, body: { filters: [] } }),
      },
      im: { sendExternalReply: async () => ({ ok: false, status: 503, error: "off" }) },
      follow: { applyMutation: () => {} },
      memory: { commit: () => ({ no: 1, reset: false }) },
      clones,
      selfUploads: { get: () => null, put: () => {}, clear: () => {} } as never,
      wakeIngress: async () => "rejected",
    },
    onInboxPullSettled: (_agentId, _token, meta) => { settledEvents.push(meta); },
  });

  cleanups.push(async () => {
    await clones.closeAll();
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    cleanupCloneWorkspace(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return {
    proxy,
    broker,
    clones,
    mainVch,
    mainWakes,
    upstreamRequests,
    settledEvents,
    setCloudInboxStatus: (s: number) => { cloudInboxStatus = s; },
    getCloneVoucher: () => ({ voucher: capturedCloneVoucher, voucherFile: capturedCloneVoucherFile }),
  };
}

describe("Local Clones Proxy Contract & Security Boundaries", () => {
  it("isolates clone voucher file outside main voucher directory (P0-4) and enforces fail-closed clone read-only gate (P1-13)", async () => {
    const h = await startHarness();
    const createRes = await fetch(`${h.proxy.url}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "Audit security" }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { handle: string };
    expect(created.handle).toMatch(/^Elwira#8700#\d{4}$/);

    // P0-4: Clone voucher directory is completely separate from main voucher directory
    const cloneVch = h.getCloneVoucher();
    expect(path.dirname(cloneVch.voucherFile)).not.toBe(path.dirname(h.mainVch.voucherFile));
    expect(fs.readdirSync(path.dirname(cloneVch.voucherFile))).toEqual(["voucher.token"]);

    // Allowed cloud GET reads pass (including page list, doc read, structured GET /clones, and /.local/clones members)
    for (const allowedPath of [
      `/api/community/channels/resolve/messages?ref=${encodeURIComponent("/demo#1234/general")}`,
      "/api/community/pages",
      "/api/community/pages/pg_1/doc",
      "/__alook/local/clones",
      `/__alook/local/clones/members?ref=${encodeURIComponent("/.local/clones")}`,
    ]) {
      const allowedGet = await fetch(`${h.proxy.url}${allowedPath}`, {
        headers: { authorization: `Bearer ${cloneVch.voucher}` },
      });
      expect(allowedGet.status, `GET ${allowedPath}`).toBe(200);
    }

    // Unbound local-only clones are denied artifact:write (Pages mutations) and bot:self_admin (pages.delete).
    // Bound Owner Sidechat clones gain artifact:write for Pages create/edit while still denied pages.delete.
    const boundCloneVch = h.broker.mintClone("bot-1", created.handle, "rk_main", {
      ownerDmChannelId: "ch_sc_contract",
      ownerDmRef: "/.dm/gus#1813/#1",
      origin: "owner",
    });
    for (const [method, urlPath, body] of [
      ["POST", "/api/community/pages", JSON.stringify({ archiveAttachmentId: "att_1" })],
      ["PUT", "/api/community/pages/pg_1", JSON.stringify({ archiveAttachmentId: "att_2" })],
      ["PUT", "/api/community/pages/pg_1/doc", JSON.stringify({ markdown: "ok", ifMatch: "e1" })],
    ] as Array<[string, string, string?]>) {
      const unboundRes = await fetch(`${h.proxy.url}${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${cloneVch.voucher}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      expect(unboundRes.status, `unbound ${method} ${urlPath}`).toBe(403);

      const boundRes = await fetch(`${h.proxy.url}${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${boundCloneVch.voucher}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      expect(boundRes.status, `bound ${method} ${urlPath}`).toBe(200);
    }
    expect(
      (
        await fetch(`${h.proxy.url}/api/community/pages/pg_1`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${boundCloneVch.voucher}` },
        })
      ).status,
    ).toBe(403);
    h.broker.revoke(boundCloneVch.voucher);

    // Fail-closed: bot:self_admin / memory:write / external:comms are 403 capability_denied,
    // while out-of-scope channel/schedule writes for an unbound clone are 403 scope_denied.
    const blocked: Array<[string, string, "capability_denied" | "scope_denied", string?]> = [
      ["GET", "/__alook/local/pii", "capability_denied"],
      ["POST", "/__alook/local/commit", "capability_denied", JSON.stringify({ log: "x", reset: false })],
      ["POST", "/__alook/local/clones", "capability_denied", JSON.stringify({ purpose: "nested" })],
      ["DELETE", `/__alook/local/clones/${encodeURIComponent(created.handle)}`, "capability_denied"],
      ["POST", `/__alook/local/clones/${encodeURIComponent(created.handle)}/recover`, "capability_denied"],
      ["GET", "/__alook/local/clones/deleted", "capability_denied"],
      ["GET", "/api/community/bots/me/webhooks", "capability_denied"],
      ["GET", "/api/community/bots/me/webhooks/wh1/deliveries", "capability_denied"],
      ["GET", "/api/community/bots/me/webhooks/wh1/im-qr", "capability_denied"],
      ["PATCH", "/api/community/users/me/profile", "capability_denied", JSON.stringify({ bio: "nope" })],
      ["POST", "/api/community/channels/resolve/messages", "scope_denied", JSON.stringify({ channel: "/demo#1234/general", content: { text: "nope" } })],
      ["PATCH", `/api/community/channels/resolve?ref=${encodeURIComponent("/demo#1234/general/#1")}`, "scope_denied", JSON.stringify({ name: "nope" })],
      ["PUT", "/api/community/messages/resolve/properties", "scope_denied", JSON.stringify({ channel: "/demo#1234/general", seq: 1, property: { type: "emoji", value: "👍" } })],
      ["POST", "/api/community/schedule/events", "scope_denied", JSON.stringify({ title: "nope", sourceMessageRef: "/demo#1234/general#1" })],
    ];
    for (const [method, urlPath, expectedCode, body] of blocked) {
      const r = await fetch(`${h.proxy.url}${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${cloneVch.voucher}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      expect(r.status, `${method} ${urlPath}`).toBe(403);
      const j = (await r.json()) as { code: string; error: string };
      expect(j.code, `${method} ${urlPath}`).toBe(expectedCode);
    }

    // Revoking clone deletes its isolated voucher directory too
    await h.clones.deleteClone("bot-1", created.handle);
    expect(fs.existsSync(path.dirname(cloneVch.voucherFile))).toBe(false);
  });

  it("blocks ALL /.local/* variants (query ref/target/server & body properties/ack) from leaking to Alook cloud (P1-1)", async () => {
    const h = await startHarness();
    const cases: Array<[string, string, string?]> = [
      ["GET", `/api/community/channels/resolve/messages?ref=${encodeURIComponent("/.local/other")}`],
      ["GET", `/api/community/channels/resolve/messages?ref=${encodeURIComponent("/.local#1")}`],
      ["GET", `/api/community/channels/resolve/messages?ref=${encodeURIComponent("//.local/clones")}`],
      ["GET", `/api/community/channels/resolve/messages?ref=${encodeURIComponent("/.LOCAL/clones")}`],
      ["GET", `/api/community/channels/resolve/messages?ref=/ok%231234/g&ref=${encodeURIComponent("/.local/clones")}`],
      ["POST", `/api/community/channels/resolve/attachments?target=${encodeURIComponent("/.local/clones")}`, "{}"],
      ["GET", "/api/community/servers/resolve/channels?server=.local"],
      ["GET", "/api/community/servers/resolve/channels?server=.local/clones"],
      ["GET", "/api/community/servers/resolve/channels?server=.local%231"],
      ["GET", `/api/community/servers/resolve/channels?channel=${encodeURIComponent("/.local/clones")}`],
      ["GET", `/api/community/servers/resolve/channels?channel=${encodeURIComponent("/.LOCAL/clones")}`],
      ["GET", "/api/community/servers/resolve/members?server=.LOCAL"],
      ["POST", "/api/community/channels/resolve/messages", JSON.stringify({ channel: "/.local/other", content: { text: "secret" } })],
      ["POST", "/api/community/channels/resolve/messages", JSON.stringify({ channel: "/.local#1", content: { text: "secret" } })],
      ["POST", "/api/community/channels/resolve/messages", JSON.stringify({ channel: "//.local/clones", content: { text: "secret" } })],
      ["POST", "/api/community/channels/resolve/messages", JSON.stringify({ channel: "/.LOCAL/clones", content: { text: "secret" } })],
      ["PUT", "/api/community/messages/resolve/properties", JSON.stringify({ channel: "/.local/clones", seq: 1, property: { type: "emoji", value: "👍" } })],
      ["DELETE", "/api/community/messages/resolve/properties", JSON.stringify({ channel: "/.local/clones", seq: 1, property: { type: "emoji", value: "👍" } })],
      ["POST", "/api/community/users/me/inbox/ack", JSON.stringify({ cursors: [{ channel: "/.local/clones", seq: 1 }] })],
    ];
    for (const [method, urlPath, body] of cases) {
      const r = await fetch(`${h.proxy.url}${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${h.mainVch.voucher}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      expect(r.status, `${method} ${urlPath}`).toBe(404);
    }
    expect(h.upstreamRequests).toHaveLength(0);
  });

  it("routes CLI /.local/clones calls to /__alook/local/clones/*, enforces 409 alignment + local beacon ack, and keeps cloud WakeCoordinator pure (P1-5 & P1-6)", async () => {
    const h = await startHarness();
    const createRes = await fetch(`${h.proxy.url}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "Work" }),
    });
    const { handle: cloneHandle } = (await createRes.json()) as { handle: string };
    const cloneApi = createProxyServerApi({ proxyUrl: h.proxy.url, voucher: h.getCloneVoucher().voucher });
    const mainApi = createProxyServerApi({ proxyUrl: h.proxy.url, voucher: h.mainVch.voucher });

    // Main opens /.local/clones/#1 via standard ServerApi (routed locally -> 0 cloud hits)
    const rootSent = await mainApi.send({ channel: "/.local/clones", content: { text: "Task 1" } });
    expect(rootSent.state === "sent" && rootSent.message.seq).toBe("#1");
    expect(h.upstreamRequests).toHaveLength(0);

    // Clone replies in /.local/clones/#1 mentioning main (with replyToSeq wire field)
    const cloneSent = await cloneApi.send({
      channel: "/.local/clones/#1",
      content: { text: "@Elwira#8700 status ready" },
    });
    expect(cloneSent.state).toBe("sent");
    expect(h.mainWakes).toHaveLength(1);
    const beaconMatch = /\[ack:(l[0-9a-f]{3})\]/.exec(h.mainWakes[0]!);
    expect(beaconMatch).toBeTruthy();
    const localBeacon = beaconMatch![1]!;

    // Sending to /.local/clones/#1 without --ack hits 409 channel_not_aligned
    await expect(
      mainApi.send({ channel: "/.local/clones/#1", content: { text: "blind reply" } }),
    ).rejects.toMatchObject({ status: 409, code: "channel_not_aligned" });

    // Sending with --ack <localBeacon> + replyToSeq succeeds in one step (0 cloud hits)
    const aligned = await mainApi.send({
      channel: "/.local/clones/#1",
      content: { text: `@${cloneHandle} thanks` },
      replyToSeq: 2,
      ack: localBeacon,
    } as never);
    expect(aligned.state).toBe("sent");
    if (aligned.state === "sent") {
      expect(aligned.message.content.replyTo?.seq).toBe("#2");
    }
    expect(h.upstreamRequests).toHaveLength(0);

    // Clone inboxPull returns wire-compliant InboxPullResponse (with ackApplied array!) -> 0 cloud hits
    const clonePull = await cloneApi.inboxPull({});
    expect(Array.isArray(clonePull.ackApplied)).toBe(true);
    expect(clonePull.ackApplied!.length).toBeGreaterThanOrEqual(1);
    expect(h.upstreamRequests).toHaveLength(0);

    // P1-6: Same-turn PullSendAlignmentGuard blocks clone's immediate send to /.local/clones/#1,
    // while NOT blocking main bot (strictly partitioned by actor key!)
    await expect(
      cloneApi.send({ channel: "/.local/clones/#1", content: { text: "blind same-turn send" } }),
    ).rejects.toMatchObject({ status: 409, code: "channel_not_aligned" });
    const mainNotBlocked = await mainApi.send({ channel: "/.local/clones/#1", content: { text: "main unaffected" } });
    expect(mainNotBlocked.state).toBe("sent");

    // Wait past the 300ms parallel-turn window, ack main's new message, then clone sends normally
    await new Promise((r) => setTimeout(r, 320));
    const clonePull2 = await cloneApi.inboxPull({});
    expect(clonePull2.messages.some((m) => m.content.text === "main unaffected")).toBe(true);
    await new Promise((r) => setTimeout(r, 320));

    // P2-2: Already-consumed/stale local lxxx beacon on main inboxPull resolves locally (0 cloud hits!)
    const staleBeaconPull = await mainApi.inboxPull({ ack: localBeacon } as never);
    expect(Array.isArray(staleBeaconPull.ackApplied)).toBe(true);
    expect(h.upstreamRequests).toHaveLength(0);

    // Clone replies again -> plain main inboxPull with max=1 respects max without over-consuming local
    await cloneApi.send({ channel: "/.local/clones/#1", content: { text: "@Elwira#8700 follow up" } });
    const cappedPull = await mainApi.inboxPull({ max: 1 });
    expect(cappedPull.messages).toHaveLength(1);
    expect(cappedPull.messages[0]!.channel).toBe("/demo#1234/general");
    expect(cappedPull.hasMore).toBe(true);
    expect(h.settledEvents.at(-1)?.hasMore).toBe(false);

    // Full main inboxPull now returns the unconsumed local message alongside cloud
    const mergedPull = await mainApi.inboxPull({});
    expect(mergedPull.messages.some((m) => m.channel === "/demo#1234/general")).toBe(true);
    expect(mergedPull.messages.some((m) => m.channel === "/.local/clones/#1")).toBe(true);

    // Cloud 401 is NOT masked as 200 even when local unread exists; cloud 500 falls back with wire-compliant ackApplied
    await cloneApi.send({ channel: "/.local/clones/#1", content: { text: "@Elwira#8700 offline update" } });
    h.setCloudInboxStatus(401);
    await expect(mainApi.inboxPull({})).rejects.toMatchObject({ status: 401 });

    h.setCloudInboxStatus(500);
    const offlinePull = await mainApi.inboxPull({});
    expect(offlinePull.messages.map((m) => m.content.text)).toContain("@Elwira#8700 offline update");
    expect(Array.isArray(offlinePull.ackApplied)).toBe(true);

    // 5xx upstream mid-body socket reset (ECONNRESET) during local fallback must NOT throw uncaught error
    await cloneApi.send({ channel: "/.local/clones/#1", content: { text: "@Elwira#8700 mid-body reset update" } });
    h.setCloudInboxStatus(599);
    const resetPull = await mainApi.inboxPull({});
    expect(resetPull.messages.map((m) => m.content.text)).toContain("@Elwira#8700 mid-body reset update");
    await new Promise((r) => setTimeout(r, 40));

    // Invalid thread root seqs (#0, #-1, #1.5) are rejected with 400
    for (const badRef of ["/.local/clones/#0", "/.local/clones/#-1", "/.local/clones/#1.5"]) {
      const badRes = await fetch(`${h.proxy.url}/__alook/local/clones/messages?ref=${encodeURIComponent(badRef)}`, {
        headers: { authorization: `Bearer ${h.mainVch.voucher}` },
      });
      expect(badRes.status, badRef).toBe(400);
    }

    // Large (>32 KiB) local group chat message succeeds with no artificial 1 KiB / 8 KiB cap
    const largeLocal = await mainApi.send({
      channel: "/.local/clones",
      content: { text: `large-report:${"x".repeat(40_000)}` },
    });
    expect(largeLocal.state).toBe("sent");

    // channel history & channel member work seamlessly via ServerApi
    const hist = await mainApi.read({ channel: "/.local/clones/#1", limit: 10 });
    expect(hist.items.length).toBeGreaterThanOrEqual(3);
    const members = await mainApi.channelMember!({ channel: "/.local/clones" });
    expect(members.visibility).toBe("private");
    if (members.visibility === "private") {
      expect(members.members.map((m) => m.handle)).toContain(cloneHandle);
    }
  });

  it("distinguishes 415/413/400 invalid_json/400 purpose_required on /__alook/local/clones (P2 fixes)", async () => {
    const h = await startHarness();
    const r415 = await fetch(`${h.proxy.url}/__alook/local/clones`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${h.mainVch.voucher}`,
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body: "{}",
    });
    expect(r415.status).toBe(415);

    const rInvalidJson = await fetch(`${h.proxy.url}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: "{bad json",
    });
    expect(rInvalidJson.status).toBe(400);
    expect(((await rInvalidJson.json()) as { code: string }).code).toBe("invalid_json");

    const r413 = await fetch(`${h.proxy.url}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "x".repeat(40_000) }),
    });
    expect(r413.status).toBe(413);

    const rEmpty = await fetch(`${h.proxy.url}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "   " }),
    });
    expect(rEmpty.status).toBe(400);
    expect(((await rEmpty.json()) as { code: string }).code).toBe("purpose_required");

    // Empty/bare-hash replyToSeq is rejected with 400
    for (const badReply of ["", "#"]) {
      const rBadReply = await fetch(`${h.proxy.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/.local/clones", content: { text: "hi" }, replyToSeq: badReply }),
      });
      expect(rBadReply.status, `replyToSeq=${JSON.stringify(badReply)}`).toBe(400);
    }

    // P2-3: page, question, and invalid max are rejected with 400 on local endpoints
    const rPage = await fetch(`${h.proxy.url}/__alook/local/clones/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.local/clones", content: { text: "hi" }, page: { id: "page_1" } }),
    });
    expect(rPage.status).toBe(400);
    expect(((await rPage.json()) as { code: string }).code).toBe("pages_not_supported");

    const rQuestion = await fetch(`${h.proxy.url}/__alook/local/clones/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.local/clones", content: { text: "hi" }, question: { summary: "q" } }),
    });
    expect(rQuestion.status).toBe(400);
    expect(((await rQuestion.json()) as { code: string }).code).toBe("decision_cards_not_supported");

    const rInvalidMax = await fetch(`${h.proxy.url}/api/community/users/me/inbox/pull`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ ack: "l123", max: 0 }),
    });
    expect(rInvalidMax.status).toBe(400);
    expect(((await rInvalidMax.json()) as { code: string }).code).toBe("invalid_max");

    // UTF-8 BOM-prefixed JSON cannot bypass /.local/* body barrier, and schedule mutations block sourceMessageRef: "/.local/..."
    const bomBody = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ channel: "/.local/clones", seq: 1, property: { type: "mark", value: true } }), "utf8"),
    ]);
    const rBom = await fetch(`${h.proxy.url}/api/community/messages/resolve/properties`, {
      method: "PUT",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: bomBody,
    });
    expect(rBom.status).toBe(404);

    const rSched = await fetch(`${h.proxy.url}/api/community/schedule/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Ping", sourceMessageRef: "/.local/clones#1" }),
    });
    expect(rSched.status).toBe(404);
    expect(h.upstreamRequests.some((r) => r.url.includes("/schedule/events") || r.url.includes("/properties"))).toBe(false);
  });

  it("exposes soft-delete, list-deleted, and recover to owning parent bot while isolating cross-bot access", async () => {
    const h = await startHarness();
    const otherVch = h.broker.mint("bot-2", "other-launch", MAIN_BOT_CAPABILITIES, "rk_other").voucher;
    const req = (method: string, p: string, vch: string, body?: unknown) =>
      fetch(`${h.proxy.url}${p}`, {
        method,
        headers: { authorization: `Bearer ${vch}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

    const createRes = await req("POST", "/__alook/local/clones", h.mainVch.voucher, { purpose: "Recoverable task" });
    expect(createRes.status).toBe(200);
    const { handle } = (await createRes.json()) as { handle: string };
    const enc = encodeURIComponent(handle);

    expect((await req("DELETE", `/__alook/local/clones/${enc}`, otherVch)).status).toBe(404);
    const delRes = await req("DELETE", `/__alook/local/clones/${enc}`, h.mainVch.voucher);
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { deleted: boolean; handle: string; softDeleted: boolean; expiresAt: string };
    expect(delBody).toMatchObject({ deleted: true, handle, softDeleted: true });
    expect(Number.isFinite(Date.parse(delBody.expiresAt))).toBe(true);

    expect(((await (await req("GET", "/__alook/local/clones/deleted", h.mainVch.voucher)).json()) as { clones: Array<{ handle: string }> }).clones.map((c) => c.handle)).toEqual([handle]);
    expect(((await (await req("GET", "/__alook/local/clones/deleted", otherVch)).json()) as { clones: unknown[] }).clones).toEqual([]);
    expect((await req("POST", `/__alook/local/clones/${enc}/recover`, otherVch)).status).toBe(404);

    const recRes = await req("POST", `/__alook/local/clones/${enc}/recover`, h.mainVch.voucher);
    expect(recRes.status).toBe(200);
    expect(await recRes.json()).toMatchObject({ recovered: handle, handle, purpose: "Recoverable task", status: "idle" });

    const dupRec = await req("POST", `/__alook/local/clones/${enc}/recover`, h.mainVch.voucher);
    expect(dupRec.status).toBe(409);
    expect(((await dupRec.json()) as { code: string }).code).toBe("clone_already_active");
  });

  it("validates cross-agent POST /clones payloads, serves clone-readable GET /clones, and handles /machines/self locally or fails closed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-clone-xagent-proxy-"));
    const mainWorkdir = path.join(tmpDir, "main-wd");
    fs.mkdirSync(mainWorkdir, { recursive: true });
    const upstreamHits: string[] = [];
    const upstream = http.createServer((req, res) => {
      upstreamHits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as { port: number }).port;
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${port}`, voucherDir: path.join(tmpDir, "v") });
    const mainVch = broker.mint("bot-1", "l1", MAIN_BOT_CAPABILITIES, "rk_1");
    const machine = new LocalMachineService({
      machineId: "m_self_1",
      runtimeReport: [
        { id: "claude", version: "1.0", status: "healthy" },
        { id: "codex-cli", version: "1.0", status: "healthy" },
        { id: "codex", version: "0.9", status: "healthy" },
        { id: "opencode", version: "1.0", status: "healthy" },
        { id: "agy", version: "1.0", status: "unhealthy", lastError: "ENOENT" },
      ],
      discoverModels: async () => ({
        status: "healthy",
        version: "1.0",
        capabilities: {} as never,
        reasoning: { updateMode: "live_next_turn", defaultModelId: "gpt-5.4", models: [{ id: "gpt-5.4", supportedReasoningEfforts: [] }] },
      }),
    });
    let cloneVoucher = "";
    const clones = new LocalCloneRuntime({
      stateDir: path.join(tmpDir, "clones"),
      broker,
      machineService: machine,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_1",
        capabilities: [...MAIN_BOT_CAPABILITIES],
        online: true,
        backendId: "claude",
        model: "claude-opus-4-6",
        workingDirectory: mainWorkdir,
      }),
      openSession: async ({ clone, voucher }) => {
        cloneVoucher = voucher.voucher;
        return {
          backendId: (clone.override?.backendId ?? "claude") as never,
          configuredModel: clone.override ? (clone.override.model ?? null) : "claude-opus-4-6",
          onEvent: () => () => {},
          send: async () => {},
          close: async () => {},
        };
      },
      deliverToMain: () => true,
    });
    const proxyWithSelf = await startCredentialProxy(broker, {
      localServices: {
        machineId: "m_self_1",
        machine,
        clones,
        pii: {
          filterWithResult: (_b, t) => ({ text: t, triggeredFilters: [] }),
          filterBatchWithResult: (_b, ts) => ({ texts: [...ts], triggeredFilters: [] }),
          local: () => ({ status: 200, body: { filters: [] } }),
        },
        im: { sendExternalReply: async () => ({ ok: false, status: 503, error: "off" }) },
        follow: { applyMutation: () => {} },
        memory: { commit: () => ({ no: 1, reset: false }) },
        selfUploads: { get: () => null, put: () => {}, clear: () => {} } as never,
        wakeIngress: async () => "rejected",
      },
    });
    // Second proxy without machineId/machineService to prove /machines/self fails closed 400 with 0 upstream calls
    const proxyNoSelf = await startCredentialProxy(broker, {});
    cleanups.push(async () => {
      await clones.closeAll();
      await proxyWithSelf.close();
      await proxyNoSelf.close();
      await new Promise<void>((r) => upstream.close(() => r()));
      cleanupCloneWorkspace(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const post = (body: unknown) => fetch(`${proxyWithSelf.url}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    // Reject non-string, empty, retired, unhealthy, explicit-model-missing, and shell-injection payloads
    expect((await post({ purpose: "x", backend: 123 })).status).toBe(400);
    expect((await post({ purpose: "x", model: null })).status).toBe(400);
    expect((await post({ purpose: "x", backend: "" })).status).toBe(400);
    expect((await post({ purpose: "x", model: "opus&calc.exe" })).status).toBe(400);

    const retiredRes = await post({ purpose: "x", backend: "codex" });
    expect(retiredRes.status).toBe(400);
    expect(await retiredRes.json()).toMatchObject({
      code: "backend_not_available",
      availableBackends: ["claude", "codex-cli", "opencode"],
      hint: expect.stringContaining("platform machine --backends"),
    });

    const unhealthyRes = await post({ purpose: "x", backend: "agy" });
    expect(unhealthyRes.status).toBe(409);
    expect(await unhealthyRes.json()).toMatchObject({
      code: "backend_unhealthy",
      lastError: "ENOENT",
      availableBackends: ["claude", "codex-cli", "opencode"],
    });

    const modelReqRes = await post({ purpose: "x", backend: "opencode" });
    expect(modelReqRes.status).toBe(400);
    expect(await modelReqRes.json()).toMatchObject({ code: "model_required" });

    // Valid cross-agent create + structured clone-readable GET /__alook/local/clones
    const okRes = await post({ purpose: "Review diff", backend: "codex-cli", model: "gpt-5.4" });
    expect(okRes.status).toBe(200);
    const created = (await okRes.json()) as { handle: string; backend: string; model: string };
    expect(created).toMatchObject({ purpose: "Review diff", backend: "codex-cli", model: "gpt-5.4", status: "idle" });

    const cloneListRes = await fetch(`${proxyWithSelf.url}/__alook/local/clones`, {
      headers: { authorization: `Bearer ${cloneVoucher}` },
    });
    expect(cloneListRes.status).toBe(200);
    expect(await cloneListRes.json()).toEqual({
      clones: [expect.objectContaining({ handle: created.handle, purpose: "Review diff", status: "idle", backend: "codex-cli", model: "gpt-5.4", origin: "bot" })],
      total: 1,
    });

    // Self-machine sentinel resolves locally (<5ms, 0 upstream calls)
    const selfBackends = await fetch(`${proxyWithSelf.url}/api/community/machines/self`, {
      headers: { authorization: `Bearer ${mainVch.voucher}` },
    });
    expect(selfBackends.status).toBe(200);
    expect(await selfBackends.json()).toMatchObject({ machineId: "m_self_1" });

    const selfModelsGet = await fetch(`${proxyWithSelf.url}/api/community/machines/self/models?backend=codex-cli`, {
      headers: { authorization: `Bearer ${mainVch.voucher}` },
    });
    expect(selfModelsGet.status).toBe(200);

    const selfDiscover = await fetch(`${proxyWithSelf.url}/api/community/machines/self/discover-models?wait=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVch.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req-1", runtimeId: "codex-cli" }),
    });
    expect(selfDiscover.status).toBe(200);
    expect(await selfDiscover.json()).toMatchObject({ machineId: "m_self_1", backendId: "codex-cli" });

    // Without selfMachineId, /machines/self fails closed 400 and NEVER forwards to cloud upstream
    const failSelf = await fetch(`${proxyNoSelf.url}/api/community/machines/self`, {
      headers: { authorization: `Bearer ${mainVch.voucher}` },
    });
    expect(failSelf.status).toBe(400);
    expect(await failSelf.json()).toMatchObject({ code: "MACHINE_REQUIRED" });
    expect(upstreamHits).toEqual([]);
  });
});

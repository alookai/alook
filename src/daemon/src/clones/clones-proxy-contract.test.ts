import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { CredentialBroker, startCredentialProxy, type RunningProxy } from "../credentials/credential-proxy.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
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

  const mainVch = broker.mint("bot-1", "main-launch", ["read", "send", "attach", "server", "friend", "profile"], "rk_main");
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
      capabilities: ["read", "send", "attach", "server", "friend", "profile"],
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

    // Allowed cloud GET reads pass (including page list, doc read, schedule GET, structured GET /clones, and /.local/clones members)
    for (const allowedPath of [
      `/api/community/channels/resolve/messages?ref=${encodeURIComponent("/demo#1234/general")}`,
      "/api/community/pages",
      "/api/community/pages/pg_1/doc",
      "/api/community/schedule/events",
      "/api/community/schedule/events/ev_1",
      "/__alook/local/clones",
      `/__alook/local/clones/members?ref=${encodeURIComponent("/.local/clones")}`,
    ]) {
      const allowedGet = await fetch(`${h.proxy.url}${allowedPath}`, {
        headers: { authorization: `Bearer ${cloneVch.voucher}` },
      });
      expect(allowedGet.status, `GET ${allowedPath}`).toBe(200);
    }

    // Diff-only permission model: main-only self-resources & external comms -> 403 main_only_denied
    const mainOnlyBlocked: Array<[string, string, string?]> = [
      ["GET", "/__alook/local/pii"],
      ["POST", "/__alook/local/commit", JSON.stringify({ log: "x", reset: false })],
      ["POST", "/__alook/local/clones", JSON.stringify({ purpose: "nested" })],
      ["DELETE", `/__alook/local/clones/${encodeURIComponent(created.handle)}`],
      ["POST", `/__alook/local/clones/${encodeURIComponent(created.handle)}/recover`],
      ["GET", "/__alook/local/clones/deleted"],
      ["GET", "/api/community/bots/me/webhooks"],
      ["GET", "/api/community/bots/me/webhooks/wh1/deliveries"],
      ["GET", "/api/community/bots/me/webhooks/wh1/im-qr"],
      ["POST", "/api/community/bots/trigger-requests", JSON.stringify({})],
      ["PATCH", "/api/community/users/me/profile", JSON.stringify({ bio: "nope" })],
      ["GET", "/api/community/friends/accepted"],
      ["POST", "/api/community/messages/external-send", JSON.stringify({ externalRef: "ext_tg_1", text: "hi" })],
      ["POST", "/api/community/platform/feedback", JSON.stringify({ text: "fb" })],
      ["DELETE", "/api/community/channels/ch1/members/self"],
      ["POST", "/api/community/servers/s1/leave"],
      ["POST", "/api/community/servers", JSON.stringify({ name: "S" })],
      ["DELETE", "/api/community/pages/pg_1"],
      ["PATCH", "/api/community/schedule/events/ev_1", JSON.stringify({ title: "x" })],
      ["DELETE", "/api/community/schedule/events/ev_1"],
      ["POST", "/api/community/channels/ch_1/attachments/att_1", JSON.stringify({})],
    ];
    for (const [method, urlPath, body] of mainOnlyBlocked) {
      const r = await fetch(`${h.proxy.url}${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${cloneVch.voucher}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      expect(r.status, `${method} ${urlPath}`).toBe(403);
      expect(await r.json()).toMatchObject({ code: "main_only_denied" });
    }

    // Unbound local clone cannot perform ANY cloud write (channels, approvals, Pages, or schedule) -> 403 clone_channel_denied
    const unboundBlocked: Array<[string, string, string?]> = [
      [
        "POST",
        "/api/community/channels/resolve/messages",
        JSON.stringify({ channel: "/demo#1234/general", content: { text: "nope" } }),
      ],
      [
        "PATCH",
        `/api/community/channels/resolve?ref=${encodeURIComponent("/demo#1234/general/#1")}`,
        JSON.stringify({ name: "nope" }),
      ],
      [
        "PUT",
        "/api/community/messages/resolve/properties",
        JSON.stringify({ channel: "/demo#1234/general", seq: 1 }),
      ],
      [
        "POST",
        "/api/community/users/me/inbox/ack",
        JSON.stringify({ cursors: [{ channel: "/demo#1234/general", seq: 1 }] }),
      ],
      ["POST", "/api/community/bots/creation-requests", JSON.stringify({ requestId: "r1", bots: [] })],
      ["POST", "/api/community/servers/setup-requests", JSON.stringify({ requestId: "r2" })],
      ["POST", "/api/community/schedule/events", JSON.stringify({ title: "Check" })],
      ["POST", "/api/community/pages", JSON.stringify({ archiveAttachmentId: "att_1" })],
      ["PUT", "/api/community/pages/pg_1", JSON.stringify({ archiveAttachmentId: "att_2" })],
      ["PUT", "/api/community/pages/pg_1/doc", JSON.stringify({ markdown: "ok", ifMatch: "e1" })],
    ];
    for (const [method, urlPath, body] of unboundBlocked) {
      const r = await fetch(`${h.proxy.url}${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${cloneVch.voucher}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      expect(r.status, `${method} ${urlPath}`).toBe(403);
      expect(await r.json()).toMatchObject({ code: "clone_channel_denied" });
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
    h.upstreamRequests.length = 0;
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
    const otherVch = h.broker.mint("bot-2", "other-launch", ["read", "send"], "rk_other").voucher;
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
    const mainVch = broker.mint("bot-1", "l1", ["read", "send"], "rk_1");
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
        capabilities: ["read", "send"],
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
    upstreamHits.length = 0;
    const created = (await okRes.json()) as { handle: string; backend: string; model: string };
    expect(created).toMatchObject({ purpose: "Review diff", backend: "codex-cli", model: "gpt-5.4", status: "idle" });

    const cloneListRes = await fetch(`${proxyWithSelf.url}/__alook/local/clones`, {
      headers: { authorization: `Bearer ${cloneVoucher}` },
    });
    expect(cloneListRes.status).toBe(200);
    expect(await cloneListRes.json()).toEqual({
      clones: [expect.objectContaining({ handle: created.handle, purpose: "Review diff", status: "idle", backend: "codex-cli", model: "gpt-5.4" })],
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

  it("auto-binds Owner DM thread on clone create and enforces channel isolation, approvals, inbox, and PII", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-bound-clone-"));
    const mainWorkdir = path.join(tmpDir, "main");
    fs.mkdirSync(mainWorkdir, { recursive: true });
    let createChannelStatus = 201;
    const seen: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let body: Record<string, unknown> = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch {}
        seen.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
        if (req.method === "POST" && req.url === "/api/community/channels") {
          if (createChannelStatus !== 201) {
            res.writeHead(createChannelStatus, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "offline" }));
            return;
          }
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "ch_dm_42", ref: "/.dm/gus#1813/#42" }));
          return;
        }
        if (req.url === "/api/community/users/me/inbox/pull") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            messages: [{
              seq: "#3",
              channel: "/.dm/gus#1813/#42",
              sender: "@gus#1813",
              content: { text: "dm msg" },
              time: "2026-12-25T00:00:00Z",
            }],
            hasMore: false, markedCount: 0, ackApplied: [], ackFailed: [],
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ state: "sent", ok: true }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as { port: number }).port;
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${port}`, voucherDir: path.join(tmpDir, "v") });
    const mainVch = broker.mint("bot-1", "main", ["read", "send", "attach", "server"], "rk_1");
    const ackBeacons = new InboxAckBeaconStore();
    const vouchers = new Map<string, string>();
    const clones = new LocalCloneRuntime({
      stateDir: path.join(tmpDir, "clones"), broker, idleTimeoutMs: 0, stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Maia#6751", name: "Maia", runnerKey: "rk_1",
        capabilities: ["read", "send", "attach", "server"], online: true, workingDirectory: mainWorkdir,
      }),
      openSession: async ({ clone, voucher }) => {
        vouchers.set(clone.handle, voucher.voucher);
        return { onEvent: () => () => {}, send: async () => {}, close: async () => {} };
      },
      deliverToMain: () => true,
    });
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        machine: {} as never,
        clones,
        ackBeacons,
        pii: {
          filterWithResult: (_b, t) => ({
            text: t,
            triggeredFilters: t.includes("SECRET_PII") ? [{ id: "f1", name: "Sec" }] : [],
          }),
          filterBatchWithResult: (_b, ts) => ({
            texts: [...ts],
            triggeredFilters: ts.some((t) => t.includes("SECRET_PII")) ? [{ id: "f1", name: "Sec" }] : [],
          }),
          local: () => ({ status: 200, body: { filters: [] } }),
        },
        im: { sendExternalReply: async () => ({ ok: false, status: 503, error: "off" }) },
        follow: { applyMutation: () => {} },
        memory: { commit: () => ({ no: 1, reset: false }) },
        selfUploads: { get: () => null, put: () => {}, clear: () => {} } as never,
        wakeIngress: async () => "rejected",
      },
    });
    const noClonesProxy = await startCredentialProxy(broker, {});
    cleanups.push(async () => {
      await clones.closeAll();
      await proxy.close();
      await noClonesProxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. clone create calls POST /api/community/channels and persists ownerDmChannelId/ownerDmRef + snapshot channelId
    const created = await clones.createClone("bot-1", "Refactor daemon");
    expect(created.ownerDmRef).toBe("/.dm/gus#1813/#42");
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "/api/community/channels",
      body: { type: "thread", botId: "bot-1", name: "Refactor daemon" },
    });
    expect(clones.listActiveClones("bot-1")[0]?.ownerDmRef).toBe("/.dm/gus#1813/#42");
    expect((clones.listCloneSnapshots("bot-1")[0] as { channelId?: string }).channelId).toBe("ch_dm_42");
    const boundVch = vouchers.get(created.handle)!;

    // 2. Offline / 503 fallback still creates unbound local clone cleanly
    createChannelStatus = 503;
    const fallback = await clones.createClone("bot-1", "Offline task");
    expect(fallback.ownerDmRef).toBeUndefined();
    const unboundVch = vouchers.get(fallback.handle)!;

    // Unbound clone inbox/pull without clonesService returns 503 cleanly (never hangs)
    const noSvcPull = await fetch(`${noClonesProxy.url}/api/community/users/me/inbox/pull`, {
      method: "POST",
      headers: { authorization: `Bearer ${unboundVch}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(noSvcPull.status).toBe(503);

    const call = (vch: string, method: string, url: string, body?: unknown) =>
      fetch(`${proxy.url}${url}`, {
        method,
        headers: {
          authorization: `Bearer ${vch}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // 3. Bound clone single-channel isolation + Pages + scoped schedule + lastSpokeAt touch
    const dmRef = "/.dm/gus#1813/#42";
    const dmEnc = encodeURIComponent(dmRef);
    const otherEnc = encodeURIComponent("/demo#1234/general");
    const beforeSpokeAt = clones.store.getClone("bot-1", created.handle)!.lastSpokeAt;
    await new Promise((r) => setTimeout(r, 15));

    const allowedCalls: Array<[string, string, unknown]> = [
      ["POST", "/api/community/channels/resolve/messages", { channel: dmRef, content: { text: "hello" } }],
      ["POST", "/api/community/channels/ch_dm_42/messages", { channel: dmRef, content: { text: "by id" } }],
      ["POST", `/api/community/channels/resolve/attachments?target=${dmEnc}`, { filename: "a.txt" }],
      ["POST", `/api/community/channels/ch_dm_42/attachments?target=${dmEnc}`, { filename: "b.txt" }],
      ["PATCH", `/api/community/channels/resolve?ref=${dmEnc}`, { name: "New title" }],
      [
        "PUT",
        "/api/community/messages/resolve/properties?type=emoji",
        { channel: dmRef, seq: 1, property: { type: "emoji", value: "👍" } },
      ],
      [
        "DELETE",
        "/api/community/messages/resolve/properties?type=emoji",
        { channel: dmRef, seq: 1, property: { type: "emoji", value: "👍" } },
      ],
      [
        "POST",
        "/api/community/users/me/inbox/ack",
        { cursors: [{ channel: dmRef, channelId: "ch_dm_42", seq: 3 }] },
      ],
      ["POST", "/api/community/schedule/events", { title: "Check", sourceMessageRef: `${dmRef}#3` }],
      ["POST", "/api/community/schedule/events", { title: "Check2", messageRef: `${dmRef}#4` }],
      ["GET", "/api/community/schedule/events/ev_1", undefined],
      ["POST", "/api/community/pages", { archiveAttachmentId: "att_1" }],
      ["PUT", "/api/community/pages/pg_1", { archiveAttachmentId: "att_2" }],
      ["PUT", "/api/community/pages/pg_1/doc", { markdown: "ok", ifMatch: "e1" }],
    ];
    for (const [m, u, b] of allowedCalls) {
      expect((await call(boundVch, m, u, b)).status, `allow ${m} ${u}`).toBe(200);
    }
    expect(clones.store.getClone("bot-1", created.handle)!.lastSpokeAt).toBeGreaterThan(beforeSpokeAt);

    const deniedCalls: Array<[string, string, unknown]> = [
      ["POST", "/api/community/channels/resolve/messages", { channel: "/.dm/gus#1813", content: { text: "parent" } }],
      ["POST", "/api/community/channels/resolve/messages", { channel: `${dmRef}#1`, content: { text: "msg ref" } }],
      ["POST", "/api/community/channels/resolve/messages", { channel: "bad-ref", content: { text: "bad ref" } }],
      ["POST", "/api/community/channels/ch_other/messages", { channel: dmRef, content: { text: "wrong id" } }],
      [
        "POST",
        "/api/community/channels/resolve/messages?channelId=ch_other",
        { channel: dmRef, content: { text: "bad query id" } },
      ],
      ["POST", "/api/community/channels/ch_dm_42/attachments", { filename: "missing-target.txt" }],
      ["POST", `/api/community/channels/resolve/attachments?ref=${dmEnc}`, { filename: "ref-not-target.txt" }],
      [
        "POST",
        `/api/community/channels/resolve/attachments?ref=${dmEnc}&target=${otherEnc}`,
        { filename: "shadow.txt" },
      ],
      [
        "POST",
        `/api/community/channels/resolve/attachments?target=${dmEnc}&target=${dmEnc}`,
        { filename: "dup.txt" },
      ],
      ["POST", `/api/community/channels/ch_other/attachments?target=${dmEnc}`, { filename: "bad-cid.txt" }],
      ["PATCH", "/api/community/channels/resolve", { name: "missing ref" }],
      ["PATCH", `/api/community/channels/resolve?ref=${otherEnc}`, { name: "bad" }],
      ["PATCH", `/api/community/channels/resolve?ref=${dmEnc}&ref=${dmEnc}`, { name: "dup ref" }],
      ["PATCH", `/api/community/channels/resolve?ref=${dmEnc}&target=${otherEnc}`, { name: "shadow" }],
      ["PUT", "/api/community/messages/msg_raw/properties", { channel: dmRef, seq: 1 }],
      ["PUT", "/api/community/messages/resolve/properties", { channel: "/demo#1234/general", seq: 1 }],
      ["PUT", `/api/community/messages/resolve/properties?ref=${otherEnc}`, { channel: dmRef, seq: 1 }],
      [
        "POST",
        "/api/community/users/me/inbox/ack",
        { cursors: [{ channel: dmRef, channelId: "ch_other", seq: 3 }] },
      ],
      ["POST", "/api/community/users/me/inbox/ack", { cursors: [] }],
      ["POST", "/api/community/schedule/events", { title: "Missing ref" }],
      ["POST", "/api/community/schedule/events", { title: "No seq", sourceMessageRef: dmRef }],
      ["POST", "/api/community/schedule/events", { title: "Other", sourceMessageRef: "/demo#1234/general#1" }],
      [
        "POST",
        "/api/community/schedule/events",
        { title: "Shadow", sourceMessageRef: `${dmRef}#1`, messageRef: "/demo#1234/general#1" },
      ],
    ];
    for (const [m, u, b] of deniedCalls) {
      const r = await call(boundVch, m, u, b);
      expect(r.status, `deny ${m} ${u}`).toBe(403);
      expect(await r.json()).toMatchObject({ code: "clone_channel_denied" });
    }
    const badAckRes = await fetch(`${proxy.url}/api/community/users/me/inbox/ack`, {
      method: "POST",
      headers: { authorization: `Bearer ${boundVch}`, "content-type": "application/json" },
      body: "{bad",
    });
    expect(badAckRes.status).toBe(403);

    // Bound clone main-only schedule mutations + POST /api/community/channels proxy block (never reaches upstream)
    seen.length = 0;
    for (const [m, u, b] of [
      ["PATCH", "/api/community/schedule/events/ev_1", { title: "x" }],
      ["DELETE", "/api/community/schedule/events/ev_1", undefined],
      ["POST", "/api/community/machines/m_1/discover-models", {}],
    ] as const) {
      const r = await call(boundVch, m, u, b);
      expect(r.status, `mainOnly ${m} ${u}`).toBe(403);
      expect(await r.json()).toMatchObject({ code: "main_only_denied" });
    }
    // P1 #2: read-only clone voucher (no "send") cannot ack cloud cursors via /inbox/ack or /inbox/pull
    const roBound = broker.mintClone("bot-1", created.handle, "rk_1", ["read"], { channelId: "ch_dm_42", ref: dmRef });
    expect((await call(roBound.voucher, "POST", "/api/community/users/me/inbox/ack", {
      cursors: [{ channel: dmRef, channelId: "ch_dm_42", seq: 1 }],
    })).status).toBe(403);
    expect((await call(roBound.voucher, "POST", "/api/community/users/me/inbox/pull", { ackPulled: true })).status).toBe(403);
    expect((await call(roBound.voucher, "POST", "/api/community/users/me/inbox/pull", { ack: "ab12" })).status).toBe(403);
    expect((await call(roBound.voucher, "POST", "/api/community/users/me/inbox/pull", {})).status).toBe(200);
    // P1 #1: malformed cursor ref never matches null === null on clone beacon expansion
    const badRefClone = broker.mintClone("bot-1", "BadRef#0001#9999", "rk_1", ["read", "send"], {
      channelId: "ch_x",
      ref: "not-a-valid-ref",
    });
    ackBeacons.commitAccepted("bot-1::clone:badref#0001#9999", "zz99", [{ channel: "also-invalid", seq: 1 }]);
    seen.length = 0;
    await call(badRefClone.voucher, "POST", "/api/community/users/me/inbox/pull", { ack: "zz99" });
    expect(seen.at(-1)?.body.ackCursors).toBeUndefined();
    seen.length = 0;
    const createChanViaProxy = await call(boundVch, "POST", "/api/community/channels", { type: "thread", name: "x" });
    expect(createChanViaProxy.status).toBe(404);
    expect(seen).toHaveLength(0);

    // 4. Approval cards inject authoritative targetChannelId (with & without PII) + preserve PII filtering
    seen.length = 0;
    const cardRes = await call(boundVch, "POST", "/api/community/bots/creation-requests", {
      requestId: "r1",
      targetChannelId: "ch_spoof",
      bots: [],
    });
    expect(cardRes.status).toBe(200);
    expect(seen.at(-1)?.body.targetChannelId).toBe("ch_dm_42");
    const noPiiCard = await fetch(`${noClonesProxy.url}/api/community/bots/creation-requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${boundVch}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "r_np" }),
    });
    expect(noPiiCard.status).toBe(200);
    expect(seen.at(-1)?.body.targetChannelId).toBe("ch_dm_42");
    const badCard = await fetch(`${noClonesProxy.url}/api/community/bots/creation-requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${boundVch}`, "content-type": "application/json" },
      body: "[]",
    });
    expect(badCard.status).toBe(400);
    expect(
      (await call(boundVch, "POST", "/api/community/servers/setup-requests", { requestId: "r2", name: "SECRET_PII" }))
        .status,
    ).toBe(422);
    expect(
      (await call(boundVch, "POST", "/api/community/channels/resolve/messages", {
        channel: dmRef,
        content: { text: "SECRET_PII" },
      })).status,
    ).toBe(422);

    // 5. inbox/pull isolation + recoverClone returns ownerDmRef
    const cloneActorKey = `bot-1::clone:${created.handle.toLowerCase()}`;
    ackBeacons.commitAccepted(cloneActorKey, "ab12", [
      { channel: dmRef, channelId: "ch_dm_42", seq: 3 },
      { channel: "/demo#1234/general", channelId: "ch_other", seq: 9 },
    ]);
    clones.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${created.handle} local ping` });
    seen.length = 0;
    const boundPull = await call(boundVch, "POST", "/api/community/users/me/inbox/pull", {
      ack: "ab12",
      excludeChannelIds: ["ch_x"],
    });
    expect(boundPull.status).toBe(200);
    const boundPullBody = (await boundPull.json()) as { messages: Array<{ channel: string }> };
    expect(boundPullBody.messages.map((m) => m.channel)).toEqual([dmRef, "/.local/clones"]);
    expect(seen.at(-1)?.body).toMatchObject({
      channelId: "ch_dm_42",
      ackCursors: [{ channel: dmRef, channelId: "ch_dm_42", seq: 3 }],
    });
    expect(seen.at(-1)?.body.excludeChannelIds).toBeUndefined();

    seen.length = 0;
    const mainPull = await call(mainVch.voucher, "POST", "/api/community/users/me/inbox/pull", {
      excludeChannelIds: ["ch_prev"],
    });
    expect(mainPull.status).toBe(200);
    expect(seen.at(-1)?.body).toMatchObject({
      excludeDmChildThreads: true,
      excludeChannelIds: ["ch_prev", "ch_dm_42"],
    });
    expect(clones.store.findByOwnerDmChannelId("bot-1", "ch_missing")).toBeNull();

    // P0 #5: soft-deleted bound clone remains excluded from main-bot inbox/pull until recovered/purged
    await clones.deleteClone("bot-1", created.handle);
    expect(clones.listActiveOwnerDmChannelIds("bot-1")).toContain("ch_dm_42");
    const recovered = clones.recoverClone("bot-1", created.handle);
    expect(recovered.ownerDmRef).toBe(dmRef);
  });
});

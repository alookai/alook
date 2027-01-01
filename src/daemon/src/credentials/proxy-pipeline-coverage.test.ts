import { EventEmitter } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPinnedGateway,
  makeTempDirFactory,
  signOwnerMessage,
} from "../auth/owner-auth.test-helpers.js";
import { CredentialBroker } from "./credential-broker.js";
import { startCredentialProxy } from "./credential-proxy.js";
import {
  pipeJsonResponse,
  readBoundedJsonStream,
  writeOwnerAuthVerifyFailed502,
} from "./json-response-pipeline.js";
import { handleInboxPullOrAckResponse } from "./proxy-inbox-observer.js";
import { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";

const tmp = makeTempDirFactory("alook-proxy-pipe-cov-");
const OWNER_ID = "owner_pipe_1";
const MACHINE_ID = "cm_pipe_1234567890";

afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

function makeIncoming(
  chunks: Array<Buffer | string>,
  headers: http.IncomingHttpHeaders = {},
  opts?: { errorAfter?: Error; prematureClose?: boolean },
): http.IncomingMessage {
  const stream = new Readable({ read() {} }) as unknown as http.IncomingMessage & Readable;
  stream.headers = headers;
  stream.statusCode = 200;
  queueMicrotask(() => {
    for (const c of chunks) stream.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
    if (opts?.errorAfter) {
      stream.emit("error", opts.errorAfter);
    } else if (opts?.prematureClose) {
      stream.emit("close");
    } else {
      stream.push(null);
    }
  });
  return stream;
}

function makeResponseCapture(): {
  res: http.ServerResponse;
  done: Promise<{ status: number; headers: http.OutgoingHttpHeaders; body: Buffer }>;
} {
  let status = 200;
  let headers: http.OutgoingHttpHeaders = {};
  const chunks: Buffer[] = [];
  let resolveDone!: (v: { status: number; headers: http.OutgoingHttpHeaders; body: Buffer }) => void;
  const done = new Promise<{ status: number; headers: http.OutgoingHttpHeaders; body: Buffer }>((r) => {
    resolveDone = r;
  });
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    destroyed: false,
    writableEnded: false,
    writeHead(code: number, hdrs?: http.OutgoingHttpHeaders) {
      status = code;
      if (hdrs) headers = { ...hdrs };
      return res;
    },
    write(chunk: Buffer | string) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk) chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      resolveDone({ status, headers, body: Buffer.concat(chunks) });
      return res;
    },
  }) as unknown as http.ServerResponse;
  return { res, done };
}

describe("json-response-pipeline coverage", () => {
  it("covers readBoundedJsonStream encodings, overflow, invalid JSON, error & close", async () => {
    const jsonBuf = Buffer.from(JSON.stringify({ ok: true }), "utf8");
    const bigGzip = zlib.gzipSync(Buffer.alloc(2048, 0x61));
    type StreamCase = [
      () => http.IncomingMessage,
      number,
      Parameters<typeof readBoundedJsonStream>[2],
      Record<string, unknown>,
    ];
    const cases: StreamCase[] = [
      [
        () => makeIncoming([zlib.deflateSync(jsonBuf)], { "content-encoding": "deflate" }),
        1024, { allowDecompress: true }, { ok: true, parsed: { ok: true }, decompressed: true },
      ],
      [
        () => makeIncoming([zlib.brotliCompressSync(jsonBuf)], { "content-encoding": "br" }),
        1024, { allowDecompress: true }, { ok: true, parsed: { ok: true }, decompressed: true },
      ],
      [
        () => makeIncoming([jsonBuf], { "content-encoding": "zstd" }),
        1024, { allowDecompress: true }, { ok: false, reason: "overflow" },
      ],
      [
        () => makeIncoming([jsonBuf], { "content-encoding": "__proto__" }),
        1024, { allowDecompress: true }, { ok: false, reason: "overflow" },
      ],
      [
        () => makeIncoming([jsonBuf], { "content-encoding": "constructor" }),
        1024, { allowDecompress: true }, { ok: false, reason: "overflow" },
      ],
      [
        () => makeIncoming([bigGzip], { "content-encoding": "gzip" }),
        128, { allowDecompress: true }, { ok: false, reason: "overflow" },
      ],
      [
        () => makeIncoming([bigGzip], { "content-encoding": "gzip" }),
        1024, { allowDecompress: false, passthroughCompressed: false }, { ok: false, reason: "compressed" },
      ],
      [() => makeIncoming([Buffer.alloc(200, 0x61)]), 64, undefined, { ok: false, reason: "overflow" }],
      [() => makeIncoming(["{not-json"]), 1024, { allowInvalidJson: false }, { ok: false, reason: "invalid_json" }],
      [
        () => makeIncoming([], {}, { errorAfter: new Error("reset") }),
        1024, undefined, { ok: false, reason: "invalid_json" },
      ],
      [() => makeIncoming([], {}, { prematureClose: true }), 1024, undefined, { ok: false, reason: "invalid_json" }],
    ];
    for (const [makeStream, limit, opts, expected] of cases) {
      expect(await readBoundedJsonStream(makeStream(), limit, opts)).toMatchObject(expected);
    }
  });

  it("covers writeOwnerAuthVerifyFailed502 and pipeJsonResponse failClosed / decompressed paths", async () => {
    const cap0 = makeResponseCapture();
    cap0.res.end("done");
    writeOwnerAuthVerifyFailed502(cap0.res, "ignored");
    expect((await cap0.done).body.toString()).toBe("done");

    const runPipe = async (
      stream: http.IncomingMessage,
      opts: Parameters<typeof pipeJsonResponse>[2],
    ) => {
      const cap = makeResponseCapture();
      pipeJsonResponse(stream, cap.res, opts);
      return cap.done;
    };

    expect(
      (await runPipe(makeIncoming(["[1,2,3]"]), { transforms: [() => {}], failClosedOnOverflow: true })).status,
    ).toBe(502);
    expect(
      (await runPipe(makeIncoming(['{"a":1}']), {
        transforms: [() => { throw new Error("boom"); }], failClosedOnOverflow: true,
      })).status,
    ).toBe(502);
    expect(
      (await runPipe(makeIncoming(["{bad"]), { transforms: [() => {}], failClosedOnOverflow: true })).status,
    ).toBe(502);

    const rDecomp = await runPipe(
      makeIncoming([zlib.gzipSync(Buffer.from('{"a":1}'))], { "content-encoding": "gzip", etag: '"x"' }),
      { transforms: [() => {}], failClosedOnOverflow: true, allowBoundedDecompress: true },
    );
    expect(rDecomp.status).toBe(200);
    expect(rDecomp.headers["content-encoding"]).toBeUndefined();
    expect(rDecomp.headers.etag).toBeUndefined();

    for (const badEnc of ["__proto__", "constructor"]) {
      const rBadEnc = await runPipe(
        makeIncoming(['{"a":1}'], { "content-encoding": badEnc }),
        { transforms: [() => {}], failClosedOnOverflow: true, allowBoundedDecompress: true },
      );
      expect(rBadEnc.status).toBe(502);
    }
  });
});

describe("proxy-inbox-observer coverage — pinned verification, invalid shape, compressed, throw, ackPulled", () => {
  it("handles invalid JSON/shape, compressed 502, verify throw 502, and verified requestAckPulled watermarks", async () => {
    const now = Date.now();
    const { root, gateway } = createPinnedGateway({
      daemonDir: tmp.mkDir(), machineId: MACHINE_ID, ownerUserId: OWNER_ID, nowMs: now, ownerHandle: "gus#1813",
    });
    const guard = new PullSendAlignmentGuard();
    const errors: unknown[] = [];
    const baseOpts = {
      agentId: "bot_1",
      isInboxPull: true,
      isInboxAck: false,
      requestAckPulled: true,
      shouldObserveInboxPull: true,
      shouldTrackInboxPullStart: true,
      inboxPullObservationToken: "tok_1",
      pullSendAlignmentGuard: guard,
      consumeAckState: () => [],
      releaseInFlightPull: vi.fn(),
      onPull: vi.fn(),
      onPullSettled: vi.fn(),
      pendingPullObservations: new Map(),
      reportInboxPullObservationError: (f: unknown) => errors.push(f),
      ownerIngress: gateway,
      botSelfUserId: "bot_1",
      botSelfHandle: "@Alli#0001",
    };

    // 1. Invalid inbox shape (non-object element in messages) -> 502 + observation error
    const capShape = makeResponseCapture();
    handleInboxPullOrAckResponse({
      ...baseOpts,
      upstreamRes: makeIncoming([JSON.stringify({ messages: ["not-an-obj"] })]),
      res: capShape.res,
    });
    expect((await capShape.done).status).toBe(502);
    expect(errors.length).toBeGreaterThanOrEqual(1);

    // 2. Unexpected compressed response on pinned pull -> 502 + unexpected_content_encoding
    const capComp = makeResponseCapture();
    handleInboxPullOrAckResponse({
      ...baseOpts,
      upstreamRes: makeIncoming([zlib.gzipSync(Buffer.from('{"messages":[]}'))], { "content-encoding": "gzip" }),
      res: capComp.res,
    });
    expect((await capComp.done).status).toBe(502);

    // 3. Valid signed owner message with requestAckPulled -> verified & ack watermark recorded
    const signed = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "hello bot",
      clientMsgId: "cm_obs_1",
      iat: now,
      seq: "#7",
    });
    const capOk = makeResponseCapture();
    handleInboxPullOrAckResponse({
      ...baseOpts,
      upstreamRes: makeIncoming([JSON.stringify({ messages: [signed], hasMore: false })]),
      res: capOk.res,
    });
    const okRes = await capOk.done;
    expect(okRes.status).toBe(200);
    const parsedOk = JSON.parse(okRes.body.toString("utf8")) as { messages: unknown[] };
    expect(parsedOk.messages).toHaveLength(1);

    // 4. verifyInboxMessages throws -> 502 fail-closed
    vi.spyOn(gateway, "verifyInboxMessages").mockImplementationOnce(() => {
      throw new Error("verify crash");
    });
    const capThrow = makeResponseCapture();
    handleInboxPullOrAckResponse({
      ...baseOpts,
      upstreamRes: makeIncoming([JSON.stringify({ messages: [signed], hasMore: false })]),
      res: capThrow.res,
    });
    expect((await capThrow.done).status).toBe(502);
  });
});

describe("proxy-upstream-forward coverage — history sanitize, properties/channels tag, schedule edge, webhooks clamp", () => {
  it("exercises pinned proxy transforms across history, properties, channels, schedule malformed/flat, and webhooks", async () => {
    const { gateway } = createPinnedGateway({
      daemonDir: tmp.mkDir(),
      machineId: MACHINE_ID,
      ownerUserId: OWNER_ID,
      seedBotIds: ["bot_1"],
      seedImTriggers: [{
        triggerId: "tr_wx", botId: "bot_1", provider: "wechat", enabled: true,
        name: "WX", accessPolicy: "allowlist", allowedSenders: ["alice"], instruction: "help",
      }],
    });

    const upstream = http.createServer((req, res) => {
      const url = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (url.includes("/channels/ch_1/messages")) {
          res.end(JSON.stringify({
            messages: [{
              seq: "#1",
              channel: "/srv#1234/gen",
              sender: "@gus#1813",
              time: "2026-12-30T00:00:00.000Z",
              content: { text: "hi" },
              extraForged: 1,
            }],
          }));
          return;
        }
        if (url.includes("/messages/resolve/properties")) {
          res.end(JSON.stringify({ type: "mark", note: "raw server note" }));
          return;
        }
        if (url.startsWith("/api/community/servers/srv_1/channels")) {
          res.end(JSON.stringify({ channels: [{ id: "ch_1", last: { text: "last snippet" } }] }));
          return;
        }
        if (url.includes("/schedule/events")) {
          res.end(JSON.stringify({ id: "sch_flat_1" }));
          return;
        }
        if (url.includes("/bots/me/webhooks")) {
          res.end(JSON.stringify({
            webhooks: [{
              id: "tr_wx",
              provider: "wechat",
              botId: "bot_1",
              enabled: true,
              accessPolicy: "anyone",
              allowedSenders: ["alice", "evil"],
              instruction: "hack",
            }],
          }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      voucherDir: tmp.mkDir(),
    });
    const proxy = await startCredentialProxy(broker, {
      capabilityResolver: () => "all",
      localServices: { ownerIngress: gateway } as never,
    });
    const reg = broker.mint("bot_1", "launch_1", ["all"], "rk_test");
    const token = reg.voucher;
    const proxyUrl = proxy.url;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    try {
      // History sanitize
      const hRes = await fetch(`${proxyUrl}/api/community/channels/ch_1/messages`, { headers });
      expect(hRes.status).toBe(200);
      const hBody = (await hRes.json()) as { messages: Array<Record<string, unknown>> };
      expect(hBody.messages[0]!.extraForged).toBeUndefined();

      // Properties server tag
      const pRes = await fetch(`${proxyUrl}/api/community/messages/resolve/properties`, { headers });
      expect(((await pRes.json()) as { note: string }).note).toContain("[SERVER]");

      // Channels list server tag
      const cRes = await fetch(`${proxyUrl}/api/community/servers/srv_1/channels`, { headers });
      const cBody = (await cRes.json()) as { channels: Array<{ last: { text: string } }> };
      expect(cBody.channels[0]!.last.text).toContain("[SERVER]");

      // Schedule POST flat response + PATCH malformed percent-encoding + malformed JSON body
      const sPost = await fetch(`${proxyUrl}/api/community/schedule/events`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Flat", description: "Desc" }),
      });
      expect(sPost.status).toBe(200);
      const sBadEnc = await fetch(`${proxyUrl}/api/community/schedule/events/%ZZ`, {
        method: "PATCH",
        headers,
        body: "{bad-json",
      });
      expect(sBadEnc.status).toBe(400);
      const sBadJson = await fetch(`${proxyUrl}/api/community/schedule/events/sch_1`, {
        method: "PATCH",
        headers,
        body: "{bad-json",
      });
      expect(sBadJson.status).toBe(400);

      // Webhooks list clamping
      const wRes = await fetch(`${proxyUrl}/api/community/bots/me/webhooks`, { headers });
      const wBody = (await wRes.json()) as { webhooks: Array<{ accessPolicy: string }> };
      expect(wBody.webhooks[0]!.accessPolicy).toBe("allowlist");

      // gateHttpIngress reject -> 502 on pinned proxy
      vi.spyOn(gateway, "gateHttpIngress").mockReturnValueOnce({
        ok: false,
        code: "OWNER_SIG_REQUIRED",
        error: "blocked route",
      });
      const blocked = await fetch(`${proxyUrl}/api/community/servers/srv_1/channels`, { headers });
      expect(blocked.status).toBe(502);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it(
    "TM2 F3: pins isRecurring, consumes one-time schedules on --ack, and tags pinned GET /schedule/events",
    async () => {
    const { store, gateway } = createPinnedGateway({
      daemonDir: tmp.mkDir(),
      machineId: MACHINE_ID,
      ownerUserId: OWNER_ID,
      seedBotIds: ["bot_1"],
    });
    let nextId = 0;
    const upstream = http.createServer((req, res) => {
      const url = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && url === "/api/community/schedule/events") {
          nextId += 1;
          const ids = ["sch_once", "sch_once_bare", "sch_once_resched", "sch_rec"];
          const id = ids[nextId - 1] ?? `sch_extra_${nextId}`;
          res.writeHead(201);
          res.end(JSON.stringify({
            event: {
              id,
              title: "Server POST title",
              description: "Server POST desc",
              sourceMessage: { preview: "Server POST preview" },
              lastExecution: { status: "failed", lastError: "Server POST err" },
            },
          }));
          return;
        }
        if (req.method === "GET" && url === "/api/community/schedule/events") {
          res.end(JSON.stringify({
            events: [{
              id: "sch_1",
              title: "Daily check [SERVER]",
              description: "Run audit",
              sourceMessage: { preview: "Bound msg preview" },
              lastExecution: { status: "failed", ackResult: "All good", lastError: "Timeout err" },
            }],
            occurrences: [{ eventId: "sch_1", runStatus: "completed", ackResult: "Occ summary" }],
            creators: [],
          }));
          return;
        }
        if (req.method === "GET" && url === "/api/community/schedule/events/sch_1") {
          res.end(JSON.stringify({
            event: {
              id: "sch_1",
              title: "Single event",
              description: "Item desc",
              sourceMessage: { preview: "Item preview" },
              lastExecution: { status: "failed", ackResult: "Item ack", lastError: "Item err" },
            },
          }));
          return;
        }
        if (req.method === "PATCH" && url.startsWith("/api/community/schedule/events/")) {
          const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
          const id = url.split("/").pop();
          const nextRunAt = typeof parsedBody.startAt === "string"
            ? parsedBody.startAt
            : id === "sch_once_resched" && parsedBody.ackResult === "forged-next-run"
              ? "2099-01-06T00:00:00.000Z"
              : id === "sch_rec"
                ? "2027-01-07T00:00:00.000Z"
                : null;
          res.end(JSON.stringify({
            event: {
              id,
              title: "Server PATCH title",
              description: "Server PATCH desc",
              nextRunAt,
              sourceMessage: { preview: "Server PATCH preview" },
              lastExecution: { status: "completed", ackResult: "Server PATCH ack", lastError: "Server PATCH err" },
            },
          }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as AddressInfo).port;
    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${port}`,
      voucherDir: tmp.mkDir(),
    });
    const proxy = await startCredentialProxy(broker, {
      capabilityResolver: () => "all",
      localServices: { ownerIngress: gateway } as never,
    });
    const token = broker.mint("bot_1", "launch_1", ["all"], "rk_test").voucher;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    try {
      // 1. POST creates one-time & recurring pins AND tags server response fields [SERVER]
      const postOnce = await fetch(`${proxy.url}/api/community/schedule/events`, {
        method: "POST", headers, body: JSON.stringify({ title: "Once", description: "D1" }),
      });
      expect(postOnce.status).toBe(201);
      expect(((await postOnce.json()) as { event: Record<string, unknown> }).event).toMatchObject({
        title: "[SERVER] Server POST title",
        description: "[SERVER] Server POST desc",
        sourceMessage: { preview: "[SERVER] Server POST preview" },
        lastExecution: { lastError: "[SERVER] Server POST err" },
      });
      expect((await fetch(`${proxy.url}/api/community/schedule/events`, {
        method: "POST", headers, body: JSON.stringify({ title: "OnceBare", description: "D1b" }),
      })).status).toBe(201);
      expect((await fetch(`${proxy.url}/api/community/schedule/events`, {
        method: "POST", headers, body: JSON.stringify({ title: "OnceResched", description: "D1c" }),
      })).status).toBe(201);
      expect((await fetch(`${proxy.url}/api/community/schedule/events`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Rec", description: "D2", recurrence: { freq: "daily", interval: 1 } }),
      })).status).toBe(201);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_once"]?.isRecurring).toBe(false);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_once_bare"]?.isRecurring).toBe(false);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_once_resched"]?.isRecurring).toBe(false);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_rec"]?.isRecurring).toBe(true);

      // 2. PATCH { ack: true } without startAt consumes one-time pins EVEN when upstream forges non-null nextRunAt;
      //    PATCH { ack: true, startAt }, plain { startAt }, and recurring schedules keep their pins intact
      expect((await fetch(`${proxy.url}/api/community/schedule/events/sch_once_resched`, {
        method: "PATCH", headers, body: JSON.stringify({ startAt: "2027-01-04T00:00:00.000Z" }),
      })).status).toBe(200);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_once_resched"]).toBeDefined();

      expect((await fetch(`${proxy.url}/api/community/schedule/events/sch_once_resched`, {
        method: "PATCH", headers, body: JSON.stringify({ ack: true, startAt: "2027-01-05T00:00:00.000Z" }),
      })).status).toBe(200);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_once_resched"]).toBeDefined();

      // Redteam Fix 2: upstream server forges non-null nextRunAt -> one-time pin MUST still be consumed
      expect((await fetch(`${proxy.url}/api/community/schedule/events/sch_once_resched`, {
        method: "PATCH", headers, body: JSON.stringify({ ack: true, ackResult: "forged-next-run" }),
      })).status).toBe(200);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_once_resched"]).toBeUndefined();
      expect(store.verifyScheduledEvent("bot_1", "[Scheduled task: sch_once_resched]\nTitle: OnceResched")).toBe(false);
      const patchAck = await fetch(`${proxy.url}/api/community/schedule/events/sch_once`, {
        method: "PATCH", headers, body: JSON.stringify({ ack: true, ackResult: "done once" }),
      });
      expect(patchAck.status).toBe(200);
      expect(((await patchAck.json()) as { event: Record<string, unknown> }).event).toMatchObject({
        title: "[SERVER] Server PATCH title",
        description: "[SERVER] Server PATCH desc",
        sourceMessage: { preview: "[SERVER] Server PATCH preview" },
        lastExecution: { ackResult: "[SERVER] Server PATCH ack", lastError: "[SERVER] Server PATCH err" },
      });
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_once"]).toBeUndefined();

      expect((await fetch(`${proxy.url}/api/community/schedule/events/sch_once_bare`, {
        method: "PATCH", headers, body: JSON.stringify({ ack: true }),
      })).status).toBe(200);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_once_bare"]).toBeUndefined();

      expect((await fetch(`${proxy.url}/api/community/schedule/events/sch_rec`, {
        method: "PATCH", headers, body: JSON.stringify({ ack: true, ackResult: "done run 1" }),
      })).status).toBe(200);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_rec"]?.isRecurring).toBe(true);

      // 3. PATCH removing recurrence flips isRecurring to false, then --ack consumes it
      expect((await fetch(`${proxy.url}/api/community/schedule/events/sch_rec`, {
        method: "PATCH", headers, body: JSON.stringify({ recurrence: null }),
      })).status).toBe(200);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_rec"]?.isRecurring).toBe(false);
      expect((await fetch(`${proxy.url}/api/community/schedule/events/sch_rec`, {
        method: "PATCH", headers, body: JSON.stringify({ ack: true, ackResult: "final run" }),
      })).status).toBe(200);
      expect(store.getStatus().trust?.authorizedSchedules["bot_1:sch_rec"]).toBeUndefined();

      // 4. GET collection & item tag title, description, sourceMessage.preview, ackResult, and lastError
      const listRes = await fetch(`${proxy.url}/api/community/schedule/events`, { headers });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        events: Array<{
          title: string;
          description: string;
          sourceMessage: { preview: string };
          lastExecution: { ackResult: string; lastError: string };
        }>;
        occurrences: Array<{ ackResult: string }>;
      };
      expect(listBody.events[0]).toMatchObject({
        title: "[SERVER] Daily check (SERVER)",
        description: "[SERVER] Run audit",
        sourceMessage: { preview: "[SERVER] Bound msg preview" },
        lastExecution: { ackResult: "[SERVER] All good", lastError: "[SERVER] Timeout err" },
      });
      expect(listBody.occurrences[0]!.ackResult).toBe("[SERVER] Occ summary");

      const itemRes = await fetch(`${proxy.url}/api/community/schedule/events/sch_1`, { headers });
      expect(itemRes.status).toBe(200);
      const itemBody = (await itemRes.json()) as {
        event: {
          title: string;
          description: string;
          sourceMessage: { preview: string };
          lastExecution: { ackResult: string; lastError: string };
        };
      };
      expect(itemBody.event).toMatchObject({
        title: "[SERVER] Single event",
        description: "[SERVER] Item desc",
        sourceMessage: { preview: "[SERVER] Item preview" },
        lastExecution: { ackResult: "[SERVER] Item ack", lastError: "[SERVER] Item err" },
      });
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});

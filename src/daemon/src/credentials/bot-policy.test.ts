import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCliSystemPrompt } from "../drivers/system-prompt.js";
import {
  BOT_CAPABILITIES,
  CLONE_DENY,
  MAIN_BOT_CAPABILITIES,
  MAIN_BOT_POLICY,
  attenuatePolicy,
  authorizeCapability,
  authorizeProxyRequest,
  bindOwnerDmScope,
  extractChannelRefFromMessageRef,
  intersectWriteScope,
  isBotCapability,
  isCursorInWriteScope,
  isDmSidechatRefSyntax,
  isOwnerDmSidechatRef,
  localOnlyClonePolicy,
  normalizeChannelRef,
  ownerDmClonePolicy,
  policyFromCapabilities,
  type BotCapability,
  type ScopeTargetKind,
} from "./bot-policy.js";
import { CredentialBroker, startCredentialProxy, type RunningProxy } from "./credential-proxy.js";
import { InboxAckBeaconStore } from "./inbox-ack-beacon-store.js";
import { LOCAL_CLONES_PATH, LOCAL_COMPUTER_PATH } from "./local-paths.js";
import { PROXY_ROUTE_TABLE, matchProxyRoute } from "./route-policy.js";
import { LocalCloneRuntime, type CloneManagedSession } from "../clones/runtime.js";
import { computeOpaqueCloneId } from "../clones/sidechat.js";
import { cleanupCloneWorkspace } from "../clones/workspace.js";
import type { PiiProxy } from "../pii/proxy.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const VALID_SCOPE_KINDS = new Set<ScopeTargetKind>([
  "none",
  "local_clones_body",
  "send_body_and_path",
  "upload_target_or_unscoped",
  "body_channel_ref",
  "query_ref",
  "body_source_msg_ref",
  "schedule_item_guard",
  "ack_cursors_body",
]);

describe("bot-policy: primitives, presets, monotonic attenuation & fail-closed authorization", () => {
  it("defines 8 orthogonal capabilities, presets, and enforces monotonic attenuation (impossible to escalate)", () => {
    expect(BOT_CAPABILITIES).toHaveLength(8);
    expect(MAIN_BOT_POLICY.capabilities.size).toBe(8);
    expect(MAIN_BOT_POLICY.writeScope).toEqual({ kind: "all" });
    expect(CLONE_DENY).toEqual(["memory:write", "bot:self_admin", "external:comms"]);

    const localClone = localOnlyClonePolicy(MAIN_BOT_POLICY);
    expect([...localClone.capabilities].sort()).toEqual([
      "chat:read",
      "chat:write",
      "computer:exec",
      "schedule:write",
    ]);
    expect(localClone.writeScope.kind).toBe("allowlist");
    if (localClone.writeScope.kind === "allowlist") {
      expect(localClone.writeScope.localClones).toBe(true);
      expect(localClone.writeScope.cloudChannelIds.size).toBe(0);
      expect(localClone.writeScope.cloudChannelRefs.size).toBe(0);
    }

    // Attempting to widen capabilities or writeScope back to "all" MUST NOT escalate
    const attemptedEscalate = attenuatePolicy(localClone, {
      allow: [...BOT_CAPABILITIES],
      writeScope: { kind: "all" },
    });
    expect(attemptedEscalate.capabilities.has("memory:write")).toBe(false);
    expect(attemptedEscalate.capabilities.has("bot:self_admin")).toBe(false);
    expect(attemptedEscalate.capabilities.has("external:comms")).toBe(false);
    expect(attemptedEscalate.writeScope.kind).toBe("allowlist");

    // Attempting to add a channel ID/ref not in parent allowlist MUST intersect to empty
    const bound = ownerDmClonePolicy(MAIN_BOT_POLICY, "ch_dm_42", "/.DM/Gus#1813/#42");
    expect(bound.writeScope.kind).toBe("allowlist");
    if (bound.writeScope.kind === "allowlist") {
      expect([...bound.writeScope.cloudChannelIds]).toEqual(["ch_dm_42"]);
      expect([...bound.writeScope.cloudChannelRefs]).toEqual(["/.dm/gus#1813/#42"]);
    }
    const widenedChild = attenuatePolicy(bound, {
      writeScope: {
        kind: "allowlist",
        localClones: true,
        cloudChannelIds: new Set(["ch_dm_42", "ch_other_99"]),
        cloudChannelRefs: new Set(["/.dm/gus#1813/#42", "/demo#1234/general"]),
      },
    });
    if (widenedChild.writeScope.kind === "allowlist") {
      expect([...widenedChild.writeScope.cloudChannelIds]).toEqual(["ch_dm_42"]);
      expect([...widenedChild.writeScope.cloudChannelRefs]).toEqual(["/.dm/gus#1813/#42"]);
    }

    // Disabling localClones in parent cannot be re-enabled by child
    const noLocal = intersectWriteScope(
      { kind: "allowlist", localClones: false, cloudChannelIds: new Set(["ch_1"]), cloudChannelRefs: new Set(["/.dm/a#0001/#1"]) },
      { kind: "allowlist", localClones: true, cloudChannelIds: new Set(["ch_1"]), cloudChannelRefs: new Set(["/.dm/a#0001/#1"]) },
    );
    expect(noLocal.kind === "allowlist" && noLocal.localClones).toBe(false);

    // bindOwnerDmScope never escalates capabilities beyond parent or CLONE_DENY
    const readOnlyParent = policyFromCapabilities(["chat:read", "chat:write"]);
    const hotBound = bindOwnerDmScope(
      policyFromCapabilities(["chat:read", "chat:write", "memory:write", "artifact:write"]),
      "ch_dm_7",
      "/.dm/gus#1813/#7",
      readOnlyParent,
    );
    expect([...hotBound.capabilities].sort()).toEqual(["chat:read", "chat:write"]);
    expect(hotBound.capabilities.has("memory:write")).toBe(false);
    expect(hotBound.capabilities.has("artifact:write")).toBe(false);

    // bindOwnerDmScope preserves localClones: false instead of widening it back to true
    const noLocalClonePolicy = attenuatePolicy(localOnlyClonePolicy(), {
      writeScope: { kind: "allowlist", localClones: false, cloudChannelIds: new Set(), cloudChannelRefs: new Set() },
    });
    const boundNoLocal = bindOwnerDmScope(noLocalClonePolicy, "ch_dm_8", "/.dm/gus#1813/#8");
    expect(boundNoLocal.writeScope.kind === "allowlist" && boundNoLocal.writeScope.localClones).toBe(false);

    // Canonical DM sidechat ref detection (strict ownerHandle enforcement — C4)
    expect(isOwnerDmSidechatRef("/.dm/gus#1813/#42", "gus#1813")).toBe(true);
    expect(isOwnerDmSidechatRef("/.DM/Gus#1813/#9", "@Gus#1813")).toBe(true);
    expect(isOwnerDmSidechatRef("/.dm/gus#1813/#42", "other#9999")).toBe(false);
    expect(isOwnerDmSidechatRef("/.dm/gus#1813/#42", null)).toBe(false);
    expect(isOwnerDmSidechatRef("/.dm/gus#1813/#42", "")).toBe(false);
    expect(isOwnerDmSidechatRef("/.dm/gus#1813", "gus#1813")).toBe(false);
    expect(isOwnerDmSidechatRef("/.dm/gus#1813/#42#3", "gus#1813")).toBe(false);
    expect(isOwnerDmSidechatRef("/demo#1234/general/#1", "gus#1813")).toBe(false);
  });

  it("normalizes channel refs vs message refs fail-closed and rejects missing capability", () => {
    expect(normalizeChannelRef("/.DM/Gus#1813/#42")).toBe("/.dm/gus#1813/#42");
    expect(normalizeChannelRef("/.dm/gus#1813/#42#5")).toBeNull();
    expect(normalizeChannelRef("//.dm/gus#1813/#42")).toBeNull();
    expect(extractChannelRefFromMessageRef("/.dm/gus#1813/#42#5")).toBe("/.dm/gus#1813/#42");
    expect(extractChannelRefFromMessageRef("/demo#1234/general#9")).toBe("/demo#1234/general");
    expect(extractChannelRefFromMessageRef("/.dm/gus#1813/#42")).toBeNull();

    expect(authorizeCapability(MAIN_BOT_POLICY, undefined)).toMatchObject({
      allowed: false,
      status: 403,
      code: "capability_denied",
    });

    const noLocalPolicy = attenuatePolicy(localOnlyClonePolicy(), {
      writeScope: { kind: "allowlist", localClones: false, cloudChannelIds: new Set(), cloudChannelRefs: new Set() },
    });
    expect(
      authorizeProxyRequest(
        noLocalPolicy,
        { requiredCapability: "chat:write", scopeTargetKind: "local_clones_body" },
        { bodyChannelRef: "/.local/clones" },
      ),
    ).toMatchObject({ allowed: false, status: 403, code: "scope_denied" });

    const bound = ownerDmClonePolicy(MAIN_BOT_POLICY, "ch_dm_42", "/.dm/gus#1813/#42");
    expect(
      authorizeProxyRequest(
        bound,
        { requiredCapability: "chat:write", scopeTargetKind: "local_clones_body" },
        { bodyChannelRef: "/demo#1234/general" },
      ),
    ).toMatchObject({ allowed: false, status: 403, code: "scope_denied" });
    expect(
      authorizeProxyRequest(
        bound,
        { requiredCapability: "chat:write", scopeTargetKind: "send_body_and_path" },
        { pathChannelId: "resolve", bodyChannelRef: "/.dm/gus#1813/#42", queryChannelIds: ["ch_other_999"] },
      ),
    ).toMatchObject({ allowed: false, status: 403, code: "scope_denied" });
    expect(extractChannelRefFromMessageRef("not-a-valid-ref")).toBeNull();
    expect(extractChannelRefFromMessageRef("")).toBeNull();
  });
});

describe("PROXY_ROUTE_TABLE exhaustive 76-route policy contract", () => {
  it("declares valid BotCapability and ScopeTargetKind on all 76 routes with ZERO cloneReadAllowed and ZERO workThreadAllowed", () => {
    expect(PROXY_ROUTE_TABLE).toHaveLength(76);
    const seenIds = new Set<string>();

    for (const spec of PROXY_ROUTE_TABLE) {
      expect(seenIds.has(spec.id), `duplicate route id ${spec.id}`).toBe(false);
      seenIds.add(spec.id);

      // Zero legacy patch fields on any route spec
      expect("cloneReadAllowed" in spec, `${spec.id} must not declare cloneReadAllowed`).toBe(false);
      expect("workThreadAllowed" in spec, `${spec.id} must not declare workThreadAllowed`).toBe(false);

      if (spec.locality.kind === "denied") {
        expect(spec.requiredCapability, `${spec.id} denied route must not declare capability`).toBeUndefined();
        continue;
      }

      expect(Array.isArray(spec.methods) && spec.methods.length > 0, `${spec.id} must list explicit HTTP methods`).toBe(true);
      for (const method of spec.methods as readonly string[]) {
        const cap = typeof spec.requiredCapability === "function"
          ? spec.requiredCapability(method)
          : spec.requiredCapability;
        expect(cap && isBotCapability(cap), `${spec.id} (${method}) invalid capability: ${String(cap)}`).toBe(true);

        const scopeKind: ScopeTargetKind = spec.scopeTargetKind === undefined
          ? "none"
          : typeof spec.scopeTargetKind === "function"
            ? spec.scopeTargetKind(method)
            : spec.scopeTargetKind;
        expect(VALID_SCOPE_KINDS.has(scopeKind), `${spec.id} (${method}) invalid scopeTargetKind: ${scopeKind}`).toBe(true);
      }
    }

    // Spot-check per-method splits
    expect(matchProxyRoute("GET", `${LOCAL_CLONES_PATH}/messages`)).toMatchObject({
      requiredCapability: "chat:read",
      scopeTargetKind: "none",
    });
    expect(matchProxyRoute("POST", `${LOCAL_CLONES_PATH}/messages`)).toMatchObject({
      requiredCapability: "chat:write",
      scopeTargetKind: "local_clones_body",
    });
    expect(matchProxyRoute("GET", "/api/community/messages/resolve/properties")).toMatchObject({
      requiredCapability: "chat:read",
      scopeTargetKind: "none",
    });
    expect(matchProxyRoute("PUT", "/api/community/messages/resolve/properties")).toMatchObject({
      requiredCapability: "chat:write",
      scopeTargetKind: "body_channel_ref",
    });
    expect(matchProxyRoute("GET", "/api/community/schedule/events/evt_1")).toMatchObject({
      requiredCapability: "chat:read",
      scopeTargetKind: "none",
    });
    expect(matchProxyRoute("PATCH", "/api/community/schedule/events/evt_1")).toMatchObject({
      requiredCapability: "schedule:write",
      scopeTargetKind: "schedule_item_guard",
    });
  });
});

describe("CredentialProxy 5 bypass defenses, approval targetChannelId injection, PII on clones & bound inbox/pull", () => {
  const BOUND_ID = "ch_sidechat_42";
  const BOUND_REF = "/.dm/gus#1813/#42";

  async function startBypassHarness(opts: { disablePii?: boolean; disableClones?: boolean } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-bot-policy-"));
    const mainWorkdir = path.join(tmpDir, "main-wd");
    fs.mkdirSync(mainWorkdir, { recursive: true });

    const upstreamHits: Array<{ method: string; url: string; body: string }> = [];
    const scheduleById = new Map<string, { status: number; body: unknown }>([
      [
        "sch_own",
        {
          status: 200,
          body: {
            event: {
              id: "sch_own",
              sourceMessage: { accessible: true, channelId: BOUND_ID, channelRef: BOUND_REF, ref: `${BOUND_REF}#1` },
            },
          },
        },
      ],
      [
        "sch_main",
        {
          status: 200,
          body: {
            event: {
              id: "sch_main",
              sourceMessage: { accessible: true, channelId: "ch_general_99", channelRef: "/demo#1234/general", ref: "/demo#1234/general#1" },
            },
          },
        },
      ],
      ["sch_err", { status: 500, body: { error: "d1 unavailable" } }],
      ["sch_badjson", { status: 200, body: "NOT_OBJECT" as unknown as Record<string, unknown> }],
    ]);

    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const url = req.url ?? "/";
        upstreamHits.push({ method: req.method ?? "GET", url, body });

        if (req.method === "GET" && url.startsWith("/api/community/schedule/events/")) {
          const eventId = decodeURIComponent(url.slice("/api/community/schedule/events/".length).split("?")[0]!);
          if (eventId === "sch_drop") {
            req.socket.destroy();
            return;
          }
          const hit = scheduleById.get(eventId);
          if (!hit) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "not found" }));
            return;
          }
          res.writeHead(hit.status, { "content-type": "application/json" });
          res.end(JSON.stringify(hit.body));
          return;
        }
        if (req.method === "POST" && url === "/api/community/users/me/inbox/pull") {
          const parsed = body ? (JSON.parse(body) as { channelId?: string; ackCursors?: Array<{ channel: string; channelId?: string; seq: number }> }) : {};
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            messages: parsed.channelId === BOUND_ID
              ? [{ seq: "#5", channel: BOUND_REF, sender: "@gus#1813", content: { text: "owner sidechat hi" }, time: "2026-12-25T00:00:00Z" }]
              : [{ seq: "#9", channel: "/demo#1234/general", sender: "@gus#1813", content: { text: "main general hi" }, time: "2026-12-25T00:00:00Z" }],
            hasMore: false,
            markedCount: 0,
            ackCursors: parsed.channelId === BOUND_ID
              ? [{ channel: BOUND_REF, channelId: BOUND_ID, seq: 5 }]
              : [{ channel: "/demo#1234/general", channelId: "ch_general_99", seq: 9 }],
            ackApplied: parsed.ackCursors ?? [],
            ackFailed: [],
          }));
          return;
        }
        if (req.method === "PUT" && url === "/api/community/messages/resolve/properties") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            type: "mark",
            follow: { state: "following", channelId: BOUND_ID, channel: BOUND_REF },
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, method: req.method, url, receivedBody: body }));
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;

    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      voucherDir: path.join(tmpDir, "vouchers"),
    });
    const ackBeacons = new InboxAckBeaconStore();
    const piiProxy: PiiProxy = {
      filterWithResult: async (_botId, text) => ({
        text,
        triggeredFilters: text.includes("SECRET_PII_TOKEN")
          ? [{ id: "custom.secret", name: "Secret token" }]
          : [],
      }),
      filterBatchWithResult: async (_botId, texts) => ({
        texts: [...texts],
        triggeredFilters: texts.some((t) => t.includes("SECRET_PII_TOKEN"))
          ? [{ id: "custom.secret", name: "Secret token" }]
          : [],
      }),
      local: async () => ({ status: 200, body: { filters: [] } }),
    };

    const clones = new LocalCloneRuntime({
      stateDir: path.join(tmpDir, "clones-state"),
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        ownerHandle: "gus#1813",
        runnerKey: "rk_main",
        capabilities: [...MAIN_BOT_CAPABILITIES],
        online: true,
        workingDirectory: mainWorkdir,
      }),
      openSession: async () => ({
        onEvent: () => () => {},
        send: async () => {},
        close: async () => {},
      } as CloneManagedSession),
      deliverToMain: () => true,
    });

    const followApplyMutation = vi.fn();
    const onProxyRequest = vi.fn();
    const onInboxPullResponse = vi.fn();
    const onOutboundMessageSent = vi.fn();
    const proxy: RunningProxy = await startCredentialProxy(broker, {
      onProxyRequest,
      onInboxPullResponse,
      onOutboundMessageSent,
      localServices: {
        ...(opts.disableClones ? {} : { clones }),
        ...(opts.disablePii ? {} : { pii: piiProxy }),
        ackBeacons,
        follow: { applyMutation: followApplyMutation },
      },
    });

    cleanups.push(async () => {
      await clones.closeAll();
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
      cleanupCloneWorkspace(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const mainVch = broker.mint("bot_1", "main_l", MAIN_BOT_CAPABILITIES, "rk_main");
    const unboundClone = broker.mintClone("bot_1", "Maia#6751#1001", "rk_main");
    const boundClone = broker.mintClone("bot_1", "Maia#6751#2002", "rk_main", {
      ownerDmChannelId: BOUND_ID,
      ownerDmRef: BOUND_REF,
      origin: "owner",
    });

    return {
      proxy,
      broker,
      clones,
      ackBeacons,
      mainVch,
      unboundClone,
      boundClone,
      upstreamHits,
      followApplyMutation,
      onProxyRequest,
      onInboxPullResponse,
      onOutboundMessageSent,
    };
  }

  it("enforces all 5 bypass defenses (negative 403 + positive 200) and preserves PII filtering on clones", async () => {
    const h = await startBypassHarness();
    const req = (voucher: string, method: string, urlPath: string, body?: unknown) =>
      fetch(`${h.proxy.url}${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${voucher}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // ── Vector 1: send_body_and_path (POST /channels/:id/messages) ───────
    // Cross-channel body.channel on /resolve -> 403 scope_denied with actionable allowed-targets hint
    const crossSendRes = await req(h.boundClone.voucher, "POST", "/api/community/channels/resolve/messages", {
      channel: "/demo#1234/general",
      content: { text: "hijack" },
    });
    expect(crossSendRes.status).toBe(403);
    const crossSendJson = (await crossSendRes.json()) as { code?: string; hint?: string };
    expect(crossSendJson.code).toBe("scope_denied");
    expect(crossSendJson.hint).toContain("/.local/clones");
    expect(crossSendJson.hint).toContain(BOUND_REF);
    // Capability denial on commit includes memory:write recovery hint
    const commitDenyRes = await req(h.boundClone.voucher, "POST", "/__alook/local/commit", {
      log: "rule",
      reset: false,
    });
    expect(commitDenyRes.status).toBe(403);
    const commitDenyJson = (await commitDenyRes.json()) as { code?: string; hint?: string };
    expect(commitDenyJson.code).toBe("capability_denied");
    expect(commitDenyJson.hint).toContain("/.local/clones");
    // Cross-channel :id with valid body.channel -> 403 scope_denied
    expect((await req(h.boundClone.voucher, "POST", "/api/community/channels/ch_other/messages", {
      channel: BOUND_REF,
      content: { text: "hijack id" },
    })).status).toBe(403);
    // ?ref= smuggling alongside valid body.channel -> 403 scope_denied
    expect((await req(h.boundClone.voucher, "POST", `/api/community/channels/resolve/messages?ref=${encodeURIComponent("/demo#1234/general")}`, {
      channel: BOUND_REF,
      content: { text: "smuggle" },
    })).status).toBe(403);
    // Missing body.channel fails closed (422 from PII pre-parse or 403 scope_denied without PII)
    const missingChannelStatus = (await req(h.boundClone.voucher, "POST", "/api/community/channels/resolve/messages", {
      content: { text: "no channel" },
    })).status;
    expect([403, 422]).toContain(missingChannelStatus);
    expect(
      authorizeProxyRequest(
        h.boundClone.policy,
        { requiredCapability: "chat:write", scopeTargetKind: "send_body_and_path" },
        { pathChannelId: "resolve" },
      ),
    ).toMatchObject({ allowed: false, status: 403, code: "scope_denied" });
    // Unbound clone -> 403 scope_denied
    expect((await req(h.unboundClone.voucher, "POST", "/api/community/channels/resolve/messages", {
      channel: BOUND_REF,
      content: { text: "unbound" },
    })).status).toBe(403);
    // Positive 200: bound clone sending to its exact Sidechat (case-insensitive ref)
    expect((await req(h.boundClone.voucher, "POST", "/api/community/channels/resolve/messages", {
      channel: "/.DM/Gus#1813/#42",
      content: { text: "hello owner" },
    })).status).toBe(200);
    expect((await req(h.boundClone.voucher, "POST", `/api/community/channels/${BOUND_ID}/messages`, {
      channel: BOUND_REF,
      content: { text: "hello owner by id" },
    })).status).toBe(200);
    // PII MUST still block bound clone outbound send with 422 PII_BLOCKED!
    const piiSend = await req(h.boundClone.voucher, "POST", "/api/community/channels/resolve/messages", {
      channel: BOUND_REF,
      content: { text: "Leaking SECRET_PII_TOKEN" },
    });
    expect(piiSend.status).toBe(422);
    expect(await piiSend.json()).toMatchObject({ code: "PII_BLOCKED" });

    // ── Vector 2: upload_target_or_unscoped (POST /channels/:id/attachments) ─
    const makeForm = (content = "clean text") => {
      const form = new FormData();
      form.append("file", new Blob([content], { type: "text/plain" }), "note.txt");
      return form;
    };
    const postUpload = (voucher: string, urlPath: string, content = "clean text") =>
      fetch(`${h.proxy.url}${urlPath}`, {
        method: "POST",
        headers: { authorization: `Bearer ${voucher}` },
        body: makeForm(content),
      });

    // Cross-channel :id / ?target= / ?ref= / ?channel= / ?channelId= / ?channel_id= -> 403 scope_denied
    for (const badPath of [
      "/api/community/channels/ch_other/attachments",
      `/api/community/channels/resolve/attachments?target=${encodeURIComponent("/demo#1234/general")}`,
      `/api/community/channels/resolve/attachments?ref=${encodeURIComponent("/demo#1234/general")}`,
      `/api/community/channels/resolve/attachments?channel=${encodeURIComponent("/demo#1234/general")}`,
      "/api/community/channels/resolve/attachments?channelId=ch_other",
      "/api/community/channels/resolve/attachments?channel_id=ch_other",
    ]) {
      const r = await postUpload(h.boundClone.voucher, badPath);
      expect(r.status, badPath).toBe(403);
      expect(await r.json()).toMatchObject({ code: "scope_denied" });
    }
    // Positive 200: bound clone uploading to its Sidechat + bound clone unscoped upload (for page upload)
    expect((await postUpload(h.boundClone.voucher, `/api/community/channels/resolve/attachments?target=${encodeURIComponent(BOUND_REF)}`)).status).toBe(200);
    expect((await postUpload(h.boundClone.voucher, "/api/community/channels/resolve/attachments")).status).toBe(200);
    // Negative 403 (B2): unbound local-only clone has NEITHER artifact:write NOR bound channel
    expect((await postUpload(h.unboundClone.voucher, "/api/community/channels/resolve/attachments")).status).toBe(403);
    // Negative 403: unscoped upload when NEITHER artifact:write NOR bound channel exists
    const noArtifactClone = h.broker.mintClone("bot_1", "Maia#6751#3003", "rk_main", {
      allowedCapabilities: ["chat:read", "chat:write"],
    });
    expect((await postUpload(noArtifactClone.voucher, "/api/community/channels/resolve/attachments")).status).toBe(403);
    // PII MUST still block clone attachment upload!
    const piiUpload = await postUpload(h.boundClone.voucher, `/api/community/channels/resolve/attachments?target=${encodeURIComponent(BOUND_REF)}`, "contains SECRET_PII_TOKEN");
    expect(piiUpload.status).toBe(422);
    expect(await piiUpload.json()).toMatchObject({ code: "PII_BLOCKED" });

    // ── Vector 3: body_channel_ref (PUT/DELETE /messages/:id/properties) ──
    expect((await req(h.boundClone.voucher, "PUT", "/api/community/messages/resolve/properties", {
      channel: "/demo#1234/general",
      seq: 1,
      property: { type: "emoji", value: "👍" },
    })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "PUT", `/api/community/messages/resolve/properties?ref=${encodeURIComponent("/demo#1234/general")}`, {
      channel: BOUND_REF,
      seq: 1,
      property: { type: "emoji", value: "👍" },
    })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "DELETE", "/api/community/messages/msg_raw_1/properties", {
      channel: BOUND_REF,
      seq: 1,
      property: { type: "emoji", value: "👍" },
    })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "PUT", "/api/community/messages/resolve/properties", {
      channel: BOUND_REF,
      seq: 1,
      property: { type: "emoji", value: "👍" },
    })).status).toBe(200);
    expect((await req(h.boundClone.voucher, "DELETE", "/api/community/messages/resolve/properties", {
      channel: BOUND_REF,
      seq: 1,
      property: { type: "emoji", value: "👍" },
    })).status).toBe(200);

    // ── Vector 4: query_ref (PATCH /channels/resolve) ────────────────────
    expect((await req(h.boundClone.voucher, "PATCH", `/api/community/channels/resolve?ref=${encodeURIComponent("/demo#1234/general/#1")}`, {
      name: "hijack",
    })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "PATCH", "/api/community/channels/resolve", { name: "missing ref" })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "PATCH", `/api/community/channels/resolve?ref=${encodeURIComponent(BOUND_REF)}&ref=${encodeURIComponent("/demo#1234/general/#1")}`, {
      name: "dup ref",
    })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "PATCH", `/api/community/channels/resolve?ref=${encodeURIComponent(BOUND_REF)}`, {
      name: "Renamed Sidechat",
    })).status).toBe(200);

    // ── Vector 5: schedule_item_guard & body_source_msg_ref ──────────────
    // POST: cross-channel or unbound -> 403; bound Sidechat messageRef/sourceMessageRef -> 200
    expect((await req(h.boundClone.voucher, "POST", "/api/community/schedule/events", {
      title: "Cross-channel",
      sourceMessageRef: "/demo#1234/general#1",
    })).status).toBe(403);
    expect((await req(h.unboundClone.voucher, "POST", "/api/community/schedule/events", {
      title: "Unbound",
      sourceMessageRef: `${BOUND_REF}#1`,
    })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "POST", "/api/community/schedule/events", {
      title: "Sidechat reminder",
      sourceMessageRef: `${BOUND_REF}#1`,
    })).status).toBe(200);
    expect((await req(h.boundClone.voucher, "POST", "/api/community/schedule/events", {
      title: "Sidechat reminder alt",
      messageRef: `${BOUND_REF}#2`,
    })).status).toBe(200);

    // PATCH/DELETE: main bot's schedule & upstream read failures -> fail-closed 403
    for (const id of ["sch_main", "sch_err", "sch_drop", "sch_badjson", "sch_missing"]) {
      expect((await req(h.boundClone.voucher, "DELETE", `/api/community/schedule/events/${id}`)).status, id).toBe(403);
    }
    expect((await req(h.boundClone.voucher, "PATCH", "/api/community/schedule/events/sch_main", { title: "hijack" })).status).toBe(403);

    // ── Vector 6: ack_cursors_body (POST /users/me/inbox/ack) ────
    for (const body of [
      { cursors: [{ channel: "/demo#1234/general", seq: 10 }] },
      { cursors: [{ channel: BOUND_REF, channelId: BOUND_ID, seq: 1 }] },
    ]) {
      expect((await req(h.unboundClone.voucher, "POST", "/api/community/users/me/inbox/ack", body)).status).toBe(403);
    }
    for (const body of [
      { cursors: [{ channel: "/.dm/gus#1813", seq: 5 }] },
      { cursors: [{ channel: "/demo#1234/general", seq: 5 }] },
      { cursors: [{ channel: BOUND_REF, channelId: "ch_other_999", seq: 5 }] },
      { cursors: [] },
      { cursors: ["invalid"] },
      {},
    ]) {
      expect((await req(h.boundClone.voucher, "POST", "/api/community/users/me/inbox/ack", body)).status).toBe(403);
    }
    // Bound clone CAN ack its own bound Sidechat; main bot CAN ack any channel
    expect((await req(h.boundClone.voucher, "POST", "/api/community/users/me/inbox/ack", {
      cursors: [{ channel: BOUND_REF, channelId: BOUND_ID, seq: 5 }],
    })).status).toBe(200);
    expect((await req(h.mainVch.voucher, "POST", "/api/community/users/me/inbox/ack", {
      cursors: [{ channel: "/demo#1234/general", seq: 10 }],
    })).status).toBe(200);

    // Bound clone property mutation must NOT contaminate main bot's ChannelFollowWatchdog AND still strips `follow` (P2 #3)
    h.followApplyMutation.mockClear();
    const clonePropRes = await req(h.boundClone.voucher, "PUT", "/api/community/messages/resolve/properties", {
      channel: BOUND_REF,
      seq: 1,
      property: { type: "mark", value: { note: "sidechat mark" } },
    });
    expect(clonePropRes.status).toBe(200);
    expect(await clonePropRes.json()).not.toHaveProperty("follow");
    expect(h.followApplyMutation).not.toHaveBeenCalled();
    const mainPropRes = await req(h.mainVch.voucher, "PUT", "/api/community/messages/resolve/properties", {
      channel: BOUND_REF,
      seq: 1,
      property: { type: "mark", value: { note: "main mark" } },
    });
    expect(mainPropRes.status).toBe(200);
    expect(await mainPropRes.json()).not.toHaveProperty("follow");
    expect(h.followApplyMutation).toHaveBeenCalledTimes(1);

    // B2: pages.delete and platform.feedback require bot:self_admin (denied to ALL clones);
    // unbound local-only clones also lack artifact:write (cannot mutate existing pages).
    expect((await req(h.boundClone.voucher, "DELETE", "/api/community/pages/pg_1")).status).toBe(403);
    expect((await req(h.unboundClone.voucher, "DELETE", "/api/community/pages/pg_1")).status).toBe(403);
    expect((await req(h.boundClone.voucher, "POST", "/api/community/platform/feedback", { content: "hi" })).status).toBe(403);
    expect((await req(h.unboundClone.voucher, "POST", "/api/community/platform/feedback", { content: "hi" })).status).toBe(403);
    expect((await req(h.unboundClone.voucher, "PUT", "/api/community/pages/pg_1/doc", { markdown: "edit", ifMatch: '"v1"' })).status).toBe(403);
    expect((await req(h.unboundClone.voucher, "POST", "/api/community/pages", { title: "new" })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "PUT", "/api/community/pages/pg_1/doc", { markdown: "ok", ifMatch: '"v1"' })).status).toBe(200);
    expect((await req(h.mainVch.voucher, "DELETE", "/api/community/pages/pg_1")).status).toBe(200);
    expect((await req(h.mainVch.voucher, "POST", "/api/community/platform/feedback", { content: "ok" })).status).toBe(200);
    expect((await req(h.boundClone.voucher, "PATCH", "/api/community/schedule/events/sch_own", {
      sourceMessageRef: "/demo#1234/general#9",
    })).status).toBe(403);
    expect((await req(h.boundClone.voucher, "PATCH", "/api/community/schedule/events/sch_own", {
      title: "Updated title",
      sourceMessageRef: `${BOUND_REF}#3`,
    })).status).toBe(200);
    expect((await req(h.boundClone.voucher, "DELETE", "/api/community/schedule/events/sch_own")).status).toBe(200);
    // Unbound clone DELETE never even hits upstream
    const hitsBeforeUnboundDel = h.upstreamHits.length;
    expect((await req(h.unboundClone.voucher, "DELETE", "/api/community/schedule/events/sch_own")).status).toBe(403);
    expect(h.upstreamHits.length).toBe(hitsBeforeUnboundDel);

    // Also verify PII blocks clone on Pages writes
    const piiPage = await req(h.boundClone.voucher, "PUT", "/api/community/pages/pg_1/doc", {
      markdown: "Doc with SECRET_PII_TOKEN",
      ifMatch: '"v1"',
    });
    expect(piiPage.status).toBe(422);
    expect(await piiPage.json()).toMatchObject({ code: "PII_BLOCKED" });
  });

  it("injects authoritative targetChannelId on approval cards for bound clones and merges bound clone inbox/pull with actor isolation", async () => {
    const h = await startBypassHarness();
    const post = (voucher: string, urlPath: string, body: unknown) =>
      fetch(`${h.proxy.url}${urlPath}`, {
        method: "POST",
        headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // 1. Bound clone approval cards receive authoritative targetChannelId (overwriting any forged targetChannelId);
    //    unbound clones are blocked 403 scope_denied; main bot passes through unchanged!
    for (const route of ["/api/community/bots/creation-requests", "/api/community/servers/setup-requests"]) {
      const boundRes = await post(h.boundClone.voucher, route, { name: "Helper", targetChannelId: "ch_forged" });
      expect(boundRes.status).toBe(200);
      const boundJson = (await boundRes.json()) as { receivedBody: string };
      expect(JSON.parse(boundJson.receivedBody)).toMatchObject({ name: "Helper", targetChannelId: BOUND_ID });

      const unboundRes = await post(h.unboundClone.voucher, route, { name: "Helper" });
      expect(unboundRes.status).toBe(403);
      expect(await unboundRes.json()).toMatchObject({ code: "capability_denied" });

      const mainRes = await post(h.mainVch.voucher, route, { name: "MainHelper" });
      expect(mainRes.status).toBe(200);
      const mainJson = (await mainRes.json()) as { receivedBody: string };
      expect(JSON.parse(mainJson.receivedBody)).toEqual({ name: "MainHelper" });
    }

    // 2. Bound clone inbox/pull injects channelId=ownerDmChannelId, merges local /.local/clones unread,
    // and keeps ack beacons + alignment guard strictly isolated from main bot!
    const created = await h.clones.createClone("bot_1", "Bound inbox worker");
    await h.clones.attachSidechat({
      botId: "bot_1",
      channelId: BOUND_ID,
      channelRef: BOUND_REF,
      cloneId: computeOpaqueCloneId("bot_1", created.handle),
      origin: "bot",
    });
    const boundLive = h.broker.mintClone("bot_1", created.handle, "rk_main", {
      ownerDmChannelId: BOUND_ID,
      ownerDmRef: BOUND_REF,
    });
    // Post a local message mentioning the clone in /.local/clones
    h.clones.sendMessage("bot_1", { isMain: true }, {
      threadSeq: null,
      text: `@${created.handle} local ping`,
    });

    // Register separate cloud beacons for main vs bound clone
    const cloneActorKey = `bot_1::clone:${created.handle.toLowerCase()}`;
    h.ackBeacons.commitAccepted("bot_1", "m111", [{ channel: "/demo#1234/general", channelId: "ch_general_99", seq: 9 }]);
    h.ackBeacons.commitAccepted(cloneActorKey, "c222", [{ channel: BOUND_REF, channelId: BOUND_ID, seq: 5 }]);

    h.upstreamHits.length = 0;
    const pullRes = await post(boundLive.voucher, "/api/community/users/me/inbox/pull", {
      ack: "c222",
      channelId: "ch_forged_other",
    });
    expect(pullRes.status).toBe(200);
    const pullJson = (await pullRes.json()) as {
      messages: Array<{ channel: string; content: { text: string } }>;
      ackApplied: Array<{ channel: string; seq: number }>;
    };
    // Upstream received authoritative channelId=BOUND_ID (NOT ch_forged_other) + expanded clone's cloud beacon c222
    expect(h.upstreamHits).toHaveLength(1);
    expect(JSON.parse(h.upstreamHits[0]!.body)).toMatchObject({
      channelId: BOUND_ID,
      ackCursors: [{ channel: BOUND_REF, channelId: BOUND_ID, seq: 5 }],
    });
    // Merged response includes BOTH cloud Sidechat message AND local /.local/clones message
    expect(pullJson.messages.map((m) => m.channel)).toEqual([BOUND_REF, "/.local/clones"]);
    // Main bot's beacon m111 was NOT touched by clone's pull!
    expect(h.ackBeacons.resolveCumulativeCursors("bot_1", "m111")).not.toBeNull();
    // Clone's own beacon c222 was consumed
    expect(h.ackBeacons.resolveCumulativeCursors(cloneActorKey, "c222")).toBeNull();
  });

  it("denies computer:exec when attenuated away, and allows computer:exec for clones via capability (zero reg.clone hack)", async () => {
    const h = await startBypassHarness();
    const noComputerClone = h.broker.mintClone("bot_1", "Maia#6751#4004", "rk_main", {
      parentPolicy: attenuatePolicy(MAIN_BOT_POLICY, { deny: ["computer:exec"] }),
    });
    const res = await fetch(`${h.proxy.url}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${noComputerClone.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ op: "status" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "capability_denied" });

    // Voucher without localClones writeScope cannot post to /.local/clones
    const noLocalClone = h.broker.mintClone("bot_1", "Maia#6751#4005", "rk_main", {
      parentPolicy: attenuatePolicy(MAIN_BOT_POLICY, {
        writeScope: { kind: "allowlist", localClones: false, cloudChannelIds: new Set(), cloudChannelRefs: new Set() },
      }),
    });
    const deniedLocalRes = await fetch(`${h.proxy.url}${LOCAL_CLONES_PATH}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${noLocalClone.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.local/clones", text: "blocked local write" }),
    });
    expect(deniedLocalRes.status).toBe(403);
    expect(await deniedLocalRes.json()).toMatchObject({ code: "scope_denied" });
  });

  it("injects approval targetChannelId from raw request body when piiProxy is absent and enforces encoding/size limits", async () => {
    const h = await startBypassHarness({ disablePii: true });
    const okRes = await fetch(`${h.proxy.url}/api/community/bots/creation-requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.boundClone.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "RawBodyBot" }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { receivedBody: string };
    expect(JSON.parse(okJson.receivedBody)).toMatchObject({ name: "RawBodyBot", targetChannelId: BOUND_ID });

    const gzipRes = await fetch(`${h.proxy.url}/api/community/bots/creation-requests`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${h.boundClone.voucher}`,
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body: JSON.stringify({ name: "Compressed" }),
    });
    expect(gzipRes.status).toBe(415);

    const bigRes = await fetch(`${h.proxy.url}/api/community/bots/creation-requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.boundClone.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Big", padding: "x".repeat(260 * 1024) }),
    });
    expect(bigRes.status).toBe(413);
  });

  it("fail-closes unbound clone users.inbox.pull with 503 when clonesService is absent and gates approval-card prompt copy on ownerDmRef", async () => {
    const h = await startBypassHarness({ disableClones: true });
    h.upstreamHits.length = 0;
    const pullRes = await fetch(`${h.proxy.url}/api/community/users/me/inbox/pull`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.unboundClone.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(pullRes.status).toBe(503);
    expect(await pullRes.json()).toMatchObject({ code: "clones_unavailable" });
    // Must NEVER fall through to main bot's cloud inbox!
    expect(h.upstreamHits).toHaveLength(0);

    // P2 #1: unbound clone prompt omits platform bot|server, bound clone prompt includes it
    const unboundPrompt = buildCliSystemPrompt(
      { agentId: "bot_1", agentName: "Maia" } as never,
      { clone: { cloneHandle: "Maia#6751#1001", parentHandle: "Maia#6751", purpose: "Local work" } },
    );
    expect(unboundPrompt).not.toContain("platform bot|server");
    expect(unboundPrompt).not.toContain("platform machine|bot|server|");

    const boundPrompt = buildCliSystemPrompt(
      { agentId: "bot_1", agentName: "Maia" } as never,
      { clone: { cloneHandle: "Maia#6751#2002", parentHandle: "Maia#6751", purpose: "Sidechat", ownerDmRef: BOUND_REF } },
    );
    expect(boundPrompt).toContain("platform bot|server");
    expect(boundPrompt).toContain("platform machine|bot|server");
    expect(boundPrompt).not.toContain("platform machine|bot|server|feedback");
    expect(boundPrompt).not.toContain("state|list|delete");
  });

  it("B1 + B3 + P2 #3: enforces chat:write on inbox/pull acks, isolates non-clone scoped actors, prevents dispatchLocalInboxPull hangs, and hardens broker policy cloning/rebind", async () => {
    const h = await startBypassHarness();
    const post = (voucher: string, urlPath: string, body: unknown) =>
      fetch(`${h.proxy.url}${urlPath}`, {
        method: "POST",
        headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // B1: chat:read-only voucher cannot set ackPulled:true or pass --ack on inbox/pull,
    // AND {} MUST NOT mutate main bot's /.local/clones cursors or prune main bot's local beacons!
    const liveLocalReadOnly = await h.clones.createClone("bot_1", "Read-only local cursor check");
    h.clones.sendMessage("bot_1", { isMain: false, cloneHandle: liveLocalReadOnly.handle }, {
      threadSeq: null,
      text: "@Maia#6751 unread for main",
    });
    expect(h.clones.hasUnreadForMain("bot_1")).toBe(true);

    const readOnlyVch = h.broker.mint("bot_1", "ro_1", ["chat:read"], "rk_main");
    expect((await post(readOnlyVch.voucher, "/api/community/users/me/inbox/pull", { ackPulled: true })).status).toBe(403);
    expect((await post(readOnlyVch.voucher, "/api/community/users/me/inbox/pull", { ack: "m111" })).status).toBe(403);
    const roMainPull = await post(readOnlyVch.voucher, "/api/community/users/me/inbox/pull", {});
    expect(roMainPull.status).toBe(200);
    // Main bot's local unread cursor was NOT mutated by chat:read-only voucher!
    expect(h.clones.hasUnreadForMain("bot_1")).toBe(true);

    // P1 #4: Unbound chat:read-only clone voucher rejects { ackPulled: true } (403) and {} does NOT mutate local cursor!
    h.clones.pullInbox("bot_1", { isMain: true }, {});
    h.clones.sendMessage("bot_1", { isMain: true }, {
      threadSeq: null,
      text: `@${liveLocalReadOnly.handle} unread for clone`,
    });
    expect(h.clones.hasUnreadForClone("bot_1", liveLocalReadOnly.handle)).toBe(true);
    const readOnlyUnboundClone = h.broker.mintClone("bot_1", liveLocalReadOnly.handle, "rk_main", {
      allowedCapabilities: ["chat:read"],
    });
    expect((await post(readOnlyUnboundClone.voucher, "/api/community/users/me/inbox/pull", { ackPulled: true })).status).toBe(403);
    const roClonePull = await post(readOnlyUnboundClone.voucher, "/api/community/users/me/inbox/pull", {});
    expect(roClonePull.status).toBe(200);
    expect((await roClonePull.json()) as { ackApplied: unknown[] }).toMatchObject({ ackApplied: [] });
    expect(h.clones.hasUnreadForClone("bot_1", liveLocalReadOnly.handle)).toBe(true);

    // P2 #4: Non-clone allowlist voucher does NOT fire main-bot observational hooks (onProxyRequest, onInboxPullResponse, onOutboundMessageSent)
    h.onProxyRequest.mockClear();
    h.onInboxPullResponse.mockClear();
    h.onOutboundMessageSent.mockClear();

    // B1: non-clone scoped voucher gets isolated actor key (cannot consume main bot's beacon m111)
    // and expandBeaconAck filters cursors outside writeScope!
    h.ackBeacons.commitAccepted("bot_1", "m111", [{ channel: "/demo#1234/general", channelId: "ch_general_99", seq: 9 }]);
    const scopedPolicy = ownerDmClonePolicy(MAIN_BOT_POLICY, BOUND_ID, BOUND_REF, false);
    const scopedVch = h.broker.mint("bot_1", "scoped_l1", scopedPolicy, "rk_main");
    const scopedActorKey = "bot_1::scoped:scoped_l1";
    h.ackBeacons.commitAccepted(scopedActorKey, "s333", [
      { channel: "/demo#1234/general", channelId: "ch_general_99", seq: 9 },
      { channel: BOUND_REF, channelId: BOUND_ID, seq: 4 },
    ]);
    // P2 #4: non-clone allowlist voucher does NOT trigger main-bot observation hooks
    expect((await post(scopedVch.voucher, "/api/community/channels/resolve/messages", {
      channel: BOUND_REF,
      content: { text: "scoped send" },
    })).status).toBe(200);
    expect(h.onOutboundMessageSent).not.toHaveBeenCalled();

    h.upstreamHits.length = 0;
    const scopedPull = await post(scopedVch.voucher, "/api/community/users/me/inbox/pull", { ack: "s333" });
    expect(scopedPull.status).toBe(200);
    // Only the in-scope cursor (BOUND_REF/BOUND_ID) was expanded; out-of-scope /demo#1234/general was filtered out!
    expect(JSON.parse(h.upstreamHits[0]!.body)).toMatchObject({
      channelId: BOUND_ID,
      ackCursors: [{ channel: BOUND_REF, channelId: BOUND_ID, seq: 4 }],
    });
    // Main bot beacon m111 untouched; localClones:false voucher did NOT append /.local/clones
    expect(h.ackBeacons.resolveCumulativeCursors("bot_1", "m111")).not.toBeNull();
    expect(h.onProxyRequest).not.toHaveBeenCalled();
    expect(h.onInboxPullResponse).not.toHaveBeenCalled();

    // B3: localClones:false bound voucher rejects local /.local/clones ack with 403 scope_denied (no hang!)
    const deniedLocalAck = await post(scopedVch.voucher, "/api/community/users/me/inbox/pull", { ack: "/.local/clones" });
    expect(deniedLocalAck.status).toBe(403);
    expect(await deniedLocalAck.json()).toMatchObject({ code: "scope_denied" });

    // B3: non-clone unbound allowlist voucher with localClones:false returns 403 scope_denied immediately (no hang!)
    const noLocalUnbound = h.broker.mint(
      "bot_1",
      "unbound_nolocal",
      {
        capabilities: new Set<BotCapability>(["chat:read", "chat:write"]),
        writeScope: { kind: "allowlist", localClones: false, cloudChannelIds: new Set(), cloudChannelRefs: new Set() },
      },
      "rk_main",
    );
    const noLocalPull = await post(noLocalUnbound.voucher, "/api/community/users/me/inbox/pull", {});
    expect(noLocalPull.status).toBe(403);
    expect(await noLocalPull.json()).toMatchObject({ code: "scope_denied" });

    // B3: attenuated clone whose ownerDmChannelId is stripped by parentPolicy has no split-brain ownerDmChannelId and does NOT hang
    const liveLocal = await h.clones.createClone("bot_1", "Stripped clone test");
    const strippedClone = h.broker.mintClone("bot_1", liveLocal.handle, "rk_main", {
      parentPolicy: localOnlyClonePolicy(MAIN_BOT_POLICY),
      ownerDmChannelId: BOUND_ID,
      ownerDmRef: BOUND_REF,
    });
    expect(strippedClone.clone?.ownerDmChannelId).toBeUndefined();
    expect(strippedClone.clone?.ownerDmRef).toBeUndefined();
    expect((await post(strippedClone.voucher, "/api/community/users/me/inbox/pull", {})).status).toBe(200);

    // P2 #3: mint defensively clones BotPolicy; updateCloneOwnerDm rejects non-DM ref and channel-ID rebind
    const mutableCaps = new Set<BotCapability>(["chat:read"]);
    const mutablePolicy = { capabilities: mutableCaps, writeScope: { kind: "all" as const } };
    const clonedReg = h.broker.mint("bot_1", "defensive_clone", mutablePolicy, "rk_main");
    mutableCaps.add("bot:self_admin");
    expect(clonedReg.policy.capabilities.has("bot:self_admin")).toBe(false);

    expect(h.broker.updateCloneOwnerDm("bot_1", "Maia#6751#2002", BOUND_ID, "/demo#1234/general")).toBe(0);
    expect(h.broker.updateCloneOwnerDm("bot_1", "Maia#6751#2002", "ch_other_999", "/.dm/gus#1813/#99")).toBe(0);
    expect(h.broker.updateCloneOwnerDm("bot_1", "Maia#6751#2002", BOUND_ID, "/.dm/gus_renamed#1813/#42", "gus_renamed#1813")).toBe(1);
    // P2 #3: updateCloneOwnerDm refuses ref outside parentPolicy's narrowed cloudChannelRefs
    const narrowedParentClone = h.broker.mintClone("bot_1", "Maia#6751#6006", "rk_main", {
      parentPolicy: ownerDmClonePolicy(MAIN_BOT_POLICY, BOUND_ID, BOUND_REF),
      ownerDmChannelId: BOUND_ID,
      ownerDmRef: BOUND_REF,
    });
    expect(h.broker.updateCloneOwnerDm("bot_1", "Maia#6751#6006", BOUND_ID, "/.dm/gus_renamed#1813/#42")).toBe(0);
    expect(narrowedParentClone.clone?.ownerDmRef).toBe(BOUND_REF);
  });

  it("enforces proxy-scope-guard & proxy-body-helpers edge cases (unbound schedule/approval deny, malformed approval body, 415 gzip, 413 oversized) and bot-policy ref/cursor helpers", async () => {
    // 1. bot-policy ref & cursor helper edge cases
    expect(isDmSidechatRefSyntax("")).toBe(false);
    expect(isDmSidechatRefSyntax("   ")).toBe(false);
    expect(isDmSidechatRefSyntax("not-a-valid-ref")).toBe(false);
    expect(isDmSidechatRefSyntax("/.dm/gus#1813/#7")).toBe(true);
    expect(isOwnerDmSidechatRef("/.dm/gus#1813/#7", "   ")).toBe(false);
    expect(isOwnerDmSidechatRef("", "gus#1813")).toBe(false);
    expect(isOwnerDmSidechatRef("not-a-valid-ref", "gus#1813")).toBe(false);
    expect(isCursorInWriteScope(MAIN_BOT_POLICY, { channel: "/demo#1234/general" })).toBe(true);
    const allowlist = ownerDmClonePolicy(MAIN_BOT_POLICY, "ch_dm_sc_1", "/.dm/gus#1813/#42");
    expect(isCursorInWriteScope(allowlist, { channel: "/.dm/gus#1813/#42" })).toBe(true);
    expect(isCursorInWriteScope(allowlist, { channel: "/.dm/gus#1813/#42", channelId: "ch_other" })).toBe(false);

    // 2. Live proxy edge cases (disablePii so raw approval body flows through readIdentityJsonBuffer)
    const h = await startBypassHarness({ disablePii: true });
    const rawPost = async (voucher: string, urlPath: string, body: string, headers: Record<string, string> = {}) => {
      const res = await fetch(`http://127.0.0.1:${h.proxy.port}${urlPath}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${voucher}`,
          "content-type": "application/json",
          ...headers,
        },
        body,
      });
      return { status: res.status, json: () => res.json() };
    };

    // Unbound clone explicitly granted schedule:write & approval:request still gets 403 scope_denied
    // without touching upstream when cloudChannelIds is empty!
    const unboundSchedAndApproval = h.broker.mint(
      "bot_1",
      "unbound_sched_app",
      {
        capabilities: new Set<BotCapability>(["chat:read", "chat:write", "schedule:write", "artifact:write"]),
        writeScope: { kind: "allowlist", localClones: true, cloudChannelIds: new Set(), cloudChannelRefs: new Set() },
      },
      "rk_main",
    );
    h.upstreamHits.length = 0;
    const schedPatch = await fetch(
      `http://127.0.0.1:${h.proxy.port}/api/community/schedule/events/ev_1`,
      {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${unboundSchedAndApproval.voucher}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Updated" }),
      },
    );
    expect(schedPatch.status).toBe(403);
    expect(await schedPatch.json()).toMatchObject({ code: "scope_denied" });
    expect(h.upstreamHits).toHaveLength(0);

    const unboundApproval = await rawPost(
      unboundSchedAndApproval.voucher,
      "/api/community/bots/creation-requests",
      JSON.stringify({ requestId: "req-unbound", bots: [] }),
    );
    expect(unboundApproval.status).toBe(403);
    expect(await unboundApproval.json()).toMatchObject({ code: "scope_denied" });

    // Bound clone sending non-object JSON to approval route passes raw buffer without crashing
    const bound = h.broker.mintClone("bot_1", "Maia#6751#7777", "rk_main", {
      ownerDmChannelId: "ch_dm_sc_77",
      ownerDmRef: "/.dm/gus#1813/#77",
    });
    const nonObjApproval = await rawPost(
      bound.voucher,
      "/api/community/bots/creation-requests",
      "[1,2,3]",
    );
    expect(nonObjApproval.status).toBe(200);

    // Non-identity Content-Encoding (gzip) on policy-inspected JSON route -> 415 unsupported_media_type
    const gzipRes = await rawPost(
      bound.voucher,
      "/api/community/bots/creation-requests",
      JSON.stringify({ requestId: "req-gzip", bots: [] }),
      { "content-encoding": "gzip" },
    );
    expect(gzipRes.status).toBe(415);
    expect(await gzipRes.json()).toMatchObject({ code: "unsupported_media_type" });

    // Oversized JSON body (>2 MiB) on policy-inspected JSON route -> 413 payload_too_large
    const hugeRes = await rawPost(
      bound.voucher,
      "/api/community/bots/creation-requests",
      JSON.stringify({ requestId: "req-huge", pad: "a".repeat(2 * 1024 * 1024 + 1024) }),
    );
    expect(hugeRes.status).toBe(413);
    expect(await hugeRes.json()).toMatchObject({ code: "payload_too_large" });
  });
});

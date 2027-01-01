import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createProxyServerApi } from "./proxy-server-api";

// Helpers for the mocked fetch — build a Response-shaped object that only
// implements what parseJsonResponse touches. Using the real Response class
// makes it hard to simulate an empty body distinct from JSON `"null"`, so a
// hand-rolled stub matches the code path more faithfully.
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
function jsonBody(body: string, init: { status?: number; ok?: boolean; headers?: Record<string, string> } = {}): Response {
  const status = init.status ?? 200;
  const ok = init.ok ?? (status >= 200 && status < 300);
  return {
    ok,
    status,
    headers: new Headers(init.headers ?? {}),
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  } as unknown as Response;
}
function textThrowingResponse(status: number, cause: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => {
      throw new TypeError(cause);
    },
  } as unknown as Response;
}
function bufferResponse(bytes: Uint8Array, headers: Record<string, string> = {}): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    arrayBuffer: async () => bytes.buffer,
    text: async () => "",
  } as unknown as Response;
}

const cfg = { proxyUrl: "http://proxy.test", voucher: "vch_test" };
const jsonOk = (payload: unknown, init?: { status?: number; ok?: boolean; headers?: Record<string, string> }) =>
  jsonBody(JSON.stringify(payload), init);

function apiWith(fetchImpl: FetchLike) {
  return createProxyServerApi({ ...cfg, fetchImpl: fetchImpl as typeof fetch });
}

function captureApi(responder: FetchLike) {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
    seen.push({ url: String(url), init });
    return responder(url, init);
  });
  return { seen, fetchImpl, api: apiWith(fetchImpl) };
}

function captureJsonApi(payload: unknown, init?: { status?: number; ok?: boolean; headers?: Record<string, string> }) {
  return captureApi(async () => jsonOk(payload, init));
}

async function expectProxyReject(
  fn: () => Promise<unknown>,
  expected: { message: string; status?: number; code?: string; hint?: string },
) {
  try {
    await fn();
    throw new Error("should have thrown");
  } catch (err) {
    expect((err as Error).message).toBe(expected.message);
    if (expected.status !== undefined) expect((err as { status?: number }).status).toBe(expected.status);
    if (expected.code !== undefined) expect((err as { code?: string }).code).toBe(expected.code);
    if (expected.hint !== undefined) expect((err as { hint?: string }).hint).toBe(expected.hint);
  }
}

describe("createProxyServerApi — updateProfile", () => {
  const avatarFixture = { filename: "me.png", contentType: "image/png", data: new Uint8Array([1]) };

  it("applies avatar before bio and returns one ordered result", async () => {
    const { seen, api } = captureApi(async (url) =>
      url.endsWith("/avatar")
        ? jsonOk({ url: "/api/community/bots/b1/avatar" })
        : jsonOk({ aboutMe: "infra" }),
    );
    const result = await api.updateProfile({
      bio: "infra",
      avatar: { filename: "me.png", contentType: "image/png", data: new Uint8Array([1, 2, 3]) },
    });
    expect(seen.map((entry) => entry.url)).toEqual([
      "http://proxy.test/api/community/users/me/avatar",
      "http://proxy.test/api/community/users/me/profile",
    ]);
    expect(seen[0]?.init?.body).toBeInstanceOf(FormData);
    expect(seen[1]?.init?.body).toBe(JSON.stringify({ aboutMe: "infra" }));
    expect(result).toEqual({ updated: ["avatar", "bio"], avatarUrl: "/api/community/bots/b1/avatar", bio: "infra" });
  });

  it("reports explicit partial state when avatar succeeds and bio fails", async () => {
    const fetchImpl = vi.fn<FetchLike>()
      .mockResolvedValueOnce(jsonOk({ url: "/api/community/bots/b1/avatar" }))
      .mockResolvedValue(jsonOk({ error: "bad bio" }, { status: 400 }));
    await expectProxyReject(
      () => apiWith(fetchImpl).updateProfile({ bio: "infra", avatar: avatarFixture }),
      { message: "bad bio", hint: "avatar was applied; bio was not applied" },
    );
  });

  it("retries bio in place without replaying a previously committed avatar", async () => {
    const fetchImpl = vi.fn<FetchLike>()
      .mockResolvedValueOnce(jsonOk({ url: "/api/community/bots/b1/avatar" }))
      .mockResolvedValueOnce(jsonOk({ error: "temporary" }, { status: 503 }))
      .mockResolvedValueOnce(jsonOk({ aboutMe: "infra" }));
    await expect(apiWith(fetchImpl).updateProfile({ bio: "infra", avatar: avatarFixture })).resolves.toEqual({
      updated: ["avatar", "bio"],
      avatarUrl: "/api/community/bots/b1/avatar",
      bio: "infra",
    });

    const urls = fetchImpl.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url.endsWith("/avatar"))).toHaveLength(1);
    expect(urls.filter((url) => url.endsWith("/profile"))).toHaveLength(2);
  });

  it("retains the partial-state hint when every bio retry fails after avatar commit", async () => {
    const fetchImpl = vi.fn<FetchLike>()
      .mockResolvedValueOnce(jsonOk({ url: "/api/community/bots/b1/avatar" }))
      .mockResolvedValue(jsonOk({ error: "D1 unavailable" }, { status: 503 }));
    await expectProxyReject(
      () => apiWith(fetchImpl).updateProfile({ bio: "infra", avatar: avatarFixture }),
      { message: "D1 unavailable", hint: "avatar was applied; bio was not applied" },
    );

    const urls = fetchImpl.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url.endsWith("/avatar"))).toHaveLength(1);
    expect(urls.filter((url) => url.endsWith("/profile"))).toHaveLength(4);
  });

  it("rejects an empty request before fetch", async () => {
    const fetchImpl = vi.fn<FetchLike>();
    await expect(apiWith(fetchImpl).updateProfile({})).rejects.toThrow("bio or avatar is required");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("createProxyServerApi — parseJsonResponse via call<T>", () => {
  it("throws structured 'non-JSON body' on empty 500", async () => {
    const api = apiWith(vi.fn(async () => jsonBody("", { status: 500 })));
    await expect(api.listServers({ agentId: "a1" as never })).rejects.toThrow(
      /upstream returned 500 with non-JSON body during listServers/,
    );
  });

  it("returns undefined on empty 200 (void endpoint like ack)", async () => {
    const api = apiWith(vi.fn(async () => jsonBody("", { status: 200 })));
    expect(await api.ack({ agentId: "a1", messageIds: [] } as never)).toBeUndefined();
  });

  it("returns undefined on 204 (empty successful body)", async () => {
    const api = apiWith(vi.fn(async () => jsonBody("", { status: 204 })));
    expect(await api.ack({ agentId: "a1", messageIds: [] } as never)).toBeUndefined();
  });

  it("throws 'non-JSON body' on truncated HTML 502", async () => {
    const api = apiWith(vi.fn(async () => jsonBody("<html>bad gateway", { status: 502 })));
    await expect(api.listServers({ agentId: "a1" as never })).rejects.toThrow(
      /upstream returned 502 with non-JSON body during listServers/,
    );
  });

  it("throws 'body read failed' when res.text() rejects mid-read", async () => {
    const api = apiWith(vi.fn(async () => textThrowingResponse(500, "terminated")));
    await expect(api.listServers({ agentId: "a1" as never })).rejects.toThrow(
      /upstream body read failed during listServers \(500\): terminated/,
    );
  });

  it("preserves .code and .hint from a structured error body on non-2xx", async () => {
    const api = apiWith(vi.fn(async () =>
      jsonOk({ error: "not allowed", code: "forbidden", hint: "check owner" }, { status: 403 }),
    ));
    await expectProxyReject(
      () => api.listServers({ agentId: "a1" as never }),
      { message: "not allowed", status: 403, code: "forbidden", hint: "check owner" },
    );
  });

  it("GETs /api/community/servers and projects the superset row down to a lean handle", async () => {
    // Superset response the unified GET /servers returns for a bot: full rows
    // with icon/ownerId/description that MUST NOT reach the bot's context.
    const { seen, api } = captureJsonApi({
      servers: [
        { id: "srv_1", name: "Studio", discriminator: "0042", icon: "https://cdn/x.png", ownerId: "u_owner", description: "secret" },
        { id: "srv_2", name: "Lab", discriminator: "12345", icon: null, ownerId: "u_owner" },
      ],
    });
    const out = await api.listServers({ agentId: "a1" as never });
    // Single projection point: only the handle survives — no id/name fields or metadata.
    expect(out).toEqual({ servers: [{ handle: "Studio#0042" }, { handle: "Lab#12345" }] });
    // Folded verb hits the real REST path (GET), not a flat POST /api/listServers.
    expect(seen.at(-1)!.url).toBe("http://proxy.test/api/community/servers");
    expect(seen.at(-1)!.init?.method).toBe("GET");
  });
});

describe("createProxyServerApi — joinServer projection", () => {
  it("projects the unified join route superset to one valid handle without identity leakage", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonOk({
      member: { id: "mem_1", userId: "bot_1" },
      serverId: "srv_1",
      server: { id: "srv_1", name: "Design Studio", discriminator: "0042" },
    }));
    const out = await apiWith(fetchImpl).joinServer({ agentId: "a1" as never, invite: "tok_abc" });

    expect(out).toEqual({ server: { handle: "Design Studio#0042" } });
    expect(Object.keys(out.server)).toEqual(["handle"]);
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://proxy.test/api/community/invites/tok_abc/join",
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("createProxyServerApi — leaveServer", () => {
  it("POSTs the canonical leave door and constructs the lean result after 204", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonBody("", { status: 204 }));
    await expect(apiWith(fetchImpl).leaveServer({ agentId: "a1", server: "Alook#5620" })).resolves.toEqual({
      left: "Alook#5620",
      scope: "server",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://proxy.test/api/community/servers/resolve/leave?server=Alook%235620",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("preserves structured error status, message, code, and hint", async () => {
    const api = apiWith(vi.fn(async () =>
      jsonOk({ error: "owner cannot leave", code: "forbidden", hint: "delete the server instead" }, { status: 400 }),
    ));
    await expectProxyReject(
      () => api.leaveServer({ agentId: "a1", server: "Alook#5620" }),
      { message: "owner cannot leave", status: 400, code: "forbidden", hint: "delete the server instead" },
    );
  });
});

describe("createProxyServerApi — message properties", () => {
  it("uses the canonical properties resource for set/list/remove", async () => {
    const { seen, api } = captureApi(async (_url, init) =>
      init?.method === "GET"
        ? jsonOk({ capabilities: ["emoji"], properties: [{ type: "emoji", value: [] }] })
        : jsonOk({ type: "emoji", value: "👍", changed: true }),
    );
    const target = { channel: "/demo#1234/general", seq: 42 };
    const property = { type: "emoji", value: "👍" };
    await expect(api.messagePropertySet({ ...target, property })).resolves.toEqual({
      type: "emoji", value: "👍", changed: true,
    });
    await expect(api.messagePropertyList(target)).resolves.toEqual({
      capabilities: ["emoji"], properties: [{ type: "emoji", value: [] }],
    });
    await expect(api.messagePropertyRemove({ ...target, property })).resolves.toEqual({
      type: "emoji", value: "👍", changed: true,
    });

    expect(seen.map((call) => [call.url, call.init?.method])).toEqual([
      ["http://proxy.test/api/community/messages/resolve/properties?type=emoji", "PUT"],
      ["http://proxy.test/api/community/messages/resolve/properties?ref=%2Fdemo%231234%2Fgeneral&seq=42", "GET"],
      ["http://proxy.test/api/community/messages/resolve/properties?type=emoji", "DELETE"],
    ]);
    expect(JSON.parse(String(seen[0].init?.body))).toEqual({ ...target, property });
    expect(JSON.parse(String(seen[2].init?.body))).toEqual({ ...target, property });
  });
});

describe("createProxyServerApi — message marks", () => {
  it("GETs the caller-scoped aggregate list without a body", async () => {
    const { seen, api } = captureJsonApi({ marked: [] });
    await expect(api.listMarks({ agentId: "ignored" })).resolves.toEqual({ marked: [] });
    expect(seen[0]).toMatchObject({ url: "http://proxy.test/api/community/users/me/marks", init: { method: "GET" } });
    expect(seen[0].init?.body).toBeUndefined();
  });
});

describe("createProxyServerApi — send (retargeted to the canonical messages door)", () => {
  it("POSTs the canonical door with ref-in-body; replyToSeq retained, agentId stripped", async () => {
    const { seen, api } = captureJsonApi({
      state: "sent",
      message: { seq: "#8", channel: "/demo#1234/general", sender: "@a", content: { text: "on it" }, time: "" },
    });
    await api.send({ agentId: "a1", channel: "/demo#1234/general", content: { text: "on it" }, replyToSeq: 37, force: true });
    // Canonical messages door; the `resolve` placeholder id (bot holds a ref).
    expect(seen[0].url).toBe("http://proxy.test/api/community/channels/resolve/messages");
    expect(seen[0].init?.method).toBe("POST");
    const body = JSON.parse(String(seen[0].init?.body ?? "{}"));
    // The channel REF stays in the body (resolved server-side); replyToSeq kept.
    expect(body.channel).toBe("/demo#1234/general");
    expect(body.replyToSeq).toBe(37);
    expect(body.force).toBe(true);
    expect(body.agentId).toBeUndefined();
  });
});

describe("createProxyServerApi — channelMember (retargeted to the canonical members door)", () => {
  it("GETs channels/{id}/members with ?ref= (encoded); returns the ChannelMemberResult", async () => {
    const { seen, api } = captureJsonApi({ visibility: "private", members: [{ handle: "a#0001", role: "member" }] });
    const res = await api.channelMember({ channel: "/demo#1234/general" });
    expect(res).toEqual({ visibility: "private", members: [{ handle: "a#0001", role: "member" }] });
    const u = new URL(seen[0].url);
    expect(u.pathname).toBe("/api/community/channels/resolve/members");
    expect(u.searchParams.get("ref")).toBe("/demo#1234/general");
    expect(seen[0].init?.method).toBe("GET");
  });
});

describe("createProxyServerApi — leaveChannel", () => {
  it.each([
    ["/demo#1234/private-team", "/api/community/channels/resolve/members/self", "channel"],
    ["/demo#1234/general/#42", "/api/community/channels/resolve/participants/self", "thread"],
  ])("routes %s to the canonical delete door", async (ref, pathname, scope) => {
    const { seen, api } = captureApi(async () => jsonBody("", { status: 204 }));
    await expect(api.leaveChannel({ agentId: "a1", channel: ref })).resolves.toEqual({ left: ref, scope });
    const url = new URL(seen[0]!.url);
    expect(url.pathname).toBe(pathname);
    expect(url.searchParams.get("ref")).toBe(ref);
    expect(seen[0]!.init?.method).toBe("DELETE");
  });
});

describe("createProxyServerApi — renameChannel", () => {
  it("PATCHes channels/resolve?ref= and projects { channel, name }", async () => {
    const { seen, api } = captureJsonApi({ id: "thr_raw_id", name: "Auth timeout investigation" });
    await expect(
      api.renameChannel({ agentId: "a1", channel: "/demo#1234/general/#42", name: "Auth timeout investigation" }),
    ).resolves.toEqual({ channel: "/demo#1234/general/#42", name: "Auth timeout investigation" });
    const url = new URL(seen[0]!.url);
    expect(url.pathname).toBe("/api/community/channels/resolve");
    expect(url.searchParams.get("ref")).toBe("/demo#1234/general/#42");
    expect(seen[0]!.init?.method).toBe("PATCH");
    expect(JSON.parse(String(seen[0]!.init?.body))).toEqual({ name: "Auth timeout investigation" });
  });
});

describe("createProxyServerApi — listMembers (retargeted to servers/{id}/members)", () => {
  it("GETs servers/{id}/members with ?server= (encoded); returns { members }", async () => {
    const { seen, api } = captureJsonApi({ members: [{ handle: "a#0001", role: "owner" }] });
    const res = await api.listMembers({ agentId: "a1", server: "Design Studio" });
    expect(res).toEqual({ members: [{ handle: "a#0001", role: "owner" }] });
    const u = new URL(seen[0].url);
    // servers collection door with the `resolve` placeholder id (bot holds a ref).
    expect(u.pathname).toBe("/api/community/servers/resolve/members");
    expect(u.searchParams.get("server")).toBe("Design Studio");
    expect(seen[0].init?.method).toBe("GET");
  });
});

describe("createProxyServerApi — listChannels (retargeted to servers/{id}/channels + servers/channels)", () => {
  const runList = async (req: Parameters<ReturnType<typeof createProxyServerApi>["listChannels"]>[0], payload: unknown) => {
    const { seen, api } = captureJsonApi(payload);
    const result = await api.listChannels(req);
    return { result, url: new URL(seen[0].url), method: seen[0].init?.method };
  };

  it("single server: GETs servers/{id}/channels with ?server= and preserves enriched metadata", async () => {
    const dm = {
      ref: "/.dm/Alice#0001", name: "Alice#0001", type: "dm", visibility: "private", unread: 2,
      last: { at: "2026-01-02T00:00:00.000Z", from: "@Alice#0001", text: "hi" },
      unrepliedMention: true, unrepliedMentionRef: "/.dm/Alice#0001#4",
    };
    const { result, url, method } = await runList(
      { agentId: "a1", server: ".dm" },
      { groups: [{ category: { name: "Direct Messages", private: true }, channels: [{ id: "dm_1", ...dm }] }] },
    );
    expect([method, url.pathname, url.searchParams.get("server")]).toEqual(["GET", "/api/community/servers/resolve/channels", ".dm"]);
    expect(result).toEqual({ groups: [{ category: { name: "Direct Messages", private: true }, channels: [dm] }] });
  });

  it("child threads (--channel) and global recent list strip internal ids and pass query params", async () => {
    const thread = { ref: "/Alook#5620/issues/#397", name: "Channel list", type: "thread", visibility: "public", unread: 1 };
    const child = await runList(
      { agentId: "a1", channel: "/Alook#5620/issues", limit: 15 },
      { channels: [{ id: "th_1", ...thread }] },
    );
    expect([child.url.pathname, child.url.searchParams.get("channel"), child.url.searchParams.get("limit")]).toEqual([
      "/api/community/servers/resolve/channels", "/Alook#5620/issues", "15",
    ]);
    expect(child.result).toEqual({ channels: [thread] });

    const grp = { ref: "/.group/ab12cd34", name: "Launch Crew", type: "group_dm", visibility: "private", memberCount: 3, unread: 0 };
    const global = await runList({ agentId: "a1", limit: 20 }, { channels: [{ id: "ab12cd34", ...grp }] });
    expect([global.method, global.url.pathname, global.url.searchParams.get("view"), global.url.searchParams.get("limit")]).toEqual([
      "GET", "/api/community/servers/channels", "recent", "20",
    ]);
    expect(global.result).toEqual({ channels: [grp] });
  });
});

describe("createProxyServerApi — inbox trinity pull/snapshot/ack (retargeted to users/me/inbox)", () => {
  it("ack POSTs users/me/inbox/ack with cursors, agentId stripped (advance verb)", async () => {
    const { seen, api } = captureJsonApi({ ok: true, applied: [], failed: [] });
    const result = await api.ack({ agentId: "a1", cursors: [{ channel: "/s/c", seq: 5 }] } as never);
    expect(result).toEqual({ ok: true, applied: [], failed: [] });
    expect(seen[0].url).toBe("http://proxy.test/api/community/users/me/inbox/ack");
    expect(seen[0].init?.method).toBe("POST");
    const body = JSON.parse(String(seen[0].init?.body ?? "{}"));
    expect(body.cursors).toEqual([{ channel: "/s/c", seq: 5 }]);
    expect(body.agentId).toBeUndefined();
  });

  it("inboxPull POSTs users/me/inbox/pull with {max} in body, agentId stripped", async () => {
    const { seen, api } = captureJsonApi({ messages: [], hasMore: false, markedCount: 0 });
    await api.inboxPull({ agentId: "a1" as never, max: 10 });
    expect(seen[0].url).toBe("http://proxy.test/api/community/users/me/inbox/pull");
    expect(seen[0].init?.method).toBe("POST");
    const body = JSON.parse(String(seen[0].init?.body ?? "{}"));
    expect(body.max).toBe(10);
    expect(body.agentId).toBeUndefined();
  });

  it("inboxPull surfaces an upstream empty 500 as the stable non-JSON error", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonBody("", { status: 500 }));
    await expect(apiWith(fetchImpl).inboxPull({ agentId: "a1" as never, max: 1 })).rejects.toThrow(
      "upstream returned 500 with non-JSON body during inboxPull",
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("inboxSnapshot GETs users/me/inbox/snapshot (pure peek, no body)", async () => {
    const { seen, api } = captureJsonApi({ rows: [], pendingChannels: 0, pendingMessages: 0 });
    await api.inboxSnapshot({ agentId: "a1" as never });
    expect(seen[0].url).toBe("http://proxy.test/api/community/users/me/inbox/snapshot");
    expect(seen[0].init?.method).toBe("GET");
    expect(seen[0].init?.body).toBeUndefined();
  });
});

describe("createProxyServerApi — local commit", () => {
  it("sends only log and reset to the authenticated local endpoint", async () => {
    const { seen, fetchImpl, api } = captureJsonApi({ committed: true, no: 0, reset: false });
    expect(await api.commit({ log: "I reviewed the source.", reset: false, agentId: "foreign" } as never)).toEqual({
      committed: true, no: 0, reset: false,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(seen[0].url).toBe("http://proxy.test/__alook/local/commit");
    expect(seen[0].init?.method).toBe("POST");
    expect(JSON.parse(String(seen[0].init?.body))).toEqual({ log: "I reviewed the source.", reset: false });
  });
});

describe("createProxyServerApi — resolve (retargeted to the canonical hydrate door)", () => {
  it("GETs messages/{id} with ref+seq on the query; returns the {message} shape", async () => {
    const { seen, api } = captureJsonApi({
      message: { seq: "#42", channel: "/demo#1234/general", sender: "@a", content: { text: "hi" }, time: "" },
    });
    const res = await api.resolve({ agentId: "a1", channel: "/demo#1234/general", seq: 42 });
    expect(res.message.seq).toBe("#42");
    const u = new URL(seen[0].url);
    // resolve is its OWN door (GET messages/{id} hydrate) — NOT the seq→id lookup.
    expect(u.pathname).toBe("/api/community/messages/resolve");
    expect(u.searchParams.get("ref")).toBe("/demo#1234/general");
    expect(u.searchParams.get("seq")).toBe("42");
    expect(seen[0].init?.method).toBe("GET");
  });
});

describe("createProxyServerApi — read (retargeted to the canonical messages door GET)", () => {
  it("GETs the canonical door with ?ref= (encoded) + seq anchors on the query", async () => {
    const { seen, api } = captureJsonApi({ items: [], hasMore: false });
    await api.read({ agentId: "a1", channel: "/demo#1234/general", before: 50, limit: 20 });
    const u = new URL(seen[0].url);
    expect(u.pathname).toBe("/api/community/channels/resolve/messages");
    // ref is URL-encoded on the query (carries `/`).
    expect(u.searchParams.get("ref")).toBe("/demo#1234/general");
    expect(u.searchParams.get("before")).toBe("50");
    expect(u.searchParams.get("limit")).toBe("20");
    expect(seen[0].init?.method).toBe("GET");
  });
});

describe("caller-side ref-encode `/#` round-trip (carry — Ingaborg #267)", () => {
  const THREAD_REF = "/demo#1234/general/#42";
  const capture = () => captureJsonApi({ items: [], hasMore: false, message: {}, visibility: "public", hint: "x" });

  function assertRoundTrip(rawUrl: string) {
    // `#` is encoded, not a bare fragment delimiter.
    expect(rawUrl).toContain("%23");
    expect(rawUrl).not.toContain("/#42");
    // decoding the ref param recovers the exact ref.
    expect(new URL(rawUrl).searchParams.get("ref")).toBe(THREAD_REF);
  }

  it("read round-trips a `/#` thread ref", async () => {
    const { seen, api } = capture();
    await api.read({ agentId: "a1", channel: THREAD_REF });
    assertRoundTrip(seen[0].url);
  });

  it("resolve round-trips a `/#` thread ref", async () => {
    const { seen, api } = capture();
    await api.resolve({ agentId: "a1", channel: THREAD_REF, seq: 42 });
    assertRoundTrip(seen[0].url);
  });

  it("channelMember round-trips a `/#` thread ref", async () => {
    const { seen, api } = capture();
    await api.channelMember({ channel: THREAD_REF });
    assertRoundTrip(seen[0].url);
  });

  it("send carries the `/#` ref in the JSON body (POST — no query encoding needed)", async () => {
    const { seen, api } = captureJsonApi({ state: "sent", message: {} });
    await api.send({ agentId: "a1", channel: THREAD_REF, content: { text: "hi" } });
    // In a JSON body the ref is a plain string value — no URL encoding, intact.
    expect(JSON.parse(String(seen[0].init?.body ?? "{}")).channel).toBe(THREAD_REF);
  });
});

describe("createProxyServerApi — callUpload via parseJsonResponse", () => {
  const pngFile = { data: new Uint8Array([1, 2, 3]), filename: "x.png", contentType: "image/png" };

  it("throws 'non-JSON body' on empty 500", async () => {
    const api = apiWith(vi.fn(async () => jsonBody("", { status: 500 })));
    await expect(
      api.attachmentUpload({ agentId: "a1", target: "/c/s/g", file: pngFile } as never),
    ).rejects.toThrow(/upstream returned 500 with non-JSON body during attachmentUpload/);
  });

  it.each([undefined, "/demo#1234/general"])("keeps the upload API path with optional legacy target %s", async (target) => {
    const { seen, api } = captureJsonApi({ id: "att_1", filename: "x.png", contentType: "image/png", size: 3 });
    const out = await api.attachmentUpload({
      agentId: "a1",
      ...(target !== undefined ? { target } : {}),
      file: pngFile,
    } as never);
    expect(out).toEqual({ id: "att_1", filename: "x.png", contentType: "image/png", size: 3 });
    const u = new URL(seen[0].url);
    expect(u.pathname).toBe("/api/community/channels/resolve/attachments");
    expect(u.searchParams.get("target")).toBe(target ?? null);
    expect(seen[0].init?.method).toBe("POST");
  });

  it("includes thumbnail and dimensions in the canonical multipart body", async () => {
    const { seen, api } = captureJsonApi({ id: "att_1", filename: "x.png", contentType: "image/png", size: 3, hasThumbnail: true });
    const out = await api.attachmentUpload({
      agentId: "a1",
      target: "/demo#1234/general",
      file: pngFile,
      thumbnail: { data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), filename: "thumbnail.jpg", contentType: "image/jpeg" },
      width: 640,
      height: 480,
    });
    const form = seen[0].init?.body as FormData;
    expect(out.hasThumbnail).toBe(true);
    expect((form.get("thumbnail") as File).type).toBe("image/jpeg");
    expect(form.get("width")).toBe("640");
    expect(form.get("height")).toBe("480");
  });

  it("forwards displayMode=sticker in the multipart body when requested", async () => {
    const { seen, api } = captureJsonApi({
      id: "att_sticker",
      filename: "wave.webp",
      contentType: "image/webp",
      size: 30,
      displayMode: "sticker",
    });
    const out = await api.attachmentUpload({
      agentId: "a1",
      file: { data: new Uint8Array(30), filename: "wave.webp", contentType: "image/webp" },
      displayMode: "sticker",
    });
    const form = seen[0].init?.body as FormData;
    expect(out.displayMode).toBe("sticker");
    expect(form.get("displayMode")).toBe("sticker");
  });
});

describe("createProxyServerApi — callDownload", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pxdl-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("routes empty-500 error branch through parseJsonResponse", async () => {
    const api = apiWith(vi.fn(async () => jsonBody("", { status: 500 })));
    await expect(
      api.attachmentDownload({ agentId: "a1", id: "att_1", destPath: path.join(tmp, "out.bin") } as never),
    ).rejects.toThrow(/upstream returned 500 with non-JSON body during attachmentDownload/);
  });

  it("happy path writes the binary body to destPath", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const { seen, api } = captureApi(async () =>
      bufferResponse(bytes, {
        "content-type": "image/png",
        "content-length": String(bytes.length),
        "x-alook-filename": encodeURIComponent("hi.png"),
      }),
    );
    const dest = path.join(tmp, "out.png");
    const out = await api.attachmentDownload({ agentId: "a1", id: "att_1", destPath: dest } as never);
    expect(out).toMatchObject({ path: dest, filename: "hi.png", contentType: "image/png", size: bytes.length });
    expect(fs.readFileSync(dest)).toEqual(Buffer.from(bytes));
    // Retargeted: GET the canonical attachments door with the id in the PATH
    // (`resolve` placeholder channel segment), not the old POST-body flat verb.
    expect(new URL(seen[0].url).pathname).toBe("/api/community/channels/resolve/attachments/att_1");
    expect(seen[0].init?.method).toBe("GET");
  });
});

describe("createProxyServerApi — friendRequest / listFriends", () => {
  it("friendRequest POSTs to /api/community/friends/request (retargeted), strips agentId, decodes the envelope", async () => {
    const { seen, api } = captureJsonApi({ friendshipId: "fr_1", status: "pending", hint: "ask your owner" });
    const res = await api.friendRequest({ agentId: "a1" as never, username: "Alice#0042" });
    expect(res).toEqual({ friendshipId: "fr_1", status: "pending", hint: "ask your owner" });
    expect(seen[0].url).toBe("http://proxy.test/api/community/friends/request");
    expect(seen[0].init?.method).toBe("POST");
    const body = JSON.parse(String(seen[0].init?.body ?? "{}"));
    expect(body).toEqual({ username: "Alice#0042" });
    expect(body.agentId).toBeUndefined();
  });

  it("friendRequest surfaces .code and .hint from a 409 error body", async () => {
    const api = apiWith(vi.fn(async () =>
      jsonOk({ error: "already friends", code: "already_friends", hint: "already" }, { status: 409 }),
    ));
    await expectProxyReject(
      () => api.friendRequest({ agentId: "a1" as never, username: "Bob#0042" }),
      { message: "already friends", code: "already_friends", hint: "already" },
    );
  });

  it("listFriends fans out to friends/accepted + friends/pending (GET, no target-user) and composes 3 buckets", async () => {
    const { seen, api } = captureApi(async (url) =>
      url.endsWith("/friends/accepted")
        ? jsonOk({ accepted: [{ userId: "u1", handle: "A#1" }] })
        : jsonOk({ pendingIncoming: [{ userId: "u2", handle: "B#2" }], pendingOutgoing: [] }),
    );
    const res = await api.listFriends({ agentId: "a1" as never });
    // Composed the flat 3-bucket shape `alook friend list` renders — CLI unchanged.
    expect(res).toEqual({
      accepted: [{ userId: "u1", handle: "A#1" }],
      pendingIncoming: [{ userId: "u2", handle: "B#2" }],
      pendingOutgoing: [],
    });
    expect(seen.map((s) => s.url).sort()).toEqual([
      "http://proxy.test/api/community/friends/accepted",
      "http://proxy.test/api/community/friends/pending",
    ]);
    // Bucket reads are GETs and NEVER hit friends/blocked (owner-only, bot-403).
    expect(seen.every((s) => s.init?.method === "GET")).toBe(true);
    expect(seen.some((s) => s.url.includes("/friends/blocked"))).toBe(false);
  });

  it("friendRequest throws the 'non-JSON body' pattern on an empty 500", async () => {
    const api = apiWith(vi.fn(async () => jsonBody("", { status: 500 })));
    await expect(api.friendRequest({ agentId: "a1" as never, username: "A#0001" })).rejects.toThrow(
      /upstream returned 500 with non-JSON body during friendRequest/,
    );
  });

  it("listFriends throws the 'non-JSON body' pattern when a bucket endpoint 500s", async () => {
    const api = apiWith(vi.fn(async () => jsonBody("", { status: 500 })));
    await expect(api.listFriends({ agentId: "a1" as never })).rejects.toThrow(
      /upstream returned 500 with non-JSON body during listFriends/,
    );
  });

  it("friendRemove DELETEs /api/community/friends/resolve?username=... with voucher bearer and decodes the envelope", async () => {
    const { seen, api } = captureJsonApi({
      removed: true,
      friendshipId: "fr_ext_1",
      username: "Alice#0042",
      previousStatus: "accepted",
    });
    const res = await api.friendRemove({ agentId: "a1" as never, username: "Alice#0042" });
    expect(res).toEqual({
      removed: true,
      friendshipId: "fr_ext_1",
      username: "Alice#0042",
      previousStatus: "accepted",
    });
    expect(seen.map((s) => ({
      url: s.url,
      method: s.init?.method,
      auth: new Headers(s.init?.headers).get("authorization") ?? undefined,
    }))).toEqual([
      {
        url: "http://proxy.test/api/community/friends/resolve?username=Alice%230042",
        method: "DELETE",
        auth: `Bearer ${cfg.voucher}`,
      },
    ]);
  });
});

it("sends cover bytes unchanged through the credential proxy with attach capability", async () => {
 const { resolveProxyCapability } = await import("../credentials/route-policy");
 const data = new Uint8Array([137, 80, 78, 71]);
 const fetchImpl = vi.fn(async () => Response.json({ id: "page_test", etag: '"revision"' }));
 const api = createProxyServerApi({ ...cfg, fetchImpl: fetchImpl as typeof fetch });
 expect(await api.pageCover({ id: "page_test", data, contentType: "image/png" })).toEqual({ id: "page_test", etag: '"revision"' });
 expect(fetchImpl).toHaveBeenCalledWith("http://proxy.test/api/community/pages/page_test/cover", { method: "PUT", headers: { authorization: "Bearer vch_test", "content-type": "image/png" }, body: data });
 expect(resolveProxyCapability("PUT", "/api/community/pages/page_test/cover")).toBe("attach");
});

describe("notification settings proxy client + route policy", () => {
  it("routes GET, PUT, and DELETE for server and channel notification refs through existing /users/me/notifications endpoints", async () => {
    const { resolveProxyCapability } = await import("../credentials/route-policy");
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchImpl: FetchLike = vi.fn(async (url, init) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body as string | undefined });
      return jsonBody(JSON.stringify({
        target: "/Studio#0042",
        scope: "server",
        override: null,
        effective: "mentions",
        serverDefault: "mentions",
      }));
    });
    const api = createProxyServerApi({ ...cfg, fetchImpl: fetchImpl as typeof fetch });

    await api.getNotificationSetting!({ target: "/Studio#0042" });
    await api.setNotificationSetting!({ target: "/Studio#0042", level: "all" });
    await api.setNotificationSetting!({ target: "/Studio#0042", level: "default" });
    await api.setNotificationSetting!({ target: "/Studio#0042/general", level: "mentions" });
    await api.setNotificationSetting!({ target: "/Studio#0042/general/#12", level: "default" });

    expect(calls).toEqual([
      {
        url: "http://proxy.test/api/community/users/me/notifications?ref=%2FStudio%230042",
        method: "GET",
        body: undefined,
      },
      {
        url: "http://proxy.test/api/community/users/me/notifications/server/resolve?server=Studio%230042",
        method: "PUT",
        body: JSON.stringify({ level: "all" }),
      },
      {
        url: "http://proxy.test/api/community/users/me/notifications/server/resolve?server=Studio%230042",
        method: "DELETE",
        body: undefined,
      },
      {
        url: "http://proxy.test/api/community/users/me/notifications/channel/resolve?ref=%2FStudio%230042%2Fgeneral",
        method: "PUT",
        body: JSON.stringify({ level: "mentions" }),
      },
      {
        url: "http://proxy.test/api/community/users/me/notifications/channel/resolve?ref=%2FStudio%230042%2Fgeneral%2F%2312",
        method: "DELETE",
        body: undefined,
      },
    ]);

    expect(resolveProxyCapability("GET", "/api/community/users/me/notifications")).toBe("read");
    expect(resolveProxyCapability("PUT", "/api/community/users/me/notifications/server/resolve")).toBe("profile");
    expect(resolveProxyCapability("DELETE", "/api/community/users/me/notifications/server/resolve")).toBe("profile");
    expect(resolveProxyCapability("PUT", "/api/community/users/me/notifications/channel/resolve")).toBe("profile");
    expect(resolveProxyCapability("DELETE", "/api/community/users/me/notifications/channel/resolve")).toBe("profile");
    expect(resolveProxyCapability("PUT", "/api/community/users/me/notifications/server/srv_raw_id")).toBeUndefined();
    expect(resolveProxyCapability("PUT", "/api/community/users/me/notifications/channel/ch_raw_id")).toBeUndefined();
  });
});

describe("Alook Docs proxy client + route policy", () => {
  it("routes pageDocRead and pageDocWrite to /api/community/pages/:id/doc with read/send capabilities", async () => {
    const { resolveProxyCapability } = await import("../credentials/route-policy");
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchImpl: FetchLike = vi.fn(async (url, init) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body as string | undefined });
      return jsonBody(JSON.stringify({
        id: "page_doc_9",
        type: "docs",
        title: "Launch Spec",
        markdown: "# Launch Spec\n\nBody",
        etag: "etag_9",
        updatedAt: "2026-12-10T12:00:00.000Z",
        canEdit: true,
        canManageShare: false,
      }));
    });
    const api = createProxyServerApi({ ...cfg, fetchImpl: fetchImpl as typeof fetch });

    const read = await api.pageDocRead!({ id: "page_doc_9" });
    expect(read.etag).toBe("etag_9");

    const written = await api.pageDocWrite!({
      id: "page_doc_9",
      markdown: "# Launch Spec\n\nUpdated",
      title: "Launch Spec",
      ifMatch: "etag_9",
    });
    expect(written.id).toBe("page_doc_9");

    expect(calls).toEqual([
      {
        url: "http://proxy.test/api/community/pages/page_doc_9/doc",
        method: "GET",
        body: undefined,
      },
      {
        url: "http://proxy.test/api/community/pages/page_doc_9/doc",
        method: "PUT",
        body: JSON.stringify({
          markdown: "# Launch Spec\n\nUpdated",
          ifMatch: "etag_9",
          title: "Launch Spec",
        }),
      },
    ]);

    expect(resolveProxyCapability("GET", "/api/community/pages/page_doc_9/doc")).toBe("read");
    expect(resolveProxyCapability("PUT", "/api/community/pages/page_doc_9/doc")).toBe("send");
    expect(resolveProxyCapability("POST", "/api/community/pages/page_doc_9/doc")).toBeUndefined();
  });
});

describe("createProxyServerApi → route-policy exhaustive contract", () => {
  it("exercises every createProxyServerApi method/action and verifies route-policy match, capability, and write-route PII policy", async () => {
    const { matchProxyRoute } = await import("../credentials/route-policy");
    type ProxyApi = ReturnType<typeof createProxyServerApi>;
    type RecordedCall = { label: string; method: string; url: string };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-api-contract-"));
    try {
      const recorded: RecordedCall[] = [];
      let currentLabel = "";
      const fetchImpl: FetchLike = vi.fn(async (url, init) => {
        const method = (init?.method ?? "GET").toUpperCase();
        recorded.push({ label: currentLabel, method, url: String(url) });
        if (String(url).includes("/attachments/att_")) {
          return bufferResponse(new Uint8Array([1, 2, 3]), {
            "content-type": "application/octet-stream",
            "content-length": "3",
            "x-alook-filename": encodeURIComponent("doc.bin"),
          });
        }
        if (method === "POST" && String(url).endsWith("/api/community/pages")) {
          return jsonBody(JSON.stringify({
            kind: "alook_page",
            id: "page_1",
            type: "docs",
            title: "Spec",
          }));
        }
        if (method === "PUT" && /\/api\/community\/pages\/[^/]+$/.test(String(url))) {
          return jsonBody(JSON.stringify({
            kind: "alook_page",
            id: "page_1",
            type: "page",
            title: "Updated Page",
          }));
        }
        if (method === "POST" && String(url).includes("/invites/") && String(url).endsWith("/join")) {
          return jsonBody(JSON.stringify({ server: { name: "Studio", discriminator: "0042" } }));
        }
        if (method === "GET" && String(url).endsWith("/api/community/servers")) {
          return jsonBody(JSON.stringify({ servers: [{ name: "Studio", discriminator: "0042" }] }));
        }
        return jsonBody(JSON.stringify({
          ok: true,
          groups: [],
          accepted: [],
          pendingIncoming: [],
          pendingOutgoing: [],
          marked: [],
          messages: [],
          hasMore: false,
          markedCount: 0,
          applied: [],
          failed: [],
          url: "/api/community/bots/b1/avatar",
          aboutMe: "bio",
          id: "page_1",
          etag: "etag_1",
          category: { name: "Engineering", private: false },
          channel: { name: "backend", type: "text" },
          ref: "/Studio#0042/backend",
          visibility: "public",
        }));
      });

      const api = createProxyServerApi({ ...cfg, fetchImpl: fetchImpl as typeof fetch });
      const run = async (label: string, fn: () => Promise<unknown>) => {
        currentLabel = label;
        await fn();
      };

      // Compile-time exhaustive over every method on ServerApi returned by createProxyServerApi.
      const invokers: Record<keyof ProxyApi, (client: ProxyApi) => Promise<void>> = {
        platformFeedback: (c) => run("platformFeedback", () => c.platformFeedback!({ category: "bug", summary: "s", details: "d" } as never)),
        platformMachine: async (c) => {
          await run("platformMachine:list", () => c.platformMachine!({ action: "list" }));
          await run("platformMachine:backends", () => c.platformMachine!({ action: "backends", machineId: "mach_1" }));
          await run("platformMachine:discover", () => c.platformMachine!({ action: "discover", machineId: "mach_1", backendId: "codex" } as never));
        },
        platformBot: async (c) => {
          await run("platformBot:list", () => c.platformBot!({ action: "list" }));
          await run("platformBot:create", () => c.platformBot!({ action: "create", requestId: "req_1", bots: [] } as never));
        },
        platformServer: (c) => run("platformServer", () => c.platformServer!({ action: "setup", requestId: "req_1" } as never)),
        platformTrigger: async (c) => {
          await run("platformTrigger:list", () => c.platformTrigger!({ action: "list" }));
          await run("platformTrigger:deliveries", () => c.platformTrigger!({ action: "deliveries", triggerId: "trg_1", limit: 5 }));
          await run("platformTrigger:test", () => c.platformTrigger!({ action: "test", triggerId: "trg_1" }));
          await run("platformTrigger:qr", () => c.platformTrigger!({ action: "qr", triggerId: "trg_1" }));
          await run("platformTrigger:request", () => c.platformTrigger!({ action: "request", request: {} } as never));
        },
        scheduleList: (c) => run("scheduleList", () => c.scheduleList!({ from: "2026-01-01T00:00:00Z" })),
        scheduleCreate: (c) => run("scheduleCreate", () => c.scheduleCreate!({ title: "t" } as never)),
        scheduleUpdate: (c) => run("scheduleUpdate", () => c.scheduleUpdate!({ id: "ev_1", patch: {} } as never)),
        scheduleDelete: (c) => run("scheduleDelete", () => c.scheduleDelete!({ id: "ev_1" })),
        listServers: (c) => run("listServers", () => c.listServers({ agentId: "a1" })),
        joinServer: (c) => run("joinServer", () => c.joinServer({ agentId: "a1", invite: "inv_1" })),
        leaveServer: (c) => run("leaveServer", () => c.leaveServer({ agentId: "a1", server: "Studio#0042" })),
        listChannels: async (c) => {
          await run("listChannels:all", () => c.listChannels({ agentId: "a1" }));
          await run("listChannels:server", () => c.listChannels({ agentId: "a1", server: "Studio#0042" }));
        },
        channelMember: (c) => run("channelMember", () => c.channelMember({ channel: "/Studio#0042/general" })),
        leaveChannel: async (c) => {
          await run("leaveChannel:channel", () => c.leaveChannel({ agentId: "a1", channel: "/Studio#0042/general" }));
          await run("leaveChannel:thread", () => c.leaveChannel({ agentId: "a1", channel: "/Studio#0042/general/#1" }));
        },
        renameChannel: (c) =>
          run("renameChannel", () =>
            c.renameChannel({ agentId: "a1", channel: "/Studio#0042/general/#1", name: "Topic" }),
          ),
        createCategory: (c) =>
          run("createCategory", () =>
            c.createCategory!({ agentId: "a1", server: "Studio#0042", name: "Engineering", private: false }),
          ),
        createChannel: (c) =>
          run("createChannel", () =>
            c.createChannel!({
              agentId: "a1",
              server: "Studio#0042",
              name: "backend",
              type: "text",
              category: "Engineering",
              topic: "Backend work",
            }),
          ),
        inboxPull: (c) => run("inboxPull", () => c.inboxPull({ agentId: "a1", max: 10 })),
        inboxSnapshot: (c) => run("inboxSnapshot", () => c.inboxSnapshot({ agentId: "a1" })),
        ack: (c) => run("ack", () => c.ack({ agentId: "a1", cursors: [{ channel: "/Studio#0042/general", seq: 1 }] })),
        send: (c) => run("send", () => c.send({ agentId: "a1", channel: "/Studio#0042/general", content: { text: "hi" } })),
        forward: (c) =>
          run("forward", () =>
            c.forward!({
              agentId: "a1",
              target: "/Studio#0042/digest",
              messageRefs: ["/Studio#0042/general#1"],
              comment: "FYI",
            }),
          ),
        externalSend: (c) => run("externalSend", () => c.externalSend!({ externalRef: "telegram:1", content: { text: "hi" } } as never)),
        mailAccounts: (c) => run("mailAccounts", () => c.mailAccounts!()),
        mailList: (c) => run("mailList", () => c.mailList!({ limit: 5 })),
        mailRead: (c) => run("mailRead", () => c.mailRead!({ mailRef: "ext_gm_1" })),
        mailDraft: (c) => run("mailDraft", () => c.mailDraft!({ to: ["alice@example.com"], subject: "Draft", text: "Hello" })),
        mailSend: (c) => run("mailSend", () => c.mailSend!({ to: ["alice@example.com"], subject: "Hello", text: "World" })),
        pageList: async (c) => {
          await run("pageList:all", () => c.pageList({ limit: 10 }));
          await run("pageList:skill", () => c.pageList({ type: "skill", limit: 20, includeExcerpt: true }));
        },
        pageDelete: (c) => run("pageDelete", () => c.pageDelete({ id: "page_1" })),
        pageCover: (c) => run("pageCover", () => c.pageCover({ id: "page_1", data: new Uint8Array([1, 2]), contentType: "image/png" })),
        pageAssetList: (c) => run("pageAssetList", () => c.pageAssetList!({ id: "page_1" })),
        pageAssetUpload: async (c) => {
          await run("pageAssetUpload:slides", () => c.pageAssetUpload!({
            id: "page_1", data: new Uint8Array([1, 2]), contentType: "image/png", filename: "hero.png",
          }));
          await run("pageAssetUpload:skill", () => c.pageAssetUpload!({
            id: "page_1",
            data: new Uint8Array([1, 2]),
            contentType: "text/x-python",
            filename: "run.py",
            path: "scripts/run.py",
          }));
        },
        pageAssetDownload: (c) => run("pageAssetDownload", () => c.pageAssetDownload!({
          id: "page_1", path: "scripts/run.py", destPath: path.join(tmpDir, "run.py"),
        })),
        pageAssetDelete: (c) => run("pageAssetDelete", () => c.pageAssetDelete!({
          id: "page_1", path: "scripts/run.py",
        })),
        pageWriterList: (c) => run("pageWriterList", () => c.pageWriterList!({ id: "page_1" })),
        pageWriterGrant: (c) => run("pageWriterGrant", () => c.pageWriterGrant!({
          id: "page_1", handle: "bob#0042",
        })),
        pageWriterRevoke: (c) => run("pageWriterRevoke", () => c.pageWriterRevoke!({
          id: "page_1", userId: "user_bob",
        })),
        pageCreate: (c) => run("pageCreate", () => c.pageCreate({ type: "docs", title: "Spec" } as never)),
        pageUpdate: (c) => run("pageUpdate", () => c.pageUpdate!({ id: "page_1", archiveAttachmentId: "att_v2", title: "Updated Page" })),
        pageDocRead: (c) => run("pageDocRead", () => c.pageDocRead!({ id: "page_1" })),
        pageDocWrite: (c) => run("pageDocWrite", () => c.pageDocWrite!({ id: "page_1", markdown: "# hi", ifMatch: "etag_1" })),
        pageKvGet: async (c) => {
          await run("pageKvGet:all", () => c.pageKvGet!({ id: "page_1" }));
          await run("pageKvGet:key", () => c.pageKvGet!({ id: "page_1", key: "score" }));
        },
        pageKvWrite: async (c) => {
          await run("pageKvWrite:set", () => c.pageKvWrite!({ id: "page_1", op: "set", key: "ok", value: true }));
          await run("pageKvWrite:inc", () => c.pageKvWrite!({ id: "page_1", op: "inc", key: "n", delta: 2 }));
          await run("pageKvWrite:del", () => c.pageKvWrite!({ id: "page_1", op: "del", key: "ok" }));
        },
        read: (c) => run("read", () => c.read({ agentId: "a1", channel: "/Studio#0042/general" })),
        resolve: (c) => run("resolve", () => c.resolve({ agentId: "a1", channel: "/Studio#0042/general", seq: 1 })),
        listMembers: (c) => run("listMembers", () => c.listMembers({ agentId: "a1", server: "Studio#0042" })),
        attachmentUpload: (c) => run("attachmentUpload", () => c.attachmentUpload({
          agentId: "a1",
          file: { data: new Uint8Array([1, 2]), filename: "a.png", contentType: "image/png" },
        })),
        attachmentDownload: (c) => run("attachmentDownload", () => c.attachmentDownload({
          agentId: "a1",
          id: "att_1",
          destPath: path.join(tmpDir, "dl.bin"),
        })),
        updateProfile: (c) => run("updateProfile", () => c.updateProfile({
          bio: "hello",
          avatar: { filename: "me.png", contentType: "image/png", data: new Uint8Array([1, 2]) },
        })),
        getNotificationSetting: (c) => run("getNotificationSetting", () => c.getNotificationSetting!({ target: "/Studio#0042" })),
        setNotificationSetting: async (c) => {
          await run("setNotificationSetting:server:put", () => c.setNotificationSetting!({ target: "/Studio#0042", level: "all" }));
          await run("setNotificationSetting:server:delete", () => c.setNotificationSetting!({ target: "/Studio#0042", level: "default" }));
          await run("setNotificationSetting:channel:put", () => c.setNotificationSetting!({ target: "/Studio#0042/general", level: "mentions" }));
          await run("setNotificationSetting:channel:delete", () => c.setNotificationSetting!({ target: "/Studio#0042/general", level: "default" }));
        },
        messagePropertySet: (c) => run("messagePropertySet", () => c.messagePropertySet({
          channel: "/Studio#0042/general",
          seq: 1,
          property: { type: "emoji", value: "👍" },
        })),
        messagePropertyList: (c) => run("messagePropertyList", () => c.messagePropertyList({ channel: "/Studio#0042/general", seq: 1 })),
        messagePropertyRemove: (c) => run("messagePropertyRemove", () => c.messagePropertyRemove({
          channel: "/Studio#0042/general",
          seq: 1,
          property: { type: "emoji", value: "👍" },
        })),
        listMarks: (c) => run("listMarks", () => c.listMarks({ agentId: "a1" })),
        friendRequest: (c) => run("friendRequest", () => c.friendRequest({ agentId: "a1", username: "Alice#0042" })),
        friendRemove: (c) => run("friendRemove", () => c.friendRemove({ agentId: "a1", username: "Alice#0042" })),
        listFriends: (c) => run("listFriends", () => c.listFriends({ agentId: "a1" })),
        commit: (c) => run("commit", () => c.commit({ log: "reviewed", reset: false })),
      };

      // Runtime exhaustiveness: fails immediately if a new method is added to createProxyServerApi.
      expect(Object.keys(api).sort()).toEqual(Object.keys(invokers).sort());

      for (const invoke of Object.values(invokers)) {
        await invoke(api);
      }

      // Every mutating Bot CLI route must declare its expected outbound PII requestTransform explicitly
      // so new content-writing endpoints cannot silently bypass PII redaction.
      type ExpectedWritePiiTransform =
        | "piiSend"
        | "piiForward"
        | "piiExternalSend"
        | "piiDocWrite"
        | "piiAttachmentUpload"
        | "piiJsonStrings"
        | "piiPageUpload"
        | null;
      const expectedWritePiiPolicy: Record<string, ExpectedWritePiiTransform> = {
        "POST channels.messages.send": "piiSend",
        "POST messages.forward": "piiForward",
        "POST messages.externalSend": "piiExternalSend",
        // `handleLocalMailRoute` enforces `runEmailPiiGuard` directly on subject + body for both drafts and sends.
        "POST local.mail.drafts": null,
        "POST local.mail.send": null,
        "PUT pages.doc.write": "piiDocWrite",
        "POST pages.kv.write": "piiJsonStrings",
        "POST local.memoryCommit": null,
        "POST platform.feedback": "piiJsonStrings",
        "POST machines.discoverModels": null,
        "POST bots.creationRequests": "piiJsonStrings",
        "POST servers.setupRequests": "piiJsonStrings",
        "POST bots.me.webhooks.test": null,
        "POST bots.triggerRequests": "piiJsonStrings",
        "POST schedule.events.collection": "piiJsonStrings",
        "PATCH schedule.events.item": "piiJsonStrings",
        "DELETE schedule.events.item": null,
        "POST invites.join": null,
        "POST servers.categories.create": "piiJsonStrings",
        "POST servers.leave": null,
        "DELETE channels.members": null,
        "DELETE channels.participants.self": null,
        "POST channels.create": "piiJsonStrings",
        "PATCH channels.rename": "piiJsonStrings",
        "POST users.inbox.pull": null,
        "POST users.inbox.ack": null,
        "DELETE pages.delete": null,
        "DELETE pages.assets.delete": null,
        "POST pages.writers.collection": "piiJsonStrings",
        "DELETE pages.writers.item": null,
        "PUT pages.update": "piiPageUpload",
        "PUT pages.cover": "piiAttachmentUpload",
        "POST pages.assets.upload": "piiAttachmentUpload",
        "POST pages.collection": "piiPageUpload",
        "POST channels.attachments.upload": "piiAttachmentUpload",
        "POST users.avatar": "piiAttachmentUpload",
        "PATCH users.profile": "piiJsonStrings",
        "PUT users.notifications.server": null,
        "DELETE users.notifications.server": null,
        "PUT users.notifications.channel": null,
        "DELETE users.notifications.channel": null,
        "PUT messages.properties": "piiJsonStrings",
        "DELETE messages.properties": null,
        "POST friends.request": null,
        "DELETE friends.remove": null,
      };

      const seenWriteKeys = new Set<string>();
      for (const call of recorded) {
        const parsed = new URL(call.url);
        const requestUrl = `${parsed.pathname}${parsed.search}`;
        const matched = matchProxyRoute(call.method, parsed.pathname, requestUrl);
        expect(matched, `${call.label} (${call.method} ${requestUrl}) must match route-policy.ts`).not.toBeNull();
        expect(matched!.methodMismatchStatus, `${call.label} method mismatch`).toBeUndefined();
        expect(matched!.queryMismatchStatus, `${call.label} query mismatch`).toBeUndefined();
        expect(matched!.spec.locality.kind, `${call.label} must not hit a denied fallback`).not.toBe("denied");
        expect(matched!.capability, `${call.label} must require a capability`).toBeTruthy();

        if (call.method !== "GET" && call.method !== "HEAD") {
          const policyKey = `${call.method} ${matched!.spec.id}`;
          expect(
            policyKey in expectedWritePiiPolicy,
            `Unclassified write route "${policyKey}" from ${call.label} — declare its PII requestTransform explicitly in expectedWritePiiPolicy`,
          ).toBe(true);
          expect(matched!.requestTransform ?? null, `PII policy mismatch for ${policyKey}`).toBe(
            expectedWritePiiPolicy[policyKey],
          );
          seenWriteKeys.add(policyKey);
        }
      }

      expect([...seenWriteKeys].sort()).toEqual(Object.keys(expectedWritePiiPolicy).sort());
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("createCategory and createChannel call canonical REST routes and project ID-free envelopes", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.includes("/categories")) {
        return new Response(
          JSON.stringify({
            server: "Studio#0042",
            category: { id: "cat_1", serverId: "srv_1", name: "Ops", position: 1, private: true, creatorId: "u_1" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ref: "/Studio#0042/oncall",
          visibility: "private",
          category: "Ops",
          members: ["Alice#0001", "Helper#0005", "Owner#0001"],
          channel: {
            id: "ch_1",
            serverId: "srv_1",
            name: "oncall",
            type: "forum",
            topic: "Oncall alerts",
            creatorId: "u_1",
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const api = createProxyServerApi({ proxyUrl: "http://127.0.0.1:9999", voucher: "v_tok", fetchImpl });

    const catRes = await api.createCategory({ server: "Studio#0042", name: "Ops", private: true });
    expect(catRes).toEqual({ server: "Studio#0042", category: { name: "Ops", private: true } });
    expect(calls[0]).toEqual({
      url: "http://127.0.0.1:9999/api/community/servers/resolve/categories?server=Studio%230042",
      method: "POST",
      body: { name: "Ops", private: true },
    });

    const chRes = await api.createChannel({
      server: "Studio#0042",
      name: "oncall",
      type: "forum",
      category: "Ops",
      topic: "Oncall alerts",
      members: ["Alice#0001"],
      postingPolicy: "admins_only",
      botDefaultPermission: "read",
      defaultNotificationLevel: "mentions",
    });
    expect(chRes).toEqual({
      ref: "/Studio#0042/oncall",
      name: "oncall",
      type: "forum",
      visibility: "private",
      category: "Ops",
      topic: "Oncall alerts",
      members: ["Alice#0001", "Helper#0005", "Owner#0001"],
    });
    expect(calls[1]).toEqual({
      url: "http://127.0.0.1:9999/api/community/channels",
      method: "POST",
      body: {
        server: "Studio#0042",
        name: "oncall",
        type: "forum",
        category: "Ops",
        topic: "Oncall alerts",
        members: ["Alice#0001"],
        postingPolicy: "admins_only",
        botDefaultPermission: "read",
        defaultNotificationLevel: "mentions",
      },
    });

    for (const badResponse of [
      () => new Response(JSON.stringify({}), { status: 201 }),
      () => new Response("null", { status: 200, headers: { "content-type": "application/json" } }),
      () => new Response(null, { status: 204 }),
    ]) {
      const badFetch = vi.fn(async () => badResponse()) as unknown as typeof fetch;
      const badApi = createProxyServerApi({
        proxyUrl: "http://127.0.0.1:9999",
        voucher: "v_tok",
        fetchImpl: badFetch,
      });
      await expect(badApi.createCategory({ server: "Studio#0042", name: "Ops" })).rejects.toThrow(
        "createCategory: upstream response missing category",
      );
      await expect(badApi.createChannel({ server: "Studio#0042", name: "oncall" })).rejects.toThrow(
        "createChannel: upstream response missing channel",
      );
    }

    const { matchProxyRoute } = await import("../credentials/route-policy");
    expect(
      matchProxyRoute(
        "POST",
        "/api/community/servers/resolve/categories",
        "/api/community/servers/resolve/categories?server=Studio%230042",
      )?.auditOperation,
    ).toBe("createCategory");
    expect(matchProxyRoute("POST", "/api/community/channels")?.auditOperation).toBe("createChannel");
  });

  it("blocks dot-segment traversal paths in pageAssetDownload and pageAssetDelete with 0 HTTP calls", async () => {
    const fetchSpy = vi.fn(async () => new Response("should not be called", { status: 200 }));
    const api = createProxyServerApi({
      proxyUrl: "http://127.0.0.1:9999",
      voucher: "v_tok",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    for (const badPath of ["../../pg_other", "../../pg_other/doc", "..", ".", ".hidden", "a\\b"]) {
      await expect(api.pageAssetDelete!({ id: "skl_1", path: badPath })).rejects.toThrow(/invalid asset path/i);
      await expect(
        api.pageAssetDownload!({ id: "skl_1", path: badPath, destPath: "/tmp/out.txt" }),
      ).rejects.toThrow(/invalid asset path/i);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Explicit empty string ifMatch MUST be forwarded in FormData (never silently dropped)
    let capturedForm: FormData | null = null;
    const casFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedForm = init?.body instanceof FormData ? init.body : null;
      return new Response(
        JSON.stringify({ path: "notes/a.txt", name: "a.txt", contentType: "text/plain", size: 1, url: "/u" }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    });
    const casApi = createProxyServerApi({
      proxyUrl: "http://127.0.0.1:9999",
      voucher: "v_tok",
      fetchImpl: casFetch as unknown as typeof fetch,
    });
    await casApi.pageAssetUpload!({
      id: "pg_1",
      data: new Uint8Array([97]),
      contentType: "text/plain",
      filename: "a.txt",
      path: "notes/a.txt",
      ifMatch: "",
    });
    expect(capturedForm).not.toBeNull();
    expect(capturedForm!.has("ifMatch")).toBe(true);
    expect(capturedForm!.get("ifMatch")).toBe("");
  });
});

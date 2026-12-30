import { describe, expect, it, vi } from "vitest";
import {
  getRuntimeLatestVersions,
  RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS,
  RUNTIME_LATEST_VERSIONS_KV_KEY,
  type RuntimeVersionKvCache,
} from "./runtime-latest-versions";

function createMemoryKv(): {
  kv: RuntimeVersionKvCache;
  store: Map<string, string>;
  getSpy: ReturnType<typeof vi.fn>;
  putSpy: ReturnType<typeof vi.fn>;
} {
  const store = new Map<string, string>();
  const getSpy = vi.fn(async (key: string) => store.get(key) ?? null);
  const putSpy = vi.fn(async (key: string, value: string) => {
    store.set(key, value);
  });
  return {
    kv: { get: getSpy, put: putSpy },
    store,
    getSpy,
    putSpy,
  };
}

describe("getRuntimeLatestVersions", () => {
  it("fetches npm latest versions on cache miss, sets IDE/app-managed runtimes to null, and writes CACHE_KV", async () => {
    const { kv, putSpy } = createMemoryKv();
    const requestedUrls: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://registry.npmjs.org/@anthropic-ai/claude-code/latest") {
        return Response.json({ version: "2.1.40" });
      }
      if (url === "https://registry.npmjs.org/@openai/codex/latest") {
        return Response.json({ version: "0.99.1" });
      }
      if (url === "https://registry.npmjs.org/opencode-ai/latest") {
        return Response.json({ version: "2.0.30" });
      }
      if (url === "https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest") {
        return Response.json({ version: "0.91.0" });
      }
      if (url === "https://registry.npmjs.org/@xai-official/grok/latest") {
        return Response.json({ version: "0.4.2" });
      }
      if (url === "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json") {
        return Response.json({ version: "1.5.31", sha256: "abc" });
      }
      if (url === "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json") {
        return Response.json({
          agents: [
            { id: "other", version: "1.0.0" },
            { id: "cursor", version: "2026.12.10" },
            { id: "devin", version: "3000.17.27" },
          ],
        });
      }
      return Response.json({ version: "1.0.0" });
    }) as unknown as typeof fetch;

    const nowMs = Date.parse("2026-12-14T10:00:00.000Z");
    const result = await getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs });

    // Never percent-encode '@' or '/' in scoped npm package paths (registry.npmjs.org returns 405 on %2F/latest).
    expect(requestedUrls).toHaveLength(7);
    expect(requestedUrls).toContain("https://registry.npmjs.org/@anthropic-ai/claude-code/latest");
    expect(requestedUrls).toContain("https://registry.npmjs.org/@openai/codex/latest");
    expect(requestedUrls).toContain("https://registry.npmjs.org/opencode-ai/latest");
    expect(requestedUrls).toContain("https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest");
    expect(requestedUrls).toContain("https://registry.npmjs.org/@xai-official/grok/latest");
    expect(requestedUrls).toContain("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json");
    expect(requestedUrls).toContain("https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json");
    expect(requestedUrls.some((u) => u.includes("%2F") || u.includes("%40"))).toBe(false);

    expect(result.fetchedAt).toBe("2026-12-14T10:00:00.000Z");
    expect(result.versions.claude).toBe("2.1.40");
    expect(result.versions["codex-cli"]).toBe("0.99.1");
    expect(result.versions.opencode).toBe("2.0.30");
    expect(result.versions.pi).toBe("0.91.0");
    expect(result.versions.grok).toBe("0.4.2");
    expect(result.versions.agy).toBe("1.5.31");
    expect(result.versions.cursor).toBe("2026.12.10");
    expect(result.versions.devin).toBe("3000.17.27");
    expect(result.versions["codex-app"]).toBeNull();
    expect(result.versions["cursor-sdk"]).toBeNull();
    expect(result.versions.qoder).toBeNull();
    expect(result.versions.copilot).toBeNull();
    expect(result.versions["pi-durable"]).toBeNull();
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0]![0]).toBe(RUNTIME_LATEST_VERSIONS_KV_KEY);
    const stored = JSON.parse(putSpy.mock.calls[0]![1] as string) as { expiresAt: number };
    expect(stored.expiresAt - nowMs).toBe(RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS);
  });

  it("returns fresh CACHE_KV entry immediately without calling upstream", async () => {
    const { kv, store } = createMemoryKv();
    const nowMs = Date.parse("2026-12-14T10:05:00.000Z");
    store.set(
      RUNTIME_LATEST_VERSIONS_KV_KEY,
      JSON.stringify({
        versions: { claude: "2.1.40", "codex-cli": "0.99.1", agy: "1.5.31", cursor: "2026.12.10", devin: "3000.17.27", "codex-app": "spoofed-ignored" },
        fetchedAt: "2026-12-14T10:00:00.000Z",
        expiresAt: nowMs + 60_000,
      }),
    );
    const fetchFn = vi.fn() as unknown as typeof fetch;

    const result = await getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.fetchedAt).toBe("2026-12-14T10:00:00.000Z");
    expect(result.versions.claude).toBe("2.1.40");
    expect(result.versions.agy).toBe("1.5.31");
    expect(result.versions.cursor).toBe("2026.12.10");
    expect(result.versions.devin).toBe("3000.17.27");
    expect(result.versions["codex-app"]).toBeNull();
  });

  it("handles partial upstream failure via Promise.allSettled and merges stale fallback for failed runtimes", async () => {
    const { kv, store } = createMemoryKv();
    const nowMs = Date.parse("2026-12-14T11:00:00.000Z");
    store.set(
      RUNTIME_LATEST_VERSIONS_KV_KEY,
      JSON.stringify({
        versions: { claude: "2.1.39", "codex-cli": "0.98.0", opencode: "2.0.29", pi: "0.90.0" },
        fetchedAt: "2026-12-14T10:00:00.000Z",
        expiresAt: nowMs - 1_000, // expired
      }),
    );

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://registry.npmjs.org/@anthropic-ai/claude-code/latest") {
        return Response.json({ version: "2.1.40" });
      }
      if (url === "https://registry.npmjs.org/@openai/codex/latest") {
        return new Response("upstream error", { status: 503 });
      }
      throw new Error("network timeout");
    }) as unknown as typeof fetch;

    const result = await getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs });

    expect(result.fetchedAt).toBe("2026-12-14T11:00:00.000Z");
    expect(result.versions.claude).toBe("2.1.40");
    expect(result.versions["codex-cli"]).toBe("0.98.0");
    expect(result.versions.opencode).toBe("2.0.29");
    expect(result.versions.agy).toBeNull();
  });

  it("falls back to stale CACHE_KV when all upstream sources fail or time out", async () => {
    const { kv, store, putSpy } = createMemoryKv();
    const nowMs = Date.parse("2026-12-14T11:00:00.000Z");
    store.set(
      RUNTIME_LATEST_VERSIONS_KV_KEY,
      JSON.stringify({
        versions: { claude: "2.1.39", "codex-cli": "0.98.0" },
        fetchedAt: "2026-12-14T10:00:00.000Z",
        expiresAt: nowMs - 1_000,
      }),
    );

    const fetchFn = vi.fn(async () => {
      throw new Error("ETIMEDOUT");
    }) as unknown as typeof fetch;

    const result = await getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs });

    expect(result.fetchedAt).toBe("2026-12-14T10:00:00.000Z");
    expect(result.versions.claude).toBe("2.1.39");
    expect(result.versions["codex-cli"]).toBe("0.98.0");
    expect(putSpy).not.toHaveBeenCalled();
  });

  it("returns all-null gracefully (never throws) when KV is empty and every upstream fails", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const result = await getRuntimeLatestVersions({
      kv: {
        get: async () => { throw new Error("kv down"); },
        put: async () => { throw new Error("kv down"); },
      },
      fetchFn,
      now: () => Date.parse("2026-12-14T12:00:00.000Z"),
    });

    expect(result.fetchedAt).toBe("2026-12-14T12:00:00.000Z");
    expect(result.versions.claude).toBeNull();
    expect(result.versions.agy).toBeNull();
  });

  it("uses a short retry TTL on cold-cache partial failures instead of caching nulls for 20 minutes", async () => {
    const { kv, putSpy } = createMemoryKv();
    const nowMs = Date.parse("2026-12-14T13:00:00.000Z");
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "https://registry.npmjs.org/opencode-ai/latest") {
        return Response.json({ version: "2.0.30" });
      }
      return new Response("upstream error", { status: 503 });
    }) as unknown as typeof fetch;

    await getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs });
    expect(putSpy).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(putSpy.mock.calls[0]![1] as string) as { expiresAt: number };
    expect(stored.expiresAt - nowMs).toBeLessThanOrEqual(60_000);
  });

  function seedStaleKv(nowMs: number, versions: Record<string, string>) {
    const mem = createMemoryKv();
    const raw = JSON.stringify({
      versions,
      fetchedAt: new Date(nowMs - 3_600_000).toISOString(),
      expiresAt: nowMs - 1_000,
    });
    mem.store.set(RUNTIME_LATEST_VERSIONS_KV_KEY, raw);
    return { ...mem, raw };
  }

  function makeWaitUntil() {
    const scheduled: Promise<unknown>[] = [];
    const waitUntil = vi.fn((p: Promise<unknown>) => {
      scheduled.push(p);
    });
    return { scheduled, waitUntil };
  }

  function makeClaudeFetch(
    versions: { claude?: string; opencode?: string },
    gate?: Promise<void>,
  ) {
    return vi.fn(async (input: string | URL | Request) => {
      if (gate) await gate;
      if (versions.claude && String(input).includes("claude-code")) {
        return Response.json({ version: versions.claude });
      }
      if (versions.opencode && String(input).includes("opencode-ai")) {
        return Response.json({ version: versions.opencode });
      }
      return new Response("err", { status: 503 });
    }) as unknown as typeof fetch;
  }

  it("returns stale CACHE_KV immediately, schedules waitUntil only on initiating request, and refreshes KV", async () => {
    const nowMs = Date.parse("2026-12-26T10:00:00.000Z");
    const { kv, store, putSpy } = seedStaleKv(nowMs, { claude: "2.1.39", opencode: "2.0.29" });
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchFn = makeClaudeFetch({ claude: "2.1.45", opencode: "2.0.35" }, gate);
    const wu1 = makeWaitUntil();
    const wu2 = makeWaitUntil();

    const [r1, r2] = await Promise.all([
      getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs, waitUntil: wu1.waitUntil }),
      getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs, waitUntil: wu2.waitUntil }),
    ]);

    expect(r1.versions.claude).toBe("2.1.39");
    expect(r2.versions.claude).toBe("2.1.39");
    expect(wu1.waitUntil).toHaveBeenCalledTimes(1);
    expect(wu2.waitUntil).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(7);
    expect(putSpy).not.toHaveBeenCalled();

    releaseFetch();
    await Promise.all(wu1.scheduled);
    expect(putSpy).toHaveBeenCalledTimes(1);
    const refreshed = JSON.parse(store.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!) as {
      versions: Record<string, string | null>;
    };
    expect(refreshed.versions.claude).toBe("2.1.45");
    expect(refreshed.versions.opencode).toBe("2.0.35");
  });

  it("isolates in-flight SWR state per KV instance via WeakMap", async () => {
    const nowMs = Date.parse("2026-12-26T10:30:00.000Z");
    const kvA = seedStaleKv(nowMs, { claude: "2.1.39" });
    const kvB = seedStaleKv(nowMs, { claude: "2.1.39" });
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const wuA = makeWaitUntil();
    const wuB = makeWaitUntil();

    await getRuntimeLatestVersions({
      kv: kvA.kv,
      fetchFn: makeClaudeFetch({}, gateA),
      now: () => nowMs,
      waitUntil: wuA.waitUntil,
    });
    await getRuntimeLatestVersions({
      kv: kvB.kv,
      fetchFn: makeClaudeFetch({ claude: "2.1.60" }),
      now: () => nowMs,
      waitUntil: wuB.waitUntil,
    });

    expect(wuA.scheduled).toHaveLength(1);
    expect(wuB.scheduled).toHaveLength(1);
    await Promise.all(wuB.scheduled);
    expect(JSON.parse(kvB.store.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!).versions.claude).toBe("2.1.60");
    releaseA();
    await Promise.all(wuA.scheduled);
  });

  it("still blocks on cold empty KV even when waitUntil is provided", async () => {
    const { kv } = createMemoryKv();
    const nowMs = Date.parse("2026-12-26T11:00:00.000Z");
    const { waitUntil } = makeWaitUntil();
    const coldRes = await getRuntimeLatestVersions({
      kv,
      fetchFn: makeClaudeFetch({ claude: "2.1.50" }),
      now: () => nowMs,
      waitUntil,
    });
    expect(coldRes.versions.claude).toBe("2.1.50");
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("preserves stale KV on background failure and enforces 60s cooldown against outage storms", async () => {
    const nowMs = Date.parse("2026-12-26T11:30:00.000Z");
    const { kv, store, putSpy } = seedStaleKv(nowMs, { claude: "2.1.50" });
    const { scheduled, waitUntil } = makeWaitUntil();
    const failingFetch = vi.fn(async () => {
      throw new Error("upstream down");
    }) as unknown as typeof fetch;

    const first = await getRuntimeLatestVersions({ kv, fetchFn: failingFetch, now: () => nowMs, waitUntil });
    expect(first.versions.claude).toBe("2.1.50");
    await expect(Promise.all(scheduled)).resolves.toBeDefined();
    expect(putSpy).not.toHaveBeenCalled();
    expect(failingFetch).toHaveBeenCalledTimes(7);

    await getRuntimeLatestVersions({ kv, fetchFn: failingFetch, now: () => nowMs + 10_000, waitUntil });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(failingFetch).toHaveBeenCalledTimes(7);
    expect(JSON.parse(store.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!).versions.claude).toBe("2.1.50");
  });

  it("serves isolate-retained fresh entry when KV edge cache still returns stale value", async () => {
    const nowMs = Date.parse("2026-12-26T12:00:00.000Z");
    const { kv, raw, putSpy } = seedStaleKv(nowMs, { claude: "2.1.39" });
    const edgeStaleKv: RuntimeVersionKvCache = { get: vi.fn(async () => raw), put: kv.put };
    const fetchFn = makeClaudeFetch({ claude: "2.1.55" });
    const { scheduled, waitUntil } = makeWaitUntil();

    const first = await getRuntimeLatestVersions({ kv: edgeStaleKv, fetchFn, now: () => nowMs, waitUntil });
    expect(first.versions.claude).toBe("2.1.39");
    await Promise.all(scheduled);
    expect(putSpy).toHaveBeenCalledTimes(1);

    const second = await getRuntimeLatestVersions({
      kv: edgeStaleKv,
      fetchFn,
      now: () => nowMs + 10_000,
      waitUntil,
    });
    expect(second.versions.claude).toBe("2.1.55");
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(7);
  });

  it("sends explicit User-Agent and Accept headers and parses N-1 KV entries without npmBackoffUntil", async () => {
    const nowMs = Date.parse("2026-12-30T09:00:00.000Z");
    const { kv, store } = createMemoryKv();
    store.set(
      RUNTIME_LATEST_VERSIONS_KV_KEY,
      JSON.stringify({
        versions: { claude: "2.1.40" },
        fetchedAt: "2026-12-30T08:55:00.000Z",
        expiresAt: nowMs + 60_000,
      }),
    );
    const cached = await getRuntimeLatestVersions({ kv, now: () => nowMs });
    expect(cached.versions.claude).toBe("2.1.40");

    const seenHeaders: Array<{ accept: string | null; ua: string | null }> = [];
    const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        accept: headers.get("accept"),
        ua: headers.get("user-agent"),
      });
      return Response.json({ version: "2.1.60" });
    }) as unknown as typeof fetch;

    const { kv: coldKv } = createMemoryKv();
    await getRuntimeLatestVersions({ kv: coldKv, fetchFn, now: () => nowMs });
    expect(seenHeaders.length).toBeGreaterThan(0);
    for (const h of seenHeaders) {
      expect(h.accept).toBe("application/json");
      expect(h.ua).toBe("Alook-API/1.0 (+https://alook.ai)");
    }
  });

  it("backs off npm on 429 (default 300s / Retry-After), skips 60s retry storms, and keeps non-npm live", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
      const { kv, store } = createMemoryKv();
      const cancelSpy = vi.fn(async () => undefined);
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith("https://registry.npmjs.org/")) {
          return {
            ok: false,
            status: 429,
            headers: new Headers(),
            body: { cancel: cancelSpy },
          } as unknown as Response;
        }
        if (url.includes("antigravity-cli-auto-updater")) {
          return Response.json({ version: "1.9.0" });
        }
        return Response.json({
          agents: [
            { id: "cursor", version: "2.0.1" },
            { id: "devin", version: "3.0.1" },
          ],
        });
      });
      const fetchFn = fetchMock as unknown as typeof fetch;

      const cold = await getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs });
      expect(cold.versions.agy).toBe("1.9.0");
      expect(cold.versions.cursor).toBe("2.0.1");
      expect(cold.versions.claude).toBeNull();
      expect(cancelSpy).toHaveBeenCalledTimes(5);

      const stored = JSON.parse(store.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!) as {
        expiresAt: number;
        npmBackoffUntil?: number;
      };
      expect(stored.npmBackoffUntil).toBe(nowMs + 300_000);
      expect(stored.expiresAt).toBe(nowMs + 300_000);

      // 0-PII summary warn: zero URLs or headers leaked.
      expect(warnSpy).toHaveBeenCalledWith(
        "runtime_latest_versions_upstream_failed",
        expect.objectContaining({
          failedCount: 5,
          rateLimitedCount: 5,
          maxRetryAfterSec: 300,
        }),
      );
      const serializedWarn = JSON.stringify(warnSpy.mock.calls[0]?.[1]);
      expect(serializedWarn).not.toContain("registry.npmjs.org");
      expect(serializedWarn).not.toContain("Alook-API");

      // Sibling isolate sharing the same KV honors persisted backoff even if expiresAt is forced stale.
      const siblingKv: RuntimeVersionKvCache = {
        get: vi.fn(async (key: string) => {
          const raw = store.get(key);
          if (!raw) return null;
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          return JSON.stringify({ ...parsed, expiresAt: nowMs + 60_000 });
        }),
        put: kv.put,
      };
      fetchMock.mockClear();
      const refreshed = await getRuntimeLatestVersions({
        kv: siblingKv,
        fetchFn,
        now: () => nowMs + 120_000,
      });
      expect(refreshed.versions.agy).toBe("1.9.0");
      // Only non-npm sources (agy + acp-registry) were fetched; all 5 npm sources skipped.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [url] of fetchMock.mock.calls) {
        expect(String(url)).not.toContain("registry.npmjs.org");
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("persists clamped Retry-After backoff on stale and cold all-429 failures without hammering npm", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const nowMs = Date.parse("2026-12-30T11:00:00.000Z");
      const { kv, store, putSpy } = seedStaleKv(nowMs, { claude: "2.1.50" });
      const { scheduled, waitUntil } = makeWaitUntil();
      const httpDate = new Date(nowMs + 480_000).toUTCString();
      const rateLimitedFetch = vi.fn(async (input: string | URL | Request) => {
        if (String(input).startsWith("https://registry.npmjs.org/")) {
          return new Response("too many", {
            status: 429,
            headers: { "Retry-After": httpDate },
          });
        }
        return new Response("busy", { status: 503, headers: { "Retry-After": "999999" } });
      }) as unknown as typeof fetch;

      const staleRes = await getRuntimeLatestVersions({
        kv,
        fetchFn: rateLimitedFetch,
        now: () => nowMs,
        waitUntil,
      });
      expect(staleRes.versions.claude).toBe("2.1.50");
      await Promise.all(scheduled);
      expect(putSpy).toHaveBeenCalledTimes(1);
      const persisted = JSON.parse(store.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!) as {
        expiresAt: number;
        npmBackoffUntil?: number;
      };
      expect(persisted.npmBackoffUntil).toBe(nowMs + 480_000);
      expect(persisted.expiresAt).toBe(nowMs + 480_000);

      // Cold all-429 with low Retry-After clamps to 60s and persists backoff in KV.
      const { kv: coldKv, store: coldStore } = createMemoryKv();
      const coldFetch = vi.fn(async () => (
        new Response("too many", { status: 429, headers: { "Retry-After": "5" } })
      )) as unknown as typeof fetch;
      const coldRes = await getRuntimeLatestVersions({
        kv: coldKv,
        fetchFn: coldFetch,
        now: () => nowMs,
      });
      expect(coldRes.versions.claude).toBeNull();
      const coldPersisted = JSON.parse(coldStore.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!) as {
        expiresAt: number;
        npmBackoffUntil?: number;
      };
      expect(coldPersisted.npmBackoffUntil).toBe(nowMs + 60_000);
      expect(coldPersisted.expiresAt).toBe(nowMs + 60_000);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

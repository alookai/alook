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

  it("returns stale CACHE_KV immediately, schedules waitUntil only on initiating request, and refreshes KV", async () => {
    const { kv, store, putSpy } = createMemoryKv();
    const nowMs = Date.parse("2026-12-26T10:00:00.000Z");
    store.set(
      RUNTIME_LATEST_VERSIONS_KV_KEY,
      JSON.stringify({
        versions: { claude: "2.1.39", opencode: "2.0.29" },
        fetchedAt: "2026-12-26T09:00:00.000Z",
        expiresAt: nowMs - 60_000,
      }),
    );
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      await gate;
      if (String(input).includes("claude-code")) return Response.json({ version: "2.1.45" });
      if (String(input).includes("opencode-ai")) return Response.json({ version: "2.0.35" });
      return new Response("err", { status: 503 });
    }) as unknown as typeof fetch;

    const scheduled1: Promise<unknown>[] = [];
    const waitUntil1 = vi.fn((p: Promise<unknown>) => {
      scheduled1.push(p);
    });
    const waitUntil2 = vi.fn();

    const p1 = getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs, waitUntil: waitUntil1 });
    const p2 = getRuntimeLatestVersions({ kv, fetchFn, now: () => nowMs, waitUntil: waitUntil2 });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.versions.claude).toBe("2.1.39");
    expect(r2.versions.claude).toBe("2.1.39");
    expect(waitUntil1).toHaveBeenCalledTimes(1);
    expect(waitUntil2).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(7);
    expect(putSpy).not.toHaveBeenCalled();

    releaseFetch();
    await Promise.all(scheduled1);
    expect(putSpy).toHaveBeenCalledTimes(1);
    const refreshed = JSON.parse(store.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!) as {
      versions: Record<string, string | null>;
    };
    expect(refreshed.versions.claude).toBe("2.1.45");
    expect(refreshed.versions.opencode).toBe("2.0.35");
  });

  it("isolates in-flight SWR state per KV instance via WeakMap", async () => {
    const kvA = createMemoryKv();
    const kvB = createMemoryKv();
    const nowMs = Date.parse("2026-12-26T10:30:00.000Z");
    const stalePayload = JSON.stringify({
      versions: { claude: "2.1.39" },
      fetchedAt: "2026-12-26T09:30:00.000Z",
      expiresAt: nowMs - 1_000,
    });
    kvA.store.set(RUNTIME_LATEST_VERSIONS_KV_KEY, stalePayload);
    kvB.store.set(RUNTIME_LATEST_VERSIONS_KV_KEY, stalePayload);

    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const fetchA = vi.fn(async () => {
      await gateA;
      return new Response("err", { status: 503 });
    }) as unknown as typeof fetch;
    const fetchB = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("claude-code")
        ? Response.json({ version: "2.1.60" })
        : new Response("err", { status: 503 }),
    ) as unknown as typeof fetch;

    const scheduledA: Promise<unknown>[] = [];
    const scheduledB: Promise<unknown>[] = [];
    await getRuntimeLatestVersions({
      kv: kvA.kv,
      fetchFn: fetchA,
      now: () => nowMs,
      waitUntil: (p) => scheduledA.push(p),
    });
    await getRuntimeLatestVersions({
      kv: kvB.kv,
      fetchFn: fetchB,
      now: () => nowMs,
      waitUntil: (p) => scheduledB.push(p),
    });

    expect(scheduledA).toHaveLength(1);
    expect(scheduledB).toHaveLength(1);
    await Promise.all(scheduledB);
    expect(JSON.parse(kvB.store.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!).versions.claude).toBe("2.1.60");
    releaseA();
    await Promise.all(scheduledA);
  });

  it("still blocks on cold empty KV even when waitUntil is provided", async () => {
    const { kv } = createMemoryKv();
    const nowMs = Date.parse("2026-12-26T11:00:00.000Z");
    const waitUntil = vi.fn();
    const coldFetch = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("claude-code")
        ? Response.json({ version: "2.1.50" })
        : new Response("err", { status: 503 }),
    ) as unknown as typeof fetch;

    const coldRes = await getRuntimeLatestVersions({
      kv,
      fetchFn: coldFetch,
      now: () => nowMs,
      waitUntil,
    });
    expect(coldRes.versions.claude).toBe("2.1.50");
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("preserves stale KV on background failure and enforces 60s cooldown against outage storms", async () => {
    const { kv, store, putSpy } = createMemoryKv();
    const nowMs = Date.parse("2026-12-26T11:30:00.000Z");
    store.set(
      RUNTIME_LATEST_VERSIONS_KV_KEY,
      JSON.stringify({
        versions: { claude: "2.1.50" },
        fetchedAt: "2026-12-26T10:30:00.000Z",
        expiresAt: nowMs - 1_000,
      }),
    );
    const scheduled: Promise<unknown>[] = [];
    const waitUntil = vi.fn((p: Promise<unknown>) => {
      scheduled.push(p);
    });
    const failingFetch = vi.fn(async () => {
      throw new Error("upstream down");
    }) as unknown as typeof fetch;

    const first = await getRuntimeLatestVersions({
      kv,
      fetchFn: failingFetch,
      now: () => nowMs,
      waitUntil,
    });
    expect(first.versions.claude).toBe("2.1.50");
    await expect(Promise.all(scheduled)).resolves.toBeDefined();
    expect(putSpy).not.toHaveBeenCalled();
    expect(failingFetch).toHaveBeenCalledTimes(7);

    // Within 60s cooldown, subsequent stale hits must not re-fire another 7-fetch storm
    await getRuntimeLatestVersions({
      kv,
      fetchFn: failingFetch,
      now: () => nowMs + 10_000,
      waitUntil,
    });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(failingFetch).toHaveBeenCalledTimes(7);
    expect(JSON.parse(store.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!).versions.claude).toBe("2.1.50");
  });

  it("serves isolate-retained fresh entry when KV edge cache still returns stale value", async () => {
    const nowMs = Date.parse("2026-12-26T12:00:00.000Z");
    const staleRaw = JSON.stringify({
      versions: { claude: "2.1.39" },
      fetchedAt: "2026-12-26T11:00:00.000Z",
      expiresAt: nowMs - 1_000,
    });
    const putSpy = vi.fn(async () => undefined);
    const edgeStaleKv: RuntimeVersionKvCache = {
      get: vi.fn(async () => staleRaw),
      put: putSpy,
    };
    const fetchFn = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("claude-code")
        ? Response.json({ version: "2.1.55" })
        : new Response("err", { status: 503 }),
    ) as unknown as typeof fetch;
    const scheduled: Promise<unknown>[] = [];
    const waitUntil = vi.fn((p: Promise<unknown>) => {
      scheduled.push(p);
    });

    const first = await getRuntimeLatestVersions({
      kv: edgeStaleKv,
      fetchFn,
      now: () => nowMs,
      waitUntil,
    });
    expect(first.versions.claude).toBe("2.1.39");
    await Promise.all(scheduled);
    expect(putSpy).toHaveBeenCalledTimes(1);

    // 10s later, KV edge still serves staleRaw, but isolate retains the fresh entry without re-fetching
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
});

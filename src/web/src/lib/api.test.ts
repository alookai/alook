import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared";
import { protectCommunityJsonResponse } from "@/test/community-contract-response";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ApiError } from "./errors";
import {
  beginAccountDeletionAuthTransition,
  cancelAccountDeletionAuthTransition,
} from "./api/client";

async function currentReply(status: number, body: unknown): Promise<Response> {
  const request = new Request("https://alook.test/api/community/bots", { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } });
  return protectCommunityJsonResponse(request, Response.json(body, { status }));
}

// Mock window globals needed by apiFetch
vi.stubGlobal("document", { cookie: "" });

// We need to mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);
const locationAssignMock = vi.fn();

// Prevent 401 redirect from blowing up
vi.stubGlobal("window", {
  ...(globalThis.window || {}),
  location: {
    origin: "https://alook.test",
    assign: locationAssignMock,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ApiError class", () => {
  it("constructs with message, status, and details", () => {
    const err = new ApiError("bad request", 400, ["field: required"]);
    expect(err.message).toBe("bad request");
    expect(err.status).toBe(400);
    expect(err.details).toEqual(["field: required"]);
    expect(err.name).toBe("ApiError");
    expect(err).toBeInstanceOf(Error);
  });

  it("isNetworkError returns true for status 0", () => {
    expect(new ApiError("offline", 0).isNetworkError).toBe(true);
    expect(new ApiError("not found", 404).isNetworkError).toBe(false);
  });

  it("isRateLimit returns true for status 429", () => {
    expect(new ApiError("rate limit", 429).isRateLimit).toBe(true);
    expect(new ApiError("bad", 400).isRateLimit).toBe(false);
  });

  it("isUnauthorized returns true for status 401", () => {
    expect(new ApiError("unauth", 401).isUnauthorized).toBe(true);
    expect(new ApiError("ok", 200).isUnauthorized).toBe(false);
  });
});

// We dynamically import to get the patched fetch
async function getApiFetch() {
  // Re-import to pick up mocked fetch
  const mod = await import("./api/client");
  return mod;
}

describe("apiFetch", () => {
  it("returns ApiError on 400 with { error } JSON body", async () => {
    mockFetch.mockResolvedValueOnce(await currentReply(400, { error: "name is required" }));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).message).toBe("name is required");
      expect((e as ApiError).status).toBe(400);
    }
  });

  it("propagates details on 400 with details array", async () => {
    mockFetch.mockResolvedValueOnce(await currentReply(400, {
        error: "validation error",
        details: ["name: required", "email: invalid"],
      }));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).message).toBe("Name is required");
      expect((e as ApiError).details).toEqual(["name: required", "email: invalid"]);
    }
  });

  it("turns validation details into a readable error message", async () => {
    mockFetch.mockResolvedValueOnce(await currentReply(400, {
        error: "validation error",
        details: ["runtime_id: runtime_id is required"],
      }));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).message).toBe("Runtime Id is required");
      expect((e as ApiError).details).toEqual(["runtime_id: runtime_id is required"]);
    }
  });

  it("returns ApiError with status 0 on network TypeError", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(0);
      expect((e as ApiError).message).toBe("Unable to connect — check your network");
      expect((e as ApiError).isNetworkError).toBe(true);
    }
  });

  it("returns ApiError with 'Please wait' on 429", async () => {
    mockFetch.mockResolvedValueOnce(await currentReply(429, { error: "rate limited" }));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(429);
      expect((e as ApiError).message).toBe("Please wait a moment before trying again");
      expect((e as ApiError).isRateLimit).toBe(true);
    }
  });

  it("returns generic message on 500 with non-JSON body", async () => {
    mockFetch.mockResolvedValueOnce(new Response("gateway failure", { status: 500, headers: { "Content-Type": "text/plain" } }));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(500);
      expect((e as ApiError).message).toBe("Something went wrong — please try again");
    }
  });

  it("returns safe server copy on 500 with JSON body instead of leaking internal error text", async () => {
    mockFetch.mockResolvedValueOnce(await currentReply(500, { error: "database connection failed" }));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).kind).toBe("server");
      expect((e as ApiError).retryable).toBe(true);
      expect((e as ApiError).message).toBe("Something went wrong — please try again");
    }
  });

  it("returns generic message on 502 with empty body", async () => {
    mockFetch.mockResolvedValueOnce(new Response("gateway failure", { status: 502, headers: { "Content-Type": "text/plain" } }));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(502);
      expect((e as ApiError).message).toBe("Something went wrong — please try again");
    }
  });

  it("redirects on 401 and throws ApiError", async () => {
    mockFetch.mockResolvedValueOnce(await currentReply(401, { error: "unauthorized" }));

    const { apiFetch } = await getApiFetch();
    try {
      await apiFetch("/api/community/bots");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(401);
      expect((e as ApiError).kind).toBe("unauthorized");
      expect((e as ApiError).code).toBe("unauthenticated");
      expect((e as ApiError).message).toBe("Sign in again to continue.");
      expect((e as ApiError).isUnauthorized).toBe(true);
      expect(locationAssignMock).toHaveBeenCalledWith(new URL("/sign-in", "https://alook.test"));
    }
  });

  it("does not let an in-flight 401 replace the account-deletion navigation", async () => {
    mockFetch.mockResolvedValue(await currentReply(401, { error: "unauthorized" }));

    const { apiFetch } = await getApiFetch();
    const lease = beginAccountDeletionAuthTransition("viewer");

    await expect(apiFetch("/api/community/bots", { authenticationAccount: "viewer" })).rejects.toMatchObject({ status: 401 });
    expect(locationAssignMock).not.toHaveBeenCalled();

    cancelAccountDeletionAuthTransition(lease);
    await expect(apiFetch("/api/community/bots", { authenticationAccount: "viewer" })).rejects.toMatchObject({ status: 401 });
    expect(locationAssignMock).toHaveBeenCalledWith(new URL("/sign-in", "https://alook.test"));
  });
});

describe("apiFetch — mock network delay", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.NEXT_PUBLIC_MOCK_NETWORK;
    delete process.env.NEXT_PUBLIC_MOCK_NETWORK_DELAY_MS;
    vi.useRealTimers();
    vi.stubGlobal("fetch", mockFetch);
  });

  it("delays fetch by default 300ms when NEXT_PUBLIC_MOCK_NETWORK is true", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NODE_ENV", "development");
    process.env.NEXT_PUBLIC_MOCK_NETWORK = "true";
    vi.resetModules();

    const localMockFetch = vi.fn().mockResolvedValue(await currentReply(200, [{ id: "a1" }]));
    vi.stubGlobal("fetch", localMockFetch);

    const { apiFetch } = await import("./api/client");
    const promise = apiFetch("/api/community/bots");

    expect(localMockFetch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);

    const result = await promise;
    expect(localMockFetch).toHaveBeenCalledTimes(1);
    expect(result).toEqual([{ id: "a1" }]);
  });

  it("calls fetch immediately when mock network is disabled", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const localMockFetch = vi.fn().mockResolvedValue(await currentReply(200, [{ id: "a1" }]));
    vi.stubGlobal("fetch", localMockFetch);

    const { apiFetch } = await import("./api/client");
    const promise = apiFetch("/api/community/bots");

    await vi.advanceTimersByTimeAsync(0);

    const result = await promise;
    expect(localMockFetch).toHaveBeenCalledTimes(1);
    expect(result).toEqual([{ id: "a1" }]);
  });

  it("uses custom delay from NEXT_PUBLIC_MOCK_NETWORK_DELAY_MS", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NODE_ENV", "development");
    process.env.NEXT_PUBLIC_MOCK_NETWORK = "true";
    process.env.NEXT_PUBLIC_MOCK_NETWORK_DELAY_MS = "500";
    vi.resetModules();

    const localMockFetch = vi.fn().mockResolvedValue(await currentReply(200, [{ id: "a1" }]));
    vi.stubGlobal("fetch", localMockFetch);

    const { apiFetch } = await import("./api/client");
    const promise = apiFetch("/api/community/bots");

    expect(localMockFetch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(499);
    expect(localMockFetch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    const result = await promise;
    expect(localMockFetch).toHaveBeenCalledTimes(1);
    expect(result).toEqual([{ id: "a1" }]);
  });
});

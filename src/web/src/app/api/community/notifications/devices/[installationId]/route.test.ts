import { NextRequest } from "next/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: { kind: "human", userId: "session-user" } as
    | { kind: "human"; userId: string }
    | { kind: "bot"; userId: string },
  db: { primary: true },
  disablePushDevice: vi.fn(),
  params: { installationId: "installation-123" } as Record<string, string>,
  communityActorPolicy: () => ({ resolve: async (req: NextRequest) => ({ context: { env: { DB: {} }, actor: mocks.actor } }) }),
}));

vi.mock("@/lib/db", () => ({
  getPrimaryDb: vi.fn(() => mocks.db),
}));

vi.mock("@alook/shared/db", () => ({
  queries: {
    communityPushDevice: {
      disablePushDevice: (...args: unknown[]) =>
        mocks.disablePushDevice(...args),
    },
  },
}));

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: mocks.communityActorPolicy,
}));

import { DELETE } from "./route";

function request(headers: Record<string, string> = {}, body?: string) {
  return new NextRequest(
    "https://alook.ai/api/community/notifications/devices/installation-123",
    {
      method: "DELETE",
      headers: {
        Origin: "https://alook.ai",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body } : {}),
    },
  );
}

describe("DELETE /api/community/notifications/devices/:installationId", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"));
    mocks.actor = { kind: "human", userId: "session-user" };
    mocks.params = { installationId: "installation-123" };
    mocks.disablePushDevice.mockResolvedValue(true);
  });

  it("scopes a decoded installation id to the current session user", async () => {
    mocks.params = { installationId: "safe%3Ainstallation_123" };

    const response = await DELETE(request(), { params: mocks.params });

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(mocks.disablePushDevice).toHaveBeenCalledWith(mocks.db, {
      userId: "session-user",
      installationId: "safe:installation_123",
      now: "2026-09-12T00:00:00.000Z",
    });
  });

  it.each([
    ["authorization header", { Authorization: "Bearer al_fake" }, "human"],
    ["bot actor", {}, "bot"],
    ["cross origin", { Origin: "https://evil.example" }, "human"],
  ] as const)("rejects %s before persistence", async (_name, headers, actorKind) => {
    mocks.actor = actorKind === "bot"
      ? { kind: "bot", userId: "bot-user" }
      : { kind: "human", userId: "session-user" };

    const response = await DELETE(request(headers));

    expect(response.status).toBe(
      _name === "authorization header" ? 401 : 403,
    );
    expect(mocks.disablePushDevice).not.toHaveBeenCalled();
  });

  it.each([undefined, "bad id", "%E0%A4%A"])(
    "rejects an invalid path id %s",
    async (installationId) => {
      mocks.params = installationId === undefined ? {} : { installationId };

      const response = await DELETE(request(), { params: mocks.params });

      expect(response.status).toBe(400);
      expect(mocks.disablePushDevice).not.toHaveBeenCalled();
    },
  );

  it("returns the same empty 204 for disabled, missing, or foreign rows", async () => {
    mocks.disablePushDevice.mockResolvedValue(false);

    const response = await DELETE(request(), { params: mocks.params });

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("hashes optional provider token proof server-side and forwards it to disablePushDevice", async () => {
    const response = await DELETE(
      request(
        {},
        JSON.stringify({
          providerToken: "fake-provider-token-123",
          previousProviderToken: "fake-previous-token-123",
        }),
      ),
      { params: mocks.params },
    );

    expect(response.status).toBe(204);
    expect(mocks.disablePushDevice).toHaveBeenCalledWith(mocks.db, {
      userId: "session-user",
      installationId: "installation-123",
      providerTokenHash:
        "04e7ad517a6cc23fa2c94e37eee8c98fefb772de5d84f73b180c0d344d7c59ac",
      previousProviderTokenHash:
        "6441899ba9e50e8a754691bcd032064634566723d6dcbb5c834fbcfabc4be0dd",
      now: "2026-09-12T00:00:00.000Z",
    });
  });

  it.each([
    ["malformed JSON", "{"],
    ["client-supplied hash", JSON.stringify({ providerTokenHash: "a".repeat(64) })],
    ["short token", JSON.stringify({ providerToken: "short" })],
  ])("rejects invalid unregistration body (%s) before persistence", async (_name, body) => {
    const response = await DELETE(request({}, body), { params: mocks.params });

    expect(response.status).toBe(400);
    expect(mocks.disablePushDevice).not.toHaveBeenCalled();
  });
});

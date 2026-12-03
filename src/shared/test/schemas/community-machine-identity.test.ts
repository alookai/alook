import { describe, it, expect } from "vitest";
import {
  CommunityDaemonActivateRequestSchema,
  CommunityMachineIdentityPatchSchema,
  CommunityMachineSummarySchema,
} from "../../src/schemas";

describe("CommunityDaemonActivateRequestSchema identity fields", () => {
  const base = { hostname: "MOHANKUMAR", platform: "linux", arch: "x64" };

  it("accepts the pairing folder and nickname suggestion", () => {
    expect(CommunityDaemonActivateRequestSchema.parse({ ...base, workingDirectory: " /home/me/api ", nickname: "api" }))
      .toMatchObject({ workingDirectory: "/home/me/api", nickname: "api" });
  });

  it("drops oversize or empty identity values instead of rejecting the pairing", () => {
    const parsed = CommunityDaemonActivateRequestSchema.parse({ ...base, workingDirectory: "/" + "x".repeat(600), nickname: "" });
    expect(parsed.workingDirectory).toBeUndefined();
    expect(parsed.nickname).toBeUndefined();
    expect(parsed.hostname).toBe("MOHANKUMAR");
  });
});

describe("CommunityMachineIdentityPatchSchema", () => {
  it("trims values and treats an empty description as cleared", () => {
    expect(CommunityMachineIdentityPatchSchema.parse({ nickname: "  Billing box ", description: "   " }))
      .toEqual({ nickname: "Billing box", description: null });
  });

  it("allows clearing the nickname with null", () => {
    expect(CommunityMachineIdentityPatchSchema.parse({ nickname: null })).toEqual({ nickname: null });
  });

  it("rejects values over the limits, blank nicknames, unknown keys and empty bodies", () => {
    for (const body of [
      { nickname: "n".repeat(41) },
      { description: "d".repeat(201) },
      { nickname: "   " },
      { nickname: "ok", hostname: "spoofed" },
      {},
    ]) {
      expect(CommunityMachineIdentityPatchSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe("CommunityMachineSummarySchema identity fields", () => {
  const summary = { id: "machine", hostname: "host", displayName: "Host", platform: "darwin", arch: "arm64", osRelease: "26", daemonVersion: "0.1.78", lastSeenAt: null, status: "offline" as const, availableRuntimes: [], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };

  it("parses summaries with and without identity fields", () => {
    expect(CommunityMachineSummarySchema.parse(summary)).toEqual(summary);
    const withIdentity = { ...summary, nickname: "api", description: null, workingDirectory: "/home/me/api" };
    expect(CommunityMachineSummarySchema.parse(withIdentity)).toEqual(withIdentity);
  });
});

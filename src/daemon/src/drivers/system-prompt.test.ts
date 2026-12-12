import { describe, it, expect } from "vitest";
import { buildCliSystemPrompt } from "./system-prompt";
import type { HostLaunchConfig as LaunchConfig } from "../manager/host-context.js";

const baseConfig: LaunchConfig = {
  runtimeContext: {
    agentId: "agent_7",
    serverId: "srv_3",
    computerId: "comp_1",
    computerName: "Box",
    hostname: "box.local",
    os: "darwin",
    daemonVersion: "0.61.1",
    workspacePath: "/ws",
  },
};

/**
 * Rules for this file:
 * - The system prompt's prose (headings, section titles, feature keywords,
 *   phrasing) changes constantly. Asserting on that content is worthless
 *   regression protection and turns every copy edit into a test-fixing chore.
 * - Only test the INPUT → OUTPUT contract: values that come in via
 *   `LaunchConfig` must round-trip verbatim into the output, and their
 *   absence must NOT leak into the output.
 * - DO NOT ADD tests that assert on specific prompt content (section headings,
 *   command names, flags, feature strings, tone words). Do not scan or slice
 *   the generated prompt to enforce its prose or command examples. If you find
 *   yourself writing
 *   `expect(prompt).toContain("some english phrase")` for a phrase that isn't
 *   a value the caller passed in, stop — that test does not belong here.
 */
describe("buildCliSystemPrompt", () => {
  it("returns non-empty content", () => {
    expect(buildCliSystemPrompt(baseConfig).length).toBeGreaterThan(0);
  });

  it("round-trips agentName and agentHandle verbatim, and omits them when absent", () => {
    const withIdentity = buildCliSystemPrompt({ ...baseConfig, agentName: "Nova", agentHandle: "@nova#7392" });
    expect(withIdentity).toContain("Nova");
    expect(withIdentity).toContain("@nova#7392");

    const without = buildCliSystemPrompt(baseConfig);
    expect(without).not.toContain("Nova");
    expect(without).not.toContain("#7392");
  });

  it("round-trips ownerHandle verbatim, and omits it when absent", () => {
    const withOwner = buildCliSystemPrompt({ ...baseConfig, ownerHandle: "@gustavo#5150" });
    expect(withOwner).toContain("@gustavo#5150");

    const without = buildCliSystemPrompt(baseConfig);
    expect(without).not.toContain("#5150");
  });

  it("round-trips config.description verbatim, and omits it when absent", () => {
    const withRole = buildCliSystemPrompt({ ...baseConfig, description: "You are the onboarding assistant." });
    expect(withRole).toContain("You are the onboarding assistant.");

    const withoutRole = buildCliSystemPrompt(baseConfig);
    expect(withoutRole).not.toContain("You are the onboarding assistant.");
  });

  it("round-trips clone mode inputs verbatim and omits absent optional fields", () => {
    const withAll = buildCliSystemPrompt(
      { ...baseConfig, agentName: "Nova", ownerHandle: "@alice#0001", description: "Build helper." },
      { clone: { cloneHandle: "Nova#7392#4829", parentHandle: "Nova#7392", purpose: "Preview demo page" } },
    );
    expect(withAll).toContain("Nova");
    expect(withAll).toContain("@Nova#7392#4829");
    expect(withAll).toContain("@Nova#7392");
    expect(withAll).toContain("Preview demo page");
    expect(withAll).toContain("@alice#0001");
    expect(withAll).toContain("Build helper.");

    const minimal = buildCliSystemPrompt(baseConfig, {
      clone: { cloneHandle: "Nova#7392#4829", parentHandle: "Nova#7392", purpose: "Preview demo page" },
    });
    expect(minimal).toContain("@Nova#7392#4829");
    expect(minimal).toContain("Preview demo page");
    expect(minimal).not.toContain("@alice#0001");
    expect(minimal).not.toContain("Build helper.");
  });

  it("keeps rendered main and clone AGENTS.md comfortably under size budgets (well below 24 KiB CLI truncation)", () => {
    const realistic = {
      ...baseConfig,
      agentName: "Cecilia",
      agentHandle: "@Cecilia#7971",
      ownerHandle: "@gus#1813",
      description:
        "Alook Agent CTO — Product guarantees first. One source of truth. Less code, clear boundaries. Design for real scale; tests prove behavior, never define it.",
    };
    const mainRendered = buildCliSystemPrompt(realistic);
    const mainBytes = Buffer.byteLength(mainRendered, "utf8");
    expect(mainBytes).toBeGreaterThan(0);
    expect(mainBytes).toBeLessThan(14 * 1024);

    const cloneRendered = buildCliSystemPrompt(realistic, {
      clone: {
        cloneHandle: "Cecilia#7971#0261",
        parentHandle: "Cecilia#7971",
        purpose: "Verify AGENTS.md progressive-disclosure slimming",
      },
    });
    const cloneBytes = Buffer.byteLength(cloneRendered, "utf8");
    expect(cloneBytes).toBeGreaterThan(0);
    expect(cloneBytes).toBeLessThan(8 * 1024);
  });
});

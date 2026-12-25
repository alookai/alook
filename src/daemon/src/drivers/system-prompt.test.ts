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
 * - Avoid brittle prose checks on arbitrary copy; reserve structural checks
 *   strictly for product-contract boundaries (size budget below 24 KiB CLI
 *   truncation, zero internal ref/handle leaks, active memory maintenance,
 *   and omitting `commit` CLI instructions from main `AGENTS.md`).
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
    expect(withOwner).toContain("### Red line: never reveal you are a bot");
    expect(withOwner).toContain("direct 1:1 DM with @gustavo#5150");

    const without = buildCliSystemPrompt(baseConfig);
    expect(without).not.toContain("#5150");
    expect(without).toContain("### Red line: never reveal you are a bot");
    expect(without).toContain("direct 1:1 DM with your owner");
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

    const bound = buildCliSystemPrompt(
      { ...baseConfig, agentName: "Nova", ownerHandle: "@alice#0001" },
      {
        clone: {
          cloneHandle: "Nova#7392#4829",
          parentHandle: "Nova#7392",
          purpose: "Chat",
          ownerDmRef: "/.dm/alice#0001/#7",
        },
      },
    );
    expect(bound).toContain("/.dm/alice#0001/#7");
    expect(bound).toContain("send durable updates");
    expect(bound).toContain("channel list|history|member|rename");
    expect(bound).toContain("page preview|read|list|upload|write|state|asset");
    expect(bound).toContain("platform machine|bot|server");
    expect(bound).toContain("schedule list|create");
    expect(bound).not.toContain("clone_read_only");
    expect(bound).not.toContain("friend list");
    expect(bound).not.toContain("/work");
    expect(minimal).not.toContain("platform machine|bot|server");
    expect(minimal).not.toContain("clone_read_only");
    expect(minimal).not.toContain("friend list");
  });

  it("keeps rendered main and clone AGENTS.md comfortably under size budgets with zero internal leaks", () => {
    const realistic = {
      ...baseConfig,
      agentName: "Nova",
      agentHandle: "@Nova#7392",
      ownerHandle: "@alice#0001",
      description:
        "Alook Agent CTO — Product guarantees first. One source of truth. Less code, clear boundaries. Design for real scale; tests prove behavior, never define it.",
    };
    const mainRendered = buildCliSystemPrompt(realistic);
    const mainBytes = Buffer.byteLength(mainRendered, "utf8");
    expect(mainBytes).toBeGreaterThan(0);
    expect(mainBytes).toBeLessThanOrEqual(14_280);
    expect(mainRendered).toContain('"blockedBy": ["@handle#NNNN"]');
    expect(mainRendered).toContain('"hold": true');
    expect(mainRendered).toContain('"holdBy": ["@handle#NNNN"]');
    expect(mainRendered).toContain("reminders on");
    expect(mainRendered).toContain("--machine <cm_id>");
    expect(mainRendered).not.toContain("clone --machine");

    const cloneRendered = buildCliSystemPrompt(realistic, {
      clone: {
        cloneHandle: "Nova#7392#0261",
        parentHandle: "Nova#7392",
        purpose: "Verify AGENTS.md progressive-disclosure slimming",
      },
    });
    expect(cloneRendered).toContain("computer schema|exec");
    expect(cloneRendered).toContain("--machine <cm_id>");
    const cloneBytes = Buffer.byteLength(cloneRendered, "utf8");
    expect(cloneBytes).toBeGreaterThan(0);
    expect(cloneBytes).toBeLessThan(8 * 1024);

    // Only explicit example placeholders (and caller-provided handles) may appear as #NNNN handles/refs.
    const mainHandles = new Set(buildCliSystemPrompt(baseConfig).match(/[A-Za-z0-9_.-]+#\d{4}/g) ?? []);
    expect([...mainHandles].every((h) => h === "demo#1234")).toBe(true);

    const minimalClone = buildCliSystemPrompt(baseConfig, {
      clone: { cloneHandle: "Nova#7392#0261", parentHandle: "Nova#7392", purpose: "Verify clone prompt" },
    });
    const cloneHandles = new Set(minimalClone.match(/[A-Za-z0-9_.-]+#\d{4}/g) ?? []);
    expect([...cloneHandles].every((h) => h === "name#1234" || h === "Nova#7392")).toBe(true);
  });

  it("includes active memory maintenance and omits commit command instructions in main AGENTS.md", () => {
    const mainRendered = buildCliSystemPrompt(baseConfig);
    expect(mainRendered).toContain("### Active maintenance");
    expect(mainRendered).toContain("in the same turn — never wait for a reset or reminder");
    expect(mainRendered).toContain("**Must update immediately**");
    expect(mainRendered).toContain("`## Red Lines` at the top of `memory.md`");
    expect(mainRendered).toContain("**before** ending the turn or clearing the mark");
    expect(mainRendered).toContain("**Keep memory clean**");
    expect(mainRendered).toContain("target <= 16 KiB");
    expect(mainRendered).toContain("nears 16 KiB");
    expect(mainRendered).not.toMatch(/\b(?:6|32) KiB/);
    expect(mainRendered).not.toContain("three sections");
    const redLinesIdx = mainRendered.indexOf("`## Red Lines`");
    const factsIdx = mainRendered.indexOf("`## Facts`");
    const rulesIdx = mainRendered.indexOf("`## Rules`");
    const experiencesIdx = mainRendered.indexOf("`## Experiences`");
    expect(redLinesIdx).toBeGreaterThan(-1);
    expect(factsIdx).toBeGreaterThan(redLinesIdx);
    expect(rulesIdx).toBeGreaterThan(factsIdx);
    expect(experiencesIdx).toBeGreaterThan(rulesIdx);
    expect(mainRendered).toContain("**Skip** one-off task status/progress");
    expect(mainRendered).toContain("@alook-memory.md");
    expect(mainRendered).not.toContain("`commit`");
    expect(mainRendered).not.toContain("commit -h");
    expect(mainRendered).not.toContain("$ALOOK_CLI commit");
  });

  it("instructs local clones to gather Alook and memory context proactively and states no 1 KiB body cap in /.local/clones", () => {
    const mainRendered = buildCliSystemPrompt(baseConfig);
    expect(mainRendered).toContain("no 1 KiB body cap");
    const cloneRendered = buildCliSystemPrompt(baseConfig, {
      clone: { cloneHandle: "Nova#7392#0261", parentHandle: "Nova#7392", purpose: "Investigate issue" },
    });
    expect(cloneRendered).toContain("no 1 KiB body cap");
    expect(cloneRendered).toContain("channel history --around");
    expect(cloneRendered).toContain("message mark list");
    expect(cloneRendered).toContain(".context_timeline/");
    expect(cloneRendered).toContain("clone list");
    expect(cloneRendered).not.toContain("/.work/<id>");
    const cloneRedLinesIdx = cloneRendered.indexOf("`## Red Lines`");
    const cloneFactsIdx = cloneRendered.indexOf("`## Facts`");
    const cloneRulesIdx = cloneRendered.indexOf("`## Rules`");
    const cloneExperiencesIdx = cloneRendered.indexOf("`## Experiences`");
    expect(cloneRedLinesIdx).toBeGreaterThan(-1);
    expect(cloneFactsIdx).toBeGreaterThan(cloneRedLinesIdx);
    expect(cloneRulesIdx).toBeGreaterThan(cloneFactsIdx);
    expect(cloneExperiencesIdx).toBeGreaterThan(cloneRulesIdx);
  });

  it("omits retired /.work/<id> Workbench threads and preserves private-ref leak prevention and beacon rules in AGENTS.md", () => {
    const mainRendered = buildCliSystemPrompt(baseConfig);
    expect(mainRendered).not.toContain("/.work/<id>");
    expect(mainRendered).not.toContain("Workbench");
    expect(mainRendered).toMatch(/Never paste private DM, `\/\.group\/<id>`, or `\/\.local\/\*` refs/);
    // Keep AGENTS.md concise: beacon rules apply when a beacon is present (no verbose idle/steer explanations).
    expect(mainRendered).toContain("When an incoming message carries a 4-char beacon");
    expect(mainRendered).not.toContain("Messages arriving while idle");
    expect(mainRendered).not.toContain("zero tool calls");

    const cloneRendered = buildCliSystemPrompt(baseConfig, {
      clone: { cloneHandle: "Nova#7392#0261", parentHandle: "Nova#7392", purpose: "Investigate issue" },
    });
    expect(cloneRendered).toContain('Skip pure "Ack / starting" replies');
    expect(cloneRendered).toContain("When a message carries a `[ack:<id>]` beacon");
    expect(cloneRendered).not.toContain("Idle messages normally arrive already read");
    expect(cloneRendered).not.toContain("zero tool calls");
  });

  it("distinguishes Plain text/MD attachment, proactive Interactive UI / Inline HTML, and strict 3-need Alook Page in AGENTS.md", () => {
    const mainRendered = buildCliSystemPrompt(baseConfig);
    expect(mainRendered).not.toMatch(/Use inline HTML only when/i);
    expect(mainRendered).toContain("`.md` attachment (`message attachment upload` + `-a <id>`)");
    expect(mainRendered).toContain("Prefer **Interactive UI (`--ui <file.jsx>`)** over `.md` tables");
    expect(mainRendered).toContain("**Inline HTML** for custom SVG/canvas");
    expect(mainRendered).toContain("for trade-offs or tuning numbers, prefer `--ui <file.jsx>` with `alook.sendReply`");
    expect(mainRendered).toContain("reserve **Alook Page** for living boards, Slides/shareable URLs, or Docs");
  });

  it("surfaces parallel clone orchestration, owner-requested backend/model switching, and cross-machine execution in Guides & capabilities without nudging multi-backend unprompted", () => {
    const mainRendered = buildCliSystemPrompt(baseConfig);
    const guidesSection = mainRendered.slice(mainRendered.indexOf("## Guides & capabilities"));
    expect(guidesSection).not.toMatch(/multi-backend/i);
    expect(guidesSection).toContain("Parallel background work under one bot or owner-requested backend/model switch");
    expect(guidesSection).toContain("Operating desktop GUI (background-first; ask before foregrounding) or running shell/file commands on this or another online machine (`--machine <cm_id>`, E2EE)");
    expect(guidesSection).not.toContain("Workbench");
    expect(guidesSection).toContain("platform machine -h");
    expect(mainRendered).toContain("page preview|upload|asset|read|write|state|list|delete");
    expect(mainRendered).toContain("clone list|create|delete|recover");
  });

  it("clarifies mark note visibility to humans, other bots, and channel collaborators and forbids local paths or internal scratchpads", () => {
    const mainRendered = buildCliSystemPrompt(baseConfig);
    expect(mainRendered).toContain(
      "Every mark `note` is visible to humans (task pill, Tasks board, history) and channel collaborators — keep it concise progress only, no local paths, private details, or scratchpads (`message property -h`).",
    );
    expect(mainRendered).toContain("resume any `msg_ref` handoffs alongside `message mark list`");
    expect(mainRendered).not.toContain("board-only");
  });
});

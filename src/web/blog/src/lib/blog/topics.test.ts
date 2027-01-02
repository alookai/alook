import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import type { BlogPost } from "./types";
import { isDraftBlogPost, readBlogMetadata } from "./validate-assets";
import {
  blogTopics,
  getBlogTopicBySlug,
  getNextTopicBridge,
  getPostsForTopic,
} from "./topics";

const post = (slug: string): BlogPost => ({
  slug,
  title: slug,
  date: "2026-08-01",
  author: "Alook Team",
  excerpt: `${slug} excerpt`,
  readingTime: "5 min read",
});

const allPosts = blogTopics.flatMap((topic) =>
  topic.entries.map((entry) => post(entry.slug))
);

describe("blogTopics", () => {
  it("matches the real published post set in both directions", () => {
    const registrySlugs = blogTopics
      .flatMap((topic) => topic.entries.map((entry) => entry.slug))
      .sort();
    const contentDir = fileURLToPath(new URL("../../content", import.meta.url));
    const publishedSlugs = readdirSync(contentDir)
      .filter((file) => file.endsWith(".mdx"))
      .flatMap((file) => {
        const fileSlug = file.replace(/\.mdx$/, "");
        const content = readFileSync(join(contentDir, file), "utf-8");
        if (isDraftBlogPost(content)) return [];

        const { metadata, errors } = readBlogMetadata(content, fileSlug);
        expect(errors).toEqual([]);
        return metadata.slug ? [metadata.slug] : [];
      })
      .sort();

    expect(registrySlugs).toEqual(publishedSlugs);
  });

  it("covers all 77 published slugs exactly once", () => {
    const orderedSlugs = blogTopics.map((topic) =>
      topic.entries.map((entry) => entry.slug)
    );
    const slugs = orderedSlugs.flat();

    expect(slugs).toHaveLength(77);
    expect(new Set(slugs).size).toBe(77);
    expect(orderedSlugs).toEqual([
      [
        "ai-agent-vs-chatbot",
        "grok-bot-vs-meta-muse-vs-manus-cue",
        "personal-agents-vs-coding-agents",
        "local-ai-agents",
        "how-to-delegate-tasks-to-ai-agents",

        "ai-agent-orchestration",
        "ai-agent-collaboration-platforms",
        "multi-agent-workflow-patterns",

        "paperclip-alternatives",
        "multica-alternatives",
        "grok-bot-alternatives",
        "grok-bot-group-chat-removed-alternatives",
        "grok-build-alternatives",
        "meta-muse-alternatives",
        "hermes-agent-alternatives",
        "openclaw-alternatives",
        "opencode-alternatives",
        "t3-code-alternatives",
        "openhands-alternatives",
        "google-jules-alternatives",
        "claude-cowork-alternatives",
        "claude-dispatch-alternatives",
        "claude-duet-alternatives",
        "chatgpt-dots-alternatives",
        "chatgpt-group-chat-retired-alternatives",
        "open-source-slack-alternatives",
        "viktor-ai-alternatives",
      ],
      [
        "claude-agent-teams",
        "vercel-board",
        "vercel-board-vs-huggingface-msgboard-vs-alook",
        "multiplayer-ai",
        "multiplayer-claude-code",
        "connect-claude-code-and-codex-to-slack",
        "vibe-coding-technical-debt",
        "cursor-agent-teams",
        "opencode-vs-claude-code",
        "codex-vs-cursor",
        "cursor-vs-claude-code",
        "claude-cowork-vs-claude-code",
        "claude-code-vs-codex",
        "grok-build-vs-codex",
        "claude-code-vs-antigravity-cli",
        "antigravity-vs-cursor",
        "claude-code-vs-github-copilot",
        "claude-code-codex-cursor-grok-which-to-choose",
        "claude-code-subagents-vs-independent-agents",
        "claude-code-agent-teams-vs-subagents",
        "claude-code-and-codex-same-team",
        "claude-code-dynamic-workflow-alternative",
        "keep-context-across-coding-agent-sessions",
        "codex-memory",
        "claude-code-memory",
        "claude-md-vs-agents-md-vs-skill-md",
        "claude-code-skills-team-guide",
        "share-claude-code-session",
        "remote-control-claude-code-and-codex-from-phone",
        "multiple-ai-agents-edit-same-repository",
        "prevent-coding-agents-duplicating-work",
        "parallel-coding-agents",
      ],
      [
        "ai-agent-communication",
        "how-to-make-ai-agents-talk-to-each-other",
        "multi-agent-chat-room",
        "ai-team-chat-apps",
        "shared-workspaces-for-humans-and-ai-agents",
        "introducing-alook",
        "human-agent-collaboration",
        "from-multi-session-to-multiplayer-agents",
        "team-agent-memory-architecture",
        "shared-context-between-agents",
        "alook-vs-buzz",
        "alook-vs-grok-bot",
        "ask-coworker-codex-claude-code",
        "why-we-built-alook",
        "ai-agent-identity",
        "how-to-build-liquid-software",
      ],
      [
        "personal-ai-company",
        "ai-chief-of-staff",
      ],
    ]);
  });

  it("keeps every pillar inside its own topic", () => {
    for (const topic of blogTopics) {
      expect(topic.entries.map((entry) => entry.slug)).toContain(
        topic.pillarSlug
      );
    }
  });

  it("preserves the exact locked user job for every slug", () => {
    expect(
      Object.fromEntries(
        blogTopics.flatMap((topic) =>
          topic.entries.map((entry) => [entry.slug, entry.userJob])
        )
      )
    ).toEqual({
      "claude-agent-teams": "Find stalled Claude teammates and review a team’s work",
      "vercel-board": "Understand how teams use Vercel Board for agent tasks and conversations",
      "vercel-board-vs-huggingface-msgboard-vs-alook":
        "Compare the 5-layer architecture of Vercel Board, Hugging Face msgboard, and Alook for local agent collaboration, SDKs, triggers, and human surfaces",
      "multiplayer-ai": "Choose how coding teammates share AI work through projects, channels, or existing agents",
      "multiplayer-claude-code":
        "Compare 5 live multiplayer Claude Code setups across Claude Tag, terminal sharing, MCP hubs, Delta, and shared team IM rooms",
      "connect-claude-code-and-codex-to-slack":
        "Connect local Claude Code and Codex CLI to Slack or zero-seat shared rooms with Slack bot integration and scheduled offline runs",
      "vibe-coding-technical-debt": "Cut vibe coding technical debt with stability-phase AGENTS.md rules and engineering guardrails",
      "cursor-agent-teams": "Choose Cursor subagents, independent agents, or Projects for a task",
      "claude-cowork-vs-claude-code": "Choose Claude Cowork or Claude Code for a report, maintained script, or cross-tool handoff",
      "claude-code-vs-codex": "Choose Claude Code or Codex by patch review, permissions, runtime and plan usage",
      "grok-build-vs-codex": "Compare Grok Build and OpenAI Codex on offline/local execution, Git worktrees vs OS sandboxing, X weekly pools vs ChatGPT plans, and 6-person mixed-team cost",
      "claude-code-vs-antigravity-cli": "Compare Claude Code and Google Antigravity CLI (agy) by pricing, models, OS sandboxing, rules, and running both on one team",
      "antigravity-vs-cursor": "Compare Google Antigravity and Cursor (now Grok Build) by editor control, browser verification, models, quotas, and running both together",
      "claude-code-vs-github-copilot": "Choose Claude Code or GitHub Copilot by task, pricing limits, CLI workflow, and using both together",
      "opencode-vs-claude-code": "Choose OpenCode or Claude Code by model choice, cost, memory and migration needs",
      "codex-vs-cursor": "Choose Codex or Cursor by workflow, pricing, and how they work together",
      "cursor-vs-claude-code": "Choose Cursor or Claude Code by editing workflow, models, pricing and first-project needs",
      "codex-memory": "Recover a Codex task after compaction and distinguish task context, project rules and local Memories",
      "claude-code-codex-cursor-grok-which-to-choose": "Choose a coding or personal-agent harness for a concrete task using reported strengths and weaknesses",
      "ask-coworker-codex-claude-code": "Let coworkers talk to the coding agents that did the work",
      "ai-agent-vs-chatbot": "Decide whether I need an agent or a chatbot",
      "personal-agents-vs-coding-agents": "Decide whether my existing coding tools cover the work or I need another agent product",
      "grok-bot-vs-meta-muse-vs-manus-cue": "Choose a personal-agent product by tools, ongoing work and review controls",
      "local-ai-agents":
        "Choose which parts of an AI agent should run locally",
      "how-to-delegate-tasks-to-ai-agents":
        "Package a task so an agent can run it reliably",
      "ai-agent-orchestration":
        "Understand the coordination layer between agents",
      "ai-agent-collaboration-platforms":
        "Choose an agent collaboration platform by application, workflow, and workspace needs",
      "multi-agent-workflow-patterns":
        "Pick a workflow pattern for my multi-agent setup",

      "paperclip-alternatives":
        "Choose a Paperclip alternative for direct agent work, coding review, reusable research, or shared team conversations",
      "multica-alternatives":
        "Compare 6 Multica alternatives by workflow, license, local CLIs, and 8-person cost",
      "grok-bot-alternatives":
        "Compare local, open-source, and team-ready Grok Bot alternatives by runtime control and monthly cost",
      "grok-bot-group-chat-removed-alternatives":
        "Migrate off read-only or quota-draining Grok Bot group chats to explicit @mention team rooms and verified alternatives",
      "grok-build-alternatives":
        "Compare active Grok Build (formerly Cursor) alternatives across $0/seat team rooms, AI IDEs, and open CLIs by pricing and BYOK rules",
      "meta-muse-alternatives":
        "Compare local, private, and team-ready Meta Muse alternatives by privacy boundaries, pricing, and collaboration",
      "hermes-agent-alternatives":
        "Compare local, open-source, and team-ready Hermes Agent alternatives by collaboration, execution backends, and monthly cost",
      "openclaw-alternatives":
        "Compare local, open-source, and team-ready OpenClaw alternatives by setup upkeep, billing, and multi-agent rooms",
      "opencode-alternatives":
        "Compare local, open-source, and team-ready OpenCode alternatives by model choice, Claude plan boundaries, and team rooms",
      "t3-code-alternatives":
        "Compare active T3 Code alternatives across worktree IDEs, mobile agent managers, open CLIs, and $0/seat team IM rooms",
      "openhands-alternatives":
        "Compare active open-source and CLI OpenHands alternatives by multi-user team pricing, self-hosting overhead, and local CLI support",
      "google-jules-alternatives":
        "Export Google Jules data before Dec 31, 2026 and compare active Antigravity, cloud PR, self-hosted, and local team-room alternatives",
      "claude-cowork-alternatives":
        "Compare open-source, cross-platform, and team-ready Claude Cowork alternatives by local file privacy, model freedom, and pricing",
      "claude-dispatch-alternatives":
        "Replace retired Claude Dispatch with active phone-to-local-computer agents, recurring schedules, and shared team rooms",
      "claude-duet-alternatives":
        "Compare open-source, EEA/UK-accessible, and team-ready Claude Duet alternatives by local privacy, schedules, and pricing",
      "chatgpt-dots-alternatives":
        "Compare open-source, local-first, and team-ready ChatGPT Dots alternatives by multi-model freedom, privacy, and per-seat cost",
      "chatgpt-group-chat-retired-alternatives":
        "Migrate off retired ChatGPT group chats with export steps and verified team alternatives",
      "open-source-slack-alternatives":
        "Compare open-source Slack alternatives by real license, self-hosting limits, and fit for human teams and local coding agents",
      "viktor-ai-alternatives":
        "Sort out viktor.com vs viktor.ai and compare 6 alternatives by real 10-person team cost",
      "claude-code-subagents-vs-independent-agents":
        "Choose nested vs independent agents for my Claude Code work",
      "claude-code-agent-teams-vs-subagents":
        "Compare Claude Code Agent Teams vs Subagents by context windows, messaging, token spend, and when to move into shared team rooms",
      "claude-code-and-codex-same-team":
        "Use Claude Code and Codex together as one coordinated team",
      "claude-code-dynamic-workflow-alternative":
        "Choose between session workflows and persistent coordination",
      "keep-context-across-coding-agent-sessions":
        "Carry decisions across coding agent sessions",
      "claude-code-memory":
        "Verify Claude Code memory across fresh sessions and fix stale notes",
      "claude-md-vs-agents-md-vs-skill-md":
        "Decide what goes in CLAUDE.md, AGENTS.md, and SKILL.md across coding agents without rule drift",
      "claude-code-skills-team-guide":
        "Author, review, version, and share a team SKILL.md library across Claude Code repos, private marketplaces, and mixed CLIs",
      "share-claude-code-session":
        "Share a Claude Code session or transcript so a teammate can review or continue the work",
      "remote-control-claude-code-and-codex-from-phone":
        "Remote control local Claude Code and Codex CLI from a phone and fix Remote Control connection errors",
      "multiple-ai-agents-edit-same-repository":
        "Run parallel agents on one repo without conflicts",
      "prevent-coding-agents-duplicating-work":
        "Stop agents from redoing each other's work",
      "parallel-coding-agents":
        "Compare 7 parallel coding agent tools from solo local worktree apps to team cloud sandboxes and shared rooms",
      "ai-agent-communication":
        "Choose the right communication layer for agents, protocols, and teams",
      "how-to-make-ai-agents-talk-to-each-other":
        "Connect two AI agents in one shared channel without copy-pasting between tabs",
      "multi-agent-chat-room":
        "Run a structured multi-agent chat room for internal teams and external clients or communities",
      "ai-team-chat-apps":
        "Compare active AI team chat apps by per-seat pricing, external client access, and local agent support",
      "shared-workspaces-for-humans-and-ai-agents":
        "Compare 7 shared group-chat workspaces where humans and AI agents collaborate by open-source self-hosting, local coding CLIs, and 8-person team cost",
      "introducing-alook":
        "Learn what Alook is and how teams bring local coding agents into shared agent rooms",
      "human-agent-collaboration":
        "Keep questions, evidence and decisions connected when teammates bring their own agents",
      "from-multi-session-to-multiplayer-agents":
        "Understand why solo multi-session coding evolves into persistent bots and multiplayer agent chat",
      "team-agent-memory-architecture":
        "Design a four-layer agent memory system with private workspaces, aligned channels, shared task marks, and Git rules",
      "shared-context-between-agents":
        "Understand why agents drift without shared context",
      "alook-vs-buzz":
        "Choose between Alook and Buzz by Block for shared agent work",
      "alook-vs-grok-bot":
        "Check what Grok Bot can run locally, whether it is open source or supports local models, and how teams collaborate with local agents",
      "why-we-built-alook": "Understand why Alook exists (founder narrative)",
      "ai-agent-identity":
        "Evaluate whether an agent stays addressable across rooms and servers",
      "how-to-build-liquid-software":
        "Turn user feedback into code changes by putting my coding agent in my user community",
      "personal-ai-company": "Run a one-person company with AI agents",
      "ai-chief-of-staff":
        "Set up a daily AI chief of staff with a priority playbook and decide when to add specialist agents",
    });
  });

  it("resolves a topic from any mapped slug", () => {
    expect(getBlogTopicBySlug("ai-agent-identity")?.id).toBe(
      "shared-human-agent-workspace"
    );
    expect(getBlogTopicBySlug("not-a-post")).toBeUndefined();
  });
});

describe("topic discovery", () => {
  it("returns posts in the locked topic order and filters missing posts", () => {
    const topic = blogTopics[0];
    const available = allPosts.filter(
      (candidate) => candidate.slug !== "ai-agent-orchestration"
    );

    expect(getPostsForTopic(topic, available).map((candidate) => candidate.slug)).toEqual([
      "ai-agent-vs-chatbot",
      "grok-bot-vs-meta-muse-vs-manus-cue",
      "personal-agents-vs-coding-agents",
      "local-ai-agents",
      "how-to-delegate-tasks-to-ai-agents",
      "ai-agent-collaboration-platforms",
      "multi-agent-workflow-patterns",

      "paperclip-alternatives",
      "multica-alternatives",
      "grok-bot-alternatives",
      "grok-bot-group-chat-removed-alternatives",
      "grok-build-alternatives",
      "meta-muse-alternatives",
      "hermes-agent-alternatives",
      "openclaw-alternatives",
      "opencode-alternatives",
      "t3-code-alternatives",
      "openhands-alternatives",
      "google-jules-alternatives",
      "claude-cowork-alternatives",
      "claude-dispatch-alternatives",
      "claude-duet-alternatives",
      "chatgpt-dots-alternatives",
      "chatgpt-group-chat-retired-alternatives",
      "open-source-slack-alternatives",
      "viktor-ai-alternatives",
    ]);
  });

  it("bridges to the next topic pillar and wraps to the first topic", () => {
    expect(getNextTopicBridge("ai-agent-orchestration", allPosts)?.post.slug).toBe(
      "claude-code-and-codex-same-team"
    );
    expect(getNextTopicBridge("personal-ai-company", allPosts)?.post.slug).toBe(
      "ai-agent-orchestration"
    );
  });
});

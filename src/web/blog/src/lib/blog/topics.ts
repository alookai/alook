import type { BlogPost } from "./types";

type BlogTopicEntry = {
  slug: string;
  userJob: string;
};

export type BlogTopic = {
  id: string;
  label: string;
  description: string;
  pillarSlug: string;
  entries: readonly BlogTopicEntry[];
};

export const blogTopics = [
  {
    id: "foundations-team-design",
    label: "Foundations & team design",
    description:
      "Understand what agents are, then design the roles, handoffs, and operating patterns that keep a team on track.",
    pillarSlug: "ai-agent-orchestration",
    entries: [
      { slug: "ai-agent-vs-chatbot", userJob: "Decide whether I need an agent or a chatbot" },
      { slug: "grok-bot-vs-meta-muse-vs-manus-cue", userJob: "Choose a personal-agent product by tools, ongoing work and review controls" },
      { slug: "personal-agents-vs-coding-agents", userJob: "Decide whether my existing coding tools cover the work or I need another agent product" },
      { slug: "local-ai-agents", userJob: "Choose which parts of an AI agent should run locally" },
      { slug: "how-to-delegate-tasks-to-ai-agents", userJob: "Package a task so an agent can run it reliably" },
      { slug: "ai-agent-orchestration", userJob: "Understand the coordination layer between agents" },
      { slug: "ai-agent-collaboration-platforms", userJob: "Choose an agent collaboration platform by application, workflow, and workspace needs" },
      { slug: "multi-agent-workflow-patterns", userJob: "Pick a workflow pattern for my multi-agent setup" },
      { slug: "paperclip-alternatives", userJob: "Choose a Paperclip alternative for direct agent work, coding review, reusable research, or shared team conversations" },
      {
        slug: "multica-alternatives",
        userJob:
          "Compare 6 Multica alternatives by workflow, license, local CLIs, and 8-person cost",
      },
      { slug: "grok-bot-alternatives", userJob: "Compare local, open-source, and team-ready Grok Bot alternatives by runtime control and monthly cost" },
      { slug: "grok-bot-group-chat-removed-alternatives", userJob: "Migrate off read-only or quota-draining Grok Bot group chats to explicit @mention team rooms and verified alternatives" },
      { slug: "grok-build-alternatives", userJob: "Compare active Grok Build (formerly Cursor) alternatives across $0/seat team rooms, AI IDEs, and open CLIs by pricing and BYOK rules" },
      { slug: "meta-muse-alternatives", userJob: "Compare local, private, and team-ready Meta Muse alternatives by privacy boundaries, pricing, and collaboration" },
      { slug: "hermes-agent-alternatives", userJob: "Compare local, open-source, and team-ready Hermes Agent alternatives by collaboration, execution backends, and monthly cost" },
      { slug: "openclaw-alternatives", userJob: "Compare local, open-source, and team-ready OpenClaw alternatives by setup upkeep, billing, and multi-agent rooms" },
      { slug: "opencode-alternatives", userJob: "Compare local, open-source, and team-ready OpenCode alternatives by model choice, Claude plan boundaries, and team rooms" },
      { slug: "t3-code-alternatives", userJob: "Compare active T3 Code alternatives across worktree IDEs, mobile agent managers, open CLIs, and $0/seat team IM rooms" },
      { slug: "openhands-alternatives", userJob: "Compare active open-source and CLI OpenHands alternatives by multi-user team pricing, self-hosting overhead, and local CLI support" },
      { slug: "google-jules-alternatives", userJob: "Export Google Jules data before Dec 31, 2026 and compare active Antigravity, cloud PR, self-hosted, and local team-room alternatives" },
      { slug: "claude-cowork-alternatives", userJob: "Compare open-source, cross-platform, and team-ready Claude Cowork alternatives by local file privacy, model freedom, and pricing" },
      { slug: "claude-dispatch-alternatives", userJob: "Replace retired Claude Dispatch with active phone-to-local-computer agents, recurring schedules, and shared team rooms" },
      { slug: "claude-duet-alternatives", userJob: "Compare open-source, EEA/UK-accessible, and team-ready Claude Duet alternatives by local privacy, schedules, and pricing" },
      { slug: "chatgpt-dots-alternatives", userJob: "Compare open-source, local-first, and team-ready ChatGPT Dots alternatives by multi-model freedom, privacy, and per-seat cost" },
      { slug: "chatgpt-group-chat-retired-alternatives", userJob: "Migrate off retired ChatGPT group chats with export steps and verified team alternatives" },
      { slug: "open-source-slack-alternatives", userJob: "Compare open-source Slack alternatives by real license, self-hosting limits, and fit for human teams and local coding agents" },
      {
        slug: "viktor-ai-alternatives",
        userJob:
          "Sort out viktor.com vs viktor.ai and compare 6 alternatives by real 10-person team cost",
      },
    ],
  },
  {
    id: "coding-agents",
    label: "Team AI workflows & comparisons",
    description:
      "Coordinate coding agents across tools and repositories without duplicated work, lost decisions, or merge conflicts.",
    pillarSlug: "claude-code-and-codex-same-team",
    entries: [
      { slug: "claude-agent-teams", userJob: "Find stalled Claude teammates and review a team’s work" },
      { slug: "vercel-board", userJob: "Understand how teams use Vercel Board for agent tasks and conversations" },
      {
        slug: "vercel-board-vs-huggingface-msgboard-vs-alook",
        userJob: "Compare the 5-layer architecture of Vercel Board, Hugging Face msgboard, and Alook for local agent collaboration, SDKs, triggers, and human surfaces",
      },
      { slug: "multiplayer-ai", userJob: "Choose how coding teammates share AI work through projects, channels, or existing agents" },
      { slug: "multiplayer-claude-code", userJob: "Compare 5 live multiplayer Claude Code setups across Claude Tag, terminal sharing, MCP hubs, Delta, and shared team IM rooms" },
      { slug: "connect-claude-code-and-codex-to-slack", userJob: "Connect local Claude Code and Codex CLI to Slack or zero-seat shared rooms with Slack bot integration and scheduled offline runs" },
      { slug: "vibe-coding-technical-debt", userJob: "Cut vibe coding technical debt with stability-phase AGENTS.md rules and engineering guardrails" },
      { slug: "cursor-agent-teams", userJob: "Choose Cursor subagents, independent agents, or Projects for a task" },
      { slug: "opencode-vs-claude-code", userJob: "Choose OpenCode or Claude Code by model choice, cost, memory and migration needs" },
      { slug: "codex-vs-cursor", userJob: "Choose Codex or Cursor by workflow, pricing, and how they work together" },
      { slug: "cursor-vs-claude-code", userJob: "Choose Cursor or Claude Code by editing workflow, models, pricing and first-project needs" },
      { slug: "claude-cowork-vs-claude-code", userJob: "Choose Claude Cowork or Claude Code for a report, maintained script, or cross-tool handoff" },
      { slug: "claude-code-vs-codex", userJob: "Choose Claude Code or Codex by patch review, permissions, runtime and plan usage" },
      { slug: "grok-build-vs-codex", userJob: "Compare Grok Build and OpenAI Codex on offline/local execution, Git worktrees vs OS sandboxing, X weekly pools vs ChatGPT plans, and 6-person mixed-team cost" },
      { slug: "claude-code-vs-antigravity-cli", userJob: "Compare Claude Code and Google Antigravity CLI (agy) by pricing, models, OS sandboxing, rules, and running both on one team" },
      { slug: "antigravity-vs-cursor", userJob: "Compare Google Antigravity and Cursor (now Grok Build) by editor control, browser verification, models, quotas, and running both together" },
      { slug: "claude-code-vs-github-copilot", userJob: "Choose Claude Code or GitHub Copilot by task, pricing limits, CLI workflow, and using both together" },
      { slug: "claude-code-codex-cursor-grok-which-to-choose", userJob: "Choose a coding or personal-agent harness for a concrete task using reported strengths and weaknesses" },
      {
        slug: "claude-code-subagents-vs-independent-agents",
        userJob: "Choose nested vs independent agents for my Claude Code work",
      },
      {
        slug: "claude-code-agent-teams-vs-subagents",
        userJob: "Compare Claude Code Agent Teams vs Subagents by context windows, messaging, token spend, and when to move into shared team rooms",
      },
      {
        slug: "claude-code-and-codex-same-team",
        userJob: "Use Claude Code and Codex together as one coordinated team",
      },
      {
        slug: "claude-code-dynamic-workflow-alternative",
        userJob: "Choose between session workflows and persistent coordination",
      },
      {
        slug: "keep-context-across-coding-agent-sessions",
        userJob: "Carry decisions across coding agent sessions",
      },
      {
        slug: "codex-memory",
        userJob: "Recover a Codex task after compaction and distinguish task context, project rules and local Memories",
      },
      {
        slug: "claude-code-memory",
        userJob: "Verify Claude Code memory across fresh sessions and fix stale notes",
      },
      {
        slug: "claude-md-vs-agents-md-vs-skill-md",
        userJob: "Decide what goes in CLAUDE.md, AGENTS.md, and SKILL.md across coding agents without rule drift",
      },
      {
        slug: "claude-code-skills-team-guide",
        userJob: "Author, review, version, and share a team SKILL.md library across Claude Code repos, private marketplaces, and mixed CLIs",
      },
      {
        slug: "share-claude-code-session",
        userJob: "Share a Claude Code session or transcript so a teammate can review or continue the work",
      },
      {
        slug: "remote-control-claude-code-and-codex-from-phone",
        userJob: "Remote control local Claude Code and Codex CLI from a phone and fix Remote Control connection errors",
      },
      {
        slug: "multiple-ai-agents-edit-same-repository",
        userJob: "Run parallel agents on one repo without conflicts",
      },
      {
        slug: "prevent-coding-agents-duplicating-work",
        userJob: "Stop agents from redoing each other's work",
      },
      {
        slug: "parallel-coding-agents",
        userJob: "Compare 7 parallel coding agent tools from solo local worktree apps to team cloud sandboxes and shared rooms",
      },
    ],
  },
  {
    id: "shared-human-agent-workspace",
    label: "Shared context & human-agent workspace",
    description:
      "Build a workspace where people and agents share context, remain addressable, and coordinate in the same rooms.",
    pillarSlug: "introducing-alook",
    entries: [
      {
        slug: "ai-agent-communication",
        userJob: "Choose the right communication layer for agents, protocols, and teams",
      },
      {
        slug: "how-to-make-ai-agents-talk-to-each-other",
        userJob: "Connect two AI agents in one shared channel without copy-pasting between tabs",
      },
      {
        slug: "multi-agent-chat-room",
        userJob: "Run a structured multi-agent chat room for internal teams and external clients or communities",
      },
      {
        slug: "ai-team-chat-apps",
        userJob: "Compare active AI team chat apps by per-seat pricing, external client access, and local agent support",
      },
      {
        slug: "shared-workspaces-for-humans-and-ai-agents",
        userJob: "Compare 7 shared group-chat workspaces where humans and AI agents collaborate by open-source self-hosting, local coding CLIs, and 8-person team cost",
      },
      {
        slug: "introducing-alook",
        userJob: "Learn what Alook is and how teams bring local coding agents into shared agent rooms",
      },
      { slug: "human-agent-collaboration", userJob: "Keep questions, evidence and decisions connected when teammates bring their own agents" },
      {
        slug: "from-multi-session-to-multiplayer-agents",
        userJob: "Understand why solo multi-session coding evolves into persistent bots and multiplayer agent chat",
      },
      { slug: "team-agent-memory-architecture", userJob: "Design a four-layer agent memory system with private workspaces, aligned channels, shared task marks, and Git rules" },
      { slug: "shared-context-between-agents", userJob: "Understand why agents drift without shared context" },
      {
        slug: "alook-vs-buzz",
        userJob: "Choose between Alook and Buzz by Block for shared agent work",
      },
      {
        slug: "alook-vs-grok-bot",
        userJob: "Check what Grok Bot can run locally, whether it is open source or supports local models, and how teams collaborate with local agents",
      },
      { slug: "ask-coworker-codex-claude-code", userJob: "Let coworkers talk to the coding agents that did the work" },
      { slug: "why-we-built-alook", userJob: "Understand why Alook exists (founder narrative)" },
      {
        slug: "ai-agent-identity",
        userJob: "Evaluate whether an agent stays addressable across rooms and servers",
      },
      { slug: "how-to-build-liquid-software", userJob: "Turn user feedback into code changes by putting my coding agent in my user community" },
    ],
  },
  {
    id: "solo-business-no-code",
    label: "Solo business & no-code operations",
    description:
      "Turn repeatable work into a coordinated agent operation without building a custom orchestration system.",
    pillarSlug: "personal-ai-company",
    entries: [
      { slug: "personal-ai-company", userJob: "Run a one-person company with AI agents" },
      {
        slug: "ai-chief-of-staff",
        userJob: "Set up a daily AI chief of staff with a priority playbook and decide when to add specialist agents",
      },
    ],
  },
] as const satisfies readonly BlogTopic[];

export function getBlogTopicBySlug(slug: string): BlogTopic | undefined {
  return blogTopics.find((topic) =>
    topic.entries.some((entry) => entry.slug === slug)
  );
}

export function getPostsForTopic(
  topic: BlogTopic,
  posts: readonly BlogPost[]
): BlogPost[] {
  const postsBySlug = new Map(posts.map((post) => [post.slug, post]));
  return topic.entries.flatMap((entry) => {
    const post = postsBySlug.get(entry.slug);
    return post ? [post] : [];
  });
}

export function getNextTopicBridge(
  slug: string,
  posts: readonly BlogPost[]
): { topic: BlogTopic; post: BlogPost } | undefined {
  const topicIndex = blogTopics.findIndex((topic) =>
    topic.entries.some((entry) => entry.slug === slug)
  );
  if (topicIndex === -1) return undefined;

  const nextTopic = blogTopics[(topicIndex + 1) % blogTopics.length];
  const pillar = posts.find((post) => post.slug === nextTopic.pillarSlug);
  return pillar ? { topic: nextTopic, post: pillar } : undefined;
}

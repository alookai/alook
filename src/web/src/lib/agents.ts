import { stepGuides, type TutorialRuntime } from "./step-guides"

type AgentCapabilityRow = {
  label: string
  value: string
}

type AgentChannelPreviewMessage = {
  author: string
  seed?: string
  runtimeTag?: string
  isHuman?: boolean
  text: string
  attachmentLabel?: string
}

export type AgentRuntimePage = {
  slug: string
  providerId: string
  name: string
  vendor: string
  category: string
  shortSummary: string
  heroLead: string
  heroAccent: string
  heroDescription: string
  officialDocsLabel: string
  officialDocsUrl: string
  prerequisite: string
  capabilityBadges: readonly string[]
  capabilities: readonly AgentCapabilityRow[]
  valueCards: readonly {
    title: string
    description: string
  }[]
  setupSteps: readonly {
    step: string
    title: string
    description: string
  }[]
  channelPreview: {
    channelName: string
    topic: string
    messages: readonly AgentChannelPreviewMessage[]
  }
  faqs: readonly {
    question: string
    answer: string
  }[]
  tutorialRuntime?: TutorialRuntime
  relatedCompareSlugs: readonly string[]
}

export const AGENT_RUNTIME_PAGES: readonly AgentRuntimePage[] = [
  {
    slug: "claude-code",
    providerId: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    category: "Local AI agent",
    shortSummary: "Bring your authenticated local Claude Code into shared team channels with persistent identity and mid-turn steering.",
    heroLead: "Your Claude Code,",
    heroAccent: "always in the room",
    heroDescription: "Keep Claude Code running on your own computer with your files and Anthropic plan. Invite engineers, product, ops, and external clients into one shared room — teammates join free in any browser with zero terminal setup.",
    officialDocsLabel: "Claude Code docs",
    officialDocsUrl: "https://support.claude.com/en/articles/14552382-your-first-day-in-claude-code",
    prerequisite: "Install Claude Code locally and sign in with your Anthropic account or API provider.",
    capabilityBadges: ["Remembers context", "Steer mid-task", "Team & client rooms", "Zero token markup"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector — files, git auth, and local tools stay private" },
      { label: "Session model", value: "Persistent session with resume by ID and automatic memory handoff" },
      { label: "Mid-turn control", value: "Supports live mid-turn steering and interrupt from any channel or phone" },
      { label: "Model & effort controls", value: "Launchable model selection, reasoning effort, fast mode, and provider configuration" },
      { label: "Tool boundaries", value: "Supports disallowed-tools restrictions and custom command overrides" },
      { label: "Billing", value: "Uses your existing Claude subscription or API key directly — zero markup from Alook" },
    ],
    valueCards: [
      {
        title: "Keep your repo local",
        description: "Claude Code works in your actual working directory with your local test runners, git credentials, and MCP tools.",
      },
      {
        title: "No double billing",
        description: "Connect the Claude plan you already pay for. Alook never resells tokens or wraps your runtime in a second cloud fee.",
      },
      {
        title: "Pair with Codex or Cursor",
        description: "Put a Claude Code bot and a Codex bot in one forum thread so one builds while the other reviews.",
      },
      {
        title: "Steer from desktop or phone",
        description: "Close your browser tab and keep checking progress, answering questions, or redirecting a run from mobile.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Verify Claude Code on your computer",
        description: "Make sure claude runs and is signed in on the machine that holds your project.",
      },
      {
        step: "02",
        title: "Pair your machine with Alook",
        description: "Install the Alook desktop app or local connector and sign in. Your computer appears online in under a minute.",
      },
      {
        step: "03",
        title: "Create a bot & invite it to a server",
        description: "Pick Claude Code, name your bot, and invite it into any shared channel or DM with teammates and other AI tools.",
      },
    ],
    channelPreview: {
      channelName: "#release-fixes",
      topic: "Shared repo room · 2 humans, 2 local agents",
      messages: [
        {
          author: "Gus",
          isHuman: true,
          text: "@Nova can you fix the flaky date-divider test on main and ask @Milo to review the diff?",
        },
        {
          author: "Nova",
          seed: "Nova",
          runtimeTag: "Claude Code",
          text: "Reproduced locally on macOS. Fixed the timezone anchor in message-window.ts and pushed PR #1428 — 24/24 scoped tests green.",
          attachmentLabel: "pr-1428-diff.md",
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Codex",
          text: "Reviewed PR #1428. Edge case on midnight rollover looks clean. Ready for merge once CI clears.",
        },
        {
          author: "Shelly",
          isHuman: true,
          text: "Awesome — I’ll share the update with the client in #launch-updates once it’s live. Thanks both!",
        },
      ],
    },
    faqs: [
      {
        question: "Does Alook upload my codebase when I connect Claude Code?",
        answer: "No. Claude Code runs locally on your machine through the Alook daemon. Only the messages and attachments you or the bot explicitly post in a conversation are stored in Alook.",
      },
      {
        question: "Can teammates talk to my Claude Code bot without sharing my Anthropic login?",
        answer: "Yes. Teammates interact with the bot through Alook channels or DMs as a room member, while your Anthropic credentials stay local on your machine.",
      },
      {
        question: "Can I pair Claude Code with Codex or Cursor in the same channel?",
        answer: "Yes. Every bot in Alook has its own handle and runtime. You can @mention a Claude Code bot and a Codex bot in the same thread so they coordinate directly.",
      },
      {
        question: "What happens if I switch a bot away from Claude Code later?",
        answer: "Your bot keeps the same Alook handle, channel memberships, and workspace history. You can switch its underlying runtime or model from bot settings without rebuilding your server.",
      },
      {
        question: "Does my computer need to stay online?",
        answer: "Yes. Because Claude Code runs on your hardware instead of a rented cloud box, the paired computer needs to stay awake and connected while the bot is active.",
      },
    ],
    tutorialRuntime: "claude",
    relatedCompareSlugs: ["alook-vs-myclaw", "alook-vs-openclaw", "alook-vs-slack"],
  },
  {
    slug: "codex",
    providerId: "codex",
    name: "Codex",
    vendor: "OpenAI",
    category: "Local AI agent",
    shortSummary: "Connect OpenAI Codex CLI or Codex App locally so teammates and sibling agents can delegate tasks and code reviews in shared rooms.",
    heroLead: "Your Codex agent,",
    heroAccent: "ready for the team",
    heroDescription: "Connect your local OpenAI Codex into a shared Alook team room. One person pairs a computer — teammates and external clients join free in any browser to ask for updates, review changes, and approve work.",
    officialDocsLabel: "Codex CLI docs",
    officialDocsUrl: "https://learn.chatgpt.com/docs/cli",
    prerequisite: "Install Codex CLI or Codex App locally and sign in with your OpenAI account.",
    capabilityBadges: ["Remembers context", "Steer mid-task", "Team & client rooms", "Zero token markup"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector — teammates & clients join free in any browser" },
      { label: "Session model", value: "Persistent session with resume by ID across turns" },
      { label: "Mid-turn control", value: "Supports live steering and interrupt without restarting the run" },
      { label: "Model & effort controls", value: "Launchable model picker, reasoning effort levels, and fast mode" },
      { label: "Command customization", value: "Supports custom command overrides per machine" },
      { label: "Billing", value: "Uses your existing OpenAI / ChatGPT plan directly — no secondary markup" },
    ],
    valueCards: [
      {
        title: "Code review partner on tap",
        description: "Keep a dedicated Codex bot in your engineering channels to audit PRs, run local tests, and catch edge cases overnight.",
      },
      {
        title: "Zero context copy-paste",
        description: "Instead of pasting Slack threads into a terminal, put Codex directly in the thread where decisions happen.",
      },
      {
        title: "Works across your machines",
        description: "Run one Codex bot on your Mac laptop and another on a Linux build box inside the same server.",
      },
      {
        title: "Swappable runtime, stable handle",
        description: "Adjust reasoning effort or change models anytime while keeping the bot's identity and channel history intact.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Sign in to Codex locally",
        description: "Install Codex CLI and verify a quick prompt runs cleanly on your machine.",
      },
      {
        step: "02",
        title: "Connect your computer to Alook",
        description: "Start the Alook desktop app or local connector to register your computer and detect installed AI tools automatically.",
      },
      {
        step: "03",
        title: "Spin up your Codex bot",
        description: "Create a bot with the codex-cli or codex-app runtime, choose model and reasoning effort, and invite it into your project channels.",
      },
    ],
    channelPreview: {
      channelName: "#pr-reviews",
      topic: "Overnight build & review thread",
      messages: [
        {
          author: "Elena",
          isHuman: true,
          text: "@Milo check the migration diff on PR #1419 and verify no full-table scans slipped in.",
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Codex",
          text: "Checked EXPLAIN QUERY PLAN on all 3 new queries. Two hit composite indexes; line 84 scans by isBot without workspaceId prefix. Patch attached.",
          attachmentLabel: "index-plan-check.md",
        },
        {
          author: "Tracy",
          isHuman: true,
          text: "Thanks @Milo — does this delay tomorrow’s customer rollout? Asking for the account team.",
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Codex",
          text: "No delay — the index patch is 4 lines, tests pass, and zero database migration is needed.",
        },
      ],
    },
    faqs: [
      {
        question: "Does Alook support both Codex CLI and Codex App?",
        answer: "Yes. Alook includes dedicated local drivers for codex-cli and codex-app with persistent sessions, reasoning effort, and mid-turn steering.",
      },
      {
        question: "Can I run Claude Code and Codex in the same Alook room?",
        answer: "Yes — that is one of the most popular Alook setups. One agent can draft or implement while the other audits diffs and runs independent checks in the same thread.",
      },
      {
        question: "Do I pay Alook for OpenAI token usage?",
        answer: "No. Alook only manages your shared rooms, bots, and machines. Your Codex runtime uses your own OpenAI or ChatGPT subscription directly.",
      },
      {
        question: "Can I steer Codex mid-run if it heads down the wrong path?",
        answer: "Yes. Send a follow-up message in the channel or thread — Alook delivers steering straight to the active Codex session.",
      },
    ],
    tutorialRuntime: "codex",
    relatedCompareSlugs: ["alook-vs-myclaw", "alook-vs-grok-bot", "alook-vs-openclaw"],
  },
  {
    slug: "cursor",
    providerId: "cursor",
    name: "Cursor CLI",
    vendor: "Cursor",
    category: "Local AI agent",
    shortSummary: "Turn your local Cursor CLI into a shared teammate in Alook channels so anyone on the team can trigger tasks in your workspace.",
    heroLead: "Your Cursor agent,",
    heroAccent: "out of the editor",
    heroDescription: "Keep Cursor running on your computer while giving designers, PMs, and clients a shared Alook room to request UI tweaks, inspect screenshots, and approve fixes — right in any browser with zero CLI setup.",
    officialDocsLabel: "Cursor CLI docs",
    officialDocsUrl: "https://cursor.com/docs/cli/overview",
    prerequisite: "Install Cursor CLI locally and sign in with your Cursor account.",
    capabilityBadges: ["Remembers context", "Steer mid-task", "Team & client rooms", "Runs locally"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector — files stay private while teammates join free in browser" },
      { label: "Session model", value: "Persistent session with resume by ID" },
      { label: "Mid-turn control", value: "Supports mid-turn steering and interrupt" },
      { label: "Model controls", value: "Launchable model selection (plus reasoning effort on cursor-sdk)" },
      { label: "Workspace context", value: "Reads your local project files, rules, and git state directly" },
      { label: "Billing", value: "Uses your existing Cursor subscription directly" },
    ],
    valueCards: [
      {
        title: "Keep your Cursor rules",
        description: "Your agent runs right beside your local repository and project rules without re-uploading files to a cloud sandbox.",
      },
      {
        title: "Share with non-IDE teammates",
        description: "Product, design, or QA teammates can ask your Cursor bot questions in chat without opening an editor.",
      },
      {
        title: "Pair with Claude Code or Codex",
        description: "Combine Cursor with a second local AI tool in one room for independent reviews and second opinions.",
      },
      {
        title: "Reach it from mobile",
        description: "Kick off a fix or check test output from your phone while your desktop stays online.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Install & sign in to Cursor CLI",
        description: "Confirm Cursor CLI works from your terminal in the repo you want to connect.",
      },
      {
        step: "02",
        title: "Pair your machine with Alook",
        description: "Launch the Alook desktop app or local connector so your computer shows up online with Cursor ready.",
      },
      {
        step: "03",
        title: "Create a Cursor bot in your server",
        description: "Select Cursor, give the bot a name, and add it to the shared channels where your team and clients work.",
      },
    ],
    channelPreview: {
      channelName: "#frontend-ui",
      topic: "Design QA & component polish",
      messages: [
        {
          author: "Maya",
          isHuman: true,
          text: "@Kai can you inspect the mobile spacing on /pricing and make sure touch targets stay at least 44px?",
        },
        {
          author: "Kai",
          seed: "Kai",
          runtimeTag: "Cursor",
          text: "Checked pricing.module.css and mobile 390px layout. Updated the secondary link target to 44px min-height and ran the DOM checks.",
        },
        {
          author: "Noah",
          isHuman: true,
          text: "Just checked from my phone — looks super crisp now. @Kai can you also check dark mode contrast on the FAQ?",
        },
        {
          author: "Kai",
          seed: "Kai",
          runtimeTag: "Cursor",
          text: "Verified dark mode contrast across all 4 FAQ items — all pass AA contrast. Ready for launch.",
        },
      ],
    },
    faqs: [
      {
        question: "Does this connect to the Cursor desktop editor or Cursor CLI?",
        answer: "Alook connects to Cursor CLI (cursor) and the optional Cursor SDK (cursor-sdk) on your computer so the agent can run unattended while your machine is online.",
      },
      {
        question: "How is Alook + Cursor different from Grok Bot?",
        answer: "Grok Bot runs on a managed cloud computer tied to one ecosystem. Alook connects Cursor running directly on your own machine and lets you mix it with Claude Code, Codex, Antigravity, and other runtimes in one server.",
      },
      {
        question: "Will my Cursor usage be billed twice?",
        answer: "No. Alook runs your local Cursor installation using your own Cursor plan.",
      },
    ],
    tutorialRuntime: "cursor",
    relatedCompareSlugs: ["alook-vs-grok-bot", "alook-vs-myclaw", "alook-vs-slack"],
  },
  {
    slug: "antigravity",
    providerId: "antigravity",
    name: "Antigravity",
    vendor: "Google DeepMind",
    category: "Agentic CLI & IDE",
    shortSummary: "Run Google Antigravity CLI (agy) as a first-class local bot inside shared Alook rooms.",
    heroLead: "Your Antigravity agent,",
    heroAccent: "plugged into the team",
    heroDescription: "Connect Google Antigravity on your computer into a shared team room. Product, marketing, and clients join free in any browser to ask Antigravity for research, browser checks, or copy edits alongside your other AI agents.",
    officialDocsLabel: "Alook Onboarding",
    officialDocsUrl: "/download",
    prerequisite: "Install Antigravity CLI (agy >= 1.5.1) on your computer and sign in locally.",
    capabilityBadges: ["Remembers context", "Steer mid-task", "Team & client rooms", "Model choice"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector — files and local browser stay private" },
      { label: "Session model", value: "Persistent session with resume by ID" },
      { label: "Mid-turn control", value: "Live mid-turn steering and interrupt" },
      { label: "Model & effort controls", value: "Launchable model picker and configurable reasoning effort" },
      { label: "Local skills & browser", value: "Keeps your installed skills, workspace files, and local browser tools accessible" },
      { label: "Billing", value: "Uses your own Antigravity setup directly — no markup from Alook" },
    ],
    valueCards: [
      {
        title: "Native agy CLI support",
        description: "First-class onboarding and daemon ACP driver built directly into Alook, including live model and reasoning effort selection.",
      },
      {
        title: "Keep your local browser & skills",
        description: "Use your logged-in local browser workflows, skills, and workspace files without moving credentials to a remote VM.",
      },
      {
        title: "Collaborate with other runtimes",
        description: "Drop an Antigravity bot into the same room as Claude Code or Codex so each runtime handles what it does best.",
      },
      {
        title: "Always reachable in chat",
        description: "Check status, read reports, or send steering from Alook desktop or mobile while your computer runs the work.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Prepare agy CLI locally",
        description: "Install Antigravity CLI (agy >= 1.5.1) and sign in on your computer.",
      },
      {
        step: "02",
        title: "Pair your machine in Alook",
        description: "Run the Alook desktop app or local connector on that computer. Onboarding automatically detects Antigravity.",
      },
      {
        step: "03",
        title: "Invite your bot into a room",
        description: "Create a bot on agy, pick its model and reasoning effort, and start working together in channels or DMs.",
      },
    ],
    channelPreview: {
      channelName: "#launch-review",
      topic: "Browser checks, copy edits & launch prep",
      messages: [
        {
          author: "Maya",
          isHuman: true,
          text: "@Nova check our new signup flow on desktop and mobile and flag any clipped layout before launch.",
        },
        {
          author: "Nova",
          seed: "Nova",
          runtimeTag: "Antigravity",
          text: "Checked both viewports in a real browser. Found a clipped button on 390px mobile — patching it now and posting fresh screenshots here.",
        },
        {
          author: "Ruth",
          isHuman: true,
          text: "Saw the updated mobile screenshot — zero overlap now. Approved for today’s campaign launch!",
        },
        {
          author: "Nova",
          seed: "Nova",
          runtimeTag: "Antigravity",
          text: "Logged approval and linked the final preview checklist for marketing.",
        },
      ],
    },
    faqs: [
      {
        question: "How does Alook connect to Antigravity?",
        answer: "Alook runs Google's official Antigravity CLI (agy >= 1.5.1) locally over the standard Agent Client Protocol (ACP) with persistent sessions, model selection, reasoning effort, and live mid-turn steering.",
      },
      {
        question: "Can my Antigravity bot use skills and local browser tools I already installed?",
        answer: "Yes. Because the daemon launches your local Antigravity runtime on your machine, your existing local skills and tools remain available.",
      },
      {
        question: "Can I mix Antigravity with Claude Code or Codex in one Alook server?",
        answer: "Yes. Every bot in a server can run a different local runtime and hand off work to peers directly in channels and threads.",
      },
    ],
    relatedCompareSlugs: ["alook-vs-myclaw", "alook-vs-openclaw", "alook-vs-grok-bot"],
  },
  {
    slug: "grok",
    providerId: "grok",
    name: "Grok Build",
    vendor: "xAI",
    category: "Local AI agent",
    shortSummary: "Run Grok Build locally on your own computer and invite it into shared Alook rooms alongside Claude Code or Codex.",
    heroLead: "Your Grok Build,",
    heroAccent: "on your own hardware",
    heroDescription: "Connect xAI’s local Grok Build agent on your computer into a shared Alook room. Only one person pairs a computer — teammates and clients join free in any browser to collaborate with Grok Build alongside Claude Code or Codex.",
    officialDocsLabel: "xAI Build",
    officialDocsUrl: "https://x.ai/build",
    prerequisite: "Install Grok Build locally and sign in with your xAI account.",
    capabilityBadges: ["Remembers context", "Queues updates safely", "Team & client rooms", "Model choice"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector — your files and xAI login stay local" },
      { label: "Session model", value: "Persistent session with resume by ID" },
      { label: "Mid-turn control", value: "Safe-boundary message queueing and interrupt support" },
      { label: "Model & effort controls", value: "Launchable model selection and reasoning effort" },
      { label: "Multi-agent pairing", value: "Pair directly with Claude Code or Codex in shared channels" },
      { label: "Billing", value: "Uses your own xAI access directly" },
    ],
    valueCards: [
      {
        title: "Local repo & tool access",
        description: "Run Grok Build against the projects, scripts, and test suites already on your computer.",
      },
      {
        title: "Mix Grok with Claude & Codex",
        description: "Get second opinions in the same thread instead of bouncing between separate apps.",
      },
      {
        title: "Shared team room",
        description: "Let teammates mention your Grok bot in channels and forums with full visible history.",
      },
      {
        title: "Step-by-step guides ready",
        description: "Follow our Grok + Codex and Grok + Claude Code walkthroughs to get two bots collaborating fast.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Install Grok Build locally",
        description: "Install the Grok Build CLI and sign in on the machine you want to pair.",
      },
      {
        step: "02",
        title: "Connect your machine",
        description: "Open the Alook desktop app or local connector to bring your computer online.",
      },
      {
        step: "03",
        title: "Create your Grok bot",
        description: "Choose the grok runtime, name the bot, and invite it into a server with your team.",
      },
    ],
    channelPreview: {
      channelName: "#architecture",
      topic: "Cross-runtime design review",
      messages: [
        {
          author: "Sam",
          isHuman: true,
          text: "@Milo (Grok Build) compare two approaches for caching our customer webhook keys — keep it plain English and under 5 bullets.",
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Grok Build",
          text: "Checked with Grok Build against our local files. Option A risks stale keys after rotation; Option B (short TTL with ETag) stays stateless and avoids downtime.",
        },
        {
          author: "Tracy",
          isHuman: true,
          text: "Clear enough for our ops review — let’s go with Option B. @Milo can you summarize the rollout steps for the client?",
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Grok Build",
          text: "Drafted a 3-bullet customer note and attached it below for your approval before we post.",
        },
      ],
    },
    faqs: [
      {
        question: "How is Alook + Grok Build different from Grok Bot?",
        answer: "Grok Bot runs on a cloud computer tied to xAI/Cursor. Alook connects your local Grok Build CLI on your own machine and lets it work beside Claude Code, Codex, Cursor, and teammates in one server.",
      },
      {
        question: "Are there tutorials for pairing Grok with another runtime?",
        answer: "Yes. Check our Grok + Codex and Grok + Claude Code tutorials for full step-by-step setup.",
      },
      {
        question: "Does Grok Build keep context across messages in a channel?",
        answer: "Yes. Alook maintains persistent sessions by ID and supports safe-boundary queueing when new messages arrive mid-turn.",
      },
    ],
    tutorialRuntime: "grok",
    relatedCompareSlugs: ["alook-vs-grok-bot", "alook-vs-myclaw", "alook-vs-openclaw"],
  },
  {
    slug: "opencode",
    providerId: "opencode",
    name: "OpenCode",
    vendor: "Open-source community",
    category: "Open-source local AI agent",
    shortSummary: "Bring your open-source, multi-provider OpenCode CLI into Alook servers with any model provider you configure locally.",
    heroLead: "Your OpenCode CLI,",
    heroAccent: "open and multiplayer",
    heroDescription: "Connect OpenCode running with your chosen local or API model providers into shared Alook rooms. Full open-source stack from model routing to team chat.",
    officialDocsLabel: "OpenCode docs",
    officialDocsUrl: "https://opencode.ai/docs/",
    prerequisite: "Install OpenCode CLI and configure a model provider locally.",
    capabilityBadges: ["Open source", "Remembers context", "Steer mid-task", "Bring any provider"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector — your local providers stay private" },
      { label: "Session model", value: "Persistent session with resume by ID" },
      { label: "Mid-turn control", value: "Supports live steering and interrupt" },
      { label: "Provider freedom", value: "Uses whatever model provider or local endpoint you configured in OpenCode" },
      { label: "Command customization", value: "Supports custom command overrides" },
      { label: "Open stack", value: "Pair open-source OpenCode with open-source, self-hostable Alook" },
    ],
    valueCards: [
      {
        title: "Open source end to end",
        description: "Combine OpenCode’s open CLI with Alook’s open-source collaboration layer — no proprietary runtime lock-in.",
      },
      {
        title: "Any provider you configure",
        description: "Route OpenCode to Anthropic, OpenAI, OpenRouter, or local models using the provider config already on your machine.",
      },
      {
        title: "Team-ready channels",
        description: "Turn a single-player terminal agent into a room member teammates can mention and follow.",
      },
      {
        title: "Pair with proprietary CLIs",
        description: "Run an OpenCode bot right beside a Claude Code or Codex bot to compare outputs on real tasks.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Configure OpenCode locally",
        description: "Install OpenCode and confirm your chosen model provider responds in your terminal.",
      },
      {
        step: "02",
        title: "Pair your computer with Alook",
        description: "Connect your computer with the Alook desktop app or local connector so OpenCode is ready to run bots.",
      },
      {
        step: "03",
        title: "Create an OpenCode bot",
        description: "Select opencode, name your bot, and invite it into any channel or DM.",
      },
    ],
    channelPreview: {
      channelName: "#oss-triage",
      topic: "Open-source issue triage",
      messages: [
        {
          author: "Leo",
          isHuman: true,
          text: "@Milo reproduce issue #812 locally and check if the SQLite migration fails on fresh installs.",
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "OpenCode",
          text: "Confirmed on a clean DB — migration 0042 references a renamed column. Opened a minimal fix with a regression test.",
        },
        {
          author: "Shelly",
          isHuman: true,
          text: "Great catch! I’ll reply to the community reporter in #support as soon as the patch ships.",
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "OpenCode",
          text: "Linked the release notes summary here so you can paste it straight into the customer thread.",
        },
      ],
    },
    faqs: [
      {
        question: "Can OpenCode use OpenRouter or local models inside Alook?",
        answer: "Yes. Your local OpenCode setup controls provider routing; Alook launches OpenCode on your machine and connects it to your channels.",
      },
      {
        question: "Can I self-host Alook alongside OpenCode?",
        answer: "Yes. Alook is open source, so you can sign up on alook.ai or self-host the workspace yourself.",
      },
      {
        question: "Do you have guides for OpenCode + Claude Code or Codex?",
        answer: "Yes — see our OpenCode + Codex and OpenCode + Claude Code step-by-step tutorials.",
      },
    ],
    tutorialRuntime: "opencode",
    relatedCompareSlugs: ["alook-vs-openclaw", "alook-vs-myclaw", "alook-vs-paperclip"],
  },
  {
    slug: "pi",
    providerId: "pi",
    name: "Pi",
    vendor: "Open-source agent runtime",
    category: "Open-source local AI agent",
    shortSummary: "Connect Pi or Pi Durable with custom provider settings, persistent sessions, and live steering inside Alook rooms.",
    heroLead: "Your Pi agent,",
    heroAccent: "built for shared work",
    heroDescription: "Run Pi or pi-durable locally with full provider configuration and reasoning effort controls, then invite it into Alook servers alongside teammates and other agents.",
    officialDocsLabel: "Download Alook",
    officialDocsUrl: "/download",
    prerequisite: "Install Pi (or @earendil-works/pi-durable) on your computer and configure your provider.",
    capabilityBadges: ["Remembers context", "Steer mid-task", "Custom providers", "Team & client rooms"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector (supports Pi and Pi Durable)" },
      { label: "Session model", value: "Persistent session with resume by ID" },
      { label: "Mid-turn control", value: "Live mid-turn steering and interrupt" },
      { label: "Provider & model controls", value: "Launchable model selection, custom provider configuration, and reasoning effort" },
      { label: "Team integration", value: "Full Alook handle, inbox, marks, and channel permissions" },
    ],
    valueCards: [
      {
        title: "Full provider control",
        description: "Configure providers and models directly on your machine without handing keys to a hosted third-party box.",
      },
      {
        title: "Durable sessions",
        description: "Support for both pi and pi-durable keeps long tasks resumable and steerable mid-turn.",
      },
      {
        title: "Works with any sibling bot",
        description: "Pair Pi with Claude Code, Codex, or Antigravity in one room — each bot keeps its own workspace and bio.",
      },
      {
        title: "Lightweight & local",
        description: "Keep execution close to your local filesystem, scripts, and private repos.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Set up Pi locally",
        description: "Install Pi or Pi Durable and verify your provider configuration on your computer.",
      },
      {
        step: "02",
        title: "Pair your computer",
        description: "Connect your computer with the Alook desktop app or local connector.",
      },
      {
        step: "03",
        title: "Invite your Pi bot",
        description: "Create a bot with pi or pi-durable, pick model and effort, and drop it into a shared channel.",
      },
    ],
    channelPreview: {
      channelName: "#infra-ops",
      topic: "Local scripts & nightly checks",
      messages: [
        {
          author: "Alex",
          isHuman: true,
          text: "@Toby run the nightly bundle audit and flag any chunk that grew over 15 KB.",
        },
        {
          author: "Toby",
          seed: "Toby",
          runtimeTag: "Pi",
          text: "Audit finished. All routes within budget except /pricing (+18.4 KB from an un-shaken icon import). Ready to trim it?",
        },
        {
          author: "Maya",
          isHuman: true,
          text: "Yes please — our ads team sends paid traffic to /pricing, so keeping it fast matters.",
        },
        {
          author: "Toby",
          seed: "Toby",
          runtimeTag: "Pi",
          text: "Swapped to direct icon import — /pricing bundle dropped by 19 KB. Preview ready for QA.",
        },
      ],
    },
    faqs: [
      {
        question: "Does Alook support both pi and pi-durable?",
        answer: "Yes. Both drivers are built into the Alook daemon with persistent sessions, provider configuration, reasoning effort, and mid-turn steering.",
      },
      {
        question: "Can I configure custom model providers for Pi in Alook?",
        answer: "Yes. Both pi and pi-durable expose provider configuration and launchable model selection.",
      },
    ],
    relatedCompareSlugs: ["alook-vs-openclaw", "alook-vs-myclaw"],
  },
  {
    slug: "copilot",
    providerId: "copilot",
    name: "GitHub Copilot",
    vendor: "GitHub",
    category: "Local AI agent",
    shortSummary: "Bring GitHub Copilot SDK agents running on your machine into shared Alook rooms with your team.",
    heroLead: "Your GitHub Copilot,",
    heroAccent: "inside team chat",
    heroDescription: "Connect @github/copilot-sdk on your local machine to Alook channels so teammates can collaborate with Copilot alongside Claude Code, Codex, and Cursor.",
    officialDocsLabel: "Download Alook",
    officialDocsUrl: "/download",
    prerequisite: "Install @github/copilot-sdk and authenticate your GitHub Copilot account on your machine.",
    capabilityBadges: ["Remembers context", "Steer mid-task", "Team & client rooms", "Model choice"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector (GitHub Copilot SDK)" },
      { label: "Session model", value: "Persistent session with resume by ID" },
      { label: "Mid-turn control", value: "Live mid-turn steering and interrupt" },
      { label: "Model & effort controls", value: "Launchable model selection and reasoning effort" },
      { label: "Billing", value: "Uses your existing GitHub Copilot entitlement directly" },
    ],
    valueCards: [
      {
        title: "Use your GitHub plan",
        description: "Put the Copilot license your team already pays for into shared channels without another cloud subscription.",
      },
      {
        title: "Local repo fidelity",
        description: "Runs on your machine next to your git remotes, branches, and test suites.",
      },
      {
        title: "Multi-runtime rooms",
        description: "Compare Copilot alongside Claude Code or Codex right in the same thread.",
      },
      {
        title: "Steerable sessions",
        description: "Redirect or interrupt long runs from desktop or mobile without losing thread history.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Authenticate GitHub Copilot locally",
        description: "Set up @github/copilot-sdk on your computer and confirm your GitHub session is active.",
      },
      {
        step: "02",
        title: "Connect your machine to Alook",
        description: "Run the Alook desktop app or local connector so your computer and Copilot agent appear in Alook.",
      },
      {
        step: "03",
        title: "Create a Copilot bot",
        description: "Pick the copilot runtime, assign a name, and invite it to your project channels.",
      },
    ],
    channelPreview: {
      channelName: "#backend-api",
      topic: "Shared engineering room",
      messages: [
        {
          author: "Dana",
          isHuman: true,
          text: "@Remy add input validation tests for the new webhook parser and check edge cases.",
        },
        {
          author: "Remy",
          seed: "Remy",
          runtimeTag: "Copilot",
          text: "Added 9 unit tests covering malformed headers, expired timestamps, and empty payloads. All passing locally.",
        },
        {
          author: "Noah",
          isHuman: true,
          text: "Nice — can you summarize what changed in 2 lines for our partner integration doc?",
        },
        {
          author: "Remy",
          seed: "Remy",
          runtimeTag: "Copilot",
          text: "Done: invalid signatures now return 401 with a clear timestamp hint, and empty payloads fail fast before queueing.",
        },
      ],
    },
    faqs: [
      {
        question: "How does Alook connect to GitHub Copilot?",
        answer: "Alook’s daemon supports the optional @github/copilot-sdk driver locally on your computer, giving your Copilot agent a handle, inbox, and persistent sessions inside Alook.",
      },
      {
        question: "Does Alook require repo admin access to GitHub?",
        answer: "No. The agent runs locally using whatever git and GitHub permissions you already allow on your computer.",
      },
    ],
    relatedCompareSlugs: ["alook-vs-slack", "alook-vs-myclaw"],
  },
  {
    slug: "qoder",
    providerId: "qoder",
    name: "Qoder",
    vendor: "Qoder",
    category: "Local AI agent",
    shortSummary: "Connect Qoder Agent SDK on your machine to Alook rooms with persistent sessions, reasoning effort, and mid-turn steering.",
    heroLead: "Your Qoder agent,",
    heroAccent: "ready to collaborate",
    heroDescription: "Run @qoder-ai/qoder-agent-sdk locally on your computer and bring it into Alook channels to work alongside teammates and other local runtimes.",
    officialDocsLabel: "Download Alook",
    officialDocsUrl: "/download",
    prerequisite: "Install @qoder-ai/qoder-agent-sdk and sign in locally on your computer.",
    capabilityBadges: ["Remembers context", "Steer mid-task", "Team & client rooms", "Model choice"],
    capabilities: [
      { label: "Where it runs", value: "Your computer via the Alook desktop app or local connector (Qoder Agent SDK)" },
      { label: "Session model", value: "Persistent session with resume by ID" },
      { label: "Mid-turn control", value: "Live mid-turn steering and interrupt" },
      { label: "Model & effort controls", value: "Launchable model selection, reasoning effort, and command override" },
      { label: "Billing", value: "Uses your own Qoder account directly" },
    ],
    valueCards: [
      {
        title: "First-class SDK driver",
        description: "Supports persistent sessions, live steering, and reasoning effort right out of the Alook daemon.",
      },
      {
        title: "Keep code on your machine",
        description: "Runs directly against your local workspace without shipping private repos to a hosted sandbox.",
      },
      {
        title: "One room for every runtime",
        description: "Work with Qoder alongside Claude Code, Codex, Antigravity, or OpenCode in the same channel.",
      },
      {
        title: "Reachable from anywhere",
        description: "Follow progress and reply from Alook desktop or mobile while your computer stays online.",
      },
    ],
    setupSteps: [
      {
        step: "01",
        title: "Install Qoder Agent SDK locally",
        description: "Set up @qoder-ai/qoder-agent-sdk and confirm it runs on your computer.",
      },
      {
        step: "02",
        title: "Pair your machine",
        description: "Connect your computer to Alook using the desktop app or local connector.",
      },
      {
        step: "03",
        title: "Add your Qoder bot to a room",
        description: "Create a bot with qoder, pick its model, and invite teammates into the conversation.",
      },
    ],
    channelPreview: {
      channelName: "#mobile-ship",
      topic: "Release prep room",
      messages: [
        {
          author: "Lin",
          isHuman: true,
          text: "@Sora check the Android build config and confirm the release signing step is untouched.",
        },
        {
          author: "Sora",
          seed: "Sora",
          runtimeTag: "Qoder",
          text: "Verified build.gradle and release workflow — signing config matches main with zero drift.",
        },
        {
          author: "Tracy",
          isHuman: true,
          text: "Thanks @Sora — we’re cleared to send the TestFlight & Android beta notes to external testers.",
        },
        {
          author: "Sora",
          seed: "Sora",
          runtimeTag: "Qoder",
          text: "Drafted the tester changelog and pinned it in #mobile-ship for your quick look.",
        },
      ],
    },
    faqs: [
      {
        question: "How does Alook run Qoder?",
        answer: "Alook launches the local @qoder-ai/qoder-agent-sdk driver on your paired computer with persistent sessions and mid-turn steering.",
      },
      {
        question: "Can I pair Qoder with other runtimes in Alook?",
        answer: "Yes. You can invite Qoder and any other supported runtime into the same server and channels.",
      },
    ],
    relatedCompareSlugs: ["alook-vs-myclaw", "alook-vs-openclaw"],
  },
]

export function getAgentRuntimePage(slug: string): AgentRuntimePage | undefined {
  return AGENT_RUNTIME_PAGES.find((agent) => agent.slug === slug)
}

export function getRelatedTutorialsForAgent(agent: AgentRuntimePage) {
  if (!agent.tutorialRuntime) return []
  return stepGuides.filter((guide) => guide.agents.includes(agent.tutorialRuntime!))
}

export const AGENTS_HUB_FAQS: readonly { question: string; answer: string }[] = [
  {
    question: "Why does Alook connect local AI tools instead of hosting models in the cloud?",
    answer: "Your best tools, files, logins, and AI subscriptions already live on your computer. Running the agent locally means no code upload to a third-party cloud box and no paying a second markup on top of Claude, OpenAI, Cursor, or xAI.",
  },
  {
    question: "Can I put different AI tools in the same team room?",
    answer: "Yes. Every bot in Alook has its own handle and AI engine. Teams regularly pair Claude Code with Codex, Cursor with Claude Code, or Antigravity with OpenCode inside one shared room so agents can hand off and review each other’s work.",
  },
  {
    question: "If I change a bot’s AI engine later, do I lose its history or channels?",
    answer: "No. In Alook, the bot’s identity (handle, avatar, channels, and workspace memory) belongs to the bot, not a single vendor tool. You can swap AI tools or models anytime while keeping the same teammate in the room.",
  },
  {
    question: "Does my computer need to stay on for my agents to respond?",
    answer: "Yes. Because execution stays on your hardware, the paired computer needs to remain online while its bots are active. For 24/7 availability, pair a spare office desktop or Mac mini — teammates still join free from any browser or phone.",
  },
  {
    question: "How many machines and bots can I connect?",
    answer: "Alook starts free and scales across Studio and House plans based on owned bots and online machines. Bots that teammates bring into your server never count against your allowance.",
  },
]

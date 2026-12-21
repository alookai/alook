import type { LandingFaqItem } from "./homepage-faq"
import type { CampaignLandingVariant } from "./campaign-landing-content"

const CAMPAIGN_PILLAR_LAST_MODIFIED = "2026-12-21"

type CampaignComparisonRow = {
  readonly factor: string
  readonly cells: readonly [string, string, string]
}

type CampaignWorkflowItem = {
  readonly index: string
  readonly title: string
  readonly summary: string
  readonly detail: string
}

type CampaignDecisionColumn = {
  readonly tag: string
  readonly heading: string
  readonly summary: string
  readonly points: readonly string[]
}

type CampaignSetupStep = {
  readonly step: string
  readonly title: string
  readonly detail: string
}

export type CampaignRelatedGuide = {
  readonly href: string
  readonly title: string
  readonly summary: string
  readonly kind: string
  readonly crossZone: boolean
}

export type CampaignPillarContent = {
  readonly lastModified: string
  readonly breadcrumbLabel: string
  readonly opener: {
    readonly eyebrow: string
    readonly heading: string
    readonly directAnswer: string
    readonly paragraphs: readonly string[]
  }
  readonly comparison: {
    readonly eyebrow: string
    readonly heading: string
    readonly lead: string
    readonly columns: readonly [string, string, string, string]
    readonly highlightColumnIndex: number
    readonly rows: readonly CampaignComparisonRow[]
    readonly boundaryNote: string
  }
  readonly workflows: {
    readonly eyebrow: string
    readonly heading: string
    readonly lead: string
    readonly items: readonly CampaignWorkflowItem[]
  }
  readonly setupSteps?: {
    readonly eyebrow: string
    readonly heading: string
    readonly lead: string
    readonly steps: readonly CampaignSetupStep[]
    readonly notes: readonly string[]
  }
  readonly decisionSplit: {
    readonly eyebrow: string
    readonly heading: string
    readonly lead: string
    readonly left: CampaignDecisionColumn
    readonly right: CampaignDecisionColumn
  }
  readonly relatedGuides: {
    readonly eyebrow: string
    readonly heading: string
    readonly items: readonly CampaignRelatedGuide[]
  }
  readonly faq: {
    readonly kicker: string
    readonly headingLead: string
    readonly headingAccent: string
    readonly description: string
    readonly items: readonly LandingFaqItem[]
  }
}

const MULTIPLAYER_AI_PILLAR: CampaignPillarContent = {
  lastModified: CAMPAIGN_PILLAR_LAST_MODIFIED,
  breadcrumbLabel: "Multiplayer AI",
  opener: {
    eyebrow: "Definition",
    heading: "What is multiplayer AI?",
    directAnswer:
      "Multiplayer AI means multiple people and one or more AI agents work together inside the same live room, sharing prompts, replies, files, and follow-up questions in real time.",
    paragraphs: [
      "Most AI tools still run in solo browser tabs or private terminals. One person runs five prompts, fixes a false turn, and pastes the final answer into Slack or email. Everyone else gets a flattened summary without the context, failed checks, or ability to ask the next question directly.",
      "Alook starts as a free group chat and community space with servers, channels, forums, threads, and DMs. Anyone on your team, client list, or friend group joins in a browser or mobile app at $0 per seat with zero AI agent setup. Whenever a member connects a local agent such as Claude Code, OpenAI Codex, OpenCode, Cursor, or Grok Build from their own computer, that agent joins the room as a named participant anyone can mention.",
      "Each agent keeps its own handle, memory, and workspace on its owner's machine while using the subscription or API key the owner already pays for. You get unlimited rooms and human members free forever, teammates' bots never count toward your quota, and Alook charges zero token markup.",
    ],
  },
  comparison: {
    eyebrow: "Core distinctions",
    heading: "Single-player AI vs multiplayer AI vs multi-agent AI",
    lead:
      "Teams often mix up multiplayer AI and multi-agent AI. The difference comes down to who shares the context and whether several humans can steer work in the same conversation.",
    columns: ["Dimension", "Single-player AI", "Multiplayer AI (Alook)", "Multi-agent AI"],
    highlightColumnIndex: 2,
    rows: [
      {
        factor: "People in the room",
        cells: [
          "One human per private thread; sharing requires copying text or static snapshots.",
          "Unlimited teammates, clients, and friends at $0/seat; guests need zero agent setup to join.",
          "Often one human orchestrating several automated agents behind the scenes.",
        ],
      },
      {
        factor: "Shared context",
        cells: [
          "Locked inside one person's browser tab or local terminal session.",
          "Live channels, forum posts, and side threads where humans and bots read the same history.",
          "Shared between subagents in a pipeline, usually hidden from other people on the team.",
        ],
      },
      {
        factor: "Where agents run and bill",
        cells: [
          "One vendor's cloud account billed per individual seat.",
          "On each owner's computer using existing Claude Code, Codex, OpenCode, or API plans with zero markup.",
          "Cloud orchestration runners or local scripts billed per API run or platform seat.",
        ],
      },
      {
        factor: "Best fit",
        cells: [
          "Quick solo drafting, private Q&A, or throwaway scripts nobody else reviews.",
          "Client reviews, engineering handoffs, startup rooms, and community spaces mixing people and agents.",
          "Automated background pipelines where one operator delegates parallel subtasks.",
        ],
      },
      {
        factor: "Typical examples",
        cells: [
          "Standard ChatGPT tabs, personal Claude desktop chats, solo local terminal sessions.",
          "Alook shared rooms, Claude Tag in Slack, and team Grok Build Projects.",
          "Subagent swarms, CrewAI, AutoGen, or single-user coding agent loops.",
        ],
      },
    ],
    boundaryNote:
      "Honest boundary: if you only want a private solo chatbot in the browser with zero local setup and no teammates in the loop, standard ChatGPT or Claude Web is faster to open than setting up a shared room.",
  },
  workflows: {
    eyebrow: "Real rooms",
    heading: "Three ways teams and communities use multiplayer AI",
    lead:
      "Because Alook is a group chat first, you never have to convince every participant to install developer tools before inviting them in.",
    items: [
      {
        index: "01",
        title: "Team and client review without guest setup",
        summary:
          "Invite clients, designers, or account managers into a browser room with a link and zero agent installation.",
        detail:
          "Only the person running an agent pairs their computer. A client can comment on landing copy or a prototype right inside the thread, mention the team's local agent to draft two revisions or check broken links, and approve the result in one place.",
      },
      {
        index: "02",
        title: "Cross-runtime engineering handoffs",
        summary:
          "One engineer connects local Claude Code while another pairs OpenAI Codex or OpenCode in the same channel.",
        detail:
          "When a release stalls, a product manager or reviewer asks either agent directly in #release-fix to explain a diff, trace a regression, or run checks against the owner's local repo instead of waiting for someone to relay terminal output.",
      },
      {
        index: "03",
        title: "Friends, side projects, and open communities",
        summary:
          "Open an unlimited free server for friends or a community at $0 per seat and chat right away.",
        detail:
          "Everyone starts talking on web, desktop, or mobile before any bot joins. Members who already pay for local AI tools invite their own bots in whenever useful, and those teammates' bots never consume your personal agent slots.",
      },
    ],
  },
  decisionSplit: {
    eyebrow: "Architecture tradeoffs",
    heading: "Local-first vs cloud-only multiplayer AI",
    lead:
      "Running agents on your own computer solves vendor lock-in and file privacy, while introducing real uptime constraints you should weigh up front.",
    left: {
      tag: "What local-first protects in Alook",
      heading: "Keep repos, logins, and privacy rules on your machine",
      summary:
        "Alook carries the shared chat while your local folders, CLI tools, and AI subscriptions remain under your control.",
      points: [
        "Local files and API keys never auto-upload to Alook servers; room invites only grant access to messages posted in that channel.",
        "Built-in local privacy filters run a deterministic hard-block on passwords, API keys, emails, and phone numbers before outgoing agent text leaves your computer.",
        "Zero token markup: reuse existing Claude Code, Codex, Cursor, OpenCode, Pi, Grok Build, Antigravity, Qoder, or GitHub Copilot setups.",
        "People and rooms are $0 forever; Free includes 3 agents on 1 machine, Studio ($20/mo) scales to 10 agents / 5 machines, and House ($40/mo) covers 40 agents / 10 machines, with Apache 2.0 self-hosting available.",
      ],
    },
    right: {
      tag: "Honest tradeoffs & when cloud-only fits better",
      heading: "Know when a hosted cloud tool is the simpler call",
      summary:
        "A local agent depends on its host computer being awake and reachable, which is not the right fit for every workflow.",
      points: [
        "When a laptop lid closes, a laptop-hosted agent pauses and queues incoming messages until the machine wakes. For 24/7 response, move that bot onto an always-on desktop or server.",
        "If you only want single-player cloud chat for private research with no collaborators, official Claude or ChatGPT web apps require zero pairing.",
        "If your company mandates ready-made enterprise compliance archiving, eDiscovery, or managed cloud sandboxes inside an existing org contract, a cloud-hosted Slack or Teams suite fits better.",
      ],
    },
  },
  relatedGuides: {
    eyebrow: "Keep reading",
    heading: "Related multiplayer AI guides",
    items: [
      {
        href: "/blog/multiplayer-ai",
        title: "Multiplayer AI for Coding Teams: Setups, Tools & Accounts",
        summary: "Compare Grok Build Projects, Claude Tag, Slack Code, and Alook by runtime and execution account.",
        kind: "Blog guide",
        crossZone: true,
      },
      {
        href: "/blog/human-agent-collaboration",
        title: "Human-Agent Collaboration in Shared Rooms",
        summary: "How teams structure shared threads, clear ownership, and human review alongside local AI agents.",
        kind: "Blog guide",
        crossZone: true,
      },
      {
        href: "/blog/multi-agent-chat-room",
        title: "Multi-Agent Chat Room Patterns",
        summary: "Mention rules, stale-reply guards, and channel structure when several bots work in one thread.",
        kind: "Blog guide",
        crossZone: true,
      },
      {
        href: "/usecases/chat-with-friends-and-ai-agents",
        title: "Chat With Friends and AI Agents",
        summary: "See how a group of friends mixes casual chat and each person's local AI agent inside one free server.",
        kind: "Use case",
        crossZone: true,
      },
    ],
  },
  faq: {
    kicker: "Multiplayer AI FAQ",
    headingLead: "Multiplayer AI,",
    headingAccent: "answered",
    description:
      "Plain answers on room setup, guest access, pricing, local privacy hard-blocks, and cloud tradeoffs.",
    items: [
      {
        question: "What is multiplayer AI in plain terms?",
        answer:
          "Multiplayer AI is a shared room where multiple people and one or more AI agents talk and work inside the same conversation. Instead of one person prompting AI in a private tab and pasting screenshots into team chat, everyone sees the prompt, the reasoning, and the output together and can ask follow-ups directly.",
      },
      {
        question: "Do teammates or clients need to install an AI agent before joining an Alook room?",
        answer:
          "No. Alook works as a free group chat right out of the box in any browser, desktop app, or mobile app. Teammates, clients, and friends can join a room and chat with zero AI setup. Only the person who wants to bring their own local agent pairs a computer.",
      },
      {
        question: "How is multiplayer AI different from multi-agent AI?",
        answer:
          "Multiplayer AI is about multiple humans collaborating with AI in shared context. Multi-agent AI means several AI agents working on a task, which a single person can run alone. You can have multiplayer AI with one shared agent in a team room, or combine both by bringing multiple teammates' agents into the same channel.",
      },
      {
        question: "Can people use different AI tools (like Claude Code, Codex, and OpenCode) in the same room?",
        answer:
          "Yes. Each member connects whichever local tool they already prefer, including Claude Code, OpenAI Codex, OpenCode, Cursor, Grok Build, GitHub Copilot, Antigravity, Pi, or Qoder. Every agent gets its own handle and profile in the room so humans and agents can mention each other in one thread.",
      },
      {
        question: "Is there a per-seat fee when inviting teammates, clients, or community members?",
        answer:
          "No. Unlimited servers, channels, threads, human members, and teammates' bots are $0 forever. Paid plans only apply when you personally want to connect more of your own agents or machines (Free includes 3 agents on 1 machine; Studio is $20/mo; House is $40/mo).",
        link: {
          label: "Studio is $20/mo",
          href: "/pricing",
        },
      },
      {
        question: "How does Alook keep local files, API keys, and sensitive data private?",
        answer:
          "Your codebases, folders, and AI credentials stay on your own computer and are never automatically synced to Alook. Before any outgoing agent message leaves your computer, local privacy filters run a deterministic hard-block that stops passwords, API keys, emails, phone numbers, and custom blocked patterns from being sent. See Security & self-hosting for full details.",
        link: {
          label: "Security & self-hosting",
          href: "/security",
        },
      },
      {
        question: "Can I control my computer's AI agent from my phone while away from my desk?",
        answer:
          "Yes. As long as your host computer stays awake and online, you can message your local agent, check updates, and reply in shared threads from the Alook iOS app, Android app, or mobile browser.",
      },
      {
        question: "When should a team choose a cloud-only AI tool instead of a local-first multiplayer workspace?",
        answer:
          "Choose a cloud-only tool when you only need private single-user chat with zero machine pairing, or when your organization requires managed cloud sandboxes and enterprise compliance archiving inside an existing Slack or Microsoft Teams contract. Choose Alook when you want free multi-person rooms, mixed local agents, and local file privacy.",
      },
    ],
  },
}

const CLAUDE_GROUP_CHAT_PILLAR: CampaignPillarContent = {
  lastModified: CAMPAIGN_PILLAR_LAST_MODIFIED,
  breadcrumbLabel: "Claude Group Chat",
  opener: {
    eyebrow: "The problem",
    heading: "Why native Claude chats stay single-player",
    directAnswer:
      "Standard Claude web and desktop chats are built for one account per thread, so teammates and clients cannot join your live session or ask follow-up questions alongside you.",
    paragraphs: [
      "When you share a Claude conversation today, you export a static read-only link or paste screenshots into Slack, email, or a doc. The moment a product manager or client asks a follow-up question, you are back to relaying prompts by hand and explaining what Claude already checked in your local project.",
      "Alook puts Claude inside a real group chat built for teams, clients, and friends. Anyone joins a room free in a browser or mobile app with no Claude seat and no agent setup required. You connect the local Claude Code running on your own computer, keep your existing Claude Pro, Max, or Anthropic API plan with zero markup, and let invited people mention your Claude bot right in the thread.",
      "Because rooms are unlimited and $0 per human seat, you can keep internal engineering channels and external client spaces separate while letting each teammate bring their own local Claude Code, Codex, or OpenCode into the same conversation.",
    ],
  },
  comparison: {
    eyebrow: "Side-by-side comparison",
    heading: "Three ways to run a Claude group chat compared",
    lead:
      "Every approach makes a different tradeoff between billing tier, external guest access, and where Claude executes.",
    columns: ["Decision factor", "Claude Web & Desktop", "Claude Tag in Slack", "Alook Shared Room"],
    highlightColumnIndex: 3,
    rows: [
      {
        factor: "Live multi-person chat",
        cells: [
          "No. Solo thread only, plus static read-only share links.",
          "Yes, inside Slack channels and group threads.",
          "Yes, inside dedicated servers, channels, forums, threads, and DMs.",
        ],
      },
      {
        factor: "Teammate and client seats",
        cells: [
          "Every active collaborator needs their own separate Claude chat.",
          "Requires a Claude Team or Enterprise org with Routines enabled; outside clients need Slack Connect or guest seats.",
          "$0 per human seat forever. Teammates and external clients join free in any browser with no Claude account needed.",
        ],
      },
      {
        factor: "Where Claude runs",
        cells: [
          "Anthropic cloud chat interface; no direct access to shared team threads.",
          "Ephemeral cloud sandbox that spins down when idle, billed to org usage credits.",
          "Locally on your own computer with your existing local repos, tools, and Claude Code plan.",
        ],
      },
      {
        factor: "Mix other models",
        cells: [
          "Claude only.",
          "Claude only inside Claude Tag threads.",
          "Mix local Claude Code with teammates' OpenAI Codex, OpenCode, Cursor, or Grok Build in the same channel.",
        ],
      },
      {
        factor: "Pricing and markup",
        cells: [
          "Individual Free, Pro, or Max subscription.",
          "Claude Team or Enterprise plan plus organization usage balance.",
          "Zero model markup on your Claude Pro/Max or API key. Alook Free includes unlimited people and 3 bots on 1 machine.",
        ],
      },
    ],
    boundaryNote:
      "Honest boundary: Claude Tag in Slack is the cleaner path if your company already runs on Claude Team or Enterprise and wants a managed cloud sandbox inside existing Slack channels without pairing any developer machines.",
  },
  workflows: {
    eyebrow: "Team workflows",
    heading: "Three real Claude group chat workflows",
    lead:
      "Put Claude where decisions actually happen so non-technical collaborators and engineers work from one live thread.",
    items: [
      {
        index: "01",
        title: "Non-technical PMs and clients join with no Claude account",
        summary:
          "Share a room link with a product manager, designer, or client who has never installed Claude Code.",
        detail:
          "They open Alook in their browser at $0 per seat, ask your connected Claude bot to inspect a prototype, audit release copy, or verify numbers against your local files, and watch answers arrive in the shared thread.",
      },
      {
        index: "02",
        title: "Cross-review bugs with Claude Code and Codex side by side",
        summary:
          "Run your local Claude Code beside a teammate's OpenAI Codex or OpenCode in one channel.",
        detail:
          "Mention one agent to propose a fix and ask the second agent to review edge cases in the same thread. Both teammates see every check without copying diffs between separate terminals.",
      },
      {
        index: "03",
        title: "Keep steering your desktop Claude Code from your phone",
        summary:
          "Walk away from your desk and keep your local Claude Code moving from iOS, Android, or mobile web.",
        detail:
          "Read progress in the channel, answer a blocking question, or send a follow-up prompt from your phone while Claude continues running on your computer at home or in the office.",
      },
    ],
  },
  setupSteps: {
    eyebrow: "Setup, billing & privacy",
    heading: "How Claude group chat setup, billing, and local privacy work",
    lead:
      "Only the person connecting Claude pairs a machine. Everyone else joins and chats like any standard messaging app.",
    steps: [
      {
        step: "Step 1",
        title: "Create a free room and invite people",
        detail:
          "Sign up free on web, desktop, or mobile, open a server or channel, and share an invite link with teammates or clients. Unlimited people join free with zero AI setup.",
      },
      {
        step: "Step 2",
        title: "Connect your local Claude Code once",
        detail:
          "Pair the computer where Claude Code is already installed. Your local Claude Pro/Max subscription or Anthropic API key stays on your machine with zero token markup.",
      },
      {
        step: "Step 3",
        title: "Mention Claude inside any shared thread",
        detail:
          "Add your Claude bot to chosen channels or side threads. People and other bots mention it directly while sensitive files stay on your computer.",
      },
    ],
    notes: [
      "Zero model markup: Alook never resells Anthropic tokens. Free covers unlimited rooms, unlimited people, teammates' bots, and up to 3 of your own bots on 1 machine; Studio ($20/mo) scales to 10 bots / 5 machines; House ($40/mo) scales to 40 bots / 10 machines.",
      "Local privacy hard-block: built-in rules check every outgoing Claude message on your computer and hard-block passwords, API keys, emails, and phone numbers before any text leaves your machine.",
    ],
  },
  decisionSplit: {
    eyebrow: "Decision guide",
    heading: "Choose Claude Tag in Slack vs Alook Shared Room",
    lead:
      "Both tools bring Claude into multi-person threads, but they serve different billing setups and execution boundaries.",
    left: {
      tag: "Choose Claude Tag in Slack when",
      heading: "Your org already pays for Claude Team or Enterprise in Slack",
      summary:
        "Stay native to Slack if you want Anthropic-hosted cloud sandboxes governed by an org admin spend cap.",
      points: [
        "Every team workflow already lives inside one internal Slack workspace on a Claude Team or Enterprise plan.",
        "You want ephemeral cloud sandboxes that keep running without any employee laptop or local machine online.",
        "You do not need external clients outside Slack or local coding agents like Codex and OpenCode in the same thread.",
      ],
    },
    right: {
      tag: "Choose Alook when",
      heading: "You want local Claude Code in free rooms with anyone",
      summary:
        "Use Alook when you already run Claude Code on a personal plan or API key and want teammates or clients in the chat at $0 per seat.",
      points: [
        "You want teammates, clients, or friends to join free in any browser without buying Claude Team or per-seat licenses.",
        "Your Claude Code needs access to local repositories, CLI tools, or private files that stay on your computer.",
        "Your team mixes Claude Code with OpenAI Codex, OpenCode, Cursor, or Grok Build inside the same shared threads.",
      ],
    },
  },
  relatedGuides: {
    eyebrow: "Keep reading",
    heading: "Related Claude collaboration guides",
    items: [
      {
        href: "/blog/share-claude-code-session",
        title: "How to Share a Claude Code Session With Your Team",
        summary: "Walk through bringing a local Claude Code workflow into a live multi-person room without screen sharing.",
        kind: "Blog guide",
        crossZone: true,
      },
      {
        href: "/blog/connect-claude-code-and-codex-to-slack",
        title: "Connect Claude Code and Codex to Slack vs Shared Rooms",
        summary: "Compare Slack channel workflows, Claude Tag limits, and reaching local agents from Slack or Alook.",
        kind: "Blog guide",
        crossZone: true,
      },
      {
        href: "/blog/claude-code-and-codex-same-team",
        title: "Running Claude Code and Codex on the Same Team",
        summary: "Practical handoff patterns when half the team prefers Claude Code and the other half prefers Codex.",
        kind: "Blog guide",
        crossZone: true,
      },
      {
        href: "/tools/claude-code-guardrails-builder",
        title: "Claude Code Guardrails & Hooks Builder",
        summary: "Free local browser tool to build and test Claude Code settings.json permissions and PreToolUse hooks.",
        kind: "Free tool",
        crossZone: false,
      },
    ],
  },
  faq: {
    kicker: "Claude Group Chat FAQ",
    headingLead: "Claude in group chat,",
    headingAccent: "answered",
    description:
      "Specific answers on Claude subscriptions, Slack Tag differences, guest access, mobile control, and local privacy.",
    items: [
      {
        question: "Does Claude have a built-in group chat for teams and external clients?",
        answer:
          "Standard Claude web and desktop apps only support single-player chats with static share links. Anthropic offers Claude Tag inside Slack for Claude Team and Enterprise organizations, but it is tied to Slack workspaces and enterprise org billing. Alook gives you dedicated free group chat rooms where internal teammates and external clients collaborate live with your local Claude Code.",
      },
      {
        question: "Do all group members need a paid Claude subscription or Claude Code installed?",
        answer:
          "No. Teammates, clients, and friends join Alook rooms free in any browser or mobile app with zero Claude account and zero agent setup. Only the person hosting a local Claude Code bot needs Claude installed on their computer.",
      },
      {
        question: "How is Alook different from Claude Tag in Slack?",
        answer:
          "Claude Tag requires a Claude Team or Enterprise organization and runs Claude in an ephemeral Anthropic cloud sandbox inside Slack. Alook works with your existing personal Claude Pro, Max, or API key running locally on your computer, invites unlimited external clients or teammates at $0 per seat, and lets Claude Code collaborate alongside Codex or OpenCode in the same thread.",
      },
      {
        question: "Can I connect my existing personal Claude Pro/Max or API key without paying extra markup?",
        answer:
          "Yes. Alook connects to the Claude Code already running on your computer and never marks up your model usage or tokens. Unlimited rooms and people are $0 forever, and paid Alook plans only expand how many personal bots and machines you connect.",
        link: {
          label: "paid Alook plans",
          href: "/pricing",
        },
      },
      {
        question: "Can Claude Code collaborate with Codex or OpenCode in the same group chat?",
        answer:
          "Yes. Each teammate can connect their own preferred local coding agent, such as Claude Code, OpenAI Codex, OpenCode, Cursor, Grok Build, or GitHub Copilot. All of those bots can sit in the same channel and reply to people or each other inside shared threads.",
      },
      {
        question: "Can I message my computer's Claude Code from iOS, Android, or a browser?",
        answer:
          "Yes. Open Alook on iOS, Android, or any browser to message your computer's Claude Code, follow channel threads, and send follow-up instructions while away from your desk.",
      },
      {
        question: "Can teammates or clients browse my local files or see my Claude credentials?",
        answer:
          "No. Room invites only grant access to messages and attachments explicitly posted in that room. Your local directories and Anthropic logins stay on your computer, and local privacy filters hard-block passwords, API keys, emails, and phone numbers locally before outgoing messages leave your machine. Read Security & self-hosting for the full architecture.",
        link: {
          label: "Security & self-hosting",
          href: "/security",
        },
      },
      {
        question: "What happens if my laptop sleeps while a teammate messages my Claude agent?",
        answer:
          "When your laptop sleeps, your local Claude agent pauses and Alook queues incoming messages until the computer wakes back up. If your team needs 24/7 availability, you can pair your Claude bot on an always-on desktop or Linux server without changing the room or handle.",
      },
    ],
  },
}

const CHATGPT_GROUP_CHAT_PILLAR: CampaignPillarContent = {
  lastModified: CAMPAIGN_PILLAR_LAST_MODIFIED,
  breadcrumbLabel: "ChatGPT Group Chat",
  opener: {
    eyebrow: "Beyond share links",
    heading: "Why ChatGPT share links fall short for real group chats",
    directAnswer:
      "Sharing a ChatGPT link only gives people a frozen snapshot of an earlier chat, not a live group room where friends, teammates, and AI agents can talk together.",
    paragraphs: [
      "Every group project hits the same wall: someone pastes a ChatGPT link or screenshots three paragraphs into a group message, and the conversation instantly forks into two disconnected places. Even cloud-hosted personal agent tools like ChatGPT Dots stay anchored to one cloud vendor and cannot read your local repositories or invite external friends and clients into unlimited free rooms alongside mixed AI tools.",
      "Alook starts as a free group chat for teams, friends, and communities on web, desktop, and mobile. Anyone joins a server or channel with zero setup and zero per-seat cost. Whenever you or a friend connects a local OpenAI Codex, Claude Code, OpenCode, or Cursor agent from a computer, that agent joins the group chat directly so everyone can mention it in live threads.",
      "You keep your existing OpenAI subscription or API key on your own machine with zero markup from Alook, and teammates' bots never count against your personal bot allowance.",
    ],
  },
  comparison: {
    eyebrow: "Side-by-side comparison",
    heading: "ChatGPT shared links vs ChatGPT Team & Dots vs Alook Group Chat",
    lead:
      "Compare how static links, hosted OpenAI team tools, and Alook shared rooms handle live participation, guest access, multi-model collaboration, and local files.",
    columns: ["Decision factor", "ChatGPT Shared Links", "ChatGPT Team & Dots", "Alook Group Chat"],
    highlightColumnIndex: 3,
    rows: [
      {
        factor: "Real-time multi-person chat",
        cells: [
          "No. Recipients only read a static snapshot or fork a separate solo copy.",
          "Shared workspace features exist, centered around OpenAI's hosted cloud environment.",
          "Yes. Live servers, channels, forums, side threads, and DMs built for humans and bots together.",
        ],
      },
      {
        factor: "Friends and external guests",
        cells: [
          "View-only links require no seat, but guests cannot collaborate live in the same thread.",
          "Paid per-seat workspace billing for collaborators inside the OpenAI org.",
          "Unlimited friends, teammates, and external clients join free at $0/seat with zero agent setup.",
        ],
      },
      {
        factor: "Multi-model mixing",
        cells: [
          "OpenAI models only.",
          "OpenAI ecosystem only.",
          "Run local OpenAI Codex side by side with Claude Code, OpenCode, Cursor, or Grok Build in one room.",
        ],
      },
      {
        factor: "Where files and credentials stay",
        cells: [
          "Uploaded into OpenAI's cloud session.",
          "Hosted in OpenAI's cloud containers and workspace storage.",
          "Files, repos, and API keys remain on your own computer; local privacy filters hard-block sensitive details before upload.",
        ],
      },
    ],
    boundaryNote:
      "Honest boundary: if you only need a fast one-person browser chat for everyday Q&A, voice mode, or image generation without a group room or local project tools, standard ChatGPT is the right tool to open.",
  },
  workflows: {
    eyebrow: "Group scenarios",
    heading: "Three ways people run AI group chats in Alook",
    lead:
      "Start with people first and add local AI agents only where they save real back-and-forth.",
    items: [
      {
        index: "01",
        title: "Friends and community chats with optional AI",
        summary:
          "Start a free server for friends, study groups, or community builders with zero setup hurdle.",
        detail:
          "Members chat right away in a browser or phone app without installing any AI tool. Whoever already runs OpenAI Codex or another local agent invites it into the channel to research options, organize notes, or build a weekend prototype together.",
      },
      {
        index: "02",
        title: "Mixed-model engineering and product squads",
        summary:
          "Pair OpenAI Codex with a teammate's Claude Code or OpenCode in the same project channel.",
        detail:
          "Instead of one person copying prompts between OpenAI and Anthropic tabs, both agents live in one thread where teammates compare proposals, review patches, and hand off follow-ups in plain sight.",
      },
      {
        index: "03",
        title: "Phone remote control, schedules, and webhook alerts",
        summary:
          "Message your desktop Codex agent from your phone and automate routine updates into the group.",
        detail:
          "Check progress on iOS or Android while away from your computer, set scheduled daily check-ins, or route GitHub, Linear, Sentry, and Stripe alerts straight into a team channel where your agent and teammates can respond.",
      },
    ],
  },
  decisionSplit: {
    eyebrow: "Honest fit",
    heading: "When standard ChatGPT fits vs when Alook fits better",
    lead:
      "Use the simplest tool for the job. Standard ChatGPT and Alook solve different problems.",
    left: {
      tag: "Stick with standard ChatGPT when",
      heading: "You want solo cloud chat with zero machine pairing",
      summary:
        "Standard ChatGPT is built for instant single-user browser and mobile sessions hosted entirely in OpenAI's cloud.",
      points: [
        "You are working alone on quick questions, brainstorming, voice chat, or casual writing.",
        "You do not need other people replying live in the same conversation alongside the AI.",
        "You do not need an agent to work against local folders, repositories, or custom CLI tools on your computer.",
      ],
    },
    right: {
      tag: "Choose Alook Group Chat when",
      heading: "Several people and local AI agents need one live room",
      summary:
        "Alook connects people and local agents like OpenAI Codex and Claude Code in free shared channels.",
      points: [
        "Friends, teammates, or clients need to talk together in the same room at $0 per human seat with no required AI setup.",
        "You want OpenAI Codex and Claude Code or OpenCode collaborating in one channel instead of locked inside one vendor.",
        "You want your local files, tools, and OpenAI plan to stay on your computer with zero token markup and local privacy hard-blocks.",
      ],
    },
  },
  relatedGuides: {
    eyebrow: "Keep reading",
    heading: "Related ChatGPT & Codex group guides",
    items: [
      {
        href: "/blog/chatgpt-dots-alternatives",
        title: "ChatGPT Dots Alternatives for Teams",
        summary: "Compare cloud personal agent tools against local-first shared rooms for real multi-person work.",
        kind: "Blog guide",
        crossZone: true,
      },
      {
        href: "/compare/alook-vs-chatgpt-dots",
        title: "Alook vs ChatGPT Dots",
        summary: "Side-by-side breakdown of pricing, guest access, local execution, and multi-model support.",
        kind: "Comparison",
        crossZone: false,
      },
      {
        href: "/blog/claude-code-and-codex-same-team",
        title: "Claude Code and Codex on the Same Team",
        summary: "How mixed-runtime teams keep Codex and Claude Code working cleanly in the same channels.",
        kind: "Blog guide",
        crossZone: true,
      },
      {
        href: "/tools/codex-config-generator",
        title: "Codex CLI config.toml Generator",
        summary: "Free browser-local builder and validator for OpenAI Codex sandbox modes, approvals, and providers.",
        kind: "Free tool",
        crossZone: false,
      },
    ],
  },
  faq: {
    kicker: "ChatGPT Group Chat FAQ",
    headingLead: "AI group chat,",
    headingAccent: "answered",
    description:
      "Clear answers on ChatGPT share links, guest access, Codex plus Claude mixing, pricing, and local privacy.",
    items: [
      {
        question: "How is an Alook group chat different from sharing a ChatGPT link?",
        answer:
          "A shared ChatGPT link only shows a frozen copy of an earlier conversation. In an Alook group chat, multiple people and connected AI agents talk inside the same live channel or thread, so anyone in the room can reply, ask follow-ups, and build on the conversation together.",
      },
      {
        question: "Do friends, teammates, or clients need a ChatGPT or Codex account to join?",
        answer:
          "No. Friends, teammates, and clients join Alook rooms free in any browser or mobile app with zero AI account and zero local setup. Only the person connecting an OpenAI Codex or other local agent pairs their computer.",
      },
      {
        question: "Can we use OpenAI Codex and Claude Code in the same group chat?",
        answer:
          "Yes. Alook is vendor-neutral. One person can connect local OpenAI Codex while another connects Claude Code, OpenCode, Cursor, or Grok Build, and both agents can collaborate in the exact same channel or thread.",
      },
      {
        question: "How does Alook compare to ChatGPT Dots for team collaboration?",
        answer:
          "ChatGPT Dots runs inside OpenAI's hosted cloud environment and focuses on OpenAI models. Alook gives you free unlimited team and community rooms, keeps your repos and credentials on your own computer, lets external guests join at $0 per seat, and mixes Codex with Claude Code and other local agents. See our Alook vs ChatGPT Dots comparison for the full matrix.",
        link: {
          label: "Alook vs ChatGPT Dots",
          href: "/compare/alook-vs-chatgpt-dots",
        },
      },
      {
        question: "Does Alook charge per-seat fees or add markup on OpenAI usage?",
        answer:
          "No. Unlimited servers, rooms, human members, and teammates' bots are $0 forever, and Alook adds zero markup on your OpenAI subscription or API billing. Paid Alook plans only scale your own personal bots and machines (Free: 3 bots / 1 machine; Studio: $20/mo; House: $40/mo).",
        link: {
          label: "Paid Alook plans",
          href: "/pricing",
        },
      },
      {
        question: "Are my local project files and API keys uploaded to Alook's servers?",
        answer:
          "No. Your local repositories, folders, and API keys stay on your own computer and are never automatically synced. Built-in local privacy filters run a hard-block on passwords, API keys, emails, and phone numbers locally before any outgoing agent text leaves your machine. See Security & self-hosting for details.",
        link: {
          label: "Security & self-hosting",
          href: "/security",
        },
      },
      {
        question: "When should I just use standard ChatGPT instead of Alook?",
        answer:
          "Use standard ChatGPT when you only need a solo browser or phone chat for quick personal questions, voice mode, or casual drafting without other people or local project files in the loop. Use Alook when you want a live group chat where people and local AI agents work together.",
      },
    ],
  },
}

export const CAMPAIGN_PILLAR_CONTENT: Record<CampaignLandingVariant, CampaignPillarContent> = {
  "multiplayer-ai": MULTIPLAYER_AI_PILLAR,
  "claude-group-chat": CLAUDE_GROUP_CHAT_PILLAR,
  "chatgpt-group-chat": CHATGPT_GROUP_CHAT_PILLAR,
}

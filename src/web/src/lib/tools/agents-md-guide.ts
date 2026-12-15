export type AgentsMdComparisonRow = {
  dimension: string
  agentsMd: string
  claudeMd: string
}

export type AgentsMdFaqItem = {
  question: string
  answer: string
}

export const AGENTS_MD_COMPARISON_ROWS: readonly AgentsMdComparisonRow[] = [
  {
    dimension: "Primary audience",
    agentsMd: "Cross-agent convention adopted by OpenAI Codex, Cursor CLI, OpenCode, Pi, Grok Build, and multi-agent repos.",
    claudeMd: "Native instruction file loaded automatically by Claude Code at session startup.",
  },
  {
    dimension: "Best default choice",
    agentsMd: "Use AGENTS.md as your main source of truth whenever two or more coding tools touch the repository.",
    claudeMd: "Use CLAUDE.md directly if your team runs Claude Code exclusively, or keep it as a 2-line @AGENTS.md bridge.",
  },
  {
    dimension: "Nested directory scoping",
    agentsMd: "Subdirectory AGENTS.md files scope package-specific build commands and local rules (for example, apps/web/AGENTS.md).",
    claudeMd: "Supports repo-root CLAUDE.md, subdirectory CLAUDE.md files, and user-level ~/.claude/CLAUDE.md preferences.",
  },
  {
    dimension: "Keeping both in sync",
    agentsMd: "Store all shared commands, review rules, and guardrails once in AGENTS.md so rules never drift.",
    claudeMd: "Put @AGENTS.md on line 1 of CLAUDE.md so Claude Code imports the same rules with zero copy-paste.",
  },
  {
    dimension: "Target file length",
    agentsMd: "Keep root instructions around 40–120 lines so agents spend context on code instead of re-reading prose.",
    claudeMd: "Same ceiling: move deep architecture specs or runbooks into docs/ and link to them only when relevant.",
  },
] as const

export const AGENTS_MD_WHAT_BELONGS = [
  {
    title: "Exact commands that work on a fresh checkout",
    body: "List the literal install, dev, test, typecheck, and lint commands your repo expects—including workspace filters like pnpm --filter @app/web test. When a command is vague or stale, coding agents guess flags, run the whole monorepo on every edit, and burn minutes before failing.",
  },
  {
    title: "Verification gates before handoff",
    body: "Spell out what ready for review means in your codebase: affected unit tests passing, zero lint warnings, typecheck clean, and screenshots captured for UI work. Clear gates turn an agent from a draft generator into a contributor whose branches you can actually merge.",
  },
  {
    title: "Git branch and worktree isolation",
    body: "Tell agents to work in a dedicated branch or git worktree and forbid resetting or stashing uncommitted work they did not author. Once two agents run in parallel on the same laptop or repo, shared working trees become the primary source of lost edits.",
  },
  {
    title: "Approval boundaries for irreversible actions",
    body: "Name the exact actions that require a human pause: production deploys, database schema migrations, billing changes, secret rotation, and public posts. Agents follow explicit stop lines reliably when they sit near the top of the file.",
  },
] as const

export const AGENTS_MD_WHAT_BREAKS = [
  {
    title: "800-line engineering encyclopedias",
    body: "Every line in AGENTS.md or CLAUDE.md rides inside the prompt context window. Dumping full onboarding manuals, old migration logs, and exhaustive style commentary dilutes the rules that matter—agents start skipping test commands buried on line 540.",
  },
  {
    title: "Rules that contradict your linter",
    body: "If AGENTS.md asks for semicolons while Biome or ESLint strips them, agents bounce between edit and lint failures in circles. Let formatters enforce syntax and reserve AGENTS.md for architecture, boundaries, and workflows that static analysis cannot catch.",
  },
  {
    title: "Secrets, tokens, or stale file trees",
    body: "Never paste API keys, internal hostnames, or a hand-maintained tree of 150 filenames. Secrets leak into git history and prompt logs, while hardcoded directory listings go stale within a week and send agents looking for deleted paths.",
  },
  {
    title: "Leaving reuse rules unspoken",
    body: "When an instruction file omits where shared UI primitives and database queries live, coding agents invent parallel button components, duplicate helper functions, and grow diffs past 2,000 lines. Point directly to your shared directories and require reuse before adding new abstractions.",
  },
] as const

export const AGENTS_MD_GENERATOR_FAQS: readonly AgentsMdFaqItem[] = [
  {
    question: "What is the difference between AGENTS.md and CLAUDE.md?",
    answer:
      "AGENTS.md is a cross-agent convention read by tools like OpenAI Codex, Cursor CLI, OpenCode, Pi, and Grok Build. CLAUDE.md is the native instruction file read automatically by Claude Code. If your team uses Claude Code alongside other agents, put your real rules in AGENTS.md and add a 2-line CLAUDE.md file that starts with @AGENTS.md.",
  },
  {
    question: "How long should an AGENTS.md or CLAUDE.md file be?",
    answer:
      "Aim for 40 to 120 lines at the repository root. Cover exact install, test, typecheck, and lint commands, core engineering guardrails, and review handoff rules. Keep deep architecture docs in separate markdown files and point to them only when an agent touches that subsystem.",
  },
  {
    question: "Should we commit AGENTS.md and CLAUDE.md to git?",
    answer:
      "Yes. Commit shared repo rules to git so every teammate and local coding agent starts with the same build commands and review gates. Keep personal machine paths, local credentials, and individual editor preferences out of the committed file.",
  },
  {
    question: "How does AGENTS.md work in a monorepo?",
    answer:
      "Place shared conventions, git worktree rules, and root workspace commands in the top-level AGENTS.md, then add short package-level AGENTS.md files inside folders like apps/web or services/api. Agents pick up the closest file when editing inside that directory without loading unrelated package rules.",
  },
  {
    question: "Does this generator upload my project settings or require an account?",
    answer:
      "No. Everything runs locally in your browser with zero login and zero backend storage. Dropping a local package.json, pyproject.toml, Cargo.toml, go.mod, or auditing an existing AGENTS.md stays completely on your machine. Only optional public GitHub URL imports fetch public metadata directly from GitHub's REST API.",
  },
  {
    question: "When do we need shared rooms in addition to AGENTS.md?",
    answer:
      "AGENTS.md tells an individual agent how to build, test, and format code inside a repository. Once multiple teammates and multiple local agents (such as Claude Code and Codex) need to coordinate tasks, review each other's diffs, and pause for human approval cards, shared Alook rooms handle live handoffs. Teammates and clients join free in any browser, with Free ($0), Studio ($20/mo), and House ($40/mo) plans and zero token markup.",
  },
] as const

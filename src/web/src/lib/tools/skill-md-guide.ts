export const SKILL_VS_AGENTS_ROWS = [
  { dimension: "When it loads", skillMd: "On demand—only when the task matches the skill's YAML frontmatter description.", agentsMd: "Always loaded at session startup for every turn inside the repository." },
  { dimension: "Ideal job", skillMd: "Repeatable multi-step workflows (release checklists, PR review gates, support triage, diagram creation).", agentsMd: "Repo-wide invariants (build/test commands, architecture rules, git worktree boundaries)." },
  { dimension: "Required structure", skillMd: "YAML --- frontmatter with kebab-case name + <=1,024-char description (no XML tags), plus optional references/ and scripts/.", agentsMd: "Plain Markdown headings and checklists at repo root or package subdirectories." },
  { dimension: "Context budget", skillMd: "Keep SKILL.md concise and move long tables into references/ so activation stays fast.", agentsMd: "Target 40–120 lines at root so global rules never crowd out code context." },
] as const

export const SKILL_RULES = [
  { title: "Always start with YAML --- frontmatter", body: "Claude Code, Codex, and Agent Skills loaders index a skill by reading the leading --- block. Missing delimiters or omitting name/description causes the skill to disappear silently from discovery." },
  { title: "Keep description under 1,024 characters with zero XML tags", body: "Skill registries inject descriptions into XML-delimited prompt envelopes. Putting literal <tag> brackets inside description or stuffing a 3,000-character essay into frontmatter breaks parsing and burns baseline tokens." },
  { title: "Write explicit When NOT to use boundaries", body: "Broad positive triggers cause agents to load a heavy workflow skill on trivial questions. Naming 2–3 clear exclusions keeps skill activation sharp and predictable." },
  { title: "Use progressive disclosure with references/ and scripts/", body: "Put the 30-line decision workflow inside SKILL.md, keep deep reference tables in references/, and move deterministic validation commands into scripts/ so the agent runs code instead of re-reading prose." },
] as const

export const SKILL_COMMON_ERRORS = [
  { title: "Uppercase or spaced skill names", body: "Names like Code Review Helper break CLI path conventions and cross-platform folder lookups. Stick to lowercase kebab-case (code-review-gate) under 64 characters." },
  { title: "Pasting 400-line manuals into SKILL.md", body: "When an agent activates a 400-line skill, every line consumes working context. Split edge-case checklists into references/checklist.md loaded only when needed." },
  { title: "Embedding API keys or private URLs", body: "Skills are frequently committed to .claude/skills/ or shared across teams. Never hardcode sk-ant- keys, tokens, or database credentials—reference environment variables instead." },
  { title: "Duplicating AGENTS.md rules inside every skill", body: "Do not repeat pnpm test or git worktree rules in five different skills. Keep universal repo commands in AGENTS.md and keep each SKILL.md focused on one job." },
] as const

export const SKILL_MD_FAQS = [
  { question: "What is the difference between SKILL.md and AGENTS.md?", answer: "AGENTS.md (and CLAUDE.md) loads on every turn to define universal repository commands and guardrails. SKILL.md defines a focused, reusable workflow stored under .claude/skills/<name>/SKILL.md that coding agents load on demand only when a task matches its frontmatter description." },
  { question: "Why do XML tags break a SKILL.md description?", answer: "Agent runtimes inject skill metadata into structured XML prompt blocks at session startup. Unescaped angle-bracket tags like <tool> or <example> inside the YAML description can corrupt the skill list or cause validation errors." },
  { question: "What are the YAML frontmatter requirements for SKILL.md?", answer: "A valid SKILL.md starts with --- delimiters containing a lowercase kebab-case name (max 64 characters) and a concise description (max 1,024 characters, zero XML tags) explaining what the skill does and when to trigger it." },
  { question: "How does progressive disclosure work with references/ and scripts/?", answer: "Keep SKILL.md lean with trigger rules and core workflow steps, place long style guides or examples inside references/, and put repeatable checks inside scripts/. Agents read references only when needed, preserving context window space." },
  { question: "Does this SKILL.md generator and linter upload my files?", answer: "No. Building skills, generating directory scaffolding and CLI setup scripts, linting frontmatter, and running 1-click Auto-Fix all execute 100% locally in your browser with zero uploads and zero login." },
  { question: "How do teams share skills across local agents in Alook?", answer: "Commit shared skills into your repository or keep them in local workspaces while connecting Claude Code, Codex, and teammates into shared Alook rooms. Your files and CLI credentials stay on your own computer with local PII filters and zero token markup across Free ($0), Studio ($20/mo), and House ($40/mo) plans." },
] as const

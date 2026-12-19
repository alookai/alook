export const MCP_FORMAT_ROWS = [
  { tool: "Claude Code", path: ".mcp.json / ~/.claude.json", shape: 'Root key "mcpServers" with explicit type ("stdio" | "http" | "sse"), command, args, env, or url + headers.' },
  { tool: "OpenAI Codex CLI", path: "~/.codex/config.toml", shape: "TOML sections [mcp_servers.<name>], [mcp_servers.<name>.env], and [mcp_servers.<name>.http_headers]." },
  { tool: "Cursor", path: ".cursor/mcp.json", shape: 'Root key "mcpServers" with stdio command/args/env or remote url/headers.' },
  { tool: "OpenCode", path: "opencode.json", shape: 'Root key "mcp" using type "local" (command array + environment) or "remote" (url + headers).' },
  { tool: "VS Code", path: ".vscode/mcp.json", shape: 'Root key "servers" (not "mcpServers") with explicit type, command, args, env, or url.' },
  { tool: "Claude Code CLI", path: "claude mcp add / add-json", shape: 'Supports --scope local|project|user, --transport http|sse, -e env vars, -H headers, and JSON payloads. Paste CLI snippets left to convert to any config file.' },
] as const

export const MCP_PITFALLS = [
  { title: 'Mixing up "servers" and "mcpServers"', body: 'VS Code reads a top-level "servers" object while Claude Code and Cursor expect "mcpServers" and OpenCode expects "mcp". Pasting one file into another client fails silently with zero servers loaded.' },
  { title: "Hand-translating JSON into Codex TOML", body: "Codex CLI reads ~/.codex/config.toml rather than JSON. Nesting [mcp_servers.<name>.env] tables, quoting dotted server names, and converting args arrays by hand causes easy syntax mistakes." },
  { title: "Committing live API tokens in .mcp.json", body: "Project-scoped .mcp.json files are often committed to git so teammates share the same tools. Hardcoding ghp_ or sk_live_ tokens in env blocks exposes credentials to every clone and CI log." },
  { title: "Windows bare npx execution failures", body: 'On Windows, spawning bare "npx" without cmd /c frequently fails to resolve the .cmd shim in stdio transports. Auditing configs highlights bare npx calls so cross-OS teams can document or wrap them.' },
] as const

export const MCP_BEST_PRACTICES = [
  { title: "Keep secrets in ${ENV_VAR} placeholders", body: "Use Audit & Sanitize to replace every hardcoded token with ${GITHUB_PERSONAL_ACCESS_TOKEN} or ${DATABASE_URL} before committing .mcp.json. Each engineer loads real values from their local shell." },
  { title: "Share one canonical server list across agents", body: "Teams running Claude Code and Codex side by side waste time updating two config files. Convert once here and paste the matching JSON, TOML, or claude mcp add CLI commands into each tool." },
  { title: "Prefer remote HTTP MCP when auth is OAuth-backed", body: "Hosted endpoints like Linear, Sentry, and Notion let engineers authenticate via OAuth instead of copying long-lived personal access tokens into local environment files." },
  { title: "Scope filesystem and database servers tightly", body: "Restrict filesystem MCP roots to ./src or a project subfolder and use read-only database credentials for Postgres MCP so exploratory queries never mutate production tables." },
] as const

export const MCP_CONVERTER_FAQS = [
  { question: "How do I convert Claude Code .mcp.json to Codex config.toml?", answer: "Paste your .mcp.json file into the left input box (or drop the file directly), then select the Codex TOML output tab on the right. The converter automatically generates valid [mcp_servers.<name>] and [mcp_servers.<name>.env] TOML sections ready for ~/.codex/config.toml." },
  { question: "Why does my VS Code .vscode/mcp.json not work in Claude Code or Cursor?", answer: 'VS Code expects a top-level "servers" key, whereas Claude Code and Cursor read "mcpServers" and OpenCode reads "mcp". Paste your VS Code file here and copy the Claude Code, Cursor, or OpenCode tab to fix the schema instantly.' },
  { question: "Does this converter upload my MCP config or environment tokens?", answer: "No. Parsing JSON and Codex TOML, converting formats, auditing syntax, and replacing secrets with ${ENV_VAR} placeholders all run 100% locally in your browser with zero uploads and zero login." },
  { question: "Can I generate claude mcp add CLI commands from an existing config?", answer: "Yes—in both directions. Open the CLI tab on the right to generate ready-to-run claude mcp add or claude mcp add-json commands with --scope local|project|user, -e env flags, -H headers, and optional Windows cmd /c wrapping. You can also paste any claude mcp add or claude mcp add-json command into the left box to convert it into .mcp.json, Codex config.toml, Cursor, OpenCode, or VS Code." },
  { question: "How does the 1-click secret sanitizer work?", answer: "Switch to Audit & Sanitize to scan env blocks, HTTP headers, and connection URLs for hardcoded API keys, GitHub/Slack/Stripe tokens, and database passwords. Clicking Replace secrets rewrites every literal credential into a clean ${ENV_VAR} placeholder." },
  { question: "How does Alook fit after syncing MCP across Claude Code and Codex?", answer: "Once Claude Code and Codex share the same MCP tools locally, Alook lets both agents and your human teammates collaborate in one invite-only room. Your code, files, and CLI credentials stay on your own computer with local PII filters and zero token markup across Free ($0), Studio ($20/mo), and House ($40/mo) plans." },
] as const

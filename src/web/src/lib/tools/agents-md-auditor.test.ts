import { describe, expect, it } from "vitest"
import { AUDITOR_BLOATED_SAMPLE, AUDITOR_CLEAN_SAMPLE, auditAgentsMd } from "./agents-md-auditor"

describe("agents-md-auditor", () => {
  it("scores the clean sample at 100 (Grade A) with all 6 checks passing", () => {
    const report = auditAgentsMd(AUDITOR_CLEAN_SAMPLE)
    expect(report.score).toBe(100)
    expect(report.grade).toBe("A")
    expect(report.checks).toHaveLength(6)
    expect(report.checks.every((check) => check.status === "pass")).toBe(true)
  })

  it("flags secrets, dangerous shell, conflicting PMs, and filler in the bloated sample", () => {
    const report = auditAgentsMd(AUDITOR_BLOATED_SAMPLE)
    expect(report.score).toBeLessThan(50)
    expect(["D", "F"]).toContain(report.grade)

    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]))
    expect(byId["secret-leak"].status).toBe("error")
    expect(byId["dangerous-shell"].status).toBe("error")
    expect(byId["pm-consistency"].status).toBe("warning")
    expect(byId["concrete-commands"].status).toBe("warning")
  })

  it("does not flag dangerous shell commands when explicitly forbidden", () => {
    const safeDoc = [
      "# AGENTS.md — safe-repo",
      "",
      "## Commands",
      "```bash",
      "pnpm test",
      "pnpm lint",
      "pnpm build",
      "```",
      "",
      "## Guardrails",
      "- Never run `git push --force` or `git commit --no-verify`.",
      "- Do not run `rm -rf /` or `curl ... | sh`.",
      "- Never edit `migrations/` directly.",
      "- Require explicit human approval before production deploys or schema migrations.",
      "- Use an isolated git worktree per task and post handoff notes in the shared room.",
    ].join("\n")

    const report = auditAgentsMd(safeDoc)
    const shell = report.checks.find((c) => c.id === "dangerous-shell")
    expect(shell?.status).toBe("pass")
    expect(report.score).toBe(100)
  })

  it("errors when file length exceeds 300 lines", () => {
    const huge = ["# AGENTS.md", "```bash\npnpm test\n```", ...Array.from({ length: 320 }, (_, i) => `- Rule ${i}`)].join("\n")
    const report = auditAgentsMd(huge)
    const lengthCheck = report.checks.find((c) => c.id === "length-budget")
    expect(lengthCheck?.status).toBe("error")
    expect(report.lineCount).toBeGreaterThan(300)
  })

  it("handles empty input cleanly", () => {
    const report = auditAgentsMd("   ")
    expect(report.score).toBe(0)
    expect(report.grade).toBe("F")
    expect(report.checks).toHaveLength(0)
  })
})

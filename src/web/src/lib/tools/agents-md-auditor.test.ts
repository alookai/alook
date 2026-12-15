import { describe, expect, it } from "vitest"
import { AUDIT_SAMPLES, auditAgentsMd } from "./agents-md-auditor"

describe("agents-md-auditor", () => {
  it("provides 5 distinct graded audit samples matching their expected grades", () => {
    expect(AUDIT_SAMPLES).toHaveLength(5)
    expect(new Set(AUDIT_SAMPLES.map((s) => s.id)).size).toBe(5)
    for (const sample of AUDIT_SAMPLES) {
      const report = auditAgentsMd(sample.content)
      expect(report.grade).toBe(sample.expectedGrade)
    }
  })

  it("scores the multi-agent gold standard sample at 100 (Grade A) with all 6 checks passing", () => {
    const sample = AUDIT_SAMPLES.find((s) => s.id === "multi-agent-gold")!
    const report = auditAgentsMd(sample.content)
    expect(report.score).toBe(100)
    expect(report.grade).toBe("A")
    expect(report.checks).toHaveLength(6)
    expect(report.checks.every((check) => check.status === "pass")).toBe(true)
  })

  it("flags secrets, dangerous shell, conflicting PMs, and filler in the risky startup sample", () => {
    const sample = AUDIT_SAMPLES.find((s) => s.id === "risky-startup")!
    const report = auditAgentsMd(sample.content)
    expect(report.score).toBeLessThan(50)
    expect(report.grade).toBe("F")

    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]))
    expect(byId["secret-leak"].status).toBe("error")
    expect(byId["dangerous-shell"].status).toBe("error")
    expect(byId["pm-consistency"].status).toBe("warning")
    expect(byId["concrete-commands"].status).toBe("warning")
  })

  it("flags length budget and vague filler in the 180-line bloated manual sample", () => {
    const sample = AUDIT_SAMPLES.find((s) => s.id === "bloated-manual")!
    const report = auditAgentsMd(sample.content)
    expect(report.lineCount).toBe(180)
    expect(report.grade).toBe("C")
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]))
    expect(byId["length-budget"].status).toBe("warning")
    expect(byId["concrete-commands"].status).toBe("warning")
  })

  it("flags conflicting npm + pnpm + yarn commands and missing boundaries cleanly", () => {
    const pmSample = AUDIT_SAMPLES.find((s) => s.id === "conflicting-pms")!
    const pmReport = auditAgentsMd(pmSample.content)
    expect(pmReport.grade).toBe("C")
    const pmCheck = pmReport.checks.find((c) => c.id === "pm-consistency")
    expect(pmCheck?.status).toBe("warning")
    expect(pmCheck?.detail).toContain("pnpm")
    expect(pmCheck?.detail).toContain("yarn")
    expect(pmCheck?.detail).toContain("npm")

    const soloSample = AUDIT_SAMPLES.find((s) => s.id === "minimal-solo")!
    const soloReport = auditAgentsMd(soloSample.content)
    expect(soloReport.grade).toBe("B")
    expect(soloReport.checks.find((c) => c.id === "boundaries")?.status).toBe("warning")
    expect(soloReport.checks.find((c) => c.id === "concrete-commands")?.status).toBe("pass")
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

  it("ignores forbidden package manager mentions in pm-consistency checks", () => {
    const doc = [
      "# AGENTS.md — pnpm-only-repo",
      "",
      "## Commands",
      "```bash",
      "pnpm install --frozen-lockfile",
      "pnpm build",
      "pnpm test",
      "pnpm lint",
      "```",
      "",
      "## Rules",
      "- Do not run npm install or yarn install in this monorepo.",
      "- Never edit migrations/ directly.",
      "- Require explicit human approval before production deploys.",
      "- Use an isolated git worktree per task and post handoff notes.",
    ].join("\n")

    const report = auditAgentsMd(doc)
    const pm = report.checks.find((c) => c.id === "pm-consistency")
    expect(pm?.status).toBe("pass")
    expect(pm?.detail).toContain("pnpm")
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

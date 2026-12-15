import { describe, expect, it } from "vitest"
import {
  DEFAULT_SKILL_CONFIG,
  SKILL_LINT_EXAMPLES,
  SKILL_TEMPLATES,
  autoFixSkillMd,
  buildSkillGeneratorEmbedCode,
  generateSkillArtifacts,
  lintSkillMd,
  normalizeSkillName,
} from "./skill-md-generator"

describe("skill-md-generator", () => {
  it("generates compliant YAML frontmatter, directory tree, and setup CLI script across all 6 templates", () => {
    expect(SKILL_TEMPLATES).toHaveLength(6)
    const artifacts = generateSkillArtifacts({
      ...DEFAULT_SKILL_CONFIG,
      name: "Release Gate! 2026",
      description: "Verify <secret_tag> release checks cleanly.",
      includeReferences: true,
      includeScripts: true,
    })

    expect(artifacts["skill-md"].repoPath).toBe(".claude/skills/release-gate-2026/SKILL.md")
    expect(artifacts["skill-md"].content).toContain("name: release-gate-2026")
    expect(artifacts["skill-md"].content).not.toContain("<secret_tag>")
    expect(artifacts["skill-md"].content).toContain("## When NOT to use this skill")
    expect(artifacts.tree.content).toContain("├── references/")
    expect(artifacts.tree.content).toContain("└── scripts/")
    expect(artifacts["setup-cli"].content).toContain("mkdir -p .claude/skills/release-gate-2026")
    expect(artifacts["setup-cli"].content).toContain("scripts/verify.sh")

    for (const tpl of SKILL_TEMPLATES) {
      const md = generateSkillArtifacts(tpl.config)["skill-md"].content
      const report = lintSkillMd(md)
      expect(report.grade).toBe("A")
      expect(report.score).toBe(100)
    }

    expect(normalizeSkillName("My_Custom Skill!!")).toBe("my-custom-skill")
    expect(buildSkillGeneratorEmbedCode()).toContain('allow="clipboard-write"')
  })

  it("scores broken Grade F to A lint examples accurately and repairs frontmatter & XML tags in 1 click", () => {
    expect(SKILL_LINT_EXAMPLES).toHaveLength(5)

    const missingFm = lintSkillMd(SKILL_LINT_EXAMPLES[0].content)
    expect(missingFm.grade).toBe("F")
    expect(missingFm.canAutoFix).toBe(true)
    expect(missingFm.checks.some((c) => c.id === "frontmatter" && c.status === "error")).toBe(true)

    const fixed = autoFixSkillMd(SKILL_LINT_EXAMPLES[0].content)
    expect(fixed.startsWith("---\nname: my-broken-skill\n")).toBe(true)
    const afterFix = lintSkillMd(fixed)
    expect(afterFix.score).toBeGreaterThan(missingFm.score)
    expect(afterFix.checks.some((c) => c.id === "frontmatter" && c.status === "pass")).toBe(true)

    const overlong = lintSkillMd(SKILL_LINT_EXAMPLES[1].content)
    expect(overlong.checks.some((c) => c.id === "desc-len" && c.status === "error")).toBe(true)
    expect(overlong.checks.some((c) => c.id === "secrets" && c.status === "error")).toBe(true)

    const xmlDesc = lintSkillMd('---\nname: ok-skill\ndescription: "Runs <xml_tag> checks."\n---\n\n## When NOT to use\n- Skip.\n')
    expect(xmlDesc.checks.some((c) => c.id === "xml" && c.status === "error")).toBe(true)
    const xmlFixed = autoFixSkillMd('---\nname: ok-skill\ndescription: "Runs <xml_tag> checks."\n---\n\n## When NOT to use\n- Skip.\n')
    expect(lintSkillMd(xmlFixed).score).toBe(100)

    const badName = lintSkillMd(SKILL_LINT_EXAMPLES[2].content)
    expect(badName.checks.some((c) => c.id === "name" && c.status === "error")).toBe(true)
    expect(badName.checks.some((c) => c.id === "neg-trigger" && c.status === "warning")).toBe(true)

    const gradeA = lintSkillMd(SKILL_LINT_EXAMPLES[4].content)
    expect(gradeA.score).toBe(100)
    expect(gradeA.grade).toBe("A")
  })

  it("P1-6: parses multiline YAML block scalars (> and |) and preserves extra frontmatter keys on Auto-Fix", () => {
    const multilineValid = [
      "---",
      "name: release-gate",
      "description: >-",
      "  Verify tests, build artifacts, and explicit human approval",
      "  before cutting a production release.",
      "allowed-tools: Bash(pnpm test), Read",
      "license: MIT",
      "metadata:",
      "  owner: platform",
      "---",
      "",
      "## When NOT to use",
      "- Skip for local drafts.",
    ].join("\n")

    const validReport = lintSkillMd(multilineValid)
    expect(validReport.grade).toBe("A")
    expect(validReport.score).toBe(100)
    expect(validReport.checks.some((c) => c.id === "desc" && c.status === "pass")).toBe(true)

    const multilineWithXml = [
      "---",
      "name: Bad Name",
      "description: |",
      "  Runs <unsafe_tag> verification",
      "  across release steps.",
      "allowed-tools: Read, Grep",
      "model: claude-sonnet-4-5",
      "compatibility: claude-code >= 1.0",
      "argument-hint: <branch-name>",
      "metadata:",
      "  team: infra",
      "---",
      "",
      "## When NOT to use",
      "- Skip for one-liners.",
    ].join("\n")

    const fixed = autoFixSkillMd(multilineWithXml)
    expect(fixed).toContain("name: bad-name")
    expect(fixed).toContain("Runs verification")
    expect(fixed).not.toContain("<unsafe_tag>")
    expect(fixed).toContain("allowed-tools: Read, Grep")
    expect(fixed).toContain("model: claude-sonnet-4-5")
    expect(fixed).toContain("compatibility: claude-code >= 1.0")
    expect(fixed).toContain("argument-hint: <branch-name>")
    expect(fixed).toContain("metadata:\n  team: infra")
    expect(lintSkillMd(fixed).score).toBe(100)

    const nestedXml = '---\nname: ok-skill\ndescription: "Runs <<script>script> and stray < or > safely."\n---\n\n## When NOT to use\n- Skip.\n'
    const fixedNested = autoFixSkillMd(nestedXml)
    expect(fixedNested).not.toContain("<script>")
    expect(fixedNested).not.toContain("<")
    expect(fixedNested).not.toContain(">")
    expect(lintSkillMd(fixedNested).score).toBe(100)
  })
})

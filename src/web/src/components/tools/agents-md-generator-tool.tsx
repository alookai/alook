"use client"

import { useMemo, useRef, useState, type ReactNode } from "react"
import Link from "next/link"
import { ArrowRight, ArrowUpRight, Check, ChevronDown, Code2Icon, Copy, Download, FileText, Link2, RotateCcw, Upload } from "@/components/icons/lucide"
import technostalgia from "@/components/brand/technostalgia"
import landing from "@/components/home/landing-page.module.css"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useEmbedMode, useUrlConfigHash } from "@/hooks/use-embed-mode"
import { useTransientState } from "@/hooks/use-transient-state"
import {
  AGENTS_MD_TOOL_URL,
  CODING_AGENTS,
  COLLABORATION_MODES,
  DEFAULT_GENERATOR_CONFIG,
  ENGINEERING_GUARDRAILS,
  OUTPUT_FORMATS,
  STARTER_PRESETS,
  TECH_STACKS,
  buildAgentsMdEmbedCode,
  decodeConfigFromHash,
  encodeConfigToHash,
  generateAgentsMd,
  getTechStackSpec,
  type CodingAgentId,
  type CollaborationMode,
  type GeneratedArtifactId,
  type GeneratorConfig,
  type GuardrailId,
  type OutputFormat,
  type TechStackId,
} from "@/lib/tools/agents-md-generator"
import { fetchGitHubRepoManifest, parseLocalManifest, type ParsedRepoManifest } from "@/lib/tools/repo-manifest-parser"
import { AgentsMdAuditorPanel } from "./agents-md-auditor-panel"
import styles from "./agents-md-generator.module.css"

const EMBED_SNIPPET = buildAgentsMdEmbedCode()
const EXAMPLE_GITHUB_REPOS = ["alookai/alook", "vercel/next.js", "fastapi/fastapi"] as const

function classifyMarkdownLines(content: string) {
  let inCodeBlock = false
  return content.split("\n").map((text) => {
    if (text.startsWith("```")) { inCodeBlock = !inCodeBlock; return { text, kind: "fence" as const } }
    if (inCodeBlock && text.startsWith("#")) return { text, kind: "comment" as const }
    if (!inCodeBlock && (text.startsWith("# ") || text.startsWith("## "))) return { text, kind: "heading" as const }
    return { text, kind: "plain" as const }
  })
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false
  try { await navigator.clipboard.writeText(text); return true } catch { return false }
}

function downloadFile(filename: string, content: string) {
  if (typeof document === "undefined" || typeof URL === "undefined") return
  const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }))
  const link = Object.assign(document.createElement("a"), { href: url, download: filename })
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

function MarkdownPreview({ content }: { content: string }) {
  const tokens = useMemo(() => classifyMarkdownLines(content), [content])
  return (
    <pre className={styles.previewCode} data-testid="agents-md-preview">
      <code>
        {tokens.map((line, i) => (
          <span key={`${i}-${line.text.slice(0, 16)}`} className={line.kind === "fence" ? styles.mdFence : line.kind === "comment" ? styles.mdComment : line.kind === "heading" ? styles.mdHeading : undefined}>
            {line.text}{i < tokens.length - 1 ? "\n" : ""}
          </span>
        ))}
      </code>
    </pre>
  )
}

function AgentsMdGeneratorWorkbench({ isEmbed }: { isEmbed: boolean }) {
  const urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"generate" | "audit">("generate")
  const [userConfig, setUserConfig] = useState<GeneratorConfig | null>(null)
  const [activePresetId, setActivePresetId] = useState<string | null>(null)
  const [activeFileId, setActiveFileId] = useState<GeneratedArtifactId>("agents-md")
  const [copiedState, setCopiedState] = useTransientState<"markdown" | "embed" | "share">(2000)
  const [repoInput, setRepoInput] = useState("")
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  const [importedSummary, setImportedSummary] = useState<string | null>(null)
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pastedManifest, setPastedManifest] = useState("")
  const manifestInputRef = useRef<HTMLInputElement>(null)

  const config = useMemo(() => userConfig ?? decodeConfigFromHash(urlHash) ?? DEFAULT_GENERATOR_CONFIG, [userConfig, urlHash])
  const generated = useMemo(() => generateAgentsMd(config), [config])
  const activeFile = generated.files.find((f) => f.id === activeFileId) ?? generated.files[0]
  const activePreset = STARTER_PRESETS.find((preset) => preset.id === activePresetId) ?? null
  const stackSpec = getTechStackSpec(config.stack)
  const updateConfig = (fn: (prev: GeneratorConfig) => GeneratorConfig) => setUserConfig((prev) => fn(prev ?? decodeConfigFromHash(urlHash) ?? DEFAULT_GENERATOR_CONFIG))

  function applyImportedManifest(parsed: ParsedRepoManifest) {
    updateConfig((prev) => ({ ...prev, stack: parsed.stack, projectName: parsed.projectName ?? prev.projectName, buildCommand: parsed.buildCommand, testCommand: parsed.testCommand, lintCommand: parsed.lintCommand, doNotTouch: parsed.doNotTouch.join(", ") }))
    setActivePresetId(null)
    setImportedSummary(`Imported from ${[parsed.sourceLabel, parsed.packageManager, ...parsed.frameworks.slice(0, 3)].join(" · ")}`)
    setImportError(null)
    setPasteOpen(false)
  }

  async function handleGitHubImport(targetRepo?: string) {
    setImporting(true); setImportError(null)
    const result = await fetchGitHubRepoManifest(targetRepo ?? repoInput)
    setImporting(false)
    if (!result.ok) setImportError(result.error)
    else applyImportedManifest(result.data)
  }

  async function handleManifestFile(file: File | null | undefined) {
    if (!file) return
    const parsed = parseLocalManifest(file.name, await file.text())
    if (!parsed) setImportError("Unrecognized manifest. Drop package.json, pyproject.toml, Cargo.toml, or go.mod.")
    else applyImportedManifest(parsed)
  }

  function handleStackChange(nextStackId: TechStackId) {
    updateConfig((prev) => {
      const a = getTechStackSpec(prev.stack), b = getTechStackSpec(nextStackId)
      const pick = (v: string, oldDef: string, newDef: string) => (!v.trim() || v === oldDef ? newDef : v)
      return { ...prev, stack: nextStackId, projectName: pick(prev.projectName, a.defaultProjectName, b.defaultProjectName), buildCommand: pick(prev.buildCommand, a.defaultBuildCommand, b.defaultBuildCommand), testCommand: pick(prev.testCommand, a.defaultTestCommand, b.defaultTestCommand), lintCommand: pick(prev.lintCommand, a.defaultLintCommand, b.defaultLintCommand), doNotTouch: pick(prev.doNotTouch, a.defaultDoNotTouch, b.defaultDoNotTouch) }
    })
  }

  function handleReset() {
    setUserConfig(DEFAULT_GENERATOR_CONFIG); setActivePresetId(null); setImportedSummary(null); setImportError(null); setRepoInput(""); setActiveFileId("agents-md")
    if (typeof window !== "undefined" && window.location.hash.includes("cfg=")) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  }

  async function handleShareLink() {
    const hash = encodeConfigToHash(config)
    const url = typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}${hash}` : `${AGENTS_MD_TOOL_URL}${hash}`
    if (typeof window !== "undefined") window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`)
    if (await copyText(url)) setCopiedState("share")
  }

  const commandFields: readonly [string, string, keyof Pick<GeneratorConfig, "projectName" | "buildCommand" | "testCommand" | "lintCommand">, string][] = [
    ["agents-md-project-name", "Project name", "projectName", stackSpec.defaultProjectName],
    ["agents-md-build-command", "Build command", "buildCommand", stackSpec.defaultBuildCommand],
    ["agents-md-test-command", "Test command", "testCommand", stackSpec.defaultTestCommand],
    ["agents-md-lint-command", "Lint & typecheck command", "lintCommand", stackSpec.defaultLintCommand],
  ]

  return (
    <section className={isEmbed ? "pb-3" : "pb-14"} aria-label="AGENTS.md and CLAUDE.md interactive tool">
      <div className={isEmbed ? "mx-auto w-full max-w-295" : "mx-auto w-[calc(100%-32px)] max-w-295 sm:w-[calc(100%-48px)]"}>
        <div className="mb-4 flex items-center">
          <Tabs value={mode} onValueChange={(v) => { if (v === "generate" || v === "audit") setMode(v) }}>
            <TabsList aria-label="Tool mode">
              <TabsTrigger value="generate">Generate</TabsTrigger>
              <TabsTrigger value="audit">Audit Existing</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {mode === "audit" ? (
          <AgentsMdAuditorPanel isEmbed={isEmbed} />
        ) : (
          <>
            <Card className={`${styles.panelCard} mb-5 gap-3 p-4`} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void handleManifestFile(e.dataTransfer.files?.[0]) }}>
              <Label htmlFor="github-repo-import" className="font-heading text-sm font-semibold">Auto-fill from your repo</Label>
              <div className="flex flex-wrap items-center gap-2">
                <Input id="github-repo-import" value={repoInput} onChange={(e) => setRepoInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void handleGitHubImport() } }} placeholder="GitHub owner/repo or URL — or drop package.json / pyproject.toml / Cargo.toml / go.mod" className="h-9 min-w-56 flex-1 font-mono text-sm" />
                <Button type="button" variant="secondary" size="sm" className="h-9 px-3" disabled={importing || !repoInput.trim()} onClick={() => void handleGitHubImport()}>{importing ? "Auto-filling…" : "Auto-fill"}</Button>
                <input ref={manifestInputRef} type="file" accept=".json,.toml,.mod,text/plain,application/json" className="sr-only" aria-label="Upload local repo manifest" onChange={(e) => { void handleManifestFile(e.target.files?.[0]); e.target.value = "" }} />
                <Button type="button" variant="outline" size="sm" className="h-9 px-3" onClick={() => manifestInputRef.current?.click()}><Upload className="size-3.5" aria-hidden="true" />Upload local manifest</Button>
                <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5 text-xs" onClick={() => setPasteOpen((v) => !v)}>Paste manifest</Button>
              </div>
              {pasteOpen ? (
                <div className="flex flex-col gap-2">
                  <Textarea value={pastedManifest} onChange={(e) => setPastedManifest(e.target.value)} placeholder="Paste package.json, pyproject.toml, Cargo.toml, or go.mod contents here..." className="min-h-24 font-mono text-xs" aria-label="Paste local manifest" />
                  <div>
                    <Button type="button" variant="secondary" size="sm" onClick={() => { const p = parseLocalManifest("", pastedManifest); if (!p) setImportError("Could not parse pasted text as package.json, pyproject.toml, Cargo.toml, or go.mod."); else applyImportedManifest(p) }}>Parse pasted manifest</Button>
                  </div>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                  <span>Reads package.json, pyproject.toml, Cargo.toml, or go.mod to prefill stack &amp; build/test commands. Local manifests never leave your browser.</span>
                  <span className="inline-flex flex-wrap items-center gap-1.5" role="group" aria-label="Example GitHub repositories">
                    <span>Try:</span>
                    {EXAMPLE_GITHUB_REPOS.map((repo, index) => (
                      <span key={repo} className="inline-flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          disabled={importing}
                          className="h-auto px-0.5 font-mono text-xs text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
                          onClick={() => { setRepoInput(repo); void handleGitHubImport(repo) }}
                        >
                          {repo}
                        </Button>
                        {index < EXAMPLE_GITHUB_REPOS.length - 1 ? <span aria-hidden="true">·</span> : null}
                      </span>
                    ))}
                  </span>
                </div>
                {importedSummary ? <div className="flex items-center gap-2" data-testid="repo-import-summary"><Badge variant="secondary" className="font-mono text-xs">{importedSummary}</Badge><Button type="button" variant="ghost" size="xs" onClick={handleReset}>Clear</Button></div> : null}
              </div>
              {importError ? <p role="alert" className="m-0 text-xs text-destructive">{importError}</p> : null}
            </Card>

            <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]">
              <Card className={`${styles.panelCard} gap-5 p-4 sm:p-5`}>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 px-3 text-xs" data-testid="generator-templates-trigger" />
                        }
                      >
                        <span>Templates &amp; examples</span>
                        <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="w-[min(22rem,calc(100vw-2rem))] sm:w-96">
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>Starter templates ({STARTER_PRESETS.length})</DropdownMenuLabel>
                          {STARTER_PRESETS.map((preset) => {
                            const selected = activePresetId === preset.id
                            return (
                              <DropdownMenuItem
                                key={preset.id}
                                className="flex-col items-start gap-0.5 py-2"
                                onClick={() => { setUserConfig(preset.config); setActivePresetId(preset.id); setImportedSummary(null); setImportError(null) }}
                              >
                                <span className="flex w-full items-center justify-between gap-2 text-sm font-medium leading-snug">
                                  <span>{preset.label}</span>
                                  {selected ? <Check className="size-3.5 text-primary" aria-hidden="true" /> : null}
                                </span>
                                <span className="text-xs leading-snug text-muted-foreground">{preset.description}</span>
                              </DropdownMenuItem>
                            )
                          })}
                        </DropdownMenuGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                    <Button type="button" variant="ghost" size="sm" className="h-8 px-2.5 text-xs text-muted-foreground" onClick={handleReset}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button>
                  </div>
                  {activePreset ? <Badge variant="secondary" className="max-w-full truncate font-mono text-xs" data-testid="active-template-badge">{activePreset.label}</Badge> : null}
                </div>

                <div className="flex flex-col gap-2">
                  <span className="font-heading text-sm font-semibold" id="output-format-label">1. Output format</span>
                  <Tabs value={config.format} onValueChange={(v) => { if (v === "agents-md" || v === "claude-md" || v === "multi-tool") updateConfig((p) => ({ ...p, format: v as OutputFormat })) }}>
                    <TabsList aria-labelledby="output-format-label" className={`${styles.formatList} w-full`}>
                      {OUTPUT_FORMATS.map((o) => <TabsTrigger key={o.id} value={o.id} className="flex-auto">{o.label}</TabsTrigger>)}
                    </TabsList>
                  </Tabs>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="font-heading text-sm font-semibold" id="tech-stack-label">2. Tech stack preset</span>
                  <div className="flex flex-wrap gap-2" role="group" aria-labelledby="tech-stack-label">
                    {TECH_STACKS.map((s) => {
                      const sel = config.stack === s.id
                      return <Button key={s.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={`${styles.chipButton} ${sel ? "font-semibold" : ""}`} onClick={() => handleStackChange(s.id)}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{s.label}</Button>
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="font-heading text-sm font-semibold">3. Project &amp; primary commands</span>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {commandFields.map(([id, label, field, placeholder]) => (
                      <div key={id} className="flex flex-col gap-1.5">
                        <Label htmlFor={id}>{label}</Label>
                        <Input id={id} value={config[field]} onChange={(e) => updateConfig((p) => ({ ...p, [field]: e.target.value }))} placeholder={placeholder} className="h-9.5 font-mono text-sm" />
                      </div>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="font-heading text-sm font-semibold">4. Landmines &amp; do-not-touch</span>
                  <div className="flex flex-col gap-2.5">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="agents-md-do-not-touch">Do-not-touch / generated paths</Label>
                      <Input id="agents-md-do-not-touch" value={config.doNotTouch} onChange={(e) => updateConfig((p) => ({ ...p, doNotTouch: e.target.value }))} placeholder="migrations/, src/generated/, dist/" className="h-9.5 font-mono text-sm" />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="agents-md-gotchas">Repo gotchas &amp; past agent mistakes (optional)</Label>
                      <Textarea id="agents-md-gotchas" value={config.gotchas} onChange={(e) => updateConfig((p) => ({ ...p, gotchas: e.target.value }))} placeholder="One per line — e.g. Never use raw SQL strings; run scoped workspace tests first." className="min-h-18 text-sm" />
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="font-heading text-sm font-semibold" id="active-agents-label">5. Active coding agents</span>
                  <div className="flex flex-wrap gap-2" role="group" aria-labelledby="active-agents-label">
                    {CODING_AGENTS.map((a) => {
                      const sel = config.agents.includes(a.id)
                      return <Button key={a.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={`${styles.chipButton} ${sel ? "font-semibold" : ""}`} onClick={() => updateConfig((p) => ({ ...p, agents: p.agents.includes(a.id) ? p.agents.filter((x) => x !== a.id) : [...p.agents, a.id] as CodingAgentId[] }))}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{a.label}</Button>
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="font-heading text-sm font-semibold" id="collab-mode-label">6. Collaboration mode</span>
                  <RadioGroup aria-labelledby="collab-mode-label" value={config.collaboration} onValueChange={(v) => { if (v === "solo" || v === "multi-agent-review" || v === "shared-team-rooms") updateConfig((p) => ({ ...p, collaboration: v as CollaborationMode })) }}>
                    {COLLABORATION_MODES.map((m) => (
                      <label key={m.id} htmlFor={`collab-mode-${m.id}`} data-selected={config.collaboration === m.id ? "true" : undefined} className={`${styles.radioCard} flex cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2.5 transition-colors`}>
                        <RadioGroupItem id={`collab-mode-${m.id}`} value={m.id} className="mt-0.5" />
                        <span className="flex min-w-0 flex-col gap-0.5"><span className="text-sm font-semibold leading-snug">{m.label}</span><span className="text-xs leading-normal text-muted-foreground">{m.summary}</span></span>
                      </label>
                    ))}
                  </RadioGroup>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="font-heading text-sm font-semibold">7. Engineering guardrails</span>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {ENGINEERING_GUARDRAILS.map((g) => (
                      <label key={g.id} htmlFor={`guardrail-${g.id}`} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm leading-snug transition-colors hover:bg-muted sm:min-h-9">
                        <Checkbox id={`guardrail-${g.id}`} checked={config.guardrails.includes(g.id)} onCheckedChange={(n) => updateConfig((p) => ({ ...p, guardrails: n ? (p.guardrails.includes(g.id) ? p.guardrails : [...p.guardrails, g.id]) : p.guardrails.filter((x) => x !== g.id) as GuardrailId[] }))} />
                        <span>{g.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </Card>

              <Card className={`${styles.panelCard} gap-4 p-4 sm:p-5 ${isEmbed ? "" : "lg:sticky lg:top-19"}`}>
                {generated.files.length > 1 ? (
                  <Tabs value={activeFile.id} onValueChange={(v) => setActiveFileId(v as GeneratedArtifactId)}>
                    <TabsList aria-label="Generated output files" className="w-full justify-start">
                      {generated.files.map((file) => <TabsTrigger key={file.id} value={file.id}>{file.tabLabel}</TabsTrigger>)}
                    </TabsList>
                  </Tabs>
                ) : null}

                <CardHeader className="flex flex-wrap items-center justify-between gap-3 p-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary" className="font-mono text-xs" data-testid="active-output-path"><FileText className="size-3.5" aria-hidden="true" />{activeFile.repoPath}</Badge>
                    <span className="font-mono text-xs text-muted-foreground">{activeFile.lineCount} lines · ~{activeFile.estimatedTokens} tokens</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" size="sm" onClick={async () => { if (await copyText(activeFile.content)) setCopiedState("markdown") }}>
                      {copiedState === "markdown" ? <><Check className="size-3.5" aria-hidden="true" />Copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy</>}
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => downloadFile(activeFile.filename, activeFile.content)}><Download className="size-3.5" aria-hidden="true" />Download</Button>
                    {!isEmbed ? (
                      <Button type="button" variant="outline" size="sm" onClick={() => void handleShareLink()}>
                        {copiedState === "share" ? <><Check className="size-3.5" aria-hidden="true" />Link copied</> : <><Link2 className="size-3.5" aria-hidden="true" />Share link</>}
                      </Button>
                    ) : null}
                  </div>
                </CardHeader>

                <CardContent className="p-0">
                  <div className={`${styles.previewSurface} overflow-hidden rounded-xl`}>
                    <ScrollArea className="h-90 sm:h-115"><MarkdownPreview content={activeFile.content} /></ScrollArea>
                  </div>
                </CardContent>

                {!isEmbed ? (
                  <>
                    <div className={`${styles.ctaStrip} flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-3 text-sm leading-snug`}>
                      <span>Want Claude Code, Codex &amp; teammates in one live room?</span>
                      <Link href="/download" className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap underline underline-offset-4 transition-opacity hover:opacity-75">Connect your local agents free on Alook<ArrowRight className="size-3.5" aria-hidden="true" /></Link>
                    </div>
                    <details className={`${styles.previewSurface} overflow-hidden rounded-xl`}>
                      <summary className={`${styles.embedSummary} flex cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium`}>
                        <span className="inline-flex items-center gap-2"><Code2Icon className="size-4" aria-hidden="true" /><span>Embed this free generator (&lt;iframe&gt;)</span></span>
                        <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                      </summary>
                      <div className="flex flex-col gap-2.5 border-t border-border px-3.5 py-3">
                        <pre className="m-0 rounded-lg bg-muted px-3 py-2.5 font-mono text-xs leading-normal wrap-break-word whitespace-pre-wrap" data-testid="agents-md-embed-snippet"><code>{EMBED_SNIPPET}</code></pre>
                        <div>
                          <Button type="button" variant="outline" size="sm" onClick={async () => { if (await copyText(EMBED_SNIPPET)) setCopiedState("embed") }}>
                            {copiedState === "embed" ? <><Check className="size-3.5" aria-hidden="true" />Embed code copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy embed code</>}
                          </Button>
                        </div>
                      </div>
                    </details>
                  </>
                ) : null}
              </Card>
            </div>
          </>
        )}
      </div>
    </section>
  )
}

export function AgentsMdGeneratorPageShell({ header, hero, guide, footer }: { header: ReactNode; hero: ReactNode; guide: ReactNode; footer: ReactNode }) {
  const isEmbed = useEmbedMode()
  if (isEmbed) {
    return (
      <div className={`landing ${technostalgia.theme} ${landing.page} ${styles.embedPage} p-4`} data-embed-mode="true">
        <div className="mx-auto mb-3 flex w-full max-w-295 flex-wrap items-center justify-between gap-2">
          <span className="font-heading text-base font-semibold">AGENTS.md &amp; CLAUDE.md Generator</span>
          <a href={AGENTS_MD_TOOL_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium underline underline-offset-4 transition-opacity hover:opacity-75">Open full guide<ArrowUpRight className="size-3.5" aria-hidden="true" /></a>
        </div>
        <main className="flex-1"><AgentsMdGeneratorWorkbench isEmbed /></main>
        <footer className="mx-auto flex w-full max-w-295 flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-xs text-muted-foreground">
          <span>Zero-login Markdown export</span>
          <a href={AGENTS_MD_TOOL_URL} target="_blank" rel="noopener noreferrer" className="font-medium text-foreground underline underline-offset-4 transition-opacity hover:opacity-75">Powered by Alook AGENTS.md Generator</a>
        </footer>
      </div>
    )
  }
  return (
    <div className={`landing ${technostalgia.theme} ${landing.page} ${styles.page}`}>
      {header}
      <main className="flex-1">{hero}<AgentsMdGeneratorWorkbench isEmbed={false} />{guide}</main>
      {footer}
    </div>
  )
}

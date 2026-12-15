"use client"

import { useMemo, useRef, useState } from "react"
import { AlertCircle, Check, ChevronDown, RotateCcw, TriangleAlertIcon, Upload } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { AUDIT_SAMPLES, auditAgentsMd, type AuditSeverity } from "@/lib/tools/agents-md-auditor"
import styles from "./agents-md-generator.module.css"

const SEVERITY_ORDER: Record<AuditSeverity, number> = { error: 0, warning: 1, pass: 2 }

export function AgentsMdAuditorPanel({ isEmbed }: { isEmbed: boolean }) {
  const [sourceText, setSourceText] = useState(AUDIT_SAMPLES[0].content)
  const [activeSampleId, setActiveSampleId] = useState<string | null>(AUDIT_SAMPLES[0].id)
  const [uploadedName, setUploadedName] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const report = useMemo(() => auditAgentsMd(sourceText), [sourceText])
  const sortedChecks = useMemo(() => [...report.checks].sort((a, b) => SEVERITY_ORDER[a.status] - SEVERITY_ORDER[b.status]), [report.checks])
  const scoreTone = report.score >= 80 ? "pass" : report.score >= 55 ? "warn" : "error"

  async function handleFile(file: File | null | undefined) {
    if (!file) return
    setSourceText(await file.text())
    setActiveSampleId(null)
    setUploadedName(file.name)
  }

  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]">
      <Card
        className={`${styles.panelCard} gap-4 p-4 sm:p-5`}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); void handleFile(e.dataTransfer.files?.[0]) }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 px-3 text-xs" data-testid="audit-examples-trigger" />
                }
              >
                <span>Load example</span>
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-[min(22rem,calc(100vw-2rem))] sm:w-96">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Audit examples ({AUDIT_SAMPLES.length})</DropdownMenuLabel>
                  {AUDIT_SAMPLES.map((sample) => {
                    const selected = activeSampleId === sample.id
                    return (
                      <DropdownMenuItem
                        key={sample.id}
                        className="flex-col items-start gap-0.5 py-2"
                        onClick={() => { setSourceText(sample.content); setActiveSampleId(sample.id); setUploadedName(null) }}
                      >
                        <span className="flex w-full items-center justify-between gap-2 text-sm font-medium leading-snug">
                          <span>{sample.label}</span>
                          {selected ? <Check className="size-3.5 text-primary" aria-hidden="true" /> : null}
                        </span>
                        <span className="text-xs leading-snug text-muted-foreground">{sample.summary}</span>
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <input ref={fileInputRef} type="file" accept=".md,.mdc,.txt,text/markdown,text/plain" className="sr-only" aria-label="Upload AGENTS.md or CLAUDE.md file" onChange={(e) => { void handleFile(e.target.files?.[0]); e.target.value = "" }} />
            <Button type="button" variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => fileInputRef.current?.click()}><Upload className="size-3.5" aria-hidden="true" />Upload .md</Button>
            <Button type="button" variant="ghost" size="sm" className="h-8 px-2.5 text-xs text-muted-foreground" onClick={() => { setSourceText(""); setActiveSampleId(null); setUploadedName(null) }}><RotateCcw className="size-3.5" aria-hidden="true" />Clear</Button>
          </div>
          {uploadedName ? <Badge variant="secondary" className="font-mono text-xs">{uploadedName}</Badge> : null}
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor="agents-md-audit-input">Paste or drop your AGENTS.md / CLAUDE.md</Label>
          <Textarea id="agents-md-audit-input" value={sourceText} onChange={(e) => { setSourceText(e.target.value); setActiveSampleId(null) }} placeholder="# AGENTS.md&#10;Paste an existing instruction file or drop a .md file here..." className="min-h-80 font-mono text-sm leading-relaxed sm:min-h-105" />
          <p className="m-0 text-xs text-muted-foreground">Audited locally in your browser — nothing leaves your machine.</p>
        </div>
      </Card>

      <Card className={`${styles.panelCard} gap-4 p-4 sm:p-5 ${isEmbed ? "" : "lg:sticky lg:top-19"}`}>
        <CardHeader className="flex flex-col gap-3 p-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <span className="font-heading text-3xl font-semibold tabular-nums" data-testid="audit-score">{report.score}</span>
              <span className="text-sm text-muted-foreground">/ 100 readiness score</span>
            </div>
            <Badge variant={scoreTone === "error" ? "destructive" : scoreTone === "warn" ? "outline" : "secondary"} className="font-mono text-xs" data-testid="audit-grade">Grade {report.grade}</Badge>
          </div>
          <div role="progressbar" aria-label="AGENTS.md readiness score" aria-valuemin={0} aria-valuemax={100} aria-valuenow={report.score} className="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div className={styles.scoreFill} data-tone={scoreTone} style={{ width: `${report.score}%` }} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{report.summary}</span>
            <span className="font-mono tabular-nums">{report.lineCount} lines · ~{report.estimatedTokens} tokens</span>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          {sortedChecks.length === 0 ? (
            <div className={`${styles.previewSurface} rounded-xl p-4 text-sm text-muted-foreground`}>
              Paste an existing file on the left or choose one from <strong>Load example</strong> to inspect secret, shell, package-manager, and token-budget checks.
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2.5 p-0" data-testid="audit-diagnostics">
              {sortedChecks.map((item) => (
                <li key={item.id} className={`${styles.previewSurface} flex flex-col gap-1.5 rounded-xl p-3`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-sm font-semibold">
                      {item.status === "error" ? <AlertCircle className="size-4 text-destructive" aria-hidden="true" /> : item.status === "warning" ? <TriangleAlertIcon className="size-4 text-warning" aria-hidden="true" /> : <Check className="size-4 text-primary" aria-hidden="true" />}
                      {item.title}
                    </span>
                    <Badge variant={item.status === "error" ? "destructive" : item.status === "warning" ? "outline" : "secondary"} className="text-xs">
                      {item.status === "error" ? "Error" : item.status === "warning" ? "Warning" : "Pass"}
                    </Badge>
                  </div>
                  <p className="m-0 text-sm leading-snug text-muted-foreground">{item.detail}</p>
                  {item.fix ? <p className="m-0 text-xs leading-snug text-foreground"><span className="font-semibold">Fix:</span> {item.fix}</p> : null}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

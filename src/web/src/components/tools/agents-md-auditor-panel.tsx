"use client"

import { useMemo, useRef, useState } from "react"
import { AlertCircle, Check, RotateCcw, TriangleAlertIcon, Upload } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { AUDITOR_BLOATED_SAMPLE, AUDITOR_CLEAN_SAMPLE, auditAgentsMd, type AuditSeverity } from "@/lib/tools/agents-md-auditor"
import styles from "./agents-md-generator.module.css"

const SEVERITY_ORDER: Record<AuditSeverity, number> = { error: 0, warning: 1, pass: 2 }

export function AgentsMdAuditorPanel({ isEmbed }: { isEmbed: boolean }) {
  const [sourceText, setSourceText] = useState(AUDITOR_BLOATED_SAMPLE)
  const [uploadedName, setUploadedName] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const report = useMemo(() => auditAgentsMd(sourceText), [sourceText])
  const sortedChecks = useMemo(() => [...report.checks].sort((a, b) => SEVERITY_ORDER[a.status] - SEVERITY_ORDER[b.status]), [report.checks])
  const scoreTone = report.score >= 80 ? "pass" : report.score >= 55 ? "warn" : "error"

  async function handleFile(file: File | null | undefined) {
    if (!file) return
    setSourceText(await file.text())
    setUploadedName(file.name)
  }

  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]">
      <Card
        className={`${styles.panelCard} gap-4 p-4 sm:p-5`}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); void handleFile(e.dataTransfer.files?.[0]) }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => { setSourceText(AUDITOR_BLOATED_SAMPLE); setUploadedName(null) }}>Try risky sample</Button>
            <Button type="button" variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => { setSourceText(AUDITOR_CLEAN_SAMPLE); setUploadedName(null) }}>Try clean sample</Button>
          </div>
          <div className="flex items-center gap-2">
            <input ref={fileInputRef} type="file" accept=".md,.mdc,.txt,text/markdown,text/plain" className="sr-only" aria-label="Upload AGENTS.md or CLAUDE.md file" onChange={(e) => { void handleFile(e.target.files?.[0]); e.target.value = "" }} />
            <Button type="button" variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => fileInputRef.current?.click()}><Upload className="size-3.5" aria-hidden="true" />Upload .md</Button>
            <Button type="button" variant="ghost" size="sm" className="h-8 px-2.5 text-xs text-muted-foreground" onClick={() => { setSourceText(""); setUploadedName(null) }}><RotateCcw className="size-3.5" aria-hidden="true" />Clear</Button>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="agents-md-audit-input">Paste or drop your AGENTS.md / CLAUDE.md</Label>
            {uploadedName ? <Badge variant="secondary" className="font-mono text-xs">{uploadedName}</Badge> : null}
          </div>
          <Textarea id="agents-md-audit-input" value={sourceText} onChange={(e) => setSourceText(e.target.value)} placeholder="# AGENTS.md&#10;Paste an existing instruction file or drop a .md file here..." className="min-h-80 font-mono text-sm leading-relaxed sm:min-h-105" />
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
              Paste an existing file on the left or click <strong>Try risky sample</strong> to inspect secret, shell, package-manager, and token-budget checks.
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

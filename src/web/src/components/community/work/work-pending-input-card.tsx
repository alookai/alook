"use client"

import { memo, useRef, useState } from "react"
import type { WorkPendingInput, WorkPendingInputOption } from "@alook/shared"
import { ClipboardCheck } from "lucide-react"
import { Check, CircleHelp } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"

export type WorkPendingInputResponse = {
  requestId: string
  turnId: string
  optionId?: string
  text?: string
  approved?: boolean
}

const DENY_ID_RE = /^(deny|reject|decline|cancel|abort|no)(?:$|[_-])/i

function inferOptionApproved(option: WorkPendingInputOption): boolean {
  if (option.style === "danger" || DENY_ID_RE.test(option.id)) return false
  return true
}

function optionButtonVariant(option: WorkPendingInputOption): "default" | "destructive" | "outline" {
  if (option.style === "primary") return "default"
  if (option.style === "danger") return "destructive"
  return "outline"
}

export const WorkPendingInputCard = memo(function WorkPendingInputCard({
  pendingInput,
  submitting = false,
  disabled = false,
  disabledHint,
  onRespond,
}: {
  pendingInput: WorkPendingInput
  submitting?: boolean
  disabled?: boolean
  disabledHint?: string
  onRespond: (payload: WorkPendingInputResponse) => Promise<void> | void
}) {
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([])
  const [submitted, setSubmitted] = useState(false)
  const [localSubmitting, setLocalSubmitting] = useState(false)
  const [sendingActionId, setSendingActionId] = useState<string | null>(null)
  const inFlightRef = useRef(false)

  const busy = submitting || localSubmitting || submitted
  const controlsDisabled = disabled || busy

  const sendPayload = async (
    partial: Omit<WorkPendingInputResponse, "requestId" | "turnId">,
    actionId: string,
  ) => {
    if (controlsDisabled || inFlightRef.current) return
    inFlightRef.current = true
    setLocalSubmitting(true)
    setSendingActionId(actionId)
    try {
      await onRespond({
        requestId: pendingInput.requestId,
        turnId: pendingInput.turnId,
        ...partial,
      })
      setSubmitted(true)
    } catch {
      // Error surfaced via toastApiError in caller; keep controls retryable.
    } finally {
      inFlightRef.current = false
      setLocalSubmitting(false)
      setSendingActionId(null)
    }
  }

  const toggleQuestionOption = (optionId: string) => {
    setSelectedOptionIds((prev) =>
      prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId],
    )
  }

  const submitQuestion = () => {
    const selectedOptions = pendingInput.options.filter((o) => selectedOptionIds.includes(o.id))
    if (selectedOptions.length === 0) return
    void sendPayload(
      {
        optionId: selectedOptions[0]!.id,
        text: selectedOptions.map((o) => o.label).join("\n"),
      },
      "__question__",
    )
  }

  const pendingKind: string = pendingInput.kind
  if (pendingKind === "approval") {
    return null
  }

  const kindMeta =
    pendingInput.kind === "plan"
      ? { Icon: ClipboardCheck, label: "Plan ready" }
      : { Icon: CircleHelp, label: "Question" }

  const effectiveOptions: readonly WorkPendingInputOption[] =
    pendingInput.options.length > 0
      ? pendingInput.options
      : pendingInput.kind === "plan"
        ? [
            { id: "approve", label: "Approve plan", style: "primary" },
            { id: "reject", label: "Reject plan", style: "danger" },
          ]
        : []

  const normalizedTitle = pendingInput.title.trim()
  const normalizedDescription = pendingInput.description?.trim() ?? ""
  const normalizedTarget = pendingInput.target?.trim() ?? ""
  const showTarget = Boolean(
    normalizedTarget
    && normalizedTarget !== normalizedTitle
    && normalizedTarget !== normalizedDescription,
  )

  return (
    <div className="pb-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)">
      <Card
        key={pendingInput.requestId}
        size="sm"
        data-testid="work-pending-input-card"
        data-kind={pendingInput.kind}
        className="alook-work-card-enter gap-1.5 border border-warning/35 bg-card py-2.5 ring-0 shadow-(--e1)"
      >
        <CardContent className="flex flex-col gap-2 px-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className="grid size-5 shrink-0 place-items-center rounded-md bg-warning/15 text-warning"
              >
                <kindMeta.Icon className="size-3" />
              </span>
              <span className="text-xs font-semibold text-foreground">{kindMeta.label}</span>
              {pendingInput.toolName && (
                <span className="inline-flex h-5 items-center rounded bg-muted px-1.5 font-mono text-xs text-muted-foreground">
                  {pendingInput.toolName}
                </span>
              )}
            </div>
            {disabledHint ? (
              <span className="inline-flex h-5 items-center rounded border border-border/75 px-1.5 text-xs text-muted-foreground">
                {disabledHint}
              </span>
            ) : submitted ? (
              <span className="text-xs text-muted-foreground">Response sent…</span>
            ) : null}
          </div>

          <div className="space-y-1">
            <p className="text-sm font-medium leading-snug text-foreground">{pendingInput.title}</p>
            {pendingInput.description && (
              <p className="line-clamp-2 whitespace-pre-wrap wrap-break-word text-xs leading-relaxed text-muted-foreground">
                {pendingInput.description}
              </p>
            )}
            {showTarget && (
              <ScrollArea className="max-h-24 rounded-lg border border-border/75 bg-muted/45">
                <pre className="px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word text-foreground/90">
                  {pendingInput.target}
                </pre>
              </ScrollArea>
            )}
          </div>

          {pendingInput.kind === "question" ? (
            effectiveOptions.length > 0 ? (
              <div className="flex flex-col gap-2">
                <div className="flex flex-col gap-1.5" role="group" aria-label={pendingInput.title}>
                  {effectiveOptions.map((opt) => {
                    const selected = selectedOptionIds.includes(opt.id)
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={selected}
                        disabled={controlsDisabled}
                        data-testid={`work-pending-option-${opt.id}`}
                        onClick={() => toggleQuestionOption(opt.id)}
                        className={cn(
                          "flex min-h-11 w-full items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-8 sm:py-1.5",
                          selected
                            ? "border-primary/60 bg-primary/10 text-foreground"
                            : "border-border/75 bg-background/60 text-foreground hover:bg-accent/55",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border",
                            selected
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-border bg-background",
                          )}
                        >
                          {selected && <Check className="size-3" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-medium leading-snug">{opt.label}</span>
                          {opt.description && (
                            <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                              {opt.description}
                            </span>
                          )}
                        </span>
                      </button>
                    )
                  })}
                </div>
                <div className="flex items-center justify-end">
                  <Button
                    type="button"
                    size="sm"
                    disabled={selectedOptionIds.length === 0 || controlsDisabled}
                    data-testid="work-pending-submit-button"
                    onClick={submitQuestion}
                    className="h-11 min-h-11 shrink-0 px-3 text-xs sm:h-7.5 sm:min-h-0"
                  >
                    {sendingActionId === "__question__" || (submitting && sendingActionId === null)
                      ? "Sending…"
                      : "Send answer"}
                  </Button>
                </div>
              </div>
            ) : null
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {effectiveOptions.map((opt) => (
                <Button
                  key={opt.id}
                  type="button"
                  size="sm"
                  variant={optionButtonVariant(opt)}
                  disabled={controlsDisabled}
                  data-testid={`work-pending-option-${opt.id}`}
                  onClick={() => {
                    void sendPayload(
                      {
                        optionId: opt.id,
                        approved: inferOptionApproved(opt),
                      },
                      opt.id,
                    )
                  }}
                  className="h-11 min-h-11 px-3 text-xs sm:h-7.5 sm:min-h-0"
                >
                  {sendingActionId === opt.id ? "Sending…" : opt.label}
                </Button>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
})

"use client"

import { memo, useRef, useState } from "react"
import type { WorkPendingInput, WorkPendingInputOption } from "@alook/shared"
import { ClipboardCheck, ShieldAlert } from "lucide-react"
import { Check, CircleHelp } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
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
  const [freeText, setFreeText] = useState("")
  const [submitted, setSubmitted] = useState(false)
  const [localSubmitting, setLocalSubmitting] = useState(false)
  const [sendingActionId, setSendingActionId] = useState<string | null>(null)
  const inFlightRef = useRef(false)

  const busy = submitting || localSubmitting || submitted
  const controlsDisabled = disabled || busy
  const trimmedText = freeText.trim()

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
    if (selectedOptions.length === 0 && !trimmedText) return
    const combinedParts = [
      ...selectedOptions.map((o) => o.label),
      ...(trimmedText ? [trimmedText] : []),
    ]
    void sendPayload(
      {
        ...(selectedOptions[0] ? { optionId: selectedOptions[0].id } : {}),
        text: combinedParts.join("\n"),
      },
      "__question__",
    )
  }

  const kindMeta =
    pendingInput.kind === "approval"
      ? { Icon: ShieldAlert, label: "Permission needed" }
      : pendingInput.kind === "plan"
        ? { Icon: ClipboardCheck, label: "Plan ready" }
        : { Icon: CircleHelp, label: "Question" }

  const showFreeText =
    pendingInput.kind === "approval"
      ? Boolean(pendingInput.allowFreeText)
      : pendingInput.allowFreeText !== false

  const effectiveOptions: readonly WorkPendingInputOption[] =
    pendingInput.options.length > 0
      ? pendingInput.options
      : pendingInput.kind === "approval"
        ? [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "deny", label: "Deny", style: "danger" },
          ]
        : pendingInput.kind === "plan"
          ? [
              { id: "approve", label: "Approve plan", style: "primary" },
              { id: "reject", label: "Reject plan", style: "danger" },
            ]
          : []

  const canSubmitQuestion = selectedOptionIds.length > 0 || trimmedText.length > 0

  return (
    <div className="pointer-events-auto mb-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)">
      <Card
        size="sm"
        data-testid="work-pending-input-card"
        data-kind={pendingInput.kind}
        className="gap-2 border-warning/40 bg-card py-2.5 shadow-(--e1)"
      >
        <CardContent className="flex flex-col gap-2 px-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <kindMeta.Icon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <span className="text-xs font-semibold text-warning">{kindMeta.label}</span>
              {pendingInput.toolName && (
                <span className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  {pendingInput.toolName}
                </span>
              )}
            </div>
            {disabledHint ? (
              <span className="text-xs text-muted-foreground">{disabledHint}</span>
            ) : submitted ? (
              <span className="text-xs text-muted-foreground">Response sent…</span>
            ) : null}
          </div>

          <div className="space-y-1">
            <p className="text-sm font-medium leading-snug text-foreground">{pendingInput.title}</p>
            {pendingInput.description && (
              <p className="whitespace-pre-wrap wrap-break-word text-xs leading-relaxed text-muted-foreground">
                {pendingInput.description}
              </p>
            )}
            {pendingInput.target && (
              <pre className="overflow-x-auto scrollbar-none rounded-md border border-border/70 bg-muted/50 px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word text-foreground/90">
                {pendingInput.target}
              </pre>
            )}
          </div>

          {pendingInput.kind === "question" ? (
            <div className="flex flex-col gap-2">
              {effectiveOptions.length > 0 && (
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
                          "flex min-h-10 w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-8 sm:py-1.5",
                          selected
                            ? "border-primary bg-primary/10 text-foreground"
                            : "border-border/70 bg-background/60 text-foreground hover:bg-accent/50",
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
              )}

              <div className="flex flex-wrap items-center gap-2">
                {showFreeText && (
                  <Input
                    value={freeText}
                    disabled={controlsDisabled}
                    data-testid="work-pending-input-text"
                    placeholder={effectiveOptions.length > 0 ? "Add a custom answer…" : "Type your answer…"}
                    aria-label="Custom answer"
                    onChange={(e) => setFreeText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && canSubmitQuestion && !controlsDisabled) {
                        e.preventDefault()
                        submitQuestion()
                      }
                    }}
                    className="h-9 min-w-40 flex-1 text-xs sm:h-8"
                  />
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={!canSubmitQuestion || controlsDisabled}
                  data-testid="work-pending-submit-button"
                  onClick={submitQuestion}
                  className="h-9 shrink-0 px-3 text-xs sm:h-8"
                >
                  {sendingActionId === "__question__" || (submitting && sendingActionId === null)
                    ? "Sending…"
                    : "Send answer"}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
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
                          ...(trimmedText ? { text: trimmedText } : {}),
                        },
                        opt.id,
                      )
                    }}
                    className="h-9 px-3 text-xs sm:h-8"
                  >
                    {sendingActionId === opt.id ? "Sending…" : opt.label}
                  </Button>
                ))}
              </div>
              {showFreeText && (
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={freeText}
                    disabled={controlsDisabled}
                    data-testid="work-pending-input-text"
                    placeholder={pendingInput.kind === "plan" ? "Request changes or feedback…" : "Reply with instructions…"}
                    aria-label={pendingInput.kind === "plan" ? "Plan feedback" : "Reply instructions"}
                    onChange={(e) => setFreeText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && trimmedText && !controlsDisabled) {
                        e.preventDefault()
                        void sendPayload({ approved: false, text: trimmedText }, "__feedback__")
                      }
                    }}
                    className="h-9 min-w-40 flex-1 text-xs sm:h-8"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!trimmedText || controlsDisabled}
                    data-testid="work-pending-feedback-button"
                    onClick={() => { void sendPayload({ approved: false, text: trimmedText }, "__feedback__") }}
                    className="h-9 shrink-0 px-3 text-xs sm:h-8"
                  >
                    {sendingActionId === "__feedback__"
                      ? "Sending…"
                      : pendingInput.kind === "plan"
                        ? "Send feedback"
                        : "Send reply"}
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
})

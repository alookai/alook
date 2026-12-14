"use client"

import { memo, useRef, useState } from "react"
import type { WorkPendingInput, WorkPendingInputOption } from "@alook/shared"
import { Check, CircleHelp, ClipboardCheck, ShieldAlert } from "@/components/icons/lucide"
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

type WorkPendingInputBodyProps = {
  pendingInput: WorkPendingInput
  surface?: "card" | "inbox"
  submitting?: boolean
  responded?: boolean
  disabled?: boolean
  disabledHint?: string
  tabIndex?: number
  optionTestIdPrefix?: string
  submitTestId?: string
  showInlineError?: boolean
  dataSlot?: string
  className?: string
  onRespond?: (payload: WorkPendingInputResponse) => Promise<unknown> | void
}

const DENY_ID_RE = /^(deny|reject|decline|cancel|abort|no)(?:$|[_-])/i

const KIND_META = {
  plan: { Icon: ClipboardCheck, label: "Plan ready" },
  approval: { Icon: ShieldAlert, label: "Approval needed" },
  question: { Icon: CircleHelp, label: "Question" },
} as const

const FALLBACK_OPTIONS: Record<WorkPendingInput["kind"], readonly WorkPendingInputOption[]> = {
  plan: [
    { id: "approve", label: "Approve plan", style: "primary" },
    { id: "reject", label: "Reject plan", style: "danger" },
  ],
  approval: [
    { id: "approve", label: "Approve", style: "primary" },
    { id: "deny", label: "Deny", style: "danger" },
  ],
  question: [],
}

function inferOptionApproved(option: WorkPendingInputOption): boolean {
  return option.style !== "danger" && !DENY_ID_RE.test(option.id)
}

function optionButtonVariant(option: WorkPendingInputOption): "default" | "destructive" | "outline" {
  if (option.style === "primary") return "default"
  if (option.style === "danger") return "destructive"
  return "outline"
}

export const WorkPendingInputBody = memo(function WorkPendingInputBody({
  pendingInput,
  surface = "card",
  submitting = false,
  responded = false,
  disabled = false,
  disabledHint,
  tabIndex,
  optionTestIdPrefix = "work-pending-option",
  submitTestId = "work-pending-submit-button",
  showInlineError = false,
  dataSlot,
  className,
  onRespond,
}: WorkPendingInputBodyProps) {
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([])
  const [submitted, setSubmitted] = useState(false)
  const [sendingActionId, setSendingActionId] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const inFlightRef = useRef(false)

  const isInbox = surface === "inbox"
  const isSubmitted = submitted || responded
  const busy = submitting || sendingActionId !== null || isSubmitted
  const controlsDisabled = disabled || !onRespond || busy

  const sendPayload = async (
    partial: Omit<WorkPendingInputResponse, "requestId" | "turnId">,
    actionId: string,
  ) => {
    if (controlsDisabled || inFlightRef.current || !onRespond) return
    inFlightRef.current = true
    setSendingActionId(actionId)
    if (showInlineError) setErrorMessage(null)
    try {
      await onRespond({
        requestId: pendingInput.requestId,
        turnId: pendingInput.turnId,
        ...partial,
      })
      setSubmitted(true)
    } catch (error) {
      if (showInlineError) {
        setErrorMessage(
          error instanceof Error && error.message.trim()
            ? error.message
            : "Couldn't send response — check your machine is online and retry.",
        )
      }
    } finally {
      inFlightRef.current = false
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

  const kindMeta = KIND_META[pendingInput.kind] ?? KIND_META.question
  const effectiveOptions =
    pendingInput.options.length > 0 ? pendingInput.options : (FALLBACK_OPTIONS[pendingInput.kind] ?? [])

  const normalizedTitle = pendingInput.title.trim()
  const normalizedDescription = pendingInput.description?.trim() ?? ""
  const normalizedTarget = pendingInput.target?.trim() ?? ""
  const showTarget = Boolean(
    normalizedTarget
    && normalizedTarget !== normalizedTitle
    && normalizedTarget !== normalizedDescription,
  )

  return (
    <div
      data-slot={dataSlot}
      data-kind={dataSlot ? pendingInput.kind : undefined}
      className={cn("flex flex-col", isInbox ? "gap-1.5" : "gap-2", className)}
    >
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
        ) : isSubmitted ? (
          <span className="text-xs text-muted-foreground">Response sent…</span>
        ) : null}
      </div>

      <div className={isInbox ? "space-y-0.5" : "space-y-1"}>
        <p className="text-sm font-medium leading-snug text-foreground">{pendingInput.title}</p>
        {pendingInput.description && (
          <p
            className={cn(
              !isInbox && "line-clamp-2",
              "whitespace-pre-wrap wrap-break-word text-xs leading-relaxed text-muted-foreground",
            )}
          >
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
          <div className={cn("flex flex-col", isInbox ? "gap-1.5" : "gap-2")}>
            <div className="flex flex-col gap-1.5" role="group" aria-label={pendingInput.title}>
              {effectiveOptions.map((opt) => {
                const selected = selectedOptionIds.includes(opt.id)
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={selected}
                    tabIndex={tabIndex}
                    disabled={controlsDisabled}
                    data-testid={`${optionTestIdPrefix}-${opt.id}`}
                    onClick={() => toggleQuestionOption(opt.id)}
                    className={cn(
                      "flex min-h-11 w-full items-start gap-2 border text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-8",
                      isInbox
                        ? "cursor-pointer rounded-xl px-3 py-1.5"
                        : "rounded-lg px-2.5 py-2 sm:py-1.5",
                      selected
                        ? "border-primary/60 bg-primary/10 text-foreground"
                        : isInbox
                          ? "border-border/75 bg-foreground/2.5 text-foreground hover:bg-accent/55 dark:bg-white/3"
                          : "border-border/75 bg-background/60 text-foreground hover:bg-accent/55",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border",
                        selected
                          ? "border-primary bg-primary text-primary-foreground"
                          : isInbox
                            ? "border-border bg-background/60"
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
                tabIndex={tabIndex}
                disabled={selectedOptionIds.length === 0 || controlsDisabled}
                data-testid={submitTestId}
                onClick={submitQuestion}
                className={
                  isInbox
                    ? "h-10 min-h-10 shrink-0 px-3 text-xs sm:h-8 sm:min-h-0"
                    : "h-11 min-h-11 shrink-0 px-3 text-xs sm:h-7.5 sm:min-h-0"
                }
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
              tabIndex={tabIndex}
              variant={optionButtonVariant(opt)}
              disabled={controlsDisabled}
              data-testid={`${optionTestIdPrefix}-${opt.id}`}
              onClick={() => {
                void sendPayload(
                  {
                    optionId: opt.id,
                    approved: inferOptionApproved(opt),
                  },
                  opt.id,
                )
              }}
              className={
                isInbox
                  ? "h-11 min-h-11 px-3 text-xs sm:h-8 sm:min-h-0"
                  : "h-11 min-h-11 px-3 text-xs sm:h-7.5 sm:min-h-0"
              }
            >
              {sendingActionId === opt.id ? "Sending…" : opt.label}
            </Button>
          ))}
        </div>
      )}

      {showInlineError && errorMessage && (
        <p role="alert" className="text-xs font-medium text-destructive">
          {errorMessage}
        </p>
      )}
    </div>
  )
})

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
  const pendingKind: string = pendingInput.kind
  if (pendingKind === "approval") {
    return null
  }

  return (
    <div className="pb-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)">
      <Card
        key={pendingInput.requestId}
        size="sm"
        data-testid="work-pending-input-card"
        data-kind={pendingInput.kind}
        className="alook-work-card-enter gap-1.5 border border-warning/35 bg-card py-2.5 ring-0 shadow-(--e1)"
      >
        <CardContent className="px-3">
          <WorkPendingInputBody
            pendingInput={pendingInput}
            submitting={submitting}
            disabled={disabled}
            disabledHint={disabledHint}
            onRespond={onRespond}
          />
        </CardContent>
      </Card>
    </div>
  )
})

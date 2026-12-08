"use client"

import { useCallback, useEffect, useRef } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useMutation } from "@tanstack/react-query"
import { AUTOMATION_PERMISSION_LIMITS, isPresenceOnline, type AutomationAccessCodeCreateResponse, type AutomationPermissionPolicy } from "@alook/shared"
import { ArrowRight, Check, CircleHelp, Copy, Loader2, Mail, RefreshCw, Shield, Smartphone } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, OnboardingProgress } from "./onboarding-surface"
import { Skeleton } from "@/components/ui/skeleton"
import { ProviderLogo } from "@/components/provider-logo"
import { useBots } from "@/hooks/community/use-bots"
import { useMachines } from "@/hooks/community/use-machines"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import dynamic from "next/dynamic"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { buildPairCommand } from "../machines/pair-machine-sheet"

const MachinePairMessageDiagram = dynamic(
  () => import("../machines/machine-pair-message-diagram").then((m) => m.MachinePairMessageDiagram),
  { loading: () => null },
)

type Pair = { tokenId: string; expiresAt: string; machineId?: string }
type Setup = { signal?: AbortSignal; pair?: Pair; code?: AutomationAccessCodeCreateResponse }

export type OnboardingAgentConnectedResult = {
  botId?: string
  botName?: string
  earlyExit?: boolean
}

const ONBOARDING_AGENT_PERMISSIONS: readonly AutomationPermissionPolicy[] = [
  { permission: "bot.create", limit: 1, period: "hour" },
  { permission: "message.send", limit: AUTOMATION_PERMISSION_LIMITS.hour, period: "hour" },
  { permission: "machine.read", limit: AUTOMATION_PERMISSION_LIMITS.hour, period: "hour" },
  { permission: "friend.read", limit: AUTOMATION_PERMISSION_LIMITS.hour, period: "hour" },
]

function buildOnboardingAgentPrompt(input: { baseUrl: string; harness: string; command?: string; machineId?: string; secret: string }) {
  return [
    `Follow ${input.baseUrl}/onboard.md to set up my Alook assistant.`,
    `Agent: ${input.harness}`,
    input.command ? `Connector: ${input.command}` : `Machine: ${input.machineId}`,
    `Access code (1h): ${input.secret}`,
  ].join("\n")
}

const MOBILE_LAPTOP_MAILTO =
  "mailto:?subject=Connect%20Alook%20on%20my%20computer&body=Open%20https%3A%2F%2Falook.ai%2Fc%2Fme%2Fmachines%20on%20your%20computer%20to%20connect%20your%20AI%20agent%20to%20Alook."

export function OnboardingAgentDialog({ harness, harnessLabel, onChooseAgent, onExploreDemo, onExit, onConnected, onPromptCopied, previewPrompt }: {
  harness: string
  harnessLabel: string
  onChooseAgent: () => void
  onExploreDemo?: () => void
  onExit: () => void
  onConnected: (result?: OnboardingAgentConnectedResult) => void
  onPromptCopied?: () => void
  previewPrompt?: string
}) {
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource(`onboarding-agent:${harness}`)
  const { machines, isSuccess, isError, refetch } = useMachines({ refetchInterval: 2000 })
  const { bots } = useBots({ refetchInterval: 2000 })
  const machine = machines.find((item) => isPresenceOnline(item.status) && item.availableRuntimes?.some((runtime) => runtime.id === harness && runtime.status !== "unhealthy"))
  const reconnectMachine = machines.find((item) => !isPresenceOnline(item.status) && item.availableRuntimes?.some((runtime) => runtime.id === harness))
  const [storedSetup, setSetup] = useAtom(useCreateAtom<Setup>({}))
  const setup = storedSetup.signal === source.signal ? storedSetup : {}
  const [now, setNow] = useAtom(useCreateAtom(0))
  const [copied, setCopied] = useAtom(useCreateAtom<"idle" | "copied" | "error">("idle"))
  const [copiedSignal, setCopiedSignal] = useAtom(useCreateAtom<AbortSignal | null>(null))
  const [baselineBotIds, setBaselineBotIds] = useAtom(useCreateAtom<ReadonlySet<string> | null>(null))
  const waiting = copied === "copied" && copiedSignal === source.signal
  const waitingStatus = useRef<HTMLDivElement>(null)
  useEffect(() => { if (waiting) waitingStatus.current?.focus() }, [waiting])
  const started = useCreateAtom<AbortSignal | null>(null)
  const lock = useCreateAtom<AbortSignal | null>(null)
  const mutation = useMutation({
    mutationKey: ["community", "onboarding-agent", harness], gcTime: 0, retry: false,
    mutationFn: async ({ assert, token }: { assert: ReturnType<typeof source.capture>; token: ReturnType<typeof origin.begin>["token"] }) => {
      assert()
      if (!machine && (!setup.pair || Date.parse(setup.pair.expiresAt) <= Date.now())) {
        const endpoint = reconnectMachine ? `/api/community/machines/${reconnectMachine.id}/reconnect` : "/api/community/machines/pair"
        const pair = await origin.request<Pair>(token, endpoint, { method: "POST", signal: assert.signal, assertActive: assert })
        assert()
        setSetup((current) => ({ ...(current.signal === assert.signal ? current : {}), signal: assert.signal, pair: { ...pair, machineId: reconnectMachine?.id } }))
      }
      if (!setup.code?.accessCode.expiresAt || Date.parse(setup.code.accessCode.expiresAt) <= Date.now()) {
        const code = await origin.request<AutomationAccessCodeCreateResponse>(token, "/api/community/automation/access-codes", {
          method: "POST", signal: assert.signal, assertActive: assert,
          body: JSON.stringify({
            name: "onboard",
            purpose: "onboarding",
            expiresIn: "1h",
            permissions: ONBOARDING_AGENT_PERMISSIONS,
          }),
        })
        assert()
        setSetup((current) => ({ ...(current.signal === assert.signal ? current : {}), signal: assert.signal, code }))
      }
      assert()
      setNow(Date.now())
      setCopied("idle")
      setBaselineBotIds(null)
    },
  })
  const mutate = mutation.mutateAsync
  const generate = useCallback(async () => {
    if (lock.get() === source.signal) return
    const assert = source.tryCapture()
    if (!assert) return
    assert()
    lock.set(assert.signal)
    try { await mutate({ assert, token: origin.begin().token }) }
    catch {}
    finally { if (lock.get() === assert.signal) lock.set(null) }
  }, [lock, source, origin, mutate])
  useEffect(() => {
    if (previewPrompt || !isSuccess || started.get() === source.signal) return
    if (!source.tryCapture()) return
    started.set(source.signal)
    void generate()
  }, [previewPrompt, isSuccess, started, source, generate])
  useEffect(() => {
    const refresh = () => setNow(Date.now())
    refresh()
    const timer = setInterval(refresh, 1000)
    window.addEventListener("focus", refresh)
    return () => { clearInterval(timer); window.removeEventListener("focus", refresh) }
  }, [setNow])
  const current = mutation.variables?.assert.signal === source.signal
  const pending = current && mutation.isPending
  const failed = current && mutation.isError && !(mutation.error instanceof DOMException && mutation.error.name === "AbortError")
  const createdButlerBot = waiting && baselineBotIds
    ? bots.find((bot) => !baselineBotIds.has(bot.id))
    : undefined

  useEffect(() => {
    if (!waiting || !machine || !createdButlerBot) return
    source.retire()
    setSetup({})
    onConnected({ botId: createdButlerBot.id, botName: createdButlerBot.name })
  }, [waiting, machine, createdButlerBot, source, setSetup, onConnected])

  const needsConnection = Boolean(isSuccess && setup.code && !machine && !setup.pair && !pending)
  const codeExpired = Boolean(!previewPrompt && setup.code && Date.parse(setup.code.accessCode.expiresAt ?? "") <= now)
  const pairExpired = Boolean(!previewPrompt && !machine && setup.pair && Date.parse(setup.pair.expiresAt) <= now)
  const ready = Boolean(previewPrompt || (setup.code && (machine || setup.pair) && !codeExpired && !pairExpired && !pending))
  const prompt = previewPrompt ?? (ready && setup.code ? buildOnboardingAgentPrompt({
    baseUrl: location.origin, harness, secret: setup.code.secret,
    ...(machine ? { machineId: machine.id } : { command: buildPairCommand(setup.pair!.tokenId, setup.pair!.machineId) }),
  }) : "")
  const exit = () => { source.retire(); setSetup({}); onExit() }
  const leave = (action: () => void) => { source.retire(); setSetup({}); action() }
  const handleCopy = useCallback(async () => {
    if (!prompt) return
    const assert = source.capture()
    try {
      assert()
      if (Date.parse(setup.code!.accessCode.expiresAt!) <= Date.now() || (!machine && Date.parse(setup.pair!.expiresAt) <= Date.now())) { setNow(Date.now()); return }
      await navigator.clipboard.writeText(prompt)
      assert()
      setBaselineBotIds((prev) => prev ?? new Set(bots.map((bot) => bot.id)))
      setCopiedSignal(assert.signal)
      setCopied("copied")
      onPromptCopied?.()
    } catch { try { assert(); setCopied("error") } catch {} }
  }, [prompt, source, setup.code, setup.pair, machine, bots, setNow, setBaselineBotIds, setCopiedSignal, setCopied, onPromptCopied])
  const handleManualCopy = useCallback(() => {
    if (!prompt || !setup.code) return
    if (Date.parse(setup.code.accessCode.expiresAt ?? "") <= Date.now() || (!machine && Date.parse(setup.pair?.expiresAt ?? "") <= Date.now())) {
      setNow(Date.now())
      return
    }
    setBaselineBotIds((prev) => prev ?? new Set(bots.map((bot) => bot.id)))
    setCopiedSignal(source.signal)
    setCopied("copied")
    onPromptCopied?.()
  }, [prompt, setup.code, setup.pair, machine, bots, source.signal, setNow, setBaselineBotIds, setCopiedSignal, setCopied, onPromptCopied])

  const enterNow = () => {
    source.retire()
    setSetup({})
    if (createdButlerBot) {
      onConnected({ botId: createdButlerBot.id, botName: createdButlerBot.name })
      return
    }
    const fallbackBot = bots[0]
    onConnected(fallbackBot ? { botId: fallbackBot.id, botName: fallbackBot.name, earlyExit: true } : { earlyExit: true })
  }

  return <Dialog open onOpenChange={(open) => { if (!open) exit() }}>
    <DialogContent data-testid="onboarding-agent-dialog" className="border-0 p-6 shadow-none ring-0 sm:max-w-xl">
      <div className="min-w-0 space-y-6 p-4 sm:p-6">
        <OnboardingProgress current={2} total={2} />
        <DialogHeader className="gap-3 text-left">
          <ProviderLogo provider={harness} className="size-8" />
          <DialogTitle className="text-2xl font-semibold tracking-tight">
            {waiting
              ? machine ? "Creating your first assistant" : "Waiting for your computer to connect"
              : `Set up with ${harnessLabel}`}
          </DialogTitle>
          <DialogDescription>
            {waiting
              ? machine
                ? `Computer online — opening your chat as soon as ${harnessLabel} finishes.`
                : `Paste into ${harnessLabel} — your assistant chat opens automatically.`
              : `Paste into ${harnessLabel} — Alook opens your assistant automatically.`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground sm:hidden">
          <div className="flex items-center gap-2 text-foreground">
            <Smartphone aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="font-medium">On mobile right now?</span>
          </div>
          <p>Send yourself a link to connect your computer later, or preview a live room first.</p>
          <div className="flex flex-wrap gap-2">
            <a
              href={MOBILE_LAPTOP_MAILTO}
              className={buttonVariants({ variant: "outline", size: "sm", className: "h-9 gap-1.5" })}
            >
              <Mail aria-hidden="true" className="size-3.5" />
              Email laptop link
            </a>
            {onExploreDemo ? (
              <Button type="button" variant="secondary" size="sm" className="h-9" onClick={() => leave(onExploreDemo)}>
                Explore demo first
              </Button>
            ) : null}
          </div>
        </div>
        {waiting && !codeExpired && !pairExpired ? <div ref={waitingStatus} tabIndex={-1} data-testid="onboarding-agent-waiting" role="status" className="flex flex-col gap-3 rounded-lg bg-muted/40 px-3.5 py-3 text-sm text-muted-foreground outline-none">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-2.5 text-foreground">
              {machine
                ? <Check aria-hidden className="size-4 shrink-0 text-approval-pass" />
                : <Loader2 aria-hidden className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />}
              {machine ? "Computer connected" : "Waiting for your computer to connect…"}
            </span>
            <Button type="button" variant="ghost" size="sm" className="h-9 text-foreground" onClick={handleCopy}><Copy aria-hidden className="size-3.5" />Copy again</Button>
          </div>
          {machine && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-2.5">
              <span className="flex items-center gap-2.5">
                <Loader2 aria-hidden className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                Waiting for your first assistant…
              </span>
              <Button type="button" variant="outline" size="sm" className="h-9" onClick={enterNow}>Open Alook now</Button>
            </div>
          )}
        </div> : <div className="space-y-3">
          {ready ? <>
            <PromptCopyPreview value={prompt} label={`Prompt for ${harnessLabel}`} testId="onboarding-agent-prompt" onCopy={handleCopy} onManualCopy={handleManualCopy} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div aria-label="Setup steps" className="flex flex-wrap items-center gap-1.5">
                <Badge variant="secondary">1 Copy</Badge>
                <ArrowRight aria-hidden="true" className="size-3 text-muted-foreground" />
                <Badge variant="secondary">2 Paste</Badge>
                <ArrowRight aria-hidden="true" className="size-3 text-muted-foreground" />
                <Badge variant="secondary">3 Auto-opens</Badge>
              </div>
              <Popover>
                <PopoverTrigger
                  openOnHover
                  delay={150}
                  render={<Button variant="ghost" size="sm" type="button" />}
                  className="-mx-2 h-9 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-8"
                >
                  <CircleHelp aria-hidden className="size-3.5 shrink-0" />
                  Is this safe?
                </PopoverTrigger>
                <PopoverContent
                  side="bottom"
                  align="end"
                  className="flex w-104 max-w-[calc(var(--app-safe-width)-2rem)] max-h-[calc(var(--app-overlay-safe-height)-2rem)] flex-col overflow-hidden p-0"
                >
                  <ScrollArea
                    className="flex min-h-0 flex-1 flex-col"
                    viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
                    contentClassName="flex flex-col gap-4 p-4 sm:p-6"
                  >
                    <div className="flex flex-col gap-2">
                      <PopoverTitle className="text-lg leading-tight tracking-[-0.015em]">Is this safe? What will my AI agent do?</PopoverTitle>
                      <p className="text-sm leading-relaxed text-muted-foreground">Your AI agent runs on your computer. This only lets your local agent send and receive Alook messages using your existing setup.</p>
                    </div>
                    <MachinePairMessageDiagram />
                    <div className="flex flex-col gap-2">
                      <h4 className="text-base font-semibold leading-tight">Your files stay on your computer</h4>
                      <p className="text-sm leading-relaxed text-muted-foreground">Alook never automatically uploads your local files.</p>
                    </div>
                  </ScrollArea>
                </PopoverContent>
              </Popover>
            </div>
            <div className="flex items-start gap-2 rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
              <Shield aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-foreground/75" />
              <span>
                Open-source{" "}
                <a
                  href="https://github.com/alookai/alook"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground underline underline-offset-3 hover:opacity-80"
                >
                  @alook/daemon
                </a>
                {" · No automatic local file sync · Optional local PII filters ("}
                <a
                  href="/security"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground underline underline-offset-3 hover:opacity-80"
                >
                  Security
                </a>
                {")."}
              </span>
            </div>
          </> : failed || isError || codeExpired || pairExpired || needsConnection ? <div className="space-y-3">
            <p role="alert" className="text-sm text-destructive">{codeExpired || pairExpired ? "This setup code expired. Refresh to get a new one." : needsConnection ? "Your computer went offline. Refresh to reconnect it." : "Couldn’t prepare the prompt. Try again, or switch to Manual."}</p>
            <Button type="button" variant="outline" size="lg" disabled={pending} onClick={() => { if (isError) void refetch(); else void generate() }}><RefreshCw aria-hidden className="size-4" />Try again</Button>
          </div> : <div role="status" aria-label="Preparing setup prompt"><Skeleton className="h-11 w-full" /></div>}
          {copied === "error" ? <p role="alert" className="text-sm text-destructive">Copy failed. Try again, or select the prompt and copy it.</p> : null}
        </div>}
        <Button type="button" variant="outline" size="lg" className="px-3" onClick={() => leave(onChooseAgent)}>Choose another AI agent</Button>
      </div>
    </DialogContent>
  </Dialog>
}

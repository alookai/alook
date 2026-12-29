"use client"

import { useRef, useState } from "react"
import * as m from "#paraglide/messages"
import { ExternalLink, LoaderCircle, RefreshCw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import {
  useHtmlPreviewBridge,
  useLocalPreviewSession,
  type HtmlPreviewAnnotateBindings,
  type LocalPreviewSession,
} from "@/hooks/community/use-html-preview-bridge"
import {
  buildLocalPreviewProxyUrl,
  extractLocalPreviewPath,
  formatLocalPreviewLabel,
  formatLocalPreviewOrigin,
  resolveLocalPreviewNavigatedUrl,
} from "@/lib/community/media/local-preview-url"
import { openExternalLink } from "@/lib/external-link"
import { AnnotateSidepanelShell } from "./annotate-sidepanel-shell"

const LOCAL_PREVIEW_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-modals"
const LOCAL_PREVIEW_ALLOW =
  "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
const CENTER_BOX_CLS = "flex size-full flex-col items-center justify-center text-center"
const OVERLAY_SPINNER_CLS =
  "pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-background/70 text-muted-foreground"
const FULL_SPINNER_CLS = "flex size-full items-center justify-center text-muted-foreground"
const ADDRESS_PILL_CLS = "max-w-full truncate rounded-md bg-muted/60 px-2 py-1 font-mono text-xs text-muted-foreground"

const LocalPreviewSpinner = ({ label, overlay = false }: { label: string; overlay?: boolean }) => (
  <div role="status" aria-label={label} className={overlay ? OVERLAY_SPINNER_CLS : FULL_SPINNER_CLS}>
    <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
  </div>
)

function LocalhostPreviewFrame({ session, proxyUrl, label, bindings, onReady, onFrameNavigate }: {
  session: LocalPreviewSession
  proxyUrl: string
  label: string
  bindings: HtmlPreviewAnnotateBindings
  onReady: () => void
  onFrameNavigate: (path: string) => void
}) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [initialProxyUrl] = useState(proxyUrl)
  const [frameLoaded, setFrameLoaded] = useState(false)
  const { handleFrameLoad } = useHtmlPreviewBridge({
    mounted: true, frameUrl: initialProxyUrl, frameRef,
    expectedOrigin: session.proxyOrigin, targetOrigin: session.proxyOrigin,
    bridgeToken: session.bridgeToken, skipReadyTimeout: true, onReady, ...bindings, onFrameNavigate,
  })
  return (
    <>
      {!frameLoaded && <LocalPreviewSpinner label={m.community_messages_local_preview_loading()} overlay />}
      <iframe
        ref={frameRef} title={label} src={initialProxyUrl}
        sandbox={LOCAL_PREVIEW_SANDBOX} allow={LOCAL_PREVIEW_ALLOW} referrerPolicy="no-referrer"
        onLoad={() => {
          setFrameLoaded(true)
          handleFrameLoad()
        }}
        className="block size-full min-h-0 flex-1 border-0 bg-background"
      />
    </>
  )
}

export function LocalhostSidepanelPane({
  targetUrl, sourceMessageId = null, sourceChannelId = null, onClose,
}: {
  targetUrl: string
  sourceMessageId?: string | null
  sourceChannelId?: string | null
  onClose: () => void
}) {
  const [confirmedUrl, setConfirmedUrl] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [frameNonce, setFrameNonce] = useState(0)
  const [readyKey, setReadyKey] = useState<string | null>(null)
  const [navState, setNavState] = useState<{ key: string; path: string | null }>({ key: targetUrl, path: null })

  const confirmed = confirmedUrl === targetUrl
  const preview = useLocalPreviewSession(targetUrl, attempt, confirmed, () => {
    void openExternalLink(targetUrl, { tauri: true })
    onClose()
  })
  const readySession = preview.status === "ready" ? preview.session : null
  const sessionKey = readySession?.sessionId ?? targetUrl
  const resetKey = readySession ? `${readySession.sessionId}:${frameNonce}` : null
  const currentUrl = resolveLocalPreviewNavigatedUrl(targetUrl, navState.key === sessionKey ? navState.path : null)
  const label = formatLocalPreviewLabel(currentUrl)
  const openExternally = () => void openExternalLink(currentUrl, { tauri: true })

  return (
    <AnnotateSidepanelShell
      targetRef={currentUrl} pillLabel={label} telemetrySurface="local_preview"
      resetKey={resetKey} canAnnotate={Boolean(resetKey && readyKey === resetKey)}
      currentPath={extractLocalPreviewPath(currentUrl)}
      sourceMessageId={sourceMessageId} sourceChannelId={sourceChannelId}
      toolbarLeading={(
        <div
          data-slot="local-preview-address"
          className="flex min-w-0 flex-1 items-center rounded-md bg-muted/60 px-2 py-1"
        >
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{label}</span>
        </div>
      )}
      toolbarActions={(
        <>
          <IconButton
            type="button" variant="ghost" size="icon-xs" tooltip="Reload preview" tooltipSide="bottom"
            disabled={!confirmed || preview.status === "loading"}
            onClick={() => (readySession ? setFrameNonce((p) => p + 1) : setAttempt((p) => p + 1))}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </IconButton>
          <IconButton
            type="button" variant="ghost" size="icon-xs"
            tooltip={m.community_messages_local_preview_action_open_browser()} tooltipSide="bottom"
            onClick={openExternally}
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </IconButton>
        </>
      )}
    >
      {(bindings) => (
        <div className="relative flex size-full min-h-0 flex-1 flex-col overflow-hidden">
          {!confirmed && (
            <div data-slot="local-preview-confirm" className={`${CENTER_BOX_CLS} gap-3 p-6`}>
              <div className="flex max-w-xs flex-col items-center gap-1.5">
                <p className="text-sm font-medium text-foreground">
                  {`Preview ${formatLocalPreviewOrigin(targetUrl)} in Alook?`}
                </p>
                <p className="text-xs text-muted-foreground">
                  {m.community_messages_local_preview_confirm_desc()}
                </p>
              </div>
              <span className={ADDRESS_PILL_CLS}>{label}</span>
              <div className="flex items-center gap-2 pt-1">
                <Button type="button" size="sm" onClick={() => setConfirmedUrl(targetUrl)}>
                  {m.community_messages_local_preview_action_open()}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={openExternally}>
                  {m.community_messages_local_preview_action_open_browser()}
                </Button>
              </div>
            </div>
          )}
          {confirmed && preview.status === "loading" && (
            <LocalPreviewSpinner label={m.community_messages_local_preview_opening()} />
          )}
          {confirmed && preview.status === "error" && (
            <div role="alert" className={`${CENTER_BOX_CLS} gap-2 p-4 text-sm text-muted-foreground`}>
              <span>
                {preview.errorKind === "limit"
                  ? "Too many local preview panels open (max 4)."
                  : "Couldn't reach this local server."}
              </span>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setAttempt((p) => p + 1)}>
                  {m.common_action_retry()}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={openExternally}>
                  {m.community_messages_local_preview_action_open_browser()}
                </Button>
              </div>
            </div>
          )}
          {readySession && (
            <LocalhostPreviewFrame
              key={resetKey} session={readySession}
              proxyUrl={buildLocalPreviewProxyUrl(readySession.proxyOrigin, currentUrl)}
              label={label} bindings={bindings} onReady={() => setReadyKey(resetKey)}
              onFrameNavigate={(path) => setNavState({ key: sessionKey, path })}
            />
          )}
        </div>
      )}
    </AnnotateSidepanelShell>
  )
}

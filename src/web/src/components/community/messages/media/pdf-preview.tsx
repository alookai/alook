"use client"

import * as m from "#paraglide/messages"
import { community_messages_pdf_error_page } from "#paraglide/messages/community_messages_pdf_error_page"
import { community_messages_pdf_loading } from "#paraglide/messages/community_messages_pdf_loading"
import { community_messages_pdf_loading_page } from "#paraglide/messages/community_messages_pdf_loading_page"
import { community_messages_pdf_loading_page_aria } from "#paraglide/messages/community_messages_pdf_loading_page_aria"
import { community_messages_pdf_page_aria } from "#paraglide/messages/community_messages_pdf_page_aria"
import { community_messages_pdf_rendered_page_aria } from "#paraglide/messages/community_messages_pdf_rendered_page_aria"
import { EmptyState } from "../../empty-state"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect, useRef } from "react"
import { FileWarning } from "lucide-react";
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import {
  getDocument,
  GlobalWorkerOptions,
  PDFWorker,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.mjs"
import { tid } from "@/lib/community/testids"

export const MAX_PDF_CANVAS_PIXELS = 4_000_000

GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  import.meta.url,
).toString()

type CanvasLayout = {
  cssWidth: number
  cssHeight: number
  outputScale: number
  pixelWidth: number
  pixelHeight: number
}

export function resolvePdfCanvasLayout(
  pageWidth: number,
  pageHeight: number,
  availableWidth: number,
  devicePixelRatio: number,
): CanvasLayout {
  const safePageWidth = Math.max(1, pageWidth)
  const safePageHeight = Math.max(1, pageHeight)
  const cssWidth = Math.max(1, availableWidth)
  const cssHeight = cssWidth * (safePageHeight / safePageWidth)
  const requestedScale = Math.min(Math.max(devicePixelRatio, 1), 2)
  const boundedScale = Math.sqrt(MAX_PDF_CANVAS_PIXELS / (cssWidth * cssHeight))
  const outputScale = Math.max(0.1, Math.min(requestedScale, boundedScale))

  return {
    cssWidth,
    cssHeight,
    outputScale,
    pixelWidth: Math.max(1, Math.floor(cssWidth * outputScale)),
    pixelHeight: Math.max(1, Math.floor(cssHeight * outputScale)),
  }
}

type DocumentState =
  | { status: "loading"; document: null; error: null }
  | { status: "ready"; document: PDFDocumentProxy; error: null }
  | { status: "error"; document: null; error: string }

function pdfErrorMessage(error: unknown): string {
  if (error instanceof Error && error.name === "PasswordException") {
    return m.community_messages_media_pdf_password_unsupported()
  }
  return m.community_messages_media_pdf_open_error()
}

function useElementWidth(ref: React.RefObject<HTMLDivElement | null>): number {
  const [width, setWidth] = useAtom(useCreateAtom(0))

  useEffect(() => {
    const element = ref.current
    if (!element) return
    const update = () => setWidth(Math.max(1, Math.floor(element.clientWidth)))
    update()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, setWidth])

  return width
}

function PdfPage({
  document,
  pageNumber,
  availableWidth,
}: {
  document: PDFDocumentProxy
  pageNumber: number
  availableWidth: number
}) {
  const containerRef = useRef<HTMLElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [nearby, setNearby] = useAtom(useCreateAtom(false))
  const [aspectRatio, setAspectRatio] = useAtom(useCreateAtom(8.5 / 11))
  const [status, setStatus] = useAtom(useCreateAtom<"idle" | "loading" | "ready" | "error">("idle"))

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    if (typeof IntersectionObserver === "undefined") {
      setNearby(true)
      return
    }
    const observer = new IntersectionObserver(
      ([entry]) => setNearby(entry?.isIntersecting === true),
      { rootMargin: "800px 0px" },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [setNearby])

  useEffect(() => {
    if (!nearby || availableWidth < 1) return
    let active = true
    let page: PDFPageProxy | null = null
    let renderTask: RenderTask | null = null
    const canvas = canvasRef.current
    setStatus("loading")

    void document.getPage(pageNumber)
      .then(async (nextPage) => {
        if (!active) {
          nextPage.cleanup()
          return
        }
        page = nextPage
        const baseViewport = page.getViewport({ scale: 1 })
        setAspectRatio(baseViewport.width / baseViewport.height)
        const layout = resolvePdfCanvasLayout(
          baseViewport.width,
          baseViewport.height,
          availableWidth,
          window.devicePixelRatio,
        )
        const viewport = page.getViewport({ scale: layout.cssWidth / baseViewport.width })
        if (!canvas) return
        canvas.width = layout.pixelWidth
        canvas.height = layout.pixelHeight
        canvas.style.width = `${layout.cssWidth}px`
        canvas.style.height = `${layout.cssHeight}px`
        renderTask = page.render({
          canvas,
          viewport,
          transform: layout.outputScale === 1
            ? undefined
            : [layout.outputScale, 0, 0, layout.outputScale, 0, 0],
        })
        await renderTask.promise
        if (active) setStatus("ready")
      })
      .catch((error: unknown) => {
        if (active && (!(error instanceof Error) || error.name !== "RenderingCancelledException")) {
          setStatus("error")
        }
      })

    return () => {
      active = false
      renderTask?.cancel()
      page?.cleanup()
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
    }
  }, [availableWidth, document, nearby, pageNumber, setAspectRatio, setStatus])

  return (
    <section
      ref={containerRef}
      data-testid={tid.pdfPreviewPage(pageNumber)}
      aria-label={community_messages_pdf_page_aria({ page: pageNumber })}
      className="relative w-full overflow-hidden rounded-lg bg-background shadow-(--e1)"
      style={{ aspectRatio }}
    >
      {status === "loading" && (
        <div
          role="status"
          aria-label={community_messages_pdf_loading_page_aria({ page: pageNumber })}
          aria-busy="true"
          className="absolute inset-0 flex flex-col gap-3 p-6"
        >
          <span className="sr-only">
            {community_messages_pdf_loading_page({ page: pageNumber })}
          </span>
          <Skeleton aria-hidden="true" className="h-5 w-1/3 rounded" />
          <Skeleton aria-hidden="true" className="h-3.5 w-full rounded" />
          <Skeleton aria-hidden="true" className="h-3.5 w-11/12 rounded" />
          <Skeleton aria-hidden="true" className="h-3.5 w-4/5 rounded" />
          <Skeleton aria-hidden="true" className="mt-2 flex-1 rounded-md" />
        </div>
      )}
      {status === "error" && (
        <div role="alert" className="absolute inset-0 flex flex-col px-4">
          <EmptyState icon={FileWarning} label={community_messages_pdf_error_page({ page: pageNumber })} />
        </div>
      )}
      <canvas
        ref={canvasRef}
        aria-label={community_messages_pdf_rendered_page_aria({ page: pageNumber })}
        className={status === "ready" ? "block h-auto w-full" : "invisible block h-auto w-full"}
      />
    </section>
  )
}

function PdfPages({ document }: { document: PDFDocumentProxy }) {
  const pagesRef = useRef<HTMLDivElement>(null)
  const availableWidth = useElementWidth(pagesRef)

  return (
    <div className="p-4">
      <div ref={pagesRef} className="mx-auto flex w-full max-w-5xl flex-col gap-4">
        {Array.from({ length: document.numPages }, (_, index) => (
          <PdfPage
            key={index + 1}
            document={document}
            pageNumber={index + 1}
            availableWidth={availableWidth}
          />
        ))}
      </div>
    </div>
  )
}

export function PdfPreview({ data }: { data: Uint8Array<ArrayBuffer> }) {
  const [state, setState] = useAtom(useCreateAtom<DocumentState>({
    status: "loading",
    document: null,
    error: null,
  }))

  useEffect(() => {
    let active = true
    const worker = new PDFWorker()
    let loadingTask: PDFDocumentLoadingTask | null = null
    setState({ status: "loading", document: null, error: null })

    try {
      loadingTask = getDocument({
        data: data.slice(),
        worker,
        useSystemFonts: true,
        useWasm: false,
        maxImageSize: MAX_PDF_CANVAS_PIXELS,
        canvasMaxAreaInBytes: MAX_PDF_CANVAS_PIXELS * 4,
      })
      void loadingTask.promise
        .then((document) => {
          if (active) setState({ status: "ready", document, error: null })
        })
        .catch((error: unknown) => {
          if (active) setState({ status: "error", document: null, error: pdfErrorMessage(error) })
        })
    } catch (error) {
      setState({ status: "error", document: null, error: pdfErrorMessage(error) })
    }

    return () => {
      active = false
      if (!loadingTask) {
        worker.destroy()
        return
      }
      void loadingTask.destroy().finally(() => {
        if (!worker.destroyed) worker.destroy()
      })
    }
  }, [data, setState])

  return (
    <ScrollArea
      className="min-h-0 flex-1 bg-muted/40"
      viewportProps={{ "data-testid": tid.pdfPreview }}
      contentClassName="min-h-full"
    >
      {state.status === "loading" && (
        <div
          data-testid={tid.pdfPreviewStatus}
          role="status"
          aria-label={community_messages_pdf_loading()}
          aria-busy="true"
          className="p-4"
        >
          <span className="sr-only">{community_messages_pdf_loading()}</span>
          <div aria-hidden="true" className="mx-auto flex w-full max-w-5xl flex-col gap-4">
            <div className="aspect-8.5/11 w-full space-y-3 rounded-lg bg-background p-6 shadow-(--e1)">
              <Skeleton className="h-5 w-1/3 rounded" />
              <Skeleton className="h-3.5 w-full rounded" />
              <Skeleton className="h-3.5 w-11/12 rounded" />
              <Skeleton className="h-3.5 w-4/5 rounded" />
              <Skeleton className="mt-4 h-1/2 w-full rounded-md" />
            </div>
          </div>
        </div>
      )}
      {state.status === "error" && (
        <div
          data-testid={tid.pdfPreviewStatus}
          role="alert"
          className="flex min-h-full flex-col px-4"
        >
          <EmptyState icon={FileWarning} label={state.error} />
        </div>
      )}
      {state.status === "ready" && (
        <PdfPages document={state.document} />
      )}
    </ScrollArea>
  )
}

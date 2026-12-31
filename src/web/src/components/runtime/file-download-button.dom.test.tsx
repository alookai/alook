import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render as renderLeaf, waitFor } from "@/test/react-dom-harness"
import { FileDownloadButton } from "./file-download-button"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
const service = vi.hoisted(() => ({ download: vi.fn(), success: vi.fn(), error: vi.fn() }))
vi.mock("@/lib/file-save", async importOriginal => ({ ...await importOriginal<object>(), downloadUrl: service.download }))
vi.mock("sonner", () => ({ toast: { success: service.success, error: service.error } }))
function render(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderLeaf(<CommunityTestProvider client={client}>{node}</CommunityTestProvider>)
}
afterEach(() => { vi.clearAllMocks() })
describe("file download control", () => {
  it.each(["saved", "started", "error", "cancelled"] as const)("announces %s truthfully", async status => {
    service.download.mockResolvedValue({ status })
    const view = render(<FileDownloadButton url="/file" filename="a.pdf">Get file</FileDownloadButton>)
    await act(async () => { view.getByRole("button").click() })
    const text = status === "saved" ? "Saved" : status === "started" ? "Download started" : status === "error" ? "Couldn’t save — retry" : ""
    await waitFor(() => expect(view.getByRole("status").textContent).toBe(text))
    if (status === "error") expect(service.error).toHaveBeenCalledWith(text)
    else if (status !== "cancelled") expect(service.success).toHaveBeenCalledWith(text)
    else { expect(service.error).not.toHaveBeenCalled(); expect(service.success).not.toHaveBeenCalled() }
  })
  it("announces the native share handoff and permits another download", async () => {
    service.download.mockResolvedValue({ status: "started", destination: "share" })
    const view = render(<FileDownloadButton url="/file" filename="a.pdf">Get file</FileDownloadButton>)
    await act(async () => { view.getByRole("button").click() })
    await waitFor(() => expect(view.getByRole("status")).toHaveTextContent("Share sheet opened"))
    expect(service.success).toHaveBeenCalledWith("Share sheet opened")
    expect(service.success).not.toHaveBeenCalledWith("Saved")
    await act(async () => { view.getByRole("button").click() })
    await waitFor(() => expect(service.download).toHaveBeenCalledTimes(2))
  })
  it("keeps the busy action cancellable and allows retry", async () => {
    service.download.mockImplementationOnce((_url, _name, { signal }) => new Promise(resolve => signal.addEventListener("abort", () => resolve({ status: "cancelled" }))))
      .mockResolvedValueOnce({ status: "started" })
    const view = render(<FileDownloadButton url="/file" filename="a.pdf">Get file</FileDownloadButton>)
    await act(async () => { view.getByRole("button").click() })
    await waitFor(() => expect(view.getByRole("button", { name: "Cancel download a.pdf" })).toBeEnabled())
    await act(async () => { view.getByRole("button").click() })
    await waitFor(() => expect(view.getByRole("status").textContent).toBe(""))
    await act(async () => { view.getByRole("button").click() })
    await waitFor(() => expect(view.getByRole("status")).toHaveTextContent("Download started"))
  })

  it("canonicalizes signed /media/v1/* attachment URLs to /api/... for explicit downloads", async () => {
    service.download.mockResolvedValueOnce({ status: "started" })
    const signedUrl = "/media/v1/c/c1/a/att1/file/eyJrIjoiYXR0In0.c2ln"
    const view = render(<FileDownloadButton url={signedUrl} filename="clip.mp4">Get clip</FileDownloadButton>)
    await act(async () => {
      view.getByRole("button").click()
    })
    await waitFor(() => expect(service.download).toHaveBeenCalledWith(
      "/api/community/channels/c1/attachments/att1",
      "clip.mp4",
      expect.any(Object),
    ))
  })

  it("never rewrites cross-origin URLs containing /media/v1/* paths into same-origin /api/... downloads", async () => {
    service.download.mockResolvedValueOnce({ status: "started" })
    const remoteUrl = "https://evil.example/media/v1/c/c1/a/att1/file/cat.png"
    const view = render(<FileDownloadButton url={remoteUrl} filename="cat.png">Get cat</FileDownloadButton>)
    await act(async () => {
      view.getByRole("button").click()
    })
    await waitFor(() => expect(service.download).toHaveBeenCalledWith(
      remoteUrl,
      "cat.png",
      expect.any(Object),
    ))
  })

  it("uses localized filename aria-label when rendered icon-only without tooltip", () => {
    const view = render(
      <FileDownloadButton url="/api/v1/files/report.txt" filename="report.txt">
        <span aria-hidden="true">↓</span>
      </FileDownloadButton>,
    )
    expect(view.getByRole("button", { name: "Download report.txt" })).toBeInTheDocument()
  })
})

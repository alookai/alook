import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { tid } from "@/lib/community/testids"

export default function PublicSharedPageLoading() {
  return (
    <main className="fixed inset-0 flex flex-col bg-background">
      <PageLoadingOverlay label="Opening page…" testId={tid.publicPageLoading} />
    </main>
  )
}

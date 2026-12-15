import { createWebWorkerHandler } from "./src/lib/worker-runtime"

const webHandler = createWebWorkerHandler()

export default {
  fetch: webHandler.fetch,
} satisfies ExportedHandler<CloudflareEnv>

import openNextHandler from "#open-next-worker"
import { createWebWorkerHandler } from "./src/lib/worker-runtime"

export { DOQueueHandler } from "#open-next-worker"

const webHandler = createWebWorkerHandler(openNextHandler)
export default {
  fetch: webHandler.fetch,
} satisfies ExportedHandler<CloudflareEnv>

interface OpenNextWorkerHandler<Env = unknown> {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>
}

declare const handler: OpenNextWorkerHandler<BlogCloudflareEnv>
export default handler

import {
  createStreamEngine,
  WEB_WS_DEFAULTS,
  type StreamEngineConfig,
  type StreamEngineCredentials,
  type StreamEngineErrorContext,
  type WebWsPhase,
} from "./stream-engine"

export { WEB_WS_DEFAULTS }
export type { StreamEngineCredentials, StreamEngineErrorContext, WebWsPhase }

export type WebWsControllerOptions = Omit<StreamEngineConfig, "baseUrl">

export function createWebWsController(options: WebWsControllerOptions) {
  const engine = createStreamEngine(options)
  return {
    start: engine.start,
    close: engine.close,
    pause: engine.pause,
    reconnect: engine.reconnect,
    resetAccount: engine.resetAccount,
    resetCredentials: engine.resetCredentials,
    invalidateAndRetire: engine.invalidateAndRetire,
    validateConnection: engine.validateConnection,
    send: (msg: object) => engine.sendPayload(msg, false),
    sendRaw: (payload: string) => engine.sendPayload(payload, false),
    publishPhase: engine.publishPhase,
    isAuthenticated: engine.isAuthenticated,
    getStatus: engine.getStatus,
  }
}

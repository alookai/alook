declare namespace Cloudflare {
  interface Env {
    NODE_ENV?: string
    DEV_API_URL?: string
    DEV_WS_DO_URL?: string
    ALOOK_SELF_HOSTED?: string
  }
}

interface CloudflareEnv {
  NODE_ENV?: string
  DEV_API_URL?: string
  DEV_WS_DO_URL?: string
  ALOOK_SELF_HOSTED?: string
}

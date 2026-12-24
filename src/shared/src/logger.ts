export type LogLevel = "debug" | "info" | "warn" | "error" | "silent"

const LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  silent: 4,
}

export interface LoggerOptions {
  service: string
  level?: LogLevel
  pretty?: boolean
}

const DRIZZLE_PARAMS_MESSAGE_RE = /\r?\nparams:[\s\S]*$/
const DRIZZLE_PARAMS_STACK_RE =
  /\r?\nparams:[\s\S]*?(?=\r?\n[ \t]+at\s+(?:async\s+)?(?:[^\n]+\([^)\n]*(?::\d+:\d+|<anonymous>|native)[^)\n]*\)|[^\s\n]+:\d+:\d+)|$)/g

export function stripDrizzleErrorParams(
  text: string,
  preserveStackFrames = false,
): string {
  if (!text.includes("Failed query:") || !text.includes("params:")) {
    return text
  }
  return preserveStackFrames
    ? text.replace(DRIZZLE_PARAMS_STACK_RE, "")
    : text.replace(DRIZZLE_PARAMS_MESSAGE_RE, "")
}

export function extractErrorCauseMessage(err: unknown): string | undefined {
  if (!(err instanceof Error) || err.cause === undefined) return undefined
  let cur: unknown = err.cause
  let lastText: string | undefined
  const seen = new Set<unknown>([err])
  for (let depth = 0; depth < 8 && cur !== undefined; depth += 1) {
    if (typeof cur === "string") {
      lastText = stripDrizzleErrorParams(cur)
      break
    }
    if (cur instanceof Error) {
      lastText = stripDrizzleErrorParams(cur.message)
      if (cur.cause === undefined || seen.has(cur.cause)) break
      seen.add(cur.cause)
      cur = cur.cause
      continue
    }
    break
  }
  return lastText
}

function serializeLoggedError(err: Error): {
  message: string
  cause?: string
  stack?: string
} {
  const rawMessage = err.message
  const message = stripDrizzleErrorParams(rawMessage)
  let stack = err.stack
  if (stack) {
    if (message !== rawMessage && stack.includes(rawMessage)) {
      stack = stack.replace(rawMessage, message)
    }
    stack = stripDrizzleErrorParams(stack, true)
  }
  const cause = extractErrorCauseMessage(err)
  return {
    message,
    ...(cause !== undefined ? { cause } : {}),
    stack,
  }
}

export class Logger {
  private readonly service: string
  private readonly level: number
  private readonly pretty: boolean
  private readonly fields: Record<string, unknown>

  constructor(opts: LoggerOptions, fields?: Record<string, unknown>) {
    this.service = opts.service
    this.level = LEVELS[opts.level ?? "info"]
    this.pretty = opts.pretty ?? false
    this.fields = fields ?? {}
  }

  debug(msg: string, ctx?: Record<string, unknown>): void {
    this.write("debug", msg, ctx)
  }

  info(msg: string, ctx?: Record<string, unknown>): void {
    this.write("info", msg, ctx)
  }

  warn(msg: string, ctx?: Record<string, unknown>): void {
    this.write("warn", msg, ctx)
  }

  error(msg: string, ctx?: Record<string, unknown>): void {
    this.write("error", msg, ctx)
  }

  child(fields: Record<string, unknown>): Logger {
    const merged = { ...this.fields, ...fields }
    const child = new Logger(
      { service: this.service, level: this.levelName(), pretty: this.pretty },
      merged,
    )
    return child
  }

  private levelName(): LogLevel {
    for (const [name, num] of Object.entries(LEVELS)) {
      if (num === this.level) return name as LogLevel
    }
    return "info"
  }

  private write(
    level: Exclude<LogLevel, "silent">,
    msg: string,
    ctx?: Record<string, unknown>,
  ): void {
    if (LEVELS[level] < this.level) return

    const entry: Record<string, unknown> = {
      level,
      msg,
      service: this.service,
      ...this.fields,
      ...ctx,
      ts: new Date().toISOString(),
    }

    for (const [k, v] of Object.entries(entry)) {
      if (v instanceof Error) {
        entry[k] = serializeLoggedError(v)
      } else if (typeof v === "string") {
        entry[k] = stripDrizzleErrorParams(v, true)
      }
    }

    const output: string | Record<string, unknown> = this.pretty
      ? (() => {
          const ts = (entry.ts as string).replace("T", " ").replace("Z", "")
          const lvl = (entry.level as string).toUpperCase().padEnd(5)
          const pairs = Object.entries(entry)
            .filter(([k]) => k !== "level" && k !== "msg" && k !== "service" && k !== "ts")
            .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
            .join(" ")
          return `${ts} ${lvl} [${entry.service}] ${entry.msg}${pairs ? " " + pairs : ""}`
        })()
      : entry

    if (level === "error") {
      console.error(output)
    } else if (level === "warn") {
      console.warn(output)
    } else {
      console.log(output)
    }
  }
}

export function createLogger(opts: LoggerOptions): Logger {
  return new Logger(opts)
}

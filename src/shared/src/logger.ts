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

const DRIZZLE_PARAMS_RE = /\r?\nparams:[\s\S]*$/
const MAX_SANITIZE_DEPTH = 4

export function stripDrizzleErrorParams(text: string): string {
  if (!text.includes("Failed query:") || !text.includes("params:")) {
    return text
  }
  return text.replace(DRIZZLE_PARAMS_RE, "")
}

export function extractErrorCauseMessage(err: unknown): string | undefined {
  if (!(err instanceof Error) || err.cause === undefined) return undefined
  let cur: unknown = err.cause
  let lastText: string | undefined
  const seen = new Set<unknown>([err])
  for (let depth = 0; depth < 8 && cur !== undefined; depth += 1) {
    if (seen.has(cur)) break
    seen.add(cur)
    if (typeof cur === "string") {
      const cleaned = stripDrizzleErrorParams(cur)
      if (cleaned.trim()) lastText = cleaned
      break
    }
    if (cur instanceof Error) {
      const cleaned = stripDrizzleErrorParams(cur.message)
      if (cleaned.trim()) lastText = cleaned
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
      stack = stack.replace(rawMessage, () => message)
    }
    stack = stripDrizzleErrorParams(stack)
  }
  const cause = extractErrorCauseMessage(err)
  return {
    message,
    ...(cause !== undefined ? { cause } : {}),
    stack,
  }
}

function isDrizzleLikeObject(obj: Record<string, unknown>): boolean {
  try {
    return (
      (typeof obj.query === "string" && "params" in obj)
      || (typeof obj.message === "string" && obj.message.includes("Failed query:"))
    )
  } catch {
    return false
  }
}

function sanitizeLogValue(
  value: unknown,
  seen: WeakSet<object>,
  depth = 0,
): unknown {
  if (value instanceof Error) return serializeLoggedError(value)
  if (typeof value === "string") return stripDrizzleErrorParams(value)
  if (typeof value !== "object" || value === null) return value
  if (value instanceof Date || value instanceof RegExp || value instanceof URL) return value
  if (seen.has(value)) return "[Circular]"
  if (depth >= MAX_SANITIZE_DEPTH) return "[MaxDepth]"
  seen.add(value)
  if (Array.isArray(value)) {
    const out = value.map((item) => sanitizeLogValue(item, seen, depth + 1))
    seen.delete(value)
    return out
  }
  const record = value as Record<string, unknown>
  const dropParams = isDrizzleLikeObject(record)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record)) {
    if (dropParams && key === "params") continue
    let propVal: unknown
    try {
      propVal = record[key]
    } catch {
      continue
    }
    out[key] = sanitizeLogValue(propVal, seen, depth + 1)
  }
  seen.delete(value)
  return out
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

    const seen = new WeakSet<object>()
    for (const [k, v] of Object.entries(entry)) {
      entry[k] = sanitizeLogValue(v, seen)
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

export function assertNever(value: never, context?: string): never {
  const label = context ? `${context}: ` : ""
  throw new Error(`Unexpected exhaustive value (${label}${String(value)})`)
}

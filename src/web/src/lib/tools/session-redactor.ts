export type RedactionOptions = { secrets: boolean; pii: boolean; paths: boolean; customTerms: string }
export type RedactionCounts = { secrets: number; pii: number; paths: number; custom: number; total: number }

export const DEFAULT_REDACTION_OPTIONS: RedactionOptions = { secrets: true, pii: true, paths: true, customTerms: "" }
export const createEmptyRedactionCounts = (): RedactionCounts => ({ secrets: 0, pii: 0, paths: 0, custom: 0, total: 0 })

export function addRedactionCounts(target: RedactionCounts, delta: RedactionCounts) {
  target.secrets += delta.secrets; target.pii += delta.pii; target.paths += delta.paths; target.custom += delta.custom; target.total += delta.total
}

type SecretRuleSpec = readonly [label: string, pattern: RegExp, replace: (...args: string[]) => string]
type RuleSpec = readonly [pattern: RegExp, replace: (...args: string[]) => string]

export const SECRET_RULES: readonly SecretRuleSpec[] = [
  ["PEM private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, () => "[REDACTED:PRIVATE_KEY]"],
  ["Anthropic API key", /\bsk-ant-[a-zA-Z0-9_-]{12,}/g, () => "[REDACTED:ANTHROPIC_KEY]"],
  ["Stripe secret key", /\b(?:sk_live|sk_test|rk_live|whsec)_[a-zA-Z0-9]{12,}/g, () => "[REDACTED:STRIPE_KEY]"],
  ["API secret key (sk-...)", /\bsk-(?:proj-|live-|test-)?[a-zA-Z0-9_-]{16,}/g, () => "[REDACTED:API_KEY]"],
  ["GitHub personal access token", /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}/g, () => "[REDACTED:GITHUB_TOKEN]"],
  ["GitHub fine-grained token", /\bgithub_pat_[a-zA-Z0-9_]{20,}/g, () => "[REDACTED:GITHUB_TOKEN]"],
  ["AWS access key ID", /\bAKIA[0-9A-Z]{16}\b/g, () => "[REDACTED:AWS_KEY]"],
  ["Slack token", /\bxox[baprs]-[a-zA-Z0-9-]{10,}/g, () => "[REDACTED:SLACK_TOKEN]"],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{20,}/g, () => "[REDACTED:GOOGLE_KEY]"],
  ["Service API token", /\b(?:sntrys|lin_api|secret)_[a-zA-Z0-9_-]{12,}/g, () => "[REDACTED:SERVICE_TOKEN]"],
  ["Bearer authorization token", /\b(Bearer\s+)(?!\[REDACTED:|\$\{)[a-zA-Z0-9._~+/-]{12,}=*/g, (_m, p) => `${p}[REDACTED:BEARER_TOKEN]`],
  ["database URL credentials", /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/(?!\[REDACTED:|\$\{)([^:\s/@]+):([^@\s/]+)@/gi, (_m, p) => `${p}://[REDACTED:DB_CREDS]@`],
  ["inline .env credential", /(\b[A-Z][A-Z0-9_]*(?:SECRET|API_KEY|ACCESS_KEY|TOKEN|PASSWORD)\s*=\s*)(["']?)(?!\[REDACTED:|\$\{)([^\s"'`]{6,})\2/g, (_m, p, q) => `${p}${q}[REDACTED:ENV_SECRET]${q}`],
  ["JSON secret field", /("(?:api_?key|secret(?:_?key)?|password|access_?token|auth_?token|private_?key)"\s*:\s*")((?!\[REDACTED:|\$\{)[^"\\\s]{8,})(")/gi, (_m, p, _v, s) => `${p}[REDACTED:JSON_SECRET]${s}`],
]

const PII_RULES: readonly RuleSpec[] = [
  [/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g, () => "[REDACTED:EMAIL]"],
  [/\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g, () => "[REDACTED:IP]"],
]

const PATH_RULES: readonly RuleSpec[] = [
  [/(\/Users\/)(?!\[REDACTED\])([^/\s"'`<>]+)/g, (_m, p) => `${p}[REDACTED]`],
  [/(\/home\/)(?!\[REDACTED\])([^/\s"'`<>]+)/g, (_m, p) => `${p}[REDACTED]`],
  [/([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))(?!\[REDACTED\])([^\\/\s"'`<>]+)/g, (_m, p) => `${p}[REDACTED]`],
]

export function detectSecretLabels(text: string): string[] {
  const labels: string[] = []
  for (const [label, pattern] of SECRET_RULES) {
    pattern.lastIndex = 0
    if (pattern.test(text) && !labels.includes(label)) labels.push(label)
    pattern.lastIndex = 0
  }
  return labels
}

export const hasHardcodedSecretValue = (text: string): boolean => detectSecretLabels(text).length > 0

const SECRET_REPLACE_RULES: readonly RuleSpec[] = SECRET_RULES.map(([, p, r]) => [p, r] as const)

function applyRuleSet(text: string, rules: readonly RuleSpec[]): { text: string; count: number } {
  let current = text
  let count = 0
  for (const [pattern, replace] of rules) {
    pattern.lastIndex = 0
    current = current.replace(pattern, (...args) => { count += 1; return replace(...(args as string[])) })
    pattern.lastIndex = 0
  }
  return { text: current, count }
}

export function redactText(input: string, options: RedactionOptions = DEFAULT_REDACTION_OPTIONS): { text: string; counts: RedactionCounts } {
  const counts = createEmptyRedactionCounts()
  if (!input) return { text: "", counts }
  let text = input
  if (options.secrets) { const r = applyRuleSet(text, SECRET_REPLACE_RULES); text = r.text; counts.secrets = r.count }
  if (options.pii) { const r = applyRuleSet(text, PII_RULES); text = r.text; counts.pii = r.count }
  if (options.paths) { const r = applyRuleSet(text, PATH_RULES); text = r.text; counts.paths = r.count }
  const terms = [...new Set(options.customTerms.split(",").map((s) => s.trim()).filter((s) => s.length >= 2))].sort((a, b) => b.length - a.length)
  if (terms.length > 0) {
    const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
    text = text.replace(new RegExp(escaped, "gi"), () => { counts.custom += 1; return "[REDACTED:CUSTOM]" })
  }
  counts.total = counts.secrets + counts.pii + counts.paths + counts.custom
  return { text, counts }
}

export const tokenizeRedactedText = (text: string) =>
  text ? text.split(/(\[REDACTED(?::[A-Z0-9_]+)?\])/g).filter(Boolean).map((s) => ({ text: s, redacted: s.startsWith("[REDACTED") && s.endsWith("]") })) : []

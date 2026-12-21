import { ComputerError, type ComputerPlatform } from "./contract.js";

const CONTROL_OR_FORMAT_RE = /\p{Cc}|\p{Cf}/gu;

const SECURITY_PROMPT_TOKENS = [
  "securityagent", "universalaccessauthwarn", "coreautha", "coreservicesuiagent",
  "corelocationagent", "usernotificationcenter",
  "com.apple.securityagent", "com.apple.universalaccessauthwarn", "com.apple.coreservicesuiagent",
  "com.apple.corelocationagent", "com.apple.usernotificationcenter",
  "credentialuibroker", "consentui", "consent.exe",
  "polkit", "polkit-gnome-authentication-agent", "polkit-kde-authentication-agent",
] as const;

const BLOCKED_APP_TOKENS = [
  "1password", "agilebits.onepassword", "bitwarden", "dashlane", "lastpass", "nordpass",
  "proton pass", "protonpass", "ch.proton.pass", "me.proton.pass",
  "keepass", "keychain access", "com.apple.keychainaccess",
] as const;

const MODIFIER_ALIASES: Readonly<Record<string, "ctrl" | "alt" | "shift" | "meta" | "cmdorctrl">> = {
  cmd: "meta", command: "meta", meta: "meta", super: "meta", win: "meta", windows: "meta",
  cmdorctrl: "cmdorctrl", opt: "alt", option: "alt", alt: "alt",
  ctrl: "ctrl", control: "ctrl", shift: "shift",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  escape: "esc", esc: "esc", delete: "del", del: "del", forwarddelete: "del",
  backspace: "backspace", bs: "backspace", return: "enter", enter: "enter",
  spacebar: "space", space: "space",
};

const BLOCKED_GLOBAL_COMBOS = new Set<string>([
  "meta+q", "meta+shift+q", "ctrl+meta+q", "alt+meta+esc", "alt+f4",
  "meta+l", "alt+ctrl+del", "alt+ctrl+backspace",
  ...Array.from({ length: 12 }, (_, i) => `alt+ctrl+f${i + 1}`),
]);

export const REDACTED_VALUE = "[REDACTED]";
export type AppBlockTarget = string | { name?: string; bundleId?: string; id?: string };

export function stripControlAndFormatChars(input: string): string {
  return input.replace(CONTROL_OR_FORMAT_RE, "");
}

function targetLabel(target: AppBlockTarget): string {
  const raw = typeof target === "string" ? target : (target.name ?? target.bundleId ?? target.id ?? "app");
  return stripControlAndFormatChars(raw).trim();
}

function matchesAnyToken(target: AppBlockTarget, tokens: readonly string[]): boolean {
  const candidates = typeof target === "string"
    ? [target]
    : [target.name, target.bundleId, target.id].filter((v): v is string => typeof v === "string");
  for (const raw of candidates) {
    const normalized = stripControlAndFormatChars(raw).toLowerCase().replace(/\s+/g, " ").trim();
    if (!normalized) continue;
    const compact = normalized.replace(/\s+/g, "");
    if (tokens.some((token) => normalized.includes(token) || compact.includes(token.replace(/\s+/g, "")))) {
      return true;
    }
  }
  return false;
}

export function isSecurityPromptApp(target: AppBlockTarget): boolean {
  return matchesAnyToken(target, SECURITY_PROMPT_TOKENS);
}

export function assertNotSecurityPrompt(target: AppBlockTarget): void {
  if (!isSecurityPromptApp(target)) return;
  throw new ComputerError(
    "security_prompt_blocked",
    `Automation is blocked for OS security prompt "${targetLabel(target)}".`,
    "Security and permission dialogs require direct user interaction.",
  );
}

export function isBlockedApp(target: AppBlockTarget): boolean {
  return matchesAnyToken(target, BLOCKED_APP_TOKENS);
}

export function assertAppAllowed(target: AppBlockTarget): void {
  assertNotSecurityPrompt(target);
  if (!isBlockedApp(target)) return;
  throw new ComputerError(
    "app_blocked",
    `Automation is blocked for sensitive credential manager "${targetLabel(target)}".`,
    "Password managers and system keychains are blocked to protect secrets.",
  );
}

export function normalizeKeyCombo(combo: string, platform: ComputerPlatform): string {
  const cleaned = stripControlAndFormatChars(combo).trim();
  if (!cleaned) return "";

  const parts: string[] = [];
  let current = "";
  for (const ch of cleaned) {
    if (ch === "+" && current.trim().length > 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) parts.push(current.trim());

  const modifiers = new Set<string>();
  let primaryKey = "";
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!.toLowerCase().replace(/[\s_-]+/g, "");
    const mapped = MODIFIER_ALIASES[token];
    const resolved = mapped === "cmdorctrl" ? (platform === "macos" ? "meta" : "ctrl") : mapped;
    if (resolved && i < parts.length - 1) modifiers.add(resolved);
    else if (resolved && parts.length === 1) primaryKey = resolved;
    else primaryKey = KEY_ALIASES[token] ?? token;
  }

  const sorted = [...modifiers].sort();
  return primaryKey ? [...sorted, primaryKey].join("+") : sorted.join("+");
}

export function isBlockedSystemShortcut(combo: string, platform: ComputerPlatform): boolean {
  const normalized = normalizeKeyCombo(combo, platform);
  return Boolean(normalized) && (BLOCKED_GLOBAL_COMBOS.has(normalized) || (platform === "linux" && normalized === "ctrl+q"));
}

export function assertKeyComboAllowed(
  combo: string,
  options: { platform: ComputerPlatform; allowSystemShortcut?: boolean },
): void {
  if (options.allowSystemShortcut === true || !isBlockedSystemShortcut(combo, options.platform)) return;
  throw new ComputerError(
    "system_shortcut_blocked",
    `System shortcut "${stripControlAndFormatChars(combo).trim()}" is blocked by safety policy.`,
    "Pass allowSystemShortcut: true to explicitly permit this shortcut.",
  );
}

export function maskSensitiveValue(isSensitive: boolean, value: string): string;
export function maskSensitiveValue(isSensitive: boolean, value: string | undefined): string | undefined;
export function maskSensitiveValue(isSensitive: boolean, value: string | undefined): string | undefined {
  return isSensitive ? REDACTED_VALUE : value;
}

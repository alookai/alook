import { ComputerError, type ComputerBounds, type ComputerPlatform } from "./contract.js";

const CONTROL_OR_FORMAT_RE = /\p{Cc}|\p{Cf}/gu;

const SECURITY_PROMPT_TOKENS = [
  "securityagent", "universalaccessauthwarn", "coreautha", "coreauthui",
  "coreservicesuiagent", "corelocationagent", "usernotificationcenter", "localauthentication",
  "com.apple.securityagent", "com.apple.universalaccessauthwarn", "com.apple.coreservicesuiagent",
  "com.apple.corelocationagent", "com.apple.usernotificationcenter", "com.apple.localauthentication.uiagent",
  "credentialuibroker", "consentui", "consent.exe",
  "polkit", "polkit-gnome-authentication-agent", "polkit-kde-authentication-agent",
  "hyprpolkitagent", "pinentry", "ssh-askpass",
] as const;

const BLOCKED_APP_TOKENS = [
  "1password", "agilebits.onepassword", "bitwarden", "dashlane", "lastpass", "nordpass",
  "proton pass", "protonpass", "ch.proton.pass", "me.proton.pass",
  "keepass", "keepassxc", "enpass", "keeper", "strongbox", "roboform",
  "seahorse", "kwallet", "keychain access", "com.apple.keychainaccess", "com.apple.passwords",
] as const;

const EXACT_BLOCKED_APP_NAMES = new Set(["passwords", "passwords.app"]);

const MODIFIER_ALIASES: Readonly<Record<string, "ctrl" | "alt" | "shift" | "meta" | "cmdorctrl">> = {
  cmd: "meta", command: "meta", meta: "meta", super: "meta", win: "meta", windows: "meta",
  cmdorctrl: "cmdorctrl", opt: "alt", option: "alt", alt: "alt",
  ctrl: "ctrl", control: "ctrl", shift: "shift",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  escape: "esc", esc: "esc", delete: "del", del: "del", forwarddelete: "del",
  backspace: "backspace", bs: "backspace", return: "enter", enter: "enter",
  spacebar: "space", space: "space", plus: "+",
};

interface BlockedComboRule {
  readonly reqMods: readonly string[];
  readonly key: string;
  readonly superset: boolean;
  readonly linuxOnly?: boolean;
}

const BLOCKED_COMBO_RULES: readonly BlockedComboRule[] = [
  { reqMods: ["meta"], key: "q", superset: true },
  { reqMods: ["alt", "meta"], key: "esc", superset: true },
  { reqMods: ["alt"], key: "f4", superset: true },
  { reqMods: ["meta"], key: "l", superset: false },
  { reqMods: ["alt", "ctrl"], key: "del", superset: true },
  { reqMods: ["alt", "ctrl"], key: "backspace", superset: true },
  ...Array.from({ length: 12 }, (_, i) => ({ reqMods: ["alt", "ctrl"], key: `f${i + 1}`, superset: true })),
  { reqMods: ["ctrl"], key: "q", superset: false, linuxOnly: true },
  { reqMods: ["ctrl", "shift"], key: "q", superset: false, linuxOnly: true },
];

export const REDACTED_VALUE = "[REDACTED]";
export type AppBlockTarget = string | { name?: string; bundleId?: string; id?: string };

export function stripControlAndFormatChars(input: string): string {
  return input.replace(CONTROL_OR_FORMAT_RE, "");
}

function targetLabel(target: AppBlockTarget): string {
  const raw = typeof target === "string" ? target : (target.name ?? target.bundleId ?? target.id ?? "app");
  return stripControlAndFormatChars(raw).trim();
}

function normalizedCandidates(target: AppBlockTarget): string[] {
  const list = typeof target === "string"
    ? [target]
    : [target.name, target.bundleId, target.id].filter((v): v is string => typeof v === "string");
  return list
    .map((raw) => stripControlAndFormatChars(raw).toLowerCase().replace(/\s+/g, " ").trim())
    .filter((v) => v.length > 0);
}

function matchesAnyToken(target: AppBlockTarget, tokens: readonly string[], exactNames?: ReadonlySet<string>): boolean {
  for (const normalized of normalizedCandidates(target)) {
    if (exactNames) {
      const base = normalized.replace(/[/\\]+$/g, "").split(/[/\\]/).pop() ?? normalized;
      if (exactNames.has(normalized) || exactNames.has(base)) return true;
    }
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
  return matchesAnyToken(target, BLOCKED_APP_TOKENS, EXACT_BLOCKED_APP_NAMES);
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

function parseKeyComboParts(combo: string, platform: ComputerPlatform): { mods: Set<string>; key: string } {
  const cleaned = stripControlAndFormatChars(combo).trim();
  if (!cleaned) {
    throw new ComputerError("invalid_argument", "Key combo must be a non-empty string.");
  }

  let rawTokens: string[];
  if (cleaned === "+") {
    rawTokens = ["+"];
  } else if (cleaned.endsWith("++")) {
    const prefix = cleaned.slice(0, -2);
    if (!prefix || prefix.endsWith("+")) {
      throw new ComputerError("invalid_argument", `Invalid key combo "${cleaned}": empty segment or duplicate "+" delimiter.`);
    }
    rawTokens = [...prefix.split("+"), "+"];
  } else {
    rawTokens = cleaned.split("+");
  }

  const mods = new Set<string>();
  const keys: string[] = [];
  for (const segment of rawTokens) {
    const trimmed = segment.trim();
    if (!trimmed) {
      throw new ComputerError("invalid_argument", `Invalid key combo "${cleaned}": empty segment or duplicate "+" delimiter.`);
    }
    const token =
      trimmed === "+" || trimmed === "-" || trimmed === "_"
        ? trimmed
        : trimmed.toLowerCase().replace(/[\s_-]+/g, "");
    if (!token) {
      throw new ComputerError("invalid_argument", `Invalid key combo "${cleaned}": empty key token.`);
    }
    const mapped = MODIFIER_ALIASES[token];
    if (mapped) {
      mods.add(mapped === "cmdorctrl" ? (platform === "macos" ? "meta" : "ctrl") : mapped);
    } else {
      keys.push(KEY_ALIASES[token] ?? token);
    }
  }

  if (keys.length > 1) {
    throw new ComputerError("invalid_argument", `Invalid key combo "${cleaned}": multiple non-modifier keys.`);
  }
  if (keys.length === 0) {
    if (rawTokens.length === 1 && mods.size === 1) {
      const solo = [...mods][0]!;
      mods.clear();
      return { mods, key: solo };
    }
    throw new ComputerError("invalid_argument", `Invalid key combo "${cleaned}": missing primary key.`);
  }
  return { mods, key: keys[0]! };
}

export function normalizeKeyCombo(combo: string, platform: ComputerPlatform): string {
  const { mods, key } = parseKeyComboParts(combo, platform);
  const sorted = [...mods].sort();
  return sorted.length > 0 ? `${sorted.join("+")}+${key}` : key;
}

export function isBlockedSystemShortcut(combo: string, platform: ComputerPlatform): boolean {
  let parsed: { mods: Set<string>; key: string };
  try {
    parsed = parseKeyComboParts(combo, platform);
  } catch {
    return false;
  }
  return BLOCKED_COMBO_RULES.some((rule) => {
    if (rule.linuxOnly && platform !== "linux") return false;
    if (rule.key !== parsed.key) return false;
    if (rule.superset) return rule.reqMods.every((m) => parsed.mods.has(m));
    return parsed.mods.size === rule.reqMods.length && rule.reqMods.every((m) => parsed.mods.has(m));
  });
}

export function assertKeyComboAllowed(
  combo: string,
  options: { platform: ComputerPlatform; allowSystemShortcut?: boolean },
): string {
  const canonical = normalizeKeyCombo(combo, options.platform);
  if (options.allowSystemShortcut !== true && isBlockedSystemShortcut(canonical, options.platform)) {
    throw new ComputerError(
      "system_shortcut_blocked",
      `System shortcut "${stripControlAndFormatChars(combo).trim()}" is blocked by safety policy.`,
      'Pass "allowSystemShortcut": true to explicitly permit this shortcut.',
    );
  }
  return canonical;
}

export function maskSensitiveValue(isSensitive: boolean, value: string): string;
export function maskSensitiveValue(isSensitive: boolean, value: string | undefined): string | undefined;
export function maskSensitiveValue(isSensitive: boolean, value: string | undefined): string | undefined {
  return isSensitive ? REDACTED_VALUE : value;
}

export function isPointInsideBounds(x: number, y: number, bounds: ComputerBounds): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (
    !Number.isFinite(bounds.x)
    || !Number.isFinite(bounds.y)
    || !Number.isFinite(bounds.width)
    || !Number.isFinite(bounds.height)
  ) {
    return false;
  }
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  return x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height;
}

export function assertPointInsideBounds(
  x: number,
  y: number,
  bounds: ComputerBounds,
  label = "Coordinate",
): void {
  if (isPointInsideBounds(x, y, bounds)) return;
  throw new ComputerError(
    "invalid_argument",
    `${label} (${x}, ${y}) is outside target window bounds (${bounds.x}, ${bounds.y}, ${bounds.width}x${bounds.height}).`,
    "Re-observe the window and choose coordinates strictly inside the target window.",
    { reason: "coordinate_out_of_bounds", x, y, bounds },
  );
}

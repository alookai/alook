import * as path from "node:path";

/** Higher precedence wins; credential layers always apply last. */
export interface EnvLayer {

  name: string;
  /** Higher overrides lower (among non-sensitive layers). */
  precedence: number;
  vars: Record<string, string | undefined>;
  /** Credential material: always wins. */
  sensitive?: boolean;
}

function isPlatformAbsoluteDir(dir: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]|^\\\\/.test(dir);
  }
  return dir.startsWith("/");
}

function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const normalized = pathApi.normalize(entry.trim());
  const { root } = pathApi.parse(normalized);
  const trimmed = normalized === root ? normalized : normalized.replace(/[\\/]+$/, "");
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * Append `fallbackDir` (default `path.dirname(process.execPath)`) as a trailing
 * `PATH` entry so Node-wrapped CLIs succeed on zero-host-Node hosts while
 * always letting any host `node` installed earlier in `PATH` win.
 */
export function appendFallbackPathDir(
  env: NodeJS.ProcessEnv,
  fallbackDir: string = path.dirname(process.execPath),
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  const trimmedDir = fallbackDir.trim();
  if (!trimmedDir || !isPlatformAbsoluteDir(trimmedDir, platform)) return next;

  const delimiter = platform === "win32" ? ";" : ":";
  const pathKey = platform === "win32"
    ? (Object.keys(next).find((k) => k.toUpperCase() === "PATH") ?? "PATH")
    : "PATH";
  const existing = next[pathKey];
  const entries = existing ? existing.split(delimiter).map((s) => s.trim()).filter(Boolean) : [];
  const target = normalizePathEntry(trimmedDir, platform);
  if (entries.some((entry) => normalizePathEntry(entry, platform) === target)) {
    return next;
  }
  next[pathKey] = entries.length > 0 ? `${entries.join(delimiter)}${delimiter}${trimmedDir}` : trimmedDir;
  return next;
}

/**
 * Merge `base` (e.g. process.env) with the given layers. Non-sensitive layers
 * apply in ascending precedence; sensitive layers apply last (so a misconfigured
 * lower layer can never shadow a voucher path or protected key). `undefined`
 * values are skipped (lets a layer "not set" a key without clobbering).
 */
export function mergeEnvLayers(base: NodeJS.ProcessEnv, layers: EnvLayer[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };

  const ordered = [
    ...layers.filter((l) => !l.sensitive).sort((a, b) => a.precedence - b.precedence),
    ...layers.filter((l) => l.sensitive).sort((a, b) => a.precedence - b.precedence),
  ];

  for (const layer of ordered) {
    for (const [k, v] of Object.entries(layer.vars)) {
      if (v === undefined) continue;
      env[k] = v;
    }
  }

  return env;
}

const NON_INTERACTIVE_GIT_ENV_DEFAULTS = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
} as const;

/**
 * Apply non-interactive git defaults to `env` without clobbering any explicit
 * non-blank override, and return only the keys that were defaulted.
 *
 * Matches OS env-key semantics: case-insensitive on `win32` (removing blank
 * mixed-case duplicates before setting the canonical key) and exact-case on
 * POSIX (where lowercase `git_editor` is ignored by git).
 */
export function applyNonInteractiveGitEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const injected: Record<string, string> = {};
  const isWin = platform === "win32";
  for (const [key, fallback] of Object.entries(NON_INTERACTIVE_GIT_ENV_DEFAULTS)) {
    if (isWin) {
      const upper = key.toUpperCase();
      let hasNonBlank = false;
      const blankKeys: string[] = [];
      for (const existingKey of Object.keys(env)) {
        if (existingKey.toUpperCase() !== upper) continue;
        const val = env[existingKey];
        if (typeof val === "string" && val.trim().length > 0) {
          hasNonBlank = true;
        } else {
          blankKeys.push(existingKey);
        }
      }
      if (hasNonBlank) continue;
      for (const blankKey of blankKeys) delete env[blankKey];
      env[key] = fallback;
      injected[key] = fallback;
    } else {
      const val = env[key];
      if (typeof val === "string" && val.trim().length > 0) continue;
      env[key] = fallback;
      injected[key] = fallback;
    }
  }
  return injected;
}

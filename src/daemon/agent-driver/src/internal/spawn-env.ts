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

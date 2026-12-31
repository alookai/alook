function normalizeHandleInput(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim();
}

export function pickUnusedCloneHandle(
  mainHandle: string,
  exclude: Iterable<string> = [],
): string {
  const normalizedMain = normalizeHandleInput(mainHandle);
  const excluded = new Set<string>();
  for (const item of exclude) {
    excluded.add(normalizeHandleInput(item).toLowerCase());
  }
  for (let n = 9999; n >= 0; n -= 1) {
    const candidate = `${normalizedMain}#${String(n).padStart(4, "0")}`;
    if (!excluded.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  throw new Error(
    `No unused clone handle suffix available for "${normalizedMain}" (all 10,000 suffixes excluded)`,
  );
}

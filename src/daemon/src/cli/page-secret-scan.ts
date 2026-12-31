const TEXT_EXTS = new Set([
  ".html", ".htm", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".md",
  ".ts", ".tsx", ".jsx", ".xml", ".yaml", ".yml", ".toml", ".csv",
]);
const BIN_MAGICS: ReadonlyArray<readonly number[]> = [
  [0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff], [0x47, 0x49, 0x46, 0x38],
  [0x77, 0x4f, 0x46, 0x46], [0x77, 0x4f, 0x46, 0x32],
];
const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isIdent = (c: number) => isAlnum(c) || c === 95;
const isTok = (c: number) => isIdent(c) || c === 45;
const isDashAlnum = (c: number) => isAlnum(c) || c === 45;
const isUp = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90);
const isB64 = (c: number) => isAlnum(c) || c === 43 || c === 47 || c === 61 || c === 45 || c === 95;
const RULES: ReadonlyArray<readonly [string, number, (c: number) => boolean, string, number?]> = [
  ["cmt_", 16, isTok, "Alook token (cmt_)"], ["aac_", 16, isTok, "Alook access code (aac_)"],
  ["sk-ant-", 16, isTok, "Anthropic API key (sk-ant-)"], ["sk-proj-", 20, isTok, "OpenAI API key (sk-)"],
  ["sk-", 20, isAlnum, "OpenAI API key (sk-)", 1], ["ghp_", 20, isAlnum, "GitHub token (ghp_)"],
  ["gho_", 20, isAlnum, "GitHub token (gho_)"], ["github_pat_", 20, isIdent, "GitHub PAT (github_pat_)"],
  ["AIza", 30, isTok, "Google API key (AIza)"], ["AKIA", 16, isUp, "AWS key (AKIA)", 2],
  ["xoxb-", 16, isDashAlnum, "Slack token (xoxb-)"], ["xoxp-", 16, isDashAlnum, "Slack token (xoxp-)"],
];

export function scanTextForSecret(text: string): string | null {
  if (!text) return null;
  for (const [prefix, min, pred, label, mode] of RULES) {
    for (let pos = 0; pos < text.length;) {
      const idx = text.indexOf(prefix, pos);
      if (idx === -1) break;
      const s = idx + prefix.length;
      if (idx > 0 && (mode === 2 ? isAlnum : isIdent)(text.charCodeAt(idx - 1))) {
        pos = s;
        continue;
      }
      let i = s;
      while (i < text.length && pred(text.charCodeAt(i))) i += 1;
      const ok = mode === 1 ? !text.startsWith("ant-", s) && i - s >= min && text.charCodeAt(i) !== 45
        : mode === 2 ? i - s === min && (i >= text.length || !isAlnum(text.charCodeAt(i))) : i - s >= min;
      if (ok) return label;
      pos = Math.max(s, i - prefix.length + 1);
    }
  }
  for (let pos = 0, idx; (idx = text.indexOf("-----BEGIN ", pos)) !== -1; pos = idx + 11) {
    if (text.slice(idx + 11, idx + 75).includes("PRIVATE KEY-----")) return "PEM private key";
  }
  return null;
}

function scanBase64(text: string): string | null {
  for (let pos = 0, budget = 2 * 1024 * 1024; pos < text.length && budget > 0;) {
    const idx = text.indexOf(";", pos);
    if (idx === -1) return null;
    if (text.slice(idx, idx + 8).toLowerCase() !== ";base64,") {
      pos = idx + 1;
      continue;
    }
    let cur = idx + 8;
    while (cur < text.length && (isB64(text.charCodeAt(cur)) || text.charCodeAt(cur) <= 32)) cur += 1;
    const maxC = Math.min(256 * 1024, Math.floor((budget * 4) / 3) + 4);
    const b64 = text.slice(idx + 8, cur).replace(/\s+/g, "").slice(0, maxC).replaceAll("-", "+").replaceAll("_", "/");
    pos = Math.max(cur, idx + 9);
    const head = b64.length >= 24 ? Buffer.from(b64.slice(0, 24), "base64") : null;
    const isWebp = head?.subarray(0, 4).toString("ascii") === "RIFF"
      && head.subarray(8, 12).toString("ascii") === "WEBP";
    if (!head || isWebp || BIN_MAGICS.some((m) => m.every((b, i) => head[i] === b))) continue;
    budget -= Math.ceil((b64.length * 3) / 4);
    const hit = scanTextForSecret(Buffer.from(b64, "base64").toString("utf8"));
    if (hit) return `${hit} (base64-encoded)`;
  }
  return null;
}

export function assertNoPageSecrets(entries: ReadonlyArray<{ path: string; data: Uint8Array }>): void {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (const e of entries) {
    const dot = e.path.lastIndexOf(".");
    if (dot === -1 || !TEXT_EXTS.has(e.path.slice(dot).toLowerCase())) continue;
    const text = decoder.decode(e.data);
    const hit = scanTextForSecret(text) ?? scanBase64(text);
    if (hit) throw new Error(`Page upload blocked: secret detected in ${e.path} (${hit}). Remove it.`);
  }
}

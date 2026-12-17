import { ID_NUMBERS_SOURCE } from "./id-numbers.js";
import { PHONE_NUMBERS_SOURCE } from "./phone-numbers.js";

export const PII_DEFAULTS = [
  {
    id: "builtin.secrets", name: "Keys", description: "Blocks keys, tokens and passwords.",
    source: String.raw`export default (text: string): boolean => {
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(text)) return true;
  if (/(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}|[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[abposr]-[0-9A-Za-z-]{10,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9_+\/-]{20,}={0,2}|sb_(?:publishable|secret)_[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|(?:cmk|cmt|crk|vch)_[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/.test(text)) return true;
  if (text.includes("eyJ") && /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/.test(text)) return true;
  const authRe = /(\b(?:Authorization\s*:\s*)?(?:Bearer|Basic)\s+)[A-Za-z0-9._~+\/-]+={0,2}/gi;
  let m: RegExpExecArray | null;
  while ((m = authRe.exec(text)) !== null) if (/Authorization/i.test(m[1]) || m[0].length - m[1].length >= 8) return true;
  if (text.includes("://") && text.includes("@") && /(?<![A-Za-z0-9+.-])[0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#"'<>]*:[^\s@/?#"'<>]{3,}@/.test(text)) return true;
  if (text.includes(":") || text.includes("=")) {
    const runRe = /[A-Za-z0-9_.-]+/g, keyRe = /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|credential)/i, suffixRe = /(["']?\s*[:=]\s*["']?)([A-Za-z0-9_\-./+=~!@#%^&*]{8,})/y;
    while ((m = runRe.exec(text)) !== null) {
      const runEnd = m.index + m[0].length, field = m[0].replace(/^[.-]+/, "");
      if (!field || !keyRe.test(field)) continue;
      suffixRe.lastIndex = runEnd;
      const suffixMatch = suffixRe.exec(text);
      if (!suffixMatch) continue;
      const value = suffixMatch[2];
      runRe.lastIndex = runEnd + suffixMatch[0].length;
      if (!/(?:id|ids|uuid|guid|hash|digest|checksum|cursor)$/i.test(field) && !/^(?:process\.env|os\.)/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value)) return true;
    }
  }
  return false;
};`,
  },
  {
    id: "builtin.emails", name: "Email addresses", description: "Blocks email addresses.",
    source: String.raw`export default (text: string): boolean => {
  if (!text.includes("@")) return false;
  const re = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9_%+-]|\.[A-Za-z0-9-])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) if (!/\.(?:png|jpe?g|gif|webp|svg|txt|md|tsx?|jsx?|json|css|log)$/i.test(m[0])) return true;
  return false;
};`,
  },
  {
    id: "builtin.id-cards", name: "ID numbers", description: "Blocks supported ID, social-security and personal tax numbers.",
    source: ID_NUMBERS_SOURCE,
  },
  {
    id: "builtin.phones", name: "Phone numbers", description: "Blocks phone numbers.",
    source: PHONE_NUMBERS_SOURCE,
  },
  {
    id: "builtin.bank-cards", name: "Bank cards", description: "Blocks bank card numbers.",
    source: String.raw`export default (text: string): boolean => {
  const re = /(?<![A-Za-z0-9])[3-6](?:[ -]?\d){12,18}(?![A-Za-z0-9])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const value = m[0], offset = m.index;
    const before = text.slice(Math.max(0, offset - 37), offset).match(/[a-fA-F0-9-]+$/)?.[0] || "";
    const after = text.slice(offset + value.length, offset + value.length + 37).match(/^[a-fA-F0-9-]+/)?.[0] || "";
    if (/^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/.test(before + value + after)) continue;
    const digits = value.replace(/[ -]/g, "");
    let sum = 0, twice = false;
    for (let i = digits.length - 1; i >= 0; i--) { let n = +digits[i]; if (twice) { n *= 2; if (n > 9) n -= 9; } sum += n; twice = !twice; }
    if (sum % 10 === 0) return true;
  }
  return false;
};`,
  },
] as const;

// SHA-256 digests of every previously shipped unmodified built-in source (v1 #1068 and v2 #2031)
// so existing on-disk pipelines.json files auto-upgrade seamlessly to the pure boolean built-ins.
export const LEGACY_BUILTIN_SOURCE_SHA256: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["builtin.secrets", new Set([
    "464bce6a429086972e18c39ae55eb55222399b4ffc4ef8365dbf3b41d5f593e9",
    "2c7b1262e475568353fbd6364faf00e3c660bd77855589958057fed9c05b1286",
  ])],
  ["builtin.emails", new Set([
    "8cc97e8d7a3a7a17f6d5b5dc515b62a7e0ede45a94fcb2e1a88620cef8c5a6c1",
  ])],
  ["builtin.id-cards", new Set([
    "873edd00d9843fca001191529cd5edd1b9c82251cbcb885fab8cb01f9e75da74",
    "b2d0a0cc632099ebccb06b1794afc727725a95d35762174f76bef4926c376f72",
  ])],
  ["builtin.phones", new Set([
    "bf44b9feed1c3f5278ab26d2acf7450ae965065cad5f2cc843718c2d46bd8a4e",
    "efb042028093995cc303021c2780973aa16b4906add556cd1507a631ea011e06",
    "7103e999a195b5703dc9d3e1d747caaf04afad819c9d96952b1ca57c97069265",
  ])],
  ["builtin.bank-cards", new Set([
    "534535580c3110934cbf863d7cdb23a61329a6c090dfabfd5a9290acdc1ac9e4",
    "7969fdcbd8cdffa5916eca02b03fa53072c51abc5ea89ddeba07fb5f9cc3a76a",
  ])],
]);

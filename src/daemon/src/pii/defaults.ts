import { ID_NUMBERS_SOURCE } from "./id-numbers.js";
import { PHONE_NUMBERS_SOURCE } from "./phone-numbers.js";

export const PII_DEFAULTS = [
  {
    id: "builtin.secrets", name: "Keys", description: "Blocks keys, tokens and passwords.",
    source: String.raw`export default (text: string): boolean => {
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(text)) return true;
  if (/(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}|[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[abposr]-[0-9A-Za-z-]{10,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9_+\/-]{20,}={0,2}|sb_(?:publishable|secret)_[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|(?:cmk|cmt|crk|vch)_[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/.test(text)) return true;
  if (text.includes("eyJ") && /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/.test(text)) return true;
  const b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const isBasic = (tok: string): boolean => {
    const len = tok.length;
    if (len < 8 || len % 4 === 1) return false;
    let end = len;
    if (tok[end - 1] === "=") { if (len % 4 !== 0) return false; end--; if (tok[end - 1] === "=") end--; }
    const out: number[] = [];
    for (let i = 0; i < end; i += 4) {
      const rem = end - i, v0 = b64.indexOf(tok[i]), v1 = b64.indexOf(tok[i + 1]);
      const v2 = rem > 2 ? b64.indexOf(tok[i + 2]) : 0, v3 = rem > 3 ? b64.indexOf(tok[i + 3]) : 0;
      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0 || (rem === 2 && (v1 & 15) !== 0) || (rem === 3 && (v2 & 3) !== 0)) return false;
      out.push((v0 << 2) | (v1 >> 4));
      if (rem > 2) out.push(((v1 & 15) << 4) | (v2 >> 2));
      if (rem > 3) out.push(((v2 & 3) << 6) | v3);
    }
    let colon = -1, cred = false, nonAscii = false;
    for (let i = 0; i < out.length;) {
      const b = out[i];
      if (b < 32 || b === 127) return false;
      if (b < 127) {
        if (b === 58 && colon === -1) colon = i; else if (b !== 32) cred = true;
        i++;
      } else if (b >= 0xc2 && b <= 0xdf) {
        if (i + 1 >= out.length) return false;
        const b1 = out[i + 1];
        if ((b1 & 0xc0) !== 0x80 || (b === 0xc2 && b1 < 0xa0)) return false;
        cred = true; nonAscii = true; i += 2;
      } else if (b >= 0xe0 && b <= 0xef) {
        if (i + 2 >= out.length) return false;
        const b1 = out[i + 1], b2 = out[i + 2];
        if ((b2 & 0xc0) !== 0x80 || (b === 0xe0 ? b1 < 0xa0 || b1 > 0xbf : b === 0xed ? b1 < 0x80 || b1 > 0x9f : (b1 & 0xc0) !== 0x80)) return false;
        cred = true; nonAscii = true; i += 3;
      } else if (b >= 0xf0 && b <= 0xf4) {
        if (i + 3 >= out.length) return false;
        const b1 = out[i + 1], b2 = out[i + 2], b3 = out[i + 3];
        if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 || (b === 0xf0 ? b1 < 0x90 || b1 > 0xbf : b === 0xf4 ? b1 < 0x80 || b1 > 0x8f : (b1 & 0xc0) !== 0x80)) return false;
        cred = true; nonAscii = true; i += 4;
      } else return false;
    }
    return colon !== -1 && cred && (colon > 0 || !/^[A-Z][a-z]+$/.test(tok)) && (!nonAscii || !/^[a-z]+$/.test(tok));
  };
  const isBearer = (tok: string): boolean => {
    if (tok.length < 8 || /^\d{4}-\d{2}-\d{2}$/.test(tok)) return false;
    if (tok.length >= 24 || /\d/.test(tok) || /[_+\/=~.]/.test(tok) || /-[^-]*-/.test(tok) || /^[A-Z]{16,}$/.test(tok)) return true;
    return /[A-Z][^A-Z]*[A-Z]/.test(tok) && /[a-z][^a-z]*[a-z]/.test(tok) && !/^(?:[A-Z][a-z]{2,}(?:[A-Z][a-z]{2,})*|[A-Z][a-z]+(?:-[A-Z][a-z]+)*)$/.test(tok);
  };
  const authRe = /\b(Authorization["']?[ \t]*:[ \t]*["']?)?(Bearer|Basic)[ \t]+((?:[A-Za-z0-9_~+\/-]|\.(?=[A-Za-z0-9_~+\/-]))+={0,2})/gi;
  let m: RegExpExecArray | null;
  while ((m = authRe.exec(text)) !== null) {
    if (m[1] || (/^basic$/i.test(m[2]) ? isBasic(m[3]) : isBearer(m[3]))) return true;
  }
  if (text.includes("://") && text.includes("@")) {
    const urlRe = /(?<![A-Za-z0-9+.-])[0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#"'<>]*:([^\s@/?#"'<>]{3,})@/g;
    while ((m = urlRe.exec(text)) !== null) if (!/^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(m[1])) return true;
  }
  if (text.includes(":") || text.includes("=")) {
    const runRe = /[A-Za-z0-9_.-]+/g, keyRe = /(?:password(?!less)|passwd|secret(?!ar(?:y|iat)|ion)|token(?!iz)|api[_-]?key|access[_-]?key|credential)/i;
    const suffixRe = /(["']?[ \t]*[:=][ \t]*["']?)([A-Za-z0-9_\-./+=~!@#%^&*]{8,})/y;
    const meta = "At|Date|Time|Timestamp|Ttl|Expir(?:y|es|ation)|Timeout|Duration|Count|Len|Length|Size|Limit|Min|Max|Path|File|Dir|Url|Uri|Endpoint|Type|Kind|Status|State|Mode|Version|Format|Policy|Enabled|Disabled|Required|Created|Updated|Modified|Deleted|Rotated|Revoked";
    const igFieldCiRe = new RegExp("(?:id|ids|uuid|guid|hash|digest|checksum|cursor|[_.-](?:" + meta + "))$", "i");
    const igFieldCsRe = new RegExp("(?:" + meta + ")$");
    while ((m = runRe.exec(text)) !== null) {
      const runEnd = m.index + m[0].length, field = m[0].replace(/^[.-]+/, "");
      if (!field || !keyRe.test(field) || igFieldCiRe.test(field) || igFieldCsRe.test(field)) continue;
      suffixRe.lastIndex = runEnd;
      const suffixMatch = suffixRe.exec(text);
      if (!suffixMatch) continue;
      const value = suffixMatch[2];
      runRe.lastIndex = runEnd + suffixMatch[0].length;
      if (!/^(?:process\.env|import\.meta\.env|os\.|Bun\.env|Deno\.env)/.test(value) && !/^\d{4}-\d{2}-\d{2}(?:T\d{2})?$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value)) return true;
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
  const extRe = /\.(?:png|jpe?g|gif|webp|avif|heic|heif|svg|ico|bmp|tiff?|pdf|woff|ttf|otf|txt|mdx?|docx|xlsx|pptx|csv|tsv|tsx?|jsx?|mjs|cjs|mts|cts|json|ya?ml|toml|xml|html?|css|scss|less|wasm|log|lock|map)$/i;
  const verRe = /@v?\d+\.\d+(?:\.\d+)*\.(?:alpha|beta|rc|canary|nightly|snapshot|next|latest|pre)$/i;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) if (!extRe.test(m[0]) && !verRe.test(m[0])) return true;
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
  const re = /(?<![A-Za-z0-9]|\d\.|\d-)(?:[2-6]\d{12,18}|[2-6]\d{3}([- ])\d{4}\1\d{4}\1\d{1,4}(?:\1\d{1,3})?|[3-6]\d{3}([- ])\d{6}\2\d{4,5})(?![A-Za-z0-9]|\.\d|-\d)/g;
  const binRe = /^(?:4(?:\d{12}|\d{15}|\d{18})|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)\d{12}|3[47]\d{13}|62\d{14,17}|(?:50(?:67|8\d)|60\d\d|64[4-9]\d|65\d\d)\d{12,15}|35(?:2[89]|[3-8]\d)\d{12,15}|3(?:0[0-5]\d|095|[689]\d\d)\d{10,15}|(?:50(?:18|20|38)|5[6-8]\d\d|6(?:304|706|759|76[1-3]))\d{9,15}|67677[04]\d{7,13})$/;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const digits = m[0].replace(/[ -]/g, "");
    if (!binRe.test(digits)) continue;
    let sum = 0, twice = false;
    for (let i = digits.length - 1; i >= 0; i--) { let n = +digits[i]; if (twice) { n *= 2; if (n > 9) n -= 9; } sum += n; twice = !twice; }
    if (sum % 10 === 0) return true;
  }
  return false;
};`,
  },
] as const;

// SHA-256 digests of every previously shipped unmodified built-in source (v1 #1068, v2 #2031, v3 #2265)
// so existing on-disk pipelines.json files auto-upgrade seamlessly to the current built-ins.
export const LEGACY_BUILTIN_SOURCE_SHA256: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["builtin.secrets", new Set([
    "464bce6a429086972e18c39ae55eb55222399b4ffc4ef8365dbf3b41d5f593e9",
    "2c7b1262e475568353fbd6364faf00e3c660bd77855589958057fed9c05b1286",
    "bd1a3b6a55a79868473c8e583f2c175d8cf21f6cba114d41fe0f32a6435396e5",
  ])],
  ["builtin.emails", new Set([
    "8cc97e8d7a3a7a17f6d5b5dc515b62a7e0ede45a94fcb2e1a88620cef8c5a6c1",
    "10cbb65a22a1a48ed3a80ccfbd2cbfcadb92c71d2a172f1ad6234ca5394fd2f1",
  ])],
  ["builtin.id-cards", new Set([
    "873edd00d9843fca001191529cd5edd1b9c82251cbcb885fab8cb01f9e75da74",
    "b2d0a0cc632099ebccb06b1794afc727725a95d35762174f76bef4926c376f72",
    "7d3f69c5fd230a2de65ca9ff78cf5db7edd152d2259ead829ed83ff1afb806bd",
  ])],
  ["builtin.phones", new Set([
    "bf44b9feed1c3f5278ab26d2acf7450ae965065cad5f2cc843718c2d46bd8a4e",
    "efb042028093995cc303021c2780973aa16b4906add556cd1507a631ea011e06",
    "7103e999a195b5703dc9d3e1d747caaf04afad819c9d96952b1ca57c97069265",
    "580187e1d6d79e99eac1321e07607cdd4c225690b4f296723fbd92f0b7044c4e",
  ])],
  ["builtin.bank-cards", new Set([
    "534535580c3110934cbf863d7cdb23a61329a6c090dfabfd5a9290acdc1ac9e4",
    "7969fdcbd8cdffa5916eca02b03fa53072c51abc5ea89ddeba07fb5f9cc3a76a",
    "e4151419e38a3118d642be839a5c3d5cbafdbe4816d4207a19fd38d3406a2762",
  ])],
]);

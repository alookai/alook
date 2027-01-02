import { transform } from "sucrase";
import { PII_DEFAULTS } from "./defaults.js";
import { PHONE_NUMBER_PLANS } from "./phone-number-plans.js";

export type NativeBuiltinFn = (text: string) => boolean;

export function transpilePiiSource(source: string): string {
  return transform(source, { transforms: ["typescript", "imports"], disableESTransforms: true }).code;
}

const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_RE = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const API_KEY_HINT_RE = new RegExp(
  "(?:" + [
    "sk-", "_sk_", "gh[pousr]_", "github_pat_", "glpat-", "AIza", "xox[abposr]-",
    "(?:pk|sk|rk)_(?:live|test)_", "sb_", "whsec_", "A(?:KIA|SIA)", "hf_", "gsk_",
    "xai-", "npm_", "pypi-", "dop_v1_", "SG\\.", "(?:cmk|cmt|crk|vch)_",
  ].join("|") + ")",
);
const API_KEY_RE = /(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}|[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[abposr]-[0-9A-Za-z-]{10,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9_+\/-]{20,}={0,2}|sb_(?:publishable|secret)_[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|(?:cmk|cmt|crk|vch)_[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/;
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/;
const AUTH_SCHEME_HINT_RE = /\b(?:bearer|basic)[ \t]/i;
const AUTH_TOKEN_RE = /\b(Authorization["']?[ \t]*:[ \t]*["']?)?(Bearer|Basic)[ \t]+((?:[A-Za-z0-9_~+\/-]|\.(?=[A-Za-z0-9_~+\/-]))+={0,2})/gi;
const AUTH_BASIC_SCHEME_RE = /^basic$/i;
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const TITLE_WORD_RE = /^[A-Z][a-z]+$/;
const LOWER_WORD_RE = /^[a-z]+$/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const BEARER_SYMBOL_RE = /[_+\/=~.]/;
const BEARER_MULTI_HYPHEN_RE = /-[^-]*-/;
const BEARER_ALL_UPPER_RE = /^[A-Z]{16,}$/;
const BEARER_UPPER2_RE = /[A-Z][^A-Z]*[A-Z]/;
const BEARER_LOWER2_RE = /[a-z][^a-z]*[a-z]/;
const BEARER_WORD_CASE_RE = /^(?:[A-Z][a-z]{2,}(?:[A-Z][a-z]{2,})*|[A-Z][a-z]+(?:-[A-Z][a-z]+)*)$/;
const URL_PASSWORD_RE = /(?<![A-Za-z0-9+.-])[0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#"'<>]*:([^\s@/?#"'<>]{3,})@/g;
const URL_ENV_VAR_RE = /^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const SECRET_KEYWORD_G_RE = /(?:password(?!less)|passwd|secret(?!ar(?:y|iat)|ion)|token(?!iz)|api[_-]?key|access[_-]?key|credential)/gi;
const SECRET_ASSIGN_SUFFIX_RE = /(["']?[ \t]*[:=][ \t]*["']?)([A-Za-z0-9_\-./+=~!@#%^&*]{8,})/y;
const IGNORED_META_SUFFIX = "At|Date|Time|Timestamp|Ttl|Expir(?:y|es|ation)|Timeout|Duration|Count|Len|Length|Size|Limit|Min|Max|Path|File|Dir|Url|Uri|Endpoint|Type|Kind|Status|State|Mode|Version|Format|Policy|Enabled|Disabled|Required|Created|Updated|Modified|Deleted|Rotated|Revoked";
const IGNORED_FIELD_CI_RE = new RegExp("(?:id|ids|uuid|guid|hash|digest|checksum|cursor|[_.-](?:" + IGNORED_META_SUFFIX + "))$", "i");
const IGNORED_FIELD_CS_RE = new RegExp("(?:" + IGNORED_META_SUFFIX + ")$");
const ENV_REF_RE = /^(?:process\.env|import\.meta\.env|os\.|Bun\.env|Deno\.env)/;
const ISO_TS_PREFIX_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2})?$/;
const HAS_LETTER_RE = /[A-Za-z]/;
const HAS_DIGIT_RE = /\d/;

function isBasicAuthToken(tok: string): boolean {
  const len = tok.length;
  if (len < 8 || len % 4 === 1) return false;
  let end = len;
  if (tok[end - 1] === "=") {
    if (len % 4 !== 0) return false;
    end--;
    if (tok[end - 1] === "=") end--;
  }
  const out: number[] = [];
  for (let i = 0; i < end; i += 4) {
    const rem = end - i;
    const v0 = B64_CHARS.indexOf(tok[i]!);
    const v1 = B64_CHARS.indexOf(tok[i + 1]!);
    const v2 = rem > 2 ? B64_CHARS.indexOf(tok[i + 2]!) : 0;
    const v3 = rem > 3 ? B64_CHARS.indexOf(tok[i + 3]!) : 0;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0 || (rem === 2 && (v1 & 15) !== 0) || (rem === 3 && (v2 & 3) !== 0)) return false;
    out.push((v0 << 2) | (v1 >> 4));
    if (rem > 2) out.push(((v1 & 15) << 4) | (v2 >> 2));
    if (rem > 3) out.push(((v2 & 3) << 6) | v3);
  }
  let colon = -1;
  let cred = false;
  let nonAscii = false;
  for (let i = 0; i < out.length;) {
    const b = out[i]!;
    if (b < 32 || b === 127) return false;
    if (b < 127) {
      if (b === 58 && colon === -1) colon = i;
      else if (b !== 32) cred = true;
      i++;
    } else if (b >= 0xc2 && b <= 0xdf) {
      if (i + 1 >= out.length) return false;
      const b1 = out[i + 1]!;
      if ((b1 & 0xc0) !== 0x80 || (b === 0xc2 && b1 < 0xa0)) return false;
      cred = true;
      nonAscii = true;
      i += 2;
    } else if (b >= 0xe0 && b <= 0xef) {
      if (i + 2 >= out.length) return false;
      const b1 = out[i + 1]!;
      const b2 = out[i + 2]!;
      if ((b2 & 0xc0) !== 0x80 || (b === 0xe0 ? b1 < 0xa0 || b1 > 0xbf : b === 0xed ? b1 < 0x80 || b1 > 0x9f : (b1 & 0xc0) !== 0x80)) {
        return false;
      }
      cred = true;
      nonAscii = true;
      i += 3;
    } else if (b >= 0xf0 && b <= 0xf4) {
      if (i + 3 >= out.length) return false;
      const b1 = out[i + 1]!;
      const b2 = out[i + 2]!;
      const b3 = out[i + 3]!;
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 || (b === 0xf0 ? b1 < 0x90 || b1 > 0xbf : b === 0xf4 ? b1 < 0x80 || b1 > 0x8f : (b1 & 0xc0) !== 0x80)) {
        return false;
      }
      cred = true;
      nonAscii = true;
      i += 4;
    } else {
      return false;
    }
  }
  return colon !== -1 && cred && (colon > 0 || !TITLE_WORD_RE.test(tok)) && (!nonAscii || !LOWER_WORD_RE.test(tok));
}

function isStandaloneBearerToken(tok: string): boolean {
  if (tok.length < 8 || ISO_DATE_ONLY_RE.test(tok)) return false;
  if (
    tok.length >= 24
    || HAS_DIGIT_RE.test(tok)
    || BEARER_SYMBOL_RE.test(tok)
    || BEARER_MULTI_HYPHEN_RE.test(tok)
    || BEARER_ALL_UPPER_RE.test(tok)
  ) {
    return true;
  }
  return BEARER_UPPER2_RE.test(tok) && BEARER_LOWER2_RE.test(tok) && !BEARER_WORD_CASE_RE.test(tok);
}

function isSecretFieldChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x5f
    || code === 0x2e
    || code === 0x2d
  );
}

function hasSecretAssignment(text: string): boolean {
  if (!text.includes(":") && !text.includes("=")) return false;
  SECRET_KEYWORD_G_RE.lastIndex = 0;
  let kwMatch: RegExpExecArray | null;
  while ((kwMatch = SECRET_KEYWORD_G_RE.exec(text)) !== null) {
    const kwStart = kwMatch.index;
    let runEnd = kwStart + kwMatch[0].length;
    while (runEnd < text.length && isSecretFieldChar(text.charCodeAt(runEnd))) {
      runEnd += 1;
    }
    SECRET_KEYWORD_G_RE.lastIndex = runEnd;
    const field = text.slice(kwStart, runEnd);
    if (IGNORED_FIELD_CI_RE.test(field) || IGNORED_FIELD_CS_RE.test(field)) continue;
    SECRET_ASSIGN_SUFFIX_RE.lastIndex = runEnd;
    const suffixMatch = SECRET_ASSIGN_SUFFIX_RE.exec(text);
    if (!suffixMatch) continue;
    const value = suffixMatch[2]!;
    SECRET_KEYWORD_G_RE.lastIndex = runEnd + suffixMatch[0].length;
    if (
      !ENV_REF_RE.test(value)
      && !ISO_TS_PREFIX_RE.test(value)
      && HAS_LETTER_RE.test(value)
      && HAS_DIGIT_RE.test(value)
    ) {
      return true;
    }
  }
  return false;
}

function hasPemBlock(text: string): boolean {
  if (!text.includes("-----BEGIN ") || !text.includes("-----END ")) return false;
  PEM_BEGIN_RE.lastIndex = 0;
  const beginMatch = PEM_BEGIN_RE.exec(text);
  if (!beginMatch) return false;
  PEM_END_RE.lastIndex = beginMatch.index + beginMatch[0].length + 1;
  return PEM_END_RE.exec(text) !== null;
}

function runBuiltinSecrets(text: string): boolean {
  if (hasPemBlock(text) || (API_KEY_HINT_RE.test(text) && API_KEY_RE.test(text))) return true;
  if (text.includes("eyJ") && JWT_RE.test(text)) return true;
  if (AUTH_SCHEME_HINT_RE.test(text)) {
    AUTH_TOKEN_RE.lastIndex = 0;
    let authMatch: RegExpExecArray | null;
    while ((authMatch = AUTH_TOKEN_RE.exec(text)) !== null) {
      if (
        authMatch[1]
        || (AUTH_BASIC_SCHEME_RE.test(authMatch[2]!) ? isBasicAuthToken(authMatch[3]!) : isStandaloneBearerToken(authMatch[3]!))
      ) {
        return true;
      }
    }
  }
  if (text.includes("://") && text.includes("@")) {
    URL_PASSWORD_RE.lastIndex = 0;
    let urlMatch: RegExpExecArray | null;
    while ((urlMatch = URL_PASSWORD_RE.exec(text)) !== null) {
      if (!URL_ENV_VAR_RE.test(urlMatch[1]!)) return true;
    }
  }
  return hasSecretAssignment(text);
}

const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9_%+-]|\.[A-Za-z0-9-])/g;
const EMAIL_IGNORED_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|heic|heif|svg|ico|bmp|tiff?|pdf|woff|ttf|otf|txt|mdx?|docx|xlsx|pptx|csv|tsv|tsx?|jsx?|mjs|cjs|mts|cts|json|ya?ml|toml|xml|html?|css|scss|less|wasm|log|lock|map)$/i;
const EMAIL_PRERELEASE_VER_RE = /@v?\d+\.\d+(?:\.\d+)*\.(?:alpha|beta|rc|canary|nightly|snapshot|next|latest|pre)$/i;

function runBuiltinEmails(text: string): boolean {
  if (!text.includes("@")) return false;
  EMAIL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EMAIL_RE.exec(text)) !== null) {
    if (!EMAIL_IGNORED_EXT_RE.test(m[0]) && !EMAIL_PRERELEASE_VER_RE.test(m[0])) return true;
  }
  return false;
}

const ID_PREV_BOUNDARY_RE = /[A-Za-z0-9_][./-]?$/;
const ID_AFTER_BOUNDARY_RE = /^[./-]?[A-Za-z0-9_]/;
const ID_DIGIT_START_RE = /^\d/;
const ID_AFTER_DIGIT_RE = /^[ .-]\d/;
const ID_CLEAN_RE = /[ .()-]/g;
const ID_VARIED_RE = /^(\d)\1+$/;
const ID_UPPER_LETTER_RE = /[A-Z]/;
const ID_DIGIT_CHAR_RE = /\d/;
const ID_TRIPLE_DIGIT_RE = /(\d)\1\1/;
const ID_SSN_INVALID_AREA_RE = /^(?:000|666|9\d{2})/;
const ID_SIN_INVALID_PREFIX_RE = /^[08]/;
const ID_NINO_VALID_PREFIX_RE = /^[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]/;
const ID_NINO_INVALID_PREFIX_RE = /^(?:BG|GB|KN|NK|NT|TN|ZZ)/;
const ID_ES_PREFIX_RE = /^[XYZ]/;
const ID_IT_OMOCODIA_RE = /[LMNPQRSTUV]/g;

const TW_CODES = [10, 11, 12, 13, 14, 15, 16, 17, 34, 18, 19, 20, 21, 22, 35, 23, 24, 25, 26, 27, 28, 29, 32, 30, 31, 33];
const IT_ODD = [1, 0, 5, 7, 9, 13, 15, 17, 19, 21, 2, 4, 18, 20, 11, 3, 6, 8, 12, 14, 16, 10, 22, 25, 24, 23];
const VERHOEFF_D = ["0123456789", "1234067895", "2340178956", "3401289567", "4012395678", "5987604321", "6598710432", "7659821043", "8765932104", "9876543210"];
const VERHOEFF_P = ["0123456789", "1576283094", "5803796142", "8916043527", "9453126870", "4286573901", "2793806415", "7046913258"];
const CN_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const TW_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 1, 1];
const JP_WEIGHTS = [6, 5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
const KR_CENTURY = [1900, 1900, 2000, 2000, 1900, 1900, 2000, 2000];
const AU_WEIGHTS = [1, 4, 3, 7, 5, 8, 6, 9, 10];

function idDigits(value: string): number[] {
  const result: number[] = [];
  for (let i = 0; i < value.length; i++) result.push(Number(value[i]));
  return result;
}

function idWeighted(value: string, weights: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < value.length; i++) sum += Number(value[i]) * weights[i]!;
  return sum;
}

function isValidDate(year: number, month: number, day: number): boolean {
  const value = new Date(Date.UTC(year, month - 1, day));
  return value.getUTCFullYear() === year && value.getUTCMonth() === month - 1 && value.getUTCDate() === day;
}

function isVaried(value: string): boolean {
  return !ID_VARIED_RE.test(value);
}

function makeIdLabel(names: string): readonly [RegExp, RegExp, string] {
  return [
    new RegExp("(?:^|[^A-Za-z0-9_])(?:" + names + ")", "i"),
    new RegExp(
      "(?:^|[^A-Za-z0-9_])(?:" + names + ")(?:[ _-]*(?:number|no\\.?|nummer|n[°º]))?[\"']?(?:[ \\t]*[:=#：])?[ \\t]*[\"']?$",
      "i",
    ),
    names,
  ];
}

function isValidHkid(value: string): boolean {
  const body = value.slice(0, -1).padStart(8, " ");
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    sum += (c === " " ? 36 : ID_UPPER_LETTER_RE.test(c) ? c.charCodeAt(0) - 55 : +c) * (9 - i);
  }
  return "0123456789A"[(11 - sum % 11) % 11] === value.at(-1);
}

const ID_SIX_DIGITS_RE = /\d{6}/;

const ID_RULES: readonly {
  pattern: RegExp;
  valid: (value: string) => boolean;
  needsSixDigits?: boolean;
  context?: readonly [RegExp, RegExp, string];
}[] = [
  {
    pattern: new RegExp(
      "\\b(?:1[1-5]|2[1-3]|3[1-7]|4[1-6]|5[0-4]|6[1-5]|71|8[1-3])\\d{4}"
      + "(?:18|19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3}[\\dXx]\\b",
      "g",
    ),
    needsSixDigits: true,
    valid: (value) => (
      isValidDate(+value.slice(6, 10), +value.slice(10, 12), +value.slice(12, 14))
      && value.slice(14, 17) !== "000"
      && "10X98765432"[idWeighted(value.slice(0, 17), CN_WEIGHTS) % 11] === value[17]
    ),
  },
  {
    pattern: /\b[A-Z]{1,2}\d{6}\([\dA]\)/gi,
    needsSixDigits: true,
    valid: isValidHkid,
  },
  {
    pattern: /[A-Z]{1,2}\d{6}[\dA]/gi,
    valid: isValidHkid,
    context: makeIdLabel("hk[ _-]?id|hong[ _-]+kong[ _-]+id|(?:香港)?身份[证證](?:[号號][码碼]?)?"),
  },
  {
    pattern: /\b[A-Z][12]\d{8}\b/g,
    needsSixDigits: true,
    valid: (value) => {
      const code = TW_CODES[value.charCodeAt(0) - 65]!;
      return isVaried(value.slice(1)) && (Math.floor(code / 10) + (code % 10) * 9 + idWeighted(value.slice(1), TW_WEIGHTS)) % 10 === 0;
    },
  },
  {
    pattern: /\b(?:\d{8}|[XYZxyz]\d{7})(?:[A-Za-z]|[ -][A-Z])\b/g,
    needsSixDigits: true,
    valid: (value) => {
      const body = value.slice(0, -1).replace(ID_ES_PREFIX_RE, (c) => String("XYZ".indexOf(c)));
      return isVaried(body) && "TRWAGMYFPDXBNJZSQVHLCKE"[+body % 23] === value.at(-1);
    },
  },
  {
    pattern: /\b[A-Z]{6}[\dLMNPQRSTUV]{2}[ABCDEHLMPRST][\dLMNPQRSTUV]{2}[A-Z][\dLMNPQRSTUV]{3}[A-Z]\b/gi,
    valid: (value) => {
      const decode = (s: string) => +s.replace(ID_IT_OMOCODIA_RE, (c) => String("LMNPQRSTUV".indexOf(c)));
      const day = decode(value.slice(9, 11));
      if (!isValidDate(2000 + decode(value.slice(6, 8)), "ABCDEHLMPRST".indexOf(value[8]!) + 1, day > 40 ? day - 40 : day)) {
        return false;
      }
      let sum = 0;
      for (let i = 0; i < 15; i++) {
        const c = value[i]!;
        const n = ID_DIGIT_CHAR_RE.test(c) ? +c : c.charCodeAt(0) - 65;
        sum += i % 2 === 0 ? IT_ODD[n]! : n;
      }
      return String.fromCharCode(65 + (sum % 26)) === value[15];
    },
  },
  {
    pattern: /\d{3}[- ]?\d{2}[- ]?\d{4}/g,
    valid: (value) => isVaried(value) && !ID_SSN_INVALID_AREA_RE.test(value) && value.slice(3, 5) !== "00" && value.slice(5) !== "0000",
    context: makeIdLabel("ssn|social[ _-]+security(?:[ _-]+number)?"),
  },
  {
    pattern: /\d{3}[- ]?\d{3}[- ]?\d{3}/g,
    valid: (value) => {
      let sum = 0;
      const ds = idDigits(value);
      for (let i = 0; i < ds.length; i++) {
        const doubled = ds[i]! * (i % 2 ? 2 : 1);
        sum += doubled > 9 ? doubled - 9 : doubled;
      }
      return !ID_SIN_INVALID_PREFIX_RE.test(value) && isVaried(value) && sum % 10 === 0;
    },
    context: makeIdLabel("sin|nas|social[ _-]+insurance(?:[ _-]+number)?|numéro[ ]+d['’]assurance[ ]+sociale"),
  },
  {
    pattern: /[A-Z]{2}(?: ?\d{2}){3} ?[A-D]/gi,
    valid: (value) => ID_NINO_VALID_PREFIX_RE.test(value) && !ID_NINO_INVALID_PREFIX_RE.test(value),
    context: makeIdLabel("nino|national[ _-]+insurance(?:[ _-]+number)?"),
  },
  {
    pattern: /[1-9]\d ?\d{3} ?\d{3} ?\d{3}/g,
    valid: (value) => {
      const prefix = value.slice(0, 10);
      const counts = Array<number>(10).fill(0);
      for (const n of prefix) counts[+n]!++;
      const sorted = counts.filter((n) => n > 0).sort().join("");
      if ((sorted !== "111111112" && sorted !== "11111113") || ID_TRIPLE_DIGIT_RE.test(prefix)) return false;
      let product = 10;
      for (const n of prefix) product = (2 * ((+n + product) % 10 || 10)) % 11;
      return (11 - product) % 10 === +value[10]!;
    },
    context: makeIdLabel("steuer[ -]?id|steueridentifikationsnummer|idnr\\.?|german[ ]+tax[ ]+id"),
  },
  {
    pattern: /[CFGHJKLMNPRTVWXYZ][0-9CFGHJKLMNPRTVWXYZ]{8}/gi,
    valid: (value) => ID_DIGIT_CHAR_RE.test(value),
    context: makeIdLabel("personalausweis(?:nummer)?|ausweisnummer|german[ ]+id"),
  },
  {
    pattern: /[12] ?\d{2} ?\d{2} ?(?:\d{2}|2[AB]) ?\d{3} ?\d{3} ?\d{2}/gi,
    valid: (value) => {
      const month = +value.slice(3, 5);
      const numeric = value.slice(0, 13).replace("2A", "19").replace("2B", "18");
      return ((month >= 1 && month <= 12) || (month >= 20 && month <= 99)) && 97 - (+numeric % 97) === +value.slice(13);
    },
    context: makeIdLabel("nir|numéro[ ]+(?:de[ ]+)?sécurité[ ]+sociale|french[ ]+social[ ]+security"),
  },
  {
    pattern: /(?:\d{12}|[A-Z0-9]{9})/gi,
    valid: (value) => ID_DIGIT_CHAR_RE.test(value),
    context: makeIdLabel("cni|carte[ ]+nationale[ ]+d['’]identité|french[ ]+id"),
  },
  {
    pattern: /[A-Z]{2}\d{5}[A-Z]{2}/gi,
    valid: () => true,
    context: makeIdLabel("cie|carta[ ]+d['’]identità|italian[ ]+id"),
  },
  {
    pattern: /[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}/g,
    valid: (value) => {
      let check = 0;
      const ds = idDigits(value);
      for (let i = 0; i < ds.length; i++) {
        const n = ds[ds.length - 1 - i]!;
        check = +VERHOEFF_D[check]![+VERHOEFF_P[i % 8]![n]!]!;
      }
      return isVaried(value) && check === 0;
    },
    context: makeIdLabel("aadhaar|aadhar|आधार(?:[ ]+(?:नंबर|संख्या))?"),
  },
  {
    pattern: /\d{4}[ -]?\d{4}[ -]?\d{4}/g,
    valid: (value) => {
      const remainder = idWeighted(value.slice(0, 11), JP_WEIGHTS) % 11;
      return isVaried(value) && (remainder <= 1 ? 0 : 11 - remainder) === +value[11]!;
    },
    context: makeIdLabel("my[ _-]+number|個人番号|マイナンバー"),
  },
  {
    pattern: /\d{6}[- ]?[1-8]\d{6}/g,
    valid: (value) => {
      const century = KR_CENTURY[+value[6]! - 1]!;
      return isValidDate(century + +value.slice(0, 2), +value.slice(2, 4), +value.slice(4, 6));
    },
    context: makeIdLabel("rrn|resident[ _-]+registration(?:[ _-]+number)?|주민등록번호|외국인등록번호"),
  },
  {
    pattern: /[STFGM]\d{7}[A-Z]/gi,
    valid: () => true,
    context: makeIdLabel("nric|fin"),
  },
  {
    pattern: /\d{3} ?\d{3} ?\d{3}/g,
    valid: (value) => isVaried(value) && idWeighted(value, AU_WEIGHTS) % 11 === 0,
    context: makeIdLabel("tfn|tax[ _-]+file(?:[ _-]+number)?"),
  },
  {
    pattern: /\d{3}\.?\d{3}\.?\d{3}-?\d{2}/g,
    valid: (value) => {
      if (!isVaried(value)) return false;
      for (let size = 9; size <= 10; size++) {
        let sum = 0;
        for (let i = 0; i < size; i++) sum += Number(value[i]) * (size + 1 - i);
        const remainder = sum % 11;
        if ((remainder < 2 ? 0 : 11 - remainder) !== +value[size]!) return false;
      }
      return true;
    },
    context: makeIdLabel("cpf|cadastro[ ]+de[ ]+pessoas[ ]+físicas"),
  },
];

const ID_UNCONDITIONAL_RULES = ID_RULES.filter((rule) => !rule.context);
const ID_CONTEXT_RULES = ID_RULES.filter((rule) => rule.context !== undefined);
const ID_ANY_CONTEXT_RE = new RegExp(
  "(?:^|[^A-Za-z0-9_])(?:" + ID_CONTEXT_RULES.map((rule) => rule.context![2]).join("|") + ")",
  "i",
);

function runIdRuleList(
  rules: typeof ID_RULES,
  text: string,
  hasSixDigits: boolean,
): boolean {
  for (const rule of rules) {
    if (rule.needsSixDigits && !hasSixDigits) continue;
    if (rule.context && !rule.context[0].test(text)) continue;
    rule.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.pattern.exec(text)) !== null) {
      const value = m[0];
      const offset = m.index;
      const prev = text.slice(Math.max(0, offset - 2), offset);
      const after = text.slice(offset + value.length, offset + value.length + 2);
      if (ID_PREV_BOUNDARY_RE.test(prev) || ID_AFTER_BOUNDARY_RE.test(after)) continue;
      if (rule.context) {
        const contextMatch = rule.context[1].exec(text.slice(Math.max(0, offset - 97), offset));
        if (!contextMatch || contextMatch[0].length > 96 || (ID_DIGIT_START_RE.test(value) && ID_AFTER_DIGIT_RE.test(after))) {
          continue;
        }
      }
      if (rule.valid(value.replace(ID_CLEAN_RE, "").toUpperCase())) return true;
    }
  }
  return false;
}

function runBuiltinIdCards(text: string): boolean {
  const hasSixDigits = ID_SIX_DIGITS_RE.test(text);
  if (runIdRuleList(ID_UNCONDITIONAL_RULES, text, hasSixDigits)) return true;
  if (!ID_ANY_CONTEXT_RE.test(text)) return false;
  return runIdRuleList(ID_CONTEXT_RULES, text, hasSixDigits);
}

const { INTL_PHONE_BY_CC, ALL_NATIONAL_PHONE_RE, NATIONAL_PREFIX_BUCKETS } = (() => {
  const byCc = new Map<string, string[]>();
  const byPrefix = new Map<string, string[]>();
  const allPatterns: string[] = [];
  const push = (map: Map<string, string[]>, key: string, pat: string) => {
    const list = map.get(key);
    if (list) list.push(pat);
    else map.set(key, [pat]);
  };
  for (const [cc, pattern, nationalPrefix] of PHONE_NUMBER_PLANS) {
    allPatterns.push(pattern);
    push(byCc, cc, pattern);
    if (nationalPrefix) push(byPrefix, nationalPrefix, pattern);
  }
  return {
    INTL_PHONE_BY_CC: new Map(
      [...byCc.entries()].map(([cc, ps]) => [cc, new RegExp("^(?:" + ps.join("|") + ")$")]),
    ) as ReadonlyMap<string, RegExp>,
    ALL_NATIONAL_PHONE_RE: new RegExp("^(?:" + allPatterns.join("|") + ")$"),
    NATIONAL_PREFIX_BUCKETS: [...byPrefix.entries()].map(([pfx, ps]) => ({
      prefixRe: new RegExp("^(?:" + pfx + ")"),
      combinedRe: new RegExp("^(?:" + ps.join("|") + ")$"),
    })) as readonly { prefixRe: RegExp; combinedRe: RegExp }[],
  };
})();

const PHONE_TRUNK_ZERO_RE = /\(0\)/g;
const PHONE_NON_DIGIT_RE = /\D/g;
const PHONE_PLUS_START_RE = /^[+＋]/;
const PHONE_SINGLE_DECIMAL_RE = /^[+＋]?\d+\.\d+$/;
const PHONE_NON_PHONE_PUNCT_RE = /\s-\s|\.\s/;
const PHONE_YEAR_RANGE_RE = /^(?:19|20)\d{2}-(?:19|20)\d{2}$/;
const PHONE_BARE_CELL_RE = /^cell$/i;
const PHONE_INTL_RE = /(?<![\p{L}\p{N}_@/.-])[+＋]\d[\d ().-]{3,48}\d(?![\p{L}\p{N}_@/-]|[ ().-]*\d)/gu;
const PHONE_LABELED_HINT_RE = new RegExp(
  "\\b(?:phone|telephone|telefon|téléphone|teléfono|telefone|tel(?![A-Za-z])|mobile|cell|celular)"
  + "|телефон|手机|电话|電話|携帯|휴대폰|전화",
  "i",
);
const PHONE_LABELED_RE = /(?<![\p{L}\p{N}_])((?:phone(?:[ _-]?(?:number|no))?|telephone|tel|mobile(?:[ _-]?(?:number|no))?|cell(?:[ _-]?(?:phone|number|no))?|telefon|téléphone|teléfono|telefone|celular|телефон|手机号?|电话|電話|携帯|휴대폰|전화)["']?(?:[ \t]*[:=：](?:[ \t]*["'])?[ \t]*|[ \t]+))((?:[+＋]?\d|\(\d{1,5}\))[\d ().-]{3,48}\d)(?![\p{L}\p{N}_@/-]|[ ().-]*\d)/giu;
const PHONE_NANP_HINT_RE = /[2-9]\d{2}[ .)-][ .-]?\d{3}[ .-]\d{4}/;
const PHONE_NANP_RE = /(?<![A-Za-z0-9_./-])(?:(?:1[ .-]?)?\([2-9]\d{2}\)[ .-]?[2-9]\d{2}[ .-]\d{4}|1([ .-])[2-9]\d{2}\1[2-9]\d{2}\1\d{4}|(?:1[ -])?[2-9]\d{2} [2-9]\d{2}-\d{4}|[2-9]\d{2}([ .-])[2-9]\d{2}\2\d{4})(?![A-Za-z0-9_/-]|\.[A-Za-z0-9-])/;
const PHONE_CN_MOBILE_HINT_RE = /1[3-9]\d{9}/;
const PHONE_CN_MOBILE_RE = /(?<![A-Za-z0-9_.-])(?:\+?86[- ]?)?1[3-9]\d{9}(?![A-Za-z0-9_-]|\.\d)/;

function isNonPhoneShape(value: string): boolean {
  return PHONE_SINGLE_DECIMAL_RE.test(value) || PHONE_NON_PHONE_PUNCT_RE.test(value);
}

function isValidInternationalPhone(value: string): boolean {
  if (isNonPhoneShape(value)) return false;
  const digits = value.replace(PHONE_TRUNK_ZERO_RE, "").replace(PHONE_NON_DIGIT_RE, "");
  if (digits.length > 15) return false;
  const maxCcLen = Math.min(3, digits.length);
  for (let ccLen = 1; ccLen <= maxCcLen; ccLen += 1) {
    const pattern = INTL_PHONE_BY_CC.get(digits.slice(0, ccLen));
    if (pattern && pattern.test(digits.slice(ccLen))) return true;
  }
  return false;
}

function isValidNationalPhone(value: string): boolean {
  if (PHONE_PLUS_START_RE.test(value)) return isValidInternationalPhone(value);
  if (isNonPhoneShape(value) || ISO_DATE_ONLY_RE.test(value) || PHONE_YEAR_RANGE_RE.test(value)) return false;
  const digits = value.replace(PHONE_NON_DIGIT_RE, "");
  if (digits.startsWith("00")) return isValidInternationalPhone(digits.slice(2));
  if (digits.length < 6 || digits.length > 15) return false;
  if (ALL_NATIONAL_PHONE_RE.test(digits)) return true;
  for (const bucket of NATIONAL_PREFIX_BUCKETS) {
    if (bucket.prefixRe.test(digits) && bucket.combinedRe.test(digits.replace(bucket.prefixRe, ""))) {
      return true;
    }
  }
  return false;
}

function runBuiltinPhones(text: string): boolean {
  let m: RegExpExecArray | null;
  if (text.includes("+") || text.includes("＋")) {
    PHONE_INTL_RE.lastIndex = 0;
    while ((m = PHONE_INTL_RE.exec(text)) !== null) if (isValidInternationalPhone(m[0])) return true;
  }
  if (PHONE_LABELED_HINT_RE.test(text)) {
    PHONE_LABELED_RE.lastIndex = 0;
    while ((m = PHONE_LABELED_RE.exec(text)) !== null) {
      if (!PHONE_BARE_CELL_RE.test(m[1]!.trim()) && isValidNationalPhone(m[2]!)) return true;
    }
  }
  if (PHONE_NANP_HINT_RE.test(text) && PHONE_NANP_RE.test(text)) return true;
  return PHONE_CN_MOBILE_HINT_RE.test(text) && PHONE_CN_MOBILE_RE.test(text);
}

const BANK_CARD_HINT_RE = /[2-6]\d{3}(?:\d{9}|[ -]\d{4})/;
const BANK_CARD_RE = /(?<![A-Za-z0-9]|\d\.|\d-)(?:[2-6]\d{12,18}|[2-6]\d{3}([- ])\d{4}\1\d{4}\1\d{1,4}(?:\1\d{1,3})?|[3-6]\d{3}([- ])\d{6}\2\d{4,5})(?![A-Za-z0-9]|\.\d|-\d)/g;
const BANK_CARD_BIN_RE = /^(?:4(?:\d{12}|\d{15}|\d{18})|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)\d{12}|3[47]\d{13}|62\d{14,17}|(?:50(?:67|8\d)|60\d\d|64[4-9]\d|65\d\d)\d{12,15}|35(?:2[89]|[3-8]\d)\d{12,15}|3(?:0[0-5]\d|095|[689]\d\d)\d{10,15}|(?:50(?:18|20|38)|5[6-8]\d\d|6(?:304|706|759|76[1-3]))\d{9,15}|67677[04]\d{7,13})$/;
const BANK_CARD_SEP_RE = /[ -]/g;

function runBuiltinBankCards(text: string): boolean {
  if (!BANK_CARD_HINT_RE.test(text)) return false;
  BANK_CARD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BANK_CARD_RE.exec(text)) !== null) {
    const digits = m[0].replace(BANK_CARD_SEP_RE, "");
    if (!BANK_CARD_BIN_RE.test(digits)) continue;
    let sum = 0;
    let twice = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = +digits[i]!;
      if (twice) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      twice = !twice;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}

type TrustedBuiltinEntry = {
  source: string;
  compiled?: string;
  run: NativeBuiltinFn;
};

const NATIVE_RUNNERS: Readonly<Record<string, NativeBuiltinFn>> = {
  "builtin.secrets": runBuiltinSecrets,
  "builtin.emails": runBuiltinEmails,
  "builtin.id-cards": runBuiltinIdCards,
  "builtin.phones": runBuiltinPhones,
  "builtin.bank-cards": runBuiltinBankCards,
};

const TRUSTED_REGISTRY: ReadonlyMap<string, TrustedBuiltinEntry> = new Map(
  PII_DEFAULTS.map((plugin) => [plugin.id, { source: plugin.source, run: NATIVE_RUNNERS[plugin.id]! }]),
);

export function isTrustedNativeBuiltinSource(id: string, source: string): boolean {
  return TRUSTED_REGISTRY.get(id)?.source === source;
}

export function resolveNativeBuiltin(plugin: { id: string; code: string }): NativeBuiltinFn | undefined {
  const entry = TRUSTED_REGISTRY.get(plugin.id);
  if (!entry) return undefined;
  if (plugin.code === entry.source) return entry.run;
  if (entry.compiled === undefined) entry.compiled = transpilePiiSource(entry.source);
  return plugin.code === entry.compiled ? entry.run : undefined;
}

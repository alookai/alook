import { transform } from "sucrase";
import { LEGACY_BANK_CARDS_SOURCE, LEGACY_SECRETS_SOURCE, PII_DEFAULTS } from "./defaults.js";
import { ID_NUMBERS_SOURCE, LEGACY_ID_NUMBERS_SOURCE } from "./id-numbers.js";
import { PHONE_NUMBER_PLANS } from "./phone-number-plans.js";
import { LEGACY_PHONE_NUMBERS_SOURCE, PHONE_NUMBERS_SOURCE } from "./phone-numbers.js";

export type NativeBuiltinResult = { text: string; triggered: boolean };
export type NativeBuiltinFn = (text: string) => NativeBuiltinResult;

export function transpilePiiSource(source: string): string {
  return transform(source, { transforms: ["typescript", "imports"], disableESTransforms: true }).code;
}

const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_RE = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const API_KEY_RE = /(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}|[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[abposr]-[0-9A-Za-z-]{10,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9_+\/-]{20,}={0,2}|sb_(?:publishable|secret)_[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|(?:cmk|cmt|crk|vch)_[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g;
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
const AUTH_TOKEN_RE = /(\b(?:Authorization\s*:\s*)?(?:Bearer|Basic)\s+)[A-Za-z0-9._~+\/-]+={0,2}/gi;
const AUTH_HEADER_RE = /Authorization/i;
const URL_PASSWORD_RE = /(?<![A-Za-z0-9+.-])([0-9+.-]*)([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#"'<>]*:)([^\s@/?#"'<>]{3,})(@)/g;
const SECRET_FIELD_RUN_RE = /[A-Za-z0-9_.-]+/g;
const SECRET_LEADING_PUNCT_RE = /^[.-]+/;
const SECRET_KEYWORD_RE = /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|credential)/i;
const SECRET_ASSIGN_SUFFIX_RE = /(["']?\s*[:=]\s*["']?)([A-Za-z0-9_\-./+=~!@#%^&*]{8,})/y;
const IGNORED_FIELD_SUFFIX_RE = /(?:id|ids|uuid|guid|hash|digest|checksum|cursor)$/i;
const ENV_REF_RE = /^(?:process\.env|os\.)/;
const HAS_LETTER_RE = /[A-Za-z]/;
const HAS_DIGIT_RE = /\d/;

function redactSecretAssignments(text: string): NativeBuiltinResult {
  if (!text.includes(":") && !text.includes("=")) return { text, triggered: false };
  let triggered = false;
  let out = "";
  let copied = 0;
  SECRET_FIELD_RUN_RE.lastIndex = 0;
  let runMatch: RegExpExecArray | null;
  while ((runMatch = SECRET_FIELD_RUN_RE.exec(text)) !== null) {
    const runStart = runMatch.index;
    const runText = runMatch[0];
    const runEnd = runStart + runText.length;
    const field = runText.replace(SECRET_LEADING_PUNCT_RE, "");
    if (!field || !SECRET_KEYWORD_RE.test(field)) continue;
    SECRET_ASSIGN_SUFFIX_RE.lastIndex = runEnd;
    const suffixMatch = SECRET_ASSIGN_SUFFIX_RE.exec(text);
    if (!suffixMatch) continue;
    const matchStart = runEnd - field.length;
    const suffixPrefix = suffixMatch[1]!;
    const value = suffixMatch[2]!;
    const matchEnd = runEnd + suffixMatch[0].length;
    SECRET_FIELD_RUN_RE.lastIndex = matchEnd;
    if (
      IGNORED_FIELD_SUFFIX_RE.test(field)
      || ENV_REF_RE.test(value)
      || !HAS_LETTER_RE.test(value)
      || !HAS_DIGIT_RE.test(value)
    ) {
      continue;
    }
    triggered = true;
    out += text.slice(copied, matchStart) + field + suffixPrefix + "[REDACTED_SECRET]";
    copied = matchEnd;
  }
  if (!triggered) return { text, triggered: false };
  return { text: out + text.slice(copied), triggered: true };
}

function redactPemBlocks(text: string): NativeBuiltinResult {
  if (!text.includes("-----BEGIN ") || !text.includes("-----END ")) return { text, triggered: false };
  let triggered = false;
  let out = "";
  let copied = 0;
  PEM_BEGIN_RE.lastIndex = 0;
  let beginMatch: RegExpExecArray | null;
  while ((beginMatch = PEM_BEGIN_RE.exec(text)) !== null) {
    const beginEnd = beginMatch.index + beginMatch[0].length;
    PEM_END_RE.lastIndex = beginEnd + 1;
    const endMatch = PEM_END_RE.exec(text);
    if (!endMatch) break;
    const blockEnd = endMatch.index + endMatch[0].length;
    triggered = true;
    out += text.slice(copied, beginMatch.index) + "[REDACTED_PRIVATE_KEY]";
    copied = blockEnd;
    PEM_BEGIN_RE.lastIndex = blockEnd;
  }
  if (!triggered) return { text, triggered: false };
  return { text: out + text.slice(copied), triggered: true };
}

function runBuiltinSecrets(text: string): NativeBuiltinResult {
  let triggered = false;
  let output = text;
  const pem = redactPemBlocks(output);
  if (pem.triggered) {
    triggered = true;
    output = pem.text;
  }
  output = output.replace(API_KEY_RE, () => {
    triggered = true;
    return "[REDACTED_API_KEY]";
  });
  if (output.includes("eyJ")) {
    output = output.replace(JWT_RE, () => {
      triggered = true;
      return "[REDACTED_TOKEN]";
    });
  }
  output = output.replace(AUTH_TOKEN_RE, (all, prefix: string) => {
    if (!AUTH_HEADER_RE.test(prefix) && all.length - prefix.length < 8) return all;
    triggered = true;
    return prefix + "[REDACTED_TOKEN]";
  });
  if (output.includes("://") && output.includes("@")) {
    output = output.replace(URL_PASSWORD_RE, (_all, leading: string, prefix: string, _value: string, suffix: string) => {
      triggered = true;
      return leading + prefix + "[REDACTED_PASSWORD]" + suffix;
    });
  }
  const assigned = redactSecretAssignments(output);
  if (assigned.triggered) {
    triggered = true;
    output = assigned.text;
  }
  return { text: output, triggered };
}

const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9_%+-]|\.[A-Za-z0-9-])/g;
const EMAIL_IGNORED_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|txt|md|tsx?|jsx?|json|css|log)$/i;

function runBuiltinEmails(text: string): NativeBuiltinResult {
  if (!text.includes("@")) return { text, triggered: false };
  let triggered = false;
  const output = text.replace(EMAIL_RE, (value) => {
    if (EMAIL_IGNORED_EXT_RE.test(value)) return value;
    triggered = true;
    return "[REDACTED_EMAIL]";
  });
  return { text: output, triggered };
}

const ID_MARKER = "[REDACTED_ID_CARD]";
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

function makeIdLabel(names: string): readonly [RegExp, RegExp] {
  return [
    new RegExp("(?:^|[^A-Za-z0-9_])(?:" + names + ")", "i"),
    new RegExp(
      "(?:^|[^A-Za-z0-9_])(?:" + names + ")(?:[ _-]*(?:number|no\\.?|nummer|n[°º]))?[\"']?(?:[ \\t]*[:=#：])?[ \\t]*[\"']?$",
      "i",
    ),
  ];
}

const ID_RULES: readonly { pattern: RegExp; valid: (value: string) => boolean; context?: readonly [RegExp, RegExp] }[] = [
  {
    pattern: /[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]/g,
    valid: (value) => (
      isValidDate(+value.slice(6, 10), +value.slice(10, 12), +value.slice(12, 14))
      && value.slice(14, 17) !== "000"
      && "10X98765432"[idWeighted(value.slice(0, 17), CN_WEIGHTS) % 11] === value[17]
    ),
  },
  {
    pattern: /[A-Z]{1,2}\d{6}(?:\([\dA]\)|[\dA])/gi,
    valid: (value) => {
      const body = value.slice(0, -1).padStart(8, " ");
      let sum = 0;
      for (let i = 0; i < body.length; i++) {
        const c = body[i]!;
        sum += (c === " " ? 36 : ID_UPPER_LETTER_RE.test(c) ? c.charCodeAt(0) - 55 : +c) * (9 - i);
      }
      return "0123456789A"[(11 - sum % 11) % 11] === value.at(-1);
    },
  },
  {
    pattern: /[A-Z][12]\d{8}/gi,
    valid: (value) => {
      const code = TW_CODES[value.charCodeAt(0) - 65]!;
      return (Math.floor(code / 10) + (code % 10) * 9 + idWeighted(value.slice(1), TW_WEIGHTS)) % 10 === 0;
    },
  },
  {
    pattern: /(?:\d{8}|[XYZ]\d{7})[ -]?[A-Z]/gi,
    valid: (value) => {
      const body = value.slice(0, -1).replace(ID_ES_PREFIX_RE, (c) => String("XYZ".indexOf(c)));
      return "TRWAGMYFPDXBNJZSQVHLCKE"[+body % 23] === value.at(-1);
    },
  },
  {
    pattern: /[A-Z]{6}[\dLMNPQRSTUV]{2}[ABCDEHLMPRST][\dLMNPQRSTUV]{2}[A-Z][\dLMNPQRSTUV]{3}[A-Z]/gi,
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
    valid: () => true,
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
    valid: () => true,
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

function runBuiltinIdCards(input: string): NativeBuiltinResult {
  let text = input;
  let triggered = false;
  for (const rule of ID_RULES) {
    if (rule.context && !rule.context[0].test(text)) continue;
    text = text.replace(rule.pattern, (value: string, offset: number, body: string) => {
      const prev = body.slice(Math.max(0, offset - 2), offset);
      const after = body.slice(offset + value.length, offset + value.length + 2);
      if (ID_PREV_BOUNDARY_RE.test(prev) || ID_AFTER_BOUNDARY_RE.test(after)) return value;
      if (rule.context) {
        const contextMatch = rule.context[1].exec(body.slice(Math.max(0, offset - 97), offset));
        if (!contextMatch || contextMatch[0].length > 96 || (ID_DIGIT_START_RE.test(value) && ID_AFTER_DIGIT_RE.test(after))) {
          return value;
        }
      }
      if (!rule.valid(value.replace(ID_CLEAN_RE, "").toUpperCase())) return value;
      triggered = true;
      return ID_MARKER;
    });
  }
  return { text, triggered };
}

const COMPILED_PHONE_PLANS = PHONE_NUMBER_PLANS.map(([callingCode, pattern, nationalPrefix]) => ({
  callingCode,
  pattern: new RegExp("^(?:" + pattern + ")$"),
  nationalPrefixRe: nationalPrefix ? new RegExp("^(?:" + nationalPrefix + ")") : undefined,
}));

const PHONE_TRUNK_ZERO_RE = /\(0\)/g;
const PHONE_NON_DIGIT_RE = /\D/g;
const PHONE_PLUS_START_RE = /^[+＋]/;
const PHONE_INTL_RE = /(?<![\p{L}\p{N}_@/.-])[+＋]\d[\d ().-]{3,48}\d(?![\p{L}\p{N}_@/-]|[ ().-]*\d)/gu;
const PHONE_LABELED_RE = /(?<![\p{L}\p{N}_])((?:phone(?:[ _-]?(?:number|no))?|telephone|tel|mobile(?:[ _-]?(?:number|no))?|cell(?:[ _-]?(?:phone|number|no))?|telefon|téléphone|teléfono|telefone|celular|телефон|手机号?|电话|電話|携帯|휴대폰|전화)["']?(?:[ \t]*[:=：](?:[ \t]*["'])?[ \t]*|[ \t]+))((?:[+＋]?\d|\(\d{1,5}\))[\d ().-]{3,48}\d)(?![\p{L}\p{N}_@/-]|[ ().-]*\d)/giu;
const PHONE_NANP_RE = /(?<![A-Za-z0-9_./-])(?:1[ .-]?)?(?:\([2-9]\d{2}\)[ .-]?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}(?![A-Za-z0-9_/-])/g;
const PHONE_CN_MOBILE_RE = /(?<![A-Za-z0-9])(?:\+?86[- ]?)?1[3-9]\d{9}(?![A-Za-z0-9])/g;
const HEX_END_RE = /[a-fA-F0-9-]+$/;
const HEX_START_RE = /^[a-fA-F0-9-]+/;
const UUID_RE = /^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/;
const HEX_32_RE = /^[a-fA-F0-9]{32,}$/;

function isValidInternationalPhone(value: string): boolean {
  const digits = value.replace(PHONE_TRUNK_ZERO_RE, "").replace(PHONE_NON_DIGIT_RE, "");
  if (digits.length > 15) return false;
  for (const plan of COMPILED_PHONE_PLANS) {
    if (digits.startsWith(plan.callingCode) && plan.pattern.test(digits.slice(plan.callingCode.length))) {
      return true;
    }
  }
  return false;
}

function isValidNationalPhone(value: string): boolean {
  if (PHONE_PLUS_START_RE.test(value)) return isValidInternationalPhone(value);
  const digits = value.replace(PHONE_NON_DIGIT_RE, "");
  if (digits.startsWith("00")) return isValidInternationalPhone(digits.slice(2));
  if (digits.length < 6 || digits.length > 15) return false;
  for (const plan of COMPILED_PHONE_PLANS) {
    if (plan.pattern.test(digits)) return true;
    if (plan.nationalPrefixRe && plan.pattern.test(digits.replace(plan.nationalPrefixRe, ""))) return true;
  }
  return false;
}

function runBuiltinPhones(text: string): NativeBuiltinResult {
  let triggered = false;
  const redact = () => {
    triggered = true;
    return "[REDACTED_PHONE]";
  };
  let output = text;
  if (output.includes("+") || output.includes("＋")) {
    output = output.replace(PHONE_INTL_RE, (value) => (isValidInternationalPhone(value) ? redact() : value));
  }
  output = output.replace(PHONE_LABELED_RE, (all, prefix: string, value: string) => (
    isValidNationalPhone(value) ? prefix + redact() : all
  ));
  output = output.replace(PHONE_NANP_RE, redact);
  output = output.replace(PHONE_CN_MOBILE_RE, (value: string, offset: number) => {
    const before = output.slice(Math.max(0, offset - 37), offset).match(HEX_END_RE)?.[0] ?? "";
    const after = output.slice(offset + value.length, offset + value.length + 37).match(HEX_START_RE)?.[0] ?? "";
    const whole = before + value + after;
    return UUID_RE.test(whole) || HEX_32_RE.test(whole) ? value : redact();
  });
  return { text: output, triggered };
}

const BANK_CARD_RE = /(?<![A-Za-z0-9])[3-6](?:[ -]?\d){12,18}(?![A-Za-z0-9])/g;
const BANK_CARD_SEP_RE = /[ -]/g;

function runBuiltinBankCards(text: string): NativeBuiltinResult {
  let triggered = false;
  const output = text.replace(BANK_CARD_RE, (value: string, offset: number) => {
    const before = text.slice(Math.max(0, offset - 37), offset).match(HEX_END_RE)?.[0] ?? "";
    const after = text.slice(offset + value.length, offset + value.length + 37).match(HEX_START_RE)?.[0] ?? "";
    if (UUID_RE.test(before + value + after)) return value;
    const digits = value.replace(BANK_CARD_SEP_RE, "");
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
    if (sum % 10 === 0) {
      triggered = true;
      return "[REDACTED_BANK_CARD]";
    }
    return value;
  });
  return { text: output, triggered };
}

type TrustedBuiltinEntry = {
  sources: ReadonlySet<string>;
  currentSource: string;
  legacySource?: string;
  compiledCurrent?: string;
  compiledLegacy?: string;
  run: NativeBuiltinFn;
};

const TRUSTED_REGISTRY: ReadonlyMap<string, TrustedBuiltinEntry> = (() => {
  const byId = new Map<string, string>(PII_DEFAULTS.map((plugin) => [plugin.id, plugin.source]));
  const secretsSource = byId.get("builtin.secrets")!;
  const emailsSource = byId.get("builtin.emails")!;
  const bankCardsSource = byId.get("builtin.bank-cards")!;
  return new Map<string, TrustedBuiltinEntry>([
    [
      "builtin.secrets",
      {
        sources: new Set([secretsSource, LEGACY_SECRETS_SOURCE]),
        currentSource: secretsSource,
        legacySource: LEGACY_SECRETS_SOURCE,
        run: runBuiltinSecrets,
      },
    ],
    [
      "builtin.emails",
      {
        sources: new Set([emailsSource]),
        currentSource: emailsSource,
        run: runBuiltinEmails,
      },
    ],
    [
      "builtin.id-cards",
      {
        sources: new Set([ID_NUMBERS_SOURCE, LEGACY_ID_NUMBERS_SOURCE]),
        currentSource: ID_NUMBERS_SOURCE,
        legacySource: LEGACY_ID_NUMBERS_SOURCE,
        run: runBuiltinIdCards,
      },
    ],
    [
      "builtin.phones",
      {
        sources: new Set([PHONE_NUMBERS_SOURCE, LEGACY_PHONE_NUMBERS_SOURCE]),
        currentSource: PHONE_NUMBERS_SOURCE,
        legacySource: LEGACY_PHONE_NUMBERS_SOURCE,
        run: runBuiltinPhones,
      },
    ],
    [
      "builtin.bank-cards",
      {
        sources: new Set([bankCardsSource, LEGACY_BANK_CARDS_SOURCE]),
        currentSource: bankCardsSource,
        legacySource: LEGACY_BANK_CARDS_SOURCE,
        run: runBuiltinBankCards,
      },
    ],
  ]);
})();

export function isTrustedNativeBuiltinSource(id: string, source: string): boolean {
  const entry = TRUSTED_REGISTRY.get(id);
  return entry !== undefined && entry.sources.has(source);
}

export function resolveNativeBuiltin(plugin: { id: string; code: string }): NativeBuiltinFn | undefined {
  const entry = TRUSTED_REGISTRY.get(plugin.id);
  if (!entry) return undefined;
  if (entry.sources.has(plugin.code)) return entry.run;
  if (entry.compiledCurrent === undefined) {
    entry.compiledCurrent = transpilePiiSource(entry.currentSource);
  }
  if (plugin.code === entry.compiledCurrent) return entry.run;
  if (entry.legacySource !== undefined) {
    if (entry.compiledLegacy === undefined) {
      entry.compiledLegacy = transpilePiiSource(entry.legacySource);
    }
    if (plugin.code === entry.compiledLegacy) return entry.run;
  }
  return undefined;
}

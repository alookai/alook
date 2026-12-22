import { PHONE_NUMBER_PLANS } from "./phone-number-plans.js";

export const PHONE_NUMBERS_SOURCE = "const plans=" + JSON.stringify(PHONE_NUMBER_PLANS) + ";\n" + String.raw`
export default (text: string): boolean => {
  const patterns = new Map();
  const valid = (digits, plan) => {
    if (!patterns.has(plan)) patterns.set(plan, new RegExp("^(?:" + plan[1] + ")$"));
    return patterns.get(plan).test(digits);
  };
  const nonPhoneShape = (value: string) => /^[+＋]?\d+\.\d+$/.test(value) || /\s-\s|\.\s/.test(value);
  const international = value => {
    if (nonPhoneShape(value)) return false;
    const digits = value.replace(/\(0\)/g, "").replace(/\D/g, "");
    return digits.length <= 15 && plans.some(plan => digits.startsWith(plan[0]) && valid(digits.slice(plan[0].length), plan));
  };
  const national = value => {
    if (/^[+＋]/.test(value)) return international(value);
    if (nonPhoneShape(value) || /^\d{4}-\d{2}-\d{2}$/.test(value) || /^(?:19|20)\d{2}-(?:19|20)\d{2}$/.test(value)) return false;
    const digits = value.replace(/\D/g, "");
    if (digits.startsWith("00")) return international(digits.slice(2));
    if (digits.length < 6 || digits.length > 15) return false;
    return plans.some(plan => valid(digits, plan) || (plan[2] && valid(digits.replace(new RegExp("^(?:" + plan[2] + ")"), ""), plan)));
  };
  let m;
  if (text.includes("+") || text.includes("＋")) {
    const intlRe = /(?<![\p{L}\p{N}_@/.-])[+＋]\d[\d ().-]{3,48}\d(?![\p{L}\p{N}_@/-]|[ ().-]*\d)/gu;
    while ((m = intlRe.exec(text)) !== null) if (international(m[0])) return true;
  }
  const labeledRe = /(?<![\p{L}\p{N}_])((?:phone(?:[ _-]?(?:number|no))?|telephone|tel|mobile(?:[ _-]?(?:number|no))?|cell(?:[ _-]?(?:phone|number|no))?|telefon|téléphone|teléfono|telefone|celular|телефон|手机号?|电话|電話|携帯|휴대폰|전화)["']?(?:[ \t]*[:=：](?:[ \t]*["'])?[ \t]*|[ \t]+))((?:[+＋]?\d|\(\d{1,5}\))[\d ().-]{3,48}\d)(?![\p{L}\p{N}_@/-]|[ ().-]*\d)/giu;
  while ((m = labeledRe.exec(text)) !== null) if (!/^cell$/i.test(m[1].trim()) && national(m[2])) return true;
  if (/(?<![A-Za-z0-9_./-])(?:(?:1[ .-]?)?\([2-9]\d{2}\)[ .-]?[2-9]\d{2}[ .-]\d{4}|1([ .-])[2-9]\d{2}\1[2-9]\d{2}\1\d{4}|[2-9]\d{2}([ .-])[2-9]\d{2}\2\d{4})(?![A-Za-z0-9_/-]|\.[A-Za-z0-9-])/.test(text)) return true;
  const cnRe = /(?<![A-Za-z0-9_./-])(?:\+?86[- ]?)?1[3-9]\d{9}(?![A-Za-z0-9_/-]|\.\d)/g;
  while ((m = cnRe.exec(text)) !== null) {
    const value = m[0], offset = m.index;
    const before = text.slice(Math.max(0, offset - 37), offset).match(/[a-fA-F0-9-]+$/)?.[0] || "";
    const after = text.slice(offset + value.length, offset + value.length + 37).match(/^[a-fA-F0-9-]+/)?.[0] || "";
    const whole = before + value + after;
    if (!/^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/.test(whole) && !/^[a-fA-F0-9]{32,}$/.test(whole)) return true;
  }
  return false;
};`;

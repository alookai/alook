import { afterAll, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { PII_DEFAULTS } from "./defaults.js";
import { PHONE_NUMBERS_SOURCE } from "./phone-numbers.js";
import { compilePiiSource, PiiRunner } from "./evaluator.js";

const runner = new PiiRunner();
afterAll(async () => { await runner.close(); });
const phone = { id: "builtin.phones", code: compilePiiSource(PHONE_NUMBERS_SOURCE) };
const apply = (text: string) => runner.evaluateWithResult([phone], text);
const examples = JSON.parse(readFileSync(new URL("./fixtures/phone-examples.json", import.meta.url), "utf8")) as { region: string; callingCode: string; national: string; prefix: string }[];

it("fits the existing plugin source limit", () => {
  expect(Buffer.byteLength(PHONE_NUMBERS_SOURCE)).toBeLessThanOrEqual(16 * 1024);
});

it("recognizes the pinned upstream examples for every supported numbering plan", async () => {
  for (const example of examples) {
    const input = "+" + example.callingCode + example.national;
    expect(await apply(input), example.region + "/" + example.callingCode).toEqual({ triggers: [{ pluginId: phone.id, triggered: true }] });
  }
}, 15000);

it.each([
  "+1 (202) 555-0123", "+44 20 7946 0018", "+49 (0)30 123456", "+33 1 42 68 53 00",
  "+91 81234 56789", "+81 3-1234-5678", "+82 2-2123-4567", "+61 2 1234 5678",
  "+55 11 91234-5678", "＋852 2123 4567", "Phone: 020 7946 0018", '"phone_number": "03-1234-5678"',
  "Téléphone: 01 42 68 53 00", "電話: 03-1234-5678", "전화: 02-2123-4567", "tel=0044 20 7946 0018",
  "mobile: (020) 7946 0018", "cell: 020 7946 0018", "cell phone 020 7946 0018", "Phone: 202.555.0123",
  "(202) 555-0123", "415-555-0199", "202.555.0123", "202 555 0123", "202 555-0123", "1 202 555-0123", "1-202-555-0123", "1.202.555.0123",
  "13800138000", "13800138000.", "13800138000/13900139000", "8613800138000", "+86-13800138000",
])("blocks %s with an explicit hit", async (input) => {
  expect(await apply(input)).toEqual({ triggers: [{ pluginId: phone.id, triggered: true }] });
});

it.each([
  "order: 2025550123", "2024-10-26", "version 1.2.3", "SSN: 219-09-9999", "invoice: 02079460018",
  "https://example.test/+12025550123", "file/+442079460018.txt", "prefix+12025550123suffix", "foo_phone: 2025550123",
  "+999 123456789", "+1 123 456 7890", "+1 2025550123456789", "+44 2079 4600 1812 3456 7890", "Phone: 123", "Phone: 12345678901234567890",
  "550e8400-e29b-41d4-a716-138001380000", "a13800138000b123456789012345678901234567890", "plain 219099999 and 2025550123",
  "Pi is approximately 3.14159265358", "<v>0.15839201948</v>", "13800138000.5",
  "AW-18503125333/GsYTCOqyoL4dENWS_fZE",
  "Delta was +49.1234% over baseline.", "Coordinates: +33.123456789, -118.2436849", "Offset: +39.012345",
  "Formula: +49 - 1234", "Sentence +49. 1234",
  "SVG 313.597 1133", "Revenue 250.300 2025", "Pages 200-250 2025", "OID 202.555.0123.45",
  "In cell 2024-01-15 we observed growth", "Value in cell 100.250 is high", "Biology cell 100000 divided",
  "Updated phone 2024-01-15", "Cycle phone 2024-2025", "Shipped mobile 2025.03 today",
])("allows nonphone or ambiguous input %s", async (input) => {
  expect(await apply(input)).toEqual({ triggers: [{ pluginId: phone.id, triggered: false }] });
});

it("keeps ordinary references through the full default pipeline and reports only Phone numbers", async () => {
  const plugins = PII_DEFAULTS.map((plugin) => ({ id: plugin.id, code: compilePiiSource(plugin.source) }));
  const result = await runner.evaluateWithResult(plugins, "Call +44 20 7946 0018; order 2025550123; date 2024-10-26");
  expect(result.triggers.filter((trigger) => trigger.triggered)).toEqual([{ pluginId: phone.id, triggered: true }]);
});

it("handles maximum ordinary input inside the unchanged sandbox deadline", async () => {
  expect(await apply(" ".repeat(65536))).toEqual({ triggers: [{ pluginId: phone.id, triggered: false }] });
});

it("preserves detection for all 23 pruned subsumed tuples including national prefixes", async () => {
  const nanpAreaCodes = [
    "268", "264", "684", "246", "441", "242", "767", "500", "473", "671", "658",
    "345", "758", "670", "664", "787", "721", "649", "784", "284", "340",
  ];
  for (const npa of nanpAreaCodes) {
    expect(await apply(`Call +1 ${npa}-555-0199 now.`), `+1 ${npa}`).toEqual({ triggers: [{ pluginId: phone.id, triggered: true }] });
    expect(await apply(`Phone: 1-${npa}-555-0199 (ext)`), `national 1-${npa}`).toEqual({ triggers: [{ pluginId: phone.id, triggered: true }] });
  }
  expect(await apply("Reach +7 701 555 0199 soon.")).toEqual({ triggers: [{ pluginId: phone.id, triggered: true }] });
  expect(await apply("Phone: 8 701 555 0199 ok")).toEqual({ triggers: [{ pluginId: phone.id, triggered: true }] });
  expect(await apply("Desk +290 8123 today.")).toEqual({ triggers: [{ pluginId: phone.id, triggered: true }] });
});

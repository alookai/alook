import { describe, expect, it } from "vitest"
import { MAX_GENUI_BYTES } from "./genui-preview"
import {
  GenUiParseError,
  isSafeSvgAttrValue,
  jsxTagName,
  parseGenUiSource,
  validateGenUiSource,
} from "./genui-parser"

describe("genui-parser & validator", () => {
  it("parses script-style JSX with useState, derived consts, local sub-components, HTML aliases, and safe SVG", () => {
    const src = `
      import React from "react";
      const [seats, setSeats] = React.useState(12);
      const [{ label }, ...rest] = [{ label: "Team" }, 1];
      function Gauge({ pct }) {
        return (
          <svg viewBox="0 0 100 60" role="img" aria-label="Gauge">
            <defs>
              <linearGradient id="g1" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="var(--primary)" />
              </linearGradient>
            </defs>
            <path d="M 10 50 A 40 40 0 0 1 90 50" stroke="url(#g1)" fill="none" />
            <text x="50" y="45" textAnchor="middle">{pct}%</text>
          </svg>
        );
      }
      <Card title={label}>
        <div><p><strong>{seats}</strong> seats</p></div>
        <Gauge pct={seats * 2} />
        <Table>
          <TableRow header><TableCell>Plan</TableCell></TableRow>
        </Table>
      </Card>
    `
    const res = validateGenUiSource(src)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.program.stateDecls.size).toBe(1)
      expect(jsxTagName(res.program.rootExpr.openingElement as never)).toBe("")
      expect(jsxTagName((res.program.rootExpr.openingElement as { name: never }).name)).toBe("Card")
    }
  })

  it("supports export default function, arrow export, and top-level return", () => {
    const fnExport = validateGenUiSource(`
      export default function Widget() {
        const [n, setN] = useState(1);
        return <Button onClick={() => setN((v) => v + 1)}>{n}</Button>;
      }
    `)
    expect(fnExport.ok).toBe(true)

    const arrowExport = validateGenUiSource(`export default () => <Badge>Live</Badge>;`)
    expect(arrowExport.ok).toBe(true)

    const topReturn = validateGenUiSource(`const x = 42; return <Text>{x}</Text>;`)
    expect(topReturn.ok).toBe(true)
  })

  it("strips duplicate Acorn coordinates on syntax errors and rejects empty/NUL/oversized sources", () => {
    const syntax = validateGenUiSource("const [x, setX] = useState(1);\n<Card title='broken'")
    expect(syntax.ok).toBe(false)
    if (!syntax.ok) {
      expect(syntax.error).toMatch(/\(line \d+, col \d+\)$/)
      expect(syntax.error).not.toMatch(/\(\d+:\d+\)\s*\(line/)
    }

    expect(() => parseGenUiSource("   ")).toThrow(GenUiParseError)
    expect(() => parseGenUiSource("<Card />\0")).toThrow(GenUiParseError)
    expect(() => parseGenUiSource("const x = 1;")).toThrow(/must end with a JSX element/i)
    expect(() => parseGenUiSource("return;")).toThrow(/must return a JSX element/i)
    expect(() => parseGenUiSource("const x = useState(1); <Text>{x}</Text>")).toThrow(/destructure \[value, setValue\]/i)
    expect(() => parseGenUiSource("const [1, setX] = useState(1); <Text />")).toThrow(GenUiParseError)
    expect(() => parseGenUiSource("const [x, { a }] = useState(1); <Text />")).toThrow(/setter binding/i)
    expect(() => parseGenUiSource("if (true) {} <Text />")).toThrow(/Unsupported top-level statement/i)

    const oversized = validateGenUiSource(`<Text>${"a".repeat(MAX_GENUI_BYTES + 10)}</Text>`)
    expect(oversized.ok).toBe(false)
    if (!oversized.ok) expect(oversized.error).toMatch(/max 262144 bytes/)
  })

  it("rejects unknown tags, imperative loops, mutations, and DOM e.target.value/checked in onChange with clear hints", () => {
    const unknownTag = validateGenUiSource("<FancyChart value={1} />")
    expect(unknownTag.ok).toBe(false)
    if (!unknownTag.ok) {
      expect(unknownTag.error).toContain("<FancyChart>")
      expect(unknownTag.hint).toMatch(/documented Alook GenUI components/i)
    }

    const whileLoop = validateGenUiSource("function f() { while (true) { return 1; } } <Text>{f()}</Text>")
    expect(whileLoop.ok).toBe(false)
    if (!whileLoop.ok) {
      expect(whileLoop.error).toContain("WhileStatement")
      expect(whileLoop.hint).toContain(".map()")
    }

    const forLoop = validateGenUiSource("function f(arr) { for (const x of arr) { return x; } } <Text>{f([1])}</Text>")
    expect(forLoop.ok).toBe(false)
    if (!forLoop.ok) expect(forLoop.error).toContain("ForOfStatement")

    const mutation = validateGenUiSource("const [n, setN] = useState(0); const inc = () => { n++; }; <Button onClick={inc}>{n}</Button>")
    expect(mutation.ok).toBe(false)
    if (!mutation.ok) {
      expect(mutation.error).toContain("UpdateExpression")
      expect(mutation.hint).toContain("useState setters")
    }

    const domEventVal = validateGenUiSource("const [v, setV] = useState(''); <Input value={v} onChange={(e) => setV(e.target.value)} />")
    expect(domEventVal.ok).toBe(false)
    if (!domEventVal.ok) {
      expect(domEventVal.error).toContain("e.target.value/checked")
      expect(domEventVal.hint).toContain("receives the next value directly")
    }

    const domEventChecked = validateGenUiSource("const [c, setC] = useState(false); <Checkbox checked={c} onChange={(e) => setC(e.target.checked)} />")
    expect(domEventChecked.ok).toBe(false)
  })

  it("blocks unsafe SVG tags, attributes, event handlers, and non-local URLs", () => {
    for (const tag of ["foreignObject", "script", "style", "image", "use", "animate", "set", "a", "feImage"]) {
      const res = validateGenUiSource(`<svg viewBox="0 0 10 10"><${tag} /></svg>`)
      expect(res.ok, tag).toBe(false)
      if (!res.ok) expect(res.error).toContain(`<${tag}>`)
    }

    const hrefRes = validateGenUiSource(`<svg><path href="https://evil.test" /></svg>`)
    expect(hrefRes.ok).toBe(false)
    if (!hrefRes.ok) expect(hrefRes.error).toContain('Disallowed SVG attribute "href"')

    const xlinkRes = validateGenUiSource(`<svg><path xlink:href="#a" /></svg>`)
    expect(xlinkRes.ok).toBe(false)

    const onclickRes = validateGenUiSource(`<svg><rect onClick={() => {}} /></svg>`)
    expect(onclickRes.ok).toBe(false)

    const extUrlRes = validateGenUiSource(`<svg><rect fill="url(https://evil.test/x#g)" /></svg>`)
    expect(extUrlRes.ok).toBe(false)
    if (!extUrlRes.ok) expect(extUrlRes.error).toContain("Disallowed external URL")

    expect(isSafeSvgAttrValue("url(#capGrad)")).toBe(true)
    expect(isSafeSvgAttrValue("url('#cap-1')")).toBe(true)
    expect(isSafeSvgAttrValue("var(--primary)")).toBe(true)
    expect(isSafeSvgAttrValue("url(https://evil.test/#g)")).toBe(false)
    expect(isSafeSvgAttrValue("url(#unclosed")).toBe(false)
    expect(isSafeSvgAttrValue(`url(${" ".repeat(10_000)}`)).toBe(false)
    expect(isSafeSvgAttrValue("javascript:alert(1)")).toBe(false)
    expect(isSafeSvgAttrValue("data:image/svg+xml,<svg/>")).toBe(false)
    expect(isSafeSvgAttrValue("u\\72 l(//attacker.example/x)")).toBe(false)
    expect(isSafeSvgAttrValue("//attacker.example/x")).toBe(false)
    expect(isSafeSvgAttrValue("image-set(url(https://attacker.example/a.png))")).toBe(false)
    expect(isSafeSvgAttrValue("cross-fade(url(https://attacker.example/a.png), black)")).toBe(false)

    const cssEscRes = validateGenUiSource(`<svg><rect fill="u\\72 l(//attacker.example/x)" /></svg>`)
    expect(cssEscRes.ok).toBe(false)
  })

  it("rejects RegExp and BigInt literals at preflight validation", () => {
    const regexRes = validateGenUiSource(`const r = /^(a+)+$/; <Text>{String(r)}</Text>`)
    expect(regexRes.ok).toBe(false)
    if (!regexRes.ok) {
      expect(regexRes.error).toContain("Disallowed RegExp literal")
      expect(regexRes.hint).toMatch(/plain strings/i)
    }

    const bigIntRes = validateGenUiSource(`const n = 10n ** 10000000n; <Text>{String(n)}</Text>`)
    expect(bigIntRes.ok).toBe(false)
    if (!bigIntRes.ok) {
      expect(bigIntRes.error).toContain("Disallowed BigInt literal")
    }
  })
})

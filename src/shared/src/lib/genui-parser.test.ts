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

  it("preserves exact 1-based file line numbers when source has leading blank lines", () => {
    const syntax = validateGenUiSource("\n\n<Card title='broken'")
    expect(syntax.ok).toBe(false)
    if (!syntax.ok) expect(syntax.error).toMatch(/\(line 3, col \d+\)$/)

    const methodErr = validateGenUiSource("\n\nconst code = \"A\".codePointAt(0);\n<Text>{code}</Text>")
    expect(methodErr.ok).toBe(false)
    if (!methodErr.ok) {
      expect(methodErr.error).toBe(
        "String.codePointAt() is not allowed in the GenUI sandbox (line 3, col 14)",
      )
    }
  })

  it("rejects unsupported syntax, new, forbidden keys, sendReply misuse, and blocked calls in handlers", () => {
    const cases: Array<{ src: string; errMatch: RegExp; hintMatch?: RegExp }> = [
      {
        src: `<Button onClick={() => { switch (1) { default: return 1; } }}>Go</Button>`,
        errMatch: /Unsupported statement SwitchStatement/,
      },
      {
        src: `<Button onClick={() => { try { return 1; } catch { return 2; } }}>Go</Button>`,
        errMatch: /Unsupported statement TryStatement/,
      },
      {
        src: `<Button onClick={() => { lbl: { break lbl; } }}>Go</Button>`,
        errMatch: /Unsupported statement LabeledStatement/,
      },
      {
        src: `<Button onClick={() => { debugger; }}>Go</Button>`,
        errMatch: /Unsupported statement DebuggerStatement/,
      },
      {
        src: `const fn = function () { return 1; }; <Text>{fn()}</Text>`,
        errMatch: /Unsupported expression FunctionExpression/,
      },
      {
        src: `<Button onClick={() => import("./x")}>Go</Button>`,
        errMatch: /Unsupported expression ImportExpression/,
      },
      {
        src: `<Button onClick={() => import.meta}>Go</Button>`,
        errMatch: /Unsupported expression MetaProperty/,
      },
      {
        src: `<Button onClick={async () => 1}>Go</Button>`,
        errMatch: /Unsupported async function/,
      },
      {
        src: `function* gen() { return 1; } <Text>{gen}</Text>`,
        errMatch: /Unsupported generator function/,
      },
      {
        src: `<Button onClick={() => (~1)}>Go</Button>`,
        errMatch: /Unsupported unary operator "~"/,
      },
      {
        src: `<Button onClick={() => (1 & 2)}>Go</Button>`,
        errMatch: /Unsupported binary operator "&"/,
      },
      {
        src: `<Button onClick={() => new Date()}>Go</Button>`,
        errMatch: /`new` is only permitted for Set and Intl\.NumberFormat/,
      },
      {
        src: `<Button onClick={() => { const Set = () => {}; return new Set(); }}>Go</Button>`,
        errMatch: /`new` is only permitted for Set and Intl\.NumberFormat/,
      },
      {
        src: `<Button onClick={() => ({}).__proto__}>Go</Button>`,
        errMatch: /Access to forbidden property "__proto__" is blocked/,
      },
      {
        src: `<Button onClick={() => ({})["__proto__"]}>Go</Button>`,
        errMatch: /Access to forbidden property "__proto__" is blocked/,
      },
      {
        src: `<Button onClick={() => ({})["constructor"]}>Go</Button>`,
        errMatch: /Access to forbidden property "constructor" is blocked/,
      },
      {
        src: "<Button onClick={() => ({})[`prototype`]}>Go</Button>",
        errMatch: /Access to forbidden property "prototype" is blocked/,
      },
      {
        src: `<Slider value={1} onChange={() => alook.sendReply("x")} />`,
        errMatch: /alook\.sendReply\(\) can only be called from a <Button onClick> handler/,
      },
      {
        src: `<Button onClick={() => Date.now()}>Go</Button>`,
        errMatch: /"Date" is not defined or allowed in the GenUI sandbox/,
      },
      {
        src: `<Button onClick={() => fetch("/api")}>Go</Button>`,
        errMatch: /"fetch" is not defined or allowed in the GenUI sandbox/,
      },
      {
        src: `function unused() { if (false) { return window.location; } return 0; } <Text>{unused()}</Text>`,
        errMatch: /"window" is not defined or allowed in the GenUI sandbox/,
      },
      {
        src: `<Button onClick={() => Object.assign({}, {})}>Go</Button>`,
        errMatch: /Object\.assign\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        src: `<Button onClick={() => Math.random()}>Go</Button>`,
        errMatch: /Math\.random\(\) is not allowed in the GenUI sandbox/,
      },
      {
        src: `<Button onClick={() => String.fromCharCode(65)}>Go</Button>`,
        errMatch: /String\.fromCharCode\(\) is not allowed in the GenUI sandbox/,
      },
      {
        src: `<Button onClick={() => "abc".codePointAt(0)}>Go</Button>`,
        errMatch: /String\.codePointAt\(\) is not allowed in the GenUI sandbox/,
      },
      {
        src: "<Button onClick={() => `abc`.codePointAt(0)}>Go</Button>",
        errMatch: /String\.codePointAt\(\) is not allowed in the GenUI sandbox/,
      },
      {
        src: `<Button onClick={() => [1, 2].push(3)}>Go</Button>`,
        errMatch: /Array\.push\(\) is not allowed in the GenUI sandbox/,
      },
      {
        src: `<Button onClick={() => (1.5).toExponential()}>Go</Button>`,
        errMatch: /Number\.toExponential\(\) is not allowed in the GenUI sandbox/,
      },
      {
        src: `const f = (x = Date.now()) => x; <Text>{f()}</Text>`,
        errMatch: /"Date" is not defined or allowed in the GenUI sandbox/,
      },
      {
        src: `<Card {...Date.now()} />`,
        errMatch: /"Date" is not defined or allowed in the GenUI sandbox/,
      },
      {
        src: `const a = 1; const f = () => { a = 2; }; <Button onClick={f}>Go</Button>`,
        errMatch: /Disallowed mutable AssignmentExpression/,
      },
      {
        src: `const o = { [Date.now()]: 1 }; <Text>{o}</Text>`,
        errMatch: /"Date" is not defined or allowed in the GenUI sandbox/,
      },
      {
        src: `const { [Date.now()]: v } = {}; <Text>{v}</Text>`,
        errMatch: /"Date" is not defined or allowed in the GenUI sandbox/,
      },
      {
        src: `const o = {}; <Button onClick={() => o[Date.now()]}>Go</Button>`,
        errMatch: /"Date" is not defined or allowed in the GenUI sandbox/,
      },
      {
        src: `<Button onClick={() => ({ constructor: 1 })}>Go</Button>`,
        errMatch: /Access to forbidden property "constructor" is blocked/,
      },
      {
        src: `<Button onClick={() => ({ "__proto__": 1 })}>Go</Button>`,
        errMatch: /Access to forbidden property "__proto__" is blocked/,
      },
      {
        src: `<Button onClick={() => { const { constructor: c } = {}; return c; }}>Go</Button>`,
        errMatch: /Access to forbidden property "constructor" is blocked/,
      },
      {
        src: `<Button onClick={() => <Card constructor={1} />}>Go</Button>`,
        errMatch: /Access to forbidden property "constructor" is blocked/,
      },
    ]

    for (const tc of cases) {
      const res = validateGenUiSource(tc.src)
      expect(res.ok, tc.src).toBe(false)
      if (!res.ok) {
        expect(res.error, tc.src).toMatch(tc.errMatch)
        if (tc.hintMatch) expect(res.hint ?? "", tc.src).toMatch(tc.hintMatch)
      }
    }

    // Valid constructs must never false-positive
    const validSrc = `
      const [n, setN] = useState(1);
      const [empty] = useState();
      function readLater() { ; let unused; if (n > 0) return LATER.val; return; }
      const LATER = { val: 7 };
      const customObj = { push: (x) => x + 1 };
      const key = "a";
      const dynIdx = 0;
      const { [key]: picked = 1, ...restObj } = { a: 2, b: 3 };
      const [first = 0, , ...tail] = [10, 20, 30];
      const arr = [1, , ...tail];
      const s = new Set([1, 2]);
      const nf = new Intl.NumberFormat("en-US");
      const obj = { [key]: 1, ...restObj };
      const spreadProps = { tone: "primary" };
      const lbl = \`n=\${n > 0 ? -n : 0}\`;
      const fn = ({ x = 1, ...more }, ...others) => {
        const local = x + others.length + Object.keys(more).length;
        if (local > 0) return local; else return 0;
      };
      function MyAction({ onClick }) { return <Button onClick={onClick}>Run</Button>; }
      <>
        {/* comment */}
        <Text {...spreadProps}>
          {typeof window}|{window?.x ?? "ok"}|{readLater()}|{customObj.push(1)}|{picked}|{first}
        </Text>
        <Text>{arr.length}|{s.size}|{nf.format(n)}|{obj.a}|{fn({ x: 2 }, 3)}|{lbl}|{String(empty)}</Text>
        <MyAction onClick={() => alook.sendReply("ok")} />
        <Button onClick={() => { setN((v) => v + 1); alook.copy("hi".trim()[dynIdx]); }}>Inc</Button>
        <Button onClick={() => new Set(...[[1, 2]])}>SpreadSet</Button>
        <Text>{[() => "ok"]["0"]()}</Text>
      </>
    `
    expect(validateGenUiSource(validSrc).ok).toBe(true)
    expect(validateGenUiSource(`<Text>{"abc".length()}</Text>`).ok).toBe(true)
    expect(validateGenUiSource(`<Text>{[1].length()}</Text>`).ok).toBe(true)
  })
})

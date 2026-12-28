import { describe, expect, it, vi } from "vitest"
import { parseGenUiSource } from "./genui-parser"
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_STEPS,
  evaluateGenUiProgram,
  GenUiRuntimeError,
  GenUiSurfaceState,
  isGenUiElement,
  MAX_ARRAY_OUTPUT,
  MAX_RENDER_NODES,
  MAX_SET_SIZE,
  MAX_STRING_OUTPUT,
  preflightGenUiSource,
  type GenUiElementNode,
  type GenUiHostCapabilities,
} from "./genui-evaluator"

function makeCaps() {
  return {
    sendReply: vi.fn(),
    copy: vi.fn(),
    toast: vi.fn(),
  } satisfies GenUiHostCapabilities
}

function runProgram(
  source: string,
  state = new GenUiSurfaceState(),
  caps = makeCaps(),
  options?: Parameters<typeof evaluateGenUiProgram>[3],
) {
  const program = parseGenUiSource(source)
  return evaluateGenUiProgram(program, state, caps, options)
}

describe("genui evaluator & state", () => {
  it("evaluates expressions, destructuring, closures, local sub-components, safe built-ins, and bounded Set", () => {
    const state = new GenUiSurfaceState()
    const tree = runProgram(`
      const [count, setCount] = useState(() => 3);
      const [first, , ...rest] = [10, 20, 30, 40];
      const { a = 5, b, ...extra } = { b: 7, c: 9 };
      const nums = [3, 1, 2];
      const sorted = nums.sort((x, y) => x - y);
      const reversed = nums.reverse();
      const s = new Set(["x", "y", "x"]);
      const spreadSet = [...s];
      const fromSet = Array.from(s, (v) => v.toUpperCase());
      const fromLike = Array.from({ length: 3 }, (_, i) => i + 1);
      const formatted = new Intl.NumberFormat("en-US").format(1234);
      const parsed = JSON.parse('{"ok":true,"__proto__":{"polluted":1}}');
      const obj = Object.fromEntries([["k", "v"]]);
      const maybe = null?.foo ?? "fallback";
      const safeIn = "k" in obj;
      const sum = (x, ...ys) => ys.reduce((acc, n) => acc + n, x);
      function BadgeItem({ label, children }) {
        return <Badge tone="primary">{label}:{children}</Badge>;
      }
      <Card title={\`\${formatted}-\${maybe}-\${safeIn}\`}>
        <BadgeItem label="calc">{sum(count, first, a, b, rest.length, extra.c)}</BadgeItem>
        <Text>{sorted.join(",")}|{nums.join(",")}|{reversed.join(",")}</Text>
        <Text>{s.size}:{s.has("x")}:{spreadSet.join("")}:{fromSet.join("")}:{fromLike.join("")}</Text>
        <Text>{Object.keys(parsed).join(",")}:{Object.values(obj).join(",")}:{Object.entries(obj).length}</Text>
        <Text>{Math.round(Math.sin(0) + Math.cos(0))}:{Number.isFinite(1)}:{Boolean(1)}:{String(5)}</Text>
        <Button onClick={() => setCount((v) => v + 2)}>Inc</Button>
      </Card>
    `, state) as GenUiElementNode

    expect(isGenUiElement(tree)).toBe(true)
    expect(tree.tag).toBe("Card")
    expect(tree.props.title).toBe("1,234-fallback-true")
    const kids = tree.children as GenUiElementNode[]
    expect(kids[0]!.tag).toBe("Badge")
    expect(kids[0]!.children).toEqual(["calc", ":", 36])
    // Original array is never mutated by sort()/reverse()
    expect(kids[1]!.children).toEqual(["1,2,3", "|", "3,1,2", "|", "2,1,3"])
    expect(kids[2]!.children).toEqual([2, ":", true, ":", "xy", ":", "XY", ":", "123"])
    expect(kids[3]!.children).toEqual(["ok", ":", "v", ":", 1])
    expect(kids[4]!.children).toEqual([1, ":", true, ":", true, ":", "5"])

    const btn = kids[5]!
    ;(btn.props.onClick as () => void)()
    expect(state.get("count")).toBe(5)
  })

  it("blocks globals, prototype pollution, unsafe new, and render-time capability/setter calls", () => {
    const caps = makeCaps()
    const globalsTree = runProgram(`
      <Text>{typeof window}|{typeof document}|{typeof globalThis}|{typeof fetch}|{typeof eval}|{typeof Function}</Text>
    `, new GenUiSurfaceState(), caps) as GenUiElementNode
    expect(globalsTree.children).toEqual(["undefined", "|", "undefined", "|", "undefined", "|", "undefined", "|", "undefined", "|", "undefined"])

    expect(() => runProgram(`const x = ({}).__proto__; <Text>{x}</Text>`)).toThrow(/forbidden property "__proto__"/i)
    expect(() => runProgram(`const x = ([]).constructor; <Text>{x}</Text>`)).toThrow(/forbidden property "constructor"/i)
    expect(() => runProgram(`const x = ("").prototype; <Text>{x}</Text>`)).toThrow(/forbidden property "prototype"/i)
    expect(() => runProgram(`const x = new Object(); <Text>{x}</Text>`)).toThrow(/only permitted for Set and Intl\.NumberFormat/i)
    expect(() => runProgram(`const x = alook.sendReply("sneaky"); <Text>{x}</Text>`)).toThrow(/only be called from user event handlers/i)
    expect(() => runProgram(`const [n, setN] = useState(0); const x = setN(1); <Text>{n}{x}</Text>`)).toThrow(/only be called from user event handlers/i)
    expect(caps.sendReply).not.toHaveBeenCalled()
  })

  it("enforces step budget, recursion depth, string OOM limits, array/flat caps, and Set cap", () => {
    expect(() => runProgram(
      `const big = "x".repeat(100000); <Text>{big}</Text>`,
    )).toThrow(new RegExp(`exceeds ${MAX_STRING_OUTPUT.toLocaleString()}`))

    expect(() => runProgram(
      `const big = "x".padStart(70000, "a"); <Text>{big}</Text>`,
    )).toThrow(/padStart length exceeds/i)

    expect(() => runProgram(
      `const big = "x".padEnd(70000, "a"); <Text>{big}</Text>`,
    )).toThrow(/padEnd length exceeds/i)

    expect(() => runProgram(
      `const chunk = "a".repeat(40000); const joined = [chunk, chunk].join(""); <Text>{joined}</Text>`,
    )).toThrow(/String output exceeds/i)

    expect(() => runProgram(
      `const chunk = "a".repeat(40000); const added = chunk + chunk; <Text>{added}</Text>`,
    )).toThrow(/String output exceeds/i)

    expect(() => runProgram(
      `const chunk = "a".repeat(40000); const tpl = \`\${chunk}\${chunk}\`; <Text>{tpl}</Text>`,
    )).toThrow(/String output exceeds/i)

    expect(() => runProgram(
      `const arr = Array(${MAX_ARRAY_OUTPUT + 1}); <Text>{arr.length}</Text>`,
    )).toThrow(/Array length must be/i)

    expect(() => runProgram(
      `const arr = Array.from({ length: ${MAX_ARRAY_OUTPUT + 1} }); <Text>{arr.length}</Text>`,
    )).toThrow(/Array\.from length exceeds/i)

    expect(() => runProgram(
      `const s = new Set(Array.from({ length: ${MAX_SET_SIZE + 1} }, (_, i) => i)); <Text>{s.size}</Text>`,
    )).toThrow(/Set size exceeds/i)

    expect(() => runProgram(
      `function recurse(n) { return n <= 0 ? 0 : recurse(n - 1); } <Text>{recurse(50)}</Text>`,
    )).toThrow(new RegExp(`Maximum call depth exceeded \\(${DEFAULT_MAX_DEPTH}\\)`))

    expect(() => runProgram(
      `const items = Array.from({ length: 200 }, (_, i) => i); const total = items.map((x) => items.map((y) => x + y)).flat(2); <Text>{total.length}</Text>`,
      new GenUiSurfaceState(),
      makeCaps(),
      { maxSteps: 500 },
    )).toThrow(/Execution step limit exceeded \(500 steps\)/)

    expect(DEFAULT_MAX_STEPS).toBe(50_000)
  })

  it("gates event handlers, forwards capabilities, and routes runtime event errors to onEventError", () => {
    const caps = makeCaps()
    const onEventError = vi.fn()
    const tree = runProgram(`
      <Row>
        <Button onClick={() => { alook.sendReply("ok"); alook.copy("clip"); alook.toast("hi", "success"); }}>Act</Button>
        <Button onClick={() => { const x = null; return x.boom; }}>Fail</Button>
      </Row>
    `, new GenUiSurfaceState(), caps, { onEventError }) as GenUiElementNode

    const [actBtn, failBtn] = tree.children as GenUiElementNode[]
    ;(actBtn!.props.onClick as () => void)()
    expect(caps.sendReply).toHaveBeenCalledWith("ok")
    expect(caps.copy).toHaveBeenCalledWith("clip")
    expect(caps.toast).toHaveBeenCalledWith("hi", "success")

    ;(failBtn!.props.onClick as () => void)()
    expect(onEventError).toHaveBeenCalledTimes(1)
    expect(onEventError.mock.calls[0]![0]).toBeInstanceOf(GenUiRuntimeError)
  })

  it("covers unary/binary/logical/conditional operators, statements, fragments, JSX spread, and edge error guards", () => {
    const tree = runProgram(`
      function classify(n) {
        if (n < 0) {
          const abs = -n;
          return abs;
        } else if (n === 0) {
          return 0;
        }
        return n * 2;
      }
      const extraProps = { tone: "warning", size: "sm" };
      const nested = [[1, 2], [3]].flat(1).concat([4]);
      const calc = (10 - 3) * 2 / 7 + (9 % 4) + (2 ** 3) + (+ "1");
      const flags = [1 == "1", 1 != 2, 1 < 2, 2 <= 2, 3 > 2, 3 >= 3, !false, true && "yes", false || "or"];
      const jsonOut = JSON.stringify({ a: 1 });
      const arrCtor = Array(2);
      const arrItems = Array(1, 2);
      const indexed = nested[0];
      const strChar = "abc"[1];
      const numFmt = (3.14159).toFixed(2);
      <>
        <Text {...extraProps}>{classify(-4)}|{classify(0)}|{classify(5)}|{calc}|{flags.join(",")}</Text>
        <Text>{nested.join("-")}|{jsonOut}|{arrCtor.length}|{arrItems.length}|{indexed}|{strChar}|{numFmt}</Text>
        <Text>{Object.keys(null).length}|{Object.values(null).length}|{Object.entries(null).length}</Text>
      </>
    `) as GenUiElementNode

    expect(tree.tag).toBe("Fragment")
    const [t1, t2, t3] = tree.children as GenUiElementNode[]
    expect(t1!.props.tone).toBe("warning")
    expect(t1!.children).toEqual([4, "|", 0, "|", 10, "|", 12, "|", "true,true,true,true,true,true,true,yes,or"])
    expect(t2!.children).toEqual(["1-2-3-4", "|", '{"a":1}', "|", 2, "|", 2, "|", 1, "|", "b", "|", "3.14"])
    expect(t3!.children).toEqual([0, "|", 0, "|", 0])

    expect(() => runProgram(`const x = null; <Text>{x.foo}</Text>`)).toThrow(/Cannot read property "foo" of null/)
    expect(() => runProgram(`const f = 123; <Text>{f()}</Text>`)).toThrow(/Attempted to call a non-function value/)
  })

  it("manages GenUiSurfaceState init idempotency, subscriptions, and no-op updates", () => {
    const state = new GenUiSurfaceState()
    const listener = vi.fn()
    const unsub = state.subscribe(listener)

    expect(state.init("count", 1)).toBe(1)
    expect(state.init("count", 99)).toBe(1)
    expect(state.get("count")).toBe(1)

    state.set("count", 1)
    expect(listener).not.toHaveBeenCalled()

    state.set("count", (prev: unknown) => Number(prev) + 4)
    expect(state.get("count")).toBe(5)
    expect(listener).toHaveBeenCalledTimes(1)

    unsub()
    state.set("count", 6)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("blocks all P0-2 OOM/DoS vectors (JSX DAG, RegExp, BigInt, flat/JSON DAG, join, replaceAll, flatMap, concat) fast", () => {
    // 1. JSX DAG explosion (> 2,000 nodes)
    expect(() => runProgram(`
      const n0 = <Text>x</Text>;
      const n1 = <Row>{n0}{n0}</Row>;
      const n2 = <Row>{n1}{n1}</Row>;
      const n3 = <Row>{n2}{n2}</Row>;
      const n4 = <Row>{n3}{n3}</Row>;
      const n5 = <Row>{n4}{n4}</Row>;
      const n6 = <Row>{n5}{n5}</Row>;
      const n7 = <Row>{n6}{n6}</Row>;
      const n8 = <Row>{n7}{n7}</Row>;
      const n9 = <Row>{n8}{n8}</Row>;
      const n10 = <Row>{n9}{n9}</Row>;
      const n11 = <Row>{n10}{n10}</Row>;
      <Column>{n11}</Column>
    `)).toThrow(new RegExp(`Rendered node count exceeds ${MAX_RENDER_NODES.toLocaleString()}`))

    // 2. RegExp & BigInt literals rejected even when evaluator runs directly
    expect(() => runProgram(`const r = /^(a+)+$/; <Text>{r}</Text>`)).toThrow(/Disallowed RegExp literal/)
    expect(() => runProgram(`const b = 10n ** 10000000n; <Text>{b}</Text>`)).toThrow(/Disallowed BigInt literal/)

    // 3. 8-deep array DAG .flat(8) and JSON.stringify(dag)
    const dagPrelude = `
      const a0 = [1, 2, 3, 4];
      const a1 = [a0, a0, a0, a0];
      const a2 = [a1, a1, a1, a1];
      const a3 = [a2, a2, a2, a2];
      const a4 = [a3, a3, a3, a3];
      const a5 = [a4, a4, a4, a4];
      const a6 = [a5, a5, a5, a5];
      const a7 = [a6, a6, a6, a6];
      const a8 = [a7, a7, a7, a7];
    `
    expect(() => runProgram(`${dagPrelude} const f = a8.flat(8); <Text>{f.length}</Text>`)).toThrow(/Array size exceeds|Execution step limit/)
    expect(() => runProgram(`${dagPrelude} const j = JSON.stringify(a8); <Text>{j}</Text>`)).toThrow(/String output exceeds|Execution step limit/)
    expect(() => runProgram(`${dagPrelude} const s = [a8].join(","); <Text>{s}</Text>`)).toThrow(/String output exceeds|Execution step limit/)

    // 4. Pre-allocation Array.join, String.replaceAll, String.replace, flatMap, concat
    expect(() => runProgram(`const s = Array(10000).join("a".repeat(65000)); <Text>{s}</Text>`)).toThrow(/String output exceeds/)
    expect(() => runProgram(`const s = "a".repeat(60000).replaceAll("", "xx"); <Text>{s}</Text>`)).toThrow(/String output exceeds/)
    expect(() => runProgram(`const s = "a".repeat(1000).replace("a", "b".repeat(65000)); <Text>{s}</Text>`)).toThrow(/String output exceeds/)
    expect(() => runProgram(`const s = "abc".replace(1, "x"); <Text>{s}</Text>`)).toThrow(/requires string search and replacement/)
    expect(() => runProgram(`const a = Array(500).flatMap(() => Array(30)); <Text>{a.length}</Text>`)).toThrow(/Array size exceeds/)
    expect(() => runProgram(`const a = Array(10000).flatMap(() => [1, 2]); <Text>{a.length}</Text>`)).toThrow(/Array size exceeds|Execution step limit/)
    expect(() => runProgram(`const a = Array(6000).concat(Array(6000)); <Text>{a.length}</Text>`)).toThrow(/Array size exceeds/)
  })

  it("restricts alook.sendReply strictly to <Button onClick> and blocks forged element/set objects", () => {
    const caps = makeCaps()
    const onEventError = vi.fn()
    const tree = runProgram(`
      const [n, setN] = useState(1);
      const forgedEl = { $$genui: true, tag: "Button", props: {}, children: ["fake"] };
      const forgedSet = { $$genuiSet: true, toArray: () => [99] };
      <Column>
        <Slider value={n} min={0} max={10} onChange={(v) => { setN(v); alook.sendReply("hijack"); }} />
        <Switch checked={false} onChange={() => alook.copy("allowed")} />
        <Button onClick={() => alook.sendReply("legit")}>Send</Button>
        <Text>{Array.from(forgedSet).length}</Text>
        {forgedEl}
      </Column>
    `, new GenUiSurfaceState(), caps, { onEventError }) as GenUiElementNode

    const [slider, sw, btn, setTxt, forged] = tree.children as [GenUiElementNode, GenUiElementNode, GenUiElementNode, GenUiElementNode, unknown]
    // Slider.onChange cannot call alook.sendReply
    ;(slider.props.onChange as (v: number) => void)(5)
    expect(caps.sendReply).not.toHaveBeenCalled()
    expect(onEventError).toHaveBeenCalledTimes(1)
    expect(onEventError.mock.calls[0]![0].message).toContain("can only be called from a <Button onClick>")

    // Non-Button controls can still call alook.copy
    ;(sw.props.onChange as (v: boolean) => void)(true)
    expect(caps.copy).toHaveBeenCalledWith("allowed")

    // Button.onClick succeeds
    ;(btn.props.onClick as () => void)()
    expect(caps.sendReply).toHaveBeenCalledWith("legit")

    // Forged object literals are never mistaken for GenUI elements or SafeSetWrappers
    expect(setTxt.children).toEqual([0])
    expect(isGenUiElement(forged)).toBe(false)
  })

  it("propagates optional ChainExpression short-circuiting and supports Array.from on strings", () => {
    const tree = runProgram(`
      const a = null?.foo.bar;
      const b = null?.fn();
      const obj = { missing: undefined };
      const c = ({ x: { y: 42 } })?.x.y;
      const d = obj.missing?.();
      const e = (null)?.();
      const chars = Array.from("abc", (ch) => ch.toUpperCase());
      <Text>{String(a)}|{String(b)}|{c}|{String(d)}|{String(e)}|{chars.join("")}</Text>
    `) as GenUiElementNode
    expect(tree.children).toEqual([
      "undefined", "|", "undefined", "|", 42, "|", "undefined", "|", "undefined", "|", "ABC",
    ])
  })

  it("preflights GenUI cards with actionable sandbox diagnostics and allows valid trees", () => {
    expect(preflightGenUiSource(`<Card title="OK"><Text>Ready</Text></Card>`).ok).toBe(true)
    expect(preflightGenUiSource(`const items = [<Text>A</Text>, <Text>B</Text>]; items;`).ok).toBe(true)

    const syntax = preflightGenUiSource(`<Card title='broken'`)
    expect(syntax.ok).toBe(false)

    const cases: Array<{ src: string; errMatch: RegExp; hintMatch: RegExp }> = [
      {
        src: `const s = "A";\nconst code = s.codePointAt(0);\n<Text>{code}</Text>`,
        errMatch: /String\.codePointAt\(\) is not allowed in the GenUI sandbox \(line 2, col 14\)/,
        hintMatch: /GenUI sandbox-allowed String\/Array\/Number methods/,
      },
      {
        src: `const list = [1]; const n = list.push(2); <Text>{n}</Text>`,
        errMatch: /Array\.push\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        src: `const num = 1.5; const exp = num.toExponential(); <Text>{exp}</Text>`,
        errMatch: /Number\.toExponential\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        src: `const O = Object; const r = O.assign({}, {}); <Text>{String(r)}</Text>`,
        errMatch: /Object\.assign\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        src: `const M = Math; const r = M.random(); <Text>{r}</Text>`,
        errMatch: /Math\.random\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        src: `const S = String; const r = S.fromCharCode(65); <Text>{r}</Text>`,
        errMatch: /String\.fromCharCode\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        src: `const A = Array; const r = A.of(1); <Text>{String(r)}</Text>`,
        errMatch: /Array\.of\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        src: `const I = Intl; const r = I.DateTimeFormat(); <Text>{String(r)}</Text>`,
        errMatch: /Intl\.DateTimeFormat\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        src: `const a = [1]; const v = a[0](); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "a\.0"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const a = []; const v = a[0](); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "a\.0"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const a = [1]; const v = a.length(); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "a\.length"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const v = [1].length(); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "length"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const v = "abc".length(); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "length"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const s = "a"; const v = s.length(); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "s\.length"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const s = ""; const v = s[0](); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "s\.0"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const v = Math.PI(); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "Math\.PI"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const v = ({}).missing(); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value "missing"/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const u = undefined; const x = u.foo; <Text>{x}</Text>`,
        errMatch: /Cannot read property "foo" of undefined \(line 1, col 32\)/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const v = (123)(); <Text>{v}</Text>`,
        errMatch: /Attempted to call a non-function value \(line 1, col 11\)/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const NotAComp = 42; <NotAComp />`,
        errMatch: /Unknown or non-function GenUI component <NotAComp>/,
        hintMatch: /Fix the GenUI sandbox runtime error/,
      },
      {
        src: `const Bad = () => ({ title: "plain" }); <Bad />`,
        errMatch: /GenUI card root did not render a GenUI element/,
        hintMatch: /Return a GenUI JSX element/,
      },
      {
        src: `const x = alook.sendReply("now"); <Text>{x}</Text>`,
        errMatch: /alook\.sendReply\(\) can only be called from user event handlers/,
        hintMatch: /Move alook\.\* and useState setter calls inside event handlers/,
      },
    ]

    for (const tc of cases) {
      const res = preflightGenUiSource(tc.src)
      expect(res.ok, tc.src).toBe(false)
      if (!res.ok) {
        expect(res.error, tc.src).toMatch(tc.errMatch)
        expect(res.hint ?? "", tc.src).toMatch(tc.hintMatch)
      }
    }

    // Direct runtime evaluator diagnostics for unbound globals & edge safe-ops branches
    expect(() => runProgram(`const d = Date.now(); <Text>{d}</Text>`)).toThrow(
      /Cannot read property "now" of undefined \("Date" is not defined or allowed/,
    )
    expect(() => runProgram(`const r = fetch("/api"); <Text>{r}</Text>`)).toThrow(
      /"fetch" is not defined or allowed in the GenUI sandbox/,
    )
    expect(() => runProgram(`const a = [1].flatMap(123); <Text>{a}</Text>`)).toThrow(
      /Array\.flatMap callback must be a function/,
    )
    expect(() => runProgram(`<Text>{~1}</Text>`)).toThrow(/Unsupported unary operator: ~/)
    expect(() => runProgram(`<Text>{1 & 2}</Text>`)).toThrow(/Unsupported binary operator: &/)
    expect(() => runProgram(`<Text>{"abc".replace("a", 1)}</Text>`)).toThrow(
      /requires string search and replacement/,
    )
    const multiText = runProgram(`<Text>\n  line one\n  line two\n</Text>`) as GenUiElementNode
    expect(multiText.children).toEqual(["line one line two"])

    // P1-1 spread args in new Set(...), P1-3 callable array literal index, P2-1 block fn hoisting
    const paritySrc = `
      const spreadSet = new Set(...[[1, 2, 1]]);
      const fnIdx = [() => "ok"]["0"]();
      function outer() {
        return inner();
        function inner() { return 42; }
      }
      <Text>{spreadSet.size}|{fnIdx}|{outer()}</Text>
    `
    expect(preflightGenUiSource(paritySrc).ok).toBe(true)
    const parityTree = runProgram(paritySrc) as GenUiElementNode
    expect(parityTree.children).toEqual([2, "|", "ok", "|", 42])
    const replaceEdge = runProgram(`
      const r1 = "ab".replace("", "-");
      const r2 = "ab".replaceAll("", "-");
      const r3 = "aba".replace("a", "X");
      const r4 = "aba".replaceAll("a", "X");
      const r5 = "abc".replace("z", "X");
      const fl = [[1], [2]].flat();
      const fl0 = [[1]].flat(0);
      const cc = [1].concat(2, [3]);
      const j = JSON.stringify([null, true, false, 1, 1 / 0, "hi", undefined, { k: 2, fn: () => 1 }]);
      const strObj = String({ a: 1 }) + "|" + String([1, null, 2]);
      <Text>
        {r1}|{r2}|{r3}|{r4}|{r5}|{fl.join(",")}|{fl0.length}|{cc.join(",")}|{j}|{strObj}
      </Text>
    `) as GenUiElementNode
    expect(replaceEdge.children).toEqual([
      "-ab", "|", "-a-b-", "|", "Xba", "|", "XbX", "|", "abc", "|",
      "1,2", "|", 1, "|", "1,2,3", "|",
      '[null,true,false,1,null,"hi",null,{"k":2}]', "|", "[object Object]|1,,2",
    ])
  })

  it("handles omitted host capabilities in event handlers and AST nodes without loc metadata", () => {
    const program = parseGenUiSource(`
      <Row>
        <Button onClick={() => {
          alook.sendReply("ok");
          alook.sendReply();
          alook.copy("clip");
          alook.copy();
          alook.toast("hi", "success");
          alook.toast();
        }}>Act</Button>
      </Row>
    `)
    const tree = evaluateGenUiProgram(program, new GenUiSurfaceState()) as GenUiElementNode
    const btn = (tree.children as GenUiElementNode[])[0]!
    expect(() => (btn.props.onClick as () => void)()).not.toThrow()

    const noLocProgram = {
      statements: [],
      stateDecls: new Map(),
      rootExpr: {
        type: "CallExpression",
        callee: { type: "Literal", value: 123 },
        arguments: [],
      },
    }
    expect(() => evaluateGenUiProgram(noLocProgram, new GenUiSurfaceState())).toThrow(
      /^Attempted to call a non-function value$/,
    )
  })

  it("tags submit-bound Button onClick handlers and leaves non-submit buttons untouched", () => {
    const tree = runProgram(`
      const [count, setCount] = useState(0);
      const api = alook;
      const { sendReply } = alook;
      const directAlias = alook.sendReply;
      function outerHelper() { innerHelper(); }
      function innerHelper() { alook.sendReply("from helper"); }
      function cycleA() { return cycleB(); }
      function cycleB() { return cycleA(); }
      const actions = { submit: () => alook.sendReply("obj method"), copy: () => alook.copy("c") };
      const ctx = { actions };
      const nonSubmitObj = { sendReply: () => {} };
      function SubmitChild(props) {
        return (
          <Column>
            <Button onClick={() => props.onSubmit()}>PropMethod</Button>
            <Button onClick={() => { const { onSubmit } = props; onSubmit(); }}>PropDestructured</Button>
            <Button onClick={() => props.toString()}>ProtoSafe</Button>
          </Column>
        );
      }
      <Column>
        <Button onClick={() => alook.sendReply("direct")}>Direct</Button>
        <Button onClick={() => alook["sendReply"]("computed")}>Computed</Button>
        <Button onClick={() => api.sendReply("aliased")}>Aliased</Button>
        <Button onClick={() => sendReply("destructured")}>Destructured</Button>
        <Button onClick={directAlias}>DirectRef</Button>
        <Button onClick={() => outerHelper()}>Transitive</Button>
        <Button onClick={() => actions.submit()}>ObjMethod</Button>
        <Button onClick={() => ctx.actions.submit()}>NestedObjMethod</Button>
        <Button onClick={() => { const localApi = alook; localApi.sendReply("local alias"); }}>LocalAlias</Button>
        <Button onClick={() => { const { sendReply: fire } = alook; fire("local destruct"); }}>LocalDestruct</Button>
        <Button onClick={() => actions.copy()}>ObjCopy</Button>
        <Button onClick={() => alook.copy("copy")}>Copy</Button>
        <Button onClick={() => setCount(count + 1)}>Increment</Button>
        <Button onClick={() => { const x = { sendReply: 1 }; nonSubmitObj.sendReply(); return x; }}>LocalKey</Button>
        <Button onClick={cycleA}>Cycle</Button>
        <Button>NoHandler</Button>
        <SubmitChild onSubmit={() => alook.sendReply("prop")} />
      </Column>
    `) as GenUiElementNode

    const topButtons = tree.children.slice(0, -1) as GenUiElementNode[]
    const childButtons = (tree.children[tree.children.length - 1] as GenUiElementNode).children as GenUiElementNode[]
    const flags = [...topButtons, ...childButtons].map((b) => [String(b.children[0]), Boolean(b.sendReplyButton)])
    expect(flags).toEqual([
      ["Direct", true],
      ["Computed", true],
      ["Aliased", true],
      ["Destructured", true],
      ["DirectRef", true],
      ["Transitive", true],
      ["ObjMethod", true],
      ["NestedObjMethod", true],
      ["LocalAlias", true],
      ["LocalDestruct", true],
      ["ObjCopy", false],
      ["Copy", false],
      ["Increment", false],
      ["LocalKey", false],
      ["Cycle", false],
      ["NoHandler", false],
      ["PropMethod", true],
      ["PropDestructured", true],
      ["ProtoSafe", false],
    ])
  })
})

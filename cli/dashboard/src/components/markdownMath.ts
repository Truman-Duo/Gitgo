import {Marked, type TokenizerExtension} from "marked";
import {stringWidth} from "../../vendor/ink/src/core/stringWidth.js";

// Tokenize at the existing GFM boundary. The lexer consumes code spans,
// fenced code and escaped dollars before our tokenizer ever sees their body.
const inlineMath: TokenizerExtension = {
  name: "inlineMath",
  level: "inline",
  start: src => src.indexOf("$"),
  tokenizer(src) {
    if (src[0] !== "$" || src[1] === "$" || !src[1] || /\s/.test(src[1])) return;
    for (let i = 1; i < src.length && src[i] !== "\n"; i++) {
      if (src[i] === "\\" && src[i + 1] !== "\n") {
        i++;
        continue;
      }
      if (src[i] !== "$") continue;
      if (i === 1 || /\s/.test(src[i - 1]!) || /[\d$]/.test(src[i + 1] || "")) return;
      const text = src.slice(1, i);
      if (/^\d[\d,.]*\s/.test(text)) return;
      return {type: "inlineMath", raw: src.slice(0, i + 1), text};
    }
  },
};
const blockMath: TokenizerExtension = {
  name: "blockMath",
  level: "block",
  start(src) {
    const i = src.search(/\n {0,3}\$\$/);
    return i < 0 ? undefined : i + 1;
  },
  tokenizer(src) {
    const open = /^ {0,3}\$\$/.exec(src);
    if (!open) return;
    const from = open[0].length;
    let end = from;
    for (; end < src.length; end++) {
      // An unfinished equation cannot consume a following fenced code block.
      if (src[end] === "\n" && /^ {0,3}(?:`{3,}|~{3,})/.test(src.slice(end + 1))) {
        return {type: "blockMath", raw: src.slice(0, end), text: src.slice(from, end), closed: false};
      }
      if (src[end] === "\\") {
        end++;
        continue;
      }
      if (src.startsWith("$$", end) && /^[ \t]*(?:\n|$)/.test(src.slice(end + 2))) break;
    }
    const closed = end < src.length;
    const raw = closed ? src.slice(0, end + 2) : src;
    return {type: "blockMath", raw, text: src.slice(from, end), closed};
  },
};
export const markdown = new Marked({gfm: true, extensions: [inlineMath, blockMath]});

type Grid = {lines: string[]; base: number; width: number};
const symbols: Record<string, string> = {
  sum: "∑",
  prod: "∏",
  int: "∫",
  pm: "±",
  times: "×",
  cdot: "·",
  div: "÷",
  neq: "≠",
  le: "≤",
  ge: "≥",
  leq: "≤",
  geq: "≥",
  approx: "≈",
  infty: "∞",
  to: "→",
  rightarrow: "→",
  in: "∈",
  notin: "∉",
  partial: "∂",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  sigma: "σ",
  rho: "ρ",
  phi: "φ",
  pi: "π",
  omega: "ω",
  Delta: "Δ",
  Sigma: "Σ",
  Omega: "Ω",
  ldots: "…",
  cdots: "⋯",
  sin: "sin",
  cos: "cos",
  tan: "tan",
  log: "log",
  ln: "ln",
  lim: "lim",
  quad: "  ",
  qquad: "    ",
  ",": " ",
  " ": " ",
  "{": "{",
  "}": "}",
  "%": "%",
  $: "$",
  _: "_",
  "&": "&",
};
const scripts = [
  ["0123456789+-=()aehijklmnoprstuvx", "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ"],
  ["0123456789+-=()abcdefghijklmnoprstuvwxyz", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ"],
] as const;
function invalid(): never {
  throw new RangeError("unsupported math");
}
function grid(lines: string[], base = 0): Grid {
  if (lines.length > 32) invalid();
  const width = Math.max(...lines.map(stringWidth));
  if (width > 384) invalid();
  return {lines, base, width};
}
const single = (text: string) => grid([text]);
function fit(text: string, width: number, center = true) {
  const spare = width - stringWidth(text);
  const left = center ? Math.floor(spare / 2) : 0;
  return " ".repeat(left) + text + " ".repeat(spare - left);
}
function centered(g: Grid, width: number) {
  return g.lines.map(t => fit(t, width));
}
function join(parts: Grid[]): Grid {
  if (!parts.length) return single("");
  const base = Math.max(...parts.map(p => p.base));
  const below = Math.max(...parts.map(p => p.lines.length - p.base));
  return grid(
    Array.from({length: base + below}, (_, i) =>
      parts.map(p => fit(p.lines[i - base + p.base] ?? "", p.width, false)).join(""),
    ),
    base,
  );
}
function inlineScript(g: Grid, high: boolean) {
  const [from, to] = scripts[high ? 1 : 0];
  const raw = g.lines[0]!;
  if ([...raw].some(c => !from.includes(c))) return (high ? "^" : "_") + "(" + raw + ")";
  return [...raw].map(c => to[from.indexOf(c)]).join("");
}

/** Both projections parse the same bounded grammar. A projection may
 * reject a construct; never emit a partly understood formula. */
export type MathLayout<T> = {
  atom: (value: string, command?: string) => T;
  row: (parts: T[]) => T;
  scripts: (atom: T, lower: T | undefined, upper: T | undefined, limits: boolean) => T;
  matrix: (rows: T[][], environment: string) => T;
  root: (body: T) => T;
  fraction: (top: T, bottom: T) => T;
};

export function layoutMath(source: string, block: boolean): Grid | undefined {
  return parseMath(source, {
    atom: single,
    row: join,
    scripts(atom, low, high, limits) {
      if (!block) return single(
        atom.lines[0] + (low ? inlineScript(low, false) : "") + (high ? inlineScript(high, true) : ""),
      );
      if (limits) {
        const w = Math.max(atom.width, low?.width ?? 0, high?.width ?? 0);
        return grid(
          [...(high ? centered(high, w) : []), ...centered(atom, w), ...(low ? centered(low, w) : [])],
          high?.lines.length ?? 0,
        );
      }
      return join([atom, grid([...(high?.lines ?? []), "", ...(low?.lines ?? [])], high?.lines.length ?? 0)]);
    },
    matrix(rows, environment) {
      if (!block) invalid();
      const widths = rows[0]!.map((_, col) => Math.max(...rows.map(r => r[col]!.width)));
      const lines = rows.flatMap(
        r =>
          join(
            r.map((g, k) =>
              grid(
                centered(g, widths[k]!).map(s => (k ? "  " : "") + s),
                g.base,
              ),
            ),
          ).lines,
      );
      const pair = (
        {bmatrix: "[]", pmatrix: "()", vmatrix: "||", Bmatrix: "{}", matrix: "  "} as Record<string, string>
      )[environment]!;
      return grid(
        lines.map(line => pair[0] + " " + line + " " + pair[1]),
        Math.floor(lines.length / 2),
      );
    },
    root(root) {
      if (!block) return single("√(" + root.lines[0] + ")");
      return grid(
        [" " + "─".repeat(root.width), ...root.lines.map((l, k) => (k === root.base ? "√" : "│") + l)],
        root.base + 1,
      );
    },
    fraction(top, bottom) {
      if (!block) return single("(" + top.lines[0] + ")/(" + bottom.lines[0] + ")");
      const width = Math.max(top.width, bottom.width);
      return grid([...centered(top, width), "─".repeat(width), ...centered(bottom, width)], top.lines.length);
    },
  });
}

function blackboard(letter: string) {
  const exceptions: Record<string,string> = {C:"ℂ",H:"ℍ",N:"ℕ",P:"ℙ",Q:"ℚ",R:"ℝ",Z:"ℤ"};
  return exceptions[letter] ?? String.fromCodePoint(0x1d538 + letter.charCodeAt(0) - 65);
}

export function parseMath<T extends {width: number}>(source: string, layout: MathLayout<T>): T | undefined {
  if (!source.trim() || source.length > 1200 || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(source)) return;
  let i = 0,
    budget = 512;
  const space = () => {
    while (i < source.length && /\s/.test(source[i]!)) i++;
  };
  function row(depth: number, inMatrix = false): T {
    if (depth > 12) invalid();
    const parts: T[] = [];
    space();
    while (i < source.length && source[i] !== "}") {
      if (inMatrix && (source[i] === "&" || source.startsWith("\\\\", i) || source.startsWith("\\end{", i))) break;
      const sum = /^\\(?:sum|prod)(?![a-zA-Z])/.test(source.slice(i));
      const atom = read(depth);
      space();
      let low: T | undefined, high: T | undefined;
      while (source[i] === "_" || source[i] === "^") {
        const upper = source[i++] === "^";
        if (upper ? high : low) invalid();
        const script = read(depth + 1);
        if (upper) high = script;
        else low = script;
        space();
      }
      parts.push(!low && !high ? atom : layout.scripts(atom, low, high, sum));
    }
    return layout.row(parts);
  }
  function matrix(depth: number): T {
    const match = /^\{(matrix|bmatrix|pmatrix|vmatrix|Bmatrix)\}/.exec(source.slice(i));
    if (!match) invalid();
    i += match[0].length;
    const close = "\\end" + match[0];
    const rows: T[][] = [[]];
    for (;;) {
      const cell = row(depth + 1, true);
      if (!cell.width || rows.length > 12 || rows.at(-1)!.length >= 12) invalid();
      rows.at(-1)!.push(cell);
      if (source.startsWith(close, i)) {
        i += close.length;
        break;
      }
      if (source[i] === "&") i++;
      else if (source.startsWith("\\\\", i)) {
        rows.push([]);
        i += 2;
      } else invalid();
    }
    if (rows.some(r => r.length !== rows[0]!.length)) invalid();
    return layout.matrix(rows, match[1]!);
  }
  function read(depth: number): T {
    space();
    if (depth > 12 || --budget < 0 || i >= source.length) invalid();
    const c = source[i++]!;
    if (c === "{") {
      const result = row(depth + 1);
      if (!result.width || source[i++] !== "}") invalid();
      return result;
    }
    if (c !== "\\") {
      if (/[}^_$%&#~]/.test(c)) invalid();
      const cp = source.codePointAt(i - 1)!;
      if (cp > 0xffff) i++;
      return layout.atom(String.fromCodePoint(cp));
    }
    const cmd = /^(?:[a-zA-Z]+|.)/.exec(source.slice(i))?.[0];
    if (!cmd) invalid();
    i += cmd.length;
    if (cmd === "mathbb") {
      space();
      const match = /^\{([A-Z])\}/.exec(source.slice(i));
      if (!match) invalid();
      i += match[0].length;
      return layout.atom(blackboard(match[1]!),cmd);
    }
    if (cmd === "begin") return matrix(depth);
    if (cmd === "sqrt") {
      space();
      if (source[i] === "[") invalid();
      const root = read(depth + 1);
      return layout.root(root);
    }
    if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
      return layout.fraction(read(depth + 1), read(depth + 1));
    }
    if (!Object.hasOwn(symbols, cmd)) invalid();
    return layout.atom(symbols[cmd]!,cmd);
  }
  try {
    const result = row(0);
    return i === source.length && result.width ? result : undefined;
  } catch (error) {
    if (error instanceof RangeError) return;
    throw error;
  }
}

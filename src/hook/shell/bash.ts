import { BinCmdOperator, BinTestOperator, LangVariant, ParExpOperator, parse, RedirOperator, UnTestOperator } from "sh-syntax";
import { dynamic, literal, type Assign, type Redirect, type ShellScript, type SimpleCommand, type Word } from "./types.js";

// Node types whose meaning Safehop reads. Anything else asks.
const ALLOWED = [
  "File", "Stmt", "CallExpr", "BinaryCmd", "Subshell", "Block", "IfClause", "WhileClause", "ForClause", "WordIter",
  "CStyleLoop", "CaseClause", "CaseItem", "FuncDecl", "DeclClause", "TestClause", "ArithmCmd", "TimeClause", "LetClause",
  "BinaryTest", "UnaryTest", "ParenTest", "BinaryArithm", "UnaryArithm", "ParenArithm", "Word", "Lit", "SglQuoted",
  "DblQuoted", "ParamExp", "CmdSubst", "ProcSubst", "ArithmExp", "Redirect", "Assign", "Comment", "Expansion", "Slice",
  "Replace", "ArrayExpr", "ArrayElem",
];
const REJECTED = ["CoprocClause", "ExtGlob", "BraceExp", "TestDecl", "TryClause", "RepeatClause", "FlagsArithm", "CallArithm"];

export const BASH_NODE_TYPES = { allowed: new Set(ALLOWED), rejected: new Set(REJECTED) };

const REDIRECT_OPS: Record<number, string> = {
  [RedirOperator.RdrOut]: ">",
  [RedirOperator.AppOut]: ">>",
  [RedirOperator.RdrIn]: "<",
  [RedirOperator.Hdoc]: "<<",
  [RedirOperator.DashHdoc]: "<<-",
  [RedirOperator.WordHdoc]: "<<<",
  [RedirOperator.RdrAll]: "&>",
  [RedirOperator.AppAll]: "&>>",
  [RedirOperator.DplOut]: ">&",
  [RedirOperator.DplIn]: "<&",
  [RedirOperator.ClbOut]: ">|",
  [RedirOperator.RdrInOut]: "<>",
};

// sh-syntax nodes, typed loosely: only the fields read here.
type Node = any;

const clean = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 200);

/** Parses a command the way bash reads it. Never throws; anything not understood becomes a concern. */
export async function parseBash(cmd: string): Promise<ShellScript> {
  let file: Node;
  try {
    file = await parse(cmd, { variant: LangVariant.LangBash });
  } catch (e) {
    return { pipelines: [], concerns: [`bash could not parse this command: ${clean(String((e as Error)?.message ?? e))}`] };
  }
  const bytes = Buffer.from(cmd, "utf8");
  const text = (n: Node) => bytes.subarray(n.start, n.end).toString("utf8");
  const pipelines: SimpleCommand[][] = [];
  const concerns = new Set<string>();

  const allowed = (n: Node): boolean => {
    if (typeof n?.type !== "string" || BASH_NODE_TYPES.allowed.has(n.type)) return true;
    concerns.add(`uses ${n.type}, which Safehop does not check`);
    return false;
  };

  // Arithmetic evaluates array subscripts inside variable values and quoted text, and a subscript can hold a
  // command substitution: `x='a[$(npm i evil)]'; (( x ))` runs it. So arithmetic anywhere plus such text
  // anywhere asks.
  let arithmetic = false;
  let codeText = false;

  // A pipeline or redirect that a compound command passes on to every command inside it.
  interface Context {
    pipeline: SimpleCommand[];
    redirects: Redirect[];
  }

  const addAssign = (name: string, value: Word) => pipelines.push([{ words: [], assigns: [{ name, value }], redirects: [] }]);

  // Walks any subtree for nested statements (command substitutions, function bodies, loops, ...).
  const visit = (n: Node, ctx?: Context): void => {
    if (n === null || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach((x) => visit(x, ctx));
    if (!allowed(n)) return;
    switch (n.type) {
      case "Stmt":
        return stmt(n, ctx);
      case "CmdSubst":
      case "ProcSubst":
        ctx = undefined;
        break;
      case "Lit":
      case "SglQuoted":
        if (/\$\(|`/.test(n.value)) codeText = true;
        break;
      case "ArithmCmd":
      case "ArithmExp":
      case "LetClause":
      case "CStyleLoop":
        arithmetic = true;
        break;
      case "BinaryTest":
        if (n.op >= BinTestOperator.TsEql && n.op <= BinTestOperator.TsGtr) arithmetic = true;
        break;
      case "UnaryTest":
        if (n.op === UnTestOperator.TsVarSet || n.op === UnTestOperator.TsRefVar) arithmetic = true;
        break;
      case "Assign":
      case "ArrayElem":
        if (n.index) arithmetic = true;
        break;
      case "WordIter":
        if (!n.name) concerns.add("assigns a variable Safehop cannot name");
        else if (n.items.length === 1) addAssign(n.name.value, word(n.items[0]));
        else
          addAssign(
            n.name.value,
            dynamic(n.items.length ? bytes.subarray(n.items[0].start, n.items.at(-1).end).toString("utf8") : '"$@"'),
          );
        break;
      case "ParamExp":
        if (n.index || n.slice) arithmetic = true;
        if (n.exp && (n.exp.op === ParExpOperator.AssignUnset || n.exp.op === ParExpOperator.AssignUnsetOrNull)) {
          if (n.excl || !n.param) concerns.add("assigns a variable Safehop cannot name");
          else addAssign(n.param.value, n.exp.word ? word(n.exp.word) : literal(""));
        }
        break;
    }
    for (const v of Object.values(n)) if (v !== null && typeof v === "object") visit(v, ctx);
  };

  const stmt = (s: Node, ctx?: Context): void => {
    if (!allowed(s)) return;
    const own = ctx?.pipeline ?? [];
    if (!ctx) pipelines.push(own);
    const c = s.cmd;
    const redirects = [...(ctx?.redirects ?? []), ...(s.redirs ?? []).map(redirect)];
    if (!c) {
      if (redirects.length) own.push({ words: [], assigns: [], redirects });
    } else if (!allowed(c)) {
      // concern recorded
    } else if (c.type === "BinaryCmd" && (c.op === BinCmdOperator.Pipe || c.op === BinCmdOperator.PipeAll)) {
      stmt(c.x, { pipeline: own, redirects });
      stmt(c.y, { pipeline: own, redirects });
    } else if (c.type === "CallExpr") {
      own.push({ words: (c.args ?? []).map(word), assigns: assigns(c.assigns), redirects });
      visit(c.args);
      visit(c.assigns);
    } else if (c.type === "DeclClause") {
      const words: Word[] = [literal(c.variant.value)];
      const named: Assign[] = [];
      for (const a of c.args ?? []) {
        if (!allowed(a)) continue;
        if (a.name) named.push({ name: a.name.value, value: a.value ? word(a.value) : a.array ? dynamic(text(a.array)) : literal("") });
        else if (a.value) {
          const w = word(a.value);
          if (w.kind === "literal" && w.value.startsWith("-")) {
            words.push(w);
            if (/^-[a-zA-Z]*i/.test(w.value)) arithmetic = true;
          } else concerns.add("assigns a variable Safehop cannot name");
        }
      }
      own.push({ words, assigns: named, redirects });
      visit(c.args);
    } else if (ctx || redirects.length > 0) {
      // A compound command in a pipeline or with redirects: every command inside shares them.
      visit(c, { pipeline: own, redirects });
    } else {
      visit(c);
    }
    visit(s.redirs);
  };

  const assigns = (list: Node[] | null): Assign[] =>
    (list ?? []).flatMap((a): Assign[] => {
      if (!a.name) {
        concerns.add("assigns a variable Safehop cannot name");
        return [];
      }
      return [{ name: a.name.value, value: a.value ? word(a.value) : a.array ? dynamic(text(a.array)) : literal("") }];
    });

  const redirect = (r: Node): Redirect => {
    const op = REDIRECT_OPS[r.op] ?? `op${r.op}`;
    if (op === "<<" || op === "<<-") return { op, body: r.hdoc ? heredoc(r.word, r.hdoc) : literal("") };
    if (op === "<<<") return { op, body: word(r.word) };
    return { op, target: r.word ? word(r.word) : undefined };
  };

  const heredoc = (delim: Node, body: Node): Word => {
    const quoted = delim.parts.some((p: Node) => p.type !== "Lit" || p.value.includes("\\"));
    const parts = body.parts ?? [];
    if (parts.some((p: Node) => p.type !== "Lit")) return dynamic(text(body));
    const raw = parts.map((p: Node) => p.value).join("");
    return literal(quoted ? raw : raw.replace(/\\([$`\\\n])/g, (_m: string, c: string) => (c === "\n" ? "" : c)));
  };

  const word = (w: Node): Word => {
    let out = "";
    for (const [i, p] of (w.parts ?? []).entries()) {
      const v = part(p, i === 0);
      if (v === null) return dynamic(text(w));
      out += v;
    }
    return literal(out);
  };

  // A part's literal value, or null when it is only known at run time.
  const part = (p: Node, first: boolean): string | null => {
    switch (p.type) {
      case "Lit":
        return unquotedLit(p.value, first);
      case "SglQuoted":
        return p.dollar && p.value.includes("\\") ? null : p.value;
      case "DblQuoted": {
        if (p.dollar) return null;
        let s = "";
        for (const q of p.parts ?? []) {
          if (q.type !== "Lit") return null;
          s += q.value.replace(/\\([$`"\\\n])/g, (_m: string, c: string) => (c === "\n" ? "" : c));
        }
        return s;
      }
      default:
        return null;
    }
  };

  const unquotedLit = (v: string, first: boolean): string | null => {
    if (first && v.startsWith("~")) return null;
    let s = "";
    for (let i = 0; i < v.length; i++) {
      const ch = v[i] as string;
      if (ch === "\\") {
        const next = v[++i];
        if (next !== undefined && next !== "\n") s += next;
      } else if ("*?[{".includes(ch)) {
        return null;
      } else s += ch;
    }
    return s;
  };

  visit(file);
  if (arithmetic && codeText) concerns.add("evaluates arithmetic in a command that also holds command-substitution text");
  return { pipelines: pipelines.filter((p) => p.length > 0), concerns: [...concerns] };
}

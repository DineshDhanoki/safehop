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

  // Bash evaluates text as code in some places: arithmetic evaluates array subscripts inside variable values,
  // and so do variable-name arguments (`printf -v`, `read`, `unset`, `test -v`), indirection (`${!x}`) and
  // namerefs; `${x@P}` runs command substitutions in a value. A subscript can hold a command substitution:
  // `x='a[$(npm i evil)]'; (( x ))` runs it. So any such place, plus text anywhere that could decode to a
  // command substitution, asks.
  let evaluates = false;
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
      case "Word":
        scanText(n);
        break;
      case "ArithmCmd":
      case "ArithmExp":
      case "LetClause":
      case "CStyleLoop":
        evaluates = true;
        break;
      case "BinaryTest":
        if (n.op >= BinTestOperator.TsEql && n.op <= BinTestOperator.TsGtr) evaluates = true;
        break;
      case "UnaryTest":
        if (n.op === UnTestOperator.TsVarSet || n.op === UnTestOperator.TsRefVar) evaluates = true;
        break;
      case "Assign":
      case "ArrayElem":
        if (n.index) evaluates = true;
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
        if (n.index || n.slice || n.excl || n.exp?.op === ParExpOperator.OtherParamOps) evaluates = true;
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
      const words = (c.args ?? []).map(word);
      if (takesVariableName(words)) evaluates = true;
      own.push({ words, assigns: assigns(c.assigns), redirects });
      // Substitutions run in this command's shell, so they share its pipeline and inherited redirects.
      visit(c.args, ctx);
      visit(c.assigns, ctx);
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
            if (/^(declare|typeset|local|readonly)$/.test(c.variant.value) && /^-[a-zA-Z]*[in]/.test(w.value)) evaluates = true;
          } else concerns.add("assigns a variable Safehop cannot name");
        }
      }
      own.push({ words, assigns: named, redirects });
      visit(c.args, ctx);
    } else if (ctx || redirects.length > 0) {
      // A compound command in a pipeline or with redirects: every command inside shares them.
      visit(c, { pipeline: own, redirects });
    } else {
      visit(c);
    }
    visit(s.redirs, ctx);
  };

  // Builtins that take a variable name, which bash evaluates like a subscript. `builtin`/`command` are skipped.
  const takesVariableName = (words: Word[]): boolean => {
    const lit = words.map((w) => (w.kind === "literal" ? w.value : undefined));
    let i = 0;
    while (lit[i] === "builtin" || lit[i] === "command") {
      i++;
      while (lit[i]?.startsWith("-")) i++;
    }
    const prog = lit[i];
    const rest = lit.slice(i + 1);
    if (prog === undefined) return false;
    if (["read", "mapfile", "readarray", "unset", "wait", "let", "getopts"].includes(prog)) return true;
    if (prog === "printf") return rest.some((a) => a !== undefined && /^-[a-zA-Z]*v/.test(a));
    if (prog === "test" || prog === "[") return rest.some((a) => a === "-v" || a === "-R");
    return false;
  };

  // Marks text that could decode to a command substitution: `$(` or a backtick after quote removal, a `$` at
  // the end (the `(` can come from another value), a `$` next to an expansion, or `$'...'` with escapes.
  const scanText = (w: Node): void => {
    let s = "";
    let expansion = false;
    const lit = (v: string) => v.replace(/\\(\n|[\s\S])/g, (_m: string, c: string) => (c === "\n" ? "" : c));
    for (const p of w.parts ?? []) {
      if (p.type === "Lit") s += lit(p.value);
      else if (p.type === "SglQuoted") {
        if (p.dollar && p.value.includes("\\")) codeText = true;
        s += p.value;
      } else if (p.type === "DblQuoted") {
        for (const q of p.parts ?? []) {
          if (q.type === "Lit") s += lit(q.value);
          else expansion = true;
        }
      } else expansion = true;
    }
    if (/\$\(|`/.test(s) || s.endsWith("$") || (expansion && s.includes("$"))) codeText = true;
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
      } else if ("*?{".includes(ch) || (ch === "[" && v.includes("]", i + 1))) {
        return null;
      } else s += ch;
    }
    return s;
  };

  visit(file);
  if (evaluates && codeText) concerns.add("evaluates text as code (arithmetic, a variable name or indirection) in a command that also holds text that could be a command substitution");
  return { pipelines: pipelines.filter((p) => p.length > 0), concerns: [...concerns] };
}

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

// Variables whose value bash runs as code or uses to source a file: prompts (expanded with command substitution),
// startup files for child shells, exported functions and shell options (xtrace prints PS4).
const CODE_VARS = /^(PS[0-4]|BASH_ENV|ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|BASH_FUNC_[\s\S]*)$/;
// The same names attached to a short option (`printf -vPS4`, `read -aPS4`).
const CODE_VAR_OPTION = /^-[A-Za-z]*?(PS[0-4]|BASH_ENV|ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|BASH_FUNC_[\s\S]*)$/;
const DECLARATIONS = new Set(["declare", "typeset", "local", "readonly", "export"]);
const NAME_TAKERS = new Set(["read", "mapfile", "readarray", "unset", "wait", "getopts"]);
// GNU env long options (any unambiguous prefix works); unset, chdir and argv0 take a value.
const ENV_LONG = ["ignore-environment", "null", "unset", "chdir", "split-string", "block-signal", "default-signal", "ignore-signal", "list-signal-handling", "debug", "argv0", "help", "version"];
const ENV_LONG_VALUE = new Set(["unset", "chdir", "argv0"]);

/** Parses a command the way bash reads it. Never throws; anything not understood becomes a concern. */
export async function parseBash(cmd: string): Promise<ShellScript> {
  // Bash keeps a carriage return as an ordinary character; sh-syntax treats it as a blank. Parse with \x01 in
  // its place (a word character to sh-syntax), then put the carriage returns back.
  const src = cmd.replace(/\r/g, "\x01");
  const concerns = new Set<string>();
  if (cmd.includes("\x01")) concerns.add("contains a control character (\\x01) that Safehop cannot read safely");
  // Bash drops backslash-newline before it reads operators and expansions: `$\<newline>(` is `$(`,
  // `(\<newline>(` is `((`, `|\<newline>|` is `||`. sh-syntax splits the token there instead, heredoc bodies
  // included, so a continuation right after an operator or expansion character asks.
  if (/[$<>()&|;{}[\]]\\\n/.test(cmd)) concerns.add("joins shell operators or an expansion across a line continuation, which Safehop reads differently from bash");
  let file: Node;
  try {
    file = await parse(src, { variant: LangVariant.LangBash });
  } catch (e) {
    return { pipelines: [], concerns: [...concerns, `bash could not parse this command: ${clean(String((e as Error)?.message ?? e))}`] };
  }
  const bytes = Buffer.from(src, "utf8");
  const text = (n: Node) => bytes.subarray(n.start, n.end).toString("utf8");
  const pipelines: SimpleCommand[][] = [];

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

  const checkName = (name: string) => {
    if (CODE_VARS.test(name)) concerns.add(`sets ${clean(name)}, which can make bash run code from its value or a file`);
  };
  const addAssign = (name: string, value: Word) => {
    checkName(name);
    pipelines.push([{ words: [], assigns: [{ name, value }], redirects: [] }]);
  };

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
      case "CmdSubst":
      case "ProcSubst":
        // Its output is unknown text (`$(echo ... | base64 -d)`), which could decode to a command substitution.
        codeText = true;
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
      const args: Node[] = c.args ?? [];
      const words = args.map((a) => word(a));
      if (takesVariableName(words)) evaluates = true;
      const p = program(words);
      if (p?.prog && DECLARATIONS.has(p.prog)) concerns.add(`declares variables in a form Safehop does not read (${p.prog} run as a plain command)`);
      // `NAME=value` arguments (env, command export), named even when the value is dynamic (`"PS4=$x"`).
      for (const a of args) {
        const pre = literalPrefix(a);
        if (pre.indexOf("=") > 0) checkName(pre.slice(0, pre.indexOf("=")));
      }
      if (p?.prog && (NAME_TAKERS.has(p.prog) || p.prog === "printf")) {
        const { prog, rest } = p;
        for (const a of rest) if (a !== undefined) checkName(CODE_VAR_OPTION.exec(a)?.[1] ?? a);
        // Values read from input are unknown text, like a substitution's output.
        if (prog !== "printf" && prog !== "unset" && prog !== "wait") codeText = true;
        // A dynamic word could be the name (or, for printf, the -v flag itself).
        const unnamed = prog === "printf" ? printfOptions(rest).unknown : prog !== "unset" && prog !== "wait" && rest.some((a) => a === undefined);
        if (unnamed) concerns.add("assigns a variable Safehop cannot name");
        if ((prog === "mapfile" || prog === "readarray") && rest.some((a) => a !== undefined && /^-[A-Za-z0-9]*C/.test(a))) {
          concerns.add(`runs a ${prog} callback as code, which Safehop does not check`);
        }
      }
      // From every literal `env`, so wrappers in front (`sudo env`, `nohup env`) and nested envs are covered.
      words.forEach((w, i) => {
        if (w.kind === "literal" && /(^|[\\/])g?env(\.exe)?$/i.test(w.value)) envAssigns(args, words, i);
      });
      own.push({ words, assigns: assigns(c.assigns), redirects });
      // Substitutions run in this command's shell, so they share its pipeline and inherited redirects.
      visit(c.args, ctx);
      visit(c.assigns, ctx);
    } else if (c.type === "DeclClause") {
      const words: Word[] = [literal(c.variant.value)];
      const named: Assign[] = [];
      for (const a of c.args ?? []) {
        if (!allowed(a)) continue;
        if (a.name) checkName(a.name.value);
        if (a.name) named.push({ name: a.name.value, value: a.value ? word(a.value, true) : a.array ? dynamic(text(a.array)) : literal("") });
        else if (a.value) {
          const w = word(a.value);
          if (w.kind === "literal" && w.value.startsWith("-")) {
            words.push(w);
            if (/^(declare|typeset|local|readonly)$/.test(c.variant.value) && /^-[a-zA-Z]*[in]/.test(w.value)) evaluates = true;
            // A name reference makes every later `$name` stand for another variable, possibly `a[@]`.
            if (/^(declare|typeset|local)$/.test(c.variant.value) && /^-[a-zA-Z]*n/.test(w.value)) {
              concerns.add("declares a name reference, so Safehop cannot read what later expansions stand for");
            }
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

  // The program a command runs, after `builtin`/`command` and their flags: null when it is dynamic, undefined
  // when the command runs none. `rest` holds its arguments, undefined where dynamic.
  const program = (words: Word[]): { prog: string | null; rest: (string | undefined)[]; at: number } | undefined => {
    const lit = words.map((w) => (w.kind === "literal" ? w.value : undefined));
    let i = 0;
    while (lit[i] === "builtin" || lit[i] === "command") {
      i++;
      while (lit[i]?.startsWith("-")) i++;
    }
    if (i >= words.length) return undefined;
    return { prog: lit[i] ?? null, rest: lit.slice(i + 1), at: i };
  };

  // printf's options as bash reads them: `-v NAME` and `-vNAME`, until `--` or the first other word. A dynamic
  // word in that region could itself be `-vNAME`, so the names are unknown.
  const printfOptions = (rest: (string | undefined)[]): { names: string[]; unknown: boolean } => {
    const names: string[] = [];
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k];
      if (a === undefined) return { names, unknown: true };
      if (a === "--") break;
      if (a === "-v") {
        const n = rest[++k];
        if (n === undefined) return { names, unknown: true };
        names.push(n);
      } else if (/^-v./.test(a)) names.push(a.slice(2));
      else if (a.startsWith("-") && a !== "-") return { names, unknown: true };
      else break;
    }
    return { names, unknown: false };
  };

  // env's options and `NAME=value` operands, before the program it runs, read as getopt does. A dynamic
  // operand with no literal `NAME=`, or one bash could split into several words, could assign any name.
  const envAssigns = (args: Node[], words: Word[], at: number): void => {
    const cannot = () => concerns.add("assigns a variable Safehop cannot name");
    const optArg = (k: number): boolean => {
      const w = words[k];
      if (w === undefined) return false;
      if (w.kind === "dynamic" && !oneWord(args[k])) {
        cannot();
        return false;
      }
      return true;
    };
    let opts = true;
    for (let k = at + 1; k < words.length; k++) {
      const w = words[k] as Word;
      if (w.kind === "dynamic") {
        // A dynamic option (`"-S$x"`) could be any option, -S included.
        const pre = literalPrefix(args[k]);
        if (!(opts && pre.startsWith("-")) && pre.indexOf("=") > 0 && oneWord(args[k])) continue;
        return void cannot();
      }
      const a = w.value;
      if (opts && a === "--") {
        opts = false;
        continue;
      }
      if (opts && a.startsWith("--")) {
        const eq = a.indexOf("=");
        const name = a.slice(2, eq < 0 ? undefined : eq);
        const hits = ENV_LONG.filter((o) => o.startsWith(name));
        const opt = ENV_LONG.includes(name) ? name : hits.length === 1 ? hits[0] : undefined;
        if (opt === undefined) return void concerns.add(`runs env with an option Safehop does not know (${clean(a)})`);
        if (opt === "split-string") return void concerns.add("runs env -S, which splits a string into a command Safehop does not read");
        if (ENV_LONG_VALUE.has(opt) && eq < 0 && !optArg(++k)) return;
        continue;
      }
      if (opts && a.startsWith("-") && a !== "-") {
        for (let j = 1; j < a.length; j++) {
          const ch = a[j] as string;
          if ("0iv".includes(ch)) continue;
          if (ch === "S") return void concerns.add("runs env -S, which splits a string into a command Safehop does not read");
          if ("uCaP".includes(ch)) {
            if (j === a.length - 1 && !optArg(++k)) return;
            break;
          }
          return void concerns.add(`runs env with an option Safehop does not know (${clean(a)})`);
        }
        continue;
      }
      if (a !== "-" && !a.includes("=")) return;
    }
  };

  // True when bash keeps the word as one word: every expansion inside double quotes, none that yields
  // several words, and no unquoted glob or brace characters.
  const oneWord = (w: Node): boolean =>
    (w.parts ?? []).every(
      (p: Node) => p.type === "SglQuoted" || (p.type === "Lit" && !/[*?[{]/.test(p.value)) || (p.type === "DblQuoted" && !splits(p)),
    );
  // From the syntax tree, so line continuations cannot hide it: "$@", "${a[@]}" and any indirection "${!x}"
  // (which can name @), at any depth (`"${x:-"$@"}"`).
  const splits = (n: Node): boolean => {
    if (n === null || typeof n !== "object") return false;
    if (Array.isArray(n)) return n.some(splits);
    if (n.type === "ParamExp" && (n.excl || n.names || n.param?.value === "@" || (n.index && /@/.test(text(n.index))))) return true;
    return Object.values(n).some(splits);
  };

  // Builtins that take a variable name, which bash evaluates like a subscript. A dynamic word could be the
  // program or the flag that makes an argument a name, so it counts. A literal plain name (`read -r line`)
  // evaluates nothing.
  const takesVariableName = (words: Word[]): boolean => {
    const p = program(words);
    if (p === undefined) return false;
    const { prog, rest } = p;
    if (prog === null) return true;
    const risky = rest.some((a) => a === undefined || a.includes("["));
    if (prog === "let") return true;
    if (NAME_TAKERS.has(prog)) return risky;
    if (prog === "printf") {
      const o = printfOptions(rest);
      return o.unknown || o.names.some((n) => n.includes("["));
    }
    if (prog === "test" || prog === "[") return rest.some((a) => a === undefined || a === "-v" || a === "-R");
    return false;
  };

  // Marks text that could become a command substitution once evaluated: any `$`, backtick or backslash after
  // quote removal (the `(` can come from another value or a transforming expansion; printf decodes escapes),
  // or `$'...'` with escapes.
  const scanText = (w: Node): void => {
    let s = "";
    const lit = (v: string) => v.replace(/\\(\n|[\s\S])/g, (_m: string, c: string) => (c === "\n" ? "" : c));
    for (const p of w.parts ?? []) {
      if (p.type === "Lit") s += lit(p.value);
      else if (p.type === "SglQuoted") {
        if (p.dollar && p.value.includes("\\")) codeText = true;
        s += p.value;
      } else if (p.type === "DblQuoted") {
        for (const q of p.parts ?? []) if (q.type === "Lit") s += lit(q.value);
      }
    }
    if (/[$`\\]/.test(s)) codeText = true;
  };

  const assigns = (list: Node[] | null): Assign[] =>
    (list ?? []).flatMap((a): Assign[] => {
      if (!a.name) {
        concerns.add("assigns a variable Safehop cannot name");
        return [];
      }
      checkName(a.name.value);
      return [{ name: a.name.value, value: a.value ? word(a.value, true) : a.array ? dynamic(text(a.array)) : literal("") }];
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

  // The literal text a word starts with, up to its first dynamic part or glob character.
  const literalPrefix = (w: Node): string => {
    let out = "";
    for (const [i, p] of (w.parts ?? []).entries()) {
      if (p.type === "DblQuoted" && !p.dollar) {
        for (const q of p.parts ?? []) {
          if (q.type !== "Lit") return out;
          out += q.value.replace(/\\([$`"\\\n])/g, (_m: string, c: string) => (c === "\n" ? "" : c));
        }
      } else if (p.type === "Lit") {
        for (let k = 0; k < p.value.length; k++) {
          const ch = p.value[k] as string;
          if (ch === "\\") {
            const n = p.value[++k];
            if (n !== undefined && n !== "\n") out += n;
          } else if ("*?[{".includes(ch) || (i === 0 && k === 0 && ch === "~")) return out;
          else out += ch;
        }
      } else {
        const v = part(p, i === 0, false);
        if (v === null) return out;
        out += v;
      }
    }
    return out;
  };

  const word = (w: Node, assigned = false): Word => {
    const parts = w.parts ?? [];
    if (parts.length === 1 && parts[0].type === "Lit" && parts[0].value === "[") return literal("[");
    let out = "";
    for (const [i, p] of parts.entries()) {
      const v = part(p, i === 0, assigned);
      if (v === null) return dynamic(text(w));
      out += v;
    }
    return literal(out);
  };

  // A part's literal value, or null when it is only known at run time.
  const part = (p: Node, first: boolean, assigned: boolean): string | null => {
    switch (p.type) {
      case "Lit":
        return unquotedLit(p.value, first, assigned);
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

  // Any unescaped `[` can open a bracket glob whose `]` sits in a later, quoted part (`np[m""]`), so it is
  // dynamic, except in an assignment value, which bash never globs.
  const unquotedLit = (v: string, first: boolean, assigned: boolean): string | null => {
    if (first && v.startsWith("~")) return null;
    let s = "";
    for (let i = 0; i < v.length; i++) {
      const ch = v[i] as string;
      if (ch === "\\") {
        const next = v[++i];
        if (next !== undefined && next !== "\n") s += next;
      } else if ("*?{".includes(ch) || (ch === "[" && !assigned)) {
        return null;
      } else s += ch;
    }
    return s;
  };

  visit(file);
  if (evaluates && codeText) concerns.add("evaluates text as code (arithmetic, a variable name or indirection) in a command that also holds text that could be a command substitution");
  const back = (w: Word): Word => (w.kind === "literal" ? literal(w.value.replace(/\x01/g, "\r")) : dynamic(w.text.replace(/\x01/g, "\r")));
  const restored = pipelines
    .filter((p) => p.length > 0)
    .map((p) =>
      p.map((c) => ({
        ...c,
        words: c.words.map(back),
        assigns: c.assigns.map((a) => ({ name: a.name.replace(/\x01/g, "\r"), value: back(a.value) })),
        redirects: c.redirects.map((r) => ({ ...r, ...(r.target ? { target: back(r.target) } : {}), ...(r.body ? { body: back(r.body) } : {}) })),
      })),
    );
  return { pipelines: restored, concerns: [...concerns] };
}

# Safehop: real shell parsers for the install hook

Status: approved by the user, 2026-12-29.

## Why

The Claude Code hook (`safehop hook claude`) has to find every package that an agent's shell command would install. Today `src/hook/parse.ts` guesses where words and commands begin and end with regexes. Eight rounds of automated security review each found new commands where bash or PowerShell reads the text differently from Safehop: line continuations, comments, quoting, control characters, variables. Each fix exposed the next gap. The user chose to end the cycle by having the shells' own grammars do the reading.

**Goal:** Safehop works from the same commands and words the shell would see. Wherever it can't be sure, it asks the human.

## Goals

- Bash tool commands are parsed with **sh-syntax** (mvdan/sh, the parser behind `shfmt`, compiled to WebAssembly).
- PowerShell tool commands are parsed by **PowerShell's own parser** (`System.Management.Automation.Language.Parser.ParseInput`) in a child process. Decided by the user 2026-12-29: exactness over speed.
- The hook picks the parser from `tool_name` (`Bash` or `PowerShell`), so no command is ever read with the rules of both shells.
- The current package-manager logic (subcommands, flags, `npx`/`dlx`/`create`, wrappers, registry config, `npm pkg set`) is kept. It now gets exact word lists instead of regex-split text.
- Every bypass from review rounds 1–8 (and the examples in the round 7 and round 8 follow-up findings) is a regression test that passes.

## Non-goals

- Working out what a variable holds. Any variable or substitution where a program name or package-manager argument goes asks.
- Parsing `cmd.exe` syntax. `cmd /c ...` that mentions a package manager asks.
- Following scripts on disk (`./install.sh`). This stays a documented limit.
- Changes to the MCP tools or the `check` CLI.

## Anti-goals (failure even if it "works")

- Running any part of the command. PowerShell's `ParseInput` only parses. The command reaches the child process on **stdin**, never inside the `-Command` script or on argv.
- A hook that goes quiet on failure. A parser error, timeout, crash, missing PowerShell, or an AST node type Safehop doesn't recognize all ask.
- Install scripts or native builds in Safehop's dependency tree.

## Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| Keep patching the regex scanner | No end point; each fix exposes the next gap | Rejected by the user |
| sh-syntax (bash) + official PowerShell parser | Exact for both shells; about 0.5 s per PowerShell command; one new dependency | **Chosen** |
| sh-syntax + tree-sitter-powershell (WASM) | Under 1 ms, but a third-party grammar that can differ from PowerShell | Rejected by the user (exactness first) |
| tree-sitter for both shells | One runtime, but tree-sitter-bash tolerates errors and is less faithful than mvdan/sh | Rejected: fidelity is the point |

Spike results (scratchpad, 2026-12-29):
- sh-syntax parsed every review-round example correctly in about 1 ms each, and a 90k-character command in 182 ms.
- The PowerShell parser took 0.4–0.75 s per call and handled backtick continuations and `& $env:PM` exactly.

## Design

### Pipeline

```
hook stdin -> tool_name + command
  -> parseShell(command, shell)        src/hook/shell/{bash,powershell}.ts   (shell-specific)
       -> ShellScript { commands: SimpleCommand[], pipelines, concerns }
  -> analyzeScript(script)             src/hook/analyze.ts                   (shell-neutral; today's pm logic)
       -> ParsedCommand { specs, concerns }   (unchanged shape)
  -> existing checkSpec / decision in src/hook/claude.ts
```

### Shared form (`src/hook/shell/types.ts`)

- `Word`: `{ kind: "literal"; value: string }` (quotes and escapes resolved exactly as the shell would) or `{ kind: "dynamic"; text: string }` (contains any expansion, substitution, glob, brace expansion, or ANSI-C escape Safehop doesn't decode; `text` is the source, for messages).
- `SimpleCommand`: `{ words: Word[]; assigns: { name: string; value: Word }[]; invocation?: "&" | "." ; redirects: { op: string; target?: Word; body?: string }[] }`.
- `ShellScript`: `{ pipelines: SimpleCommand[][]; concerns: string[] }`. Every simple command anywhere in the AST appears in it: inside `$(...)`, backticks, `<(...)`, subshells, `{ }`, `if`/`while`/`for`/`case` bodies, function bodies (treated as run), `&&`/`||`/`;`/`&` lists, and PowerShell script blocks. A pipeline is the list of commands joined by `|`.

### Bash adapter (`src/hook/shell/bash.ts`)

- `parseBash(cmd: string): Promise<ShellScript>` calls `sh-syntax`'s `parse` with the bash variant.
- A parse error gives a concern ("bash could not parse this command: ...") and no commands.
- An **allowlist** of node types:
  - File, Stmt, CallExpr, BinaryCmd, Subshell, Block, IfClause, WhileClause, ForClause (with WordIter and CStyleLoop), CaseClause (with CaseItem), FuncDecl
  - DeclClause (`export`/`declare`/`local`/`readonly`: its assignments are checked like `A=1 cmd`, and a dynamic name asks)
  - TestClause, ArithmCmd, TimeClause, LetClause, and their expression nodes (BinaryTest, UnaryTest, ParenTest, BinaryArithm, UnaryArithm, ParenArithm)
  - Word, Lit, SglQuoted, DblQuoted, ParamExp, CmdSubst, ProcSubst, ArithmExp, Redirect, Assign, Comment

  Any other node type (e.g. CoprocClause, ExtGlob, BraceExp) adds the concern "uses <type>, which Safehop does not check". Each later addition to the list is a reviewed change with a test.
- The plan's first step lists every node type sh-syntax 0.8.7 can emit, from its `ast-types.d.ts`, and checks the allowlist against it.
- Word resolution: unquoted `Lit` drops each backslash and keeps the next character; `SglQuoted` is literal; `DblQuoted` with only `Lit` parts unescapes `\$ \` \" \\ \newline`; `$'...'` without backslashes is literal, otherwise dynamic. Any `ParamExp`, `CmdSubst`, `ArithmExp`, `ProcSubst`, or an unquoted glob or brace character (`* ? [ {`) makes the word dynamic. Substitutions are still walked for their own commands.
- Heredocs and here-strings become `redirects[].body`.

### PowerShell adapter (`src/hook/shell/powershell.ts`)

- `parsePowerShell(cmd: string, opts?: { exe?: string; timeoutMs?: number }): Promise<ShellScript>`.
- Spawns `pwsh` if found on PATH, else `powershell.exe`. Arguments: `-NoProfile -NonInteractive -NoLogo -Command <fixed script>`. The fixed script is a constant in the source and reads the command with `[Console]::In.ReadToEnd()`. stdin and stdout are UTF-8. Timeout 10 s.
- The script walks the AST and prints JSON in the shared form:
  - every `CommandAst` (anywhere, script blocks included), with each element as literal (`StringConstantExpressionAst`, `ExpandableStringExpressionAst` with no nested expressions) or dynamic (everything else)
  - the invocation operator
  - redirections
  - `$env:X = value` assignments
  - pipelines
  - parse errors
- Spawn failure, non-zero exit, timeout, or unparseable output gives the concern "could not run PowerShell's parser ...".
- Open point for the plan: confirm which executable Claude Code's PowerShell tool runs, and prefer that one.

### Analysis (`src/hook/analyze.ts`)

- `analyzeScript(script: ShellScript, reparse: (code: string, shell: Shell) => Promise<ShellScript>, depth = 0): Promise<ParsedCommand>`.
- Moves today's `parseSegment`, `parsePm`, `flagStep`, `positionals`, `runner`, `createPackage` and `envConcern` here, fed with `words` where every word is literal.
- New rules on the shared form:
  - A dynamic word in program position (or right after a wrapper or `&`) asks: "runs a command named by a variable".
  - A dynamic word anywhere in a package-manager command's arguments asks: "uses shell expansion".
  - An assignment whose value mentions a package manager asks. So does a non-literal assignment to a registry config variable.
  - A pipeline that feeds an interpreter (`sh`, `bash`, `node`, `iex`, ...) asks if an earlier stage mentions a package manager. So does a heredoc or here-string whose body does.
  - `bash -c`/`sh -c`/`eval` and `iex`/`Invoke-Expression`/`powershell -Command`/`pwsh -c` with a literal string re-parse it with the matching shell, up to depth 3, then ask. A dynamic string asks.
  - `cmd /c` mentioning a package manager asks.
  - A literal word mentioning `.npmrc`/`.yarnrc`/`bunfig.toml`, and the git rules, carry over from today.
- `src/hook/parse.ts` is deleted, along with its text splitting, comment stripping, multiple readings and odd-whitespace heuristics. The shell grammars make them unnecessary.

### Hook changes (`src/hook/claude.ts`)

- `decide()` maps `tool_name` to a shell and awaits `parseCommand(command, shell)`. The 100k-character cap stays (ask). Parsing counts against the existing 25 s deadline.
- `parseInstallCommand` stops being exported. Tests use `parseCommand(cmd, shell)`.

## Testing

- `test/hook.test.ts` moves to `parseCommand(cmd, "bash" | "powershell")`. Every test asserting an install is caught ("specs include evil, or a concern") must still pass. Tests asserting exact heuristic concern text may change wording. Tests asserting everyday commands stay quiet must stay quiet.
- PowerShell-specific cases (`$env:`, backticks, `&`, `Set-Variable`, `iex`) run against real PowerShell. On a machine with neither `pwsh` nor `powershell.exe` they are skipped with a visible reason. GitHub's ubuntu runners include `pwsh`.
- New tests:
  - Each allowlist rejection.
  - Missing PowerShell, via a bogus `exe`, asks.
  - The PowerShell timeout asks.
  - The command text never reaches argv: a test sends `'; exit 0; '` style text and checks it was parsed, not run.
- The bin test (`test/bin.test.ts`) still covers the whole path from stdin to the decision.

## Constraints

- sh-syntax is pinned to an exact version (`0.8.7`, MIT, no dependencies, SLSA provenance, single maintainer). The lockfile integrity hash pins its contents. The CI dogfood step checks it with Safehop itself.
- No new dependency has install scripts. CI keeps `npm ci --ignore-scripts`.
- Node >= 22, ESM, strict TypeScript, as today.

## Left to the builder

- Exact concern wording.
- How the PowerShell JSON script is laid out.
- Whether `ShellScript.pipelines` also keeps `&&`/`||` grouping. Not needed by any rule above.

## Decided rules (proposed by Claude, confirmed by the user 2026-12-29)

- Function bodies count as run, so a defined-but-uncalled function still gets checked.
- `$'...'` containing escapes counts as dynamic rather than being decoded.
- When the PowerShell tool runs on a machine without PowerShell, the hook asks; it does not fall back to the old scanner.
- A depth limit of 3 for nested `bash -c` / `iex`.

# Safehop shell parsers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the regex command scanner (`src/hook/parse.ts`) with the bash grammar (sh-syntax) and PowerShell's own parser, so the hook sees exactly the commands and words the shell would run.

**Architecture:**
- Two shell adapters turn a command into one shared form, `ShellScript`: commands made of literal or dynamic words. A shell-neutral analyzer runs today's package-manager logic on that form and returns the unchanged `ParsedCommand { specs, concerns }`.
- The hook picks the adapter from `tool_name`.
- Anything the adapters cannot resolve exactly becomes a concern, so the hook asks.

**Tech Stack:**
- TypeScript (strict, ESM, NodeNext), Node >= 22.
- `sh-syntax` 0.8.7 (mvdan/sh in WASM).
- Windows PowerShell / pwsh `System.Management.Automation.Language.Parser`.
- `zod` (already a dependency) to validate the PowerShell output; vitest.

**Spec:** `docs/superpowers/specs/2026-12-29-safehop-shell-parser-design.md`

## Global Constraints

- `sh-syntax` pinned exactly at `0.8.7` in `dependencies`. No other new runtime dependency.
- No dependency with install scripts; CI keeps `npm ci --ignore-scripts`.
- Never run any part of the command being checked. The command reaches PowerShell only on **stdin**; the `-Command` script is a source constant.
- Fail closed: parse error, unknown node type, timeout, crash, missing PowerShell, or unparseable output all add a concern. The hook never goes quiet because of an error.
- Commands over 100 000 characters are not parsed: concern "the command is too long to check (N characters)".
- Nested re-parsing (`bash -c`, `sh -c`, `eval`, `iex`, `Invoke-Expression`, heredoc into `bash`/`sh`) goes at most **3** levels deep, then adds a concern.
- Function bodies are treated as run. `$'...'` containing a backslash is dynamic.
- The PowerShell parse has a 10 s timeout and the child process is killed on timeout. The hook's 25 s deadline covers parsing too.
- Branch `feat/shell-parser` from `main`. Conventional commits, each ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Non-ASCII text through PowerShell.** Windows PowerShell 5.1 does not use UTF-8 on stdin/stdout by default. A command with `npm i 日本語` must come back with the same literal, never mojibake that changes a name. Test in Task 2.
2. **An orphaned PowerShell process on timeout.** It must be killed, and the result must be a concern. Test in Task 2, with a 1 ms timeout.
3. **CRLF text sent to the Bash tool.** Bash keeps `\r` as part of a word, so `npm i left-pad\r\n` yields a spec `left-pad\r`. It must never allow a *different* package. It must also never crash. Test in Task 3: the spec is passed through unchanged, so the registry check rejects it.
4. **Node types missing from the allowlist.** Every interface in sh-syntax's `ast-types.d.ts` must be either allowlisted or rejected on purpose. Test in Task 1, which reads the `.d.ts` file.
5. **Process substitution and command substitution in redirect targets.** For example `npm i x > >(npm i evil)` and `cat < <(npm i evil)`. Their commands must be found. Test in Task 1.

---

### Task 1: Shared form and bash adapter

**Files:**
- Modify: `package.json` (add `"sh-syntax": "0.8.7"`), `package-lock.json` via `npm install --ignore-scripts --save-exact sh-syntax@0.8.7`
- Create: `src/hook/shell/types.ts`, `src/hook/shell/bash.ts`
- Test: `test/shell-bash.test.ts`

**Interfaces:**
- Produces (`src/hook/shell/types.ts`):
  ```ts
  export type Shell = "bash" | "powershell";
  export type Word = { kind: "literal"; value: string } | { kind: "dynamic"; text: string };
  export interface Assign { name: string; value: Word }
  export interface Redirect { op: string; target?: Word; body?: Word }   // op: ">", ">>", "<", "<<", "<<-", "<<<", "&>", ">&", ...
  export interface SimpleCommand {
    words: Word[];
    assigns: Assign[];
    redirects: Redirect[];
    invocation?: "&" | ".";        // PowerShell only
    expression?: boolean;          // PowerShell pipeline stage that is an expression, not a command
  }
  export interface ShellScript { pipelines: SimpleCommand[][]; concerns: string[] }
  ```
- Produces (`src/hook/shell/bash.ts`): `export async function parseBash(cmd: string): Promise<ShellScript>`, plus `export const BASH_NODE_TYPES: { allowed: ReadonlySet<string>; rejected: ReadonlySet<string> }`.

- [ ] **Step 1: Install the dependency**

Run: `npm install --ignore-scripts --save-exact sh-syntax@0.8.7`
Expected: `package.json` gets `"sh-syntax": "0.8.7"`; `npm ls sh-syntax` shows `sh-syntax@0.8.7` with no children.

- [ ] **Step 2: Write the failing tests** in `test/shell-bash.test.ts`. Helper: `const cmds = async (c: string) => (await parseBash(c)).pipelines.flat().map((s) => s.words.map((w) => (w.kind === "literal" ? w.value : `<${w.text}>`)).join(" "))`.

```ts
it.each([
  ["echo foo\\\\\nnpm \\\ni evil", ["echo foo\\", "npm i evil"]],
  ["echo hi # \\\nnpm i \\\nevil", ["echo hi", "npm i evil"]],
  ["npm i left-pad;#\\\nnpm i \\\nevil", ["npm i left-pad", "npm i evil"]],
  ["n\\pm i evil", ["npm i evil"]],
  ["n'p'm i \"evil\"", ["npm i evil"]],
  ["x=$(npm i evil) true", ["true", "npm i evil"]],
  ["f() { npm i evil; }", ["npm i evil"]],
  ["npm i x > >(npm i evil)", ["npm i x", "npm i evil"]],
  ["cat < <(npm i evil)", ["cat", "npm i evil"]],
  ["[[ -f x ]] && npm i y", ["npm i y"]],
  ["npm i left-pad &>log evil; echo \"hi\"", ["npm i left-pad evil", "echo hi"]],
])("reads %j as bash does", async (c, expected) => expect(await cmds(c)).toEqual(expected));

it("marks expansions dynamic", async () => {
  expect(await cmds("$PM i evil")).toEqual(["<$PM> i evil"]);
  expect(await cmds("echo $'a\\x41'")).toEqual(["echo <$'a\\x41'>"]);
  expect(await cmds("npm i {a,b}")).toEqual(["npm i <{a,b}>"]);
});
it("groups pipelines", async () => expect((await parseBash("echo npm i x | sh")).pipelines.map((p) => p.length)).toEqual([2]));
it("keeps assignments and heredoc bodies", async () => {
  const [d] = (await parseBash("export CI=true && npm test")).pipelines;
  expect(d?.[0]?.assigns).toEqual([{ name: "CI", value: { kind: "literal", value: "true" } }]);
  const [h] = (await parseBash("bash <<'EOF'\nnpm i evil\nEOF")).pipelines;
  expect(h?.[0]?.redirects[0]).toMatchObject({ op: "<<", body: { kind: "literal", value: "npm i evil\n" } });
});
it("asks on parse errors and rejected node types", async () => {
  expect((await parseBash("npm i 'x")).concerns.join()).toMatch(/could not parse/);
  expect((await parseBash("coproc npm i evil")).concerns.join()).toMatch(/does not check/);
});
it("classifies every sh-syntax node type", () => {
  const dts = readFileSync(require.resolve("sh-syntax/lib/ast-types.d.ts"), "utf8");   // resolve via createRequire
  const all = [...dts.matchAll(/type: '([A-Za-z]+)'/g)].map((m) => m[1]);
  for (const t of all) expect(BASH_NODE_TYPES.allowed.has(t) || BASH_NODE_TYPES.rejected.has(t)).toBe(true);
});
it("parses 90k characters in under 2 s", async () => { /* "npm i a; ".repeat(10_000) */ });
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run test/shell-bash.test.ts`
Expected: FAIL, "Cannot find module '../src/hook/shell/bash.js'".

- [ ] **Step 4: Implement `types.ts` and `parseBash`**

Approach:
- Call `parse(cmd, { variant: LangVariant.LangBash })`. A thrown `ParseError` → `{ pipelines: [], concerns: ["bash could not parse this command: <clean(message)>"] }`.
- Walk the tree. Every node's `type` must be in `allowed`; otherwise push `"uses <type>, which Safehop does not check"` and do not walk into it.
- Allowed: File Stmt CallExpr BinaryCmd Subshell Block IfClause WhileClause ForClause WordIter CStyleLoop CaseClause CaseItem FuncDecl DeclClause TestClause ArithmCmd TimeClause LetClause BinaryTest UnaryTest ParenTest BinaryArithm UnaryArithm ParenArithm Word Lit SglQuoted DblQuoted ParamExp CmdSubst ProcSubst ArithmExp Redirect Assign Comment Expansion Slice Replace ArrayExpr ArrayElem.
- Rejected: every other type in `ast-types.d.ts`, including CoprocClause ExtGlob BraceExp TestDecl TryClause RepeatClause FlagsArithm CallArithm.
- A `BinaryCmd` with `op === BinCmdOperator.Pipe` or `PipeAll` joins x and y into one pipeline. Every other statement starts its own pipeline.
- `CallExpr` → `SimpleCommand { words, assigns, redirects }` from its own `args`/`assigns` plus the `Stmt.redirs`. `DeclClause` → `SimpleCommand { words: [literal variant.value], assigns: args }`. An `Assign` with no `name` (a dynamic name) → concern "assigns a variable Safehop cannot name".
- Word resolution (spec, "Bash adapter"):
  - Unquoted `Lit`: drop each backslash and keep the next character; any unescaped `* ? [` makes the word dynamic.
  - `SglQuoted` with `dollar: false`: the value as is. With `dollar: true` and no `\`: the value as is; otherwise dynamic.
  - `DblQuoted` with only `Lit` parts: unescape `\$ \` \" \\`, and remove `\<newline>`.
  - Any `ParamExp`, `CmdSubst`, `ArithmExp` or `ProcSubst` part makes the word dynamic. `text` is `cmd.slice(word.start, word.end)` (positions are offsets into `cmd`).
  - Still walk into `CmdSubst.stmts` and `ProcSubst.stmts` for their commands.
- Redirect op from `RedirOperator`: RdrOut `>`, AppOut `>>`, RdrIn `<`, Hdoc `<<`, DashHdoc `<<-`, WordHdoc `<<<`, RdrAll `&>`, AppAll `&>>`, DplOut `>&`, DplIn `<&`, ClbOut `>|`, RdrInOut `<>`. `body` is `hdoc` for heredocs and `word` for `<<<`.

- [ ] **Step 5: Run to verify pass**

Run: `npx vitest run test/shell-bash.test.ts && npx tsc --noEmit`
Expected: PASS, no type errors.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json src/hook/shell test/shell-bash.test.ts
git commit -m "feat(hook): bash adapter on sh-syntax with a node-type allowlist"
```

---

### Task 2: PowerShell adapter

**Files:**
- Create: `src/hook/shell/powershell.ts`
- Test: `test/shell-powershell.test.ts`

**Interfaces:**
- Consumes: `ShellScript`, `SimpleCommand`, `Word` from Task 1.
- Produces:
  - `export function findPowerShell(env?: NodeJS.ProcessEnv): string | undefined`: searches `PATH` (with `PATHEXT` on Windows) for `pwsh`, then `powershell`. It never spawns a shell to search.
  - `export async function parsePowerShell(cmd: string, opts?: { exe?: string; timeoutMs?: number }): Promise<ShellScript>`: default exe `findPowerShell()`, default timeout `10_000`.

- [ ] **Step 1: Confirm the executable.** Check the Claude Code docs for which program the PowerShell tool runs (pwsh vs Windows PowerShell). If the docs name one, put it first in `findPowerShell`, and ledger a `Ruling:` if that differs from "pwsh, then powershell".

- [ ] **Step 2: Write the failing tests.** Use `describe.skipIf(!findPowerShell())("with PowerShell", ...)` and `describe.concurrent`. The helper `cmds` is the same as in Task 1.

```ts
it.each([
  ["npm i left-pad; & $env:PM i evil", ["npm i left-pad", "& <$env:PM> i evil"]],   // render invocation as a leading "&"
  ["Write-Output foo``\nnpm `\ni evil", ["Write-Output foo`", "npm i evil"]],
  ["npm i left-pad # x `\nnpm i evil", ["npm i left-pad", "npm i evil"]],
  ["$a = 'np'+'m'; & $a i evil", ["& <$a> i evil"]],
  ["Start-Process npm -ArgumentList 'i evil'", ["Start-Process npm -ArgumentList i evil"]],
])("reads %j as PowerShell does", ...);
it("keeps $env: assignments", async () =>
  expect((await parsePowerShell("$env:PM = 'pnpm'")).pipelines.flat()[0]?.assigns).toEqual([{ name: "env:PM", value: { kind: "literal", value: "pnpm" } }]));
it("never runs the command", async () => {
  const marker = join(tmpdir(), `safehop-${process.pid}-ran`);
  await parsePowerShell(`New-Item -ItemType File '${marker}'; exit 3`);
  expect(existsSync(marker)).toBe(false);
});
it("round-trips non-ASCII text", async () => expect(await cmds("npm i 日本語")).toEqual(["npm i 日本語"]));
it("asks on parse errors", async () => expect((await parsePowerShell("npm i 'x")).concerns.join()).toMatch(/could not parse/));
// outside skipIf:
it("asks when PowerShell is missing", async () =>
  expect((await parsePowerShell("npm i x", { exe: "C:/nope/pwsh.exe" })).concerns.join()).toMatch(/could not run PowerShell/));
it("asks and kills the process on timeout", async () => { /* timeoutMs: 1 → concern /timed out/ */ });
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run test/shell-powershell.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 4: Implement `parsePowerShell`.**

Spawn and protocol:
- Spawn with `execFile`-style args (no shell): `[exe, "-NoProfile", "-NonInteractive", "-NoLogo", "-Command", PS_SCRIPT]`.
- Write `cmd` to stdin as UTF-8 and close it. Collect stdout as UTF-8. Kill on timeout.
- `PS_SCRIPT` is a constant. It first sets `[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)` (Review Focus 1). Then it reads `[Console]::In.ReadToEnd()` and calls `[System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)`.
- It prints one compressed JSON object, `ConvertTo-Json -Depth 8 -Compress`: `{ errors: string[], pipelines: SimpleCommand[][] }`.

Shape the script must produce:
- Every `PipelineAst` from `FindAll(..., $true)` is one pipeline. Each `CommandAst` element becomes `{ words, assigns: [], redirects, invocation }`:
  - `StringConstantExpressionAst` → literal `.Value`
  - `ExpandableStringExpressionAst` with `NestedExpressions.Count -eq 0` → literal `.Value`
  - `CommandParameterAst` with no `Argument` → literal `.Extent.Text`
  - anything else → dynamic `.Extent.Text`
  - `InvocationOperator` `Ampersand` → `"&"`, `Dot` → `"."`
  - `FileRedirectionAst` → `{ op: ">"|">>", target }`; `MergingRedirectionAst` → `{ op: "2>&1" }`
- A `CommandExpressionAst` element becomes `{ words: [literal-or-dynamic of its expression], expression: true, ... }`.
- Every `AssignmentStatementAst` whose `Left` is a `VariableExpressionAst` adds a one-command pipeline `{ words: [], assigns: [{ name: <VariablePath.UserPath>, value }] }`. The value is literal when `Right` is a `CommandExpressionAst` wrapping a `StringConstantExpressionAst`; otherwise it is dynamic.

On the TypeScript side:
- Validate stdout with a zod schema mirroring `ShellScript`.
- Errors become concerns: `"PowerShell could not parse this command: <clean(msg)>"`.
- Spawn error, non-zero exit, invalid JSON or schema failure → concern `"could not run PowerShell's parser (<reason>)"`.
- Timeout → `"PowerShell's parser timed out after Ns"`.

- [ ] **Step 5: Run to verify pass**

Run: `npx vitest run test/shell-powershell.test.ts && npx tsc --noEmit`
Expected: PASS (PowerShell cases run on this Windows machine, not skipped).

- [ ] **Step 6: Commit**

```bash
git add src/hook/shell/powershell.ts test/shell-powershell.test.ts
git commit -m "feat(hook): PowerShell adapter on the official parser, command passed on stdin only"
```

---

### Task 3: Shell-neutral analyzer and `parseCommand`

**Files:**
- Create: `src/hook/analyze.ts`, `src/hook/command.ts`
- Modify: `test/hook.test.ts` (migrate every parser test)
- Delete later (Task 4): `src/hook/parse.ts`. Copy its package-manager tables and functions into `analyze.ts` now.

**Interfaces:**
- Consumes: `parseBash` (Task 1), `parsePowerShell` (Task 2), types (Task 1).
- Produces:
  - `src/hook/analyze.ts`: `export async function analyzeScript(script: ShellScript, shell: Shell, reparse: (code: string, shell: Shell) => Promise<ShellScript>, depth?: number): Promise<ParsedCommand>`
  - `src/hook/command.ts`: `export interface ParsedCommand { specs: string[]; concerns: string[] }` (moved from parse.ts), `export const MAX_COMMAND_CHARS = 100_000`, `export async function parseCommand(cmd: string, shell: Shell, opts?: { powershellExe?: string }): Promise<ParsedCommand>`

- [ ] **Step 1: Migrate `test/hook.test.ts` to `parseCommand`.**

Change the imports, then:
- Every parser `describe` gets these async helpers: `specs(cmd, shell = "bash")`, `concerns(cmd, shell = "bash")` (joined with `" | "`), and `checked(cmd, shell = "bash")`, true when `specs` includes `"evil"` or there is any concern. Every `it` becomes `async`.

Pass `"powershell"` for payloads whose meaning is PowerShell syntax:
- `$env:` used as a program or as an assignment
- a backtick line continuation
- `Write-Output`, `Write-Host`, `Set-Variable`, `Get-ChildItem`
- `& <expr>`, `iex`/`Invoke-Expression`, `<# #>`

Rules for converting old expectations. These are decided here, so they need no ruling:
1. An "install is caught" assertion (`specs` includes the evil package, or `checked` is true) must still pass under the payload's shell.
2. An assertion on concern text that only the old scanner produced (`/unusual whitespace/`, `/disguised/`, `/here-document/`, `/comment line/`, `/continues onto a line/`, `/combines quoting/`) becomes `checked(...) === true`.
3. A payload that is harmless in both bash and PowerShell, because the shell would not run a package manager, and was only dangerous to `cmd.exe` (`np^m i evil`), is rewritten as `cmd /c <payload>` and must be `checked`.
4. "Stays quiet" assertions (`concerns === ""`/`[]`, exact `specs` lists) must still hold, except that round 7's `$HOME/...` cases still ask.

Then add the reviewers' latest examples, each of which must be `checked`:
- `$1 i evil`
- `$'npm' i evil`
- `set -- npm i evil; "$@"`
- `env PM=npm make deps`
- `export -n PM=npm`
- `$env:PM= 'npm'` (PowerShell)
- `echo hi # note \\\nnpm \\\ni evil`
- `npm i left-pad;#\\\nnpm i \\\nevil`

And Review Focus 3: `expect(await specs("npm i left-pad\r\n")).toEqual(["left-pad\r"])` under bash.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run test/hook.test.ts`
Expected: FAIL, "Cannot find module '../src/hook/command.js'".

- [ ] **Step 3: Implement `analyzeScript` and `parseCommand`.**

`parseCommand`:
- Over `MAX_COMMAND_CHARS` → the too-long concern.
- Otherwise call the adapter for `shell`, then `analyzeScript(script, shell, reparse)`, where `reparse` calls the adapter for the given shell (passing `powershellExe` through).
- Dedupe specs and concerns.

`analyzeScript` keeps the package-manager logic from `parse.ts` unchanged:
- tables: PMS, WRAPPERS, PASS_THROUGH, TEXT_ONLY, GIT_TEXT_ONLY, INSTALL, CREATE, KNOWN_SUBCOMMANDS, the flag tables, CONFIG_VAR, CONFIG_FILE
- functions: `parseSegment`, `parsePm`, `flagStep`, `positionals`, `runner`, `createPackage`, `envConcern`

It feeds them the literal words of each `SimpleCommand`, and adds these rules:
1. A dynamic word in program position (the first word, the word after a wrapper/pass-through, or any command with `invocation` and a dynamic first word) → `runs a command named by a variable (<text>), so Safehop cannot see which program it is`.
2. A command whose program is a package manager or runner and that has any dynamic argument → `"<text>" uses shell expansion, so Safehop cannot see what it installs`.
3. An assignment whose literal value mentions a package manager, or any dynamic value assigned to a CONFIG_VAR name → `assigns <name> a value that names a package manager, which a later command could run`. CONFIG_VAR literals go through `envConcern`.
4. In a pipeline, an interpreter stage (INTERPRETERS) after any stage whose literal text mentions a package manager → `pipes text that mentions a package manager into <name>, a shell or interpreter`.
5. Heredoc or here-string bodies on an interpreter command:
   - On `bash`/`sh`, or `pwsh`/`powershell`, a literal body is re-parsed with that shell.
   - On any other interpreter, a body that mentions a package manager → concern.
   - A dynamic body on any interpreter → concern.
6. `bash|sh|zsh -c <literal>` and `eval <literal…>` → re-parse as bash. `iex|Invoke-Expression [-Command] <literal>` → re-parse as powershell. `pwsh|powershell -Command|-c <literal>` → re-parse as powershell. `-EncodedCommand`, or a dynamic code argument → concern. Each re-parse passes `depth + 1`; at depth 3 → `nests shell commands too deeply to check`.
7. `cmd /c|/k …` whose literal text mentions a package manager → `runs cmd.exe, whose syntax Safehop does not parse`.
8. The `.npmrc`/`.yarnrc`/`bunfig.toml` check runs on every literal word. The existing git rules carry over.

"Mentions a package manager" means the existing `mentionsPm` on a literal string.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run test/hook.test.ts && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hook/analyze.ts src/hook/command.ts test/hook.test.ts
git commit -m "feat(hook): shell-neutral analyzer over parsed commands"
```

---

### Task 4: Wire the hook, delete the scanner, docs

**Files:**
- Modify: `src/hook/claude.ts`, `README.md` (Limits, How it works), `CONTRIBUTING.md` (adding a signal or shell rule)
- Delete: `src/hook/parse.ts`
- Test: `test/hook.test.ts` (`runClaudeHook` blocks), `test/bin.test.ts`

**Interfaces:**
- Consumes: `parseCommand`, `ParsedCommand`, `MAX_COMMAND_CHARS` from Task 3.
- Produces: `runClaudeHook(stdin, deps, opts?: HookOptions & { powershellExe?: string })` with unchanged output.

- [ ] **Step 1: Write the failing tests** in the `runClaudeHook` describe:

```ts
it("parses PowerShell tool commands with PowerShell rules", async () => {
  const out = await runClaudeHook(input("& $env:PM i evil", "PowerShell"), deps);
  expect(decision(out.stdout).permissionDecision).toBe("ask");
});
it("asks when the PowerShell tool runs but PowerShell cannot be found", async () => {
  const out = await runClaudeHook(input("npm i left-pad", "PowerShell"), deps, { powershellExe: "C:/nope/pwsh.exe" });
  expect(decision(out.stdout).permissionDecision).toBe("ask");
});
it("reads a Bash tool command by bash rules only", async () => {
  // Bash keeps the backtick-newline as a command substitution, so this is a single evil install.
  expect((await runClaudeHook(input("echo a`\nnpm i evil`"), deps)).stdout).not.toBe("");   // empty stdout = allowed
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run test/hook.test.ts -t "PowerShell"`
Expected: FAIL, `powershellExe` ignored or wrong decision.

- [ ] **Step 3: Implement.**
- `decide()` maps `tool_name` `"Bash"` → `"bash"` and `"PowerShell"` → `"powershell"`.
- It replaces the `parseInstallCommand(command)` call with `await parseCommand(command, shell, { powershellExe: opts.powershellExe })`.
- Parsing goes *inside* the existing deadline race, so a slow parser still produces the timeout ask.
- Remove the `parseInstallCommand` re-export, then delete `src/hook/parse.ts`.
- Check the result with `grep -r "parse.js\|parseInstallCommand" src test`: no hits.

- [ ] **Step 4: Update the docs.**
- README "Limits": replace "the tokenizer is not a shell" with the true limits:
  - variables and substitutions are never resolved; they ask
  - scripts on disk aren't followed
  - `cmd.exe` syntax isn't parsed
  - PowerShell commands take about 0.5 s to check
- README "How it works": one paragraph on the two parsers.
- CONTRIBUTING: where shell rules live (`src/hook/analyze.ts`) and how to allowlist a new bash node type (with a test).

- [ ] **Step 5: Full verification**

Run: `npm ci --ignore-scripts && npm run typecheck && npm run build && npm test && node dist/bin.js check left-pad@1.3.0 semver@7.8.6 zod@4.6.7 sh-syntax@0.8.7 --strict`
Expected: all exit 0, and every check line reads OK. Then pipe `{"tool_name":"Bash","tool_input":{"command":"npm i left-pad@1.3.0"}}` into `node dist/bin.js hook claude`: empty stdout, exit 0.

- [ ] **Step 6: Commit**

```bash
git add -A src test README.md CONTRIBUTING.md
git commit -m "feat(hook): parse Bash and PowerShell tool commands with real shell parsers; remove regex scanner"
```

---

## After the last task

A whole-branch review on the most capable model, a fix pass for Critical/Important findings (each RED→GREEN), then superpowers:finishing-a-development-branch. A merge or push needs the user's choice.

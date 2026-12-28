import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { z } from "zod";
import type { ShellScript } from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

// Runs inside PowerShell. It only parses the text read from stdin. PowerShell's parser acts on `using module`,
// `using assembly` and DSC configurations while parsing, so parsePowerShell never sends text that holds them.
const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$text = [Console]::In.ReadToEnd()
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)
$concerns = New-Object System.Collections.ArrayList
if ($ast.UsingStatements.Count -gt 0) { [void]$concerns.Add('uses a using statement, which PowerShell acts on while parsing') }
if ($ast.Find({ param($n) $n -is [System.Management.Automation.Language.ConfigurationDefinitionAst] -or $n -is [System.Management.Automation.Language.DynamicKeywordStatementAst] }, $true)) {
  [void]$concerns.Add('uses a DSC configuration, which PowerShell acts on while parsing')
}
function W($e) {
  if ($e -is [System.Management.Automation.Language.StringConstantExpressionAst] -and -not $e.Extent.Text.StartsWith('--%')) { return [ordered]@{ kind = 'literal'; value = $e.Value } }
  if ($e -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -and $e.NestedExpressions.Count -eq 0) { return [ordered]@{ kind = 'literal'; value = $e.Value } }
  if ($e -is [System.Management.Automation.Language.CommandParameterAst] -and $null -eq $e.Argument) { return [ordered]@{ kind = 'literal'; value = $e.Extent.Text } }
  return [ordered]@{ kind = 'dynamic'; text = $e.Extent.Text }
}
function Unwrap($e) {
  while ($e -is [System.Management.Automation.Language.AttributedExpressionAst]) { $e = $e.Child }
  return $e
}
function E($el) {
  $words = New-Object System.Collections.ArrayList
  $redirs = New-Object System.Collections.ArrayList
  $c = [ordered]@{}
  if ($el -is [System.Management.Automation.Language.CommandAst]) {
    foreach ($x in $el.CommandElements) { [void]$words.Add((W $x)) }
    if ($el.InvocationOperator -eq 'Ampersand') { $c.invocation = '&' } elseif ($el.InvocationOperator -eq 'Dot') { $c.invocation = '.' }
  } else {
    [void]$words.Add((W $el.Expression))
    $c.expression = $true
  }
  foreach ($r in $el.Redirections) {
    if ($r -is [System.Management.Automation.Language.FileRedirectionAst]) {
      $op = '>'
      if ($r.Append) { $op = '>>' }
      [void]$redirs.Add([ordered]@{ op = $op; target = (W $r.Location) })
    } else {
      [void]$redirs.Add([ordered]@{ op = '2>&1' })
    }
  }
  $c.words = $words
  $c.assigns = @()
  $c.redirects = $redirs
  return $c
}
$pipes = New-Object System.Collections.ArrayList
$nodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.PipelineAst] -or $n -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)
foreach ($n in $nodes) {
  $cmds = New-Object System.Collections.ArrayList
  if ($n -is [System.Management.Automation.Language.AssignmentStatementAst]) {
    $left = Unwrap $n.Left
    $targets = New-Object System.Collections.ArrayList
    if ($left -is [System.Management.Automation.Language.ArrayLiteralAst]) { foreach ($t in $left.Elements) { [void]$targets.Add((Unwrap $t)) } } else { [void]$targets.Add($left) }
    $a = New-Object System.Collections.ArrayList
    foreach ($t in $targets) {
      if ($t -is [System.Management.Automation.Language.VariableExpressionAst]) {
        $v = [ordered]@{ kind = 'dynamic'; text = $n.Right.Extent.Text }
        if ($targets.Count -eq 1 -and $n.Operator -eq 'Equals' -and $n.Right -is [System.Management.Automation.Language.CommandExpressionAst] -and $n.Right.Expression -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
          $v = [ordered]@{ kind = 'literal'; value = $n.Right.Expression.Value }
        }
        [void]$a.Add([ordered]@{ name = $t.VariablePath.UserPath; value = $v })
      } elseif ($t.Extent.Text.Replace('` + "`" + String.raw`', '') -match 'env:') {
        [void]$concerns.Add('assigns through the env: drive in a way Safehop cannot name')
      }
    }
    if ($a.Count -gt 0) { [void]$cmds.Add([ordered]@{ words = @(); assigns = $a; redirects = @() }) }
    if ($n.Right -is [System.Management.Automation.Language.CommandExpressionAst]) { [void]$cmds.Add((E $n.Right)) }
  } else {
    foreach ($el in $n.PipelineElements) { [void]$cmds.Add((E $el)) }
  }
  if ($cmds.Count -gt 0) { [void]$pipes.Add($cmds) }
}
$errs = New-Object System.Collections.ArrayList
foreach ($e in $errors) { [void]$errs.Add([string]$e.Message) }
[Console]::Out.Write((ConvertTo-Json -InputObject ([ordered]@{ errors = $errs; concerns = $concerns; pipelines = $pipes }) -Depth 12 -Compress))
`;

// Text PowerShell's parser would act on while parsing. Checked with backticks removed, case-insensitively,
// anywhere in the text: comments and separators can come before the keyword.
function actsWhileParsing(cmd: string): boolean {
  const plain = cmd.replace(/`/g, "");
  const using = plain.search(/\busing\b/i);
  if (using >= 0 && /\b(module|assembly)\b/i.test(plain.slice(using))) return true;
  const config = plain.search(/\bconfiguration\b/i);
  if (config >= 0 && plain.includes("{", config)) return true;
  return /\bimport-dscresource\b/i.test(plain);
}

const word = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("literal"), value: z.string() }),
  z.object({ kind: z.literal("dynamic"), text: z.string() }),
]);
const command = z.object({
  words: z.array(word),
  assigns: z.array(z.object({ name: z.string(), value: word })),
  redirects: z.array(z.object({ op: z.string(), target: word.optional(), body: word.optional() })),
  invocation: z.enum(["&", "."]).optional(),
  expression: z.boolean().optional(),
});
const output = z.object({ errors: z.array(z.string()), concerns: z.array(z.string()), pipelines: z.array(z.array(command)) });

const clean = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 200);
const failed = (concern: string): ShellScript => ({ pipelines: [], concerns: [concern] });

const isExecutable = (file: string) => {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Finds pwsh, then Windows PowerShell, on PATH. Only absolute PATH entries count; nothing is spawned. */
export function findPowerShell(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const get = (name: string) => Object.entries(env).find(([k]) => k.toUpperCase() === name)?.[1];
  const dirs = (get("PATH") ?? "").split(delimiter).filter((d) => d !== "" && isAbsolute(d));
  const exts =
    process.platform === "win32"
      ? (get("PATHEXT") ?? ".COM;.EXE").split(";").map((e) => e.toLowerCase()).filter((e) => e === ".exe" || e === ".com")
      : [""];
  for (const name of ["pwsh", "powershell"])
    for (const dir of dirs)
      for (const ext of exts) {
        const file = join(dir, name + ext);
        if (isExecutable(file)) return file;
      }
  return undefined;
}

export interface PowerShellOptions {
  exe?: string;
  timeoutMs?: number;
  /** Called with the parser process id once it starts. */
  onSpawn?: (pid: number) => void;
}

/**
 * Parses a command with PowerShell's own parser. The command reaches PowerShell on stdin and is only parsed,
 * never run. Never throws; any failure becomes a concern.
 */
export function parsePowerShell(cmd: string, opts: PowerShellOptions = {}): Promise<ShellScript> {
  if (actsWhileParsing(cmd))
    return Promise.resolve(
      failed("uses `using module`, `using assembly` or a DSC configuration, which PowerShell acts on while parsing, so Safehop does not parse it"),
    );
  const exe = opts.exe ?? findPowerShell();
  if (!exe) return Promise.resolve(failed("could not run PowerShell's parser (PowerShell was not found on PATH)"));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const encoded = Buffer.from(PS_SCRIPT, "utf16le").toString("base64");

  return new Promise((resolve) => {
    const child = spawn(exe, ["-NoProfile", "-NonInteractive", "-NoLogo", "-EncodedCommand", encoded], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      shell: false,
    });
    if (child.pid !== undefined) opts.onSpawn?.(child.pid);
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped: string | undefined;
    let spawnError: Error | undefined;
    const stop = (reason: string) => {
      stopped ??= reason;
      child.kill();
    };
    const timer = setTimeout(() => stop(`PowerShell's parser timed out after ${timeoutMs / 1000}s`), timeoutMs);
    child.on("error", (e) => (spawnError = e));
    child.stdout.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_OUTPUT_BYTES) stop("could not run PowerShell's parser (its output was too large)");
      else chunks.push(c);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(cmd, "utf8");
    // "close" fires only after the process has exited, also after a spawn error or a kill.
    child.on("close", (code) => {
      clearTimeout(timer);
      if (stopped) return resolve(failed(stopped));
      if (spawnError) return resolve(failed(`could not run PowerShell's parser (${clean(spawnError.message)})`));
      if (code !== 0) return resolve(failed(`could not run PowerShell's parser (exit code ${code})`));
      let parsed: z.infer<typeof output>;
      try {
        parsed = output.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        return resolve(failed("could not run PowerShell's parser (it returned output Safehop could not read)"));
      }
      resolve({
        pipelines: parsed.pipelines.filter((p) => p.length > 0),
        concerns: [...parsed.concerns, ...parsed.errors.map((e) => `PowerShell could not parse this command: ${clean(e)}`)],
      });
    });
  });
}

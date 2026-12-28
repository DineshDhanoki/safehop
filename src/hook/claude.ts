import { checkPackage, UsageError, type CheckDeps } from "../fixsafety/check.js";
import { clean } from "../fixsafety/signals.js";
import { label } from "../report/format.js";
import type { CheckResult } from "../types.js";

const NPM_INSTALL = new Set(["i", "install", "add", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall"]);
const RUNNERS = new Set(["npx", "pnpx", "bunx"]);
/** Flags whose value is a separate token, so that token is not a package. */
const VALUE_FLAGS = new Set([
  "-w", "--workspace", "--registry", "--prefix", "-C", "--dir", "--cwd", "-F", "--filter",
  "--tag", "--cache", "--userconfig", "--config", "--omit", "--include",
]);

/** Package specs a shell command would install or run, in order. Not a full shell parser. */
export function parseInstallCommand(cmd: string): string[] {
  const out: string[] = [];
  for (const segment of cmd.split(/&&|\|\||[;|\n]/)) {
    const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, "")).filter(Boolean);
    while (tokens[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    out.push(...packagesOf(tokens));
  }
  return out;
}

function packagesOf([tool, sub, ...rest]: string[]): string[] {
  if (tool === undefined) return [];
  if (RUNNERS.has(tool)) return runnerPackages(sub === undefined ? [] : [sub, ...rest]);
  if (sub === undefined) return [];
  const isRun = (tool === "npm" && (sub === "exec" || sub === "x")) || ((tool === "pnpm" || tool === "yarn") && sub === "dlx") || (tool === "bun" && sub === "x");
  if (isRun) return runnerPackages(rest);
  const isInstall =
    (tool === "npm" && NPM_INSTALL.has(sub)) ||
    (tool === "pnpm" && (sub === "add" || sub === "install" || sub === "i")) ||
    (tool === "yarn" && sub === "add") ||
    (tool === "bun" && (sub === "add" || sub === "a" || sub === "install" || sub === "i"));
  return isInstall ? positionals(rest) : [];
}

function positionals(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (t === "--") continue;
    if (t.startsWith("-")) {
      if (VALUE_FLAGS.has(t)) i++;
      continue;
    }
    out.push(t);
  }
  return out;
}

/** npx-style: packages named with -p/--package, else the first positional (the rest are its arguments). */
function runnerPackages(tokens: string[]): string[] {
  const named: string[] = [];
  let first: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (t === "-p" || t === "--package") {
      const v = tokens[++i];
      if (v) named.push(v);
    } else if (t.startsWith("--package=")) {
      named.push(t.slice("--package=".length));
    } else if (t === "--") {
      continue;
    } else if (t.startsWith("-")) {
      if (VALUE_FLAGS.has(t)) i++;
    } else if (first === undefined) {
      first = t;
      if (named.length === 0) break;
    }
  }
  if (named.length) return named;
  return first === undefined ? [] : [first];
}

type Decision = "deny" | "ask";

function output(decision: Decision, reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason },
  }) + "\n";
}

async function checkOne(spec: string, deps: CheckDeps): Promise<CheckResult> {
  try {
    return await checkPackage(spec, deps);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    return { input: clean(spec), verdict: "unknown", signals: [{ id: "network", level: "warn", message: e.message }] };
  }
}

/**
 * Claude Code PreToolUse hook. Block -> deny, warn or unknown -> ask the human.
 * All ok -> no output, so the user's normal permission rules still apply.
 */
export async function runClaudeHook(stdin: string, deps: CheckDeps): Promise<{ stdout: string; exitCode: number }> {
  let command: unknown;
  try {
    const input = JSON.parse(stdin) as { tool_name?: unknown; tool_input?: { command?: unknown } };
    if (input.tool_name !== "Bash") return { stdout: "", exitCode: 0 };
    command = input.tool_input?.command;
  } catch {
    return { stdout: output("ask", "Safehop could not read the hook input, so it could not check this command."), exitCode: 0 };
  }
  if (typeof command !== "string") return { stdout: "", exitCode: 0 };
  const specs = parseInstallCommand(command);
  if (specs.length === 0) return { stdout: "", exitCode: 0 };

  const results = await Promise.all(specs.map((s) => checkOne(s, deps)));
  const flagged = results.filter((r) => r.verdict !== "ok");
  if (flagged.length === 0) return { stdout: "", exitCode: 0 };

  const decision: Decision = flagged.some((r) => r.verdict === "block") ? "deny" : "ask";
  const lines = flagged.map((r) => `${label(r)} ${r.verdict.toUpperCase()}: ${r.signals.map((s) => s.message).join("; ")}`);
  return { stdout: output(decision, `Safehop: ${lines.join("\n")}`), exitCode: 0 };
}

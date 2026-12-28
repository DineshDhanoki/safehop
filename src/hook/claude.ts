import { checkPackage, UsageError, type CheckDeps } from "../fixsafety/check.js";
import { clean } from "../fixsafety/signals.js";
import { label } from "../report/format.js";
import type { CheckResult } from "../types.js";
import { parseInstallCommand } from "./parse.js";

export { parseInstallCommand } from "./parse.js";

/** Tools whose input.command is a shell command line. */
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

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
    if (typeof input.tool_name !== "string" || !SHELL_TOOLS.has(input.tool_name)) return { stdout: "", exitCode: 0 };
    command = input.tool_input?.command;
  } catch {
    return { stdout: output("ask", "Safehop could not read the hook input, so it could not check this command."), exitCode: 0 };
  }
  if (typeof command !== "string") return { stdout: "", exitCode: 0 };
  const { specs, concerns } = parseInstallCommand(command);
  if (specs.length === 0 && concerns.length === 0) return { stdout: "", exitCode: 0 };

  const results = await Promise.all(specs.map((s) => checkOne(s, deps)));
  const flagged = results.filter((r) => r.verdict !== "ok");
  if (flagged.length === 0 && concerns.length === 0) return { stdout: "", exitCode: 0 };

  const decision: Decision = flagged.some((r) => r.verdict === "block") ? "deny" : "ask";
  const lines = [
    ...flagged.map((r) => `${label(r)} ${r.verdict.toUpperCase()}: ${r.signals.map((s) => s.message).join("; ")}`),
    ...concerns,
  ];
  return { stdout: output(decision, `Safehop: ${lines.join("\n")}`), exitCode: 0 };
}

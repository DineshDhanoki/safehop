import { clean } from "../fixsafety/signals.js";
import type { CheckResult, Verdict } from "../types.js";

const RANK: Record<Verdict, number> = { ok: 0, warn: 1, unknown: 2, block: 3 };
const COLOR: Record<Verdict, string> = { ok: "\u001b[32m", warn: "\u001b[33m", unknown: "\u001b[35m", block: "\u001b[31m" };
const RESET = "\u001b[0m";

export function worstVerdict(results: CheckResult[]): Verdict {
  return results.reduce<Verdict>((w, r) => (RANK[r.verdict] > RANK[w] ? r.verdict : w), "ok");
}

/** Sanitised at the output boundary: names, versions and raw input can all carry terminal escapes. */
export const label = (r: CheckResult) => clean(r.name && r.version ? `${r.name}@${r.version}` : r.input);

export function toTerminal(results: CheckResult[], color = false): string {
  return results
    .map((r) => {
      const tag = r.verdict.toUpperCase().padEnd(7);
      const head = color ? `${COLOR[r.verdict]}${tag}${RESET} ${label(r)}` : `${tag} ${label(r)}`;
      const lines = r.signals.filter((s) => s.level !== "info").map((s) => `        - ${s.message}`);
      return [head, ...lines].join("\n");
    })
    .join("\n") + "\n";
}

export function toJson(results: CheckResult[]): string {
  return JSON.stringify({ results }, null, 2) + "\n";
}

/** One line for agents: overall verdict first, then each package that is not ok. */
export function summaryLine(results: CheckResult[]): string {
  const worst = worstVerdict(results);
  const flagged = results.filter((r) => r.verdict !== "ok").map((r) => `${label(r)} (${r.verdict})`);
  const n = `${results.length} package${results.length === 1 ? "" : "s"}`;
  return `${worst.toUpperCase()}  ${n}${flagged.length ? `: ${flagged.join(", ")}` : ""}`;
}

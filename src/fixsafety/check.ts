import { queryOsv } from "../intel/osv.js";
import { getPackument } from "../intel/registry.js";
import { parseSpec } from "../spec.js";
import { worstVerdict } from "../report/format.js";
import type { CheckResult, FetchJson, Packument, Signal, SignalId } from "../types.js";
import { immediatePrevious, previousVersion, resolveCandidates } from "./resolve.js";
import {
  advisories,
  clean,
  newDependency,
  newInstallScript,
  newPackage,
  provenanceDropped,
  publisherChange,
  sizeJump,
  youngVersion,
  type SignalContext,
} from "./signals.js";

export class UsageError extends Error {}

export interface CheckDeps {
  fetchJson: FetchJson;
  now: Date;
}

/** Signals that compare against a baseline version; run once per baseline. */
const DIFF_SIGNALS = [newInstallScript, provenanceDropped, publisherChange, newDependency, sizeJump];
/** Most versions one check looks at; a package that could resolve to more is not called ok. */
export const MAX_CANDIDATES = 5;
/** A fresh version showing any of these looks like an account takeover. */
const TAKEOVER: SignalId[] = ["new-install-script", "provenance-dropped", "publisher-change"];

export async function checkPackage(rawInput: string, deps: CheckDeps): Promise<CheckResult> {
  const raw = clean(rawInput);
  const spec = parseSpec(rawInput);
  if (spec.kind === "unverifiable") {
    return verdictOf({ input: raw, signals: [{ id: "unverifiable", level: "warn", message: `${raw}: ${spec.reason}` }] });
  }
  try {
    const p = await getPackument(spec.name, deps.fetchJson);
    if (!p) {
      return verdictOf({
        input: raw,
        name: spec.name,
        signals: [{ id: "not-found", level: "block", message: `${clean(spec.name)} does not exist on npm: possibly a hallucinated or typo name` }],
      });
    }
    const candidates = resolveCandidates(p, spec.range);
    if (candidates.length === 0) throw new UsageError(`no version of ${clean(spec.name)} matches "${clean(spec.range)}"`);
    const checked = candidates.slice(0, MAX_CANDIDATES);
    const results = await Promise.all(checked.map((resolved) => checkResolved(raw, spec.name, p, resolved, deps)));
    const worst = results.find((r) => r.verdict === worstVerdict(results)) as CheckResult;
    if (candidates.length <= MAX_CANDIDATES) return worst;
    const capped = verdictOf({
      ...worst,
      signals: [
        ...worst.signals,
        {
          id: "unverifiable",
          level: "warn",
          message: `${clean(spec.name)}@${clean(spec.range)} could install any of ${candidates.length} versions depending on the package manager and npm version; checked ${MAX_CANDIDATES}. Pin an exact version.`,
        },
      ],
    });
    // Unchecked versions remain, so only a block found among the checked ones is final.
    return capped.verdict === "block" ? capped : { ...capped, verdict: "unknown" };
  } catch (err) {
    if (err instanceof UsageError) throw err;
    return { input: raw, name: spec.name, verdict: "unknown", signals: [{ id: "network", level: "warn", message: `could not check: ${clean((err as Error).message)}` }] };
  }
}

async function checkResolved(
  input: string,
  name: string,
  p: Packument,
  resolved: { version: string } | { unpublished: string },
  deps: CheckDeps,
): Promise<CheckResult> {
  if ("unpublished" in resolved) {
    return verdictOf({
      input,
      name,
      version: resolved.unpublished,
      signals: [{ id: "unpublished", level: "block", message: `${clean(name)}@${clean(resolved.unpublished)} was removed from npm, often because it was malicious` }],
    });
  }
  const { version } = resolved;
  const baselines = [...new Set([previousVersion(p, version), immediatePrevious(p, version)])];
  const contexts: SignalContext[] = baselines.map((prev) => ({ p, version, prev, now: deps.now }));
  const first = contexts[0] ?? { p, version, prev: null, now: deps.now };

  const signals: Signal[] = [];
  const add = (s: Signal | null) => {
    if (s && !signals.some((x) => x.id === s.id)) signals.push(s);
  };
  add(advisories(await queryOsv(name, version, deps.fetchJson)));
  add(youngVersion(first));
  add(newPackage(first));
  for (const ctx of contexts) for (const signal of DIFF_SIGNALS) add(signal(ctx));

  return verdictOf({ input, name, version, previous: first.prev ?? undefined, signals });
}

/** checkPackage for callers that must always answer: a spec no version matches becomes unknown. */
export async function checkSpec(spec: string, deps: CheckDeps): Promise<CheckResult> {
  try {
    return await checkPackage(spec, deps);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    return { input: clean(spec), verdict: "unknown", signals: [{ id: "network", level: "warn", message: e.message }] };
  }
}

function verdictOf(r: Omit<CheckResult, "verdict">): CheckResult {
  const has = (id: SignalId) => r.signals.some((s) => s.id === id);
  const takeover = has("young-version") && TAKEOVER.some(has);
  const verdict = r.signals.some((s) => s.level === "block") || takeover
    ? "block"
    : r.signals.some((s) => s.level === "warn")
      ? "warn"
      : "ok";
  return { ...r, verdict };
}

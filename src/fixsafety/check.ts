import { queryOsv } from "../intel/osv.js";
import { getPackument } from "../intel/registry.js";
import { parseSpec } from "../spec.js";
import type { CheckResult, FetchJson, Signal, SignalId } from "../types.js";
import { immediatePrevious, previousVersion, resolveVersion } from "./resolve.js";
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
/** A fresh version showing any of these looks like an account takeover. */
const TAKEOVER: SignalId[] = ["new-install-script", "provenance-dropped", "publisher-change"];

export async function checkPackage(raw: string, deps: CheckDeps): Promise<CheckResult> {
  const spec = parseSpec(raw);
  if (spec.kind === "unverifiable") {
    return verdictOf({ input: raw, signals: [{ id: "unverifiable", level: "warn", message: `${clean(raw)}: ${spec.reason}` }] });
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
    const resolved = resolveVersion(p, spec.range);
    if (resolved === null) throw new UsageError(`no version of ${clean(spec.name)} matches "${clean(spec.range)}"`);
    if ("unpublished" in resolved) {
      return verdictOf({
        input: raw,
        name: spec.name,
        version: resolved.unpublished,
        signals: [{ id: "unpublished", level: "block", message: `${clean(spec.name)}@${clean(resolved.unpublished)} was removed from npm, often because it was malicious` }],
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
    add(advisories(await queryOsv(spec.name, version, deps.fetchJson)));
    add(youngVersion(first));
    add(newPackage(first));
    for (const ctx of contexts) for (const signal of DIFF_SIGNALS) add(signal(ctx));

    return verdictOf({ input: raw, name: spec.name, version, previous: first.prev ?? undefined, signals });
  } catch (err) {
    if (err instanceof UsageError) throw err;
    return { input: raw, name: spec.name, verdict: "unknown", signals: [{ id: "network", level: "warn", message: `could not check: ${clean((err as Error).message)}` }] };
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

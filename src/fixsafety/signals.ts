import semver from "semver";
import type { Packument, PackumentVersion, Signal } from "../types.js";
import type { OsvVuln } from "../intel/osv.js";
import { isRegistryRange } from "../spec.js";

export const AGE_WARN_HOURS = 72;
export const NEW_PACKAGE_DAYS = 30;
export const PUBLISHER_LOOKBACK = 5;
export const SIZE_RATIO = 2;
export const SIZE_MIN_DELTA_BYTES = 100_000;

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"] as const;

export interface SignalContext {
  p: Packument;
  version: string;
  prev: string | null;
  now: Date;
}

const hoursSince = (iso: string | undefined, now: Date) =>
  iso === undefined || Number.isNaN(Date.parse(iso)) ? null : (now.getTime() - Date.parse(iso)) / 3_600_000;

const MAX_VALUE_CHARS = 100;
// Controls, format chars (bidi, zero-width, Unicode tags), line/paragraph separators, unassigned,
// surrogates and other default-ignorable code points (variation selectors).
const UNSAFE = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Registry text (names, specifiers, publishers) is attacker-controlled and reaches terminals and AI agents. */
export function clean(value: string): string {
  const chars = [...value.replace(UNSAFE, "")];
  return chars.length > MAX_VALUE_CHARS ? `${chars.slice(0, MAX_VALUE_CHARS).join("")}…` : chars.join("");
}

const MAX_LIST = 10;
const list = (xs: string[]) =>
  xs.slice(0, MAX_LIST).map(clean).join(", ") + (xs.length > MAX_LIST ? ` and ${xs.length - MAX_LIST} more` : "");

const warn = (id: Signal["id"], message: string): Signal => ({ id, level: "warn", message });

export function youngVersion({ p, version, now }: SignalContext): Signal | null {
  const h = hoursSince(p.time[version], now);
  if (h === null || h >= AGE_WARN_HOURS) return null;
  return warn("young-version", `${clean(version)} was published ${Math.max(0, Math.round(h))}h ago (under ${AGE_WARN_HOURS}h)`);
}

export function newPackage({ p, now }: SignalContext): Signal | null {
  const h = hoursSince(p.time.created, now);
  if (h === null || h >= NEW_PACKAGE_DAYS * 24) return null;
  return warn("new-package", `${clean(p.name)} was first published ${Math.round(h / 24)} days ago (under ${NEW_PACKAGE_DAYS} days)`);
}

export function newInstallScript({ p, version, prev }: SignalContext): Signal | null {
  const now = p.versions[version]?.scripts ?? {};
  const before = prev ? (p.versions[prev]?.scripts ?? {}) : {};
  const added = INSTALL_SCRIPTS.filter((s) => Object.hasOwn(now, s) && !Object.hasOwn(before, s));
  if (added.length === 0) return null;
  const where = prev ? `(absent in ${clean(prev)})` : "(first version)";
  return warn("new-install-script", `${added.join(", ")} added in ${clean(version)} ${where}: runs code on install`);
}

export function provenanceDropped({ p, version, prev }: SignalContext): Signal | null {
  if (!prev) return null;
  const had = p.versions[prev]?.dist?.attestations !== undefined;
  const has = p.versions[version]?.dist?.attestations !== undefined;
  if (!had || has) return null;
  return warn("provenance-dropped", `${clean(prev)} had a provenance attestation, ${clean(version)} does not: possibly published outside the usual CI`);
}

/** Compares against publishers at or below the established baseline, never the versions right before the target. */
export function publisherChange({ p, version, prev }: SignalContext): Signal | null {
  const publisher = p.versions[version]?._npmUser?.name;
  if (!publisher || !prev) return null;
  const recent = Object.keys(p.versions)
    .filter((v) => semver.valid(v) && semver.lte(v, prev))
    .sort(semver.rcompare)
    .slice(0, PUBLISHER_LOOKBACK)
    .map((v) => p.versions[v]?._npmUser?.name)
    .filter((n): n is string => Boolean(n));
  if (recent.length === 0 || recent.includes(publisher)) return null;
  return warn("publisher-change", `${clean(version)} was published by "${clean(publisher)}", who published none of the previous ${recent.length} versions (${list([...new Set(recent)])})`);
}

/** Every spec npm could install per name: regular, optional, and peers not marked optional. */
function installedDeps(v: PackumentVersion | undefined): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const meta = v?.peerDependenciesMeta ?? {};
  const peers = Object.entries(v?.peerDependencies ?? {}).filter(([d]) => !(Object.hasOwn(meta, d) && meta[d]?.optional));
  for (const [d, spec] of [...peers, ...Object.entries(v?.dependencies ?? {}), ...Object.entries(v?.optionalDependencies ?? {})]) {
    out.set(d, [...(out.get(d) ?? []), spec]);
  }
  return out;
}

/** The spec npm actually uses per name: optionalDependencies over dependencies over required peers. */
function effectiveDeps(all: Map<string, string[]>, v: PackumentVersion | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const d of all.keys()) {
    const pick = [v?.optionalDependencies, v?.dependencies, v?.peerDependencies].find((f) => f && Object.hasOwn(f, d));
    if (pick) out.set(d, pick[d] as string);
  }
  return out;
}

export function newDependency({ p, version, prev }: SignalContext): Signal | null {
  if (!prev) return null;
  const before = installedDeps(p.versions[prev]);
  const now = installedDeps(p.versions[version]);
  const added = [...now.keys()].filter((d) => !before.has(d));
  const effBefore = effectiveDeps(before, p.versions[prev]);
  const effNow = effectiveDeps(now, p.versions[version]);
  const moved = [...now.entries()].flatMap(([d, specs]) => {
    const old = before.get(d);
    if (!old) return [];
    const eff = effNow.get(d);
    const effectiveSwap = eff !== undefined && eff !== effBefore.get(d) && !isRegistryRange(eff) ? eff : undefined;
    const swapped = effectiveSwap ?? specs.find((s) => !old.includes(s) && !isRegistryRange(s));
    return swapped === undefined ? [] : [`${clean(d)} to "${clean(swapped)}"`];
  });
  if (added.length === 0 && moved.length === 0) return null;
  const parts = [
    ...(added.length ? [`adds ${added.length === 1 ? "a dependency" : "dependencies"} not in ${clean(prev)}: ${list(added)}`] : []),
    ...(moved.length ? [`changes the source of ${list(moved)}`] : []),
  ];
  return warn("new-dependency", `${clean(version)} ${parts.join("; ")}`);
}

export function sizeJump({ p, version, prev }: SignalContext): Signal | null {
  if (!prev) return null;
  const before = p.versions[prev]?.dist?.unpackedSize;
  const after = p.versions[version]?.dist?.unpackedSize;
  if (before === undefined || after === undefined) return null;
  if (after <= before * SIZE_RATIO || after - before <= SIZE_MIN_DELTA_BYTES) return null;
  return warn("size-jump", `${clean(version)} is ${Math.round(after / 1000)} KB, up from ${Math.round(before / 1000)} KB in ${clean(prev)}`);
}

export function advisories(vulns: OsvVuln[]): Signal | null {
  const malware = vulns.filter((v) => v.id.startsWith("MAL-"));
  if (malware.length > 0) {
    return { id: "malware", level: "block", message: `known malware: ${list(malware.map((v) => v.id))}` };
  }
  if (vulns.length === 0) return null;
  return warn("advisory", `known vulnerabilities: ${list(vulns.map((v) => v.id))}`);
}

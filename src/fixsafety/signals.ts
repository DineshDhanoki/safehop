import semver from "semver";
import type { Packument, Signal } from "../types.js";
import type { OsvVuln } from "../intel/osv.js";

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

const warn = (id: Signal["id"], message: string): Signal => ({ id, level: "warn", message });

export function youngVersion({ p, version, now }: SignalContext): Signal | null {
  const h = hoursSince(p.time[version], now);
  if (h === null || h >= AGE_WARN_HOURS) return null;
  return warn("young-version", `${version} was published ${Math.max(0, Math.round(h))}h ago (under ${AGE_WARN_HOURS}h)`);
}

export function newPackage({ p, now }: SignalContext): Signal | null {
  const h = hoursSince(p.time.created, now);
  if (h === null || h >= NEW_PACKAGE_DAYS * 24) return null;
  return warn("new-package", `${p.name} was first published ${Math.round(h / 24)} days ago (under ${NEW_PACKAGE_DAYS} days)`);
}

export function newInstallScript({ p, version, prev }: SignalContext): Signal | null {
  const now = p.versions[version]?.scripts ?? {};
  const before = prev ? (p.versions[prev]?.scripts ?? {}) : {};
  const added = INSTALL_SCRIPTS.filter((s) => Object.hasOwn(now, s) && !Object.hasOwn(before, s));
  if (added.length === 0) return null;
  const where = prev ? `(absent in ${prev})` : "(first version)";
  return warn("new-install-script", `${added.join(", ")} added in ${version} ${where}: runs code on install`);
}

export function provenanceDropped({ p, version, prev }: SignalContext): Signal | null {
  if (!prev) return null;
  const had = p.versions[prev]?.dist?.attestations !== undefined;
  const has = p.versions[version]?.dist?.attestations !== undefined;
  if (!had || has) return null;
  return warn("provenance-dropped", `${prev} had a provenance attestation, ${version} does not: possibly published outside the usual CI`);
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
  return warn("publisher-change", `${version} was published by "${publisher}", who published none of the previous ${recent.length} versions (${[...new Set(recent)].join(", ")})`);
}

/** A plain semver range or dist-tag resolves from the registry under the same name; anything else (alias, git, URL, file) does not. */
const isRegistrySpecifier = (spec: string) => semver.validRange(spec) !== null || /^[a-z0-9][a-z0-9._-]*$/i.test(spec);

export function newDependency({ p, version, prev }: SignalContext): Signal | null {
  if (!prev) return null;
  const before = p.versions[prev]?.dependencies ?? {};
  const now = p.versions[version]?.dependencies ?? {};
  const added = Object.keys(now).filter((d) => !Object.hasOwn(before, d));
  const moved = Object.keys(now).filter(
    (d) => Object.hasOwn(before, d) && now[d] !== before[d] && !isRegistrySpecifier(now[d] ?? ""),
  );
  if (added.length === 0 && moved.length === 0) return null;
  const parts = [
    ...(added.length ? [`adds ${added.length === 1 ? "a dependency" : "dependencies"} not in ${prev}: ${added.join(", ")}`] : []),
    ...(moved.length ? [`changes the source of ${moved.map((d) => `${d} to "${now[d]}"`).join(", ")}`] : []),
  ];
  return warn("new-dependency", `${version} ${parts.join("; ")}`);
}

export function sizeJump({ p, version, prev }: SignalContext): Signal | null {
  if (!prev) return null;
  const before = p.versions[prev]?.dist?.unpackedSize;
  const after = p.versions[version]?.dist?.unpackedSize;
  if (before === undefined || after === undefined) return null;
  if (after <= before * SIZE_RATIO || after - before <= SIZE_MIN_DELTA_BYTES) return null;
  return warn("size-jump", `${version} is ${Math.round(after / 1000)} KB, up from ${Math.round(before / 1000)} KB in ${prev}`);
}

export function advisories(vulns: OsvVuln[]): Signal | null {
  const malware = vulns.filter((v) => v.id.startsWith("MAL-"));
  if (malware.length > 0) {
    return { id: "malware", level: "block", message: `known malware: ${malware.map((v) => v.id).join(", ")}` };
  }
  if (vulns.length === 0) return null;
  return warn("advisory", `known vulnerabilities: ${vulns.map((v) => v.id).join(", ")}`);
}

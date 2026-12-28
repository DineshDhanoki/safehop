import semver from "semver";
import type { Packument } from "../types.js";
import { AGE_WARN_HOURS } from "./signals.js";

/**
 * Picks the version npm would install (npm-pick-manifest order): dist-tag, exact, then `latest` if it
 * satisfies the range and is live and engine-compatible, then the highest match preferring
 * engine-compatible + live, then engine-compatible, then live, then any.
 */
export function resolveVersion(
  p: Packument,
  range: string,
  nodeVersion: string = process.versions.node,
): { version: string } | { unpublished: string } | null {
  const own = (o: object, k: string) => Object.hasOwn(o, k);
  const tagged = own(p["dist-tags"], range) ? p["dist-tags"][range] : undefined;
  if (tagged && own(p.versions, tagged)) return { version: tagged };
  if (own(p.versions, range)) return { version: range };
  if (semver.valid(range) && own(p.time, range)) return { unpublished: range };
  if (semver.validRange(range) === null) return null;
  const live = (v: string) => !p.versions[v]?.deprecated;
  const engineOk = (v: string) => {
    const want = p.versions[v]?.engines?.node;
    return !want || semver.validRange(want) === null || semver.satisfies(nodeVersion, want);
  };
  const latest = p["dist-tags"].latest;
  if (latest && own(p.versions, latest) && live(latest) && engineOk(latest) && semver.satisfies(latest, range)) {
    return { version: latest };
  }
  const all = Object.keys(p.versions);
  const pick = (keep: (v: string) => boolean) => semver.maxSatisfying(all.filter(keep), range);
  const best =
    pick((v) => engineOk(v) && live(v)) ?? pick(engineOk) ?? pick(live) ?? pick(() => true);
  return best ? { version: best } : null;
}

/** The highest lower version, whatever its age; prereleases only when no stable lower version exists. */
export function immediatePrevious(p: Packument, version: string): string | null {
  const lower = Object.keys(p.versions)
    .filter((v) => semver.valid(v) && semver.lt(v, version))
    .sort(semver.rcompare);
  return lower.find((v) => semver.prerelease(v) === null) ?? lower[0] ?? null;
}

/**
 * The baseline to diff against: the highest lower version published at least AGE_WARN_HOURS before
 * `version`. Versions published just before the target are skipped, so an attacker's earlier release
 * in the same burst cannot serve as the baseline. Without a timestamp for `version`, falls back to
 * the highest lower version.
 */
export function previousVersion(p: Packument, version: string): string | null {
  const allowPre = semver.prerelease(version) !== null;
  const targetTime = Date.parse(p.time[version] ?? "");
  const established = (v: string) => {
    if (Number.isNaN(targetTime)) return true;
    const t = Date.parse(p.time[v] ?? "");
    return !Number.isNaN(t) && targetTime - t >= AGE_WARN_HOURS * 3_600_000;
  };
  const lower = Object.keys(p.versions)
    .filter((v) => semver.valid(v) && semver.lt(v, version) && (allowPre || semver.prerelease(v) === null) && established(v))
    .sort(semver.rcompare);
  return lower[0] ?? null;
}

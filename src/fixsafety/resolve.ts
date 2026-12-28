import semver from "semver";
import type { Packument } from "../types.js";

export function resolveVersion(p: Packument, range: string): { version: string } | { unpublished: string } | null {
  const tagged = p["dist-tags"][range];
  if (tagged && p.versions[tagged]) return { version: tagged };
  if (p.versions[range]) return { version: range };
  if (semver.valid(range) && p.time[range]) return { unpublished: range };
  if (semver.validRange(range) === null) return null;
  const best = semver.maxSatisfying(Object.keys(p.versions), range);
  return best ? { version: best } : null;
}

export function previousVersion(p: Packument, version: string): string | null {
  const allowPre = semver.prerelease(version) !== null;
  const lower = Object.keys(p.versions)
    .filter((v) => semver.valid(v) && semver.lt(v, version) && (allowPre || semver.prerelease(v) === null))
    .sort(semver.rcompare);
  return lower[0] ?? null;
}

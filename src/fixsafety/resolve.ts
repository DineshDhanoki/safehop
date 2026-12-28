import semver from "semver";
import type { Packument } from "../types.js";
import { AGE_WARN_HOURS } from "./signals.js";

type Resolved = { version: string } | { unpublished: string };
const LOOSE = { loose: true } as const;
const own = (o: object, k: string) => Object.hasOwn(o, k);

/** Dist-tag, exact or unpublished version; null for a range that cannot match; undefined to resolve a range. */
function resolveFixed(p: Packument, range: string): Resolved | null | undefined {
  const tagged = own(p["dist-tags"], range) ? p["dist-tags"][range] : undefined;
  if (tagged && own(p.versions, tagged)) return { version: tagged };
  if (own(p.versions, range)) return { version: range };
  if (semver.valid(range) && own(p.time, range)) return { unpublished: range };
  if (semver.validRange(range) === null) return null;
  return undefined;
}

/** The pieces of npm-pick-manifest's range resolution, with the npm-version check left to the caller. */
function picker(p: Packument, range: string, nodeVersion: string) {
  const live = (v: string) => !p.versions[v]?.deprecated;
  const nodeOk = (v: string) => {
    const want = p.versions[v]?.engines?.node;
    return !want || semver.satisfies(nodeVersion, want, { includePrerelease: true });
  };
  const npmRange = (v: string) => p.versions[v]?.engines?.npm;
  const latest = own(p["dist-tags"], "latest") ? p["dist-tags"].latest : undefined;
  const latestFits =
    latest && own(p.versions, latest) && live(latest) && nodeOk(latest) && (range.trim() === "*" || semver.satisfies(latest, range, LOOSE))
      ? latest
      : undefined;
  const matching = Object.keys(p.versions).filter((v) => semver.satisfies(v, range, LOOSE));
  /** npm's preference: engine-ok and live, then engine-ok, then live, then the higher version. */
  const better = (a: string, engA: boolean, b: string, engB: boolean) => {
    const ka = [live(a) && engA, engA, live(a)];
    const kb = [live(b) && engB, engB, live(b)];
    for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i] === true;
    return semver.gt(a, b, LOOSE);
  };
  const best = (eng: (v: string) => boolean) => {
    let top: string | undefined;
    for (const v of matching) if (top === undefined || better(v, eng(v), top, eng(top))) top = v;
    return top;
  };
  return { nodeOk, npmRange, latest, latestFits, matching, better, best };
}

/**
 * Picks the version npm would install (npm-pick-manifest order): dist-tag, exact, then `latest` if the
 * range is `*` or it satisfies the range, and it is live and engine-compatible, then the highest match
 * preferring engine-compatible + live, then engine-compatible, then live, then any.
 * `npmEnginesOk` stands in for the unknown npm version: true treats every engines.npm as satisfied,
 * false treats every declared engines.npm as unsatisfied.
 */
export function resolveVersion(
  p: Packument,
  range: string,
  nodeVersion: string = process.versions.node,
  npmEnginesOk = true,
): Resolved | null {
  const fixed = resolveFixed(p, range);
  if (fixed !== undefined) return fixed;
  const k = picker(p, range, nodeVersion);
  const eng = (v: string) => k.nodeOk(v) && (!k.npmRange(v) || npmEnginesOk);
  if (k.latestFits && eng(k.latestFits)) return { version: k.latestFits };
  const top = k.best(eng);
  return top === undefined ? null : { version: top };
}

/**
 * Every distinct version an install of `range` could get. The npm version is unknown, so each version
 * declaring engines.npm counts as a pick if satisfying its range alone would make npm choose it. The
 * latest tag (when it fits the range) and the highest match are added too: pnpm, yarn and bun may
 * install those even where npm skips them.
 */
export function resolveCandidates(p: Packument, range: string, nodeVersion: string = process.versions.node): Resolved[] {
  const fixed = resolveFixed(p, range);
  if (fixed !== undefined) return fixed ? [fixed] : [];
  const k = picker(p, range, nodeVersion);
  // Likely picks first, so a cap on how many get checked drops only the engines.npm long tail.
  const likely: string[] = [];
  const alternatives: string[] = [];
  if (k.latestFits && !k.npmRange(k.latestFits)) {
    likely.push(k.latestFits);
  } else {
    if (k.latestFits) likely.push(k.latestFits);
    const engBase = (v: string) => k.nodeOk(v) && !k.npmRange(v);
    const base = k.best(engBase);
    if (base !== undefined) {
      likely.push(base);
      for (const v of k.matching) if (k.npmRange(v) && k.nodeOk(v) && k.better(v, true, base, engBase(base))) alternatives.push(v);
    }
  }
  // Other package managers may take the latest tag or the highest match whatever npm's preferences.
  if (k.latest && own(p.versions, k.latest) && (range.trim() === "*" || semver.satisfies(k.latest, range, LOOSE))) likely.push(k.latest);
  const highest = semver.maxSatisfying(k.matching, range, LOOSE);
  const highestLive = semver.maxSatisfying(k.matching.filter((v) => !p.versions[v]?.deprecated), range, LOOSE);
  if (highest) likely.push(highest);
  if (highestLive) likely.push(highestLive);
  alternatives.sort((a, b) => semver.rcompare(a, b, LOOSE));
  const out = [...new Set([...likely, ...alternatives])];
  return out.map((version) => ({ version }));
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

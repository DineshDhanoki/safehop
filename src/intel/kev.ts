import type { FetchJson } from "../types.js";
import type { Cache } from "./cache.js";

export const KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
const KEV_KEY = "kev";
const DAY = 24 * 3_600_000;

/** CVE ids on CISA's Known Exploited Vulnerabilities list; stale cache if CISA is down; null if neither. */
export async function getKev(fetchJson: FetchJson, cache: Cache): Promise<Set<string> | null> {
  const asSet = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? new Set(v as string[]) : null);
  const fresh = asSet(cache.get(KEV_KEY, DAY));
  if (fresh) return fresh;
  try {
    const res = await fetchJson(KEV_URL);
    const vulns = (res.body as { vulnerabilities?: unknown } | null)?.vulnerabilities;
    if (res.status !== 200 || !Array.isArray(vulns)) throw new Error(`KEV returned ${res.status}`);
    const ids = vulns.map((v: { cveID?: unknown }) => v?.cveID).filter((id): id is string => typeof id === "string");
    cache.set(KEV_KEY, ids);
    return new Set(ids);
  } catch {
    return asSet(cache.get(KEV_KEY));
  }
}

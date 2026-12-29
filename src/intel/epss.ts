import type { FetchJson } from "../types.js";
import type { Cache } from "./cache.js";

export const EPSS_URL = "https://api.first.org/data/v1/epss";
const MAX_CVE_PARAM = 2000;
const DAY = 24 * 3_600_000;
const CVE = /^CVE-\d{4}-\d{4,}$/;

/** Exploit probability (0–1) per CVE. A CVE FIRST has no score for is absent. Null only when nothing could be loaded. */
export async function getEpss(cves: string[], fetchJson: FetchJson, cache: Cache): Promise<Map<string, number> | null> {
  const out = new Map<string, number>();
  const missing: string[] = [];
  for (const cve of new Set(cves.filter((c) => CVE.test(c)))) {
    const hit = cache.get(`epss:${cve}`, DAY);
    if (typeof hit === "number") out.set(cve, hit);
    else if (hit === null) continue;
    else missing.push(cve);
  }

  const batches: string[][] = [];
  for (const cve of missing) {
    const last = batches[batches.length - 1];
    if (last && [...last, cve].join(",").length <= MAX_CVE_PARAM) last.push(cve);
    else batches.push([cve]);
  }

  let failed = false;
  for (const batch of batches) {
    try {
      const res = await fetchJson(`${EPSS_URL}?cve=${batch.join(",")}`);
      const data = (res.body as { data?: unknown } | null)?.data;
      if (res.status !== 200 || !Array.isArray(data)) throw new Error(`EPSS returned ${res.status}`);
      const scored = new Set<string>();
      for (const row of data as { cve?: unknown; epss?: unknown }[]) {
        const score = Number(row?.epss);
        if (typeof row?.cve !== "string" || !batch.includes(row.cve) || !Number.isFinite(score)) continue;
        out.set(row.cve, score);
        scored.add(row.cve);
        cache.set(`epss:${row.cve}`, score);
      }
      for (const cve of batch) if (!scored.has(cve)) cache.set(`epss:${cve}`, null);
    } catch {
      failed = true;
    }
  }
  return failed && out.size === 0 ? null : out;
}

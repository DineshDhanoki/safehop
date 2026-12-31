import type { FetchJson } from "../types.js";
import type { Cache } from "./cache.js";

export const EPSS_URL = "https://api.first.org/data/v1/epss";
const MAX_CVE_PARAM = 2000;
const DAY = 24 * 3_600_000;
const CVE = /^CVE-\d{4}-\d{4,}$/;

export interface EpssResult {
  /** Exploit probability (0–1). A successful lookup with no score is absent; null means nothing could be loaded. */
  scores: Map<string, number> | null;
  /** CVEs in failed batches, excluding successful lookups that returned no score. */
  unavailable: number;
}

export async function getEpss(cves: string[], fetchJson: FetchJson, cache: Cache): Promise<EpssResult> {
  const out = new Map<string, number>();
  const missing: string[] = [];
  let loaded = false;
  for (const cve of new Set(cves.filter((c) => CVE.test(c)))) {
    const hit = cache.get(`epss:${cve}`, DAY);
    if (typeof hit === "number") {
      out.set(cve, hit);
      loaded = true;
    } else if (hit === null) loaded = true;
    else missing.push(cve);
  }

  const batches: string[][] = [];
  for (const cve of missing) {
    const last = batches[batches.length - 1];
    if (last && [...last, cve].join(",").length <= MAX_CVE_PARAM) last.push(cve);
    else batches.push([cve]);
  }

  let unavailable = 0;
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
      loaded = true;
    } catch {
      unavailable += batch.length;
    }
  }
  return { scores: unavailable > 0 && !loaded ? null : out, unavailable };
}

import type { FetchJson } from "../types.js";
import { OSV_QUERY } from "./http.js";

export const OSV_MAX_PAGES = 10;

export interface OsvVuln {
  id: string;
  summary?: string;
}

/** All advisories for name@version, across every OSV result page. Throws rather than return a partial or guessed answer. */
export async function queryOsv(name: string, version: string, fetchJson: FetchJson): Promise<OsvVuln[]> {
  const vulns: OsvVuln[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < OSV_MAX_PAGES; page++) {
    const res = await fetchJson(OSV_QUERY, {
      method: "POST",
      body: JSON.stringify({ package: { name, ecosystem: "npm" }, version, ...(pageToken && { page_token: pageToken }) }),
    });
    if (res.status !== 200) throw new Error(`OSV returned ${res.status} for ${name}@${version}`);
    const body = res.body as { vulns?: unknown; next_page_token?: unknown } | null;
    if (typeof body !== "object" || body === null || (body.vulns !== undefined && !Array.isArray(body.vulns))) {
      throw new Error(`OSV returned a malformed answer for ${name}@${version}`);
    }
    for (const v of (body.vulns ?? []) as OsvVuln[]) vulns.push({ id: v.id, summary: v.summary });
    if (typeof body.next_page_token !== "string" || !body.next_page_token) return vulns;
    pageToken = body.next_page_token;
  }
  throw new Error(`OSV returned more than ${OSV_MAX_PAGES} pages for ${name}@${version}`);
}

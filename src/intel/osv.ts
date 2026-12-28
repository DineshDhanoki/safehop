import type { FetchJson } from "../types.js";
import { OSV_QUERY } from "./http.js";

export interface OsvVuln {
  id: string;
  summary?: string;
}

export async function queryOsv(name: string, version: string, fetchJson: FetchJson): Promise<OsvVuln[]> {
  const res = await fetchJson(OSV_QUERY, {
    method: "POST",
    body: JSON.stringify({ package: { name, ecosystem: "npm" }, version }),
  });
  if (res.status !== 200) throw new Error(`OSV returned ${res.status} for ${name}@${version}`);
  return ((res.body as { vulns?: OsvVuln[] } | null)?.vulns ?? []).map(({ id, summary }) => ({ id, summary }));
}

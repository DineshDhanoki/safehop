import type { FetchJson } from "../types.js";
import type { Cache } from "./cache.js";
import { OSV_QUERY, OSV_QUERYBATCH, OSV_VULN } from "./http.js";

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

export const OSV_BATCH_SIZE = 500;
const RECORD_CONCURRENCY = 8;
const OSV_ID = /^[A-Za-z0-9:_.-]+$/;

export type Severity = "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | "UNKNOWN";
export interface OsvRef {
  id: string;
  modified: string;
}
export interface OsvRange {
  type: string;
  events: Record<string, string>[];
}
export interface OsvRecord {
  id: string;
  summary?: string;
  aliases: string[];
  severity: Severity;
  withdrawn: boolean;
  affected: { name: string; ranges: OsvRange[] }[];
}

type BatchResult = { vulns?: unknown; next_page_token?: unknown };

async function requestBatchPage(body: string, fetchJson: FetchJson): ReturnType<FetchJson> {
  const request = () => fetchJson(OSV_QUERYBATCH, { method: "POST", body });
  let response;
  try {
    response = await request();
  } catch (error) {
    // A successful HTTP response with malformed JSON is not transient.
    if (error instanceof SyntaxError) throw error;
    return request();
  }
  return response.status >= 500 && response.status < 600 ? request() : response;
}

/** Advisory refs for each package, aligned with the input. Throws rather than return a partial answer. */
export async function queryOsvBatch(pkgs: { name: string; version: string }[], fetchJson: FetchJson): Promise<OsvRef[][]> {
  const out: OsvRef[][] = pkgs.map(() => []);
  for (let start = 0; start < pkgs.length; start += OSV_BATCH_SIZE) {
    let pending = pkgs.slice(start, start + OSV_BATCH_SIZE).map((p, i) => ({ index: start + i, pkg: p, token: undefined as string | undefined }));
    for (let page = 0; pending.length > 0; page++) {
      if (page >= OSV_MAX_PAGES) throw new Error(`OSV returned more than ${OSV_MAX_PAGES} pages`);
      const res = await requestBatchPage(
        JSON.stringify({
          queries: pending.map((q) => ({
            package: { name: q.pkg.name, ecosystem: "npm" },
            version: q.pkg.version,
            ...(q.token && { page_token: q.token }),
          })),
        }),
        fetchJson,
      );
      if (res.status !== 200) throw new Error(`OSV returned ${res.status}`);
      const results = (res.body as { results?: unknown } | null)?.results;
      if (!Array.isArray(results) || results.length !== pending.length) throw new Error("OSV returned a malformed batch answer");
      const next: typeof pending = [];
      results.forEach((r: BatchResult, i) => {
        const q = pending[i] as (typeof pending)[number];
        if (typeof r !== "object" || r === null || (r.vulns !== undefined && !Array.isArray(r.vulns))) {
          throw new Error("OSV returned a malformed batch answer");
        }
        for (const v of (r.vulns ?? []) as { id?: unknown; modified?: unknown }[]) {
          if (typeof v?.id !== "string") throw new Error("OSV returned a malformed batch answer");
          (out[q.index] as OsvRef[]).push({ id: v.id, modified: typeof v.modified === "string" ? v.modified : "" });
        }
        if (typeof r.next_page_token === "string" && r.next_page_token) next.push({ ...q, token: r.next_page_token });
      });
      pending = next;
    }
  }
  return out;
}

function toSeverity(raw: unknown): Severity {
  const s = typeof raw === "string" ? raw.toUpperCase() : "";
  if (s === "MEDIUM") return "MODERATE";
  return s === "CRITICAL" || s === "HIGH" || s === "MODERATE" || s === "LOW" ? s : "UNKNOWN";
}

function toRecord(body: unknown, id: string): OsvRecord {
  const b = body as {
    id?: unknown;
    summary?: unknown;
    aliases?: unknown;
    withdrawn?: unknown;
    database_specific?: { severity?: unknown };
    affected?: unknown;
  } | null;
  if (typeof b !== "object" || b === null || b.id !== id) throw new Error(`OSV returned a malformed record for ${id}`);
  const affected = (Array.isArray(b.affected) ? b.affected : [])
    .filter((a: { package?: { ecosystem?: unknown; name?: unknown } }) => a?.package?.ecosystem === "npm" && typeof a.package.name === "string")
    .map((a: { package: { name: string }; ranges?: unknown }) => ({
      name: a.package.name,
      ranges: (Array.isArray(a.ranges) ? a.ranges : []).filter(
        (r: { type?: unknown; events?: unknown }) => typeof r?.type === "string" && Array.isArray(r.events),
      ) as OsvRange[],
    }));
  return {
    id,
    ...(typeof b.summary === "string" && { summary: b.summary }),
    aliases: Array.isArray(b.aliases) ? b.aliases.filter((a): a is string => typeof a === "string") : [],
    severity: toSeverity(b.database_specific?.severity),
    withdrawn: typeof b.withdrawn === "string" && b.withdrawn !== "",
    affected,
  };
}

/** Full records for the unique ids in refs, cached by id and modified time. Throws if any cannot be loaded. */
export async function getOsvRecords(refs: OsvRef[], fetchJson: FetchJson, cache: Cache): Promise<Map<string, OsvRecord>> {
  const unique = new Map<string, OsvRef>();
  for (const r of refs) {
    if (!OSV_ID.test(r.id)) throw new Error(`OSV returned an invalid advisory id: ${JSON.stringify(r.id).slice(0, 80)}`);
    unique.set(r.id, r);
  }
  const out = new Map<string, OsvRecord>();
  const todo = [...unique.values()];
  const load = async (ref: OsvRef) => {
    const key = `osv:${ref.id}:${ref.modified}`;
    const hit = cache.get(key) as OsvRecord | undefined;
    if (hit && hit.id === ref.id) return out.set(ref.id, hit);
    let res = await fetchJson(`${OSV_VULN}${ref.id}`).catch(() => null);
    if (res?.status !== 200) res = await fetchJson(`${OSV_VULN}${ref.id}`);
    if (res.status !== 200) throw new Error(`OSV returned ${res.status} for ${ref.id}`);
    const rec = toRecord(res.body, ref.id);
    cache.set(key, rec);
    out.set(ref.id, rec);
  };
  const workers = Array.from({ length: Math.min(RECORD_CONCURRENCY, todo.length) }, async () => {
    for (let ref = todo.shift(); ref; ref = todo.shift()) await load(ref);
  });
  await Promise.all(workers);
  return out;
}

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchJson } from "../types.js";
import { EPSS_URL } from "./epss.js";
import { KEV_URL } from "./kev.js";

export const HTTP_TIMEOUT_MS = 10_000;
export const REGISTRY = "https://registry.npmjs.org/";
export const OSV_QUERY = "https://api.osv.dev/v1/query";
export const OSV_QUERYBATCH = "https://api.osv.dev/v1/querybatch";
export const OSV_VULN = "https://api.osv.dev/v1/vulns/";

/** Live network. Throws on network errors and timeouts so callers can report "unknown". */
export const realFetchJson: FetchJson = async (url, init) => {
  const res = await fetch(url, {
    method: init?.method ?? "GET",
    body: init?.body,
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "safehop" },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  // Error gateways often return HTML. Preserve the HTTP status so callers can
  // retry 5xx without mistaking the page for a malformed successful response.
  return { status: res.status, body: res.ok && text ? JSON.parse(text) : null };
};

export function fixtureName(name: string): string {
  return name.replace("/", "__");
}

/**
 * Serves recorded responses: <dir>/registry/<name>.json, <dir>/osv/<name>@<version>.json (single and batch queries),
 * <dir>/osv-vulns/<id>.json, <dir>/kev.json and <dir>/epss/<CVE>.json.
 */
export function replayFetchJson(dir: string): FetchJson {
  const read = (path: string) =>
    existsSync(path)
      ? { status: 200, body: JSON.parse(readFileSync(path, "utf8")) as unknown }
      : { status: 404, body: null };

  return async (url, init) => {
    if (url === OSV_QUERY) {
      const q = JSON.parse(init?.body ?? "{}") as { package: { name: string }; version: string };
      const res = read(join(dir, "osv", `${fixtureName(q.package.name)}@${q.version}.json`));
      return res.status === 404 ? { status: 200, body: {} } : res;
    }
    if (url === OSV_QUERYBATCH) {
      const { queries } = JSON.parse(init?.body ?? "{}") as { queries: { package: { name: string }; version: string }[] };
      const results = queries.map((q) => {
        const res = read(join(dir, "osv", `${fixtureName(q.package.name)}@${q.version}.json`));
        const vulns = ((res.body as { vulns?: { id: string }[] } | null)?.vulns ?? []).map((v) => ({ id: v.id, modified: "fixture" }));
        return vulns.length > 0 ? { vulns } : {};
      });
      return { status: 200, body: { results } };
    }
    if (url.startsWith(OSV_VULN)) {
      const id = url.slice(OSV_VULN.length);
      if (!/^[A-Za-z0-9:_.-]+$/.test(id)) return { status: 400, body: null };
      return read(join(dir, "osv-vulns", `${id}.json`));
    }
    if (url === KEV_URL) return read(join(dir, "kev.json"));
    if (url.startsWith(`${EPSS_URL}?`)) {
      const cves = (new URL(url).searchParams.get("cve") ?? "").split(",").filter((c) => /^CVE-\d{4}-\d+$/.test(c));
      const data = cves.flatMap((c) => ((read(join(dir, "epss", `${c}.json`)).body as { data?: unknown[] } | null)?.data ?? []));
      return { status: 200, body: { status: "OK", total: data.length, data } };
    }
    if (url.startsWith(REGISTRY)) {
      const name = decodeURIComponent(url.slice(REGISTRY.length));
      return read(join(dir, "registry", `${fixtureName(name)}.json`));
    }
    throw new Error(`replayFetchJson: no route for ${url}`);
  };
}

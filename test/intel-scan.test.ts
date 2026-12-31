import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCacheDir, diskCache, noCache } from "../src/intel/cache.js";
import { EPSS_URL, getEpss } from "../src/intel/epss.js";
import { OSV_QUERYBATCH, OSV_VULN, realFetchJson, replayFetchJson } from "../src/intel/http.js";
import { getKev, KEV_URL } from "../src/intel/kev.js";
import { getOsvRecords, queryOsvBatch, type OsvRef } from "../src/intel/osv.js";
import type { FetchJson } from "../src/types.js";

const replay = replayFetchJson("fixtures");
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "safehop-cache-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const counting = (inner: FetchJson) => {
  const calls: { url: string; body?: string }[] = [];
  const f: FetchJson = async (url, init) => {
    calls.push({ url, body: init?.body });
    return inner(url, init);
  };
  return { f, calls };
};
const clock = (iso: string) => {
  let t = new Date(iso).getTime();
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
};
const HOUR = 3_600_000;

describe("queryOsvBatch", () => {
  it("preserves a 5xx status when a gateway sends an HTML error page", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>gateway unavailable</html>", { status: 502 }));
    await expect(realFetchJson(OSV_QUERYBATCH, { method: "POST", body: "{}" })).resolves.toEqual({ status: 502, body: null });
  });

  it("batches 1,200 packages into 3 requests and keeps order", async () => {
    const pkgs = Array.from({ length: 1200 }, (_, i) => ({ name: `pkg-${i}`, version: "1.0.0" }));
    pkgs[700] = { name: "lodash", version: "4.17.20" };
    const { f, calls } = counting(replay);
    const res = await queryOsvBatch(pkgs, f);
    expect(calls.filter((c) => c.url === OSV_QUERYBATCH)).toHaveLength(3);
    expect(res).toHaveLength(1200);
    expect(res[700]?.map((r) => r.id)).toContain("GHSA-35jh-r3h4-6jhm");
    expect(res[0]).toEqual([]);
  });

  it("follows next_page_token only for the queries that returned one", async () => {
    const seen: unknown[] = [];
    const f: FetchJson = async (_url, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { queries: { package: { name: string }; page_token?: string }[] };
      seen.push(body.queries.map((q) => [q.package.name, q.page_token ?? null]));
      if (body.queries.length === 2) {
        return {
          status: 200,
          body: { results: [{ vulns: [{ id: "A-1", modified: "m" }], next_page_token: "tok" }, { vulns: [{ id: "B-1", modified: "m" }] }] },
        };
      }
      return { status: 200, body: { results: [{ vulns: [{ id: "A-2", modified: "m" }] }] } };
    };
    const res = await queryOsvBatch([{ name: "a", version: "1.0.0" }, { name: "b", version: "1.0.0" }], f);
    expect(seen).toEqual([[["a", null], ["b", null]], [["a", "tok"]]]);
    expect(res.map((r) => r.map((x) => x.id))).toEqual([["A-1", "A-2"], ["B-1"]]);
  });

  it("throws when OSV is unreachable rather than return a partial answer", async () => {
    const down: FetchJson = async () => ({ status: 503, body: null });
    await expect(queryOsvBatch([{ name: "a", version: "1.0.0" }], down)).rejects.toThrow(/503/);
    const short: FetchJson = async () => ({ status: 200, body: { results: [] } });
    await expect(queryOsvBatch([{ name: "a", version: "1.0.0" }], short)).rejects.toThrow(/malformed/);
  });

  it("retries one network failure with the same batch and returns complete results", async () => {
    const pkgs = [{ name: "lodash", version: "4.17.20" }, { name: "a", version: "1.0.0" }];
    const seen: string[] = [];
    const f: FetchJson = async (url, init) => {
      seen.push(init?.body ?? "");
      if (seen.length === 1) throw new Error("temporary connection failure");
      return replay(url, init);
    };
    const result = await queryOsvBatch(pkgs, f);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(result[0]?.map((ref) => ref.id)).toContain("GHSA-35jh-r3h4-6jhm");
    expect(result[1]).toEqual([]);
  });

  it("retries a 5xx once, including a later page, without duplicating earlier results", async () => {
    const calls: string[] = [];
    const f: FetchJson = async (_url, init) => {
      const body = init?.body ?? "";
      calls.push(body);
      const token = (JSON.parse(body) as { queries: { page_token?: string }[] }).queries[0]?.page_token;
      if (!token) return { status: 200, body: { results: [{ vulns: [{ id: "FIRST", modified: "m" }], next_page_token: "next" }] } };
      if (calls.length === 2) return { status: 502, body: null };
      return { status: 200, body: { results: [{ vulns: [{ id: "SECOND", modified: "m" }] }] } };
    };
    const result = await queryOsvBatch([{ name: "a", version: "1.0.0" }], f);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toBe(calls[1]);
    expect(result[0]?.map((ref) => ref.id)).toEqual(["FIRST", "SECOND"]);
  });

  it("still fails closed after two failures, but does not retry 4xx or malformed data", async () => {
    for (const failure of ["network", "server", "client", "malformed", "invalid-json"] as const) {
      let calls = 0;
      const f: FetchJson = async () => {
        calls++;
        if (failure === "network") throw new Error("offline");
        if (failure === "invalid-json") throw new SyntaxError("bad JSON");
        if (failure === "server") return { status: 503, body: null };
        if (failure === "client") return { status: 400, body: null };
        return { status: 200, body: { results: [] } };
      };
      await expect(queryOsvBatch([{ name: "a", version: "1.0.0" }], f)).rejects.toThrow();
      expect(calls).toBe(failure === "network" || failure === "server" ? 2 : 1);
    }
  });
});

describe("getOsvRecords", () => {
  const refs: OsvRef[] = [
    { id: "GHSA-35jh-r3h4-6jhm", modified: "2024-01-01T00:00:00Z" },
    { id: "MAL-2025-20690", modified: "2025-01-01T00:00:00Z" },
    { id: "GHSA-35jh-r3h4-6jhm", modified: "2024-01-01T00:00:00Z" },
  ];

  it("fetches each advisory once and serves it from cache after", async () => {
    const cache = diskCache(tmp(), () => new Date());
    const first = counting(replay);
    const recs = await getOsvRecords(refs, first.f, cache);
    expect(first.calls).toHaveLength(2);
    expect([...recs.keys()].sort()).toEqual(["GHSA-35jh-r3h4-6jhm", "MAL-2025-20690"]);
    const second = counting(replay);
    await getOsvRecords(refs, second.f, cache);
    expect(second.calls).toHaveLength(0);
  });

  it("re-fetches an advisory whose modified time changed", async () => {
    const cache = diskCache(tmp(), () => new Date());
    await getOsvRecords([refs[0] as OsvRef], replay, cache);
    const again = counting(replay);
    await getOsvRecords([{ id: "GHSA-35jh-r3h4-6jhm", modified: "2025-06-01T00:00:00Z" }], again.f, cache);
    expect(again.calls.map((c) => c.url)).toEqual([`${OSV_VULN}GHSA-35jh-r3h4-6jhm`]);
  });

  it("rejects an advisory id that is not a plain id", async () => {
    await expect(getOsvRecords([{ id: "../../x", modified: "m" }], replay, noCache)).rejects.toThrow(/advisory id/);
  });

  it("reads severity, aliases and npm affected entries", async () => {
    const recs = await getOsvRecords(refs, replay, noCache);
    const g = recs.get("GHSA-35jh-r3h4-6jhm");
    expect(g?.severity).toBe("HIGH");
    expect(g?.aliases).toEqual(["CVE-2021-23337"]);
    expect(g?.withdrawn).toBe(false);
    expect(g?.affected.map((a) => a.name)).toEqual(["lodash", "lodash-es", "lodash.template", "lodash-template"]);
    expect(recs.get("MAL-2025-20690")?.severity).toBe("UNKNOWN");
  });

  it("marks withdrawn advisories", async () => {
    const recs = await getOsvRecords([{ id: "SAFEHOP-WITHDRAWN-1", modified: "m" }], replay, noCache);
    expect(recs.get("SAFEHOP-WITHDRAWN-1")?.withdrawn).toBe(true);
  });

  it("retries once, then throws", async () => {
    let n = 0;
    const flaky: FetchJson = async (url, init) => (n++ === 0 ? { status: 502, body: null } : replay(url, init));
    expect((await getOsvRecords([refs[1] as OsvRef], flaky, noCache)).size).toBe(1);
    const down: FetchJson = async () => ({ status: 502, body: null });
    await expect(getOsvRecords([refs[1] as OsvRef], down, noCache)).rejects.toThrow(/502/);
  });
});

describe("diskCache", () => {
  it("treats a corrupt cache file as a miss and survives an unwritable cache dir", () => {
    const dir = tmp();
    const c = diskCache(dir, () => new Date());
    c.set("k", { a: 1 });
    expect(c.get("k")).toEqual({ a: 1 });
    for (const f of readdirSync(dir)) writeFileSync(join(dir, f), "{not json");
    expect(c.get("k")).toBeUndefined();

    const file = join(tmp(), "a-file");
    writeFileSync(file, "x");
    const broken = diskCache(join(file, "sub"), () => new Date());
    expect(() => broken.set("k", 1)).not.toThrow();
    expect(broken.get("k")).toBeUndefined();
  });

  it("expires entries older than maxAgeMs but still serves them without one", () => {
    const t = clock("2026-12-29T00:00:00Z");
    const c = diskCache(tmp(), t.now);
    c.set("k", 1);
    t.advance(25 * HOUR);
    expect(c.get("k", 24 * HOUR)).toBeUndefined();
    expect(c.get("k")).toBe(1);
  });

  it("picks the cache directory from the environment", () => {
    expect(defaultCacheDir({ SAFEHOP_CACHE_DIR: "/x" })).toBe("/x");
    if (process.platform === "win32") expect(defaultCacheDir({ LOCALAPPDATA: "C:\\L" })).toBe(join("C:\\L", "safehop", "cache"));
    else expect(defaultCacheDir({ XDG_CACHE_HOME: "/xdg" })).toBe(join("/xdg", "safehop"));
  });
});

describe("getKev", () => {
  it("loads KEV, falls back to stale cache, else returns null", async () => {
    const t = clock("2026-12-29T00:00:00Z");
    const cache = diskCache(tmp(), t.now);
    const { f: first, calls: firstCalls } = counting(replay);
    const kev = await getKev(first, cache);
    expect(firstCalls.map((c) => c.url)).toEqual([KEV_URL]);
    expect(kev?.has("CVE-2025-29927")).toBe(true);

    const { f, calls } = counting(replay);
    await getKev(f, cache);
    expect(calls).toHaveLength(0);

    t.advance(48 * HOUR);
    const down: FetchJson = async () => {
      throw new Error("offline");
    };
    expect((await getKev(down, cache))?.has("CVE-2025-29927")).toBe(true);
    expect(await getKev(down, noCache)).toBeNull();
  });
});

describe("getEpss", () => {
  it("counts cached no-score results as available and does not cache failed batches", async () => {
    const cache = diskCache(tmp(), () => new Date());
    cache.set("epss:CVE-2024-1000", null);
    const down: FetchJson = async () => ({ status: 503, body: null });
    const result = await getEpss(["CVE-2024-1000", "CVE-2021-23337", "CVE-2021-23337"], down, cache);
    expect(result).toEqual({ scores: new Map(), unavailable: 1 });
    const retry = await getEpss(["CVE-2024-1000", "CVE-2021-23337"], replay, cache);
    expect(retry.unavailable).toBe(0);
    expect(retry.scores?.get("CVE-2021-23337")).toBeCloseTo(0.20608);
  });

  it("counts failed requests, not successful responses with no score", async () => {
    const cves = ["CVE-2021-23337", ...Array.from({ length: 160 }, (_, i) => `CVE-2024-${10000 + i}`)];
    let calls = 0;
    let failed: string[] = [];
    const fetch: FetchJson = async (url, init) => {
      calls++;
      if (calls === 2) {
        failed = (new URL(url).searchParams.get("cve") ?? "").split(",");
        throw new Error("offline");
      }
      return replay(url, init);
    };
    const result = await getEpss(cves, fetch, noCache);
    expect(calls).toBe(2);
    expect(result.unavailable).toBe(failed.length);
    expect(result.scores?.get("CVE-2021-23337")).toBeCloseTo(0.20608);
    expect(result.scores?.size).toBe(1);
  });

  it("loads EPSS for CVEs in batches under 2,000 characters", async () => {
    const cves = ["CVE-2021-23337", ...Array.from({ length: 300 }, (_, i) => `CVE-2024-${10000 + i}`)];
    const { f, calls } = counting(replay);
    const epss = await getEpss(cves, f, noCache);
    expect(epss.scores?.get("CVE-2021-23337")).toBeCloseTo(0.20608);
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) {
      expect(c.url.startsWith(`${EPSS_URL}?cve=`)).toBe(true);
      expect(decodeURIComponent(new URL(c.url).searchParams.get("cve") ?? "").length).toBeLessThanOrEqual(2000);
    }
    const sent = calls.flatMap((c) => (new URL(c.url).searchParams.get("cve") ?? "").split(","));
    expect(new Set(sent).size).toBe(cves.length);
  });

  it("serves cached CVEs without a request", async () => {
    const cache = diskCache(tmp(), () => new Date());
    await getEpss(["CVE-2021-23337"], replay, cache);
    const { f, calls } = counting(replay);
    expect((await getEpss(["CVE-2021-23337"], f, cache)).scores?.get("CVE-2021-23337")).toBeCloseTo(0.20608);
    expect(calls).toHaveLength(0);
  });

  it("returns null EPSS when FIRST is down and nothing is cached", async () => {
    const down: FetchJson = async () => ({ status: 500, body: null });
    expect(await getEpss(["CVE-2021-23337"], down, noCache)).toEqual({ scores: null, unavailable: 1 });
    const cache = diskCache(tmp(), () => new Date());
    await getEpss(["CVE-2021-23337"], replay, cache);
    const partial = await getEpss(["CVE-2021-23337", "CVE-2024-1000"], down, cache);
    expect([...(partial.scores?.keys() ?? [])]).toEqual(["CVE-2021-23337"]);
    expect(partial.unavailable).toBe(1);
  });

  it("asks for nothing when there are no CVEs", async () => {
    const { f, calls } = counting(replay);
    expect((await getEpss([], f, noCache)).scores?.size).toBe(0);
    expect(calls).toHaveLength(0);
  });
});


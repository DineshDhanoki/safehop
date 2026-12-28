import { describe, expect, it } from "vitest";
import { replayFetchJson } from "../src/intel/http.js";
import { getPackument } from "../src/intel/registry.js";
import { queryOsv } from "../src/intel/osv.js";
import type { FetchJson } from "../src/types.js";

const replay = replayFetchJson("fixtures");

describe("getPackument", () => {
  it("returns a recorded packument", async () => {
    const p = await getPackument("left-pad", replay);
    expect(p?.name).toBe("left-pad");
    expect(p?.versions["1.3.0"]).toBeDefined();
  });

  it("returns null when the package does not exist", async () => {
    expect(await getPackument("does-not-exist-xyz", replay)).toBeNull();
  });

  it("encodes the slash of scoped packages", async () => {
    const urls: string[] = [];
    const fake: FetchJson = async (url) => {
      urls.push(url);
      return { status: 404, body: null };
    };
    await getPackument("@types/node", fake);
    expect(urls).toEqual(["https://registry.npmjs.org/@types%2fnode"]);
  });

  it("rejects on a server error instead of pretending the package is fine", async () => {
    const fake: FetchJson = async () => ({ status: 503, body: null });
    await expect(getPackument("left-pad", fake)).rejects.toThrow(/503/);
  });

  it("rejects a malformed packument", async () => {
    const fake: FetchJson = async () => ({ status: 200, body: { name: "x", versions: "nope" } });
    await expect(getPackument("x", fake)).rejects.toThrow(/malformed/);
  });
});

describe("queryOsv", () => {
  it("returns the recorded advisories as an array", async () => {
    const vulns = await queryOsv("left-pad", "1.3.0", replay);
    expect(Array.isArray(vulns)).toBe(true);
  });

  it("posts the npm ecosystem query", async () => {
    const calls: { url: string; body?: string }[] = [];
    const fake: FetchJson = async (url, init) => {
      calls.push({ url, body: init?.body });
      return { status: 200, body: { vulns: [{ id: "GHSA-x" }] } };
    };
    expect(await queryOsv("a", "1.0.0", fake)).toEqual([{ id: "GHSA-x" }]);
    expect(calls[0]?.url).toBe("https://api.osv.dev/v1/query");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      package: { name: "a", ecosystem: "npm" },
      version: "1.0.0",
    });
  });

  it("rejects on a server error", async () => {
    const fake: FetchJson = async () => ({ status: 500, body: null });
    await expect(queryOsv("a", "1.0.0", fake)).rejects.toThrow(/500/);
  });

  it("follows next_page_token so later pages are not missed", async () => {
    const tokens: (string | undefined)[] = [];
    const fake: FetchJson = async (_url, init) => {
      const q = JSON.parse(init?.body ?? "{}") as { page_token?: string };
      tokens.push(q.page_token);
      return q.page_token === "p2"
        ? { status: 200, body: { vulns: [{ id: "MAL-2026-1" }] } }
        : { status: 200, body: { vulns: [{ id: "GHSA-1" }], next_page_token: "p2" } };
    };
    expect((await queryOsv("a", "1.0.0", fake)).map((v) => v.id)).toEqual(["GHSA-1", "MAL-2026-1"]);
    expect(tokens).toEqual([undefined, "p2"]);
  });

  it("rejects a malformed answer instead of treating it as clean", async () => {
    const notObject: FetchJson = async () => ({ status: 200, body: null });
    const badVulns: FetchJson = async () => ({ status: 200, body: { vulns: "nope" } });
    await expect(queryOsv("a", "1.0.0", notObject)).rejects.toThrow(/malformed/);
    await expect(queryOsv("a", "1.0.0", badVulns)).rejects.toThrow(/malformed/);
  });

  it("gives up after too many pages", async () => {
    const endless: FetchJson = async () => ({ status: 200, body: { vulns: [], next_page_token: "again" } });
    await expect(queryOsv("a", "1.0.0", endless)).rejects.toThrow(/pages/);
  });
});

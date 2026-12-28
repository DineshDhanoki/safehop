import { describe, expect, it } from "vitest";
import { checkPackage, UsageError } from "../src/fixsafety/check.js";
import { replayFetchJson } from "../src/intel/http.js";
import type { CheckResult, FetchJson, Packument } from "../src/types.js";
import { readFileSync } from "node:fs";

const fetchJson = replayFetchJson("fixtures");
const DEMO_NOW = new Date("2026-12-28T12:00:00Z");
const ids = (r: CheckResult) => r.signals.map((s) => s.id);
const timeOf = (name: string, v: string) => {
  const p = JSON.parse(readFileSync(`fixtures/registry/${name}.json`, "utf8")) as Packument;
  return new Date(p.time[v] ?? "");
};
const after = (d: Date, hours: number) => new Date(d.getTime() + hours * 3_600_000);

describe("checkPackage: replayed incidents", () => {
  it("blocks event-stream@3.3.5, the first release by the new publisher", async () => {
    const r = await checkPackage("event-stream@3.3.5", { fetchJson, now: after(timeOf("event-stream", "3.3.5"), 24) });
    expect(r.verdict).toBe("block");
    expect(ids(r)).toContain("publisher-change");
  });

  it("flags flatmap-stream in event-stream@3.3.6", async () => {
    const r = await checkPackage("event-stream@3.3.6", { fetchJson, now: after(timeOf("event-stream", "3.3.6"), 24) });
    expect(r.verdict).not.toBe("ok");
    expect(ids(r)).toContain("new-dependency");
    expect(r.signals.find((s) => s.id === "new-dependency")?.message).toContain("flatmap-stream");
  });

  it("blocks ua-parser-js@0.7.29 (new preinstall, 2h old)", async () => {
    const r = await checkPackage("ua-parser-js@0.7.29", { fetchJson, now: after(timeOf("ua-parser-js", "0.7.29"), 2) });
    expect(r.verdict).toBe("block");
    expect(ids(r)).toContain("new-install-script");
  });

  it("blocks the axios-style demo (provenance dropped, new dependency, 2h old)", async () => {
    const r = await checkPackage("safehop-demo-axioslike@latest", { fetchJson, now: DEMO_NOW });
    expect(r.verdict).toBe("block");
    expect(ids(r)).toEqual(expect.arrayContaining(["provenance-dropped", "new-dependency", "young-version"]));
    expect(r).toMatchObject({ name: "safehop-demo-axioslike", version: "1.1.1", previous: "1.1.0" });
  });
});

describe("checkPackage: clean and warn", () => {
  it("passes the clean demo", async () => {
    const r = await checkPackage("safehop-demo-clean", { fetchJson, now: DEMO_NOW });
    expect(r.verdict).toBe("ok");
    expect(r.signals.filter((s) => s.level !== "info")).toEqual([]);
  });

  it("warns on the demo that only adds a dependency", async () => {
    const r = await checkPackage("safehop-demo-warn", { fetchJson, now: DEMO_NOW });
    expect(r.verdict).toBe("warn");
    expect(ids(r)).toContain("new-dependency");
  });

  it.each([
    ["react", "latest"],
    ["lodash", "4.17.21"],
  ])("does not block real %s@%s", async (name, range) => {
    const p = JSON.parse(readFileSync(`fixtures/registry/${name}.json`, "utf8")) as Packument;
    const v = p["dist-tags"][range] ?? range;
    const r = await checkPackage(`${name}@${range}`, { fetchJson, now: after(new Date(p.time[v] ?? ""), 90 * 24) });
    expect(r.verdict).not.toBe("block");
  });
});

describe("checkPackage: hard blocks", () => {
  it("blocks a package that does not exist (hallucinated name)", async () => {
    const r = await checkPackage("reactt-dom-xyz", { fetchJson, now: DEMO_NOW });
    expect(r.verdict).toBe("block");
    expect(ids(r)).toEqual(["not-found"]);
  });

  it("blocks a version that was unpublished", async () => {
    const r = await checkPackage("safehop-demo-clean@2.0.1", { fetchJson, now: DEMO_NOW });
    expect(r.verdict).toBe("block");
    expect(ids(r)).toEqual(["unpublished"]);
  });

  it("blocks known malware", async () => {
    const r = await checkPackage("safehop-demo-malware", { fetchJson, now: DEMO_NOW });
    expect(r.verdict).toBe("block");
    expect(ids(r)).toContain("malware");
  });
});

describe("checkPackage: other inputs", () => {
  it("unknown on network failure", async () => {
    const failing: FetchJson = async () => {
      throw new Error("timeout");
    };
    const r = await checkPackage("left-pad", { fetchJson: failing, now: DEMO_NOW });
    expect(r.verdict).toBe("unknown");
    expect(ids(r)).toEqual(["network"]);
  });

  it("warns on non-registry sources", async () => {
    const r = await checkPackage("github:a/b", { fetchJson, now: DEMO_NOW });
    expect(r.verdict).toBe("warn");
    expect(ids(r)).toEqual(["unverifiable"]);
  });

  it("throws UsageError when no version matches", async () => {
    await expect(checkPackage("left-pad@99.0.0", { fetchJson, now: DEMO_NOW })).rejects.toBeInstanceOf(UsageError);
  });

  it("diffs against the immediate predecessor too, so a hijack right after a release is caught", async () => {
    const p: Packument = {
      name: "fresh", "dist-tags": { latest: "1.0.1" },
      versions: {
        "1.0.0": { name: "fresh", version: "1.0.0", _npmUser: { name: "owner" } },
        "1.0.1": { name: "fresh", version: "1.0.1", _npmUser: { name: "intruder" } },
      },
      time: { created: "2025-01-01T00:00:00Z", "1.0.0": "2026-12-28T08:00:00Z", "1.0.1": "2026-12-28T09:00:00Z" },
    };
    const single: FetchJson = async (url) =>
      url.includes("osv") ? { status: 200, body: {} } : { status: 200, body: p };
    const r = await checkPackage("fresh", { fetchJson: single, now: DEMO_NOW });
    expect(r.verdict).toBe("block");
    expect(ids(r)).toContain("publisher-change");
  });
});

describe("checkPackage resolution ambiguity and input hygiene", () => {
  it("checks the version npm picks when engines.npm rules out latest, and reports the worst", async () => {
    const r = await checkPackage("safehop-demo-engines", { fetchJson, now: DEMO_NOW });
    expect(r.version).toBe("1.0.1");
    expect(r.verdict).toBe("block");
    expect(r.signals.map((s) => s.id)).toContain("new-install-script");
  });

  it("sanitises the echoed input of an unverifiable spec", async () => {
    const r = await checkPackage("github:a/b\u001b[2J\n\u202e", { fetchJson, now: DEMO_NOW });
    expect(r.input).not.toMatch(/[\u0000-\u001f\u202e]/);
  });

  it("caps the versions it checks and refuses to call an over-ambiguous package ok", async () => {
    const versions: Packument["versions"] = {};
    const time: Record<string, string> = { created: "2024-01-01T00:00:00Z" };
    for (let i = 0; i < 12; i++) {
      const ver = `1.${i}.0`;
      versions[ver] = { name: "amb", version: ver, engines: { npm: `>=${i}` } };
      time[ver] = "2024-01-01T00:00:00Z";
    }
    const packument: Packument = { name: "amb", "dist-tags": { latest: "1.11.0" }, versions, time };
    let osvCalls = 0;
    const fake: FetchJson = async (url) => {
      if (url.includes("osv")) {
        osvCalls++;
        return { status: 200, body: {} };
      }
      return { status: 200, body: packument };
    };
    const r = await checkPackage("amb@^1.0.0", { fetchJson: fake, now: DEMO_NOW });
    expect(osvCalls).toBeLessThanOrEqual(5);
    expect(r.verdict).toBe("unknown");
    expect(r.signals.map((s) => s.message).join(" ")).toMatch(/versions/);
  });
});

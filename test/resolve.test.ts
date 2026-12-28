import { describe, expect, it } from "vitest";
import { immediatePrevious, previousVersion, resolveCandidates, resolveVersion } from "../src/fixsafety/resolve.js";
import type { Packument } from "../src/types.js";

const v = (version: string) => ({ name: "demo", version });
const p: Packument = {
  name: "demo",
  "dist-tags": { latest: "1.2.0", next: "1.2.0-beta.1" },
  versions: { "1.0.0": v("1.0.0"), "1.1.0": v("1.1.0"), "1.2.0-beta.1": v("1.2.0-beta.1"), "1.2.0": v("1.2.0") },
  time: {
    created: "2026-01-01T00:00:00Z",
    "1.0.0": "2026-01-01T00:00:00Z",
    "1.1.0": "2026-02-01T00:00:00Z",
    "1.2.0-beta.1": "2026-03-01T00:00:00Z",
    "1.2.0": "2026-04-01T00:00:00Z",
    "1.2.1": "2026-05-01T00:00:00Z",
  },
};

describe("resolveVersion", () => {
  it("resolves dist-tags", () => {
    expect(resolveVersion(p, "latest")).toEqual({ version: "1.2.0" });
    expect(resolveVersion(p, "next")).toEqual({ version: "1.2.0-beta.1" });
  });

  it("resolves a range to the highest satisfying version", () => {
    expect(resolveVersion(p, "^1.0.0")).toEqual({ version: "1.2.0" });
  });

  it("prefers the latest tag when it satisfies the range, like npm does", () => {
    const q: Packument = { ...p, versions: { ...p.versions, "1.3.0": v("1.3.0") }, time: { ...p.time, "1.3.0": "2026-06-01T00:00:00Z" } };
    expect(resolveVersion(q, "^1.0.0")).toEqual({ version: "1.2.0" });
    expect(resolveVersion(q, "^1.3.0")).toEqual({ version: "1.3.0" });
  });

  it("skips a deprecated latest and deprecated range matches, like npm", () => {
    const q: Packument = {
      ...p,
      "dist-tags": { latest: "1.2.0" },
      versions: { ...p.versions, "1.2.0": { ...v("1.2.0"), deprecated: "broken" }, "1.3.0": v("1.3.0"), "1.4.0": { ...v("1.4.0"), deprecated: "x" } },
    };
    expect(resolveVersion(q, "^1.0.0")).toEqual({ version: "1.3.0" });
    expect(resolveVersion(q, "^1.4.0")).toEqual({ version: "1.4.0" });
  });

  it("prefers versions whose engines.node fits the running Node, like npm", () => {
    const q: Packument = {
      ...p,
      "dist-tags": { latest: "1.3.0" },
      versions: { ...p.versions, "1.3.0": { ...v("1.3.0"), engines: { node: ">=99" } } },
    };
    expect(resolveVersion(q, "^1.0.0", "22.0.0")).toEqual({ version: "1.2.0" });
    expect(resolveVersion(q, "^1.0.0", "99.1.0")).toEqual({ version: "1.3.0" });
  });

  it("treats an invalid engines.node range as incompatible, like npm", () => {
    const q: Packument = { ...p, "dist-tags": { latest: "1.3.0" }, versions: { ...p.versions, "1.3.0": { ...v("1.3.0"), engines: { node: "not a range" } } } };
    expect(resolveVersion(q, "^1.0.0", "22.0.0")).toEqual({ version: "1.2.0" });
  });

  it("matches a prerelease Node against engines.node with includePrerelease, like npm", () => {
    const q: Packument = { ...p, "dist-tags": { latest: "1.3.0" }, versions: { ...p.versions, "1.3.0": { ...v("1.3.0"), engines: { node: ">=22" } } } };
    expect(resolveVersion(q, "^1.0.0", "23.0.0-nightly")).toEqual({ version: "1.3.0" });
  });

  it("takes a prerelease latest for range *, like npm", () => {
    const q: Packument = { ...p, "dist-tags": { latest: "2.0.0-rc.1" }, versions: { ...p.versions, "2.0.0-rc.1": v("2.0.0-rc.1") } };
    expect(resolveVersion(q, "*")).toEqual({ version: "2.0.0-rc.1" });
  });

  it("returns both versions npm could pick when engines.npm decides, since the npm version is unknown", () => {
    const q: Packument = { ...p, "dist-tags": { latest: "1.3.0" }, versions: { ...p.versions, "1.3.0": { ...v("1.3.0"), engines: { npm: ">=99" } } } };
    expect(resolveCandidates(q, "^1.0.0", "22.0.0")).toEqual([{ version: "1.3.0" }, { version: "1.2.0" }]);
    expect(resolveCandidates(p, "^1.0.0", "22.0.0")).toEqual([{ version: "1.2.0" }]);
    expect(resolveCandidates(p, "9.9.9", "22.0.0")).toEqual([]);
  });

  it("finds every pick when versions declare different engines.npm ranges", () => {
    const q: Packument = {
      ...p,
      versions: { ...p.versions, "1.3.0": { ...v("1.3.0"), engines: { npm: ">=10 <11" } }, "1.4.0": { ...v("1.4.0"), engines: { npm: ">=11" } } },
    };
    const got = resolveCandidates(q, "^1.3.0", "22.0.0");
    expect(got).toHaveLength(2);
    expect(got).toEqual(expect.arrayContaining([{ version: "1.3.0" }, { version: "1.4.0" }]));
  });

  it("adds the latest tag for a bare name, which pnpm, yarn and bun install even when npm skips it", () => {
    const q: Packument = { ...p, "dist-tags": { latest: "1.3.0" }, versions: { ...p.versions, "1.3.0": { ...v("1.3.0"), deprecated: "pwned" } } };
    expect(resolveCandidates(q, "*", "22.0.0")).toEqual(expect.arrayContaining([{ version: "1.2.0" }, { version: "1.3.0" }]));
    expect(resolveCandidates(q, "^2.0.0", "22.0.0")).toEqual([]);
  });

  it("adds latest and the highest match for any range, which other package managers may pick", () => {
    const q: Packument = {
      ...p,
      "dist-tags": { latest: "1.3.0" },
      versions: { ...p.versions, "1.3.0": { ...v("1.3.0"), deprecated: "pwned" }, "1.4.0": { ...v("1.4.0"), deprecated: "old" } },
    };
    const got = resolveCandidates(q, "^1.0.0", "22.0.0");
    expect(got).toEqual(expect.arrayContaining([{ version: "1.2.0" }, { version: "1.3.0" }, { version: "1.4.0" }]));
  });

  it("adds the highest live match regardless of engines", () => {
    const q: Packument = {
      ...p,
      "dist-tags": { latest: "1.0.0" },
      versions: { ...p.versions, "1.5.0": { ...v("1.5.0"), deprecated: "old" }, "1.4.0": { ...v("1.4.0"), engines: { node: ">=99" } } },
    };
    expect(resolveCandidates(q, "^1.1.0", "22.0.0")).toEqual(expect.arrayContaining([{ version: "1.4.0" }]));
  });

  it("puts latest and the highest matches ahead of engines.npm alternatives", () => {
    const versions: Packument["versions"] = {};
    for (let i = 0; i < 10; i++) versions[`1.${i}.0`] = { ...v(`1.${i}.0`), engines: { npm: `>=${i}` } };
    versions["1.10.0"] = v("1.10.0");
    const q: Packument = { ...p, "dist-tags": { latest: "1.0.0" }, versions };
    expect(resolveCandidates(q, "^1.1.0", "22.0.0").slice(0, 2)).toEqual(expect.arrayContaining([{ version: "1.10.0" }]));
  });

  it("stays a single pick when latest fits and has no engines.npm", () => {
    expect(resolveCandidates(p, "*", "22.0.0")).toEqual([{ version: "1.2.0" }]);
  });

  it("resolves an exact version", () => {
    expect(resolveVersion(p, "1.1.0")).toEqual({ version: "1.1.0" });
  });

  it("detects a version that was unpublished", () => {
    expect(resolveVersion(p, "1.2.1")).toEqual({ unpublished: "1.2.1" });
  });

  it("returns null when nothing matches", () => {
    expect(resolveVersion(p, "9.9.9")).toBeNull();
    expect(resolveVersion(p, "nonsense-tag")).toBeNull();
    expect(resolveVersion(p, "constructor")).toBeNull();
    expect(resolveVersion(p, "toString")).toBeNull();
  });
});

describe("immediatePrevious", () => {
  it("returns the highest lower version regardless of age", () => {
    expect(immediatePrevious(p, "1.2.0")).toBe("1.1.0");
  });
  it("falls back to prereleases when no stable lower version exists", () => {
    const q: Packument = { name: "demo", "dist-tags": {}, versions: { "1.0.0-beta.1": v("1.0.0-beta.1"), "1.0.0": v("1.0.0") }, time: {} };
    expect(immediatePrevious(q, "1.0.0")).toBe("1.0.0-beta.1");
  });
  it("returns null for the very first version", () => {
    expect(immediatePrevious(p, "1.0.0")).toBeNull();
  });
});

describe("previousVersion", () => {
  it("returns the highest stable version below", () => {
    expect(previousVersion(p, "1.2.0")).toBe("1.1.0");
  });

  it("returns null for the first version", () => {
    expect(previousVersion(p, "1.0.0")).toBeNull();
  });

  it("compares a prerelease against earlier stable versions", () => {
    expect(previousVersion(p, "1.2.0-beta.1")).toBe("1.1.0");
  });

  it("skips versions published shortly before the target, so back-to-back bad releases cannot become the baseline", () => {
    const q: Packument = {
      name: "demo",
      "dist-tags": { latest: "2.0.2" },
      versions: { "2.0.0": v("2.0.0"), "2.0.1": v("2.0.1"), "2.0.2": v("2.0.2") },
      time: { "2.0.0": "2026-01-01T00:00:00Z", "2.0.1": "2026-12-27T10:00:00Z", "2.0.2": "2026-12-27T11:00:00Z" },
    };
    expect(previousVersion(q, "2.0.2")).toBe("2.0.0");
  });

  it("returns null when no earlier version is established", () => {
    const q: Packument = {
      name: "demo",
      "dist-tags": {},
      versions: { "1.0.0": v("1.0.0"), "1.0.1": v("1.0.1") },
      time: { "1.0.0": "2026-12-27T10:00:00Z", "1.0.1": "2026-12-27T11:00:00Z" },
    };
    expect(previousVersion(q, "1.0.1")).toBeNull();
  });
});

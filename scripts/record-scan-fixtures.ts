// Usage: npx tsx scripts/record-scan-fixtures.ts <lockfile>
// Runs the live intel for every scannable package in a lockfile and records what `safehop scan` replays:
// OSV answers and advisory records, the KEV entries and EPSS scores for the CVEs found, and trimmed packuments
// for each fix version (the fix plus the 5 versions before it, merged into any existing fixture).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { noCache } from "../src/intel/cache.js";
import { EPSS_URL, getEpss } from "../src/intel/epss.js";
import { fixtureName, OSV_VULN, realFetchJson } from "../src/intel/http.js";
import { KEV_URL } from "../src/intel/kev.js";
import { getOsvRecords, queryOsvBatch } from "../src/intel/osv.js";
import { readLockfile } from "../src/lockfile/read.js";
import { buildFindings } from "../src/rank/score.js";
import { recordPackage } from "./fixture-lib.js";

const [lockfile] = process.argv.slice(2);
if (!lockfile) throw new Error("usage: record-scan-fixtures <lockfile>");
const save = (path: string, value: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
};

const { packages } = readLockfile(".", lockfile);
const refs = await queryOsvBatch(packages, realFetchJson);
const records = await getOsvRecords(refs.flat(), realFetchJson, noCache);

for (const id of records.keys()) {
  const res = await realFetchJson(`${OSV_VULN}${id}`);
  if (res.status !== 200) throw new Error(`OSV returned ${res.status} for ${id}`);
  save(`fixtures/osv-vulns/${id}.json`, res.body);
}
packages.forEach((p, i) => {
  const ids = refs[i] ?? [];
  if (ids.length === 0) return;
  const vulns = ids.map((r) => ({ id: r.id, ...(records.get(r.id)?.summary && { summary: records.get(r.id)?.summary }) }));
  save(`fixtures/osv/${fixtureName(p.name)}@${p.version}.json`, { vulns });
});

const cves = [...new Set([...records.values()].flatMap((r) => [r.id, ...r.aliases]).filter((id) => id.startsWith("CVE-")))];
const kevRes = await realFetchJson(KEV_URL);
const feed = kevRes.body as { vulnerabilities: { cveID: string }[] } & Record<string, unknown>;
const old = existsSync("fixtures/kev.json") ? (JSON.parse(readFileSync("fixtures/kev.json", "utf8")) as typeof feed) : { ...feed, vulnerabilities: [] };
const kevIds = new Set(old.vulnerabilities.map((v) => v.cveID));
const added = feed.vulnerabilities.filter((v) => cves.includes(v.cveID) && !kevIds.has(v.cveID));
const vulnerabilities = [...old.vulnerabilities, ...added];
save("fixtures/kev.json", { title: feed.title, catalogVersion: feed.catalogVersion, dateReleased: feed.dateReleased, count: vulnerabilities.length, vulnerabilities });

const epss = (await getEpss(cves, realFetchJson, noCache)).scores ?? new Map<string, number>();
for (const cve of epss.keys()) {
  const res = await realFetchJson(`${EPSS_URL}?cve=${cve}`);
  save(`fixtures/epss/${cve}.json`, res.body);
}

const findings = buildFindings(packages, refs.map((list) => list.map((r) => records.get(r.id)).filter((r) => r !== undefined)), new Set(added.map((v) => v.cveID)), epss);
for (const f of findings) {
  if (f.fix === null) continue;
  const fix = f.fix;
  const kept = await recordPackage(
    f.name,
    (all) => {
      const before = all.filter((v) => semver.valid(v) && !semver.prerelease(v) && semver.lt(v, fix)).sort(semver.compare).slice(-5);
      return [...before, fix];
    },
    true,
  );
  console.log(`packument ${f.name}: ${kept.join(", ")}`);
}
console.log(`recorded ${packages.length} packages, ${records.size} advisories, ${added.length} new KEV entries, ${epss.size} EPSS scores`);

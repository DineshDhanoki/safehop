// Usage: npx tsx scripts/record-fixture.ts <name> [versions...]
// Fetches the live packument, keeps only the fields Safehop reads, and records OSV answers.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureName, realFetchJson } from "../src/intel/http.js";
import { queryOsv } from "../src/intel/osv.js";
import { getPackument } from "../src/intel/registry.js";
import type { Packument } from "../src/types.js";

const [name, ...wanted] = process.argv.slice(2);
if (!name) throw new Error("usage: record-fixture <name> [versions...]");

const full = await getPackument(name, realFetchJson);
if (!full) throw new Error(`${name} not found on npm`);

const all = Object.keys(full.versions);
const keep = wanted.length ? wanted : all.slice(-6);
const versions: Packument["versions"] = {};
for (const v of keep) {
  const src = full.versions[v];
  if (!src) throw new Error(`${name}@${v} not in packument`);
  versions[v] = {
    name: src.name,
    version: src.version,
    ...(src.scripts && { scripts: src.scripts }),
    ...(src.dependencies && { dependencies: src.dependencies }),
    ...(src.optionalDependencies && { optionalDependencies: src.optionalDependencies }),
    ...(src.peerDependencies && { peerDependencies: src.peerDependencies }),
    ...(src.peerDependenciesMeta && { peerDependenciesMeta: src.peerDependenciesMeta }),
    ...(src._npmUser && { _npmUser: { name: src._npmUser.name } }),
    ...(src.deprecated && { deprecated: src.deprecated }),
    ...((src.engines?.node || src.engines?.npm) && {
      engines: { ...(src.engines.node && { node: src.engines.node }), ...(src.engines.npm && { npm: src.engines.npm }) },
    }),
    dist: {
      ...(src.dist?.unpackedSize !== undefined && { unpackedSize: src.dist.unpackedSize }),
      ...(src.dist?.attestations !== undefined && { attestations: src.dist.attestations }),
    },
  };
}
const trimmed: Packument = { name: full.name, "dist-tags": full["dist-tags"], versions, time: full.time };

mkdirSync("fixtures/registry", { recursive: true });
mkdirSync("fixtures/osv", { recursive: true });
writeFileSync(join("fixtures/registry", `${fixtureName(name)}.json`), JSON.stringify(trimmed, null, 2) + "\n");
for (const v of keep) {
  const vulns = await queryOsv(name, v, realFetchJson);
  writeFileSync(join("fixtures/osv", `${fixtureName(name)}@${v}.json`), JSON.stringify({ vulns }, null, 2) + "\n");
}
console.log(`recorded ${name}: ${keep.join(", ")}`);

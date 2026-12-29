// Shared by the fixture recorders: trims live packuments to the fields Safehop reads and writes them.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureName, realFetchJson } from "../src/intel/http.js";
import { queryOsv } from "../src/intel/osv.js";
import { getPackument } from "../src/intel/registry.js";
import type { Packument, PackumentVersion } from "../src/types.js";

export function trimVersion(src: PackumentVersion): PackumentVersion {
  return {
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

/**
 * Records the live packument trimmed to `keep` (default: the last 6 versions) and the OSV answer for each kept version.
 * With merge, versions and times already in the fixture win, so reconstructed versions are never overwritten.
 */
export async function recordPackage(name: string, keep: string[] | ((all: string[]) => string[]), merge = false): Promise<string[]> {
  const full = await getPackument(name, realFetchJson);
  if (!full) throw new Error(`${name} not found on npm`);
  const all = Object.keys(full.versions);
  const kept = typeof keep === "function" ? keep(all) : keep.length ? keep : all.slice(-6);
  const versions: Packument["versions"] = {};
  for (const v of kept) {
    const src = full.versions[v];
    if (!src) throw new Error(`${name}@${v} not in packument`);
    versions[v] = trimVersion(src);
  }
  let trimmed: Packument = { name: full.name, "dist-tags": full["dist-tags"], versions, time: full.time };
  const file = join("fixtures/registry", `${fixtureName(name)}.json`);
  if (merge && existsSync(file)) {
    const old = JSON.parse(readFileSync(file, "utf8")) as Packument;
    trimmed = { ...trimmed, versions: { ...versions, ...old.versions }, time: { ...full.time, ...old.time } };
  }
  mkdirSync("fixtures/registry", { recursive: true });
  mkdirSync("fixtures/osv", { recursive: true });
  writeFileSync(file, JSON.stringify(trimmed, null, 2) + "\n");
  for (const v of kept) {
    const vulns = await queryOsv(name, v, realFetchJson);
    writeFileSync(join("fixtures/osv", `${fixtureName(name)}@${v}.json`), JSON.stringify({ vulns }, null, 2) + "\n");
  }
  return kept;
}

# Safehop scan and rank Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `safehop scan` reads an npm or pnpm lockfile, looks every installed version up in OSV, ranks findings (malware > KEV > high EPSS > severity, pushed down for dev-only and deep packages), shows the 3 that matter plus every malware/KEV finding, and runs fix-safety `check` on each shown fix.

**Architecture:** Pure stages over typed data: `readLockfile` → `InstalledPackage[]` → OSV batch + records (disk cache) → KEV + EPSS → `buildFindings` (group, fix version, rank) → fix check → report. All network goes through the existing `FetchJson`, so tests replay recorded responses from `fixtures/`.

**Tech Stack:** TypeScript ESM (NodeNext, strict), Node >= 22, vitest, semver, zod, `yaml` (new, pinned, zero dependencies).

**Spec:** `docs/superpowers/specs/2026-12-29-safehop-scan-and-rank-design.md`

## Global Constraints

- TypeScript ESM, Node >= 22, Apache-2.0. Conventional commits ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Exactly one new dependency: `yaml`, pinned to an exact version (`npm view yaml version` at Task 2; 2.9.1 on 2026-12-29). Install with `npm i --save-exact --ignore-scripts`.
- No telemetry. Never run install scripts or project code. Safehop never writes to the scanned project.
- Integration tests on recorded real responses; no mocks of our own code.
- All output strings that come from lockfiles, OSV, KEV, EPSS or the registry pass through `clean()` (`src/fixsafety/signals.ts`).
- Exit codes: 0 = no malware or KEV finding; 1 = any malware or KEV finding, or any finding with `--strict`; 2 = scan could not complete or usage error.
- Sources string for EPSS (exact): `EPSS scores from FIRST.org (https://www.first.org/epss)`.
- Notes (exact): `KEV unavailable: exploited bugs may be ranked too low` and `EPSS unavailable: exploit likelihood not used in ranking`.
- Run commands from `D:\Safehop` with `TEMP=D:/tmp TMP=D:/tmp`.

## Review Focus

1. A monorepo lockfile with thousands of packages and many workspaces: the walk is iterative (no recursion depth limit) and finishes in well under the 30 s budget. Test in Task 1 (5,000-package synthetic lockfile parses in < 2 s).
2. A lockfile saved with a UTF-8 BOM and CRLF line endings parses the same as a clean one. Tests in Tasks 1 and 2.
3. An OSV record whose `affected` lists several packages (lodash advisory also lists lodash-es, lodash.template): the fix version comes only from the entry for the scanned package. Test in Task 4.
4. A corrupt or unwritable cache directory never breaks a scan: a bad file is a cache miss, a failed write is ignored. Test in Task 3.
5. Hostile lockfile content (names with terminal escapes, `../` in names, non-semver versions): never sent to OSV, never used as a file path, shown only cleaned, and listed in `skipped`. Tests in Tasks 1 and 5.

---

### Task 1: npm lockfile reader

**Files:**
- Create: `src/lockfile/types.ts`, `src/lockfile/npm.ts`
- Test: `test/lockfile-npm.test.ts`, fixtures under `test/lockfiles/npm/`

**Interfaces:**
- Produces (`src/lockfile/types.ts`):
  ```ts
  export interface InstalledPackage { name: string; version: string; direct: boolean; devOnly: boolean; depth: number; path: string[] }
  export interface SkippedPackage { name: string; reason: string }
  export interface LockfileResult { kind: "npm" | "pnpm"; file: string; lockfileVersion: string; packages: InstalledPackage[]; skipped: SkippedPackage[] }
  export class LockfileError extends Error {}
  export const MAX_LOCKFILE_BYTES = 50 * 1024 * 1024;
  export function isScannable(name: string, version: string): boolean // npm name rule (letters any case, digits, -._~, optional @scope/), length <= 214, semver.valid(version)
  ```
- Produces (`src/lockfile/npm.ts`): `parseNpmLock(text: string, file: string): LockfileResult`

Rules (from the spec):
- Accept `lockfileVersion` 2 and 3; 1 or missing → `LockfileError("package-lock.json lockfileVersion 1 is not supported: run npm install with npm 7 or newer to upgrade it")`. Strip a leading BOM before `JSON.parse`; invalid JSON → `LockfileError`.
- Importers: key `""` plus every key without a `node_modules/` segment (workspace folders). Direct deps: an importer's `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`.
- Resolve a dependency `n` from location `L` like Node: `L/node_modules/n`, then each ancestor location (`node_modules/a/node_modules/b` → `node_modules/a` → `""`; a workspace folder's ancestor is `""`). Breadth-first, iterative, so `depth` is the shortest path and `path` one shortest path of names. A location never reached falls back to `path` = names from its key, `depth` = path length, `direct` = false.
- `name` = entry `name` field if present (aliases), else last key segment. `devOnly` = entry `dev === true` (npm's own flag; `devOptional` is not dev-only).
- Skipped (with reason): `link: true` → `"workspace link"`; `resolved` starting `git` or containing `://github.com`-style git URL with `#` → `"git"`; `resolved` starting `file:` → `"local"`; `resolved` URL host not `registry.npmjs.org` → `"private registry"`; `!isScannable` → `"invalid name or version"`. Entries without `resolved` (bundled) are kept if scannable.
- Dedupe by `name@version`: keep `direct` if any copy is direct, `devOnly` only if every copy is dev-only, the smallest `depth` and its `path`.

- [ ] **Step 1: Write the failing tests** in `test/lockfile-npm.test.ts`, using small hand-written lockfiles in `test/lockfiles/npm/` plus one real lockfile generated in `D:/tmp/gen-npm` with `npm install --package-lock-only --ignore-scripts` for `{"dependencies":{"debug":"4.3.4","my-ms":"npm:ms@2.0.0"},"devDependencies":{"minimist":"1.2.5"}}` (copy to `test/lockfiles/npm/real-v3.json`):

```ts
it("reads a real npm 10 lockfile", () => {
  const r = parseNpmLock(read("real-v3.json"), "package-lock.json");
  expect(r.kind).toBe("npm"); expect(r.lockfileVersion).toBe("3");
  expect(pkg(r, "debug@4.3.4")).toMatchObject({ direct: true, devOnly: false, depth: 1, path: ["debug"] });
  expect(pkg(r, "ms@2.1.2")).toMatchObject({ direct: false, depth: 2, path: ["debug", "ms"] });
  expect(pkg(r, "ms@2.0.0")).toMatchObject({ direct: true });          // alias my-ms → real name ms
  expect(pkg(r, "minimist@1.2.5")).toMatchObject({ devOnly: true, direct: true });
});
it("resolves nested node_modules before hoisted copies", ...)       // a@1 → b@2 nested under a; root has b@1 → pkg b@2 path ["a","b"]
it("treats workspace folders as importers and skips their links", ...) // skipped contains { name: "app", reason: "workspace link" }
it("skips git, local and private-registry packages", ...)            // reasons "git", "local", "private registry"
it("skips names and versions that cannot be sent to OSV", ...)      // name "\u001b[31mevil", "../x", version "latest" → reason "invalid name or version"
it("keeps the best copy when a package appears twice", ...)          // dev copy + prod copy → devOnly false, smallest depth
it("rejects lockfileVersion 1 with an upgrade hint", ...)           // toThrow(/lockfileVersion 1 is not supported/)
it("parses a BOM + CRLF lockfile like a clean one", ...)            // toEqual(parse of the clean text)
it("walks a 5,000-package lockfile in under 2 s", ...)               // synthetic chain + fan-out built in the test; depth of last = 5000 is fine
```

- [ ] **Step 2: Run to verify failure**
Run: `npx vitest run test/lockfile-npm.test.ts`
Expected: FAIL, cannot find module `../src/lockfile/npm.js`.

- [ ] **Step 3: Implement** `src/lockfile/types.ts` and `parseNpmLock` per the rules above.

- [ ] **Step 4: Run to verify pass**
Run: `npx vitest run test/lockfile-npm.test.ts && npx tsc --noEmit`
Expected: all pass, typecheck clean.

- [ ] **Step 5: Commit**
`git add src/lockfile test/lockfile-npm.test.ts test/lockfiles/npm && git commit -m "feat(scan): read npm package-lock v2/v3"`

---

### Task 2: pnpm lockfile reader and lockfile detection

**Files:**
- Create: `src/lockfile/pnpm.ts`, `src/lockfile/read.ts`
- Modify: `package.json`, `package-lock.json` (add `yaml`)
- Test: `test/lockfile-pnpm.test.ts`, `test/lockfile-read.test.ts`, fixtures under `test/lockfiles/pnpm/`

**Interfaces:**
- Consumes: Task 1 types, `isScannable`, `LockfileError`, `MAX_LOCKFILE_BYTES`.
- Produces: `parsePnpmLock(text: string, file: string): LockfileResult`; `readLockfile(dir: string, lockfile?: string): LockfileResult` (reads the file, enforces `MAX_LOCKFILE_BYTES`, dispatches on file name).

Rules:
- `parseAllDocuments` from `yaml`; any document error → `LockfileError`. Use the **last** document. `lockfileVersion` matching `/^6\./` or `/^9\./` (string or number) is supported; anything else → `LockfileError("pnpm lockfileVersion <v> is not supported")`.
- Importers: `importers` map; if absent (single-project v6), the top-level `dependencies`/`devDependencies`/`optionalDependencies` form importer `.`. Entry value is `{ specifier, version }` (or a bare version string in v6).
- Graph: v9 nodes are `snapshots` keys (`name@version(peer)…`); v6 nodes are `packages` keys with a leading `/`. A reference `depName: value` resolves to: value starting with a digit → `depName@value`; starting with `link:`, `file:`, `http:`, `https:`, `git` → skipped (`"workspace link"` for `link:`, `"local"` for `file:`, `"git or tarball"` otherwise); else an alias, node key = value (strip leading `/` in v6).
- `name@version` of a node = key with trailing `(…)` groups removed (groups can nest), split at the last `@` that is not position 0. A node whose `packages` entry has a `resolution` with `type` or `tarball` → skipped `"git or tarball"` / `"local"` (`type: directory`).
- Breadth-first from each importer's prod deps (`dependencies`, `optionalDependencies`) and dev deps (`devDependencies`); `devOnly` = not reachable from any prod root. `depth`/`path` as in Task 1; dedupe the same way.

- [ ] **Step 1: Generate real lockfiles** in `D:/tmp/gen-pnpm{8,10,11}` for the same `package.json` as Task 1 plus `"react-dom": "18.2.0"` (peer suffix) — `npx --yes pnpm@8.15.9 install --lockfile-only --ignore-scripts`, `pnpm install --lockfile-only --ignore-scripts` (local 10.32.1), and pnpm 11 with `"devEngines": {"packageManager": {"name": "pnpm", "version": "11.x"}}` so it writes a boot document. Copy to `test/lockfiles/pnpm/v6.yaml`, `v9.yaml`, `v9-two-docs.yaml`. Record the commands in `test/lockfiles/README.md`. If a pnpm version cannot produce its file, hand-write it from https://pnpm.io/lockfile-format and ledger a ruling.

- [ ] **Step 2: Write the failing tests**

```ts
it.each(["v6.yaml", "v9.yaml", "v9-two-docs.yaml"])("reads %s", (f) => {
  const r = parsePnpmLock(read(f), "pnpm-lock.yaml");
  expect(pkg(r, "debug@4.3.4")).toMatchObject({ direct: true, devOnly: false, depth: 1 });
  expect(pkg(r, "ms@2.1.2")).toMatchObject({ depth: 2, path: ["debug", "ms"] });
  expect(pkg(r, "ms@2.0.0")).toMatchObject({ direct: true });            // alias
  expect(pkg(r, "minimist@1.2.5")).toMatchObject({ devOnly: true });
  expect(pkg(r, "react@18.2.0")).toBeDefined();                          // reached through a peer-suffixed key
});
it("ignores the boot document's config dependencies", ...)            // no package from document 1 in r.packages
it("strips nested peer groups from snapshot keys", ...)                 // "@x/a@1.0.0(b@2.0.0(c@3.0.0))" → name "@x/a", version "1.0.0"
it("skips link:, file: and tarball dependencies with reasons", ...)
it("marks a package dev-only only when no prod path reaches it", ...)
it("rejects an unsupported lockfileVersion", ...)                      // '5.4' → toThrow(/not supported/)
it("parses a BOM + CRLF lockfile like a clean one", ...)
// test/lockfile-read.test.ts
it("finds the single lockfile in a directory", ...)                     // tmp dir with only pnpm-lock.yaml → kind "pnpm"
it("refuses two lockfiles and names them", ...)                          // toThrow(/package-lock.json.*pnpm-lock.yaml|use --lockfile/)
it("says yarn and bun are not supported yet", ...)                       // only yarn.lock → toThrow(/yarn.lock is not supported yet/)
it("uses --lockfile when given", ...)
it("refuses a lockfile over 50 MB", ...)                                 // sparse file via fs.truncateSync
it("reports a missing lockfile", ...)                                    // toThrow(/no lockfile found/)
```

- [ ] **Step 3: Run to verify failure** — `npx vitest run test/lockfile-pnpm.test.ts test/lockfile-read.test.ts` → FAIL, module not found.

- [ ] **Step 4: Add `yaml`** (`npm i --save-exact --ignore-scripts yaml@<exact>`), implement `parsePnpmLock` and `readLockfile`. Lookup order in a directory: `npm-shrinkwrap.json`, `package-lock.json`, `pnpm-lock.yaml`.

- [ ] **Step 5: Run to verify pass** — same command plus `npx tsc --noEmit` → pass.

- [ ] **Step 6: Commit** — `feat(scan): read pnpm-lock.yaml v6/v9 and find the project lockfile`

---

### Task 3: Intel — disk cache, OSV batch and records, KEV, EPSS

**Files:**
- Create: `src/intel/cache.ts`, `src/intel/kev.ts`, `src/intel/epss.ts`
- Modify: `src/intel/osv.ts`, `src/intel/http.ts` (constants + replay routes)
- Test: `test/intel-scan.test.ts`, fixtures `fixtures/osv-vulns/`, `fixtures/kev.json`, `fixtures/epss/`

**Interfaces:**
- Produces (`cache.ts`): `interface Cache { get(key: string, maxAgeMs?: number): unknown; set(key: string, value: unknown): void }`; `diskCache(dir: string, now: () => Date): Cache` (file name = sha256(key) hex + `.json`, content `{ savedAt, value }`, atomic write via temp file + rename; unreadable/corrupt → `undefined`; write errors ignored); `noCache: Cache`; `defaultCacheDir(env: Record<string, string | undefined>): string` (`SAFEHOP_CACHE_DIR`, else `%LOCALAPPDATA%\safehop\cache` on win32, else `$XDG_CACHE_HOME/safehop`, else `~/.cache/safehop`).
- Produces (`osv.ts`):
  ```ts
  export const OSV_BATCH_SIZE = 500;
  export type Severity = "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | "UNKNOWN";
  export interface OsvRef { id: string; modified: string }
  export interface OsvRange { type: string; events: Record<string, string>[] }
  export interface OsvRecord { id: string; summary?: string; aliases: string[]; severity: Severity; withdrawn: boolean; affected: { name: string; ranges: OsvRange[] }[] }
  export function queryOsvBatch(pkgs: { name: string; version: string }[], fetchJson: FetchJson): Promise<OsvRef[][]> // aligned with input; per-query next_page_token followed; non-200 or malformed → throw
  export function getOsvRecords(refs: OsvRef[], fetchJson: FetchJson, cache: Cache): Promise<Map<string, OsvRecord>> // unique ids, 8 concurrent, id must match /^[A-Za-z0-9:_.-]+$/ (else throw), cache key `osv:${id}:${modified}` (no max age), one retry then throw; withdrawn records are returned with withdrawn: true
  ```
  Severity = `database_specific.severity` uppercased, `MEDIUM` → `MODERATE`, missing/other → `UNKNOWN`. Only npm-ecosystem `affected` entries are kept.
- Produces (`kev.ts`): `KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json"`; `getKev(fetchJson, cache): Promise<Set<string> | null>` — fresh cache (24 h) → use; else fetch; on failure use stale cache; else `null`.
- Produces (`epss.ts`): `EPSS_URL = "https://api.first.org/data/v1/epss"`; `getEpss(cves: string[], fetchJson, cache): Promise<Map<string, number> | null>` — per-CVE cache 24 h; uncached CVEs fetched in batches whose `cve=` value stays ≤ 2,000 chars; `epss` parsed from string; failure with nothing cached → `null`; failure with some cached → the cached subset.
- Replay routes added to `replayFetchJson`: `OSV_QUERYBATCH` → each query answered from `fixtures/osv/<name>@<version>.json` (missing → no vulns; `modified` = `"fixture"`); `OSV_VULN + id` → `fixtures/osv-vulns/<id>.json` (missing → 404); `KEV_URL` → `fixtures/kev.json`; `EPSS_URL?cve=…` → `data` built from `fixtures/epss/<CVE>.json` files that exist.

- [ ] **Step 1: Record intel fixtures** for the tests: `fixtures/osv-vulns/<id>.json` for every advisory in `fixtures/osv/lodash@4.17.20.json` (includes GHSA-35jh-r3h4-6jhm, which lists lodash-es and lodash.template too); `fixtures/osv/flatmap-stream@0.1.1.json` (a `/v1/query` answer) and records for each of its ids (includes MAL-2025-20690); one withdrawn record if OSV has one for npm (else hand-mark a copy and note it in `fixtures/README.md`); `fixtures/kev.json` = KEV feed envelope with the CVE-2025-29927 entry; `fixtures/epss/CVE-2021-23337.json`. Raw responses via `curl`, saved verbatim.

- [ ] **Step 2: Write the failing tests**

```ts
it("batches 1,200 packages into 3 requests and keeps order", ...)        // counting FetchJson wrapper over replay
it("follows next_page_token only for the queries that returned one", ...)
it("throws when OSV is unreachable rather than return a partial answer", ...)
it("fetches each advisory once and serves it from cache after", ...)       // diskCache in a tmp dir; second call makes 0 requests
it("re-fetches an advisory whose modified time changed", ...)
it("rejects an advisory id that is not a plain id", ...)                   // "../../x" → toThrow
it("reads severity, aliases and npm affected entries", ...)                // GHSA-35jh → HIGH, ["CVE-2021-23337"]
it("treats a corrupt cache file as a miss and survives an unwritable cache dir", ...)
it("loads KEV, falls back to stale cache, else returns null", ...)
it("loads EPSS for CVEs in batches under 2,000 characters", ...)          // 300 synthetic CVEs → every request URL's cve param ≤ 2000
it("returns null EPSS when FIRST is down and nothing is cached", ...)
```

- [ ] **Step 3: Run to verify failure** — `npx vitest run test/intel-scan.test.ts` → FAIL, missing exports.
- [ ] **Step 4: Implement** per the interfaces.
- [ ] **Step 5: Run to verify pass** — `npx vitest run test/intel-scan.test.ts test/intel.test.ts && npx tsc --noEmit` → pass (existing intel tests unchanged).
- [ ] **Step 6: Commit** — `feat(scan): OSV batch + cached records, KEV and EPSS`

---

### Task 4: Findings and ranking

**Files:**
- Create: `src/rank/score.ts`
- Test: `test/rank.test.ts`

**Interfaces:**
- Consumes: `InstalledPackage` (Task 1), `OsvRecord`, `Severity` (Task 3).
- Produces:
  ```ts
  export const TOP_N = 3, EPSS_HIGH = 0.1, DEV_PENALTY = 1.5, DEEP_PENALTY = 0.5, DEEP_DEPTH = 3;
  export const SEVERITY_POINTS: Record<Severity, number> = { CRITICAL: 4, HIGH: 3, MODERATE: 2, UNKNOWN: 2, LOW: 1 };
  export type Tier = "malware" | "kev" | "epss" | "other";
  export interface Advisory { id: string; aliases: string[]; severity: Severity; summary?: string; fixed: string | null }
  export interface Finding extends InstalledPackage {
    advisories: Advisory[]; malware: boolean; kev: boolean; epss: number | null; severity: Severity;
    tier: Tier; points: number; fix: string | null; noFix: boolean; rank: number; shown: boolean;
  }
  export function fixedVersion(record: OsvRecord, name: string, version: string): string | null
  export function buildFindings(pkgs: InstalledPackage[], records: OsvRecord[][], kev: Set<string>, epss: Map<string, number>, all?: boolean): Finding[]
  ```
- Rules: packages with no non-withdrawn record make no finding. `malware` = any id starting `MAL-`. CVE ids = record id and aliases starting `CVE-`. `kev` = any CVE id in `kev`. `epss` = max score over CVE ids, else null. `severity` = highest of advisories. `tier`: malware > kev > epss (epss ≥ `EPSS_HIGH`) > other. `points` = `SEVERITY_POINTS[severity]` − (devOnly ? `DEV_PENALTY` : 0) − (depth ≥ `DEEP_DEPTH` ? `DEEP_PENALTY` : 0). Order: tier; then for malware/kev tiers epss desc; for epss/other tiers points desc then epss desc; then depth asc, name, version (null epss sorts last). `rank` from 1. `shown` = rank ≤ `TOP_N` or tier malware/kev, or `all`. `fix`: malware → null, noFix false; any advisory `fixed === null` → null, noFix true; else the highest `fixed` (semver).
- `fixedVersion`: only `affected` entries whose name equals `name`; per range walk events in order, building `[introduced, fixed)` intervals (`introduced: "0"` = from the start; `last_affected` or no `fixed` = open/no fix). Version inside an interval with a `fixed` → candidates; inside one without → return null. Result = smallest candidate > version; version in no interval → smallest `fixed` > version in this package's ranges, else null.

- [ ] **Step 1: Write the failing tests** (records built in the test from the recorded GHSA-35jh / MAL fixtures plus small literals):

```ts
it("takes the fix from the scanned package's entry only", () => {
  expect(fixedVersion(lodashRecord, "lodash", "4.17.20")).toBe("4.17.21");
  expect(fixedVersion(lodashRecord, "lodash.template", "4.5.0")).toBeNull(); // last_affected only: no fix
});
it("picks the fix inside the installed version's own range", ...)        // ranges [0,1.2.3) and [2.0.0,2.1.1): 2.0.5 → "2.1.1"
it("ranks malware first even in a dev dependency", ...)                    // dev-only MAL finding rank 1 above a prod KEV
it("ranks KEV above high EPSS above severity", ...)
it("pushes a dev-only CRITICAL below a prod HIGH", ...)                   // 4-1.5=2.5 < 3
it("pushes a deep package down by half a point", ...)
it("gives one package with four advisories one slot and the highest fix", ...) // fix = max of fixed; severity = highest
it("says no fix when any advisory has none", ...)                          // noFix true, fix null
it("shows the top 3 plus every malware and KEV past 3", ...)              // 2 MAL + 2 KEV + 3 other → shown = 4 + 0… assert exact ranks shown
it("shows everything with all", ...)
it("ignores withdrawn advisories", ...)
it("orders deterministically on ties", ...)
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run test/rank.test.ts` → FAIL, module not found.
- [ ] **Step 3: Implement** `src/rank/score.ts`.
- [ ] **Step 4: Run to verify pass** — `npx vitest run test/rank.test.ts && npx tsc --noEmit` → pass.
- [ ] **Step 5: Commit** — `feat(scan): group, fix version and rank findings`

---

### Task 5: `scanProject`, fix check, report, CLI and MCP

**Files:**
- Create: `src/scan/scan.ts`, `src/report/scan-format.ts`
- Modify: `src/cli.ts` (USAGE, `scan` command, `depsFromEnv` adds `cache`), `src/mcp/server.ts` (`scan_project`)
- Test: `test/scan.test.ts`, `test/scan-format.test.ts`, additions to `test/cli.test.ts`, `test/mcp.test.ts`; small project dirs under `test/projects/`

**Interfaces:**
- Consumes: `readLockfile`, `LockfileError` (Tasks 1–2); `queryOsvBatch`, `getOsvRecords`, `getKev`, `getEpss`, `Cache`, `noCache`, `diskCache`, `defaultCacheDir` (Task 3); `buildFindings`, `Finding` (Task 4); `checkPackage`, `CheckDeps` (existing).
- Produces:
  ```ts
  export interface ScanDeps extends CheckDeps { cache: Cache }
  export interface FixCheck { verdict: Verdict; reasons: string[] }       // reasons = messages of non-info signals
  export interface ScanResult {
    lockfile: { file: string; kind: "npm" | "pnpm"; lockfileVersion: string };
    summary: { packages: number; advisories: number; findings: number; shown: number };
    findings: (Finding & { fixCheck?: FixCheck })[];
    skipped: SkippedPackage[]; sources: string[]; notes: string[];
  }
  export function scanProject(dir: string, deps: ScanDeps, opts?: { lockfile?: string; all?: boolean }): Promise<ScanResult>
  export function scanExitCode(r: ScanResult, strict: boolean): 0 | 1
  // scan-format.ts
  export function scanToTerminal(r: ScanResult, color: boolean): string
  export function scanToJson(r: ScanResult): string                         // JSON.stringify(r, null, 2) + "\n"
  export function scanSummaryLine(r: ScanResult): string                    // e.g. "3 THAT MATTER  812 packages, 14 advisories: flatmap-stream@0.1.1 (malware), next@15.2.2 (kev), lodash@4.17.20 (high)"
  ```
- Fix check: for each shown finding with `fix`, `checkPackage(`${name}@${fix}`, deps)`, at most 4 at a time. `sources` always lists OSV, CISA KEV (CC0) and the exact EPSS string. `notes` gets the exact KEV/EPSS unavailable lines when those return null.
- Terminal layout (spec sketch): header `safehop scan: <file>, <n> packages, <m> advisories, <k> that matter`; one row per shown finding: rank, label (`MALWARE`, `KEV`, else severity), `name@version`, `direct` or `via a > b` (path minus last, at most 3 names then `…`), action (`remove it` | `fix <v>  fix-check <VERDICT>` | `no fix yet`); an indented detail line with any of `EPSS <n>%`, `dev-only`, `<n> more advisories`, first fix-check reason when not ok; footer `+ <n> more: run with --all` when hidden findings exist; `not checked: <n> packages (<reasons>)` when skipped; each note; zero findings → `no known vulnerabilities in <n> packages`.
- CLI: `safehop scan [dir] [--lockfile <path>] [--json] [--all] [--strict]`; `LockfileError` and scan errors → `safehop: <message>` on stderr, exit 2. `depsFromEnv`: `cache = SAFEHOP_FIXTURES ? noCache : diskCache(defaultCacheDir(env), () => new Date())`.
- MCP `scan_project({ path: z.string().min(1).max(4096) })`, annotations read-only/open-world; not a directory or lockfile error → text result starting `UNKNOWN` with the message; else `scanSummaryLine` + JSON.

- [ ] **Step 1: Write the failing tests** with tiny projects in `test/projects/` (hand-written lockfiles over packages that have recorded fixtures: lodash@4.17.20, left-pad@1.3.0, flatmap-stream@0.1.1 as a dev dependency):

```ts
it("scans a project end to end from replayed responses", async () => {
  const r = await scanProject("test/projects/small", deps);
  expect(r.findings.map((f) => `${f.name}@${f.version}:${f.tier}`)).toEqual(["flatmap-stream@0.1.1:malware", "lodash@4.17.20:epss"]);
  expect(r.findings[1].fix).toBe("4.17.21"); expect(r.findings[1].fixCheck?.verdict).toBe("ok");
  expect(r.sources).toContain("EPSS scores from FIRST.org (https://www.first.org/epss)");
});
it("fails the scan when OSV cannot be reached", ...)                       // FetchJson throwing on querybatch → rejects
it("adds the KEV note and still ranks when KEV is down", ...)
it("never sends skipped packages to OSV", ...)                            // recording FetchJson: no query names "\u001b…" or private ones
it("exit code: 1 on malware or KEV, 1 on any finding with strict, else 0", ...)
// scan-format
it("prints the header, ranked rows, detail lines and footer", ...)        // exact string snapshot for a built ScanResult
it("cleans terminal escapes from names and summaries", ...)
it("says no known vulnerabilities when there are none", ...)
// cli / mcp
it("safehop scan exits 2 with a message when two lockfiles exist", ...)
it("safehop scan --json prints the ScanResult", ...)
it("scan_project returns a summary line and JSON", ...)
it("scan_project answers UNKNOWN for a path that is not a directory", ...)
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run test/scan.test.ts test/scan-format.test.ts test/cli.test.ts test/mcp.test.ts` → new tests FAIL.
- [ ] **Step 3: Implement** `scanProject`, `scanExitCode`, the formatters, the CLI command and the MCP tool.
- [ ] **Step 4: Run to verify pass** — full suite `npx vitest run` and `npx tsc --noEmit` → all pass.
- [ ] **Step 5: Commit** — `feat(scan): safehop scan command, report and scan_project MCP tool`

---

### Task 6: Example app, recorded fixtures, docs and CI

**Files:**
- Create: `examples/vulnerable-app/{package.json,package-lock.json,pnpm-lock.yaml,README.md}`, `scripts/record-scan-fixtures.ts`, fixtures it records
- Modify: `fixtures/README.md`, `README.md`, `CONTRIBUTING.md`, `.github/workflows/ci.yml`
- Test: `test/example-app.test.ts`

**Interfaces:**
- Consumes: everything above. `scripts/record-scan-fixtures.ts <lockfile>` runs the live intel for every scannable package and writes `fixtures/osv/<name>@<version>.json`, `fixtures/osv-vulns/<id>.json`, KEV entries for found CVEs into `fixtures/kev.json`, `fixtures/epss/<CVE>.json`, and trimmed packuments (fix version plus the 5 versions before it) via the logic in `scripts/record-fixture.ts` (extract a shared function there).

- [ ] **Step 1: Build the example.** `package.json`: dependencies `next@15.2.2`, `lodash@4.17.20`, `event-stream@3.3.4`; devDependencies `minimist@1.2.5`. Generate both lockfiles with `--package-lock-only` / `--lockfile-only` and `--ignore-scripts` in `D:/tmp`, then hand-edit both: `event-stream` → `3.3.6` with dependency `flatmap-stream@0.1.1` (both removed from npm; entries written as a 2018 lockfile recorded them). `README.md` says: never install this; why two entries are hand-written.
- [ ] **Step 2: Record** — `npx tsx scripts/record-scan-fixtures.ts examples/vulnerable-app/package-lock.json`; add rows to `fixtures/README.md`.
- [ ] **Step 3: Write the failing test**

```ts
it.each(["package-lock.json", "pnpm-lock.yaml"])("vulnerable-app (%s) shows the expected top 3", async (lockfile) => {
  const r = await scanProject("examples/vulnerable-app", replayDeps, { lockfile: `examples/vulnerable-app/${lockfile}` });
  expect(r.findings.slice(0, 3).map((f) => `${f.name}@${f.version}:${f.tier}`)).toEqual([
    "flatmap-stream@0.1.1:malware", "next@15.2.2:kev", "lodash@4.17.20:epss",
  ]);
  expect(r.findings.find((f) => f.name === "minimist")?.devOnly).toBe(true);
  expect(scanExitCode(r, false)).toBe(1);
});
```
Run before Step 2's fixtures exist → FAIL; after → PASS. If the recorded data ranks another package into the top 3 (for example a next dependency with EPSS ≥ 0.1), the data wins: ledger a ruling and update the expected list and the README.

- [ ] **Step 4: Measure** a ~1,000-package lockfile (`--package-lock-only` for `next eslint jest webpack typescript` in `D:/tmp/perf`): `time node dist/bin.js scan D:/tmp/perf` cold (fresh `SAFEHOP_CACHE_DIR`) and warm. Expected: < 30 s cold, < 5 s warm. Record both in README.
- [ ] **Step 5: Docs and CI.** README: `scan` section with real output from `SAFEHOP_FIXTURES=fixtures safehop scan examples/vulnerable-app`, exit codes, privacy paragraph (spec wording), EPSS attribution, limit "no reachability yet (week 4)". CONTRIBUTING: lockfile fixtures and `record-scan-fixtures`. CI: add `node dist/bin.js scan .` after the build.
- [ ] **Step 6: Full verification** — `npm ci --ignore-scripts && npx tsc --noEmit && npm run build && npx vitest run` → all pass; `node dist/bin.js scan .` live → exit 0.
- [ ] **Step 7: Commit** — `feat(scan): vulnerable-app example, recorded fixtures, docs and CI`

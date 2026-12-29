# Safehop week 3: `safehop scan` and ranking (design)

Status: approved by the user, 2026-12-29
Parent spec: [2026-12-28-safehop-design.md](2026-12-28-safehop-design.md), week 3 of the build order.

## Intent

A developer runs `npx safehop scan` in a project and in under 30 seconds sees the few vulnerable packages that actually matter, what to upgrade to, and whether that upgrade is itself safe to install. Every other scanner shows a long list; Safehop shows 3, never hides malware or actively exploited bugs, and checks the fix.

Why now: week 6's launch data ("State of npm fix safety", a scan of 30 repos) runs on this command, and the README/demo needs a second, developer-facing hook next to the agent guard.

Success: `examples/vulnerable-app` (real packages, real advisories, recorded responses) produces the expected top 3, for both its `package-lock.json` and its `pnpm-lock.yaml`.

## Goals

1. `safehop scan [dir]` reads the project's lockfile and reports ranked findings, in the terminal or as JSON.
2. Lockfiles: npm `package-lock.json` and `npm-shrinkwrap.json` (lockfileVersion 2 and 3), pnpm `pnpm-lock.yaml` (lockfileVersion `'6.0'` and `'9.0'`, which covers pnpm 8 to 11, including pnpm 11's two-document layout).
3. Intel: OSV (advisories and `MAL-` malware entries), CISA KEV (known exploited), FIRST EPSS (exploit probability), with a disk cache.
4. Ranking: malware > KEV > high EPSS > GHSA severity, then pushed down for dev-only and deep transitive packages.
5. For each shown finding with a fix: run the existing fix-safety `check` on the fix version.
6. MCP tool `scan_project` so an agent can ask the same question.

## Non-goals (this week)

- Import reachability, SARIF, GitHub Action: week 4. Week 3 output never claims a package is "used" or "unused".
- yarn and bun lockfiles, npm v1 lockfiles: clear "not supported" message; yarn/bun become good-first-issues.
- Automatic fixes, PRs, `npm audit fix`-style changes. Safehop never writes to the project.
- AI of any kind. No API key.

## Anti-goals (a failure even if it works)

- A top 3 that hides malware or a KEV entry. These are always shown, even past 3.
- One package with 4 advisories taking all 3 slots.
- A partial answer presented as complete. If OSV cannot be reached, the scan fails (exit 2); it does not print "no issues".
- A heavy dependency tree. Exactly one new dependency: `yaml`.
- Sending data anywhere not listed in the README.

## Approaches considered (lockfile reading)

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Own reader: JSON for npm, the `yaml` package (no dependencies, ISC) for pnpm | ~300 lines we maintain and test on real lockfiles; we control exactly what is read |
| B | `parse-lock-files` 0.1.0 | Small, but young, last updated Nov 2025, stops at pnpm 10 |
| C | `snyk-nodejs-lockfile-parser` | 18 direct dependencies: attack surface that contradicts the product |

The user picked A on 2026-12-29.

## Design

### Command

```
safehop scan [dir] [--lockfile <path>] [--json] [--all] [--strict]
```

- `dir` defaults to the current directory.
- Lockfile lookup in `dir`: `npm-shrinkwrap.json`, `package-lock.json`, `pnpm-lock.yaml`. Exactly one must be present, or `--lockfile` must name one; more than one → usage error naming them. Only `yarn.lock` / `bun.lock(b)` present → "not supported yet" (exit 2).
- `--all` shows every finding; default shows the top 3 plus any malware or KEV past 3.
- Exit codes (same scheme as `check`): 0 = no malware or KEV findings; 1 = any malware or KEV finding, or any finding at all with `--strict`; 2 = scan could not complete (unreadable or unsupported lockfile, OSV unreachable, usage error).

### Pipeline

Pure stages over typed data, network behind the existing `FetchJson` so tests replay recorded responses:

```
findLockfile → parse (npm | pnpm) → InstalledPackage[]
  → OSV querybatch (ids + modified) → OSV /v1/vulns/{id} (cached by id+modified)
  → KEV feed (cached 24h) + EPSS for found CVEs (cached 24h)
  → group by package@version → rank → fix version → fix-check top findings → report
```

### Lockfile model (`src/lockfile/`)

```ts
interface InstalledPackage {
  name: string;          // real package name (aliases resolved)
  version: string;       // exact installed version
  direct: boolean;       // listed in some importer's package.json
  devOnly: boolean;      // every path from an importer goes through a devDependency
  depth: number;         // shortest path length from an importer; direct = 1
  path: string[];        // one shortest path, e.g. ["express", "body-parser", "qs"]
}
interface LockfileResult {
  kind: "npm" | "pnpm"; lockfileVersion: string;
  packages: InstalledPackage[];   // registry packages, deduped by name@version (best direct/depth/devOnly kept)
  skipped: { name: string; reason: string }[]; // link:, file:, git, tarball URL, workspace, private registry
}
```

- **npm (v2/v3):** read `packages`. Key `""` is the root; `node_modules/a/node_modules/b` gives nesting. Use the entry's `name` when present (aliases). `dev: true` → devOnly; `devOptional` → not devOnly. `link: true` entries and workspace folders are skipped (listed in `skipped`). `inBundle` packages are kept. Direct = listed in the root's (or a workspace's) dependencies/devDependencies/optionalDependencies. Depth and path come from a breadth-first walk following npm's node resolution (look in the nearest `node_modules` up the key path). A `resolved` URL on a host other than `registry.npmjs.org` → skipped as "private registry" (not sent to OSV).
- **pnpm (`'6.0'`, `'9.0'`):** parse with `yaml` (`parseAllDocuments`, core schema, alias limit kept); the project graph is the **last** document (pnpm 11 may put a boot document first; its config dependencies are not part of the app and are not scanned). Importers' `dependencies`/`optionalDependencies` vs `devDependencies` seed a breadth-first walk over `snapshots` (v9) or `packages` (v6, whose keys start with `/`). Snapshot keys drop trailing `(peer)` and `(patch_hash=…)` groups to get `name@version`. devOnly = reachable only from devDependencies. Versions of form `link:`, `file:`, or a URL are skipped. Alias values `name@version` resolve to that name.
- Limits: lockfile up to 50 MB, otherwise exit 2. Parsing never executes anything; YAML is read as plain data.

### Intel (`src/intel/`)

- **OSV batch:** POST `https://api.osv.dev/v1/querybatch`, 500 queries per request, sequential chunks; follow `next_page_token` per query. Only package names matching npm's name rules are sent.
- **OSV records:** GET `https://api.osv.dev/v1/vulns/{id}` for each unique id (id must match `^[A-Za-z0-9:_.-]+$`), 8 at a time, cached on disk under the key `id + modified`, so a changed advisory is re-fetched and an unchanged one never is. Withdrawn records are dropped. A failed fetch is retried once, then the scan fails (exit 2).
- From each record: `aliases` (CVE ids), `database_specific.severity` (LOW, MODERATE, HIGH, CRITICAL; missing → `UNKNOWN`), `summary`, and the fixed version for this package: the smallest `fixed` event above the installed version in a range of this package name; none → "no fix yet".
- **KEV:** GET `https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json` (CC0, ~2 MB), cached 24 hours. A finding is KEV if any CVE alias is in it.
- **EPSS:** GET `https://api.first.org/data/v1/epss?cve=…` only for the CVEs this scan found, batched so the `cve` parameter stays under 2,000 characters, each CVE cached 24 hours. Attribution to FIRST in the README and in the JSON output's `sources`.
- KEV or EPSS unreachable: use a stale cache if present; otherwise rank without it and print one line saying so ("KEV unavailable: exploited bugs may be ranked too low"). The exit code is not changed. OSV is the only source whose failure fails the scan.
- **Cache:** `SAFEHOP_CACHE_DIR`, else `%LOCALAPPDATA%\safehop\cache` on Windows, `$XDG_CACHE_HOME/safehop` or `~/.cache/safehop` elsewhere. Files written atomically; file names derived only from validated ids. Fixture replay (`SAFEHOP_FIXTURES`) bypasses the cache.

### Findings and ranking (`src/rank/score.ts`)

A **finding** is one `name@version` with all its advisories. Its fix is the smallest version that clears all of them (the highest of their fixed versions); if any advisory has no fix, the finding says so.

Rank key, compared in order:

1. **Tier:** malware (any `MAL-` id) > KEV > high EPSS (probability ≥ 0.1, i.e. a 10% chance of exploitation in the next 30 days) > other.
2. **Points** (tiers 3–4 only): severity CRITICAL 4, HIGH 3, MODERATE 2, UNKNOWN 2, LOW 1; minus 1.5 if devOnly; minus 0.5 if depth ≥ 3.
3. Higher EPSS, then lower depth, then name and version (so output is deterministic).

Malware and KEV are never pushed down for being dev-only: malware runs at install time on developer machines and CI. The weights live in one table in `score.ts`; week 5's evals tune them.

Shown: top 3, plus every malware and KEV finding past 3. `--all` shows everything. JSON always holds every finding with its `rank` and `shown` flag.

### Fix check

For each shown finding that has a fix version: `checkPackage("name@fixVersion")` from `src/fixsafety/check.ts`, reusing its verdict (ok, warn, block, unknown). Malware findings get "remove it" instead. Transitive findings also say which direct dependency brings them in (from `path`) and that the upgrade goes through that dependency or an npm/pnpm override.

### Output

Terminal (strings sanitised with the existing `clean()`):

```
safehop scan: package-lock.json, 812 packages, 14 advisories, 3 that matter

1  MALWARE   evil-pkg@1.0.3   direct                 remove it
2  KEV       next@15.2.2      direct                 fix 15.2.3   fix-check OK
3  HIGH      lodash@4.17.20   via express > lodash   fix 4.17.21  fix-check OK
             EPSS 21%, 3 more advisories
   + 11 lower (dev-only or deep): run with --all
   not checked: 2 packages (link:, file:)
```

JSON: `{ lockfile, summary, findings[], skipped[], sources[], notes[] }`, each finding with name, version, advisories (id, aliases, severity, summary), tier, rank, shown, devOnly, depth, path, kev, epss, fix, fixCheck.

### MCP

`scan_project({ path })`: same scan, returns a summary line plus the JSON. Read-only. `path` must be a directory; only the lockfile names above are read from it.

### Testing

- Lockfile parsers: real lockfiles generated by npm 10/11 and pnpm 8, 9, 10, 11 (including a pnpm 11 file with a boot document), workspaces, aliases, peer suffixes, patches, link:/file:/git deps, dev vs prod, nested node_modules.
- Intel: recorded OSV querybatch and vuln responses, a KEV subset, EPSS responses, replayed through `FetchJson`; pagination and failure paths.
- Ranking: table tests for each rule, including "malware in a dev dependency still ranks first" and "one package with many advisories takes one slot".
- End to end: `examples/vulnerable-app` with the same dependencies in `package-lock.json` and `pnpm-lock.yaml`. Expected top 3 (real data): a real `MAL-` npm package, `next@15.2.2` (KEV, CVE-2025-29927), `lodash@4.17.20` (HIGH, EPSS ~21%). The example is never installed; its README says so.
- Performance: a 1,000-package lockfile scans in under 30 s cold and under 5 s with a warm cache (measured once, recorded in the README).

## Constraints (from the parent spec)

TypeScript ESM, Node >= 22, Apache-2.0. No telemetry. Never run install scripts or project code. One new dependency (`yaml`, pinned). Integration tests on recorded real responses, no mocks of our own code. Every network call pinned and replayable.

## Privacy (README must state)

`scan` sends the names and versions of the project's public-registry dependencies to api.osv.dev, the CVE ids it found to api.first.org, and downloads the KEV list from cisa.gov. Packages from a private registry (npm lockfiles) and local or git packages are not sent.

## Left to the builder

Internal function names, module splits within `src/lockfile/`, `src/intel/` and `src/rank/`, the concurrency helper, and the exact wording of messages, as long as the behaviour above holds.

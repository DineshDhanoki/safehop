# Safehop `check` + Agent Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship `npx safehop check pkg@ver`, an MCP server and a Claude Code PreToolUse hook. Together they stop an AI agent from installing a poisoned, unpublished or nonexistent npm version. This is weeks 1–2 of the spec.

**Architecture:** Pure signal functions take npm registry packument data and OSV advisories and return typed `Signal`s. `checkPackage` combines the signals into a verdict (`ok | warn | block | unknown`). Three front ends call `checkPackage`: the CLI, the MCP server and the hook. All network access goes through one injected `FetchJson` function, so tests and demos replay recorded fixtures. The core path has no AI and needs no API key.

**Tech Stack:** TypeScript (ESM, strict), Node 22, `semver`, `@modelcontextprotocol/sdk` + `zod`, `vitest`, `tsx` for dev, `tsc` for the build, `node:util` `parseArgs` for the CLI.

**Spec:** `docs/superpowers/specs/2026-12-28-safehop-design.md`

## Global Constraints

- Node `>=22`. Package name `safehop`, bin `safehop`. License Apache-2.0.
- Core path makes no AI calls and needs no API key. No telemetry.
- Never run install scripts and never execute package code. Read registry metadata only.
- All network calls go through `FetchJson`. A network failure or timeout gives the verdict `unknown`, never `ok`.
- Runtime dependencies are limited to `semver`, `@modelcontextprotocol/sdk` and `zod`. Anything else needs a justification in the PR.
- Thresholds (copy exactly): `AGE_WARN_HOURS = 72`, `NEW_PACKAGE_DAYS = 30`, `PUBLISHER_LOOKBACK = 5`, `SIZE_RATIO = 2`, `SIZE_MIN_DELTA_BYTES = 100_000`, `HTTP_TIMEOUT_MS = 10_000`.
- Commits follow conventional commits and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Network down or slow:** the registry or OSV times out or returns 5xx. Expect verdict `unknown` with the reason, CLI exit 2, and the hook answering `ask`, never silently `allow`. (Task 5 test `unknown on network failure`.)
2. **Scoped packages:** `@scope/name@1.0.0` must parse, and its registry URL must be encoded as `@scope%2fname`. (Tasks 1 and 2.)
3. **Messy install commands:** `npm i -D a b@1`, `pnpm add -E x`, `npm install` with no args, `cd app && npm i x`, and git/URL/file/alias specs. Expect the right list of specs, no-args to check nothing, and non-registry specs to be reported as `unverifiable` (warn), never a crash. (Task 7.)
4. **Dist-tags and ranges:** `pkg@next`, `pkg@latest`, `pkg@^1.2.0`, and a bare `pkg`. Each resolves to one concrete version before the signals run. (Task 3.)
5. **Packuments with missing fields:** no `time[v]`, no `_npmUser`, no `dist.unpackedSize`, no `dist.attestations` on any version. The affected signal is skipped and nothing crashes. (Task 4 test `missing fields skip signals`.)

---

## File Structure

```
package.json  tsconfig.json  .gitignore  LICENSE
src/types.ts                 shared types (Packument, Signal, CheckResult, FetchJson)
src/spec.ts                  parseSpec: "name@range" -> PackageSpec
src/intel/http.ts            realFetchJson (timeout), replayFetchJson (fixtures dir)
src/intel/registry.ts        getPackument
src/intel/osv.ts             queryOsv
src/fixsafety/resolve.ts     resolveVersion, previousVersion
src/fixsafety/signals.ts     one pure function per signal
src/fixsafety/check.ts       checkPackage + verdict rules
src/report/format.ts         toTerminal, toJson
src/cli.ts                   safehop check | mcp | hook claude
src/hook/claude.ts           parseInstallCommand, runClaudeHook
src/mcp/server.ts            MCP stdio server
fixtures/registry/*.json     trimmed packuments (real or reconstructed, sources in fixtures/README.md)
fixtures/osv/*.json          OSV responses
scripts/record-fixture.ts    fetch live packument -> trimmed fixture
test/*.test.ts
.github/workflows/ci.yml
README.md SECURITY.md CONTRIBUTING.md
```

---

### Task 1: Scaffold, shared types, spec parser

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `LICENSE`, `src/types.ts`, `src/spec.ts`
- Test: `test/spec.test.ts`

**Interfaces:**
- Produces (`src/types.ts`):
  ```ts
  export type PackageSpec =
    | { kind: "registry"; name: string; range: string }      // range defaults to "latest"
    | { kind: "unverifiable"; raw: string; reason: string }; // git, url, file, alias
  export interface PackumentVersion {
    name: string; version: string;
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    _npmUser?: { name: string };
    dist?: { unpackedSize?: number; attestations?: unknown };
  }
  export interface Packument {
    name: string;
    "dist-tags": Record<string, string>;
    versions: Record<string, PackumentVersion>;
    time: Record<string, string>; // ISO; includes unpublished versions
  }
  export type Level = "info" | "warn" | "block";
  export interface Signal { id: SignalId; level: Level; message: string }
  export type SignalId =
    | "not-found" | "unpublished" | "malware" | "advisory" | "young-version"
    | "new-package" | "new-install-script" | "provenance-dropped"
    | "publisher-change" | "new-dependency" | "size-jump" | "unverifiable" | "network";
  export type Verdict = "ok" | "warn" | "block" | "unknown";
  export interface CheckResult {
    input: string; name?: string; version?: string; previous?: string;
    verdict: Verdict; signals: Signal[];
  }
  export type FetchJson = (url: string, init?: { method?: string; body?: string })
    => Promise<{ status: number; body: unknown }>;
  ```
- Produces: `parseSpec(raw: string): PackageSpec` in `src/spec.ts`

- [ ] **Step 1:** Run `git init`. Create `package.json`: `"type": "module"`, `"bin": {"safehop": "dist/cli.js"}`, `"engines": {"node": ">=22"}`, scripts `build: tsc`, `test: vitest run`, `dev: tsx src/cli.ts`. Pin dependencies exactly with `npm i -E`. Use a strict tsconfig, `module: NodeNext`, `outDir: dist`. Add the standard Apache-2.0 LICENSE text, "Copyright 2026 Safehop contributors". Add a .gitignore with `node_modules dist`.
- [ ] **Step 2: Write the failing test** `test/spec.test.ts`:
  ```ts
  expect(parseSpec("axios")).toEqual({ kind: "registry", name: "axios", range: "latest" });
  expect(parseSpec("axios@1.7.2")).toEqual({ kind: "registry", name: "axios", range: "1.7.2" });
  expect(parseSpec("@types/node@^22")).toEqual({ kind: "registry", name: "@types/node", range: "^22" });
  expect(parseSpec("@types/node")).toEqual({ kind: "registry", name: "@types/node", range: "latest" });
  expect(parseSpec("lodash@next")).toEqual({ kind: "registry", name: "lodash", range: "next" });
  for (const raw of ["github:a/b", "git+https://x/y.git", "https://x/y.tgz", "./local", "file:../x", "foo@npm:bar@1"])
    expect(parseSpec(raw).kind).toBe("unverifiable");
  ```
- [ ] **Step 3:** Run `npx vitest run test/spec.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 4:** Implement `parseSpec`. Split on the last `@` that is not at index 0. Return `unverifiable` with a reason when the input contains `:` or starts with `.` or `/`, or when the range starts with `npm:`.
- [ ] **Step 5:** Run the test. Expected: PASS.
- [ ] **Step 6:** Commit `chore: scaffold safehop with spec parser` (also commit `docs/`).

---

### Task 2: Registry and OSV clients with replayable fetch

**Files:**
- Create: `src/intel/http.ts`, `src/intel/registry.ts`, `src/intel/osv.ts`, `scripts/record-fixture.ts`, `fixtures/registry/left-pad.json`, `fixtures/osv/left-pad@1.3.0.json`, `fixtures/README.md`
- Test: `test/intel.test.ts`

**Interfaces:**
- Consumes: `FetchJson`, `Packument` (Task 1)
- Produces:
  - `realFetchJson: FetchJson`: global `fetch`, `AbortSignal.timeout(HTTP_TIMEOUT_MS)`, header `accept: application/json`. Throws on network or timeout errors.
  - `replayFetchJson(dir: string): FetchJson`: maps `https://registry.npmjs.org/<encoded>` to `<dir>/registry/<name with "/" replaced by "__">.json`, and an OSV POST to `<dir>/osv/<name>@<version>.json`. A missing file returns `{status: 404, body: null}`.
  - `getPackument(name: string, fetchJson: FetchJson): Promise<Packument | null>`: GET `https://registry.npmjs.org/${name.replace("/", "%2f")}`. Returns null on 404 and throws on any other non-200 status.
  - `queryOsv(name: string, version: string, fetchJson: FetchJson): Promise<{ id: string; summary?: string }[]>`: POST `https://api.osv.dev/v1/query` with body `{"package":{"name","ecosystem":"npm"},"version"}`. Returns `body.vulns ?? []`.
- `scripts/record-fixture.ts <name> [versions...]` fetches the live packument and keeps only the `Packument` fields above, for the listed versions (default: the last 6) plus all of `time`. It also writes the OSV response for each kept version.

- [ ] **Step 1: Write the failing tests:**
  - `getPackument("left-pad", replayFetchJson("fixtures"))` returns `.name === "left-pad"`.
  - `getPackument("does-not-exist-xyz", replay)` returns `null`.
  - A recording fake `FetchJson` shows that `getPackument("@types/node", fake)` requested `https://registry.npmjs.org/@types%2fnode`.
  - `queryOsv("left-pad","1.3.0", replay)` returns an array.
  - A fake returning `{status: 503}` makes `getPackument` reject.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement the http, registry and OSV modules and the record script. Record `left-pad` with `npx tsx scripts/record-fixture.ts left-pad 1.3.0`. Start `fixtures/README.md` with one line per fixture: source, date recorded, and whether it is real or reconstructed.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat: registry and OSV clients with fixture replay`.

---

### Task 3: Version resolution

**Files:**
- Create: `src/fixsafety/resolve.ts`
- Test: `test/resolve.test.ts`

**Interfaces:**
- Consumes: `Packument`
- Produces:
  - `resolveVersion(p: Packument, range: string): { version: string } | { unpublished: string } | null`. Resolution order: dist-tag, then exact version present in `versions`, then exact version present only in `time` (this gives `{unpublished}`), then `semver.maxSatisfying(Object.keys(versions), range)`, then `null`.
  - `previousVersion(p: Packument, version: string): string | null`: the highest semver below `version` that has an entry in `versions`. Prereleases are excluded unless `version` is itself a prerelease.

- [ ] **Step 1: Write the failing tests** using an inline packument with versions `1.0.0, 1.1.0, 1.2.0-beta.1, 1.2.0`, `time` that also contains `1.2.1` (unpublished), and dist-tags `{latest:"1.2.0", next:"1.2.0-beta.1"}`:
  - `resolveVersion(p,"latest")` → `{version:"1.2.0"}`
  - `"next"` → `{version:"1.2.0-beta.1"}`
  - `"^1.0.0"` → `{version:"1.2.0"}`
  - `"1.2.1"` → `{unpublished:"1.2.1"}`
  - `"9.9.9"` → `null`
  - `previousVersion(p,"1.2.0")` → `"1.1.0"`
  - `previousVersion(p,"1.0.0")` → `null`
  - `previousVersion(p,"1.2.0-beta.1")` → `"1.1.0"`
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement with `semver`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat: resolve dist-tags, ranges and unpublished versions`.

---

### Task 4: Fix-safety signals (pure)

**Files:**
- Create: `src/fixsafety/signals.ts`
- Test: `test/signals.test.ts`

**Interfaces:**
- Consumes: `Packument`, `Signal`, `previousVersion`
- Produces: every function below returns `Signal | null` and does no I/O. `ctx = { p: Packument; version: string; prev: string | null; now: Date }`.

| Function | Fires when | Level |
|---|---|---|
| `youngVersion(ctx)` | `now - time[version] < AGE_WARN_HOURS` | warn |
| `newPackage(ctx)` | `now - time.created < NEW_PACKAGE_DAYS` days | warn |
| `newInstallScript(ctx)` | the target has `preinstall`, `install` or `postinstall` and `prev` lacks that key (or `prev` is null and the target has one) | warn |
| `provenanceDropped(ctx)` | `prev` has `dist.attestations` and the target doesn't | warn |
| `publisherChange(ctx)` | `target._npmUser.name` is not among the `_npmUser.name` values of the `PUBLISHER_LOOKBACK` versions below the target | warn |
| `newDependency(ctx)` | the target's `dependencies` has keys that `prev` lacks (the message lists them) | warn |
| `sizeJump(ctx)` | target size > `SIZE_RATIO` × prev size and the difference > `SIZE_MIN_DELTA_BYTES` | warn |
| `advisories(vulns)` | any id starting `MAL-` → block "known malware"; otherwise any vulns → warn listing the ids; empty → null | block/warn |

Each message names the evidence, for example `"postinstall added in 1.2.0 (absent in 1.1.0)"`.

- [ ] **Step 1: Write the failing tests:** one positive and one negative case per function, on small inline packuments with `now = new Date("2026-12-28T00:00:00Z")`. Plus `missing fields skip signals`: a packument with no `_npmUser`, no `dist` and no `time[version]` returns `null` from `youngVersion`, `publisherChange`, `provenanceDropped` and `sizeJump`, without throwing.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement. Export the constants from Global Constraints out of this file.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat: fix-safety signals`.

---

### Task 5: `checkPackage` and verdict rules, plus incident fixtures

**Files:**
- Create: `src/fixsafety/check.ts`, `fixtures/registry/{event-stream,ua-parser-js,safehop-demo-axioslike,safehop-demo-clean}.json`, matching `fixtures/osv/*`, plus real recorded clean controls `fixtures/registry/{react,lodash}.json`
- Test: `test/check.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4
- Produces: `checkPackage(raw: string, deps: { fetchJson: FetchJson; now: Date }): Promise<CheckResult>`

Verdict rules, in order:
1. `unverifiable` spec → verdict `warn` with an `unverifiable` signal.
2. Packument is null → `block`, `not-found` ("package does not exist on npm: possible hallucinated or typo name").
3. `resolveVersion` gives `{unpublished}` → `block`, `unpublished` ("version was removed from npm, often for malware"). If it gives `null` → throw `UsageError` ("no version matches").
4. Run every signal. Any `block` signal → `block`.
5. `young-version` together with any of `new-install-script`, `provenance-dropped` or `publisher-change` → `block` (the account-takeover pattern).
6. Any `warn` → `warn`. Otherwise `ok`.
7. Any thrown fetch or timeout error (not `UsageError`) → `unknown` with a `network` signal.

Fixtures: the real malicious versions were removed from npm, so the incident fixtures are **reconstructed** from public incident reports. Link the source for each in `fixtures/README.md`.
- `event-stream`: 3.3.5 published by `dominictarr`, then 3.3.6 published by `right9ctrl` with a new dependency `flatmap-stream`. Set `now` to one day after the 3.3.6 time.
- `ua-parser-js`: 0.7.28 has no install scripts; 0.7.29 adds `preinstall`. Set `now` to 2 hours after 0.7.29.
- `safehop-demo-axioslike`: synthetic. The previous version has attestations; the new one has none, adds a new dependency, and was published 2 hours before `now`.
- `safehop-demo-clean`: synthetic. Same publisher, attestations on both versions, 30 days old. The package itself was created over a year ago.
- `safehop-demo-warn`: synthetic. Same as clean, but the new version adds one dependency (expected verdict: `warn`; Task 6 uses it).

- [ ] **Step 1: Write the failing tests:**
  - `event-stream@3.3.6` → `block`, signal ids contain `publisher-change` and `new-dependency`.
  - `ua-parser-js@0.7.29` → `block`, contains `new-install-script`.
  - `safehop-demo-axioslike@latest` → `block`, contains `provenance-dropped`.
  - `safehop-demo-clean` → `ok`.
  - `safehop-demo-warn` → `warn` with `new-dependency`.
  - `react@<recorded latest>` and `lodash@4.17.21` with `now` set 90 days after their publish time → not `block`.
  - `reactt-dom-xyz` → `block` with `not-found`.
  - A version present only in `time` → `block` with `unpublished`.
  - A packument whose OSV fixture has a `MAL-2026-0001` id → `block` with `malware`.
  - `unknown on network failure`: a `fetchJson` that throws `new Error("timeout")` → `unknown` with a `network` signal.
  - `github:a/b` → `warn` with `unverifiable`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement `checkPackage`. Write the fixtures; record the real controls with the Task 2 script.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat: checkPackage verdicts with incident fixtures`.

---

### Task 6: CLI `safehop check` with terminal and JSON output

**Files:**
- Create: `src/report/format.ts`, `src/cli.ts`
- Test: `test/cli.test.ts`

**Interfaces:**
- Consumes: `checkPackage`, `realFetchJson`, `replayFetchJson`
- Produces:
  - `toTerminal(results: CheckResult[]): string`: one block per result. The header line is `BLOCK|WARN|OK|UNKNOWN  name@version`, followed by one indented line per warn or block signal. The output uses no colour when `NO_COLOR` is set or stdout is not a TTY.
  - `toJson(results): string`: `JSON.stringify({ results }, null, 2)`.
  - `main(argv: string[], env: Record<string,string|undefined>): Promise<number>`, which returns an exit code:
    - Commands: `check <spec...> [--json] [--strict]`, `mcp`, `hook claude`.
    - Exit codes: `0` = ok/warn, `1` = any block (and any warn with `--strict`), `2` = unknown or usage error.
    - `SAFEHOP_FIXTURES=<dir>` switches to `replayFetchJson` (used for reproducible demos). `SAFEHOP_NOW=<ISO>` overrides `now`.

- [ ] **Step 1: Write the failing tests** (call `main` directly and capture stdout through an injected writer, or spy on `process.stdout.write`), with `SAFEHOP_FIXTURES=fixtures`:
  - `check safehop-demo-clean` → 0
  - `check safehop-demo-axioslike` → 1, and stdout contains `BLOCK` and `provenance`
  - `check safehop-demo-clean safehop-demo-axioslike --json` → 1, and the output parses as JSON with 2 results
  - `check` with no spec → 2
  - `check safehop-demo-warn` → 0, and with `--strict` → 1
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement. `cli.ts` starts with `#!/usr/bin/env node` and calls `main(process.argv.slice(2), process.env).then(code => process.exit(code))` only when it is run directly.
- [ ] **Step 4:** Run the tests, then smoke-test with `npm run build && SAFEHOP_FIXTURES=fixtures node dist/cli.js check ua-parser-js@0.7.29`. Expected: `BLOCK`, exit 1.
- [ ] **Step 5:** Commit `feat: safehop check CLI`.

---

### Task 7: Claude Code PreToolUse hook

**Files:**
- Create: `src/hook/claude.ts`; modify `src/cli.ts` (wire up `hook claude`)
- Test: `test/hook.test.ts`

**Interfaces:**
- Consumes: `checkPackage`, `parseSpec`
- Produces:
  - `parseInstallCommand(cmd: string): string[]`. It splits the command on `&&`, `||`, `;` and `|`. For each segment it recognises `npm i|install|add`, `pnpm add|install <pkgs>`, `yarn add`, `bun add|install <pkgs>` and `npx|pnpx|bunx|pnpm dlx <pkg>`. It drops flags (tokens starting with `-`) and returns the package tokens. Bare `npm install` returns `[]`.
  - `runClaudeHook(stdin: string, deps): Promise<{ stdout: string; exitCode: 0 }>`. It reads `tool_name` and `tool_input.command` from the Claude Code hook JSON. When the tool is not `Bash` or no packages are found, it returns `stdout: ""`. Otherwise it checks every package and writes `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny"|"ask"|"allow","permissionDecisionReason": "<one line per non-ok package>"}}`. Mapping: any block → `deny`; any warn or unknown → `ask`; all ok → `allow`.
  - Before implementing, check the hook JSON field names against the current Claude Code hooks docs. If they differ, use the docs' names and update this plan line.
- README snippet: add to `.claude/settings.json` → `hooks.PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npx -y safehop hook claude" }] }]`.

- [ ] **Step 1: Write the failing tests:**
  ```ts
  expect(parseInstallCommand("npm i -D a b@1")).toEqual(["a", "b@1"]);
  expect(parseInstallCommand("pnpm add -E @x/y@2")).toEqual(["@x/y@2"]);
  expect(parseInstallCommand("cd app && npm install left-pad")).toEqual(["left-pad"]);
  expect(parseInstallCommand("npm install")).toEqual([]);
  expect(parseInstallCommand("npx create-foo@latest my-app")).toEqual(["create-foo@latest"]);
  expect(parseInstallCommand("git status")).toEqual([]);
  ```
  With fixtures: a command installing `safehop-demo-axioslike` → `deny`; one installing `safehop-demo-clean` → `allow`; `github:a/b` → `ask`; a throwing fetch → `ask`; `{"tool_name":"Read"}` → empty stdout.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement and wire up `safehop hook claude`, which reads all of stdin.
- [ ] **Step 4:** Run the tests. Then do a manual check: add the hook to a scratch project with `SAFEHOP_FIXTURES` set, ask Claude Code to `npm i safehop-demo-axioslike`, and confirm the install is denied with the reason shown.
- [ ] **Step 5:** Commit `feat: Claude Code install guard hook`.

---

### Task 8: MCP server

**Files:**
- Create: `src/mcp/server.ts`; modify `src/cli.ts` (wire up `mcp`)
- Test: `test/mcp.test.ts`

**Interfaces:**
- Consumes: `checkPackage`, `toJson`
- Produces: `createServer(deps): McpServer` with two tools:
  - `check_package` — input `{ name: string; version?: string }`. Returns text content: a one-line verdict summary followed by `toJson([result])`.
  - `check_install_plan` — input `{ packages: string[] }` (specs such as `"axios@1.7.2"`). Returns the same format for all packages, with the overall verdict (worst one wins) in the first line.
  - Each tool description tells the agent: "Call before installing any npm package. Do not install if verdict is block; ask the user if warn or unknown."
- `safehop mcp` connects `StdioServerTransport`.

- [ ] **Step 1: Write the failing test:** use the SDK's in-memory transport pair (`InMemoryTransport.createLinkedPair()`) and a `Client`. `listTools` returns both tool names. `callTool check_package {name:"safehop-demo-axioslike"}` with fixtures returns text starting with `BLOCK`. `check_install_plan` on clean + axioslike starts with `BLOCK`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement with `@modelcontextprotocol/sdk` `McpServer.registerTool` (or the equivalent in the installed SDK version), using zod input schemas.
- [ ] **Step 4:** Run the tests. Then do a manual check: `claude mcp add safehop -- node <abs>/dist/cli.js mcp`, ask "is safehop-demo-axioslike safe to install?" with fixtures set, and confirm the answer cites `provenance-dropped`.
- [ ] **Step 5:** Commit `feat: MCP server for agent install checks`.

---

### Task 9: Project hardening, CI and README

**Files:**
- Create: `.github/workflows/ci.yml`, `README.md`, `SECURITY.md`, `CONTRIBUTING.md`

- [ ] **Step 1:** CI: Node 22 on ubuntu, with every action pinned to a full commit SHA. Run `npm ci --ignore-scripts`, `npm run build`, `npm test`, then a dogfood step: `node dist/cli.js check $(node -p "Object.keys(require('./package.json').dependencies).join(' ')") --strict` against the live registry.
- [ ] **Step 2:** README, in English. Order: a one-line hook ("Stops your AI agent from installing a poisoned npm version"), a placeholder for the demo GIF, the 3 install paths (CLI, hook snippet, `claude mcp add`), the list of signals with what each catches, an honest limits section (no function-level reachability yet; the incident fixtures are reconstructions), and a comparison table copied from the spec's competitor table.
- [ ] **Step 3:** SECURITY.md: private reporting through GitHub Security Advisories. CONTRIBUTING.md: setup, how to add a signal, how to record a fixture.
- [ ] **Step 4:** Verify: `npm ci --ignore-scripts && npm run build && npm test` all pass locally, and the dogfood command exits 0.
- [ ] **Step 5:** Commit `chore: CI, docs and security policy`.

(Publishing to npm with trusted publishing and OIDC provenance is a separate release step done by the human. Out of scope here.)

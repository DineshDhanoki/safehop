# Safehop: plan v2 (reviewed and corrected)

Source: the Claude Doc "Project 1" (its working name was Dhaal; the project is now **Safehop**). The `Safehop/` folder is empty, so this is a new project.
CLI: `npx safehop scan`. Tagline idea: "Every upgrade is a hop. Make it a safe one."
Name check (2026-12-28): no npm package or GitHub repo found with the exact name "safehop". Still to do before publishing: `npm view safehop`, a GitHub org search and a trademark search.

## Context
An open-source npm security CLI that answers three questions about a project:
1. Which 3 vulnerabilities actually matter?
2. Is the vulnerable code really used?
3. Is the version I'm upgrading to safe to install?

Goals: a trusted, viral open-source project, and real data to make @slurbuilds content from.

## Verdict on v1 of the plan
The direction is right: triage first, deterministic code first, AI only as a helper. Seven problems would have hurt it:

| # | Problem in v1 | Fix in v2 |
|---|---|---|
| 1 | Said "no API key" but also put AI in the core path. These contradict each other. | Core path uses no AI at all. AI is opt-in: `--ai` with the user's own key, or the user's agent does it through MCP (see 6). |
| 2 | "AST finds calls of the vulnerable function." npm advisories in OSV/GHSA almost never name the affected function, so there is nothing to search for. | v1 checks at the **import level**: is the package reached from production code, and through which import chain? Function-level checks only where an advisory lists symbols, with the AI as an optional helper. Say this honestly in the README. |
| 3 | Ranking was KEV > EPSS > CVSS. Most npm advisories are GHSA entries with no CVE, so they have no KEV or EPSS data and the top 3 comes out empty or random. | New order: **malware (OSV `MAL-`) > KEV > EPSS > GHSA severity**, then adjusted down for dev-only packages, deep transitive packages and packages that aren't reachable. Every exploited or malware finding is always shown, even past 3. |
| 4 | The fix-safety signals (package age, install scripts, new dependencies) already exist in npm/pnpm cooldowns and in cve-lite-cli. | Add the signals that catch account-takeover attacks: **the provenance attestation disappears** (older versions had it, the new one doesn't), a new maintainer or publisher, a jump in tarball size, new network or child-process code in the install path. Nobody combines these into one verdict for security fixes. This is the moat. |
| 5 | Supported only package-lock.json. | Support npm and pnpm lockfiles in v1 (pnpm is a large share of modern projects). Use an existing parser library instead of writing one. |
| 6 | Missed the strongest 2026 angle: AI agents run `npm install` without a human checking. | Ship a **Safehop MCP server** plus a Claude Code skill, so agents ask "is X@Y safe?" before installing. Best viral hook, and it covers slopsquatting (agents installing package names that don't exist). |
| 7 | Left out the CI and distribution basics. | Add `--json`, SARIF output (for GitHub code scanning), exit codes for CI, and a GitHub Action. |

Also cut from v1: the shield feature (low value) moves to v1.1 as a few templated hints. PR auto-fix stays in v2.

## Competitors (corrected list)

| Tool | Overlap | Our gap |
|---|---|---|
| OWASP cve-lite-cli | Scanning, fix commands, a cooldown warning | Its warning only reads a cooldown window the user already set. No provenance or maintainer signals, no reachability. |
| Socket CLI / safe npm | Reachability, install-time blocking | Commercial backend, needs an account |
| Aikido Safe Chain | Blocks malware at install time | Tied to their feed; does no triage |
| SafeInstall, safe-npm | Block install scripts | One signal only |
| npm/pnpm/Renovate cooldowns | Package-age gate | Renovate skips its cooldown for security updates, the exact path attackers use |
| Dependabot | Fix PRs | Shows every alert; skips the wait for security fixes |

Positioning: **"Safehop is the one free command that ranks what matters and checks whether the fix itself is a trap. Built for humans and AI agents."**

## Architecture (TypeScript, Node 22, Apache-2.0)
The pipeline is built from pure stages over typed data, so the same input always gives the same output:
`lockfile -> OSV (vulns + MAL) -> rank -> reach (import graph) -> fix-safety -> report`
                                                     `[optional AI verify]`

```
safehop/
  src/cli.ts                 scan | check <pkg@ver> | mcp
  src/lockfile/              npm + pnpm, via an existing parser
  src/intel/osv.ts           querybatch, HTTP/2, disk cache
  src/intel/kev.ts epss.ts   cached daily; works offline from the cache
  src/rank/score.ts          malware > KEV > EPSS > severity, minus dev/transitive/unreachable
  src/reach/imports.ts       oxc-parser import graph from production entry points
  src/fixsafety/             age, scripts diff, deps diff, provenance, maintainer, size
  src/ai/verify.ts           opt-in; must cite file:line or answer "unknown"
  src/report/                terminal, json, sarif
  src/mcp/server.ts          tools: scan_project, check_package
  action/                    GitHub Action
  evals/                     labeled cases and a score script
  fixtures/                  recorded registry/OSV responses + real bad releases (axios-style)
```

Rules: no telemetry. Never run install scripts and never execute the scanned code. Pin and cache every network call so demos are reproducible.

The project's own supply chain has to be beyond question: npm trusted publishing (OIDC) with provenance, 2FA, pinned Actions, and Safehop scanning itself in CI. A compromised security tool is fatal.

## Build order (milestones)

Launch lead is **agent guard** (decided 2026-12-28), so fix-safety and MCP come first:

| Week | Ship | Proof it works |
|---|---|---|
| 1 | `safehop check pkg@ver`: registry metadata plus fix-safety signals, plus a check for MAL advisories and nonexistent package names | flags every replayed bad-release fixture, passes the clean ones |
| 2 | MCP server (`check_package`, `check_install_plan`) + Claude Code skill/hook that runs before `npm install` | Claude Code refuses a poisoned fixture version in a recorded demo |
| 3 | `safehop scan` + rank (npm + pnpm lockfiles), terminal and json output | vulnerable-app shows the correct top 3 |
| 4 | import reachability, SARIF, GitHub Action | Action shows results on a sample repo |
| 5 | evals (start at 30 labeled cases, grow to 50), README, GIF of the agent being blocked | score published in the README |
| 6 | "State of npm fix safety" scan of 30 repos, disclose privately, launch | — |

Tests: integration tests against recorded real responses, not mocks of our own code.

## Viral plan (corrected)
1. **Hook:** "Your AI agent just installed a 2-hour-old version with a new postinstall script. Safehop stopped it." A 20-second GIF of exactly that.
2. **Zero friction:** `npx safehop scan`, no signup, no key, result in under 30 seconds.
3. **Original data:** a "State of npm fix safety" report built from the 30-repo scan, published only after private disclosure.
4. **Recurring content:** "Safehop Watch," a weekly post (and reel) on risky fresh releases from popular packages, generated by Safehop itself. One launch spike becomes a weekly reason to come back.
5. **Launch order:** r/node, r/javascript and dev.to, then Show HN (Tue–Thu, US morning), then Product Hunt. Also submit to the MCP server directories and awesome lists.
6. **Contributors:** 10 good-first-issues (for example yarn and bun lockfiles, new fix-safety signals), plus CONTRIBUTING.md and SECURITY.md.
7. **Targets:** 300 stars and 1k weekly npm downloads in the first 30 days. Fix the README hook if a launch misses.
No bought stars, no inflated numbers.

## What I'll teach along the way
Per milestone: what OSV, GHSA, KEV and EPSS each measure, and why most npm advisories lack a CVE. How lockfiles encode the dependency graph. Why the import graph is honest and function-level reachability is mostly not possible yet. How provenance and trusted publishing work, and why losing them is a red flag. How MCP servers work. How to build an eval set.

## Open decisions
- Decided: lead with the agent guard (MCP).
- Scaffold in `Safehop/` as repo `safehop`: assumed yes.
- After approval, rename Dhaal to Safehop in the Claude Doc too.
- Still to verify before week 1: EPSS API terms, and the VEX-Bench data license.

## Verification
- `npx tsx src/cli.ts scan examples/vulnerable-app` gives the expected top 3.
- `safehop check` flags every bad-release fixture and passes the clean ones.
- `vitest` passes.
- The eval script prints a score.
- The Action shows SARIF results on a test repo.
- The MCP tool can be called from Claude Code.

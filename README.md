# Safehop

**Stops your AI agent from installing a poisoned npm version.**

<!-- Demo GIF: Claude Code tries `npm i safehop-demo-axioslike@1.1.1`, Safehop denies it. -->
![Safehop blocking a poisoned install](docs/demo.gif)

AI coding agents run `npm install` without a human reading what they install. Most supply-chain attacks
on npm look the same from the outside: a hijacked maintainer account publishes a fresh version that adds
an install script, drops its provenance attestation, or comes from a new publisher. Safehop checks every
version npm could pick for the packages a command names, against the public registry and OSV, before the
install runs.

No signup, no API key, no telemetry. Safehop never runs install scripts or package code.

## Install

### 1. CLI

```sh
npx safehop check left-pad@1.3.0 safehop-demo-axioslike@1.1.1
```

```
OK      left-pad@1.3.0
BLOCK   safehop-demo-axioslike@1.1.1
        - 1.1.1 was published 2h ago (under 72h)
        - 1.1.0 had a provenance attestation, 1.1.1 does not: possibly published outside the usual CI
        - 1.1.1 adds a dependency not in 1.1.0: plain-crypto-js
```

(`safehop-demo-axioslike` is a synthetic test package that lives in `fixtures/`. To replay this exact
output from a clone of this repo, run `SAFEHOP_FIXTURES=fixtures SAFEHOP_NOW=2026-12-28T12:00:00Z npm run dev -- check ...`.)

Pass a bare name (`left-pad`) and Safehop checks every version npm could pick for it.

| Exit code | Meaning |
|---|---|
| 0 | every package is ok or warn |
| 1 | at least one block (or warn, with `--strict`) |
| 2 | at least one unknown (could not check), or a usage error |

`--json` prints machine-readable results. Use `--strict` in CI: git, URL and file specs can't be
looked up, so they are `warn`, and only `--strict` turns a warn into a failing exit code.

### 2. Claude Code hook (recommended for agents)

The hook runs before every shell command Claude Code executes. When the command installs npm packages
(`npm i`, `pnpm add`, `yarn add`, `bun add`, `npx`, `pnpm dlx`, `npm create`, and wrapped or chained
forms of these), Safehop checks them first.

Install it once globally, so the hook doesn't download Safehop on every command:

```sh
npm i -g safehop
```

Then add this to `~/.claude/settings.json` (all projects) or `.claude/settings.json` (one project):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell",
        "hooks": [{ "type": "command", "command": "safehop hook claude" }]
      }
    ]
  }
}
```

| Safehop result | What Claude Code does |
|---|---|
| block | the command is denied, with the reason shown to the agent |
| warn, unknown, or a command Safehop cannot fully read | you are asked to approve |
| ok | nothing; your normal permission settings apply |

A network failure, a check that takes longer than 25 seconds, or an error inside Safehop never silently
lets an install through: each one becomes a question to you.

**How the hook reads a command.** Each command is read by a real parser for the shell that will run it:
Bash tool commands by [sh-syntax](https://www.npmjs.com/package/sh-syntax) (the mvdan/sh bash parser),
PowerShell tool commands by PowerShell's own parser, which Safehop starts with the command on stdin and
never runs. Safehop then looks at the exact words each command will receive, including commands inside
pipelines, substitutions, functions, `bash -c`, `pwsh -c`, `eval` and `iex` (three levels deep). Anything
the parser rejects, or any shell feature Safehop does not explicitly understand, is sent to you to approve.

### 3. MCP server (any MCP client)

```sh
claude mcp add safehop -- npx -y safehop mcp
```

Tools:

- `check_package` with `name` and optional `version`
- `check_install_plan` with `packages`, a list of up to 50 specs

The agent is told not to install on block, and to ask you on warn or unknown. MCP depends on the agent
choosing to call the tool, so for Claude Code use the hook as well.

## What Safehop checks

Every check resolves the versions npm could actually install (dist-tags, ranges, `engines` limits), then
compares each one with the version before it and with the last version older than 72 hours.

| Signal | Level | Catches |
|---|---|---|
| `malware` | block | the version has an OSV malware advisory (`MAL-…`) |
| `not-found` | block | the package doesn't exist: a hallucinated or typo name (slopsquatting) |
| `unpublished` | block | the version was removed from npm, often because it was malicious |
| `young-version` | warn | published less than 72 hours ago |
| `new-install-script` | warn | adds a `preinstall`, `install` or `postinstall` script |
| `provenance-dropped` | warn | earlier versions had a provenance attestation, this one doesn't |
| `publisher-change` | warn | published by an account that published none of the previous 5 versions |
| `new-dependency` | warn | adds a dependency, or swaps one to a git, URL or file source |
| `size-jump` | warn | more than doubles in unpacked size (and grows by over 100 KB) |
| `new-package` | warn | the package itself is less than 30 days old |
| `advisory` | warn | the version has known vulnerabilities in OSV |
| `unverifiable` | warn | a git, URL, file or alias spec that can't be looked up on the registry; `unknown` when a range could resolve to more than 5 versions |
| `network` | unknown | the registry or OSV couldn't be reached, so Safehop never says ok |

**Takeover rule:** a version under 72 hours old that also adds an install script, drops provenance or
changes publisher is **blocked**, not warned. That combination is what the ua-parser-js (2021) hijack
looked like. The event-stream (2018) attack came from a maintainer who had been handed the package weeks
earlier, so its malicious 3.3.6 shows a `new-dependency` warning rather than a block.

## Limits

Safehop is honest about what it does not do:

- **No function-level reachability yet.** npm advisories rarely name the vulnerable function, so Safehop
  doesn't claim to know whether vulnerable code is called.
- **The incident fixtures are reconstructions.** npm removed the malicious event-stream 3.3.6 and
  ua-parser-js 0.7.29, so the test data for them is rebuilt from public incident reports. See
  [fixtures/README.md](fixtures/README.md).
- **Variables and substitutions are never resolved.** When a package-manager command or the program name
  depends on `$VAR`, `$(...)` or similar, Safehop can't know the value, so you are asked to approve.
- **Scripts on disk aren't followed.** `bash install.sh` or `./setup.ps1` is not opened and read.
- **`cmd.exe` syntax isn't parsed.** `cmd /c` with a package-manager command in it is sent to you to approve.
- **PowerShell commands take about half a second to check**, because PowerShell's own parser is started
  for each one. Bash commands take about a millisecond.
- **Installs with no package names are not checked.** `npm install`, `npm ci`, `pnpm install` and `yarn`
  install what package.json and the lockfile say. An agent that edits package.json and then runs a bare
  `npm install` is not stopped (`npm pkg set dependencies.…` on the command line is flagged).
- **Only the named packages are checked, not their dependencies.** A new dependency is reported as a
  `new-dependency` signal, but its own versions aren't checked yet.
- **Indirect installs are not seen.** If an agent writes a script that installs packages and then runs
  it, the hook sees only `node script.js`.
- **Project `.npmrc` registry settings are not read.** Safehop checks the public npm registry. Registry
  flags and environment variables on the command itself are detected and sent to you to approve.
- **Private packages are denied.** A package that exists only on a private registry is `not-found` on the
  public one, so the hook denies it.

## How it compares

| Tool | Overlap | What Safehop adds |
|---|---|---|
| OWASP cve-lite-cli | Scanning, fix commands, a cooldown warning | Its warning only reads a cooldown window the user already set. No provenance or maintainer signals. |
| Socket CLI / safe npm | Reachability, install-time blocking | Free and local; no commercial backend or account |
| Aikido Safe Chain | Blocks malware at install time | Not tied to one vendor's feed |
| SafeInstall, safe-npm | Block install scripts | Many signals combined into one verdict |
| npm/pnpm/Renovate cooldowns | Package-age gate | Renovate skips its cooldown for security updates, the exact path attackers use |
| Dependabot | Fix PRs | Checks whether the fix version itself is safe to install |

## Roadmap

`safehop scan` (rank a project's vulnerabilities, npm and pnpm lockfiles), import-level reachability,
SARIF output and a GitHub Action.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md).

## License

Apache-2.0

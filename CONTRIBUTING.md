# Contributing

## Setup

Requires Node 22 or later.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
```

Run the CLI from source with `npm run dev -- check left-pad`. The entry point is `src/bin.ts`; the
commands live in `src/cli.ts`.

Tests replay recorded registry and OSV responses from `fixtures/`, so they run offline and give the same
result every time. To replay them yourself:

```sh
SAFEHOP_FIXTURES=fixtures SAFEHOP_NOW=2026-12-28T12:00:00Z npm run dev -- check safehop-demo-axioslike@1.1.1
```

## Ground rules

- Never run install scripts or package code, in Safehop or in its tests.
- No telemetry, and no network calls other than the npm registry and OSV.
- Write the failing test first. Tests use recorded real responses, not mocks of Safehop's own code.
- Any text that comes from the registry is attacker-controlled: pass it through `clean()` before it reaches
  a terminal, a hook reason or an MCP response.
- When unsure, fail closed: return `unknown` or ask the user, never `ok`.

## Adding a signal

1. Add the id to `SignalId` in [src/types.ts](src/types.ts).
2. Write the signal as a pure function in [src/fixsafety/signals.ts](src/fixsafety/signals.ts) that
   returns a `Signal` or `null`. Diff signals compare a version against a baseline version.
3. Register it in [src/fixsafety/check.ts](src/fixsafety/check.ts): in `DIFF_SIGNALS` if it compares
   two versions, and in `TAKEOVER` only if it should block a version under 72 hours old.
4. Add tests in `test/signals.test.ts` (unit) and `test/check.test.ts` (against a fixture).
5. Add a row to the signal table in [README.md](README.md).

## Recording a fixture

```sh
npx tsx scripts/record-fixture.ts <package> [versions...]
```

This fetches the live packument, keeps only the fields Safehop reads, and records the OSV answer for
each version into `fixtures/registry/` and `fixtures/osv/`. With no versions it keeps the last 6.

Add a row to [fixtures/README.md](fixtures/README.md) saying whether the fixture is real, reconstructed or
synthetic, where it came from and when it was recorded. A reconstructed fixture must link its public
source.

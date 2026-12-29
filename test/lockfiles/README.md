# Lockfile test fixtures

Real lockfiles, generated without installing anything (no install scripts run), on 2026-12-29.

| File | Generated with |
|---|---|
| npm/real-v3.json | npm 10.9.9: `npm install --package-lock-only --ignore-scripts` |
| pnpm/v6.yaml | `npx pnpm@8.15.9 install --lockfile-only --ignore-scripts` |
| pnpm/v9.yaml | pnpm 10.32.1: `pnpm install --lockfile-only --ignore-scripts` |
| pnpm/v9-two-docs.yaml | `npx pnpm@11 install --lockfile-only --ignore-scripts --dir <project>` (11.29.1) with `devEngines.packageManager` set, so pnpm writes a boot document first |

package.json used: dependencies `debug@4.3.4`, `my-ms: npm:ms@2.0.0` (alias), `react@18.2.0`, `react-dom@18.2.0` (peer suffix); devDependencies `minimist@1.2.5`. The npm file has no react/react-dom.

Other fixtures in the tests are small hand-written lockfiles inside the test files.

# Fixtures

Recorded or reconstructed registry/OSV responses, replayed by `replayFetchJson` in tests and demos
(`SAFEHOP_FIXTURES=fixtures`). Packuments are trimmed to the fields Safehop reads.

| Fixture | Kind | Source | Recorded |
|---|---|---|---|
| registry/left-pad.json | real | registry.npmjs.org via scripts/record-fixture.ts | 2026-12-28 |
| registry/react.json | real (clean control) | registry.npmjs.org via scripts/record-fixture.ts | 2026-12-28 |
| registry/lodash.json, osv/lodash@4.17.2x/4.18.x | real | registry.npmjs.org + OSV via `scripts/record-fixture.ts lodash 4.17.20 4.17.21 4.17.23 4.18.0 4.18.1` (fix versions for the scan tests) | 2026-12-29 |
| registry/event-stream.json | real 3.3.4/3.3.5 + **reconstructed 3.3.6** | 3.3.6 was removed from npm. Rebuilt from public incident reports: published by `right9ctrl`, adds `flatmap-stream`. The real record shows `right9ctrl` already published 3.3.5. https://github.com/dominictarr/event-stream/issues/116 | 2026-12-28 |
| registry/ua-parser-js.json | real 0.7.27/0.7.28 + **reconstructed 0.7.29** | 0.7.29 was removed from npm. Rebuilt from GHSA-pjwm-rvh2-c87w: the hijacked maintainer account published it with a `preinstall` miner/stealer | 2026-12-28 |
| registry/safehop-demo-* | synthetic | Hand-written demo packages. Demo clock `SAFEHOP_NOW=2026-12-28T12:00:00Z`. `axioslike` = provenance dropped + new dependency 2h after publish; `clean`; `warn` = one new dependency; `malware` = OSV MAL advisory; `clean@2.0.1` = unpublished | 2026-12-28 |
- `safehop-demo-engines` (synthetic): `latest` 1.1.0 is clean but declares `engines.npm: ">=99"`, so npm skips it and installs 1.0.1, published 2h before the demo clock with a new `postinstall`. Tests that Safehop checks every version npm could pick, not only `latest`.
| osv/flatmap-stream@0.1.1.json | real | api.osv.dev `/v1/query` via curl | 2026-12-29 |
| osv-vulns/&lt;id&gt;.json | real | api.osv.dev `/v1/vulns/<id>` via curl, verbatim: every lodash@4.17.20 and flatmap-stream@0.1.1 advisory (incl. MAL-2025-20690) | 2026-12-29 |
| osv-vulns/SAFEHOP-WITHDRAWN-1.json | **synthetic** | Copy of GHSA-r5fr-rjxr-66jc with a new id, no aliases and `withdrawn` set, to test withdrawn handling | 2026-12-29 |
| kev.json | real, trimmed | CISA KEV feed (CC0), envelope kept, only the CVE-2025-29927 (Next.js) entry | 2026-12-29 |
| epss/CVE-2021-23337.json | real | api.first.org EPSS API via curl. EPSS scores from FIRST.org (https://www.first.org/epss) | 2026-12-29 |

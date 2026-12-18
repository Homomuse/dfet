# dFET L0 Verification

Generated: 2026-12-18T12:18:17.869Z

**Gate A: NO-GO.** This report records the current local candidate, not a public release approval.

- Overall status: **PASS**
- releaseReviewReady: **true** (not a public GO)
- releaseStatus / verifier exit: **PENDING** / **0**
- Source provenance: `worktree-dirty`
- Source commit: `83a54b295eb31e5f1ad248a8d752a513343f5c65`
- Dirty worktree: `true`
- Payload file-set SHA-256: `cf1d9c15a473006c8310128a6dfbf4cb3dc3ac56dc160d453ba291b5bdc83482`
- Node / npm: `v24.22.1` / `11.12.1`
- OS: `darwin 25.6.0 (arm64)`

## Commands

| Command | Status | Exit | Duration (ms) | Reproduce |
|---|---:|---:|---:|---|
| scan | PASS | 0 | 163 | `bash scripts/dfet/scan-l0.sh "$DFET_CANDIDATE_DIR"` |
| install | PASS | 0 | 34739 | `npm ci --no-audit --no-fund` |
| core-build | PASS | 0 | 2558 | `npm --prefix packages/core run build` |
| core-test | PASS | 0 | 33101 | `npm --prefix packages/core test -- --runInBand` |
| runtime-build | PASS | 0 | 3917 | `npm --prefix packages/runtime run build` |
| audit-production | PASS | 0 | 989 | `npm audit --omit=dev --json --registry=https://registry.npmjs.org/` |
| audit-full | REVIEWED | 1 | 17894 | `npm audit --json --registry=https://registry.npmjs.org/` |
| glob7-reachability | PASS | 0 | 122 | `node packages/runtime/scripts/dependency-audit-glob7.cjs` |
| core-node | PASS | 0 | 1409 | `npm --prefix packages/core run test:node` |
| runtime-test | PASS | 0 | 16934 | `npm --prefix packages/runtime test` |
| runtime-headless | PASS | 0 | 1032 | `npm --prefix packages/runtime run test:headless` |
| optional-browser-assets | PASS | 0 | 10862 | `node packages/runtime/scripts/optional-browser-file-smoke.mjs` |
| import-smoke | PASS | 0 | 555 | `node packages/runtime/scripts/import-smoke.mjs` |
| type-smoke | PASS | 0 | 461 | `node_modules/.bin/tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --skipLibCheck packages/runtime/scripts/import-smoke.ts` |

Install and test commands are under `verification/commands/`; absolute paths and credential-like values are redacted.

Post-verification scan: **PASS** (exit 0).

## Release blockers

| ID | Severity | Status | Next action |
|---|---|---|---|
| SEC-01 | P0 | PASS | CSPRNG, source failure, V2 round-trip and legacy Headless evidence are required; scan absence alone is insufficient. |
| SEC-02 | P0 | PASS | Default sodium/Worker integrity, negative loading, OPTIONAL assets, and application tamper evidence are required. |
| SEC-03 | P0 | NOT-APPLICABLE | Private Proxy credential handling is an independent security process; candidate disclosure scans remain mandatory. |
| ENG-01 | P0 | PASS | Current default Core suite must pass without filtering valid tests. |
| ENG-02 | P0 | PASS | Package exports, types, no-alias imports and supported Node engines are required. |
| ENG-03 | P0 | PASS | OPTIONAL browser-file assets and real-browser positive/negative paths are required. |
| OPS-01 | P0 | PASS | Current online production/full audits and all remaining advisory dispositions passed; actual audit exit codes and development residuals remain recorded. |
| LEGAL-01 | P0 | PASS | Approved structured evidence must match the final MIT, NOTICE, public texts and fixture boundary. |
| DOC-01 | P0 | PASS | WP6 review plus final snapshot hashes, links and current public behavior are required. |
| DOC-03 | P0 | PASS | A2A extension-layer positioning and recipient plaintext boundaries must match the final snapshot. |
| REF-03 | P0 | PASS | Proxy content confidentiality, metadata, authorization and availability boundaries must match the final snapshot. |
| DEPLOY-01 | P0 | PASS | Neutral defaults, deployment tests and actual application regression evidence are required. |
| REL-03-PREP | P0 | PASS | Repository, support policy and public activation responsibility must be approved; API verification is not claimed. |
| REL-03-ACTIVATE | P0 | NOT-APPLICABLE | Owner must enable and test private vulnerability reporting after public visibility and before announcement. |
| GOV-02 | P0 | PASS | Canonical, independent curated snapshots, no automatic sync, same-commit preview/approval/public and read-only collaboration are required. |
| DIST-01 | P0(M4) | PASS | WP8 success, wrong-seed, ciphertext tamper and Owner-offline evidence; not an additional L0 Gate A requirement. |
| DIST-CLI-01 | P0 | PASS | The prescribed test:headless:e2e command must pass with a synthetic JSON fixture, 11 stages, circuit transport, and plaintext SHA-256 evidence. |
| REL-01 | P0 | NOT-APPLICABLE | Clean-room acceptance and formal Gate A signing are subsequent work, not performed by WP8. |

## Follow-up ownership

- **Engineering:** close reproducible default-test, package-contract, asset, dependency, and deployment findings without filtering valid tests.
- **Owner / legal:** approve LICENSE, NOTICE, package licenses, fixture and media authorization, README, SECURITY, and any asset grants.
- **Security owner offline:** verify and rotate live credentials through the production secret-management process. This task did not read, print, or rotate production credentials.

The scanners cover finite local rules only. No rule hit is proof of absence, and no individual passing command is a Gate A decision.

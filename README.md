# dFET L0

> **0.1.0 source snapshot.** This repository contains the curated dFET L0 implementation, tests, and verification evidence. It is not an npm-published SDK. No independent security audit is claimed.

dFET is an open protocol and reference implementation for **controlled, end-to-end encrypted data distribution**. It is intended to let a sender deliver encrypted data to an authorized recipient while keeping content encryption at the edge and making deployment choices explicit.

dFET is a tool and protocol building block, not a hosted data platform. The data plane is P2P by default; deployers decide whether and how much to use centralized discovery, authentication, signaling, or relay services.

This L0 snapshot contains:

- `@dfet/core` and `@dfet/runtime` source;
- the public protocol candidate in [`specs/protocol.md`](specs/protocol.md);
- the [Core data and cryptographic architecture guide](packages/core/ARCHITECTURE.md), including key derivation, byte formats, and failure boundaries;
- tests, golden vectors, package-entry checks, and verification evidence;
- the [0.1.0 snapshot changelog](CHANGELOG.md);
- MIT licensing, third-party notices, and a [security policy](SECURITY.md).

It does **not** contain the Homomuse application, the complete production Proxy, a public reference deployment, a hosted service, or a browser demonstration. Those are not required to audit the minimal L0 protocol and reference implementation.

## Requirements

- Node.js **>=22.19.0** and npm **>=9.0.0**. Declared dependency engines are part of the support contract; do not hide `EBADENGINE` or downgrade dependencies merely to suppress it.
- Dependencies come only from the public npm registry. `package-lock.json` is generated independently for this minimal workspace.
- Core and Runtime are both version **0.1.0**. Runtime resolves Core through the workspace link declared in the lockfile.
- No pre-built `dist` or `node_modules` is exported. Build Core before Runtime.

## Install, build, and test

Run from the repository root:

```bash
npm ci --no-audit --no-fund
npm --prefix packages/core run build
npm --prefix packages/core test -- --runInBand
npm --prefix packages/core run test:node
npm --prefix packages/runtime run build
npm --prefix packages/runtime test
npm --prefix packages/runtime run test:headless
```

Validate the actual package exports and declaration resolution without a bundler alias:

```bash
DFET_IMPORT_SMOKE_PUBLIC=1 node packages/runtime/scripts/import-smoke.mjs
node_modules/.bin/tsc --noEmit --target ES2022 --module NodeNext \
  --moduleResolution NodeNext --skipLibCheck packages/runtime/scripts/import-smoke.ts
```

The import smoke performs a real local-sodium encryption round trip and tamper rejection. It also checks that OPTIONAL browser-file and EXPERIMENTAL PQ code load only through their explicit entries.

The included verification reports record the actual commands, environment, exit codes, and results for this snapshot. Historical results are not substituted for a later snapshot.

## Package entry boundaries

```ts
import { HomoEncCore } from '@dfet/core';
import { HomoEncCore as NodeHomoEncCore } from '@dfet/core/node';
import { HomoEncFile } from '@dfet/core/browser-file';
import { deriveShareKey } from '@dfet/core/experimental';
import { P2PClient } from '@dfet/runtime';
import { headlessOpen } from '@dfet/runtime/headless';
```

| Entry | Status and boundary |
|---|---|
| `@dfet/core` | Default public protocol primitives, codec, upload Worker support, and OPRF math. Does not expose media adapters, a streaming player, OPTIONAL browser-file, or EXPERIMENTAL PQ. |
| `@dfet/core/node` | Node entry using local `libsodium-wrappers-sumo`; not the browser script loader. |
| `@dfet/core/browser-file` | OPTIONAL. Output adapters, Worker, and StreamSaver assets are a separate deployment and authorization concern. Not loaded by the default or Headless entry. |
| `@dfet/core/experimental` | EXPERIMENTAL PQ/V3.1 client material only. Not connected to the default V2 path and not an enabled post-quantum security claim. |
| `@dfet/runtime` | Reference transport, upload, OPRF HTTP transport, and share-link implementation. It is not a complete Proxy or Owner deployment. |
| `@dfet/runtime/headless` | Structured-Capability Headless Open for Node. Does not load DOM, browser Workers, StreamSaver, Electron, media adapters, or a streaming player. No Headless Seal is claimed. |

ShareLinkGenerator requires an explicit `baseUrl`. No external thumbnail is inserted by default. ICE defaults to an empty list; any STUN service must be explicitly configured by the deployer.

## Support and verification matrix

This matrix describes the current snapshot, not universal platform support.

| Area | Current support and evidence boundary |
|---|---|
| Node.js | `>=22.19.0`; the included verification report records the actual isolated Node environment used for this snapshot. |
| npm | `>=9.0.0`; the independent lockfile and clean-installation command are included. |
| Core default and Node entries | Source, commands, and test suites are included. The verification report records their actual build and test results. |
| Runtime default and Headless entries | Source, commands, and test suites are included and covered by the same verification report. Public tests do not imply that a complete public Proxy/Owner deployment is included. |
| Real Headless Open | Requires deployment-specific Owner, discovery/OPRF, and transport services. Existing private integration evidence is not represented as a public one-command deployment. |
| OPTIONAL browser-file | Verification evidence includes a real-Chrome normal path and fail-closed asset negatives. Support for every browser, media format, or deployment is not claimed. |
| EXPERIMENTAL V3.1 | Explicit experimental entry only. No default enablement, complete V3 deployment, or post-quantum security guarantee is claimed. |
| Operating systems and CPU architectures | Only environments recorded in the applicable verification evidence are claimed. Universal OS/architecture support is not implied. |

## Security and trust boundaries

Read [`specs/protocol.md`](specs/protocol.md) §8 and [`SECURITY.md`](SECURITY.md) together with this section.

### What the design protects

Under a correct client, high-entropy secrets, uncompromised endpoints, intact execution assets, and correct deployment:

- plaintext content is encrypted at the client edge;
- the Share Link places `shareSeed` in the URL fragment, which is not sent in normal HTTP requests;
- Headless consumers use structured local Capability input rather than a browser URL;
- Owner handles ciphertext and blinded OPRF material but should not receive DEK, ShareKey, `shareSeed`, or plaintext;
- Proxy does not receive plaintext, DEK, ShareKey, `shareSeed`, or the unblinded OPRF result in the normal protocol flow;
- public L0 random credentials use a CSPRNG, and default execution assets are self-hosted with explicit integrity contracts.

These are bounded implementation and protocol properties, not unconditional guarantees or an independent audit conclusion.

### What remains trusted or visible

- An authorized recipient receives plaintext and can copy or redistribute it. dFET is not DRM and does not prevent secondary distribution.
- Revocation affects future access; it cannot retrieve plaintext or ciphertext already delivered.
- Proxy and related services may see shareToken, account/node bindings, IP addresses, access times, request intent, counts, and link preview metadata.
- Proxy and deployment services can affect privacy, credentials, authorization, account security, and availability. “Content confidentiality does not depend on Proxy secrecy” does not mean “Proxy is completely zero trust.”
- Owner availability and deployment connectivity matter. No universal NAT traversal, offline open, or center-hosted content fallback is promised.
- Secret scanning, unit tests, golden vectors, and limited integration tests cover finite paths and do not prove the absence of all vulnerabilities or misconfigurations.

## Reproducibility and verification evidence

- `release-manifest.json` records source provenance, exact file hashes, exported and curated adaptations, the independently generated lockfile, and exclusions.
- `verification/l0-report.json` and `verification/l0-report.md` record the candidate verification commands, environment, results, and remaining issues.
- Public golden replay is reproducible from checked-in vectors; private production vector generation is not part of this snapshot.
- [`specs/protocol.md`](specs/protocol.md) is a public protocol candidate derived from the current implementation. Compatibility and security claims must be evaluated against the exact source snapshot.

## Licensing, fixtures, and security response

First-party code is MIT licensed. Directly bundled third-party assets retain their licenses and provenance in `packages/core/assets/THIRD_PARTY_NOTICES.md`.

Public tests use deterministic bytes, checked-in golden vectors, and synthetic JSON; no user-supplied image or brand asset is required.

GitHub Private Vulnerability Reporting is the selected response channel for the current public 0.x line, with best-effort handling and no fixed SLA. See [`SECURITY.md`](SECURITY.md) for its current activation status and reporting instructions.

## Current limits

- No complete production Proxy, Owner application, public Relay, public reference-node deployment, hosted service, Homomuse application, or browser Demo is included.
- A complete end-to-end share creation and opening flow cannot be reproduced from this repository alone; it requires compatible external Owner, discovery/OPRF, transport, and Relay services as applicable.
- The complete `@dfet/sdk` is not included, and this snapshot does not publish the `@dfet/*` packages to npm.
- No Headless Seal is claimed.
- No complete dual-framework Agent Demo is claimed by this L0 snapshot. Any later Agent artifact is reviewed and released independently.
- V3.1 is EXPERIMENTAL and disabled by default; V2 is the default public protocol path.
- The snapshot has not undergone an independent security audit or formal verification.

A successful build, import, test command, or documentation review is not an independent security audit or a universal deployment guarantee. Use the verification evidence for this snapshot to assess its actual coverage.

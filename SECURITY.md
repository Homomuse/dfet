# Security Policy

> Reporting mechanism: GitHub Private Vulnerability Reporting for [Homomuse/dfet](https://github.com/Homomuse/dfet).
> Current status: **PENDING ACTIVATION**. No active vulnerability-reporting channel is claimed until this status is changed to ACTIVE and the verified reporting link is provided below.

## Reporting a vulnerability

When the reporting status above is ACTIVE:

1. Open the verified private reporting link in this section.
2. Use GitHub's private report form. Do not open a public issue for an unpatched vulnerability.
3. Provide a minimal, safe reproduction and the affected version or source commit.

While the status is PENDING ACTIVATION, do not send sensitive material through public issues, pull requests, or other public channels. The repository URL identifies the project but does not imply that private reporting is already active.

Do not include real credentials, production secrets, private user content, or unredacted production logs in a report. Use synthetic reproduction material wherever possible. If sensitive evidence is essential, provide only the minimum necessary through the private report and do not paste it into public issues, pull requests, chat, or test fixtures.

## Supported versions and response commitment

Unless the release documentation states otherwise:

- security support covers only the **current public 0.x release**;
- older development snapshots, private candidates, and downstream deployments are not automatically supported;
- responses are **best effort**, with no fixed response-time or remediation SLA;
- deployers remain responsible for production credential rotation, secret management, configuration, updates, and their own incident response.

The maintainers will use the following process on a best-effort basis:

1. review the private report and reproduce it from safe, minimal evidence;
2. assess affected versions, preconditions, impact, and available mitigations;
3. prepare and verify a fix or document why the report is outside the supported scope;
4. coordinate release and disclosure with the reporter where reasonably possible;
5. record the resolution in the release notes or security advisory without exposing secrets or sensitive user data.

No outcome, timeline, bounty, or fix is guaranteed merely by submitting a report.

## Verification boundary

Local scanners check a finite set of paths, file types, credential patterns, internal references, and known security anti-patterns. A rule-scope pass does not prove the absence of secrets or vulnerabilities. Automated scanning does not replace manual review of media, fixture provenance, third-party licenses, or production credential rotation.

This source snapshot has not undergone an independent security audit or formal verification. Unit tests, golden vectors, and integration tests provide implementation evidence only within their actual coverage.

The included `verification/l0-report.json` records the verification scope and results for this snapshot. Evaluate security claims against the exact source and its recorded environment rather than treating a scanner or test result as a universal guarantee.

## Security properties and preconditions

Read the threat model in [`specs/protocol.md`](specs/protocol.md) §8. Security claims depend on a correct client, high-entropy secrets, uncompromised endpoints, intact execution assets, and correct deployment.

Under those preconditions, the normal protocol flow is designed so that Owner and Proxy do not receive plaintext, DEK, ShareKey, `shareSeed`, or the unblinded OPRF result. This does not remove their roles in metadata privacy, authorization, account security, or availability.

## Security properties not claimed

- Authorized recipients receive plaintext and can copy or redistribute it; dFET is not DRM.
- Revocation applies to future access and cannot retrieve plaintext or ciphertext already delivered.
- Access metadata, credentials, authorization, and availability may still depend on deployed services.
- “Content confidentiality does not depend on Proxy secrecy” does not mean that the complete system is “zero trust.”
- V2 does not claim post-quantum confidentiality or verifiable OPRF evaluation. V3.1 is EXPERIMENTAL and not enabled by default.
- Offline Owner availability, universal NAT traversal, and support for every browser or media format are not guaranteed.
- A central service must not return plaintext, partial plaintext, or ciphertext as a fallback that disguises an unavailable Owner as a successful P2P open.

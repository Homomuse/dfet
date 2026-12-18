# dFET Protocol v1

> Status: v1.3-public-candidate
> Release boundary: this is the public protocol candidate for minimal L0. It does not establish an independent security-audit result or a production-deployment guarantee.  
> Normative scope: Share Link V2, Block-Transfer 2.1.0, OPRF exchange, and V2 ShareKey derivation. V3.1 is explicitly EXPERIMENTAL and disabled by default.  
> Implementation relationship: this contract is extracted and versioned from the published implementation and tests. Implementations may differ internally, but compatibility claims must satisfy the same public contract.

The companion implementation map is `packages/core/ARCHITECTURE.md`. It describes data objects, key wrapping, chunk encoding, metadata visibility, and failure cleanup in greater detail.

---

## 0. General model

dFET defines interactions among four roles:

| Role | Responsibility | Protocol position |
|---|---|---|
| Sharer | Publishes content: encrypts, wraps keys, uploads, and creates links | Client |
| Owner | Custodies encrypted objects, evaluates blinded OPRF inputs, enforces authorization, and serves blocks | User-controlled node |
| Viewer | Resolves links, performs OPRF, downloads ciphertext, and decrypts locally | Client |
| Proxy | Provides authentication, discovery, signaling, and relay functions | Replaceable service; deployment shape is chosen by the deployer |

**Target security boundary, assuming correct clients, high-entropy seeds, uncompromised endpoints, intact execution assets, and a correct deployment:**

1. Share Link V2 carries shareSeed in the URL fragment, which is not sent in the normal HTTP request target. Headless callers must pass equivalent secrets through a structured local Capability, not through URLs, logs, traces, or centralized services.
2. Owner processes content ciphertext, metadata JSON containing EncryptedDEK, and blinded OPRF elements. The normal protocol flow does not give Owner the ShareKey, DEK, or content plaintext. Metadata JSON is not encrypted as a whole; its visible fields follow Section 8.
3. The normal flow does not give Proxy plaintext, DEK, ShareKey, shareSeed, or the unblinded OPRF output. Proxy still handles credentials and metadata and affects authorization, privacy, and availability; it is not "fully zero trust."
4. The default compatibility path is V2. V3.1 must not be enabled by default before its implementation and deployment prerequisites have been independently accepted.
5. The inherited `.homoenc1763` local-file container is not part of this online protocol. See Appendix A of `packages/core/ARCHITECTURE.md`.

These are boundaries that implementations and deployments must verify, not unconditional guarantees independent of endpoint security, randomness, asset integrity, or operational correctness. An authorized Viewer obtains plaintext and can redistribute it; dFET is not DRM.

**Versioning rule:** sections carry their own version context. New fields within an existing version must be optional and ignored by old implementations where compatibility requires it. Breaking changes must advance the link `v` value and apply the relevant downgrade protections (Section 5.5).

---

## 1. Share Link V2

### 1.1 URL shape

The current generator constructs:

```text
<baseUrl>/s/<shortId>?v=2&t=<shareToken>&title=<t>&desc=<d>&count=<n>&type=<k>[&thumb=<u>][&exp=<ts>]#<fragment>
```

`baseUrl` must be explicitly supplied by the deployer. The public Runtime has no built-in official-site default. `shortId` is a locator, not an authorization credential.

### 1.2 Query: public preview and access fields

Query fields are exposed to the relevant services and network path as part of the URL. They must not contain user secrets or sensitive content.

| Parameter | Meaning | Current contract |
|---|---|---|
| `v` | Link-format version | Required; `2` |
| `t` | shareToken access credential | Required; generated as `share_token_` plus 32 lowercase hex characters |
| `title` / `desc` | Preview title / description | URL-encoded |
| `count` | Number of content items | Integer |
| `type` | Content classification | `1` = image, `2` = video, `3` = mixed |
| `thumb` | Optional preview thumbnail URL | Omitted unless explicitly supplied; no default external image request |
| `exp` | Optional preview/link expiration | **Milliseconds since the Unix epoch**, matching `Date.now()` in the current implementation |

The current generator sets `exp = Date.now() + expiresIn`, where `expiresIn` is expressed in milliseconds. The parser reconstructs `preview.expiresAt`, and the local expiration check compares it with `Date.now()`. Server-side authorization expiry is a separate deployment concern and must not be inferred solely from this preview field.

### 1.3 Fragment: sensitive payload

```json
{
  "v": 2,
  "d": {
    "c": "<metadataCID>",
    "s": "<shareSeed>",
    "i": "<shareId>",
    "n": "<nonce>",
    "h": "<checksum>"
  }
}
```

| Key | Meaning |
|---|---|
| `c` | metadataCID, the content address of the metadata object |
| `s` | shareSeed, the client OPRF input |
| `i` | shareId, generated as `share_<timestamp>_<shortId>` |
| `n` | Optional 16-byte random nonce encoded as 32 hex characters |
| `h` | Optional short additive checksum; not a cryptographic content authenticator |

Encoding:

```text
JSON → UTF-8 → Base64 → base64url without padding
```

This encoding provides no encryption. The decoder also accepts the historical fragment shape that carries preview fields, while the current generator emits the compact `d`-only shape and places preview data in the query.

### 1.4 Compatibility constraints

- **Fragment confidentiality:** do not depend on server redirects to preserve or migrate sensitive fragments. Use a client-side migration page when migration is required.
- **V1:** historical `/viewer/share/<cid>?token=&seed=` links are deprecated and are not accepted by the current V2 parser.
- **Alternate `/s/` representations:** a Proxy-generated preview/OG page is distinct from the client fragment contract and must not be treated as a substitute for it.

---

## 2. Block-Transfer `/homomuse/block-transfer/2.1.0`

Block-Transfer is the application-layer libp2p protocol between Sharer/Viewer clients and an Owner, either directly or through Circuit Relay v2.

### 2.1 Message framing

**Request:**

```text
REQUEST <OPERATION> <VERSION>\n
<Header-Key>: <Header-Value>\n
...\n
\n
<body>
```

**Response:**

```text
<STATUS> <VERSION>\n
<Header-Key>: <Header-Value>\n
...\n
\n
<body>
```

- `VERSION` defaults to `2.1.0`; successful responses use status `OK`, while failures use an error status string.
- If `Chunk-Size` is present, the body is that many raw bytes.
- Otherwise, if `Content-Length` is present, the body is that many UTF-8 bytes parsed as JSON.
- Otherwise, the implementation reads to the end of the stream and parses the remaining bytes as JSON, using `{}` for an empty body.
- Header keys are case-sensitive in the published codec. `Content-CID` is used by `GET_INFO`.

### 2.2 Operation set

| Operation | Direction | Request body / key headers | Purpose |
|---|---|---|---|
| `AUTH` | Client → Owner | `{token, target_cid?}` | First message after connection; Owner validates the Proxy-issued temporary credential and authorization. Failure closes the stream. |
| `UPLOAD_CHUNK` | Sharer → Owner | Raw encrypted-chunk bytes with upload headers | Upload one serialized chunk |
| `COMPLETE_UPLOAD` | Sharer → Owner | Completion fields | Finalize upload; Owner adds the object to IPFS and returns its CID |
| `SHARE_METADATA` | Sharer → Owner | Share metadata | Create or update share metadata |
| `UPDATE_SHARE` | Sharer → Owner | `{shareToken, userId, updates}` | Update title, permission, or policy fields |
| `GET_INFO` | Viewer → Owner | Empty body; `Content-CID` header | Query encrypted-content information such as size or type |
| `GET_BLOCK` | Viewer → Owner | `{cid}` and optional range fields | Retrieve encrypted content by CID for download or streaming |
| `VERIFY_CREATOR` | Sharer → Owner | `{shareToken, userId}` | Verify that the requester is the share creator |
| `REVOKE_SHARE` | Sharer → Owner | `{shareToken, userId}` | Revoke the share after creator validation and clear active authorization state |
| `GET_SHARE_STATS_AGGREGATED` | Sharer → Owner | `{shareToken, userId}` | Retrieve aggregate view/download statistics after creator validation |

A connection stream is reused serially. Operations other than `AUTH` require successful authentication. Framing or stream failures require a new stream and a fresh `AUTH` before further operations.

---

## 3. OPRF exchange V2

ShareKey derivation uses a Ristretto255 OPRF exchange: the client blinds its input, Owner evaluates the blinded element, and the client unblinds and validates the result. Blinding hides the original seed input; it does not make request metadata anonymous or unlinkable.

### 3.1 HTTP transport through Proxy

```text
POST <proxyBaseUrl>/oprf
Authorization: Bearer <temporary-auth-token>   // when supplied
Content-Type: application/json

{
  "request_id": "<uuid>",                       // optional
  "blinded_element": "<base64(32B)>",
  "share_token": "<shareToken>",
  "intent": "PLAY" | "DOWNLOAD",              // optional
  "jwt": "<viewerJWT>",                         // optional
  "user_id": "<uid>",                          // optional
  "nickname": "<nick>",                        // optional
  "anon_id": "<per-share-anonymous-id>",        // optional; not a security mechanism
  "timeout": 30                                // optional, seconds
}

→ 200 { "request_id": "...", "success": true,  "result": "<base64(32B)>" }
→ 200 { "request_id": "...", "success": false, "error": "<msg>" }
```

The Runtime includes optional fields only when supplied. `timeout` defaults to 30 seconds. A non-success HTTP response or a JSON response with `success: false` fails the exchange.

In the surrounding deployment, Proxy validates the shareToken and relays the request to the selected Owner over its established control channel. Owner evaluates the blinded element and returns the result through the same path. Viewer uses `intent` to distinguish playback from download for authorization and auditing; Sharer does not need to send it.

### 3.2 Client-side cryptographic steps

```text
I = hashToGroup(shareSeed)
  = ristretto255_from_hash(SHA-512(UTF8(shareSeed)))

X = [r]I          // r is a random scalar retained by the client
Y = [sk_O]X       // Owner evaluates with its long-term secret
Z = [r^-1]Y       // client unblinds and validates the result
```

The client sends `X`, not shareSeed. The implementation rejects invalid evaluation points and invalid unblinded results.

---

## 4. Default V2 key derivation and use

### 4.1 ShareKey Finalize

```text
ShareKey = SHA-512(
  BE16(len(seedBytes)) || seedBytes ||
  BE16(len(Z))         || Z         ||
  "Finalize"
)[0:32]

seedBytes = UTF8(shareSeed)
```

- `Z` is the 32-byte unblinded OPRF output.
- shareToken is not an input to this formula.
- Reference implementation: `packages/core/src/homokey.ts`, function `finalizeKey`.
- Runtime represents the resulting 32-byte ShareKey as a Base64 string.

### 4.2 DEK wrapping-key normalization

Before wrapping or unwrapping a DEK, Core normalizes the Base64 ShareKey string:

```text
WrapKey = crypto_generichash(
  outlen = 32,
  input  = UTF8(Base64(ShareKey)),
  key    = none
)
```

This representation and normalization step are part of current client compatibility. Core uses WrapKey for EncryptedDEK XChaCha20-Poly1305 and `crypto_auth`; it does not use ShareKey directly to encrypt content chunks.

Each content item has its own random 32-byte DEK. EncryptedDEK is stored in metadata, while the DEK encrypts the content chunks. Owner stores ciphertext and wrapped key material, not the unwrapped DEK in the normal flow. See `packages/core/ARCHITECTURE.md` Sections 5 and 6 for the complete key schedule and byte formats.

---

## 5. EXPERIMENTAL V3.1 — disabled by default

> This section records experimental design and client primitives. It is not a default V2 capability claim.  
> The public candidate exports these materials only through `@dfet/core/experimental`; the default entry point and V2 flow do not enable them.  
> Complete V3.1 share creation, Owner behavior, deployment, downgrade handling, and end-to-end compatibility require separate acceptance. No post-quantum security guarantee is enabled by this candidate.

### 5.1 Hybrid derivation

```text
ShareKey = HKDF-SHA256(
  ikm  = Z || ssPq,
  salt = UTF8(shareSeed),
  info = "homomuse/sharekey/v3",
  L    = 32
)
```

`ssPq` is a 32-byte ML-KEM-768 shared secret. During experimental share creation, the Sharer encapsulates to the Owner PQ public key `pqPk`, producing `(pqKemCt, ssPq)`. The 1088-byte `pqKemCt` is carried in metadata; `ssPq` remains local.

The experimental design goal is to combine the classical OPRF-derived component with a lattice-KEM component so that the ShareKey remains protected if only one component fails, under the stated cryptographic assumptions. This is a design objective, not an audit conclusion for the default implementation.

### 5.2 Wrapped Owner response

For each experimental open, the Viewer performs a fresh encapsulation:

```text
(sessionCt, ss2) = Encaps(pqPk)
request  = sessionCt(1088B) || shareToken
response = nonce(24B) || AEAD_ss2(ssPq, AAD = pqKemCt)   // 72 bytes total
```

The response avoids sending `ssPq` directly through the classical transport channel. AAD binds the response to `pqKemCt`. AEAD is XChaCha20-Poly1305; modification, substitution, or AAD mismatch causes decryption to fail rather than silently succeed.

### 5.3 Restricted decapsulation oracle

- The caller does not submit `pqKemCt`. Owner looks it up in its local metadata registry using shareToken and only decapsulates the ciphertext associated with the authorized share.
- This restricts a free-choice decapsulation interface to a fixed, share-associated input. `sessionCt` remains an ordinary fresh KEM encapsulation input.

### 5.4 Rate limiting

Gated decapsulation attempts must be rate-limited per shareToken. Exact limits and enforcement are Owner deployment responsibilities and are not standardized by this L0 candidate.

### 5.5 Fail-closed version handling

- The fragment `v` field carries the version: `2` for V2 and `3` for V3.1.
- A V3.1 implementation receiving `v=3` without valid `pqKemCt` metadata must fail and must not fall back to V2.
- A V3.1 implementation receiving `v=2` with V3 metadata markers must treat the combination as a downgrade or modification and fail.
- Experimental V3 metadata fields are `{version: 3, pqKemCt: Uint8Array(1088), kemSuite: "ML-KEM-768"}`.

These are requirements for the experimental V3.1 path. They do not establish that every existing consumer has completed unified V2/V3.1 downgrade testing. The default public commitment remains V2-only.

### 5.6 PQ public-key distribution

`pqPk` is 1184 bytes and is distributed with Owner registration/discovery information. It must be bound to the Owner's existing signed identity announcement to prevent substitution; this is a prerequisite of the experimental security model.

### 5.7 Owner-side implementation boundary

- Owner decapsulation must be constant-time, using an accepted implementation such as Go `crypto/mlkem` in a suitable subprocess or a liboqs binding. Pure JavaScript must not handle `pqSk`.
- Sharer/Viewer clients perform public-key encapsulation and AEAD unwrapping only. Key generation and decapsulation are not exported from the client package.
- `pqSk` and `sk_O` share a lifecycle: arbitrary rotation invalidates old V3 shares.

---

## 6. Default and experimental compatibility matrix

| Link / metadata combination | Current public-candidate commitment |
|---|---|
| V2 link + V2 metadata | Default path, checked by the published implementation, KATs, and compatibility tests |
| V2 link + V3 markers | Non-default combination; no uniform compatibility or downgrade claim for every consumer |
| V3 link + V3 metadata | EXPERIMENTAL only; not an enabled end-to-end V3.1 capability claim |
| V3 link without V3 markers | V3.1 implementations must fail closed; V2-only consumers must reject unknown versions |

---

## 7. Public implementation index

Paths are relative to the minimal L0 public repository. They do not point to private applications or a complete production Proxy.

| Protocol area | Public implementation |
|---|---|
| Section 1: links | `packages/runtime/src/share-link.ts` |
| Section 2: Block-Transfer | `packages/runtime/src/protocol-message.ts`, `packages/runtime/src/p2p-client.ts` |
| Section 3: OPRF HTTP | `packages/runtime/src/oprf-client.ts`; minimal L0 does not include the complete Proxy |
| Section 4: V2 derivation | `packages/core/src/homokey.ts`, `packages/core/src/dek-xchacha20_v2.ts` |
| Section 5: EXPERIMENTAL V3.1 | `packages/core/src/pq-sharekey-v3.ts`, `packages/core/src/experimental.ts` |
| Data and cryptographic architecture | `packages/core/ARCHITECTURE.md` |
| Headless Open | `packages/runtime/src/headless/`; consumes a structured Capability without a browser URL or DOM |

---

## 8. Threat model and honest limits

> Public source, unit tests, and golden vectors do not constitute an independent security audit. This section states both the intended protections and the properties that are explicitly not claimed.

### 8.1 Visibility matrix

This table assumes correct implementations, high-entropy seeds, uncompromised endpoints, intact execution assets, secure transport, and correct deployment.

| Data or capability | Sharer | Owner | Proxy | Viewer | Network observer |
|---|---|---|---|---|---|
| Content plaintext | Yes | No in the normal flow; ciphertext only | No in the normal flow | Yes, locally after authorized open | No under the transport assumptions |
| DEK / ShareKey / WrapKey | Yes, locally | EncryptedDEK only in the normal flow | No in the normal flow | Yes, locally after authorized open | No under the transport assumptions |
| shareSeed | Yes, locally / link fragment | No in the normal flow | No in the normal flow | Yes, from fragment or Capability | Not from the normal HTTP request target |
| OPRF secret `sk_O` / shareOprfSeed | No | Yes, stored locally by Owner | No | No | No under the transport assumptions |
| Blinded elements / evaluations | Yes | Yes | Yes when relayed | Yes | Depends on TLS and deployment; blinding does not directly reveal shareSeed |
| Metadata JSON and ciphertext | Yes | Yes | Not normally in the content data plane | Yes after authorized retrieval | Depends on transport and deployment |
| shareToken, timestamps, counts, intent, IP metadata | Full or partial | Full or partial | Full or partial | Full or partial | At least traffic metadata may be visible, depending on TLS and deployment |

Proxy may also handle login/share credentials, user-to-node bindings, IP addresses, access times, PLAY/DOWNLOAD intent, and counts. Some link forms carry title, description, count, content type, and thumbnail URL. Content confidentiality not depending on Proxy secrecy does not make Proxy irrelevant to privacy, authorization, account security, or availability.

### 8.2 Properties not claimed

1. **No control after plaintext delivery:** an authorized Viewer can copy or redistribute decrypted content. Malicious recipients, compromised recipient devices, and intentional copying are outside the protection boundary.
2. **Revocation affects future access, not past delivery:** revocation can affect later evaluation and access, but cannot recall plaintext or ciphertext already delivered.
3. **No metadata anonymity:** blinding applies to the OPRF seed input, not to access metadata. Metering, auditing, and authorization still rely on service-visible data.
4. **Online-gated availability:** the default open path requires an online, reachable Owner. The protocol does not guarantee offline opening, universal NAT traversal, or uninterrupted service.
5. **No central content fallback:** when Owner is offline or unreachable, a central service must not return plaintext, partial plaintext, or ciphertext to simulate a successful P2P delivery.
6. **V2 cryptographic assumptions:** confidentiality depends on Ristretto255 discrete-log hardness, secrecy of `sk_O`, high-entropy seeds, and correct clients. V2 does not claim post-quantum confidentiality or verifiable OPRF evaluation.
7. **Hosted evaluation is not proof of honest policy execution:** blinding does not prove that a third-party evaluator always follows policy or stops after revocation. VOPRF proofs and ledger anchoring are future research directions, not current L0 claims.
8. **Finite scanning and testing:** rule-based secret scans, unit tests, KATs, and selected end-to-end scenarios cannot prove the absence of secrets, vulnerabilities, or deployment misconfiguration.

### 8.3 Attack-surface requirements and review index

- **Invalid or adversarial group inputs:** validation and evaluation sides must reject invalid encodings and exceptional points rather than silently downgrading or returning success.
- **Downgrade attacks:** experimental V3.1 requirements appear in Section 5.5. The default commitment remains V2-only and does not assume universal downgrade protection across all consumers.
- **Command forgery and replay:** command channels require the applicable authentication, freshness, timestamp, and nonce controls, verified against the actual implementation and deployment.
- **Share enumeration:** public credential generation uses a CSPRNG. Resolve-rate limiting, log protection, and credential rotation remain deployment and operational responsibilities.
- **Asset substitution:** default execution assets must be self-hosted with fixed provenance and integrity checks. Remote assets require explicit configuration and integrity verification; silent CDN fallback is not permitted.

---

*v1.3-public-candidate · 2026-12-18 · English public snapshot.*

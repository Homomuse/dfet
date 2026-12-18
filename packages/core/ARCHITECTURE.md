# dFET Core Architecture: Data, Keys, and Cryptographic Processing

> Status: L0 public snapshot
> Audience: protocol reviewers, security reviewers, and developers reading the implementation  
> Scope: the default V2 share path, Core data and key structures, and the Runtime code that composes them  
> Non-goals: an independent security audit, a formal proof, or a production-deployment guarantee

This document is an implementation map for the code published in the L0 snapshot. It explains how the pieces fit together; it does not create a second, competing protocol specification. Read it together with `specs/protocol.md` and `SECURITY.md`.

Unless stated otherwise, paths are relative to the root of the public dFET repository. Statements about Runtime behavior refer to the code in this snapshot. Owner and production Proxy behavior is part of the surrounding deployment contract and is not independently implemented by the minimal L0 repository.

---

## 1. Scope before architecture

The L0 snapshot contains:

- `@dfet/core`: cryptographic primitives, key wrapping, OPRF client mathematics, chunk codecs, and optional file-output support;
- `@dfet/runtime`: share-link handling, OPRF HTTP composition, P2P transfer, encrypted upload, and Headless Open;
- tests, compatibility fixtures, golden vectors, runtime assets, and release documentation.

The snapshot does **not** contain:

- a complete Owner node or production Proxy service;
- the Homomuse product, Sharer/Viewer applications, or the L1a SDK;
- a public one-command deployment for creating and opening shares;
- a Headless Seal API.

This distinction matters. L0 exposes the implementation needed to audit, build, test, and replay dFET behavior. A live end-to-end exchange additionally requires a compatible Owner/Proxy deployment and the surrounding share-registration flow.

---

## 2. Version names are separate namespaces

The source tree retains names from several implementation generations. They must not be collapsed into a single protocol version.

| Identifier | Meaning in this snapshot | Status |
|---|---|---|
| Share Link `v=2` | Default share-link encoding and ShareKey derivation path | Default |
| Block-Transfer `2.1.0` | Application-layer messages exchanged with an Owner | Default |
| `formatVersion=3` | Version stored in the inherited `.homoenc1763` local-file header | Optional inherited container; not Share Link V3.1 or a dFET online wire format |
| Share Link `v=3` / V3.1 | OPRF plus ML-KEM hybrid key derivation | EXPERIMENTAL; not enabled by default |
| `EncryptedDEK.version=1` | Independent version of the wrapped-DEK object | Current DEK wrapper version |

Likewise, filenames containing `xchacha20_v2` or `xchacha20_v3` are historical implementation names. They do not, by themselves, identify the share protocol in use.

---

## 3. Architectural separation

dFET separates three concerns that are often conflated:

1. **Content protection** — a random Data Encryption Key (DEK) encrypts each content item.
2. **Key delivery** — a ShareKey wraps the DEK; it does not encrypt the content chunks directly.
3. **Access and discovery** — a shareToken routes and authorizes operations, while OPRF evaluation gates derivation of the ShareKey.

The intended role separation is:

- **Sharer:** generates share credentials and DEKs, encrypts content, wraps DEKs, and uploads ciphertext and metadata.
- **Owner:** stores ciphertext and metadata, evaluates blinded OPRF inputs, enforces authorization, and serves encrypted blocks.
- **Proxy:** provides discovery, authentication, and OPRF relay functions.
- **Viewer:** resolves a share, obtains an OPRF evaluation, derives the ShareKey locally, downloads ciphertext, unwraps the DEK, and decrypts locally.

The normal data path does not require Owner or Proxy to receive content plaintext, DEKs, ShareKeys, or WrapKeys. This is a protocol and implementation boundary, not a claim that every possible deployment or endpoint is trustworthy.

Sharer and Viewer each perform an independent blinded OPRF exchange with Owner through Proxy relay. They do not perform OPRF with each other. Each client blinds, unblinds, validates, and derives its ShareKey locally.

```text
OPRF control path: two independent client-Owner exchanges

Sharer client -- blinded element + shareToken --> Proxy relay --> Owner
Sharer client <-- evaluated element -------------- Proxy relay <-- Owner

Viewer client -- blinded element + shareToken --> Proxy relay --> Owner
Viewer client <-- evaluated element -------------- Proxy relay <-- Owner

Each client, locally:
shareSeed + unblinded OPRF output -> ShareKey -> WrapKey
```

```text
Content data path

Sharer:
plaintext -> generate one DEK per content item -> wrap DEK with WrapKey
          -> encrypt chunks with DEK -> upload ciphertext + metadata.json
          -> Owner stores encrypted content and metadata

Viewer:
shareSeed / Capability -> resolve shareToken -> connect + AUTH
          -> download metadata + ciphertext from Owner
          -> unwrap DEK with WrapKey -> decrypt chunks -> plaintext

Proxy: discovery + authentication + OPRF relay
Owner: authorization + blinded OPRF evaluation + encrypted-byte storage/service
```

---

## 4. Data and key inventory

### 4.1 Credentials and secret key material

| Object | Representation in the current code | Purpose | Expected location in the normal flow |
|---|---|---|---|
| `shareSeed` | `share_seed_` plus 32 lowercase hex characters encoding 16 random bytes | OPRF input and V2 Finalize input | Sharer and Viewer; link fragment or local Capability |
| `shareToken` | `share_token_` plus 32 lowercase hex characters encoding 16 random bytes | Discovery, authorization, OPRF routing, and auditing | Link query, clients, Proxy, and Owner |
| OPRF blind scalar `r` | Random Ristretto255 scalar | Blinds and unblinds the OPRF element | Ephemeral client state |
| Owner OPRF secret `sk_O` | Owner-held long-term secret | Evaluates blinded elements | Owner only |
| Unblinded OPRF output `Z` | 32-byte Ristretto255 element | Input to ShareKey Finalize | Client |
| `ShareKey` | 32 bytes; Runtime carries it as a Base64 string | Input to DEK wrapping-key normalization | Client |
| `WrapKey` | 32 bytes | Actual key used for EncryptedDEK AEAD and authentication | Ephemeral client derivation |
| `DEK` | 32 random bytes | Encrypts the chunks of one content item | Sharer and authorized Viewer |
| Content-chunk nonce | 24 random bytes | XChaCha20-Poly1305 nonce for one chunk | Stored beside that chunk's ciphertext |

`OPRFClient.generateShareSeed()` and `generateShareToken()` use `globalThis.crypto.getRandomValues()` and fail if that random source is unavailable. Core generates DEKs and content nonces through its CSPRNG path, using Web Crypto when available and libsodium otherwise.

The shareToken is an access credential, not a content key. It is not an input to the default V2 ShareKey formula.

### 4.2 Stored and transferred objects

| Object | What it contains | Confidentiality treatment |
|---|---|---|
| Plaintext content | Original file or stream bytes | Secret |
| Ciphertext content | Serialized chunks containing index, offset, nonce, and authenticated ciphertext | Not plaintext; still access-controlled |
| `EncryptedDEK` | `version`, `nonce`, `ciphertext`, and `hmac` | Does not expose a usable DEK without the proper key |
| `metadata.json` | Share information, content list, CIDs, EncryptedDEK, file information, and policy fields | **Not encrypted as a whole JSON document** |
| `metadataCID` | Content address of the metadata object | Carried in the link fragment or Capability |
| `contentCID` | Content address of an encrypted content item | Carried in `metadata.contentList` |

`UploadPipeline.uploadMetadata()` serializes metadata with `JSON.stringify()`, UTF-8 encodes it, and uploads those bytes through `uploadEncryptedContent()`. Despite that historical method name, this call does not encrypt the metadata.

Consequently, filenames, sizes, MIME types, CIDs, share policies, and EncryptedDEK fields must be treated as visible to the Owner and to any party that obtains the metadata. The metadata document must not be described as ciphertext as a whole.

---

## 5. The default V2 key schedule

### 5.1 OPRF input, blinding, and evaluation

The default path uses Ristretto255 operations from libsodium:

```text
I = hashToGroup(shareSeed)
  = ristretto255_from_hash(SHA-512(UTF8(shareSeed)))

X = [r]I          // client blind; r remains local
Y = [sk_O]X       // Owner evaluates the blinded element
Z = [r^-1]Y       // client unblinds and validates the result
```

The client sends `X`, not the original shareSeed. The implementation validates both the evaluation point and the unblinded result before continuing.

A relaying Proxy can still observe the shareToken, blinded elements, request intent, and other access metadata. OPRF blinding protects the seed input; it does not anonymize the exchange.

### 5.2 V2 Finalize

The unblinded element is finalized with a byte-exact, length-prefixed construction:

```text
ShareKey = SHA-512(
  BE16(len(seedBytes)) || seedBytes ||
  BE16(len(Z))         || Z         ||
  "Finalize"
)[0:32]

seedBytes = UTF8(shareSeed)
```

There is no shareToken term in this formula. Implementations seeking compatibility must preserve the UTF-8 representation, big-endian 16-bit lengths, exact `"Finalize"` label, and truncation to the first 32 bytes.

### 5.3 Base64 normalization before DEK wrapping

Runtime Base64-encodes the 32-byte ShareKey. `HomoEncDEK` then normalizes that **string**, rather than directly using the raw ShareKey bytes as the wrapping key:

```text
WrapKey = crypto_generichash(
  outlen = 32,
  input  = UTF8(Base64(ShareKey)),
  key    = none
)
```

This additional libsodium generic-hash step is part of compatibility. Reimplementing only the OPRF exchange and SHA-512 Finalize is insufficient: the Base64 string representation and the subsequent 32-byte normalization must also match.

### 5.4 Why the DEK remains separate

```text
shareSeed + Owner evaluation → Z → ShareKey → WrapKey → EncryptedDEK
                                                           ▲
random DEK for one content item ───────────────────────────┘
        │
        └─ encrypts content chunks, each with a fresh nonce
```

This separation allows the same encrypted content to be opened by different authorized viewers without re-encrypting every content chunk for each recipient. It does not provide revocation of plaintext that a viewer has already received.

---

## 6. Concrete object and byte formats

### 6.1 EncryptedDEK

`HomoEncDEK.encryptDEK()` currently emits:

| Field | Size / value | Construction |
|---|---|---|
| `version` | Numeric `1` | DEK-wrapper version |
| `nonce` | 24 bytes | Random XChaCha20 nonce |
| `ciphertext` | 48 bytes | 32-byte DEK plus 16-byte Poly1305 tag |
| `hmac` | 32 bytes | libsodium `crypto_auth(ciphertext, WrapKey)` |

Decryption validates the object shape, recomputes and compares the authentication value in constant time, and only then attempts XChaCha20-Poly1305 decryption. Authentication or AEAD failure does not return a usable DEK.

### 6.2 Online content: concatenated encrypted chunks

For each plaintext chunk, Core performs:

```text
ciphertext = XChaCha20-Poly1305(
  plaintextChunk,
  DEK,
  randomNonce24B,
  AAD = none
)
```

`serializeEncryptedChunk()` encodes the result as:

```text
+-------------------+----------------+----------------+-------------------+
| chunkIndex        | originalOffset | ciphertextLen  | nonce             |
| 8 B little-endian | 8 B LE         | 4 B LE         | 24 B              |
+-------------------+----------------+----------------+-------------------+
| ciphertext = plaintextChunkLen + 16 B authentication tag                |
+-------------------------------------------------------------------------+
```

The fixed metadata prefix is 20 bytes. An online content object is the concatenation of these serialized chunks; it does not include the optional `.homoenc1763` file header or trailing whole-file HMAC.

The chunk AEAD call has no AAD. Therefore, writing `chunkIndex` and `originalOffset` into the serialized prefix does not independently authenticate those fields through that AEAD call. Headless Open separately enforces consecutive indices, expected plaintext offsets, and valid parsed lengths. The optional browser-file format adds a different whole-file integrity mechanism. These layers should be reviewed independently rather than treated as interchangeable.

### 6.3 metadata.json

A minimal shape is:

```json
{
  "shareInfo": {
    "shareId": "share_...",
    "shareTime": 0,
    "allowDownload": false
  },
  "contentList": [
    {
      "contentCID": "...",
      "encryptedDEK": {
        "version": 1,
        "nonce": "<bytes>",
        "ciphertext": "<bytes>",
        "hmac": "<bytes>"
      },
      "fileInfo": {
        "filename": "...",
        "size": 0,
        "type": "..."
      }
    }
  ]
}
```

Existing JSON byte encodings may appear as arrays or objects with numeric keys. Headless Open normalizes the accepted forms before DEK decryption.

The first Headless Open implementation deliberately accepts only V2 metadata containing exactly one content item. It rejects explicit non-V2 versions, V3/PQ markers, and multi-item metadata instead of silently selecting a subset.

### 6.4 Share Link V2

The generated V2 link divides fields by sensitivity:

- **Query:** shareToken, title, description, counts, content type, optional thumbnail, and expiration. These fields support routing and preview and are not secret key material.
- **Fragment:** metadataCID, shareSeed, shareId, a link nonce, and a checksum. URL fragments are not sent in the normal HTTP request target.

The fragment is encoded as:

```text
JSON → UTF-8 → Base64 → base64url without padding
```

This is an encoding, not encryption.

The link nonce is a separate 16-byte random value encoded as hex; it is not a 24-byte content AEAD nonce. The short additive checksum is only a format-integrity check. It is not a cryptographic content authenticator and does not replace EncryptedDEK authentication, chunk Poly1305, or the optional whole-file HMAC.

In the current generator, `preview.expiresAt` and the query's `exp` value are computed from `Date.now() + expiresIn` and compared with `Date.now()`. They therefore use **milliseconds since the Unix epoch** in this implementation.

Headless callers should transfer the fragment-equivalent fields through a permission-controlled local Capability and keep complete secrets out of logs, traces, and centralized services.

---

## 7. Execution paths in the published code

### 7.1 Seal composition: create and upload

The protocol-level Seal composition is:

```text
1. Generate shareSeed and shareToken.
2. Register the share and obtain the required access credentials.
3. Derive ShareKey through the blinded OPRF exchange.
4. For each content item:
   a. Generate a random DEK.
   b. Normalize ShareKey to WrapKey and create EncryptedDEK.
   c. Split plaintext into chunks and encrypt each with a fresh nonce.
   d. Serialize encrypted chunks and upload them to Owner over P2P.
5. Serialize and upload metadata.json; obtain metadataCID.
6. Generate the V2 Share Link with query preview fields and a sensitive fragment.
```

L0 contains concrete cryptographic, serialization, and upload components used by this flow. It does not package step 2 as a complete public registration service, and it does not expose the whole sequence as Headless Seal.

### 7.2 Headless Open: resolve, authorize, and decrypt

`headlessOpen()` reports the following stages:

```text
validate → resolve → connect → auth → oprf
         → metadata → download → dek → decrypt → verify → cleanup
```

Its concrete sequence is:

1. Validate the structured Capability and options.
2. Resolve shareToken through Proxy discovery and obtain a temporary view credential plus Owner addresses.
3. Establish the P2P connection and perform AUTH.
4. Perform an OPRF exchange with intent `PLAY`, deriving the Base64 ShareKey locally.
5. Download and parse metadata.json to obtain the contentCID and EncryptedDEK.
6. Download the encrypted content.
7. Authenticate and unwrap EncryptedDEK.
8. Parse chunks, check their order and offsets, and decrypt each chunk with the DEK.
9. Compute plaintext SHA-256 and enforce an expected digest when supplied by the caller.
10. Zero the DEK and close P2P resources. On failure, wipe temporary plaintext buffers and throw without returning plaintext or a partial plaintext result.

The evidence includes ciphertext and plaintext sizes and SHA-256 digests, transport classification, an Owner fingerprint, and stage results. These SHA-256 values support reproducible acceptance checks; they do not replace AEAD or HMAC authentication.

---

## 8. Security and failure boundaries

### 8.1 Failure behavior

| Condition | Required behavior in the published implementation |
|---|---|
| Wrong shareSeed or ShareKey | EncryptedDEK authentication or AEAD fails; no DEK is returned |
| Modified EncryptedDEK | Authentication or AEAD fails; the content key is not unwrapped |
| Modified content ciphertext | The affected chunk fails Poly1305 verification and decryption throws |
| Invalid OPRF evaluation or unblinded point | The point is rejected before ShareKey derivation |
| Invalid chunk length, index, or offset | Parsing or decryption fails rather than reporting success |
| Optional whole-file HMAC mismatch | Output is aborted rather than closed as a successful file |
| Owner offline | Open fails explicitly; no central plaintext/content fallback is used |
| Incorrect Owner evaluation | Failure or denial of service is possible; V2 does not prove evaluation correctness |

Tests exercise specific success and failure paths. They do not establish safety against every malicious endpoint, implementation defect, side channel, compromised client, or deployment error. Release claims must refer to the verification report for the exact published commit.

### 8.2 Visibility and trust assumptions

The following table assumes correct clients, high-entropy secrets, uncompromised endpoints, intact execution assets, and a correct deployment:

| Data or capability | Sharer | Owner | Proxy | Viewer |
|---|---|---|---|---|
| Content plaintext | Yes | Not in the normal flow | Not in the normal flow | Locally after authorized open |
| DEK / ShareKey / WrapKey | Yes | EncryptedDEK only in the normal flow | Not in the normal flow | Locally after authorized open |
| shareSeed | Yes | Not in the normal flow | Not in the normal flow | Supplied through fragment / Capability |
| Blinded OPRF elements / evaluations | Yes | Yes | Visible when relayed | Yes |
| `sk_O` | No | Yes | No | No |
| Ciphertext and metadata JSON | Yes | Yes | Not normally in the content data plane | After authorized retrieval |
| shareToken, timing, counts, intent, IP, and similar metadata | Full or partial | Full or partial | Full or partial | Full or partial |

Important consequences:

- OPRF blinding is not access-metadata anonymity.
- Content confidentiality not depending on Proxy secrecy does not make Proxy irrelevant to privacy, authorization, identity, or availability.
- A Viewer can copy or redistribute decrypted content; dFET is not DRM.
- Revocation can affect future authorization and OPRF evaluation, but cannot recall plaintext or ciphertext already delivered.
- Owner availability and reachability remain prerequisites for the default open path.

---

## 9. EXPERIMENTAL V3.1 is a separate path

`@dfet/core/experimental` exports client-side V3.1 material with this hybrid derivation:

```text
ShareKey = HKDF-SHA256(
  ikm  = Z || ssPq,
  salt = UTF8(shareSeed),
  info = "homomuse/sharekey/v3",
  L    = 32
)
```

Here `ssPq` is an ML-KEM-768 shared secret. The module also contains response wrapping, AAD binding, version/downgrade checks, and corresponding known-answer and negative tests.

These primitives do **not** establish that a complete V3.1 Owner implementation, deployment, signing-key distribution, or end-to-end post-quantum security property is enabled. The default V2 path does not import this experimental entry point, and V2 is neither post-quantum secure nor equipped with verifiable OPRF evaluation.

---

## 10. Implementation and verification map

### 10.1 Core

| Concern | Public source |
|---|---|
| CSPRNG, XChaCha20-Poly1305, `crypto_auth`, and input checks | `packages/core/src/core-xchacha20_v3.ts` |
| DEK generation, key normalization, wrapping, and unwrapping | `packages/core/src/dek-xchacha20_v2.ts` |
| OPRF hashToGroup, blind, unblind, and V2 Finalize | `packages/core/src/homokey.ts` |
| Encrypted-chunk byte codec | `packages/core/src/encrypted-chunk-codec.ts` |
| Constants and data structures | `packages/core/src/types-xchacha20_v1.ts`, `packages/core/src/types-xchacha20_v3.ts` |
| Optional file header | `packages/core/src/header-xchacha20_v3.ts` |
| Optional streaming whole-file HMAC | `packages/core/src/hmac-stream-service-xchacha20_v3.ts` |
| Optional browser-file entry point | `packages/core/src/browser-file.ts` |
| EXPERIMENTAL V3.1 | `packages/core/src/pq-sharekey-v3.ts`, `packages/core/src/experimental.ts` |

### 10.2 Runtime composition

| Concern | Public source |
|---|---|
| OPRF HTTP and shareSeed/shareToken generation | `packages/runtime/src/oprf-client.ts` |
| Chunked encrypted upload and metadata JSON upload | `packages/runtime/src/upload-pipeline.ts` |
| V2 Share Link encoding, decoding, and generation | `packages/runtime/src/share-link.ts` |
| P2P and Block-Transfer messages | `packages/runtime/src/p2p-client.ts`, `packages/runtime/src/protocol-message.ts` |
| Headless Open, evidence mapping, and failure cleanup | `packages/runtime/src/headless/headless-open.ts` |

### 10.3 Reproducible test material

| Evidence | Public source |
|---|---|
| Core success paths and tamper-negative tests | `packages/core/src/__tests__/core-xchacha20_v2.test.ts` |
| Optional-file round trips, wrong-key cases, and tamper tests | `packages/core/src/__tests__/file-xchacha20_v2.test.ts` |
| Golden-vector replay | `packages/core/src/__tests__/compat/golden-compat.test.ts` |
| Fixed inputs and vectors | `packages/core/src/__tests__/compat/fixtures/golden-vectors.json` |
| EXPERIMENTAL V3.1 KAT, downgrade, and tamper tests | `packages/core/src/__tests__/pq-sharekey-v3.test.ts` |
| Headless Capability, error mapping, and cleanup tests | `packages/runtime/src/__tests__/headless-*.ts` |

Golden replay checks current behavior against checked-in vectors. It does not publish the private historical vector-generation process, prove an independent clean-room implementation, or constitute a third-party security audit.

---

## Appendix A. Inherited optional local-file container

Core inherits code from a separate HomoEnc encrypted-file project. That lineage includes the `.homoenc1763` local container and the `@dfet/core/browser-file` adapter. **This container is not a dFET online protocol format and is not a compatibility requirement for Share Link V2, Block-Transfer, Homomuse online streaming, or Headless Open.**

Only an explicit `@dfet/core/browser-file` import enables this adapter. Its `HomoEncFile.encryptFile()` writes a local encrypted file as:

```text
168-byte formatVersion=3 header
|| concatenated serialized encrypted chunks
|| 32-byte whole-file HMAC
```

The header contains the magic bytes, format version, original size, encrypted-content length, EncryptedDEK, and a file-HMAC placeholder. The whole-file mechanism streams plaintext chunks in order through HMAC-SHA-512 keyed by the DEK, truncates the result to 32 bytes, and appends it to the file. `HomoEncFile.decryptFile()` reverses this local container.

This HMAC-SHA-512 path is distinct from the `crypto_auth` call in EncryptedDEK. The local container is also distinct from the header-free concatenated-chunk objects used by the online paths described in Section 6.2. The default Core and Headless entry points do not silently load the optional adapter.

The inherited streaming primitives used by dFET—such as `FileStream`, `WorkerManager`, `BufferPool`, `HomoEncCore`, `HomoEncDEK`, and the chunk codec—remain part of the main implementation. The inherited local-file container must not be confused with those shared primitives.

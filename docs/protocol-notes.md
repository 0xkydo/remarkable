# Protocol notes (implementation view)

Everything here is implemented in `packages/protocol` and `packages/engine/src/transport/http.ts` and is
covered by fixtures. Classification follows the research handoff: **OSS IMPLEMENTATION** means behaviour
encoded in a permissively licensed client (rmapi-js, rmcloud-go), **INFERENCE** means a design choice
made here, **UNVERIFIED** means it needs a real account.

## Object model

- Root pointer: `GET /sync/v4/root` → `{hash, generation, schemaVersion, …advisories}`. `hash` may be
  empty for an account with no root. Unknown advisory fields (`missingHashes`, `maxNetworkJobs`,
  `deletedImmutableAction`) are retained, not interpreted. **[OSS IMPLEMENTATION]**
- Root index: blob addressed by that hash, text, first line the schema version. **[OSS IMPLEMENTATION]**
- Schema 3 records: `hash:type:documentID:subfiles:size`, `type = 80000000` for collections; index hash
  is SHA-256 over the concatenated binary child hashes. **[OSS IMPLEMENTATION]**
- Schema 4: `4\n0:<owner>:<count>:<summed size>\n` then the same records with type `0`, sorted by id;
  index hash is SHA-256 over the complete bytes. Root owner is `.`, item owner is the document UUID.
  **[OSS IMPLEMENTATION]**
- Item index: `<uuid>.docSchema` listing `<uuid>.metadata`, `<uuid>.content`, `<uuid>.pagedata`,
  `<uuid>.pdf`. **[OSS IMPLEMENTATION]**
- Blob read/write: `/sync/v3/files/<sha256>` with `rm-filename` and `x-goog-hash: crc32c=<b64>` on PUT.
  **[OSS IMPLEMENTATION]**
- Root commit: `PUT /sync/v3/root` with `{hash, generation, broadcast: true}`; a moved generation is
  409/412 and must be rebased, not retried blind. **[OSS IMPLEMENTATION]**
- Notifications: `{message:{attributes:{event:"SyncComplete", sourceDeviceID, id, generation, …}}}` on a
  socket that periodically drops. Used as a hint, never as proof. **[OSS IMPLEMENTATION]**

## Decisions made here

- **Write schema 4 always.** Production has rejected newly written schema-3 roots; reading tolerates 3.
  **[INFERENCE]**
- **Sort key is `localeCompare` on document id** (matching rmapi-js). The two references differ from Go's
  byte comparison for mixed-case ids; this needs a live read-back comparison. **[INFERENCE / UNVERIFIED]**
- **Fail closed before writes** when the root reports an index schema this build cannot read. Reads keep
  working from the previous good tree; writes stop with `UNSUPPORTED_SCHEMA`. **[INFERENCE]**
- **Tolerant reads:** unknown JSON keys are preserved per item in `unknown_json`, unparsable index lines
  are counted and retained in the snapshot, malformed metadata yields an empty record instead of a lost
  item, second-resolution timestamps are normalised to milliseconds. **[INFERENCE]**
- **PDF cache key is the PDF blob hash**, so a changed document hash (ink, read position) does not
  invalidate the file. **[INFERENCE from item structure]**
- **Idempotency identity is the client-minted document UUID**; the journal is keyed by operation id and
  never mints a second UUID on replay. Semantic dedupe of identical PDFs is intentionally *not* applied.
  **[INFERENCE]**
- **Concurrency 4 for cold metadata**, configurable; no public rate contract exists. **[INFERENCE]**
- **Hostnames, token TTL, poll interval and retry policy are configuration** (`DEFAULT_HOSTS`,
  `Tunables`, `REMARKABLE_*` env vars), never constants in logic.

## Tolerances with tests

`packages/protocol/test/protocol.test.ts`: schema 3 with unknown lines, schema 4 info line, unknown
schema version, canonical sorting and hashing, v3 content-hash rule, root advisories, malformed hash and
generation, second-resolution timestamps, non-JSON metadata, absent content, notification parsing,
CRC32C vector.

`packages/engine/test/catalog.test.ts`: warm reconcile is one root GET; changed item costs one index plus
metadata/content; unknown fields preserved; corrupt root keeps the old tree; unknown schema is readable
but write-blocked; trashed/orphaned items hidden but retained.

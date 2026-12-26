# ADR 0010: Separate private narrative records from PII-free packets

Accepted, 2026-12-26. Storage Task107, site Story2681 / Feature2606.
Consumers inherit remotely controlled `harmony.actor.services.enabled` (off).

Conversation source archives need exact narrative text and conditional head
records. Existing schema-backed immutable packets intentionally reject narrative
and identity fields. Preserve that boundary: introduce the optional Node-only
`@plasius/storage/private-json-records` entry, without root/browser exports.

The host injects a private authenticated Blob container, authorized opaque scope,
schema predicate, byte limit, timeout and optional gzip codec. No credentials,
account discovery, ACL mutation, public URL, automatic tier change or game policy
belong in this package. The host must supply TLS, encryption at rest and retention
controls. A digest detects accidental corruption; it is not authentication.

Immutable create uses If-None-Match and reconciles exact canonical JSON content.
Mutable heads and deletions use ETags. A timeout is an uncertain outcome, never
permission to change an immutable ID or assume a write did not land. Provider and
schema errors are replaced with data-free codes; callers must not log payloads.
Reads validate scope, ID, framing, codec, schema and content digest before use.
Plain-JSON, stream, compressed/uncompressed, depth and deadline bounds apply.

The host implements source catalogs, memory projections and erasure fences above
these primitives. This is application immutability, not undeletable WORM storage.
Large bulk-list or transactional append APIs are deliberately outside this entry.

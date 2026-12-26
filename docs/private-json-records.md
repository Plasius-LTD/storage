# Private record protocol

Use a server-owned, private Azure Blob container with managed identity in hosted
services. Set SDK retries to zero when the host owns retry policy. Derive the
opaque scope from authenticated ownership; request fields never grant access.
The path is `private-json/v1/{namespace}/{scope}/{collection}/{id}`. Tokens are
lowercase ASCII letters/digits/hyphens, up to128 characters; no display names,
emails, prompts or credentials. The package does not create or configure Azure
resources. Deploy those through the site's approved production workflow.

`create(id,value)` is idempotent for the same canonical JSON. Different content
under an existing ID fails with `collision`. `read` returns null only for a Blob
not-found response. `compareAndSwap(id,null,value)` conditionally creates a head;
an ETag conditionally replaces it. A condition mismatch returns null.
`remove(id,etag)` conditionally deletes a record, returning false if absent or
changed. Do not remove a source until retention/erasure policy has fenced readers.

The envelope retains scope, ID, version, canonical content SHA-256 and full JSON.
Gzip compresses the envelope, with a vendor content type rather than transparent
HTTP Content-Encoding. Default256KiB payload,32 levels/20,000 JSON members,
65,536 stream chunks and10s deadline are bounded; payload limit is configurable
to16MiB, deadline to300s. Non-plain objects, proxies, getters, unsupported values,
cycles, unexpected framing and schema mismatches fail closed. Returned values
are detached copies. Errors contain only a fixed message and bounded code.

An upload may commit before cancellation or a lost response. Reconcile immutable
IDs by repeating the same exact content; reconcile CAS by reading the current
head. There are no automatic retries. Host code must bound concurrent operations
and must not mistake storage integrity for world-fact or participant authority.

Tests cover scoped identity/canonical replay/collision, ETag contention/deletion,
source corruption/copied envelopes, gzip, size/schema/structure/path rejection,
provider redaction, lost acknowledgements and active cancellation/deadline.
No tests in this change create live Azure resources or process real transcripts.

`listPage({maxItems,continuationToken})` reads one scope-restricted page only,
returning opaque IDs and ETags without payloads. Maximum1,000 items and4KiB
provider cursor. Use server-side for reconciliation/authorized erasure, never as
a public directory. Delete old generations only after writer quiescence and
repeat the bounded sweep to catch late/orphan writes before reporting erasure.

A strict TypeScript consumer is checked against the actual Azure SDK
ContainerClient. Its broad stream declaration is accepted only at the type
boundary; runtime reads require async byte iteration and framing/integrity checks.

Conditional revision tokens must be one quoted strong ETag. Wildcards, lists,
unquoted tokens and header line breaks are rejected, including provider results.

Azure XML listing returns its hexadecimal ETag without header quotes. The list
boundary restores quotes for that exact value before conditional deletion; it
continues to reject wildcard/list tokens and validates every returned path.

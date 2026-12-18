---
"durabcast": minor
---

Security: a key claimed first can no longer suppress a different broadcast silently.

- The room now remembers each `idempotencyKey` with a SHA-256 digest of its message (stored as `{ key, digest }` entries under the same `RECENT_KEYS_STORAGE_KEY`). The same key with the same message is still a duplicate (delivers nothing, resolves). The same key with a **different** message is a conflict: nothing is delivered or stored, a warning is logged and `broadcast()` **rejects with `IdempotencyKeyConflictError`** (exported; `error.key` is the key). Before, any repeat of a key was dropped silently, so a client that could choose the key (the example Worker passed the `Idempotency-Key` header straight through) could pre-claim a key and suppress a later, legitimate broadcast.
- `isIdempotencyKeyConflict(error)` (exported) recognises the error both in the object and as it arrives over RPC (a plain `Error` whose message starts with `IdempotencyKeyConflictError:`).
- `scopedIdempotencyKey(principal, requestId)` (exported) derives a key on the server, scoped to an authenticated caller: SHA-256 of `JSON.stringify([principal, requestId])`, 64 hex characters.
- The example Worker no longer uses the client's `Idempotency-Key` header as the key. It derives `scopedIdempotencyKey(principal, header)` when an `authenticate` function (exported `createWorker(authenticate)`) returns a principal, and a fresh `crypto.randomUUID()` otherwise (the example has no authentication); a conflict answers `409`. The header is still limited to 128 characters (`400`).
- Upgrading: plain keys stored by earlier versions have no digest, so their message is unknown; a repeat of such a key is treated as a conflict (rejected, nothing delivered) rather than dropped silently. A retry spanning the upgrade may see one such rejection. Rolling back delivers again for keys written by this version (at-least-once for those).
- A keyed broadcast now awaits a `crypto.subtle` digest before its storage read; the read and the dispatch stay one atomic step, so separate calls with the same key are still deduplicated.
- A TypedArray or `DataView` message is digested as the bytes it covers (the bytes `send` delivers), not copied element by element: that copy truncated each element to 8 bits, so `Uint16Array([0x100])` and `Uint16Array([0x200])` collided and the second was dropped silently as a duplicate. A keyed broadcast now also throws a `TypeError`, before reading storage, for a message that is not a string, an `ArrayBuffer` or an `ArrayBufferView`.

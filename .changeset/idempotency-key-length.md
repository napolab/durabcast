---
"durabcast": minor
---

Cap `idempotencyKey` at `MAX_IDEMPOTENCY_KEY_LENGTH` (128 UTF-16 code units, exported). The room stores its last 256 keys as one `ctx.storage` value, which is limited to 128 KiB on a key-value-backed Durable Object; with longer keys the write could fail after the messages were sent, and the keys would then silently stop being remembered (no exactly-once). `broadcast()` now throws `IdempotencyKeyTooLongError` (a `TypeError`, exported) synchronously for a longer key, before it delivers or stores anything; over RPC the call rejects. The example Worker answers `400` to an `Idempotency-Key` header longer than that.

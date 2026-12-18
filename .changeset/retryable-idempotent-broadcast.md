---
"durabcast": minor
---

Support Durable Object automatic retries. `broadcast` is marked with `retryable()` from `cloudflare:durable-objects`, so the runtime may re-run a call whose connection dropped after it reached the object, and `broadcast(message, { idempotencyKey })` makes that safe: the room remembers its last 256 keys in `ctx.storage` (`"durabcast:recent-idempotency-keys"`, exported as `RECENT_KEYS_STORAGE_KEY`; `MAX_RECENT_KEYS` is exported too), and a key among them delivers nothing. With a key, delivery is exactly once per key across retries (while the key is in that window); without one, a retried broadcast may deliver twice (at-least-once). Create stubs with `getByName(name, { retry: { maxRetries, timeoutMs } })`. A subclass that overrides `broadcast` must call `retryable()` on its override.

- `broadcast()` now returns `void | Promise<void>`: synchronous as before without a key, a promise with one (it reads the keys first). A `void` override still type-checks.
- Requires workerd `1.20260930.1` or later (the first with `cloudflare:durable-objects`; Cloudflare's runtime has it, and so does a recent Wrangler / Miniflare) and, for types, `@cloudflare/workers-types` `5.20260930.1` or later. It does not depend on the compatibility date.
- Separate calls (RPC, a retry racing its original) are deduplicated because the storage read holds the input gate. Keyed broadcasts started in the same turn inside the object are not: await each one.
- `ctx` is now typed `DurableObjectState<{}>`, the base class's own type, so the class also type-checks against current workers-types.

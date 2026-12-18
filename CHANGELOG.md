# durabcast

## 0.3.0

### Minor Changes

- 2184bad: Add the `autoCloseStrategy` option (`'alarm' | 'lazy'`, default `'alarm'`) (#23).

  - `'alarm'` keeps the current behaviour: an alarm wakes the Durable Object every `interval` ms and closes sockets that have not pinged for `timeout` ms. A stale socket is closed within `timeout + interval`, but the alarm keeps a room of idle viewers awake, so it does not hibernate.
  - `'lazy'` never sets, re-arms or deletes an alarm, so an idle room can hibernate. Stale sockets are closed (1000 `"idle timeout"`) on the next connect, `broadcast()` or client frame, before anything is delivered, so a stale socket never receives a message. In a room where nothing happens, stale sockets stay open until the next event. `interval` is not used.

  The README compares the two strategies. A new protected getter `AUTO_CLOSE_STRATEGY` reads the option, like `AUTO_CLOSE`.

- f6f1985: Add the `clientMessages` option (`'relay' | 'ignore'`, default `'relay'`) (#22).

  - `'relay'` keeps today's behaviour: a client frame is sent to every open socket in the room, the sender included.
  - `'ignore'` drops client frames, so that only `broadcast()` (for example over RPC from a Worker) publishes. The README shows this RPC-only pattern.

  Behaviour change: the default `webSocketMessage` no longer calls `this.broadcast()`. A relayed frame is delivered by the room directly, so a subclass that overrides `broadcast` to observe or filter client frames no longer sees them. Override `webSocketMessage` instead.

- ed501e3: Security: a key claimed first can no longer suppress a different broadcast silently.

  - The room now remembers each `idempotencyKey` with a SHA-256 digest of its message (stored as `{ key, digest }` entries under the same `RECENT_KEYS_STORAGE_KEY`). The same key with the same message is still a duplicate (delivers nothing, resolves). The same key with a **different** message is a conflict: nothing is delivered or stored, a warning is logged and `broadcast()` **rejects with `IdempotencyKeyConflictError`** (exported; `error.key` is the key). Before, any repeat of a key was dropped silently, so a client that could choose the key (the example Worker passed the `Idempotency-Key` header straight through) could pre-claim a key and suppress a later, legitimate broadcast.
  - `isIdempotencyKeyConflict(error)` (exported) recognises the error both in the object and as it arrives over RPC (a plain `Error` whose message starts with `IdempotencyKeyConflictError:`).
  - `scopedIdempotencyKey(principal, requestId)` (exported) derives a key on the server, scoped to an authenticated caller: SHA-256 of `JSON.stringify([principal, requestId])`, 64 hex characters.
  - The example Worker no longer uses the client's `Idempotency-Key` header as the key. It derives `scopedIdempotencyKey(principal, header)` when an `authenticate` function (exported `createWorker(authenticate)`) returns a principal, and a fresh `crypto.randomUUID()` otherwise (the example has no authentication); a conflict answers `409`. The header is still limited to 128 characters (`400`).
  - Upgrading: plain keys stored by earlier versions have no digest, so their message is unknown; a repeat of such a key is treated as a conflict (rejected, nothing delivered) rather than dropped silently. A retry spanning the upgrade may see one such rejection. Rolling back delivers again for keys written by this version (at-least-once for those).
  - A keyed broadcast now awaits a `crypto.subtle` digest before its storage read; the read and the dispatch stay one atomic step, so separate calls with the same key are still deduplicated.
  - A TypedArray or `DataView` message is digested as the bytes it covers (the bytes `send` delivers), not copied element by element: that copy truncated each element to 8 bits, so `Uint16Array([0x100])` and `Uint16Array([0x200])` collided and the second was dropped silently as a duplicate. A keyed broadcast now also throws a `TypeError`, before reading storage, for a message that is not a string, an `ArrayBuffer` or an `ArrayBufferView`.

- af18365: Cap `idempotencyKey` at `MAX_IDEMPOTENCY_KEY_LENGTH` (128 UTF-16 code units, exported). The room stores its last 256 keys as one `ctx.storage` value, which is limited to 128 KiB on a key-value-backed Durable Object; with longer keys the write could fail after the messages were sent, and the keys would then silently stop being remembered (no exactly-once). `broadcast()` now throws `IdempotencyKeyTooLongError` (a `TypeError`, exported) synchronously for a longer key, before it delivers or stores anything; over RPC the call rejects. The example Worker answers `400` to an `Idempotency-Key` header longer than that.
- 033c3b5: Make `uid` optional and add an overridable `onConnect` hook (#26).

  - `GET /rooms/:roomId` without `?uid=` is now accepted (`101`) and the socket gets a generated uid (`crypto.randomUUID()`). An empty or repeated `uid` is still rejected with `400`. `createRoom(roomId, uid?)` generates one too when it is called without a uid. `WebSocketAttachment.uid` stays a `string`. The typed client input becomes `{ query: { uid?: string } }`, so existing calls that pass a uid still type-check.
  - `protected onConnect(ws, attachment): void | Promise<void>` runs once for every accepted socket, before any broadcast reaches it, so a subclass can send an initial message (for example the latest version, for a client that then catches up over HTTP). It is called, not awaited. A throw, or a rejection of the returned promise, closes that socket with `1011`. The default does nothing.

- 00f587e: Rebuild the room from `ctx.getWebSockets()` on every event instead of mirroring it in a `sessions` set (#25). The room is now a pure automaton (`transition` / `fx`) driven by a thin driver, so its state survives hibernation and nothing in memory can drift from the runtime.

  - `sessions` is deprecated. It is now a getter that returns a new `Set` of the open sockets in `this.ctx.getWebSockets()`. A subclass that redeclares it as a field (`protected sessions = new Set<WebSocket>()`, as the old README example did) fails to compile with TS2610: delete that line.
  - `alarm()` now also auto-closes stale sockets that were accepted outside `createRoom`, and closes them with code `1000` and reason `"idle timeout"` (previously `close()` without a code).
  - `broadcast()` skips sockets the server has already closed (`readyState` is no longer `OPEN`) instead of throwing `Can't call WebSocket send() after close()`.
  - As before, the room never deletes the alarm (it may be a subclass's own): when the last socket closes, the scheduled alarm still fires once, closes nothing and does not re-arm.
  - New export: `RoomDidNotSettleError`. It signals that the automaton failed to settle (a bug); the driver logs it instead of throwing it out of a handler.

- c365b7c: Support Durable Object automatic retries. `broadcast` is marked with `retryable()` from `cloudflare:durable-objects`, so the runtime may re-run a call whose connection dropped after it reached the object, and `broadcast(message, { idempotencyKey })` makes that safe: the room remembers its last 256 keys in `ctx.storage` (`"durabcast:recent-idempotency-keys"`, exported as `RECENT_KEYS_STORAGE_KEY`; `MAX_RECENT_KEYS` is exported too), and a key among them delivers nothing. With a key, delivery is exactly once per key across retries (while the key is in that window); without one, a retried broadcast may deliver twice (at-least-once). Create stubs with `getByName(name, { retry: { maxRetries, timeoutMs } })`. A subclass that overrides `broadcast` must call `retryable()` on its override.

  - `broadcast()` now returns `void | Promise<void>`: synchronous as before without a key, a promise with one (it reads the keys first). A `void` override still type-checks.
  - Requires workerd `1.20260930.1` or later (the first with `cloudflare:durable-objects`; Cloudflare's runtime has it, and so does a recent Wrangler / Miniflare) and, for types, `@cloudflare/workers-types` `5.20260930.1` or later. It does not depend on the compatibility date.
  - Separate calls (RPC, a retry racing its original) are deduplicated because the storage read holds the input gate. Keyed broadcasts started in the same turn inside the object are not: await each one.
  - `ctx` is now typed `DurableObjectState<{}>`, the base class's own type, so the class also type-checks against current workers-types.

- bca39c0: Overview of this release: the room is now a pure finite automaton (`transition` / `fx`) rebuilt from `ctx.getWebSockets()` on every event, and a thin driver performs the I/O. The entries for #22–#27 give the details. In short:

  - New options, all defaulting to the previous behaviour: `clientMessages` (`'relay'` | `'ignore'`, default `'relay'`) and `autoCloseStrategy` (`'alarm'` | `'lazy'`, default `'alarm'`).
  - New hooks and handlers: an overridable `onConnect(ws, attachment)` and `webSocketError` (closes the socket with `1011`). `uid` is now optional (a generated one is used when it is missing).
  - Behaviour changes: a throwing `send` closes only that socket with `1011`, and the others still get the message. A peer close is replied to with its code and reason. A client frame no longer goes through `this.broadcast()`. `sessions` is a deprecated getter. Stale sockets are closed with `1000 "idle timeout"`.
  - The library never deletes the storage alarm, so an alarm a subclass set survives an empty room. As before, an alarm that fires on an empty room does not re-arm.

### Patch Changes

- 4d055e0: Drop the `zod` and `@hono/zod-validator` runtime dependencies (#27). The room route now validates `?uid=` with `hono/validator`, which keeps the `hono >=4.3.0` peer range. A missing, empty or repeated `uid` still returns 400 and the typed client input (`BroadcastMessageAppType`) is unchanged; only the 400 body changes from zod's JSON error to a plain-text message.
- d5a5ec6: Handle socket failures and complete the close handshake (#24).

  - A `send` that throws during `broadcast()` no longer aborts delivery to the remaining sockets or propagates to the caller: that socket is closed with `1011` and the others still receive the message.
  - New `webSocketError` handler: logs the error and closes the socket with `1011`.
  - `webSocketClose` replies to the peer's close frame with the same code and reason (a code `ws.close()` cannot send, such as `1005` or `1006`, is replied as `1000`). This completes the handshake on compatibility dates before `2026-04-07` (`web_socket_auto_reply_to_close`); with the flag the reply is a harmless no-op.

- 18c019d: Relax `engines.node` from the exact `22.18.0` pin to `>=18`, so installing durabcast no longer warns on other Node versions. Development and CI now use Node 24 (`.node-version`), and the test setup moves from `@cloudflare/vitest-pool-workers` to `@cloudflare/vitest-plugin` on vitest 5.0 (#27).
- f879dd3: The settle loop's step bound grows with the room (`2 *` the pending effects), so a broadcast to a room with more than 10 000 sockets is delivered to every socket. The loop now runs in rounds (the pending effects are computed once per round, and a round's completions are applied in one pass), so a broadcast, or an alarm that closes many stale sockets, costs time linear in the room's size: a broadcast to 16 000 sockets settles in milliseconds instead of seconds, which kept a hibernating room busy. If the room ever fails to settle, the driver now logs `RoomDidNotSettleError` (`durabcast: room did not settle`) instead of throwing it out of `broadcast()` (an RPC), `webSocketMessage`, `webSocketClose`, `webSocketError`, `alarm()` or `createRoom`.

## 0.2.4

### Patch Changes

- 890eb38: docs: Update README to use wrangler types instead of @cloudflare/workers-types

  - Remove @cloudflare/workers-types from installation instructions
  - Add comprehensive TypeScript setup section with wrangler types
  - Include development workflow and CI/CD integration examples
  - Update Basic Usage section with clear setup steps

## 0.2.3

### Patch Changes

- faea9cc: Migrate to Wrangler v4 with custom worker configuration types

  - Upgrade wrangler from v3.67.1 to v4.35.0 for latest Cloudflare Workers support
  - Replace @cloudflare/workers-types with custom worker-configuration.d.ts for better type safety
  - Add comprehensive test configuration for Cloudflare Workers testing with vitest-pool-workers
  - Update Biome configuration to ignore generated type files
  - Fix changeset configuration access setting to match public package publishing

## 0.2.2

### Patch Changes

- 6344d5f: upgrade pacakges

## 0.2.1

### Patch Changes

- a6ef72c: sideeffect false

## 0.2.0

### Minor Changes

- e5bc04f: add client helper function(pingWebSocket) to send ping message to server

## 0.1.2

### Patch Changes

- 746d866: refactor testing

## 0.1.1

### Patch Changes

- 8260a24: add typesVersion
- 8260a24: fix package.json field

## 0.1.0

### Minor Changes

- 420d9c3: durabcast first release

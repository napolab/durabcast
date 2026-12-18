---
"durabcast": minor
---

Make `uid` optional and add an overridable `onConnect` hook (#26).

- `GET /rooms/:roomId` without `?uid=` is now accepted (`101`) and the socket gets a generated uid (`crypto.randomUUID()`). An empty or repeated `uid` is still rejected with `400`. `createRoom(roomId, uid?)` generates one too when it is called without a uid. `WebSocketAttachment.uid` stays a `string`. The typed client input becomes `{ query: { uid?: string } }`, so existing calls that pass a uid still type-check.
- `protected onConnect(ws, attachment): void | Promise<void>` runs once for every accepted socket, before any broadcast reaches it, so a subclass can send an initial message (for example the latest version, for a client that then catches up over HTTP). It is called, not awaited. A throw, or a rejection of the returned promise, closes that socket with `1011`. The default does nothing.

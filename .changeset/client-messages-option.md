---
"durabcast": minor
---

Add the `clientMessages` option (`'relay' | 'ignore'`, default `'relay'`) (#22).

- `'relay'` keeps today's behaviour: a client frame is sent to every open socket in the room, the sender included.
- `'ignore'` drops client frames, so that only `broadcast()` (for example over RPC from a Worker) publishes. The README shows this RPC-only pattern.

Behaviour change: the default `webSocketMessage` no longer calls `this.broadcast()`. A relayed frame is delivered by the room directly, so a subclass that overrides `broadcast` to observe or filter client frames no longer sees them. Override `webSocketMessage` instead.

---
"durabcast": minor
---

Overview of this release: the room is now a pure finite automaton (`transition` / `fx`) rebuilt from `ctx.getWebSockets()` on every event, and a thin driver performs the I/O. The entries for #22–#27 give the details. In short:

- New options, all defaulting to the previous behaviour: `clientMessages` (`'relay'` | `'ignore'`, default `'relay'`) and `autoCloseStrategy` (`'alarm'` | `'lazy'`, default `'alarm'`).
- New hooks and handlers: an overridable `onConnect(ws, attachment)` and `webSocketError` (closes the socket with `1011`). `uid` is now optional (a generated one is used when it is missing).
- Behaviour changes: a throwing `send` closes only that socket with `1011`, and the others still get the message. A peer close is replied to with its code and reason. A client frame no longer goes through `this.broadcast()`. `sessions` is a deprecated getter. Stale sockets are closed with `1000 "idle timeout"`.
- The library never deletes the storage alarm, so an alarm a subclass set survives an empty room. As before, an alarm that fires on an empty room does not re-arm.

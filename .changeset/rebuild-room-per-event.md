---
"durabcast": minor
---

Rebuild the room from `ctx.getWebSockets()` on every event instead of mirroring it in a `sessions` set (#25). The room is now a pure automaton (`transition` / `fx`) driven by a thin driver, so its state survives hibernation and nothing in memory can drift from the runtime.

- `sessions` is deprecated. It is now a getter that returns a new `Set` of the open sockets in `this.ctx.getWebSockets()`. A subclass that redeclares it as a field (`protected sessions = new Set<WebSocket>()`, as the old README example did) fails to compile with TS2610: delete that line.
- `alarm()` now also auto-closes stale sockets that were accepted outside `createRoom`, and closes them with code `1000` and reason `"idle timeout"` (previously `close()` without a code).
- `broadcast()` skips sockets the server has already closed (`readyState` is no longer `OPEN`) instead of throwing `Can't call WebSocket send() after close()`.
- As before, the room never deletes the alarm (it may be a subclass's own): when the last socket closes, the scheduled alarm still fires once, closes nothing and does not re-arm.
- New export: `RoomDidNotSettleError`. It signals that the automaton failed to settle (a bug); the driver logs it instead of throwing it out of a handler.

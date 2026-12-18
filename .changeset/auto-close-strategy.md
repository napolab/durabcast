---
"durabcast": minor
---

Add the `autoCloseStrategy` option (`'alarm' | 'lazy'`, default `'alarm'`) (#23).

- `'alarm'` keeps the current behaviour: an alarm wakes the Durable Object every `interval` ms and closes sockets that have not pinged for `timeout` ms. A stale socket is closed within `timeout + interval`, but the alarm keeps a room of idle viewers awake, so it does not hibernate.
- `'lazy'` never sets, re-arms or deletes an alarm, so an idle room can hibernate. Stale sockets are closed (1000 `"idle timeout"`) on the next connect, `broadcast()` or client frame, before anything is delivered, so a stale socket never receives a message. In a room where nothing happens, stale sockets stay open until the next event. `interval` is not used.

The README compares the two strategies. A new protected getter `AUTO_CLOSE_STRATEGY` reads the option, like `AUTO_CLOSE`.

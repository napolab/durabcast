---
"durabcast": patch
---

The settle loop's step bound grows with the room (`2 *` the pending effects), so a broadcast to a room with more than 10 000 sockets is delivered to every socket. The loop now runs in rounds (the pending effects are computed once per round, and a round's completions are applied in one pass), so a broadcast, or an alarm that closes many stale sockets, costs time linear in the room's size: a broadcast to 16 000 sockets settles in milliseconds instead of seconds, which kept a hibernating room busy. If the room ever fails to settle, the driver now logs `RoomDidNotSettleError` (`durabcast: room did not settle`) instead of throwing it out of `broadcast()` (an RPC), `webSocketMessage`, `webSocketClose`, `webSocketError`, `alarm()` or `createRoom`.

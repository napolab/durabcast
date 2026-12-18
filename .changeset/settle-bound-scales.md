---
"durabcast": patch
---

The settle loop's step bound grows with the room (`2 *` the pending effects), so a broadcast to a room with more than 10 000 sockets is delivered to every socket. If the room ever fails to settle, the driver now logs `RoomDidNotSettleError` (`durabcast: room did not settle`) instead of throwing it out of `broadcast()` (an RPC), `webSocketMessage`, `webSocketClose`, `webSocketError`, `alarm()` or `createRoom`.

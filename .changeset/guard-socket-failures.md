---
"durabcast": patch
---

Handle socket failures and complete the close handshake (#24).

- A `send` that throws during `broadcast()` no longer aborts delivery to the remaining sockets or propagates to the caller: that socket is closed with `1011` and the others still receive the message.
- New `webSocketError` handler: logs the error and closes the socket with `1011`.
- `webSocketClose` replies to the peer's close frame with the same code and reason (a code `ws.close()` cannot send, such as `1005` or `1006`, is replied as `1000`). This completes the handshake on compatibility dates before `2026-04-07` (`web_socket_auto_reply_to_close`); with the flag the reply is a harmless no-op.

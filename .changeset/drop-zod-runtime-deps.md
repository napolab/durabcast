---
"durabcast": patch
---

Drop the `zod` and `@hono/zod-validator` runtime dependencies (#27). The room route now validates `?uid=` with `hono/validator`, which keeps the `hono >=4.3.0` peer range. A missing, empty or repeated `uid` still returns 400 and the typed client input (`BroadcastMessageAppType`) is unchanged; only the 400 body changes from zod's JSON error to a plain-text message.
